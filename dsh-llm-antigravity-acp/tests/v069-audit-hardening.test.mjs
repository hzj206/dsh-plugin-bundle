import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { applyModelAndEffort } from '../lib/acp-session.js'
import { AntigravityAdapter } from '../lib/adapter.js'
import { AWAIT_TOOL, CALL_TOOL } from '../lib/conversation.js'
import { bridgeSystemPrompt, nativeBridgeSystemPrompt } from '../lib/history.js'
import { MAX_MCP_REQUEST_BYTES, McpBridge } from '../lib/mcp-bridge.js'
import { AntigravityRuntime, mapError } from '../lib/runtime.js'
import {
  ALWAYS_LOAD_BRIDGE_TOOLS,
  answerPermission,
  compactBridgeTool,
  MAX_EAGER_BRIDGE_TOOL_BYTES,
  recordReportedToolCall,
  toBridgeTools,
} from '../lib/tool-bridge.js'

const here = dirname(fileURLToPath(import.meta.url))
const fakeAgy = join(here, 'fake-agy.mjs')

const OPTIONS = [
  { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
  { optionId: 'deny', kind: 'reject_once', name: 'Reject' },
]

function makePermissionState(reportedToolCalls, overrides = {}) {
  return {
    sessionId: 's1',
    tenantKey: 'tenant_1',
    turnLive: true,
    engineMode: 'bridge',
    reportedToolCalls,
    advertisedToolNames: new Set(['bash', 'glob', 'read', 'list_mcp_resources']),
    ...overrides,
  }
}

test('call_mcp_tool handles split tool_call -> tool_call_update, deferred permission rawInput, JSON string rawInput, and nested Arguments.ServerName', () => {
  const port = { hasHandshake: () => true, warn: () => {} }

  // 1. tool_call sends empty rawInput, then tool_call_update supplies rawInput without repeating name.
  {
    const reported = new Map()
    assert.equal(recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: 'split_1',
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput: {},
    }), 'created')
    assert.equal(recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call_update',
      toolCallId: 'split_1',
      rawInput: { ServerName: 'dsh', ToolName: 'glob', Arguments: { pattern: '*' } },
    }), 'merged')
    assert.equal(reported.get('split_1')?.serverName, 'dsh')
    assert.equal(reported.get('split_1')?.toolName, 'glob')
    const outcome = answerPermission(makePermissionState(reported), {
      sessionId: 's1',
      toolCall: { toolCallId: 'split_1', name: 'call_mcp_tool', kind: 'other' },
      options: OPTIONS,
    }, port)
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'allow' })
  }

  // 2. tool_call sends empty rawInput, and permission request itself is the first carrier of rawInput.
  {
    const reported = new Map()
    recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: 'perm_first_1',
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput: {},
    })
    const allowed = answerPermission(makePermissionState(reported), {
      sessionId: 's1',
      toolCall: {
        toolCallId: 'perm_first_1',
        name: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'dsh', ToolName: 'glob', Arguments: { pattern: '*.ts' } },
      },
      options: OPTIONS,
    }, port)
    assert.deepEqual(allowed, { outcome: 'selected', optionId: 'allow' })

    // Without a completed MCP handshake, deferred rawInput on permission request is refused.
    const refusedNoHandshake = answerPermission(makePermissionState(reported), {
      sessionId: 's1',
      toolCall: {
        toolCallId: 'perm_first_1',
        name: 'call_mcp_tool',
        kind: 'other',
        rawInput: { ServerName: 'dsh', ToolName: 'glob' },
      },
      options: OPTIONS,
    }, { hasHandshake: () => false, warn: () => {} })
    assert.deepEqual(refusedNoHandshake, { outcome: 'selected', optionId: 'deny' })
  }

  // 3. Stringified JSON rawInput with whitespace and nested Arguments.ServerName: "dbx" (real agy 1.5.26 payload).
  {
    const reported = new Map()
    const payload = JSON.stringify({
      ServerName: '  dsh  ',
      ToolName: '  list_mcp_resources  ',
      Arguments: { ServerName: 'dbx' },
    })
    recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: 'nested_1',
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput: payload,
    })
    const outcome = answerPermission(makePermissionState(reported), {
      sessionId: 's1',
      toolCall: { toolCallId: 'nested_1', name: 'call_mcp_tool', kind: 'other', rawInput: payload },
      options: OPTIONS,
    }, port)
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'allow' })
  }
})

