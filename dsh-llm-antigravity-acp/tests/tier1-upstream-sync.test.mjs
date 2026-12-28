// Regression tests for Tier 1 upstream high-value sync (v0.6.20):
// 1. Gemini Helium catalog/pricing/labels, DSH 0.4 remote:antigravityAcp fallback, AcpTurn.onUpdate null guard
// 2. Streamed soft-error interception (QUOTA / CAPACITY / AUTH failover + single-shot INVALID_ARGUMENT 400 discovery rebuild)
// 3. Antigravity 2.40+ Unified dual-channel OAuth storage, login channel, and Cloud Code track header retry
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, mkdirSync, readFileSync, utimesSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PassThrough } from 'node:stream'
import vm from 'node:vm'
import { AntigravityAdapter } from '../lib/adapter.js'
import { FALLBACK_MODELS, ModelCatalog } from '../lib/catalog.js'
import {
  AuthRejectedError,
  buildHubUserAgent,
  deriveAccountModels,
  inspectCloudCodeAccount,
  isTrackMismatchError,
  parseStoredOAuthCredential,
  summarizeGeminiLabel,
} from '../lib/cloudcode.js'
import {
  AcpTurn,
  classifyAgentNotice,
  INVALID_ARGUMENT_NOTICE,
  isModelCapacityFailure,
} from '../lib/conversation.js'
import {
  LEGACY_TOKEN_FILE,
  loginFiles,
  UNIFIED_MARKER_FILE,
  UNIFIED_TOKEN_FILE,
} from '../lib/credential-files.js'
import {
  hasDualChannelCredentials,
  persistRefreshedCredentialFile,
  readStoredCredential,
  writeSlotCredentialFile,
} from '../lib/credential.js'
import { EMPTY_INPUT_CONTINUATION, replayPromptWithStats } from '../lib/history.js'
import {
  loginArgs,
  supportsUnifiedLogin,
  syncOAuthToken,
  usageCommand,
} from '../lib/preflight.js'
import { loginCommand, readAccountIdentity } from '../lib/accounts.js'
import { AntigravityRemote } from '../lib/remote.js'
import { AntigravityRuntime, mapError } from '../lib/runtime.js'
import { colorGroupForModel, referenceApiRatesFor } from '../lib/usage-stats.js'
import { parseOAuthBlob, WINCRED_TARGET, WINCRED_UNIFIED_TARGET } from '../lib/wincred.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const runtimes = []

after(async () => {
  for (const r of runtimes) await r.dispose()
})

// ── Item 1: Gemini Helium, DSH 0.4 remote key fallback, onUpdate null guard ──

test('Item 1: Gemini Helium is supported across catalog, cloudcode, and usage-stats', () => {
  assert.ok(FALLBACK_MODELS.some(m => m.id === 'gemini-helium' && m.name === 'Gemini Helium'))
  const dir = mkdtempSync(join(tmpdir(), 'agy-helium-'))
  const catalog = new ModelCatalog(join(dir, 'catalog.json'))
  assert.deepEqual(catalog.effortsFor('gemini-helium'), ['low', 'medium', 'high', 'xhigh'])

  const derived = deriveAccountModels({
    agentModelSorts: [{
      groups: [{
        modelIds: ['gemini-helium-xhigh', 'gemini-helium-high', 'gemini-helium-medium', 'gemini-helium-low', 'gemini-3.8-flash'],
      }],
    }],
    models: {
      'gemini-helium-xhigh': { displayName: 'Gemini Helium (XHigh)', maxTokens: 1_048_576 },
      'gemini-helium-high': { displayName: 'Gemini Helium (High)', maxTokens: 1_048_576 },
      'gemini-helium-medium': { displayName: 'Gemini Helium (Medium)', maxTokens: 1_048_576 },
      'gemini-helium-low': { displayName: 'Gemini Helium (Low)', maxTokens: 1_048_576 },
      'gemini-3.8-flash': { displayName: 'Gemini 3.8 Flash', maxTokens: 1_048_576 },
    },
  }, [
    { displayName: 'Gemini Models', buckets: [{ bucketId: 'g-w', window: 'weekly', remainingFraction: 1 }] },
  ], 'ULTRA')

  assert.deepEqual(derived.models.map(m => m.id), ['gemini-helium', 'gemini-3.8-flash'])
  assert.deepEqual(derived.effortsByModel['gemini-helium'], ['low', 'medium', 'high', 'xhigh'])
  assert.equal(summarizeGeminiLabel(derived.models, false), 'Gemini Helium / 3.8')
  assert.equal(colorGroupForModel('gemini-helium'), 'helium')
  assert.deepEqual(referenceApiRatesFor('gemini-helium'), { inputPerM: 3.0, cacheReadPerM: 0.15, cacheWritePerM: 3.0, outputPerM: 15.0 })
})

