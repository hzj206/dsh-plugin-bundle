// Behavioral regression tests for Unit 5 (Bugs #5, #6, #7, #8: incremental system/tool delta pipeline).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { AntigravityRuntime } from '../lib/runtime.js'
import { diffSystemUpdate } from '../lib/history.js'
import { consumeToolDelta, MAX_BRIDGE_RESULT_BYTES } from '../lib/tool-bridge.js'

function makeTmpDir(prefix) {
  const dir = join(tmpdir(), `${prefix}-${randomBytes(4).toString('hex')}`)
  mkdirSync(dir, { recursive: true })
  return dir
}

function makeFakeBinary(dir) {
  const bin = join(dir, 'agy-fake')
  writeFileSync(bin, 'fake')
  return bin
}

function baseConfig(home, binary, accounts) {
  return {
    provider: 'antigravity',
    displayName: 'Antigravity',
    command: binary,
    home,
    accounts,
    visibleModels: [],
    contextWindow: 0,
    defaultEffort: 'high',
    autoPatch: false,
    patchScript: join(home, 'missing.py'),
    maxLiveSessions: 16,
    idleSessionTtlMs: 600_000,
    parkSettleMs: 10,
    keepAliveMs: 30_000,
    longDecodeContinuations: 0,
    degradeAction: 'full',
    engineMode: 'bridge',
    promptCloak: false,
    realUsageCompaction: true,
    cliOnlyQuota: true,
    warmup: false,
    quotaTtlMs: 60_000,
    modelDisplayNames: {},
  }
}

function makeFakeAcpHandle(handler) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let resolveExit
  const exited = new Promise(r => { resolveExit = r })
  let terminated = false
  let buf = ''
  stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8')
    for (;;) {
      const nl = buf.indexOf('\n')
      if (nl < 0) break
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.method === 'session/set_config_option') {
        stdout.write(`${JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            configOptions: [{
              id: msg.params.configId,
              category: 'model',
              currentValue: msg.params.value,
              options: [{ value: msg.params.value, name: msg.params.value }],
            }],
          },
        })}\n`)
        continue
      }
      handler(msg, (reply) => {
        if (!terminated && !stdout.writableEnded) stdout.write(`${JSON.stringify(reply)}\n`)
      })
    }
  })
  return {
    stdin,
    stdout,
    exited,
    terminate: () => {
      if (terminated) return
      terminated = true
      stdin.end()
      stdout.end()
      resolveExit({ code: 0, signal: 'SIGTERM' })
    },
    stderrTail: () => '',
  }
}

async function parseMcpResponse(res) {
  const txt = await res.text()
  const dl = txt.split(/\r?\n/).find(l => l.startsWith('data:'))
  return JSON.parse(dl ? dl.slice(5).trim() : txt)
}

const neonModels = {
  availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon High' }],
  currentModelId: 'gemini-4-neon-high',
}

const defaultRunCmd = async (argv) => ({
  code: 0,
  stdout: argv.includes('--version') ? 'antigravity 1.5.27\n' : '{}',
  stderr: '',
})

test('Bug #8: consumeToolDelta skips oversized added op and packs smaller removed/restored ops without reserving sigHeader', () => {
  const conv = {
    advertisedToolNames: new Set(['small_old']),
    knownTools: new Map([['small_old', 'oldhash']]),
  }
  const hugeTool = {
    name: 'very_long_newly_added_tool_name_with_many_parameters',
    description: 'Huge description',
    inputSchema: {
      type: 'object',
      properties: Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`param_long_name_${i}`, { type: 'string' }])),
      required: ['param_long_name_0'],
    },
  }
  const delta = consumeToolDelta(conv, [hugeTool], 120)
  assert.equal(delta, '<harness_tool_update>\n[tool disabled: small_old]\n</harness_tool_update>')
  assert.equal(conv.knownTools.has('small_old'), false, 'small_old must be committed as removed')
  assert.equal(conv.knownTools.has(hugeTool.name), false, 'oversized added tool stays deferred for the next step')
})