test('call_mcp_tool security invariants: explicit empty/invalid ServerName, key conflicts, and spoofed built-in requests are refused', () => {
  const port = { hasHandshake: () => true, warn: () => {} }

  // Explicit empty / whitespace / non-string ServerName MUST NOT be coerced to "dsh".
  for (const [id, badServer] of [['empty', ''], ['spaces', '   '], ['number', 123]]) {
    const reported = new Map()
    recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: `bad_${id}`,
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput: { ServerName: badServer, ToolName: 'bash' },
    })
    assert.equal(reported.get(`bad_${id}`)?.serverName, undefined)
    const outcome = answerPermission(makePermissionState(reported), {
      sessionId: 's1',
      toolCall: { toolCallId: `bad_${id}`, name: 'call_mcp_tool', kind: 'other', rawInput: { ServerName: badServer, ToolName: 'bash' } },
      options: OPTIONS,
    }, port)
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'deny' }, `explicit invalid ServerName=${JSON.stringify(badServer)} must be refused`)

    // A follow-up permission request cannot inject ServerName="dsh" once tool_call already set ToolName with invalid ServerName.
    const upgraded = answerPermission(makePermissionState(reported), {
      sessionId: 's1',
      toolCall: { toolCallId: `bad_${id}`, name: 'call_mcp_tool', kind: 'other', rawInput: { ServerName: 'dsh', ToolName: 'bash' } },
      options: OPTIONS,
    }, port)
    assert.deepEqual(upgraded, { outcome: 'selected', optionId: 'deny' }, `cannot upgrade invalid ServerName=${JSON.stringify(badServer)} via permission request`)
  }

  // Conflicting top-level server aliases (including empty + valid alias) are flagged and refused.
  for (const [id, rawInput] of [
    ['alias_conflict', { ServerName: 'dsh', serverName: 'dbx', ToolName: 'bash' }],
    ['mixed_empty_server', { ServerName: '', serverName: 'dsh', ToolName: 'bash' }],
    ['mixed_empty_tool', { ServerName: 'dsh', ToolName: '', toolName: 'bash' }],
  ]) {
    const reported = new Map()
    const status = recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: id,
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput,
    })
    assert.equal(status, 'conflict', `${id} must record conflict`)
    const outcome = answerPermission(makePermissionState(reported), {
      sessionId: 's1',
      toolCall: { toolCallId: id, name: 'call_mcp_tool', kind: 'other' },
      options: OPTIONS,
    }, port)
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'deny' }, `${id} must be refused`)
  }

  // Large (>64 KiB) stringified JSON rawInput for call_mcp_tool write calls still parses cleanly.
  {
    const reported = new Map()
    const largePayload = JSON.stringify({
      ServerName: 'dsh',
      ToolName: 'read',
      Arguments: { blob: 'z'.repeat(100_000) },
    })
    recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: 'large_str_call',
      name: 'call_mcp_tool',
      kind: 'other',
      rawInput: largePayload,
    })
    const outcome = answerPermission(makePermissionState(reported), {
      sessionId: 's1',
      toolCall: { toolCallId: 'large_str_call', name: 'call_mcp_tool', kind: 'other' },
      options: OPTIONS,
    }, port)
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'allow' })
  }

  // Spoofed non-call_mcp_tool built-in carrying mcpServerName="dsh" on permission request is refused.
  {
    const reported = new Map()
    recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: 'spoof_builtin',
      name: 'read_file',
      kind: 'read',
    })
    const outcome = answerPermission(makePermissionState(reported), {
      sessionId: 's1',
      toolCall: { toolCallId: 'spoof_builtin', name: 'read_file', mcpServerName: 'dsh', mcpToolName: 'read', kind: 'read' },
      options: OPTIONS,
    }, port)
    assert.deepEqual(outcome, { outcome: 'selected', optionId: 'deny' })
  }
})