test('Item 1: client.js resolves DSH 0.4 remote:antigravityAcp first and falls back to remote.antigravityAcp', async () => {
  const clientJs = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  assert.match(clientJs, /function resolveRemoteService\(scope, method\)/)
  assert.match(clientJs, /scope\.get\(`remote:\$\{SERVICE\}`\)/)
  assert.match(clientJs, /scope\.get\(`remote\.\$\{SERVICE\}`\)/)

  // Verify live behavior by extracting and executing resolveRemoteService in an isolated vm sandbox.
  const match = /function resolveRemoteService\(scope, method\)\s*\{[\s\S]*?\n\s*\}/.exec(clientJs)
  assert.ok(match, 'resolveRemoteService definition should exist in lib/client.js')
  const fn = vm.runInNewContext(`const SERVICE = 'antigravityAcp'; (${match[0]})`)

  const colonSvc = { status: () => 'from-colon' }
  const dotSvc = { status: () => 'from-dot', usageStats: () => 'usage-from-dot' }
  const bothScope = { get: key => (key === 'remote:antigravityAcp' ? colonSvc : key === 'remote.antigravityAcp' ? dotSvc : undefined) }
  assert.equal(fn(bothScope, 'status'), colonSvc, 'prefers remote:antigravityAcp when method exists')
  assert.equal(fn(bothScope, 'usageStats'), dotSvc, 'falls back to remote.antigravityAcp when colon service lacks method')

  const legacyScope = { get: key => (key === 'remote.antigravityAcp' ? dotSvc : undefined) }
  assert.equal(fn(legacyScope, 'status'), dotSvc, 'works on DSH 0.2/0.3 dot key')
  assert.equal(fn({ get: () => undefined }, 'status'), undefined)
})

test('Item 1: AcpTurn.onUpdate ignores null, array, and primitive update.content without throwing', () => {
  const turn = new AcpTurn('t1')
  for (const content of [null, undefined, [], 'raw-text', 42, { type: 'image' }]) {
    assert.doesNotThrow(() => {
      turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content })
    })
  }
  assert.equal(turn.hasAnswerText, false)
  turn.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello world' } })
  assert.equal(turn.hasAnswerText, true)
})

// ── Item 2: Streamed soft-error interception & 400 discovery rebuild ─────────

test('Item 2: classifyAgentNotice classifies streamed quota, capacity, auth, and 400 notices without false positives', () => {
  // Marked RESOURCE_EXHAUSTED with quota semantics -> QUOTA; generic -> RATE_LIMIT
  assert.deepEqual(
    classifyAgentNotice('⚠ RESOURCE_EXHAUSTED: Individual quota reached. Resets in 2h.\n', false),
    { kind: 'error', code: 'QUOTA', message: 'RESOURCE_EXHAUSTED: Individual quota reached. Resets in 2h.' },
  )
  assert.deepEqual(
    classifyAgentNotice('⚠ RESOURCE_EXHAUSTED: server overloaded\n', false),
    { kind: 'error', code: 'RATE_LIMIT', message: 'RESOURCE_EXHAUSTED: server overloaded' },
  )

  // Marked quota phrases hold until newline and fail as QUOTA
  assert.deepEqual(classifyAgentNotice('⚠ Individual quota', false), { kind: 'hold' })
  assert.deepEqual(
    classifyAgentNotice('⚠ Individual quota reached. Resets in 45m.\n', false),
    { kind: 'error', code: 'QUOTA', message: 'Individual quota reached. Resets in 45m.' },
  )

  // Unmarked individual quota holds mid-stream, fails on final, never fires on quoted prose
  const unmarked = 'Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 1h.'
  assert.deepEqual(classifyAgentNotice(unmarked, false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice(unmarked, true), { kind: 'error', code: 'QUOTA', message: unmarked })
  assert.deepEqual(
    classifyAgentNotice(`${unmarked} That is the message users see when their bucket empties.`, true),
    { kind: 'emit' },
  )

  // Model capacity exhaustion with license reminder -> QUOTA (NEVER AUTH or RATE_LIMIT)
  const cap = 'You have exhausted your capacity on this model. If you believe this is an error, please confirm that there is a valid license associated with your account.'
  assert.equal(isModelCapacityFailure(cap), true)
  assert.deepEqual(classifyAgentNotice(cap, false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice(cap, true), { kind: 'error', code: 'QUOTA', message: cap })
  assert.equal(mapError(new Error(cap)).code, 'QUOTA')

  // Marked AUTH rejections (including Unified 2.40+ OAuth rejections)
  assert.deepEqual(classifyAgentNotice('⚠ oauth2: "unauthorized_client"\n', false), {
    kind: 'error',
    code: 'AUTH',
    message: 'oauth2: "unauthorized_client"',
  })
  assert.deepEqual(classifyAgentNotice('⚠ UNAUTHENTICATED: credentials expired\n', false), {
    kind: 'error',
    code: 'AUTH',
    message: 'UNAUTHENTICATED: credentials expired',
  })
  assert.equal(mapError(new Error('oauth2: "unauthorized_client"')).code, 'AUTH')
  assert.equal(mapError(new Error('GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT')).code, 'AUTH')

  // Marked INVALID_ARGUMENT (code 400) -> INVALID_REQUEST; normal prose mentioning 400 emits
  assert.deepEqual(classifyAgentNotice(`⚠ ${INVALID_ARGUMENT_NOTICE}\n`, false), {
    kind: 'error',
    code: 'INVALID_REQUEST',
    message: INVALID_ARGUMENT_NOTICE,
  })
  assert.deepEqual(
    classifyAgentNotice(`The server returned ${INVALID_ARGUMENT_NOTICE} during testing.`, true),
    { kind: 'emit' },
  )
})

function makeMockAcpChild(onPrompt) {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let resolveExit
  const exited = new Promise(r => { resolveExit = r })
  let buf = ''
  let nextSess = 1
  const send = obj => stdout.write(`${JSON.stringify(obj)}\n`)

  stdin.on('data', chunk => {
    buf += chunk.toString('utf8')
    let nl
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim()
      buf = buf.slice(nl + 1)
      if (!line) continue
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') {
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, agentInfo: { name: 'mock-agy', version: '1.6.0' } },
        })
      } else if (msg.method === 'session/new') {
        const sessionId = `mock-s${nextSess++}`
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId,
            configOptions: [
              { id: 'model', category: 'model', currentValue: 'gemini-4-argon', options: [{ value: 'gemini-4-argon', name: 'Gemini 4 Argon' }] },
              { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }] },
            ],
          },
        })
      } else if (msg.method === 'session/set_config_option') {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      } else if (msg.method === 'session/prompt') {
        void Promise.resolve(onPrompt(msg, send))
      } else if (msg.id !== undefined) {
        send({ jsonrpc: '2.0', id: msg.id, result: {} })
      }
    }
  })

  return {
    stdin,
    stdout,
    exited,
    terminate: () => {
      stdin.end()
      stdout.end()
      resolveExit({ code: 0, signal: null })
    },
    stderrTail: () => '',
  }
}

