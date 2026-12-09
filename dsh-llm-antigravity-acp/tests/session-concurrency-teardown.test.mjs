// Behavioral regression tests for Unit 2 (switchActiveAccount concurrency & ACP/MCP teardown draining).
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

test('switchActiveAccount rejects instead of tearing down a stream() turn that starts while readAccountIdentity awaits', async () => {
  const home = makeTmpDir('agy-u2-switch-race')
  let rt
  try {
    const bin = makeFakeBinary(home)
    let releaseIdentity
    let identityReachedResolve = () => {}
    let gateSecurity = false
    let prompt2ReachedResolve
    const prompt2Reached = new Promise(r => { prompt2ReachedResolve = r })
    let releasePrompt2
    let promptCount = 0

    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        { id: 'acc-2', displayName: 'A2', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 },
      ]),
      platform: 'darwin',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: async (argv) => {
        if (argv.includes('--version')) return { code: 0, stdout: 'antigravity 1.5.27\n', stderr: '' }
        if (argv[0] === 'security' && (argv[1] === 'create-keychain' || argv[1] === 'set-keychain-settings' || argv[1] === 'unlock-keychain')) {
          return { code: 0, stdout: '', stderr: '' }
        }
        if (gateSecurity && argv[0] === 'security' && argv.includes('find-generic-password')) {
          identityReachedResolve()
          await new Promise(r => { releaseIdentity = r })
          const blob = Buffer.from(JSON.stringify({ id_token_email: 'acc2@example.com', token: { access_token: 'a', refresh_token: 'r' } })).toString('base64')
          return { code: 0, stdout: `go-keyring-base64:${blob}\n`, stderr: '' }
        }
        return { code: 1, stdout: '', stderr: 'not found' }
      },
      spawnAcp: () => makeFakeAcpHandle((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
        } else if (msg.method === 'session/new') {
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: 'acp-sess-1', models: neonModels } })
        } else if (msg.method === 'session/set_model') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        } else if (msg.method === 'session/prompt') {
          promptCount++
          if (promptCount === 1) {
            send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok1' } } } })
            send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          } else {
            releasePrompt2 = () => {
              send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 'acp-sess-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok2' } } } })
              send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
            }
            prompt2ReachedResolve()
          }
        } else if (msg.method === 'session/close') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        }
      }),
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    await new Promise(r => setTimeout(r, 25))
    const baseMsgs = [
      { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'System prompt' }], source: { kind: 'system-prompt' } },
      { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } },
    ]
    for await (const _ of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-s1', messages: baseMsgs, tools: [] })) {}

    gateSecurity = true
    const idReached = new Promise(r => { identityReachedResolve = r })
    const switchP = rt.switchActiveAccount('acc-2', { sessionId: 'dsh-s1' })
      .then(() => ({ ok: true }), (e) => ({ ok: false, message: e instanceof Error ? e.message : String(e) }))
    await idReached

    const turn2Msgs = [
      ...baseMsgs,
      { id: 'a-1', role: 'assistant', content: [{ type: 'text', text: 'ok1' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } },
      { id: 'u-2', role: 'user', content: [{ type: 'text', text: 'second turn' }], source: { kind: 'user' } },
    ]
    let turn2Text = ''
    let turn2Err = null
    const turn2P = (async () => {
      try {
        for await (const c of rt.stream({ model: 'gemini-4-neon', sessionId: 'dsh-s1', messages: turn2Msgs, tools: [] })) {
          if (c.type === 'text-delta') turn2Text += c.text
        }
      } catch (e) {
        turn2Err = e instanceof Error ? e.message : String(e)
      }
    })()
    await prompt2Reached

    releaseIdentity()
    const switchRes = await switchP
    assert.equal(switchRes.ok, false, 'switchActiveAccount must reject when a concurrent turn started before lock acquisition')
    assert.match(switchRes.message, /正在生成回复/)

    releasePrompt2()
    await turn2P
    assert.equal(turn2Err, null, 'active stream() turn must not fail when a concurrent switchActiveAccount collides')
    assert.equal(turn2Text, 'ok2', 'active stream() turn must deliver its full output intact')
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})

