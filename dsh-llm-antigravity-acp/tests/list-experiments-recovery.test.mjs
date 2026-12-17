// Behavioral regression tests for Unit 3 (Direction 0: agy 1.5.27 ListExperiments boot failure detection & recovery).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync, appendFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { AntigravityRuntime } from '../lib/runtime.js'
import { SessionStore } from '../lib/session-store.js'
import { digest } from '../lib/util.js'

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

const neonModels = {
  availableModels: [{ modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon High' }],
  currentModelId: 'gemini-4-neon-high',
}

const defaultRunCmd = async (argv) => ({
  code: 0,
  stdout: argv.includes('--version') ? 'antigravity 1.5.27\n' : '{}',
  stderr: '',
})

test('session/load detects ListExperiments EOF in worker log, closes poisoned worker, retries load, and keeps persisted session', async () => {
  const home = makeTmpDir('agy-u3-load-recover')
  let rt
  try {
    const bin = makeFakeBinary(home)
    const geminiDir = join(home, 'accounts', 'acc-1', 'gemini')
    mkdirSync(geminiDir, { recursive: true })
    const logFile = join(geminiDir, 'acp.log')
    writeFileSync(join(geminiDir, 'session-index.json'), JSON.stringify({
      'dsh-persisted': {
        acpSessionId: 'acp-persisted-1',
        accountId: 'acc-1',
        engineMode: 'bridge',
        promptCloak: false,
        sessionCwd: join(geminiDir, 'workspace'),
        systemHash: digest('Base system.'),
        knownIds: ['u-1', 'a-1'],
        advertisedTools: [{ name: 'glob', description: 'Find files', inputSchema: { type: 'object', properties: {} } }],
        knownTools: [],
        issuedIds: [],
        updatedAt: Date.now(),
      },
    }))

    let loadAttempt = 0
    let newCalls = 0
    const closedSessions = []
    const promptedSessions = []
    let retryListedTools = []

    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => {
        writeFileSync(logFile, 'I1210 00:00:00.001 1 options.go:474] Starting ACP front (pid 1000, isJetski=false)\n')
        return makeFakeAcpHandle((msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
          } else if (msg.method === 'session/load') {
            loadAttempt++
            const pid = 2000 + loadAttempt
            appendFileSync(logFile, `I1210 00:00:0${loadAttempt}.100 40 router.go:1059] front: started worker ${loadAttempt} (pid ${pid})\n`)
            const workerLines = [
              `I1210 00:00:0${loadAttempt}.150 70 server.go:238] ACP Request received: session/load`,
              `E1210 00:00:0${loadAttempt}.160 98 errorreport.go:282] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.`,
            ]
            if (loadAttempt === 1) {
              workerLines.push(`E1210 00:00:01.200 70 errorreport.go:282] Failed to poll ListExperiments: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:listExperiments": EOF`)
            }
            workerLines.push(`I1210 00:00:0${loadAttempt}.210 70 session_handlers.go:655] Preloading 1 MCP servers of the session`)
            writeFileSync(`${logFile}.${pid}`, `${workerLines.join('\n')}\n`)
            appendFileSync(logFile, `I1210 00:00:0${loadAttempt}.220 41 router.go:947] front: session ${msg.params.sessionId} served by worker ${loadAttempt}\n`)
            const srv = msg.params.mcpServers?.[0]
            const auth = srv?.headers?.find(h => h.name === 'Authorization')?.value ?? ''
            if (loadAttempt === 2 && srv?.url) {
              void fetch(srv.url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: auth },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
              }).then(r => r.json()).then((res) => {
                retryListedTools = (res.result?.tools ?? []).map(t => t.name)
                send({ jsonrpc: '2.0', id: msg.id, result: { models: neonModels } })
              })
              return
            }
            send({ jsonrpc: '2.0', id: msg.id, result: { models: neonModels } })
          } else if (msg.method === 'session/new') {
            newCalls++
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `acp-new-${newCalls}`, models: neonModels } })
          } else if (msg.method === 'session/close') {
            closedSessions.push(msg.params.sessionId)
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          } else if (msg.method === 'session/prompt') {
            promptedSessions.push(msg.params.sessionId)
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered' } } } })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          }
        })
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    let out = ''
    for await (const c of rt.stream({
      model: 'gemini-4-neon',
      sessionId: 'dsh-persisted',
      messages: [
        { id: 'sys', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
        { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } },
        { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'ok 1' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } },
        { id: 'u-2', role: 'user', content: [{ type: 'text', text: 'turn 2 after restart' }], source: { kind: 'user' } },
      ],
      tools: [],
    })) {
      if (c.type === 'text-delta') out += c.text
    }

    assert.equal(out, 'recovered')
    assert.equal(loadAttempt, 2, 'must detect failed ListExperiments on attempt 1 and retry session/load on worker 2')
    assert.equal(newCalls, 0, 'must recover persisted session without falling back to session/new')
    assert.deepEqual(closedSessions, ['acp-persisted-1'], 'must close poisoned worker 1 before retrying load')
    assert.deepEqual(promptedSessions, ['acp-persisted-1'])
    assert.ok(retryListedTools.includes('glob'), 'retried session/load must still advertise persisted MCP tools')
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('session/new detects bridge-agent fallback / ListExperiments failure, discards poisoned session before prompt, and retries on fresh worker', async () => {
  const home = makeTmpDir('agy-u3-new-recover')
  let rt
  try {
    const bin = makeFakeBinary(home)
    const geminiDir = join(home, 'accounts', 'acc-1', 'gemini')
    mkdirSync(geminiDir, { recursive: true })
    const logFile = join(geminiDir, 'acp.log')

    let newAttempt = 0
    const closedSessions = []
    const promptedSessions = []
    let retryListedTools = []

    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => {
        writeFileSync(logFile, 'I1210 00:00:00.001 1 options.go:474] Starting ACP front (pid 1100, isJetski=false)\n')
        return makeFakeAcpHandle((msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
          } else if (msg.method === 'session/new') {
            newAttempt++
            const sid = `acp-new-${newAttempt}`
            const pid = 3000 + newAttempt
            appendFileSync(logFile, `I1210 00:00:0${newAttempt}.100 40 router.go:1059] front: started worker ${newAttempt} (pid ${pid})\n`)
            const workerLines = [
              `I1210 00:00:0${newAttempt}.150 70 server.go:238] ACP Request received: session/new`,
              `E1210 00:00:0${newAttempt}.160 98 errorreport.go:282] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.`,
            ]
            if (newAttempt === 1) {
              workerLines.push(`E1210 00:00:01.200 70 errorreport.go:282] Failed to poll ListExperiments: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:listExperiments": EOF`)
              workerLines.push(`W1210 00:00:01.210 70 session_handlers.go:155] Agent "dsh-bridge" not found, falling back to default`)
            }
            workerLines.push(`I1210 00:00:0${newAttempt}.220 70 server.go:1368] Created conversation ${sid}`)
            writeFileSync(`${logFile}.${pid}`, `${workerLines.join('\n')}\n`)
            appendFileSync(logFile, `I1210 00:00:0${newAttempt}.230 41 router.go:947] front: session ${sid} served by worker ${newAttempt}\n`)
            const srv = msg.params.mcpServers?.[0]
            const auth = srv?.headers?.find(h => h.name === 'Authorization')?.value ?? ''
            if (newAttempt === 2 && srv?.url) {
              void fetch(srv.url, {
                method: 'POST',
                headers: { 'content-type': 'application/json', authorization: auth },
                body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
              }).then(r => r.json()).then((res) => {
                retryListedTools = (res.result?.tools ?? []).map(t => t.name)
                send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, models: neonModels } })
              })
              return
            }
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, models: neonModels } })
          } else if (msg.method === 'session/close') {
            closedSessions.push(msg.params.sessionId)
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          } else if (msg.method === 'session/prompt') {
            promptedSessions.push(msg.params.sessionId)
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'clean-bridge' } } } })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          }
        })
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    let out = ''
    for await (const c of rt.stream({
      model: 'gemini-4-neon',
      sessionId: 'dsh-fresh',
      messages: [
        { id: 'sys', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
        { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
      ],
      tools: [{ name: 'glob', description: 'Find files', parameters: { type: 'object', properties: {} } }],
    })) {
      if (c.type === 'text-delta') out += c.text
    }

    assert.equal(out, 'clean-bridge')
    assert.equal(newAttempt, 2, 'must retry session/new when worker 1 fell back from dsh-bridge')
    assert.deepEqual(closedSessions, ['acp-new-1'], 'must close and discard poisoned session 1 before prompting')
    assert.deepEqual(promptedSessions, ['acp-new-2'], 'must NEVER send a prompt to the poisoned session 1')
    assert.ok(retryListedTools.includes('glob'), 'retried session/new must still advertise all DSH bridge tools')
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('persistent ListExperiments outage during session/load fails closed with TRANSPORT while preserving persisted session binding', async () => {
  const home = makeTmpDir('agy-u3-persistent-outage')
  let rt
  try {
    const bin = makeFakeBinary(home)
    const geminiDir = join(home, 'accounts', 'acc-1', 'gemini')
    mkdirSync(geminiDir, { recursive: true })
    const logFile = join(geminiDir, 'acp.log')
    const indexPath = join(geminiDir, 'session-index.json')
    writeFileSync(indexPath, JSON.stringify({
      'dsh-keep': {
        acpSessionId: 'acp-keep-1',
        accountId: 'acc-1',
        engineMode: 'bridge',
        promptCloak: false,
        sessionCwd: join(geminiDir, 'workspace'),
        systemHash: digest('Base system.'),
        knownIds: ['u-1', 'a-1'],
        advertisedTools: [],
        knownTools: [],
        issuedIds: [],
        updatedAt: Date.now(),
      },
    }))

    let loadAttempts = 0
    let newCalls = 0
    let promptCalls = 0

    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => {
        writeFileSync(logFile, 'I1210 00:00:00.001 1 options.go:474] Starting ACP front (pid 1200, isJetski=false)\n')
        return makeFakeAcpHandle((msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
          } else if (msg.method === 'session/load') {
            loadAttempts++
            const pid = 4000 + loadAttempts
            appendFileSync(logFile, `I1210 00:00:0${loadAttempts}.100 40 router.go:1059] front: started worker ${loadAttempts} (pid ${pid})\n`)
            writeFileSync(`${logFile}.${pid}`, [
              `I1210 00:00:0${loadAttempts}.150 70 server.go:238] ACP Request received: session/load`,
              `E1210 00:00:0${loadAttempts}.200 70 errorreport.go:282] Failed to poll ListExperiments: request failed (code 500): internal error`,
            ].join('\n') + '\n')
            appendFileSync(logFile, `I1210 00:00:0${loadAttempts}.220 41 router.go:947] front: session ${msg.params.sessionId} served by worker ${loadAttempts}\n`)
            send({ jsonrpc: '2.0', id: msg.id, result: { models: neonModels } })
          } else if (msg.method === 'session/new') {
            newCalls++
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-wrong-new', models: neonModels } })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          } else if (msg.method === 'session/prompt') {
            promptCalls++
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          }
        })
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    let caught = null
    try {
      for await (const _ of rt.stream({
        model: 'gemini-4-neon',
        sessionId: 'dsh-keep',
        messages: [
          { id: 'sys', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
          { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } },
          { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'ok 1' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } },
          { id: 'u-2', role: 'user', content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } },
        ],
        tools: [],
      })) {}
    } catch (error) {
      caught = error
    }

    assert.ok(caught, 'must fail closed with retryable TRANSPORT error when ListExperiments stays down')
    assert.equal(caught.code, 'TRANSPORT')
    assert.equal(promptCalls, 0, 'must never prompt a session whose MCP flags failed to load')
    assert.equal(newCalls, 0, 'must not silently wipe and rebuild session during transient ListExperiments outage')
    assert.ok(loadAttempts >= 2, 'must retry session/load before failing closed')

    const storeAfter = new SessionStore(indexPath)
    assert.equal(storeAfter.get('dsh-keep')?.acpSessionId, 'acp-keep-1', 'persisted session binding must stay intact for the next retry')
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('normal pre-auth ListExperiments log lines alone never trigger false retries', async () => {
  const home = makeTmpDir('agy-u3-preauth-ok')
  let rt
  try {
    const bin = makeFakeBinary(home)
    const geminiDir = join(home, 'accounts', 'acc-1', 'gemini')
    mkdirSync(geminiDir, { recursive: true })
    const logFile = join(geminiDir, 'acp.log')
    let newCalls = 0

    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => {
        writeFileSync(logFile, 'I1210 00:00:00.001 1 options.go:474] Starting ACP front (pid 1300, isJetski=false)\n')
        return makeFakeAcpHandle((msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
          } else if (msg.method === 'session/new') {
            newCalls++
            const sid = `acp-ok-${newCalls}`
            appendFileSync(logFile, `I1210 00:00:01.100 40 router.go:1059] front: started worker 1 (pid 5001)\n`)
            writeFileSync(`${logFile}.5001`, [
              `I1210 00:00:01.150 70 server.go:238] ACP Request received: session/new`,
              `E1210 00:00:01.160 98 errorreport.go:282] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.`,
              `E1210 00:00:01.170 99 errorreport.go:282] Failed to poll ListExperiments: error getting token source: You are not logged into Antigravity.`,
              `I1210 00:00:01.200 70 session_handlers.go:655] Preloading 1 MCP servers of the session`,
            ].join('\n') + '\n')
            appendFileSync(logFile, `I1210 00:00:01.210 41 router.go:947] front: session ${sid} served by worker 1\n`)
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: sid, models: neonModels } })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          } else if (msg.method === 'session/prompt') {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          }
        })
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    for await (const _ of rt.stream({
      model: 'gemini-4-neon',
      sessionId: 'dsh-ok',
      messages: [
        { id: 'sys', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
        { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
      ],
      tools: [],
    })) {}

    assert.equal(newCalls, 1, 'normal pre-auth log lines must not trigger unnecessary retries')
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('v0.6.17: agy 1.5.32 admin_disabled=true/mendel_stale=true and FetchAvailableModels EOF are caught as degraded boot and never strip MCP tools', async () => {
  const home = makeTmpDir('agy-v0617-mendel-stale')
  let rt
  try {
    const bin = makeFakeBinary(home)
    const geminiDir = join(home, 'accounts', 'acc-1', 'gemini')
    mkdirSync(geminiDir, { recursive: true })
    const logFile = join(geminiDir, 'acp.log')
    const indexPath = join(geminiDir, 'session-index.json')
    writeFileSync(indexPath, JSON.stringify({
      'dsh-1532': {
        acpSessionId: 'acp-1532',
        accountId: 'acc-1',
        engineMode: 'bridge',
        promptCloak: false,
        sessionCwd: join(geminiDir, 'workspace'),
        systemHash: digest('Base system.'),
        knownIds: ['u-1', 'a-1'],
        advertisedTools: [],
        knownTools: [],
        issuedIds: [],
        updatedAt: Date.now(),
      },
    }))

    let loadAttempt = 0
    const closed = []
    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => {
        writeFileSync(logFile, 'I1217 10:48:39.581 1 options.go:477] Starting ACP front (pid 25940, isJetski=false)\n')
        return makeFakeAcpHandle((msg, send) => {
          if (msg.method === 'initialize') {
            send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
          } else if (msg.method === 'session/load') {
            loadAttempt++
            const pid = 6000 + loadAttempt
            appendFileSync(logFile, `I1217 10:48:3${loadAttempt}.100 40 router.go:1059] front: started worker ${loadAttempt} (pid ${pid})\n`)
            if (loadAttempt === 1) {
              writeFileSync(`${logFile}.${pid}`, [
                `I1217 10:48:39.761 98 server.go:239] ACP Request received: session/load`,
                `E1217 10:48:49.860 98 errorreport.go:271] Failed to poll ListExperiments: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:listExperiments": EOF`,
                `E1217 10:48:49.861 98 errorreport.go:271] Failed to poll FetchAvailableModels: failed to get load code assist response: Post "https://daily-cloudcode-pa.googleapis.com/v1internal:loadCodeAssist": EOF`,
                `I1217 10:48:49.861 296 plugin_admin_controls.go:278] [Admin Control] Plugins disabled by admin controls: true`,
                `I1217 10:48:49.861 294 server.go:8188] [RemoteControl] Mendel flags or policy changed (remote-control-setting-enabled=false, admin_disabled=true, admin_unknown=true, mendel_stale=true, mendel_unknown=false), re-evaluating the connection`,
                `E1217 10:48:49.973 98 server.go:902] failed to get model config: failed to get load code assist response: EOF`,
              ].join('\n') + '\n')
            } else {
              writeFileSync(`${logFile}.${pid}`, [
                `I1217 10:48:55.100 98 server.go:239] ACP Request received: session/load`,
                `I1217 10:48:55.200 186 http_helpers.go:844] URL: https://daily-cloudcode-pa.googleapis.com/v1internal:fetchAvailableModels Trace: 0x1`,
                `I1217 10:48:55.250 327 server.go:8188] [RemoteControl] Mendel flags or policy changed (remote-control-setting-enabled=true, admin_disabled=false, admin_unknown=false, mendel_stale=false, mendel_unknown=false), re-evaluating the connection`,
                `I1217 10:48:55.260 43 session_handlers.go:402] Advertising available models to client: current=gemini-4-neon-high, count=20`,
              ].join('\n') + '\n')
            }
            appendFileSync(logFile, `I1217 10:48:4${loadAttempt}.973 44 router.go:947] front: session ${msg.params.sessionId} served by worker ${loadAttempt}\n`)
            send({ jsonrpc: '2.0', id: msg.id, result: { models: loadAttempt === 1 ? undefined : neonModels } })
          } else if (msg.method === 'session/close') {
            closed.push(msg.params.sessionId)
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          } else if (msg.method === 'session/prompt') {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'healthy-after-retry' } } } })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          }
        })
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    let out = ''
    for await (const c of rt.stream({
      model: 'gemini-4-neon',
      sessionId: 'dsh-1532',
      messages: [
        { id: 'sys', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
        { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } },
        { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'ok 1' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } },
        { id: 'u-2', role: 'user', content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } },
      ],
      tools: [],
    })) {
      if (c.type === 'text-delta') out += c.text
    }
    assert.equal(out, 'healthy-after-retry')
    assert.equal(loadAttempt, 2, 'must reject worker 1 with admin_disabled=true/mendel_stale=true and retry session/load')
    assert.deepEqual(closed, ['acp-1532'])
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('v0.6.17: catalog-less Unknown model ID on set_config_option resets poisoned worker, preserves persisted session, and recovers on retry', async () => {
  const home = makeTmpDir('agy-v0617-unknown-model-id')
  let rt
  try {
    const bin = makeFakeBinary(home)
    const geminiDir = join(home, 'accounts', 'acc-1', 'gemini')
    mkdirSync(geminiDir, { recursive: true })
    const indexPath = join(geminiDir, 'session-index.json')
    writeFileSync(indexPath, JSON.stringify({
      'dsh-cat': {
        acpSessionId: 'acp-cat-1',
        accountId: 'acc-1',
        engineMode: 'bridge',
        promptCloak: false,
        sessionCwd: join(geminiDir, 'workspace'),
        systemHash: digest('Base system.'),
        knownIds: ['u-1', 'a-1'],
        advertisedTools: [],
        knownTools: [],
        issuedIds: [],
        updatedAt: Date.now(),
      },
    }))

    let loadCalls = 0
    let newCalls = 0
    let setConfigCalls = 0
    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => {
        const stdin = new PassThrough()
        const stdout = new PassThrough()
        let resolveExit
        const exited = new Promise(r => { resolveExit = r })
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
            if (msg.method === 'initialize') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })}\n`)
            } else if (msg.method === 'session/load') {
              loadCalls++
              stdout.write(`${JSON.stringify({
                jsonrpc: '2.0',
                id: msg.id,
                result: loadCalls === 1
                  ? { sessionId: 'acp-cat-1', configOptions: [] }
                  : { sessionId: 'acp-cat-1', configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }] },
              })}\n`)
            } else if (msg.method === 'session/new') {
              newCalls++
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-wrong', models: neonModels } })}\n`)
            } else if (msg.method === 'session/set_config_option') {
              setConfigCalls++
              if (setConfigCalls === 1) {
                stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'Unknown model ID: gemini-4-neon' } })}\n`)
              } else {
                stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { configOptions: [{ id: 'model', category: 'model', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }] } })}\n`)
              }
            } else if (msg.method === 'session/close') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} })}\n`)
            } else if (msg.method === 'session/prompt') {
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'recovered-from-unknown-model-id' } } } })}\n`)
              stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })}\n`)
            }
          }
        })
        return {
          stdin,
          stdout,
          exited,
          terminate: () => { stdin.end(); stdout.end(); resolveExit({ code: 0, signal: 'SIGTERM' }) },
          stderrTail: () => '',
        }
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const req = {
      model: 'gemini-4-neon',
      sessionId: 'dsh-cat',
      messages: [
        { id: 'sys', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
        { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } },
        { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'ok 1' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } },
        { id: 'u-2', role: 'user', content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } },
      ],
      tools: [],
    }
    await assert.rejects(
      async () => { for await (const _ of rt.stream(req)) {} },
      (err) => err?.code === 'TRANSPORT' && /Unknown model ID/i.test(err?.message ?? ''),
    )
    const storeMid = new SessionStore(indexPath)
    assert.equal(storeMid.get('dsh-cat')?.acpSessionId, 'acp-cat-1', 'persisted session must survive catalog-less Unknown model ID reset')

    let out = ''
    for await (const c of rt.stream(req)) {
      if (c.type === 'text-delta') out += c.text
    }
    assert.equal(out, 'recovered-from-unknown-model-id')
    assert.equal(loadCalls, 2, 'retry must re-run session/load on a fresh worker')
    assert.equal(newCalls, 0, 'must never wipe persisted session and fall back to session/new')
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('v0.6.17: transient session/load timeout preserves persisted session binding instead of falling back to session/new', async () => {
  const home = makeTmpDir('agy-v0617-load-timeout')
  let rt
  try {
    const bin = makeFakeBinary(home)
    const geminiDir = join(home, 'accounts', 'acc-1', 'gemini')
    mkdirSync(geminiDir, { recursive: true })
    const indexPath = join(geminiDir, 'session-index.json')
    writeFileSync(indexPath, JSON.stringify({
      'dsh-to': {
        acpSessionId: 'acp-to-1',
        accountId: 'acc-1',
        engineMode: 'bridge',
        promptCloak: false,
        sessionCwd: join(geminiDir, 'workspace'),
        systemHash: digest('Base system.'),
        knownIds: ['u-1', 'a-1'],
        advertisedTools: [],
        knownTools: [],
        issuedIds: [],
        updatedAt: Date.now(),
      },
    }))

    let loadCalls = 0
    let newCalls = 0
    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => makeFakeAcpHandle((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
        } else if (msg.method === 'session/load') {
          loadCalls++
          if (loadCalls === 1) {
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'net/http: TLS handshake timeout' } })
          } else {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-to-1', models: neonModels } })
          }
        } else if (msg.method === 'session/new') {
          newCalls++
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-wrong-new', models: neonModels } })
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'resumed-after-timeout' } } } })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        }
      }),
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const req = {
      model: 'gemini-4-neon',
      sessionId: 'dsh-to',
      messages: [
        { id: 'sys', role: 'system', content: [{ type: 'text', text: 'Base system.' }], source: { kind: 'system-prompt' } },
        { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'turn 1' }], source: { kind: 'user' } },
        { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'ok 1' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } },
        { id: 'u-2', role: 'user', content: [{ type: 'text', text: 'turn 2' }], source: { kind: 'user' } },
      ],
      tools: [],
    }
    await assert.rejects(
      async () => { for await (const _ of rt.stream(req)) {} },
      (err) => err?.code === 'TIMEOUT',
    )
    assert.equal(newCalls, 0, 'transient TLS timeout on session/load must NOT fall back to session/new')
    assert.equal(new SessionStore(indexPath).get('dsh-to')?.acpSessionId, 'acp-to-1')

    let out = ''
    for await (const c of rt.stream(req)) {
      if (c.type === 'text-delta') out += c.text
    }
    assert.equal(out, 'resumed-after-timeout')
    assert.equal(loadCalls, 2)
    assert.equal(newCalls, 0)
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})
