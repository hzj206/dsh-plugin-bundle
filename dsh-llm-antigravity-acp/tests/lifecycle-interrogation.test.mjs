// Behavioral regression tests for Unit 1 (slot & login subprocess lifecycle under races).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomBytes } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { AntigravityRuntime } from '../lib/runtime.js'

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
  const state = { terminated: false }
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
      handler(msg, (reply) => {
        if (!state.terminated && !stdout.writableEnded) stdout.write(`${JSON.stringify(reply)}\n`)
      })
    }
  })
  return {
    state,
    handle: {
      stdin,
      stdout,
      exited,
      terminate: () => {
        if (state.terminated) return
        state.terminated = true
        stdin.end()
        stdout.end()
        resolveExit({ code: 0, signal: 'SIGTERM' })
      },
      stderrTail: () => '',
    },
  }
}

function makeFakeLoginChild() {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  let resolveExit
  const exited = new Promise(r => { resolveExit = r })
  const state = { terminated: false }
  return {
    state,
    emitUrl: (url) => {
      if (!state.terminated && !stdout.writableEnded) stdout.write(`Open this URL: ${url}\n`)
    },
    handle: {
      stdin,
      stdout,
      exited,
      terminate: () => {
        if (state.terminated) return
        state.terminated = true
        stdin.end()
        stdout.end()
        resolveExit({ code: 0, signal: 'SIGTERM' })
      },
      stderrTail: () => '',
    },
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

test('removing an account while startSlot is awaiting initialize terminates its subprocess instead of leaking it', async () => {
  const home = makeTmpDir('agy-u1-remove')
  try {
    const bin = makeFakeBinary(home)
    const spawned = []
    let releaseInit
    let markInit
    const initReached = new Promise(r => { markInit = r })

    const rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        { id: 'acc-2', displayName: 'A2', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: (argv) => {
        const fake = makeFakeAcpHandle((msg, send) => {
          if (msg.method === 'initialize') {
            releaseInit = () => send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
            markInit()
          } else if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 's-1', models: neonModels } })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        })
        spawned.push({ argv, state: fake.state })
        return fake.handle
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const warmP = rt.warmup('acc-1').catch(e => ({ err: String(e) }))
    await initReached

    rt.configure({
      accounts: [
        { id: 'acc-2', displayName: 'A2', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ],
    })
    assert.equal(spawned[0].state.terminated, true, 'in-flight ACP process must be terminated when its account is removed')
    releaseInit()
    await warmP
    await rt.dispose()
    assert.equal(spawned[0].state.terminated, true, 'removed account process must never survive dispose')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('switching engineMode during startSlot cancels stale bridge process and never lets it overwrite native slot', async () => {
  const home = makeTmpDir('agy-u1-mode')
  try {
    const bin = makeFakeBinary(home)
    const spawned = []
    let releaseFirstInit
    let markFirstInit
    const firstInitReached = new Promise(r => { markFirstInit = r })

    const rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: (argv) => {
        const idx = spawned.length
        const fake = makeFakeAcpHandle((msg, send) => {
          if (msg.method === 'initialize') {
            const rel = () => send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
            if (idx === 0) { releaseFirstInit = rel; markFirstInit() }
            else rel()
          } else if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `s-${idx}`, models: neonModels } })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        })
        spawned.push({ idx, hasBridgeFlag: argv.includes('--agent'), state: fake.state })
        return fake.handle
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const w1 = rt.warmup('acc-1').catch(e => ({ err: String(e) }))
    await firstInitReached
    rt.configure({ engineMode: 'native' })
    assert.equal(spawned[0].state.terminated, true, 'stale bridge process must be terminated on engineMode switch')

    await rt.warmup('acc-1')
    releaseFirstInit()
    await w1

    assert.equal(spawned.length, 2)
    assert.equal(spawned[0].hasBridgeFlag, true)
    assert.equal(spawned[1].hasBridgeFlag, false)
    assert.equal(spawned[0].state.terminated, true, 'stale bridge process must stay terminated')
    assert.equal(spawned[1].state.terminated, false, 'active native process must stay alive before dispose')

    await rt.dispose()
    assert.equal(spawned[1].state.terminated, true, 'active native process must be stopped by dispose (never orphaned)')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('changing account proxy env while startSlot is awaiting initialize stops stale process and respawns with new proxy', async () => {
  const home = makeTmpDir('agy-u1-proxy')
  try {
    const bin = makeFakeBinary(home)
    const spawned = []
    let releaseFirstInit
    let markFirstInit
    const firstInitReached = new Promise(r => { markFirstInit = r })

    const rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: { HTTPS_PROXY: 'http://127.0.0.1:1111' }, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: (_argv, _cwd, env) => {
        const idx = spawned.length
        const fake = makeFakeAcpHandle((msg, send) => {
          if (msg.method === 'initialize') {
            const rel = () => send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
            if (idx === 0) { releaseFirstInit = rel; markFirstInit() }
            else rel()
          } else if (msg.method === 'session/new') {
            send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `s-${idx}`, models: neonModels } })
          } else if (msg.method === 'session/close') {
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        })
        spawned.push({ proxy: env?.HTTPS_PROXY, state: fake.state })
        return fake.handle
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const w1 = rt.warmup('acc-1').catch(e => ({ err: String(e) }))
    await firstInitReached
    rt.configure({
      accounts: [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: { HTTPS_PROXY: 'http://127.0.0.1:2222' }, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ],
    })
    assert.equal(spawned[0].state.terminated, true, 'in-flight process with old proxy must be terminated')
    releaseFirstInit()
    await w1

    await rt.warmup('acc-1')
    assert.deepEqual(spawned.map(s => s.proxy), ['http://127.0.0.1:1111', 'http://127.0.0.1:2222'])
    await rt.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('concurrent beginLogin calls for the same account terminate superseded login subprocess instead of leaking it', async () => {
  const home = makeTmpDir('agy-u1-login-race')
  try {
    const bin = makeFakeBinary(home)
    const children = []
    const rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => {
        const c = makeFakeLoginChild()
        children.push(c)
        return c.handle
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const p1 = rt.beginLogin('acc-1').catch(e => ({ err: String(e) }))
    // Wait until child 0 is spawned
    while (children.length < 1) await new Promise(r => setTimeout(r, 5))
    const p2 = rt.beginLogin('acc-1')
    while (children.length < 2) await new Promise(r => setTimeout(r, 5))

    assert.equal(children[0].state.terminated, true, 'superseded in-flight login child must be terminated immediately')
    children[1].emitUrl('https://accounts.google.com/o/oauth2/auth?state=2')
    const [r1, r2] = await Promise.all([p1, p2])
    assert.ok('err' in r1, 'superseded beginLogin must reject instead of returning a dead ticket')
    assert.equal(r2.url, 'https://accounts.google.com/o/oauth2/auth?state=2')

    await rt.dispose()
    assert.equal(children[0].state.terminated, true)
    assert.equal(children[1].state.terminated, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('removing an account terminates its open login subprocess immediately', async () => {
  const home = makeTmpDir('agy-u1-login-remove')
  try {
    const bin = makeFakeBinary(home)
    const children = []
    const rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        { id: 'acc-2', displayName: 'A2', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: defaultRunCmd,
      spawnAcp: () => {
        const c = makeFakeLoginChild()
        children.push(c)
        return c.handle
      },
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    const p1 = rt.beginLogin('acc-1')
    while (children.length < 1) await new Promise(r => setTimeout(r, 5))
    children[0].emitUrl('https://accounts.google.com/o/oauth2/auth?state=1')
    await p1

    rt.configure({
      accounts: [
        { id: 'acc-2', displayName: 'A2', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ],
    })
    assert.equal(children[0].state.terminated, true, 'removing account must terminate its open login process')
    await rt.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})