test('resetSession keeps MCP tenant authorized while session/close drains notifications/cancelled and DELETE, then revokes it immediately after close settles', async () => {
  const home = makeTmpDir('agy-u2-drain')
  let rt
  try {
    const bin = makeFakeBinary(home)
    let firstMcpUrl = ''
    let firstAuthHeader = ''
    let closeReachedResolve
    const closeReached = new Promise(r => { closeReachedResolve = r })
    let releaseClose
    let sessionSeq = 0

    rt = new AntigravityRuntime({
      config: baseConfig(home, bin, [
        { id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
      ]),
      platform: 'linux',
      log: { info() {}, warn() {}, error() {}, debug() {} },
      runCommand: async (argv) => ({ code: 0, stdout: argv.includes('--version') ? 'antigravity 1.5.27\n' : '{}', stderr: '' }),
      spawnAcp: () => makeFakeAcpHandle((msg, send) => {
        if (msg.method === 'initialize') {
          send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } })
        } else if (msg.method === 'session/new') {
          sessionSeq++
          if (sessionSeq === 1) {
            const srv = msg.params.mcpServers?.[0]
            firstMcpUrl = srv?.url ?? ''
            firstAuthHeader = srv?.headers?.find(h => h.name === 'Authorization')?.value ?? ''
          }
          send({ jsonrpc: '2.0', id: msg.id, result: { sessionId: `acp-s-${sessionSeq}`, models: neonModels } })
        } else if (msg.method === 'session/set_model') {
          send({ jsonrpc: '2.0', id: msg.id, result: {} })
        } else if (msg.method === 'session/prompt') {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } } })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        } else if (msg.method === 'session/close') {
          if (msg.params.sessionId === 'acp-s-1') {
            releaseClose = () => send({ jsonrpc: '2.0', id: msg.id, result: {} })
            closeReachedResolve()
          } else {
            send({ jsonrpc: '2.0', id: msg.id, result: {} })
          }
        }
      }),
      readImage: async () => undefined,
      canReadImages: () => false,
      onModelsChanged() {},
      isSubagentSession: () => false,
    })

    // Turn 1 opens acp-s-1
    for await (const _ of rt.stream({
      model: 'gemini-4-neon',
      sessionId: 'dsh-drain',
      messages: [
        { id: 'sys-1', role: 'system', content: [{ type: 'text', text: 'Sys A' }], source: { kind: 'system-prompt' } },
        { id: 'u-1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } },
      ],
      tools: [],
    })) {}
    assert.ok(firstMcpUrl && firstAuthHeader)

    // Turn 2 changes system prompt -> triggers resetSession (closing acp-s-1) and opens acp-s-2
    const turn2P = (async () => {
      for await (const _ of rt.stream({
        model: 'gemini-4-neon',
        sessionId: 'dsh-drain',
        messages: [
          { id: 'sys-2', role: 'system', content: [{ type: 'text', text: 'Sys B' }], source: { kind: 'system-prompt' } },
          { id: 'u-2', role: 'user', content: [{ type: 'text', text: 'new' }], source: { kind: 'user' } },
        ],
        tools: [],
      })) {}
    })()

    await closeReached

    // While session/close is still in flight, agy sends notifications/cancelled and DELETE to the old tenant URL!
    const cancelRes = await fetch(firstMcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: firstAuthHeader },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
    })
    assert.equal(cancelRes.status, 202, 'notifications/cancelled during session/close must succeed with 202 instead of 401')

    const deleteRes = await fetch(firstMcpUrl, {
      method: 'DELETE',
      headers: { authorization: firstAuthHeader },
    })
    assert.equal(deleteRes.status, 200, 'DELETE during session/close must succeed with 200 instead of 401')

    // A stray tools/call on the closing tenant must NOT route into the live conversation
    const strayToolRes = await fetch(firstMcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: firstAuthHeader },
      body: JSON.stringify({ jsonrpc: '2.0', id: 99, method: 'tools/call', params: { name: 'bash', arguments: {} } }),
    })
    const strayBody = await strayToolRes.text()
    assert.match(strayBody, /"isError":true/, 'stray tools/call on a draining tenant must fail cleanly instead of hitting the new session')

    // Now session/close settles -> tenant credential must be revoked immediately!
    releaseClose()
    await turn2P
    await new Promise(r => setTimeout(r, 20))

    const afterCloseRes = await fetch(firstMcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: firstAuthHeader },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } }),
    })
    assert.equal(afterCloseRes.status, 401, 'old tenant credential must be revoked once session/close settles')
  } finally {
    if (rt) await rt.dispose()
    rmSync(home, { recursive: true, force: true })
  }
})