test('Bug #6: diffSystemUpdate reports removed paragraphs and pure-removal follow-up sends a real system_update instead of Continue.', async () => {
  const removedDelta = diffSystemUpdate('Rule A: be concise.\n\nRule B: never delete files.', 'Rule A: be concise.')
  assert.match(removedDelta, /removed from system prompt/i)
  assert.match(removedDelta, /Rule B: never delete files\./)

  const home = makeTmpDir('agy-u5-remove-sys')
  let rt
  try {
    const bin = makeFakeBinary(home)
    const sentPrompts = []
    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => makeFakeAcpHandle((msg, send) => {
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
        else if (msg.method === 'session/new') send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sys-rm', models: neonModels } })
        else if (msg.method === 'session/prompt') {
          sentPrompts.push(msg.params.prompt)
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sys-rm', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        } else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }),
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const msgs1 = [
      { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'Rule A.\n\nRule B.' }], source: { kind: 'system-prompt' } },
      { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
    ]
    for await (const _ of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-rm', messages: msgs1, tools: [] })) {}

    const msgs2 = [
      ...msgs1,
      { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } },
      { id: 'sys-2', role: 'system', content: [{ type: 'text', text: 'Rule A.' }], source: { kind: 'system-prompt' } },
    ]
    for await (const _ of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-rm', messages: msgs2, tools: [] })) {}

    const turn2Text = sentPrompts[1]?.map(b => b.text).join('\n') ?? ''
    assert.match(turn2Text, /<system_update>[\s\S]*Rule B\./, 'removed system paragraph must be communicated in <system_update>')
    assert.notEqual(turn2Text.trim(), 'Continue.')
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Bug #5A: deferred pendingNextPromptText drains on the next spare-budget live tool step inside the same turn', async () => {
  const home = makeTmpDir('agy-u5-drain-live')
  let rt
  try {
    const bin = makeFakeBinary(home)
    let mcpUrl = ''
    let mcpSecret = ''
    let mcpSid = ''
    const toolResultsDelivered = []

    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => makeFakeAcpHandle((msg, send) => {
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
        else if (msg.method === 'session/new') {
          const srv = msg.params.mcpServers?.[0]
          mcpUrl = srv?.url ?? ''
          mcpSecret = (srv?.headers?.find(h => h.name === 'Authorization')?.value ?? '').replace(/^Bearer\s+/, '')
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-drain-live', models: neonModels } })
        } else if (msg.method === 'session/prompt') {
          ;(async () => {
            const postMcp = async (body) => {
              const res = await fetch(mcpUrl, {
                method: 'POST',
                headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${mcpSecret}`, ...(mcpSid ? { 'mcp-session-id': mcpSid } : {}) },
                body: JSON.stringify(body),
              })
              const h = res.headers.get('mcp-session-id'); if (h) mcpSid = h
              return parseMcpResponse(res)
            }
            await postMcp({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
            const r1 = await postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: { x: 'step1' } } })
            toolResultsDelivered.push(r1.result.content)
            const r2 = await postMcp({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'echo', arguments: { x: 'step2' } } })
            toolResultsDelivered.push(r2.result.content)
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-drain-live', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          })()
        } else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }),
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const echoTool = { name: 'echo', description: 'Echo', parameters: { type: 'object', properties: { x: { type: 'string' } } } }
    const msgs = [
      { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
      { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'start' }], source: { kind: 'user' } },
    ]
    const c1 = []
    for await (const c of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5a', messages: msgs, tools: [echoTool] })) c1.push(c)
    const call1 = c1.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    msgs.push({ id: 'a-1', role: 'assistant', content: [call1], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })
    msgs.push({ id: 't-1', role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'R'.repeat(5000) }], source: { kind: 'tool', callId: call1.id } })
    const bigSystemPara = 'IMPORTANT_MIDTURN_RULE: ' + 'Z'.repeat(5500)
    msgs.push({ id: 'sys-2', role: 'system', content: [{ type: 'text', text: `Base system.\n\n${bigSystemPara}` }], source: { kind: 'system-prompt' } })

    const c2 = []
    for await (const c of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5a', messages: msgs, tools: [echoTool] })) c2.push(c)
    const call2 = c2.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    msgs.push({ id: 'a-2', role: 'assistant', content: [call2], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })
    msgs.push({ id: 't-2', role: 'tool', toolCallId: call2.id, content: [{ type: 'text', text: 'tiny' }], source: { kind: 'tool', callId: call2.id } })
    for await (const _ of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5a', messages: msgs, tools: [echoTool] })) {}

    assert.equal(JSON.stringify(toolResultsDelivered[0]).includes('IMPORTANT_MIDTURN_RULE'), false, 'step 1 had no budget and properly deferred')
    assert.equal(JSON.stringify(toolResultsDelivered[1]).includes('IMPORTANT_MIDTURN_RULE'), true, 'step 2 had >9KB spare budget and must drain deferred notice immediately')
    const step2Bytes = toolResultsDelivered[1].reduce((s, b) => s + Buffer.byteLength(b.text ?? '', 'utf8'), 0)
    assert.ok(step2Bytes <= MAX_BRIDGE_RESULT_BYTES, `step 2 combined response (${step2Bytes}B) must stay <= ${MAX_BRIDGE_RESULT_BYTES}B`)
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Bug #5B: pendingNextPromptText survives restart (session/load) even without a new system message', async () => {
  const home = makeTmpDir('agy-u5-persist-pending')
  let rt1
  let rt2
  try {
    const bin = makeFakeBinary(home)
    let mcpUrl = ''
    let mcpSecret = ''
    let mcpSid = ''
    const sentPrompts = []
    const methods = []

    const makeRt = () => new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => makeFakeAcpHandle((msg, send) => {
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
        else if (msg.method === 'session/new') {
          methods.push('new')
          const srv = msg.params.mcpServers?.[0]
          mcpUrl = srv?.url ?? ''
          mcpSecret = (srv?.headers?.find(h => h.name === 'Authorization')?.value ?? '').replace(/^Bearer\s+/, '')
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-persist-u5b', models: neonModels } })
        } else if (msg.method === 'session/load') {
          methods.push('load')
          send({ jsonrpc: '2.0', id: msg.id, result: { models: neonModels } })
        } else if (msg.method === 'session/prompt') {
          sentPrompts.push(msg.params.prompt)
          if (sentPrompts.length === 1) {
            ;(async () => {
              const postMcp = async (body) => {
                const res = await fetch(mcpUrl, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${mcpSecret}`, ...(mcpSid ? { 'mcp-session-id': mcpSid } : {}) },
                  body: JSON.stringify(body),
                })
                const h = res.headers.get('mcp-session-id'); if (h) mcpSid = h
                return parseMcpResponse(res)
              }
              await postMcp({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
              await postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} } })
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-persist-u5b', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done1' } } } })
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            })()
          } else {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-persist-u5b', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          }
        } else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }),
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const echoTool = { name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} } }
    rt1 = makeRt()
    const msgs = [
      { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
      { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } },
    ]
    const c1 = []
    for await (const c of rt1.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5b', messages: msgs, tools: [echoTool] })) c1.push(c)
    const call1 = c1.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    msgs.push({ id: 'a-1', role: 'assistant', content: [call1], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })
    msgs.push({ id: 't-1', role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'R'.repeat(5000) }], source: { kind: 'tool', callId: call1.id } })
    const deferredPara = 'DEFERRED_BEFORE_RESTART: ' + 'W'.repeat(5500)
    msgs.push({ id: 'sys-2', role: 'system', content: [{ type: 'text', text: `Base system.\n\n${deferredPara}` }], source: { kind: 'system-prompt' } })
    for await (const _ of rt1.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5b', messages: msgs, tools: [echoTool] })) {}
    msgs.push({ id: 'a-2', role: 'assistant', content: [{ type: 'text', text: 'done1' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })
    await rt1.dispose()
    rt1 = undefined

    // Restart runtime and send ONLY a user message (no new system message) -> deferred notice must still arrive!
    rt2 = makeRt()
    msgs.push({ id: 'u-2', role: 'user', content: [{ type: 'text', text: 'continue' }], source: { kind: 'user' } })
    for await (const _ of rt2.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5b', messages: msgs, tools: [echoTool] })) {}

    assert.deepEqual(methods, ['new', 'load'])
    const reloadedPromptText = (sentPrompts[1] ?? []).map(b => b.text).join('\n')
    assert.equal(reloadedPromptText.includes('DEFERRED_BEFORE_RESTART'), true, 'deferred notice queued before restart must survive session/load')
  } finally {
    if (rt1) await rt1.dispose()
    if (rt2) await rt2.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('Bug #5C: lastSystemText persists across session/load so already-delivered system paragraphs are not re-emitted', async () => {
  const home = makeTmpDir('agy-u5-persist-sys')
  let rt1
  let rt2
  try {
    const bin = makeFakeBinary(home)
    const sentPrompts = []
    const methods = []

    const makeRt = () => new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => makeFakeAcpHandle((msg, send) => {
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
        else if (msg.method === 'session/new') {
          methods.push('new')
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-persist-u5c', models: neonModels } })
        } else if (msg.method === 'session/load') {
          methods.push('load')
          send({ jsonrpc: '2.0', id: msg.id, result: { models: neonModels } })
        } else if (msg.method === 'session/prompt') {
          sentPrompts.push(msg.params.prompt)
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-persist-u5c', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        } else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }),
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    rt1 = makeRt()
    const msgs = [
      { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
      { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } },
    ]
    for await (const _ of rt1.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5c', messages: msgs, tools: [] })) {}
    msgs.push({ id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })
    msgs.push({ id: 'sys-2', role: 'system', content: [{ type: 'text', text: 'Base system.\n\nRULE_DELIVERED_BEFORE_RESTART' }], source: { kind: 'system-prompt' } })
    msgs.push({ id: 'u-2', role: 'user', content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } })
    for await (const _ of rt1.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5c', messages: msgs, tools: [] })) {}
    msgs.push({ id: 'a-2', role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })
    await rt1.dispose()
    rt1 = undefined

    // Restart -> session/load must restore lastSystemText so sys-3 diffs against sys-2, NOT sys-1!
    rt2 = makeRt()
    msgs.push({ id: 'sys-3', role: 'system', content: [{ type: 'text', text: 'Base system.\n\nRULE_DELIVERED_BEFORE_RESTART\n\nRULE_NEW_AFTER_RESTART' }], source: { kind: 'system-prompt' } })
    msgs.push({ id: 'u-3', role: 'user', content: [{ type: 'text', text: 'turn 3' }], source: { kind: 'user' } })
    for await (const _ of rt2.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5c', messages: msgs, tools: [] })) {}

    assert.deepEqual(methods, ['new', 'load'])
    const turn3PromptText = (sentPrompts[2] ?? []).map(b => b.text).join('\n')
    assert.equal(turn3PromptText.includes('RULE_NEW_AFTER_RESTART'), true, 'new system paragraph must be delivered')
    assert.equal(turn3PromptText.includes('RULE_DELIVERED_BEFORE_RESTART'), false, 'already-delivered system paragraph before restart must NOT be re-emitted')
  } finally {
    if (rt1) await rt1.dispose()
    if (rt2) await rt2.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('oversized mid-turn steering is delivered whole on this step, not deferred until after the model acts', async () => {
  const home = makeTmpDir('agy-u5-big-user')
  let rt
  try {
    const bin = makeFakeBinary(home)
    let mcpUrl = ''
    let mcpSecret = ''
    let mcpSid = ''
    let deliveredMcpRes = null
    const nextPrompts = []

    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => makeFakeAcpHandle((msg, send) => {
        if (msg.method === 'initialize') send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
        else if (msg.method === 'session/new') {
          const srv = msg.params.mcpServers?.[0]
          mcpUrl = srv?.url ?? ''
          mcpSecret = (srv?.headers?.find(h => h.name === 'Authorization')?.value ?? '').replace(/^Bearer\s+/, '')
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-big-u', models: neonModels } })
        } else if (msg.method === 'session/prompt') {
          nextPrompts.push(msg.params.prompt)
          if (nextPrompts.length === 1) {
            ;(async () => {
              const postMcp = async (body) => {
                const res = await fetch(mcpUrl, {
                  method: 'POST',
                  headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${mcpSecret}`, ...(mcpSid ? { 'mcp-session-id': mcpSid } : {}) },
                  body: JSON.stringify(body),
                })
                const h = res.headers.get('mcp-session-id'); if (h) mcpSid = h
                return parseMcpResponse(res)
              }
              await postMcp({ jsonrpc: '2.0', id: 0, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } })
              deliveredMcpRes = await postMcp({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} } })
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-big-u', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } } } })
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            })()
          } else {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-big-u', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done2' } } } })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          }
        } else if (msg.method === 'session/close') send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }),
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const echoTool = { name: 'echo', description: 'Echo', parameters: { type: 'object', properties: {} } }
    const addedTool = { name: 'brand_new_tool', description: 'Added mid-turn', parameters: { type: 'object', properties: {} } }
    const msgs = [
      { id: 'sys', role: 'system', content: [{ type: 'text', text: 'Sys' }], source: { kind: 'system-prompt' } },
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'go' }], source: { kind: 'user' } },
    ]
    const c1 = []
    for await (const c of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5-big', messages: msgs, tools: [echoTool] })) c1.push(c)
    const call1 = c1.find(c => c.type === 'block-end' && c.block.type === 'tool-call').block
    msgs.push({ id: 'a1', role: 'assistant', content: [call1], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })
    msgs.push({ id: 't1', role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'T'.repeat(4000) }], source: { kind: 'tool', callId: call1.id } })
    const bigUserSteering = `HEAD_MARKER_${'U'.repeat(11_000)}_TAIL_MARKER`
    msgs.push({ id: 'u2', role: 'user', content: [{ type: 'text', text: bigUserSteering }], source: { kind: 'user' } })
    for await (const _ of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5-big', messages: msgs, tools: [echoTool, addedTool] })) {}

    const totalDeliveredBytes = deliveredMcpRes.result.content.reduce((s, b) => s + Buffer.byteLength(b.text ?? '', 'utf8'), 0)
    const inlineAll = deliveredMcpRes.result.content.map(b => b.text ?? '').join('')
    assert.ok(totalDeliveredBytes <= MAX_BRIDGE_RESULT_BYTES, `combined MCP response (${totalDeliveredBytes}B) must stay <= ${MAX_BRIDGE_RESULT_BYTES}B`)
    assert.equal(inlineAll.includes('HEAD_MARKER_'), false, 'the old worker never sees only half the instruction')
    assert.ok(deliveredMcpRes.result.isError, 'the parked turn was explicitly abandoned')
    assert.equal(nextPrompts.length, 2)
    const sameStep = nextPrompts[1].map(b => b.text).join('')
    assert.ok(sameStep.endsWith(bigUserSteering), 'the full new task must be visible before the next action')
    assert.ok(sameStep.includes(call1.id), 'completed result survives the rebuild')
    assert.ok([...rt.conversations.values()][0].advertisedToolNames.has('brand_new_tool'))

    // Nothing should still be queued on the next turn.
    msgs.push({ id: 'a2', role: 'assistant', content: [{ type: 'text', text: 'done' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } })
    msgs.push({ id: 'u3', role: 'user', content: [{ type: 'text', text: 'next' }], source: { kind: 'user' } })
    for await (const _ of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-u5-big', messages: msgs, tools: [echoTool, addedTool] })) {}
    assert.equal(nextPrompts.length, 3)
    const nextPromptText = nextPrompts[2].map(b => b.text).join('\n')
    assert.equal(nextPromptText.includes('_TAIL_MARKER'), false, 'the previous task was already fully delivered')
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})