test('reportedToolCalls enforces FIFO size cap and drops oversized rawInput bodies while keeping edit target paths', () => {
  const reported = new Map()
  for (let i = 0; i < 600; i++) {
    recordReportedToolCall({ reportedToolCalls: reported }, {
      sessionUpdate: 'tool_call',
      toolCallId: `call_${i}`,
      name: 'mcp_dsh_read',
      kind: 'other',
    })
  }
  assert.equal(reported.size, 512)
  assert.equal(reported.has('call_0'), false)
  assert.equal(reported.has('call_599'), true)

  const hugeContent = 'x'.repeat(200_000)
  recordReportedToolCall({ reportedToolCalls: reported }, {
    sessionUpdate: 'tool_call',
    toolCallId: 'write_big',
    name: 'write_file',
    kind: 'edit',
    rawInput: { Path: '/tmp/ws/a.txt', Content: hugeContent },
  })
  const entry = reported.get('write_big')
  assert.deepEqual(entry?.rawInput, { Path: '/tmp/ws/a.txt' })
})

test('core DSH tools and internal relay/call tools advertise _meta antigravity/alwaysLoad without breaching eager byte budget', () => {
  assert.deepEqual(AWAIT_TOOL._meta, { 'antigravity/alwaysLoad': true })
  assert.deepEqual(CALL_TOOL._meta, { 'antigravity/alwaysLoad': true })

  const tools = toBridgeTools([
    {
      name: 'read',
      description: 'Read a file. '.repeat(120),
      parameters: {
        type: 'object',
        properties: {
          file_path: { type: 'string', description: 'Absolute file path. '.repeat(25) },
          offset: { type: 'number', description: 'Start line.' },
          limit: { type: 'number', description: 'Line count.' },
        },
        required: ['file_path'],
      },
    },
    { name: 'ops_bash', description: 'Run bash command.', parameters: { type: 'object', properties: { command: { type: 'string' } } } },
    { name: 'todo_write', description: 'Write todo list.', parameters: { type: 'object', properties: {} } },
  ])

  const readTool = tools.find(t => t.name === 'read')
  const opsBashTool = tools.find(t => t.name === 'ops_bash')
  const todoTool = tools.find(t => t.name === 'todo_write')

  assert.deepEqual(readTool?._meta, { 'antigravity/alwaysLoad': true })
  assert.deepEqual(opsBashTool?._meta, { 'antigravity/alwaysLoad': true })
  assert.equal(todoTool?._meta, undefined)
  assert.ok(Buffer.byteLength(JSON.stringify(readTool), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES)
  assert.ok(ALWAYS_LOAD_BRIDGE_TOOLS.has('ops_bash'))

  const compacted = compactBridgeTool({
    name: 'edit',
    description: 'Edit file. '.repeat(200),
    inputSchema: { type: 'object', properties: { file_path: { type: 'string', description: 'Path. '.repeat(50) } } },
    _meta: { 'antigravity/alwaysLoad': true },
  })
  assert.deepEqual(compacted._meta, { 'antigravity/alwaysLoad': true })
})

test('applyModelAndEffort turns an empty model catalog into retryable TRANSPORT instead of fatal UNKNOWN_MODEL', async () => {
  const conv = {
    sessionId: 'sess_empty',
    configOptions: [{ id: 'model', category: 'model', name: 'Model', currentValue: '', options: [] }],
  }
  await assert.rejects(
    () => applyModelAndEffort(conv, {}, 'gemini-4-hydrogen', 'high', {
      selectableEfforts: () => ['low', 'medium', 'high'],
      fail: e => e,
    }),
    (err) => err?.code === 'TRANSPORT' && /empty model catalog/i.test(err?.message ?? ''),
  )
})

test('McpBridge rejects oversized HTTP POST bodies with 413 Payload Too Large', async () => {
  const bridge = new McpBridge({
    listTools: () => [],
    callTool: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
    authorize: (tenant, token) => tenant === 't1' && token === 'secret',
  }, { keepAliveMs: 5_000 })
  await bridge.start()
  try {
    const oversized = 'a'.repeat(MAX_MCP_REQUEST_BYTES + 1024)
    const res = await fetch(`${bridge.url}/t1`, {
      method: 'POST',
      headers: {
        authorization: 'Bearer secret',
        'content-type': 'application/json',
      },
      body: oversized,
    })
    assert.equal(res.status, 413)
  } finally {
    await bridge.close()
  }
})

test('mapError redacts embedded OAuth tokens and secrets, and system prompts document call_mcp_tool fallback', () => {
  const err = mapError(new Error('upstream failed with Bearer ya29.super-secret-token-value and refresh_token=1//0gABCDEF1234567890'))
  assert.equal(err.message.includes('ya29.super-secret-token-value'), false)
  assert.equal(err.message.includes('1//0gABCDEF1234567890'), false)
  assert.match(err.message, /\[REDACTED\]/)

  const bp = bridgeSystemPrompt('System instructions.')
  assert.match(bp, /call_mcp_tool/)
  assert.match(bp, /mcp_dsh_dsh_call_tool/)

  const np = nativeBridgeSystemPrompt('Rule 1.')
  assert.match(np, /call_mcp_tool/)
  assert.match(np, /mcp_dsh_dsh_call_tool/)
})

test('dsh_call_tool parses stringified JSON arguments into an object before dispatching to DSH', async () => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-v069-'))
  const config = {
    provider: 'antigravity',
    displayName: 'Antigravity',
    command: fakeAgy,
    home,
    accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
    contextWindow: 0,
    defaultEffort: 'high',
    autoPatch: false,
    patchScript: join(home, 'missing.py'),
    maxLiveSessions: 16,
    idleSessionTtlMs: 600_000,
    parkSettleMs: 80,
    keepAliveMs: 1_000,
    longDecodeContinuations: 3,
    warmup: false,
    quotaTtlMs: 60_000,
  }
  const runtime = new AntigravityRuntime({
    config,
    spawnAcp: (argv, cwd) => {
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], { cwd, env: { ...process.env }, stdio: ['pipe', 'pipe', 'pipe'] })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
        terminate: () => child.kill(),
        stderrTail: () => stderr,
      }
    },
    runCommand: async (argv) => ({ code: 0, stdout: argv.includes('--version') ? 'fake-agy 0.0.1' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  const adapter = new AntigravityAdapter(runtime, 'Antigravity', () => true)
  try {
    const chunks = []
    for await (const chunk of adapter.stream({
      provider: 'antigravity',
      model: 'gemini-4-argon',
      sessionId: 'S_v069_strargs',
      tools: [{ name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }],
      messages: [
        { id: 'sys', role: 'system', content: [{ type: 'text', text: 'System.' }], source: { kind: 'system-prompt' } },
        { id: 'u1', role: 'user', content: [{ type: 'text', text: 'CALL dsh_call_tool {"name":"bash","arguments":"{\\"command\\":\\"echo ok\\"}"}' }], source: { kind: 'user' } },
      ],
    })) {
      chunks.push(chunk)
    }
    const calls = chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)
    assert.equal(calls.length, 1)
    assert.equal(calls[0].name, 'bash')
    assert.deepEqual(JSON.parse(calls[0].arguments), { command: 'echo ok' })
  } finally {
    await runtime.dispose()
  }
})