test('Item 2: runtime fails over to the next healthy account on streamed AUTH and capacity exhaustion', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-stream-failover-'))
  const spawnedFor = []
  let mode = 'auth'

  const runtime = new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: join(here, 'fake-agy.mjs'),
      home,
      accounts: [
        { id: 'acc-a', displayName: 'A', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        { id: 'acc-b', displayName: 'B', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 },
      ],
      contextWindow: 0,
      defaultEffort: 'high',
      autoPatch: false,
      patchScript: join(home, 'missing.py'),
      maxLiveSessions: 8,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 20,
      keepAliveMs: 1_000,
      longDecodeContinuations: 2,
      warmup: false,
      quotaTtlMs: 60_000,
      promptCloak: false,
    },
    spawnAcp: (_argv, _cwd, env) => {
      const isA = String(env?.HOME ?? '').includes('acc-a')
      spawnedFor.push(isA ? 'acc-a' : 'acc-b')
      return makeMockAcpChild((msg, send) => {
        const sid = msg.params.sessionId
        if (isA) {
          const notice = mode === 'auth'
            ? '⚠ UNAUTHENTICATED: token revoked\n'
            : 'You have exhausted your capacity on this model. If you believe this is an error, please confirm that there is a valid license associated with your account.'
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: notice } } } })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        } else {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Served by acc-b (${mode})` } } } })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        }
      })
    },
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(runtime)

  // 1) Streamed AUTH failure on acc-a records authError and fails over cleanly to acc-b.
  let text = ''
  for await (const chunk of runtime.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-auth-fo',
    purpose: 'main',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
  })) {
    if (chunk.type === 'text-delta') text += chunk.text
  }
  assert.equal(text, 'Served by acc-b (auth)')
  const rowA = runtime.accounts().find(a => a.id === 'acc-a')
  assert.match(rowA?.authError ?? '', /UNAUTHENTICATED/i)

  // 2) Streamed capacity failure on a fresh runtime parks acc-a on quota (NOT authError) and fails over to acc-b.
  mode = 'capacity'
  const home2 = mkdtempSync(join(tmpdir(), 'agy-cap-failover-'))
  const runtime2 = new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: join(here, 'fake-agy.mjs'),
      home: home2,
      accounts: [
        { id: 'acc-a', displayName: 'A', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        { id: 'acc-b', displayName: 'B', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 },
      ],
      contextWindow: 0,
      defaultEffort: 'high',
      autoPatch: false,
      patchScript: join(home2, 'missing.py'),
      maxLiveSessions: 8,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 20,
      keepAliveMs: 1_000,
      longDecodeContinuations: 2,
      warmup: false,
      quotaTtlMs: 60_000,
      promptCloak: false,
    },
    spawnAcp: (_argv, _cwd, env) => {
      const isA = String(env?.HOME ?? '').includes('acc-a')
      return makeMockAcpChild((msg, send) => {
        const sid = msg.params.sessionId
        if (isA) {
          send({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'text', text: 'You have exhausted your capacity on this model. If you believe this is an error, please confirm that there is a valid license associated with your account.' },
              },
            },
          })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        } else {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Served by acc-b (capacity)' } } } })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        }
      })
    },
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(runtime2)

  let text2 = ''
  for await (const chunk of runtime2.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-cap-fo',
    purpose: 'main',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
  })) {
    if (chunk.type === 'text-delta') text2 += chunk.text
  }
  assert.equal(text2, 'Served by acc-b (capacity)')
  const capRowA = runtime2.accounts().find(a => a.id === 'acc-a')
  assert.equal(capRowA?.authError, undefined, 'capacity exhaustion must never mark authError')
  assert.ok((capRowA?.cooldowns?.length ?? 0) > 0, 'capacity exhaustion should park quota cooldown')
})

test('Item 2: single-shot INVALID_ARGUMENT (400) after read-only tool discovery emits retryable ACP_SESSION_REBUILD and replays cleanly', async () => {
  // 1) Verify adapter retry policy includes ACP_SESSION_REBUILD but not generic INVALID_REQUEST
  const dummyAdapter = new AntigravityAdapter({}, 'Antigravity', () => true)
  const retryPolicy = dummyAdapter.providerRetryPolicy('antigravity')
  assert.ok(retryPolicy.retryableCodes.includes('ACP_SESSION_REBUILD'))
  assert.ok(!retryPolicy.retryableCodes.includes('INVALID_REQUEST'))

  // 2) Verify replayPromptWithStats skips registry-only tool-addition developer tail
  const replayed = await replayPromptWithStats(
    [
      { id: 'u1', role: 'user', content: [{ type: 'text', text: 'read pdf' }], source: { kind: 'user' } },
      { id: 'a1', role: 'assistant', content: [{ type: 'tool-call', id: 'c1', name: 'tool_list', arguments: '{}' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' } },
      { id: 't1', role: 'tool', toolCallId: 'c1', isError: false, content: [{ type: 'text', text: 'ops_read_pdf' }], source: { kind: 'tool', callId: 'c1' } },
    ],
    [
      { id: 'd1', role: 'developer', content: [{ type: 'tool-addition', toolName: 'ops_read_pdf' }], source: { kind: 'tool-registry' } },
    ],
    async () => ({ data: 'aW1n', mimeType: 'image/png' }),
  )
  const fullText = replayed.blocks.map(b => (b.type === 'text' ? b.text : '')).join('')
  assert.ok(fullText.includes(EMPTY_INPUT_CONTINUATION), 'registry-only tail should use EMPTY_INPUT_CONTINUATION')

  // 3) End-to-end discovery 400 -> ACP_SESSION_REBUILD -> fresh session success
  const home = mkdtempSync(join(tmpdir(), 'agy-discovery-400-'))
  let sessionCount = 0
  let mcpEntry
  let capturedMcpToolsOnRebuild = []

  const mcpPost = async (url, headers, payload) => {
    const h = { 'content-type': 'application/json' }
    for (const pair of headers ?? []) h[pair.name] = pair.value
    const res = await fetch(url, { method: 'POST', headers: h, body: JSON.stringify(payload) })
    const raw = await res.text()
    const dataLine = raw.split(/\r?\n/).find(l => l.startsWith('data: '))
    return JSON.parse(dataLine ? dataLine.slice('data: '.length) : raw)
  }

  const runtime = new AntigravityRuntime({
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: join(here, 'fake-agy.mjs'),
      home,
      accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
      contextWindow: 0,
      defaultEffort: 'high',
      autoPatch: false,
      patchScript: join(home, 'missing.py'),
      maxLiveSessions: 8,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 20,
      keepAliveMs: 1_000,
      longDecodeContinuations: 2,
      warmup: false,
      quotaTtlMs: 60_000,
      promptCloak: false,
    },
    spawnAcp: () => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      let resolveExit
      const exited = new Promise(r => { resolveExit = r })
      let buf = ''
      const send = obj => stdout.write(`${JSON.stringify(obj)}\n`)

      stdin.on('data', chunk => {
        buf += chunk.toString('utf8')
        let nl
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim()
          buf = buf.slice(nl + 1)
          if (!line) continue
          const msg = JSON.parse(line)
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } }, agentInfo: { name: 'mock-agy', version: '1.6.0' } } })
          } else if (msg.method === 'session/new') {
            sessionCount += 1
            mcpEntry = msg.params.mcpServers?.[0]
            const sid = `disc-s${sessionCount}`
            void (async () => {
              if (mcpEntry) {
                await mcpPost(mcpEntry.url, mcpEntry.headers, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'mock', version: '1' } } })
                const listed = await mcpPost(mcpEntry.url, mcpEntry.headers, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })
                if (sessionCount === 2) capturedMcpToolsOnRebuild = (listed.result?.tools ?? []).map(t => t.name)
              }
              send({
                jsonrpc: '2.0',
                id: msg.id,
                result: {
                  sessionId: sid,
                  configOptions: [
                    { id: 'model', category: 'model', currentValue: 'gemini-4-argon', options: [{ value: 'gemini-4-argon', name: 'Gemini 4 Argon' }] },
                    { id: 'thought_level', category: 'thought_level', currentValue: 'high', options: [{ value: 'high', name: 'High' }] },
                  ],
                },
              })
            })()
          } else if (msg.method === 'session/set_config_option') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          } else if (msg.method === 'session/prompt') {
            const sid = msg.params.sessionId
            if (sid === 'disc-s1') {
              void (async () => {
                // Call tool_list via MCP bridge, then once tool result arrives, stream INVALID_ARGUMENT 400!
                await mcpPost(mcpEntry.url, mcpEntry.headers, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'tool_list', arguments: {} } })
                send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `⚠ ${INVALID_ARGUMENT_NOTICE}\n` } } } })
                send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
              })()
            } else {
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Recovered on rebuilt session!' } } } })
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            }
          } else if (msg.id !== undefined) {
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        }
      })

      return { stdin, stdout, exited, terminate: () => { stdin.end(); stdout.end(); resolveExit({ code: 0, signal: null }) }, stderrTail: () => '' }
    },
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(runtime)

  const baseTool = { name: 'tool_list', description: 'List tools', parameters: { type: 'object', properties: {} } }
  const discoveredTool = { name: 'ops_read_pdf', description: 'Read PDF', parameters: { type: 'object', properties: {} } }

  // Step 1: agent calls tool_list
  let toolCallBlock
  for await (const chunk of runtime.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-disc-400',
    purpose: 'main',
    tools: [baseTool],
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'inspect pdf' }], source: { kind: 'user' } }],
  })) {
    if (chunk.type === 'block-end' && chunk.block.type === 'tool-call') toolCallBlock = chunk.block
  }
  assert.ok(toolCallBlock && toolCallBlock.name === 'tool_list')

  // Step 2: deliver tool result + newly discovered tool; agy streams INVALID_ARGUMENT 400 -> ACP_SESSION_REBUILD
  const step2Messages = [
    { id: 'u1', role: 'user', content: [{ type: 'text', text: 'inspect pdf' }], source: { kind: 'user' } },
    { id: 'a1', role: 'assistant', content: [toolCallBlock], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' } },
    { id: 't1', role: 'tool', toolCallId: toolCallBlock.id, isError: false, content: [{ type: 'text', text: 'ops_read_pdf' }], source: { kind: 'tool', callId: toolCallBlock.id } },
    { id: 'd1', role: 'developer', content: [{ type: 'tool-addition', toolName: 'ops_read_pdf' }], source: { kind: 'tool-registry' } },
  ]
  let rebuildErr
  try {
    for await (const _chunk of runtime.stream({
      model: 'gemini-4-argon',
      sessionId: 'sess-disc-400',
      purpose: 'main',
      tools: [baseTool, discoveredTool],
      messages: step2Messages,
    })) {
      // consume
    }
  } catch (err) {
    rebuildErr = err
  }
  assert.equal(rebuildErr?.code, 'ACP_SESSION_REBUILD')

  // Step 3: DSH retries the identical step -> rebuilt session mounts ops_read_pdf and completes!
  let finalAnswer = ''
  for await (const chunk of runtime.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-disc-400',
    purpose: 'main',
    tools: [baseTool, discoveredTool],
    messages: step2Messages,
  })) {
    if (chunk.type === 'text-delta') finalAnswer += chunk.text
  }
  assert.equal(finalAnswer, 'Recovered on rebuilt session!')
  assert.equal(sessionCount, 2)
  assert.ok(capturedMcpToolsOnRebuild.includes('ops_read_pdf'), 'rebuilt ACP session must mount newly discovered tools')
})

// ── Item 3: Antigravity 2.40+ Unified Dual-Channel OAuth & Login ─────────────

test('Item 3: credential-files, credential.ts, and accounts.ts resolve Unified 2.40+ and dual-channel logins cleanly', async () => {
  const rootDir = mkdtempSync(join(tmpdir(), 'agy-unified-cred-'))
  const homeDir = join(rootDir, 'home')
  const geminiDir = join(rootDir, 'sandbox')
  const appDir = join(geminiDir, 'agy')
  const cliDir = join(homeDir, '.gemini', 'antigravity-cli')
  mkdirSync(cliDir, { recursive: true })
  mkdirSync(appDir, { recursive: true })

  const legacyBlob = JSON.stringify({
    access_token: 'legacy-at',
    refresh_token: 'legacy-rt',
    id_token_email: 'legacy@example.com',
  })
  const unifiedBlob = JSON.stringify({
    unified: true,
    auth_method: 'oauth-personal',
    writer_id: 'agy-cli',
    user_tier: 'g1-pro-tier',
    token: { access_token: 'unified-at', refresh_token: 'unified-rt', expiry: '2099-01-01T00:00:00Z' },
    id_token_email: 'unified@example.com',
  })

  // Write both channels; give legacy a newer timestamp to prove the unified marker wins!
  writeFileSync(join(cliDir, UNIFIED_TOKEN_FILE), unifiedBlob)
  writeFileSync(join(cliDir, UNIFIED_MARKER_FILE), '')
  writeFileSync(join(cliDir, LEGACY_TOKEN_FILE), legacyBlob)
  utimesSync(join(cliDir, UNIFIED_TOKEN_FILE), 1_700_000_100, 1_700_000_100)
  utimesSync(join(cliDir, LEGACY_TOKEN_FILE), 1_700_000_900, 1_700_000_900)

  const resolved = loginFiles(appDir, homeDir, { AGY_UNIFIED_LOGIN: '1' })
  assert.equal(resolved.unified, true)
  assert.equal(resolved.name, UNIFIED_TOKEN_FILE)

  // Explicit AGY_UNIFIED_LOGIN=0 falls back to legacy
  const legacyResolved = loginFiles(appDir, homeDir, { AGY_UNIFIED_LOGIN: '0' })
  assert.equal(legacyResolved.unified, false)
  assert.equal(legacyResolved.name, LEGACY_TOKEN_FILE)

  // syncOAuthToken copies unified token + marker into sandbox
  syncOAuthToken(geminiDir, homeDir, { AGY_UNIFIED_LOGIN: '1' })
  assert.equal(existsSync(join(appDir, UNIFIED_TOKEN_FILE)), true)
  assert.equal(existsSync(join(appDir, UNIFIED_MARKER_FILE)), true)

  const layout = { system: false, homeDir, appDir, env: { AGY_UNIFIED_LOGIN: '1' } }
  const noopRun = async () => ({ code: 1, stdout: '', stderr: '' })
  const read = await readStoredCredential(layout, noopRun, 'linux')
  assert.equal(read?.channel, 'unified')
  assert.equal(read?.storage, 'file')
  assert.equal(await hasDualChannelCredentials(layout, noopRun, 'linux', { channel: 'unified', storage: 'file' }), true)

  const identity = await readAccountIdentity(layout, noopRun, 'linux')
  assert.equal(identity.email, 'unified@example.com')
  assert.equal(identity.hasRefreshToken, true)
  assert.equal(identity.authChannel, 'unified')
  assert.equal(identity.dualChannel, true)

  // persistRefreshedCredentialFile updates the unified file without clobbering legacy
  const persisted = persistRefreshedCredentialFile(appDir, { accessToken: 'unified-at-v2', expiresInSeconds: 3600 }, layout, 'unified')
  assert.equal(persisted, true)
  const refreshedParsed = parseOAuthBlob(readFileSync(join(appDir, UNIFIED_TOKEN_FILE), 'utf8'))
  assert.equal(refreshedParsed?.accessToken, 'unified-at-v2')
  assert.equal(refreshedParsed?.unified, true)
  assert.equal(refreshedParsed?.authMethod, 'oauth-personal')

  // Windows system slot reads gemini:antigravity-unified from WinCred cleanly
  const winRun = async (_argv, _timeout, env) => {
    if (env?.AGY_WINCRED_TARGET === WINCRED_UNIFIED_TARGET) {
      return { code: 0, stdout: `AGY_WINCRED_B64:${Buffer.from(unifiedBlob, 'utf8').toString('base64')}\n`, stderr: '' }
    }
    if (env?.AGY_WINCRED_TARGET === WINCRED_TARGET) {
      return { code: 0, stdout: `AGY_WINCRED_B64:${Buffer.from(legacyBlob, 'utf8').toString('base64')}\n`, stderr: '' }
    }
    return { code: 0, stdout: 'AGY_WINCRED_NOT_FOUND\n', stderr: '' }
  }
  const winAppDir = join(rootDir, 'win-sys-app')
  const winHomeDir = join(rootDir, 'win-sys-home')
  mkdirSync(join(winHomeDir, '.gemini'), { recursive: true })
  writeFileSync(join(winHomeDir, '.gemini', 'antigravity-unified-session'), '')
  const winRead = await readStoredCredential(
    { system: true, homeDir: winHomeDir, appDir: winAppDir },
    winRun,
    'win32',
    () => true,
    { useWindowsCredentialManager: true, syncFileOnWinCredRead: true },
  )
  assert.equal(winRead?.channel, 'unified')
  assert.equal(winRead?.storage, 'wincred')
  assert.equal(existsSync(join(winAppDir, UNIFIED_TOKEN_FILE)), true)

  // writeSlotCredentialFile with unified blob writes unified file + marker
  const isolatedLayout = { system: false, homeDir: join(rootDir, 'iso-home'), appDir: join(rootDir, 'iso-app') }
  writeSlotCredentialFile(isolatedLayout, unifiedBlob, false)
  assert.equal(existsSync(join(isolatedLayout.appDir, UNIFIED_TOKEN_FILE)), true)
  assert.equal(existsSync(join(isolatedLayout.appDir, UNIFIED_MARKER_FILE)), true)
})

test('Item 3: preflight unified login helpers, loginCommand, and remote LoginRequest.channel validation', async () => {
  assert.equal(supportsUnifiedLogin('1.6.0'), true)
  assert.equal(supportsUnifiedLogin('1.5.28'), true)
  assert.equal(supportsUnifiedLogin('1.5.27'), false)
  assert.equal(supportsUnifiedLogin('fake-agy 0.0.1'), false)

  assert.deepEqual(loginArgs('/usr/bin/agy', '1.6.0', 'unified'), { argv: ['/usr/bin/agy', 'login', '--no-browser'], channel: 'unified' })
  assert.deepEqual(loginArgs('/usr/bin/agy', '1.6.0', 'legacy'), { argv: ['/usr/bin/agy', 'login', '--no-browser'], channel: 'legacy' })
  assert.deepEqual(loginArgs('/usr/bin/agy', '1.5.20', 'unified'), { argv: ['/usr/bin/agy', 'acp', '--login'], channel: 'legacy' })
  assert.deepEqual(usageCommand('/usr/bin/agy', '1.6.0'), ['/usr/bin/agy', 'usage', '--json'])
  assert.deepEqual(usageCommand('/usr/bin/agy', 'fake-agy 0.0.1'), ['/usr/bin/agy', '-p', '/usage', '--output-format', 'json'])

  const winIso = {
    id: 'work',
    label: 'Work',
    system: false,
    enabled: true,
    homeDir: 'C:\\Users\\Me\\.dsh\\accounts\\work\\home',
    geminiDir: 'C:\\Users\\Me\\.dsh\\accounts\\work\\gemini',
    appDir: 'C:\\Users\\Me\\.dsh\\accounts\\work\\gemini\\agy',
    workspace: 'C:\\Users\\Me\\.dsh\\accounts\\work\\ws',
    logFile: 'C:\\Users\\Me\\.dsh\\accounts\\work\\acp.log',
    contextWindow: 0,
    visibleModels: [],
    priority: 1,
    weight: 1,
    env: {},
  }
  const winUnifiedCmd = loginCommand(winIso, 'G:\\agy\\agy.exe', 'win32', { channel: 'unified', version: '1.6.0' })
  assert.match(winUnifiedCmd, /AGY_CLI_FORCE_FILE_TOKEN_STORAGE='1'/)
  assert.match(winUnifiedCmd, /AGY_UNIFIED_LOGIN='1'/)
  assert.match(winUnifiedCmd, /login --no-browser/)

  const winLegacyCmd = loginCommand(winIso, 'G:\\agy\\agy.exe', 'win32', { channel: 'legacy', version: '1.6.0' })
  assert.match(winLegacyCmd, /AGY_UNIFIED_LOGIN='0'/)

  // Remote login forwards channel and rejects invalid channel
  const calls = []
  const fakeCtx = Object.assign(new EventEmitter(), {
    provide: () => undefined,
    accessor: () => undefined,
    get: () => undefined,
    effect: () => () => undefined,
  })
  // Validate via AntigravityRemote prototype method with stub runtime
  const remote = Object.create(AntigravityRemote.prototype)
  remote.options = {
    runtime: {
      beginLogin: async (accountId, channel) => {
        calls.push({ accountId, channel })
        return { accountId, url: 'https://accounts.google.com/o/oauth2/auth', command: 'agy login', channel: channel ?? 'unified' }
      },
    },
  }
  await remote.login({ accountId: 'acc-1', channel: 'legacy' })
  assert.deepEqual(calls, [{ accountId: 'acc-1', channel: 'legacy' }])
  assert.throws(() => remote.login({ accountId: 'acc-1', channel: 'bogus' }), /channel/)
  assert.ok(fakeCtx)
})

test('Item 3: cloudcode sends X-Aicode-Account-Track for Unified consumer tokens, flips on track mismatch, and raises AuthRejectedError on unauthorized_client', async () => {
  assert.match(buildHubUserAgent('win32', 'x64'), /antigravity\/hub\/2\.42\.0.*os_type=windows; arch=amd64/)

  const dir = mkdtempSync(join(tmpdir(), 'agy-cc-unified-'))
  const appDir = join(dir, 'agy')
  const homeDir = join(dir, 'home')
  mkdirSync(appDir, { recursive: true })
  mkdirSync(homeDir, { recursive: true })

  const unifiedCred = JSON.stringify({
    unified: true,
    auth_method: 'oauth-personal',
    token: { access_token: 'at-unified', refresh_token: 'rt-unified', expiry: '2099-01-01T00:00:00Z' },
    id_token_email: 'u@example.com',
  })
  writeFileSync(join(appDir, UNIFIED_TOKEN_FILE), unifiedCred)
  writeFileSync(join(appDir, UNIFIED_MARKER_FILE), '')

  const parsed = parseStoredOAuthCredential(unifiedCred, { channel: 'unified' })
  assert.equal(parsed?.unified, true)
  assert.equal(parsed?.authMethod, 'oauth-personal')
  assert.equal(parsed?.isGcpTos, undefined)

  assert.equal(isTrackMismatchError({ status: 403, body: { error: { message: 'GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT' } } }), true)
  assert.equal(isTrackMismatchError({ status: 403, body: { error: { details: [{ reason: 'VALIDATION_REQUIRED' }] } } }), false)

  // First loadCodeAssist sends x-aicode-account-track: consumer -> gets GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT -> flips and succeeds without track header!
  const seenHeaders = []
  const inspected = await inspectCloudCodeAccount({
    layout: {
      id: 'default', label: 'Default', system: true, enabled: true,
      homeDir, geminiDir: dir, appDir, workspace: dir, logFile: join(dir, 'acp.log'),
      contextWindow: 0, visibleModels: [], priority: 1, weight: 1, env: {},
    },
    runCommand: async () => ({ code: 1, stdout: '', stderr: '' }),
    platform: 'linux',
    transport: async (url, headers) => {
      seenHeaders.push({ url, track: headers['x-aicode-account-track'] })
      if (url.endsWith(':loadCodeAssist')) {
        if (headers['x-aicode-account-track'] === 'consumer') {
          return { status: 403, body: { error: { message: 'GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT' } } }
        }
        return { status: 200, body: { cloudaicompanionProject: 'proj-1', paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } }
      }
      if (url.endsWith(':retrieveUserQuotaSummary')) {
        return { status: 200, body: { quotaGroups: [] } }
      }
      return { status: 200, body: { models: {} } }
    },
  })
  assert.equal(inspected?.subscriptionTier, 'PRO')
  assert.equal(seenHeaders[0].track, 'consumer', 'first loadCodeAssist should send consumer track for Unified personal token')
  assert.equal(seenHeaders[1].track, undefined, 'flipped retry should omit consumer track')
  assert.equal(seenHeaders[2].track, undefined, 'subsequent quota/models requests should keep flipped track')

  // Expired Unified token refresh tries 884 client first, and throws AuthRejectedError when all clients return unauthorized_client
  const expiredUnified = JSON.stringify({
    unified: true,
    token: { access_token: '', refresh_token: 'rt-dead', expiry: '2020-01-01T00:00:00Z' },
    id_token_email: 'dead@example.com',
  })
  writeFileSync(join(appDir, UNIFIED_TOKEN_FILE), expiredUnified)
  const triedClients = []
  await assert.rejects(
    () => inspectCloudCodeAccount({
      layout: {
        id: 'default', label: 'Default', system: true, enabled: true,
        homeDir, geminiDir: dir, appDir, workspace: dir, logFile: join(dir, 'acp.log'),
        contextWindow: 0, visibleModels: [], priority: 1, weight: 1, env: {},
      },
      runCommand: async () => ({ code: 1, stdout: '', stderr: '' }),
      platform: 'linux',
      transport: async (_url, _headers, body) => {
        const cid = new URLSearchParams(body).get('client_id')
        triedClients.push(cid)
        return { status: 401, body: { error: 'unauthorized_client' } }
      },
    }),
    err => err instanceof AuthRejectedError && /unauthorized_client/i.test(err.message),
  )
  assert.ok(triedClients[0]?.startsWith('884354919052-'), 'Unified token refresh must try the 884 Unified OAuth client first')
})
