import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { AntigravityAdapter } from '../lib/adapter.js'
import { Config } from '../lib/config.js'
import { calibrateTokenMeterMeasurement } from '../lib/compaction-calibration.js'
import { canIncrementallyUpdateSystem, cloakProse, LOCKED_REPLAY_BUDGET_BYTES, replayPromptWithStats } from '../lib/history.js'
import { JsonRpcPeer } from '../lib/jsonrpc.js'
import { PassThrough } from 'node:stream'
import { DEFAULT_SEEDED_CONTEXT_WINDOW, prepareHome, presetContextWindowFor } from '../lib/preflight.js'
import { RouteHealth } from '../lib/route-health.js'
import { AntigravityRuntime } from '../lib/runtime.js'
import { countCheckpointSteps } from '../lib/usage-db.js'

const here = dirname(fileURLToPath(import.meta.url))
const fakeAgy = join(here, 'fake-agy.mjs')

const tempDirs = []
const runtimes = []

test.after(async () => {
  for (const rt of runtimes.splice(0)) {
    await rt.dispose().catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function mkTemp(prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeHarness(opts = {}) {
  const home = opts.home ?? mkTemp('agy-ctx-cont-')
  const promptLog = join(home, 'prompts.jsonl')
  const mcpLog = join(home, 'mcp.jsonl')
  const warnings = []
  const runtime = new AntigravityRuntime({
    config: {
      ...Config({ home, warmup: false }),
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: fakeAgy,
      home,
      autoPatch: false,
      patchScript: join(home, 'no-patch.py'),
      contextWindow: opts.contextWindow ?? 0,
      defaultEffort: 'high',
      visibleModels: [],
      parkSettleMs: 80,
      keepAliveMs: 1_000,
      longDecodeContinuations: 3,
      degradeAction: 'observe',
      engineMode: 'bridge',
      promptCloak: opts.promptCloak ?? false,
      realUsageCompaction: true,
      cliOnlyQuota: true,
      coldSwitchSettleMs: 0,
      accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
      ...(opts.config ?? {}),
    },
    platform: 'linux',
    spawnAcp: (argv, cwd, env) => {
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], {
        cwd,
        env: {
          ...process.env,
          ...env,
          FAKE_AGY_LOG: promptLog,
          FAKE_AGY_MCP: mcpLog,
          ...(opts.env ?? {}),
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
      return { stdin: child.stdin, stdout: child.stdout, exited, terminate: () => child.kill(), stderrTail: () => stderr }
    },
    runCommand: async (argv) => {
      if (argv.includes('--version')) return { code: 0, stdout: 'fake-agy 1.5.27', stderr: '' }
      return { code: 0, stdout: '{}', stderr: '' }
    },
    readImage: async () => undefined,
    canReadImages: () => false,
    log: {
      info: () => undefined,
      warn: (msg) => warnings.push(String(msg)),
    },
    onModelsChanged: () => undefined,
  })
  runtimes.push(runtime)
  const adapter = new AntigravityAdapter(runtime, 'Antigravity', () => false)
  const prompts = () => existsSync(promptLog)
    ? readFileSync(promptLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : []
  const mcps = () => existsSync(mcpLog)
    ? readFileSync(mcpLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l))
    : []
  return { home, runtime, adapter, prompts, mcps, warnings }
}

const sysMsg = (id, text) => ({ id, role: 'system', content: [{ type: 'text', text }] })
const userMsg = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const asstMsg = (id, chunks) => ({
  id,
  role: 'assistant',
  content: chunks.filter(c => c.type === 'block-end').map(c => c.block),
  source: { kind: 'model', provider: 'antigravity' },
})
const toolMsg = (id, toolCallId, text) => ({
  id,
  role: 'tool',
  toolCallId,
  content: [{ type: 'text', text }],
  isError: false,
})

async function collect(stream) {
  const out = []
  for await (const chunk of stream) out.push(chunk)
  return out
}

const callsOf = chunks => chunks.filter(c => c.type === 'block-end' && c.block.type === 'tool-call').map(c => c.block)

function makeDshSystem(modelName) {
  return [
    'You are an AI agent powered by DeepSeek Harness.',
    `You are a coding agent powered by the ${modelName} model.`,
    'Rule A: Always verify file contents before editing.',
    'Rule B: Run tests after making changes.',
  ].join('\n\n')
}

test('Unit 2A: switching models on the same account keeps the live ACP session alive and sends an incremental <system_update>', async () => {
  const { adapter, prompts } = makeHarness()
  const base = { provider: 'antigravity', sessionId: 'S-model-switch' }
  const s1 = sysMsg('s0', makeDshSystem('gemini-4-argon'))
  const u1 = userMsg('u1', 'Analyze the project structure.')
  const turn1 = await collect(adapter.stream({ ...base, model: 'gemini-4-argon', messages: [s1, u1] }))
  const a1 = asstMsg('a1', turn1)

  // Switch ONLY model -> DSH rewrites the model line in the leading system message.
  const s2 = sysMsg('s0', makeDshSystem('claude-sonnet-5-5'))
  const u2 = userMsg('u2', 'Now propose the refactor.')
  await collect(adapter.stream({ ...base, model: 'claude-sonnet-5-5', messages: [s2, u1, a1, u2] }))

  const seen = prompts()
  assert.equal(seen.length, 2)
  assert.equal(seen[1].session, seen[0].session, 'model switch on same account must NOT destroy/rebuild the live ACP session')
  assert.doesNotMatch(seen[1].text, /<dsh_history>/, 'must continue incrementally instead of replaying truncated history')
  assert.match(seen[1].text, /<system_update>[\s\S]*claude-sonnet-5-5[\s\S]*<\/system_update>/)
  assert.doesNotMatch(seen[1].text, /Rule A: Always verify file contents/, 'unchanged leading system paragraphs must not be resent')
})

test('Unit 2B: model switch after restart resumes the persisted ACP session via session/load without <dsh_history> rebuild', async () => {
  const home = mkTemp('agy-ctx-persist-switch-')
  const h1 = makeHarness({ home })
  const base = { provider: 'antigravity', sessionId: 'S-persist-switch' }
  const s1 = sysMsg('s0', makeDshSystem('gemini-4-argon'))
  const u1 = userMsg('u1', 'Turn one before restart.')
  const turn1 = await collect(h1.adapter.stream({ ...base, model: 'gemini-4-argon', messages: [s1, u1] }))
  const a1 = asstMsg('a1', turn1)
  const session1 = h1.prompts()[0].session
  await h1.runtime.dispose()

  const h2 = makeHarness({ home })
  const s2 = sysMsg('s0', makeDshSystem('claude-sonnet-5-5'))
  const u2 = userMsg('u2', 'Turn two after restart on a different model.')
  await collect(h2.adapter.stream({ ...base, model: 'claude-sonnet-5-5', messages: [s2, u1, a1, u2] }))

  const seen2 = h2.prompts()
  assert.equal(seen2.length, 2)
  assert.equal(seen2[1].session, session1, 'persisted ACP session must resume across model switch')
  assert.doesNotMatch(seen2[1].text, /<dsh_history>/)
  assert.match(seen2[1].text, /<system_update>[\s\S]*claude-sonnet-5-5/)
  assert.ok(h2.mcps().some(m => m.op === 'load' && m.session === session1))
})

test('Unit 2C: completely unrelated leading system prompt replacement still rebuilds the session cleanly', async () => {
  assert.equal(canIncrementallyUpdateSystem('You are a helpful Go assistant.', 'You are a strict SQL auditor.'), false)
  const { adapter, prompts } = makeHarness()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-unrelated-sys' }
  const u1 = userMsg('u1', 'First turn')
  const turn1 = await collect(adapter.stream({ ...base, messages: [sysMsg('s0', 'You are a helpful Go assistant.'), u1] }))
  const a1 = asstMsg('a1', turn1)

  const u2 = userMsg('u2', 'Second turn')
  await collect(adapter.stream({ ...base, messages: [sysMsg('s0', 'You are a strict SQL auditor.'), u1, a1, u2] }))

  const seen = prompts()
  assert.equal(seen.length, 2)
  assert.notEqual(seen[1].session, seen[0].session, 'unrelated system prompt replacement must rebuild a fresh session')
  assert.match(seen[1].text, /<dsh_history>/)
})

test('Unit 2D: mid-turn incremental leading system change resumes parked tool call in place with bounded <system_update>', async () => {
  const bash = { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }
  const { adapter, prompts } = makeHarness()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-midturn-sys', tools: [bash] }
  const s1 = sysMsg('s0', makeDshSystem('gemini-4-argon'))
  const u1 = userMsg('u1', 'CALL bash {"command":"ls"}')
  const step1 = await collect(adapter.stream({ ...base, messages: [s1, u1] }))
  const [call] = callsOf(step1)
  assert.ok(call)

  // Leading system prompt gains one new paragraph mid-turn while the tool call is parked.
  const s2 = sysMsg('s0', `${makeDshSystem('gemini-4-argon')}\n\nRule C: Browser bridge just connected.`)
  const step2 = await collect(adapter.stream({
    ...base,
    messages: [s2, u1, asstMsg('a1', step1), toolMsg('t1', call.id, 'file-a.ts')],
  }))
  assert.equal(prompts().length, 1, 'parked tool turn must resume in-place without rebuilding ACP session')
  const text2 = step2.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(text2, /RESULT\(bash\)=file-a\.ts[\s\S]*Rule C: Browser bridge just connected/)
})

test('Unit 3A: compaction guard fires visible DSH compaction before agy 786K silent checkpoint, survives tool-result-pruner, and converges after compaction/summary', () => {
  const threshold1M = Math.floor(1_048_576 * 0.8) // 838,860
  const makeSession = (events, seq = events.length) => {
    const bySeq = new Map(events.map(e => [e.seq, e]))
    return {
      seq,
      eventAt: s => bySeq.get(s),
      requestHeader: () => ({ config: { provider: 'antigravity', model: 'gemini-4-neon' }, tools: [] }),
    }
  }
  const makeAssistant = (seq, usage) => ({
    type: 'assistant/message',
    seq,
    data: {
      turn: 10,
      step: 50,
      usage,
      message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }], source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-neon' } },
    },
  })

  // Case 1: real usage is 748K (>= 740K safe guard, < 786K agy checkpoint, < 838K DSH 1M threshold)
  // AND tool-result-pruner just reduced surfaceDeltaTokens by -150K (so raw.totalTokens is 620K and baseline.kind='usage').
  const eventsNear786 = [
    { type: 'user/message', seq: 0 },
    makeAssistant(1, { inputTokens: 8_000, cacheReadTokens: 738_000, outputTokens: 2_000 }),
    { type: 'compaction/prune', seq: 2, data: { shadowedTokenCount: 152_000 } },
    { type: 'tool/result', seq: 3 },
  ]
  const session = makeSession(eventsNear786)
  const rawAfterPrune = Object.freeze({
    logRevision: 4,
    baseline: Object.freeze({
      kind: 'usage',
      tokens: 748_000,
      usage: { inputTokens: 8_000, cacheReadTokens: 738_000, outputTokens: 2_000 },
    }),
    surfaceDeltaTokens: -150_000,
    totalTokens: 598_000,
    surfaceTokens: 570_000,
    nodes: Object.freeze([
      { seq: 0, tokens: 10_000, heuristicTokens: 10_000 },
      { seq: 1, tokens: 558_000, heuristicTokens: 558_000 },
      { seq: 3, tokens: 2_000, heuristicTokens: 2_000 },
    ]),
  })
  const guarded = calibrateTokenMeterMeasurement(rawAfterPrune, session, session.requestHeader(), {
    provider: 'antigravity',
    enabled: () => true,
    agySafeCompactionTokens: () => 740_000,
    contextWindowFor: () => 1_048_576,
  })
  assert.ok(guarded.totalTokens >= threshold1M, `expected >= ${threshold1M} to force visible DSH compaction before agy 786K checkpoint, got ${guarded.totalTokens}`)
  assert.equal(guarded.nodes, rawAfterPrune.nodes)

  // Case 2: once DSH appends compaction/summary after anchor, calibrator returns raw so compactPressure converges on attempt 1.
  const eventsAfterSummary = [
    ...eventsNear786,
    { type: 'compaction/summary', seq: 4 },
  ]
  const sessionAfter = makeSession(eventsAfterSummary)
  const rawAfterSummary = Object.freeze({
    ...rawAfterPrune,
    logRevision: 5,
    baseline: Object.freeze({ kind: 'estimated', tokens: 65_000 }),
    surfaceDeltaTokens: 0,
    totalTokens: 65_000,
    surfaceTokens: 60_000,
  })
  const converged = calibrateTokenMeterMeasurement(rawAfterSummary, sessionAfter, sessionAfter.requestHeader(), {
    provider: 'antigravity',
    enabled: () => true,
    agySafeCompactionTokens: () => 740_000,
    contextWindowFor: () => 1_048_576,
  })
  assert.equal(converged, rawAfterSummary)

  // Case 3: well below 740K (e.g. 500K real usage), no premature boost!
  const eventsAt500 = [
    { type: 'user/message', seq: 0 },
    makeAssistant(1, { inputTokens: 5_000, cacheReadTokens: 493_000, outputTokens: 2_000 }),
    { type: 'tool/result', seq: 2 },
  ]
  const session500 = makeSession(eventsAt500)
  const raw500 = Object.freeze({
    logRevision: 3,
    baseline: Object.freeze({ kind: 'estimated', tokens: 900_000 }),
    surfaceDeltaTokens: 2_000,
    totalTokens: 902_000,
    surfaceTokens: 870_000,
    nodes: Object.freeze([
      { seq: 0, tokens: 10_000, heuristicTokens: 10_000 },
      { seq: 1, tokens: 858_000, heuristicTokens: 858_000 },
      { seq: 2, tokens: 2_000, heuristicTokens: 2_000 },
    ]),
  })
  const normal500 = calibrateTokenMeterMeasurement(raw500, session500, session500.requestHeader(), {
    provider: 'antigravity',
    enabled: () => true,
    agySafeCompactionTokens: () => 740_000,
    contextWindowFor: () => 1_048_576,
  })
  assert.equal(normal500.totalTokens, 502_000)
  assert.ok(normal500.totalTokens < threshold1M)
})

test('Unit 3B: prepareHome defaults to valid 900K preset, repairs invalid 1M preset, and syncs DSH contextWindow', () => {
  assert.equal(DEFAULT_SEEDED_CONTEXT_WINDOW, '900K')
  assert.equal(presetContextWindowFor(1_048_576, true), '900K')
  assert.equal(presetContextWindowFor(900_000, true), '900K')
  assert.equal(presetContextWindowFor(512_000, true), '512K')
  assert.equal(presetContextWindowFor(256_000, true), '256K')
  assert.equal(presetContextWindowFor(0, true), '900K')
  assert.equal(presetContextWindowFor(0, false), '256K')

  const dir = mkTemp('agy-preset-900k-')
  mkdirSync(join(dir, 'agy'), { recursive: true })
  writeFileSync(join(dir, 'agy', 'settings.json'), JSON.stringify({ contextWindow: '1M', model: 'Gemini 4 Hydrogen (High)' }))
  prepareHome(dir)
  assert.equal(JSON.parse(readFileSync(join(dir, 'agy', 'settings.json'), 'utf8')).contextWindow, '900K')

  // Explicit target context window overrides stale seeded 512K.
  writeFileSync(join(dir, 'agy', 'settings.json'), JSON.stringify({ contextWindow: '512K', model: 'Gemini 4 Hydrogen (High)' }))
  prepareHome(dir, dir, 'bridge', { contextWindow: '900K' })
  assert.equal(JSON.parse(readFileSync(join(dir, 'agy', 'settings.json'), 'utf8')).contextWindow, '900K')
})

test('Unit 3C: replayPromptWithStats reports dropped message count and countCheckpointSteps detects agy STEP_TYPE_CHECKPOINT', async () => {
  const bigHistory = []
  for (let i = 0; i < 40; i++) {
    bigHistory.push(userMsg(`u-${i}`, `Message ${i}: ${'x'.repeat(6000)}`))
  }
  const res = await replayPromptWithStats(bigHistory, [userMsg('u-last', 'latest')], async () => undefined, LOCKED_REPLAY_BUDGET_BYTES, false)
  assert.ok(res.droppedMessages > 0, 'must report exact droppedMessages when history exceeds locked 160KB budget')
  assert.equal(res.budgetBytes, LOCKED_REPLAY_BUDGET_BYTES)

  const dbDir = mkTemp('agy-cp-db-')
  const dbPath = join(dbDir, 'conv.db')
  const db = new DatabaseSync(dbPath)
  db.exec('CREATE TABLE steps (idx integer primary key, step_type integer, status integer)')
  db.prepare('INSERT INTO steps VALUES (1, 15, 3), (2, 132, 3)').run()
  assert.equal(countCheckpointSteps(dbPath), 0)
  db.prepare('INSERT INTO steps VALUES (3, 23, 3)').run()
  assert.equal(countCheckpointSteps(dbPath), 1)
  db.prepare('INSERT INTO steps VALUES (4, 23, 1)').run() // non-completed checkpoint ignored
  assert.equal(countCheckpointSteps(dbPath), 1)
  db.close()
})

test('Unit 2E: in-history system update after model switch does not re-emit model line, and failed deliverResults fallback keeps leading delta intact', async () => {
  const { adapter, prompts } = makeHarness()
  const base = { provider: 'antigravity', sessionId: 'S-sys-sync' }
  const s1 = sysMsg('s0', makeDshSystem('gemini-4-argon'))
  const u1 = userMsg('u1', 'First question')
  const t1 = await collect(adapter.stream({ ...base, model: 'gemini-4-argon', messages: [s1, u1] }))
  const a1 = asstMsg('a1', t1)

  const s2Text = makeDshSystem('claude-sonnet-5-5')
  const s2 = sysMsg('s0', s2Text)
  const u2 = userMsg('u2', 'Second question on new model')
  const t2 = await collect(adapter.stream({ ...base, model: 'claude-sonnet-5-5', messages: [s2, u1, a1, u2] }))
  const a2 = asstMsg('a2', t2)

  // Turn 3 injects an in-history system update that repeats s2Text + one new rule.
  const midSys = sysMsg('s-mid', `${s2Text}\n\nRule D: Workspace index ready.`)
  const u3 = userMsg('u3', 'Third question')
  await collect(adapter.stream({ ...base, model: 'claude-sonnet-5-5', messages: [s2, u1, a1, u2, a2, midSys, u3] }))

  const seen = prompts()
  assert.equal(seen.length, 3)
  assert.equal(seen[2].session, seen[0].session)
  assert.match(seen[2].text, /Rule D: Workspace index ready/)
  assert.doesNotMatch(seen[2].text, /claude-sonnet-5-5/, 'already-emitted model identity paragraph must not be repeated by mid-history diff')

  // Parked tool call whose tool result is missing (extras include another assistant) triggers deliverResults -> false fallback;
  // leading system delta must still be emitted on the fallback non-rebuild prompt.
  const bash = { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }
  const h2 = makeHarness()
  const b2 = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-deliver-fallback', tools: [bash] }
  const f1 = sysMsg('s0', makeDshSystem('gemini-4-argon'))
  const fu1 = userMsg('u1', 'CALL bash {"command":"pwd"}')
  const step1 = await collect(h2.adapter.stream({ ...b2, messages: [f1, fu1] }))
  const [call] = callsOf(step1)
  assert.ok(call)

  // Send leading system change WITHOUT tool result for the parked call (forces deliverResults=false -> dropTurn -> clean rebuild with f2).
  const f2 = sysMsg('s0', `${makeDshSystem('gemini-4-argon')}\n\nRule E: Preserved across fallback.`)
  const fu2 = userMsg('u2', 'Cancel tool and continue')
  await collect(h2.adapter.stream({ ...b2, messages: [f2, fu1, asstMsg('a1', step1), fu2] }))

  const fSeen = h2.prompts()
  assert.equal(fSeen.length, 2)
  assert.notEqual(fSeen[1].session, fSeen[0].session, 'dropped parked call marks session dirty and rebuilds cleanly')
  assert.match(fSeen[1].system, /Rule E: Preserved across fallback/, 'new session system prompt carries the updated leading system rule')
})

test('Unit 3D: replay truncation surfaces in sessionHealth + warnings, RouteHealth preserves context notices across reset, and configure() syncs agy settings.json', async () => {
  const { home, runtime, adapter, warnings } = makeHarness()
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-replay-health' }
  const bigHistory = [sysMsg('s0', makeDshSystem('gemini-4-argon'))]
  for (let i = 0; i < 30; i++) {
    bigHistory.push(userMsg(`u-${i}`, `Historical question ${i}: ${'z'.repeat(4000)}`))
    bigHistory.push({
      id: `a-${i}`,
      role: 'assistant',
      content: [{ type: 'text', text: `Historical answer ${i}: ${'y'.repeat(4000)}` }],
      source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' },
    })
  }
  bigHistory.push(userMsg('u-now', 'Summarize status'))

  await collect(adapter.stream({ ...base, messages: bigHistory }))

  const health = runtime.status().sessionHealth?.['S-replay-health']
  assert.ok(health, 'sessionHealth must be published when replay truncates history')
  assert.ok(health.lastReplayTruncation && health.lastReplayTruncation.droppedMessages > 0)
  assert.equal(health.lastReplayTruncation.budgetBytes, LOCKED_REPLAY_BUDGET_BYTES)
  assert.ok(warnings.some(w => /replay omitted \d+ earlier message/.test(w)), 'replay truncation must emit a warning log')

  // Locked binary -> agySafeCompactionTokensFor guards at 200K (below locked 204.8K agy checkpoint), gpt-oss returns undefined.
  assert.equal(runtime.agySafeCompactionTokensFor('gemini-4-argon'), 200_000)
  assert.equal(runtime.agySafeCompactionTokensFor('gpt-oss-120b-medium'), undefined)

  // Live configure({ contextWindow: 512_000 }) syncs settings.json on disk to '512K'.
  runtime.configure({ contextWindow: 512_000 })
  assert.equal(JSON.parse(readFileSync(join(home, 'agy', 'settings.json'), 'utf8')).contextWindow, '512K')
  assert.equal(JSON.parse(readFileSync(join(home, 'antigravity-cli', 'settings.json'), 'utf8')).contextWindow, '512K')

  // Before preflight completes, configuring Auto (0) must NOT downgrade an existing '900K' preset to '256K'.
  const coldHome = mkTemp('agy-cold-auto-')
  prepareHome(coldHome)
  assert.equal(JSON.parse(readFileSync(join(coldHome, 'agy', 'settings.json'), 'utf8')).contextWindow, '900K')
  const coldHarness = makeHarness({ home: coldHome })
  coldHarness.runtime.configure({ contextWindow: 0 })
  assert.equal(JSON.parse(readFileSync(join(coldHome, 'agy', 'settings.json'), 'utf8')).contextWindow, '900K')

  // RouteHealth records silent agy checkpoints and retains notices across reset({ keep }).
  const rh = new RouteHealth(true)
  rh.noteAgyCompaction(786_500, 64_200)
  rh.noteReplayTruncation(12, LOCKED_REPLAY_BUDGET_BYTES, 'locked')
  const snap1 = rh.snapshot('claude-opus-5-5')
  assert.equal(snap1?.agyCompactions, 1)
  assert.deepEqual({ from: snap1?.lastAgyCompaction?.fromTokens, to: snap1?.lastAgyCompaction?.toTokens }, { from: 786_500, to: 64_200 })
  assert.equal(snap1?.lastReplayTruncation?.droppedMessages, 12)
  const reset = rh.reset({ keep: ['agyCompactions', 'lastAgyCompaction', 'lastReplayTruncation'] })
  const snap2 = reset.snapshot('claude-opus-5-5')
  assert.equal(snap2?.agyCompactions, 1)
  assert.equal(snap2?.lastReplayTruncation?.droppedMessages, 12)
})

test('Patch A: transient network failure mid-tool-loop keeps warm ACP session once and falls back to clean rebuild if retry also fails', async () => {
  const bash = { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }

  // Case 1: step 2 hits agy transient network notice -> retry 1 continues in the SAME ACP session (no close/new).
  const home1 = mkTemp('agy-patch-a-keep-')
  const lifecycle1 = join(home1, 'lifecycle.jsonl')
  const plan1 = [
    {
      thought: 'Inspecting project files',
      tool: { name: 'bash', args: { command: 'ls' } },
      text: '',
      afterTool: { text: '⚠ There was a network issue connecting to the server, please try again.' },
    },
    {
      thought: 'Resuming after transient blip',
      text: 'Completed after warm network recovery.',
    },
  ]
  const h1 = makeHarness({
    home: home1,
    env: { FAKE_AGY_LIFECYCLE: lifecycle1, FAKE_AGY_PLAN: JSON.stringify(plan1) },
  })
  const base1 = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-patch-a-1', tools: [bash] }
  const s0 = sysMsg('s0', makeDshSystem('gemini-4-argon'))
  const u1 = userMsg('u1', 'Inspect files and summarize.')
  const step1 = await collect(h1.adapter.stream({ ...base1, messages: [s0, u1] }))
  const [call1] = callsOf(step1)
  assert.ok(call1, 'first step must emit the parked tool call')
  const a1 = asstMsg('a1', step1)
  const tr1 = { id: 'tr1', role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'fileA.java\nfileB.java' }] }

  await assert.rejects(
    () => collect(h1.adapter.stream({ ...base1, messages: [s0, u1, a1, tr1] })),
    (err) => err?.code === 'TRANSPORT' && /network issue/i.test(String(err?.message)),
  )

  const retry1 = await collect(h1.adapter.stream({ ...base1, messages: [s0, u1, a1, tr1] }))
  assert.ok(retry1.some(c => c.type === 'text-delta' && c.text.includes('Completed after warm network recovery.')))

  const seen1 = h1.prompts()
  assert.equal(seen1.length, 2, 'warm retry sends one continuation prompt without rebuilding')
  assert.equal(seen1[1].session, seen1[0].session, 'warm retry must stay inside the exact same ACP session')
  assert.match(seen1[1].text, /\[HARNESS_NOTICE\].*transient .*network issue/i)
  const events1 = readFileSync(lifecycle1, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(events1.filter(e => e.op === 'new').length, 1, 'must not open a replacement ACP session')
  assert.equal(events1.filter(e => e.op === 'close').length, 0, 'must not close the warm ACP session')

  // Case 2: up to 3 consecutive warm retries stay on the same ACP session; only after exhausting all 3 without progress does it rebuild cleanly.
  const home2 = mkTemp('agy-patch-a-fallback-')
  const lifecycle2 = join(home2, 'lifecycle.jsonl')
  const plan2 = [
    {
      thought: 'Step 1 tool call',
      tool: { name: 'bash', args: { command: 'ls' } },
      text: '',
      afterTool: { text: '⚠ There was a network issue connecting to the server, please try again.' },
    },
    { text: '⚠ There was a network issue connecting to the server, please try again.' },
    { text: '⚠ There was a network issue connecting to the server, please try again.' },
    { text: '⚠ There was a network issue connecting to the server, please try again.' },
    {
      thought: 'Fresh session recovery',
      text: 'Recovered via clean rebuild.',
    },
  ]
  const h2 = makeHarness({
    home: home2,
    env: { FAKE_AGY_LIFECYCLE: lifecycle2, FAKE_AGY_PLAN: JSON.stringify(plan2) },
  })
  const base2 = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-patch-a-2', tools: [bash] }
  const s2Step1 = await collect(h2.adapter.stream({ ...base2, messages: [s0, u1] }))
  const [call2] = callsOf(s2Step1)
  assert.ok(call2)
  const a2 = asstMsg('a2', s2Step1)
  const tr2 = { id: 'tr2', role: 'tool', toolCallId: call2.id, content: [{ type: 'text', text: 'fileC.java' }] }

  // Initial failure + 3 consecutive warm retries stay on the same session; 3rd warm retry failure marks dirty.
  for (let i = 0; i < 4; i++) {
    await assert.rejects(
      () => collect(h2.adapter.stream({ ...base2, messages: [s0, u1, a2, tr2] })),
      (err) => err?.code === 'TRANSPORT',
    )
  }
  // Subsequent retry rebuilds cleanly in a new ACP session
  const retryFinal = await collect(h2.adapter.stream({ ...base2, messages: [s0, u1, a2, tr2] }))
  assert.ok(retryFinal.some(c => c.type === 'text-delta' && c.text.includes('Recovered via clean rebuild.')))

  const seen2 = h2.prompts()
  assert.equal(seen2.length, 5)
  assert.equal(seen2[1].session, seen2[0].session, 'warm retry 1 stays in place')
  assert.equal(seen2[2].session, seen2[0].session, 'warm retry 2 stays in place')
  assert.equal(seen2[3].session, seen2[0].session, 'warm retry 3 stays in place')
  assert.notEqual(seen2[4].session, seen2[0].session, 'attempt after exhausting warm retries rebuilds a fresh ACP session')
  const events2 = readFileSync(lifecycle2, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(events2.filter(e => e.op === 'new').length, 2, 'must open one replacement session only after exhausting warm retries')
})

test('Patch B: overflow replay pins DSH compact-checkpoint and latest substantive human task while compacting bulky old tool outputs', async () => {
  const history = []
  history.push({
    id: 'cp-1',
    role: 'user',
    source: { kind: 'compact-checkpoint' },
    content: [{ type: 'text', text: `CHECKPOINT_ANCHOR: Prior architecture summary ${'s'.repeat(4000)}` }],
  })
  for (let i = 0; i < 25; i++) {
    history.push(userMsg(`old-u-${i}`, `Old turn ${i}: ${'a'.repeat(5000)}`))
    history.push({
      id: `old-a-${i}`,
      role: 'assistant',
      content: [{ type: 'text', text: `Old reply ${i}: ${'b'.repeat(5000)}` }],
      source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' },
    })
  }
  const taskText = 'TASK_ANCHOR: Please supplement the missing API parameters in 需求9-招标异常公告-接口联调文档（前端版）.md after comparing with previous docs.'
  history.push(userMsg('u-task', taskText))
  history.push(userMsg('u-cont', '继续'))
  for (let step = 0; step < 30; step++) {
    const callId = `call_${step}`
    history.push({
      id: `asst-step-${step}`,
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: 'read', arguments: JSON.stringify({ path: `File${step}.java` }) }],
      source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' },
    })
    history.push({
      id: `tool-step-${step}`,
      role: 'tool',
      toolCallId: callId,
      content: [{ type: 'text', text: `FILE_${step}_HEAD ${'x'.repeat(10_500)} FILE_${step}_TAIL` }],
    })
  }

  const res = await replayPromptWithStats(history, [], async () => undefined, LOCKED_REPLAY_BUDGET_BYTES, false)
  const fullText = res.blocks.filter(b => b.type === 'text').map(b => b.text).join('')
  const totalBytes = Buffer.byteLength(fullText, 'utf8')
  assert.ok(totalBytes <= LOCKED_REPLAY_BUDGET_BYTES, `replay must fit locked budget (${totalBytes} <= ${LOCKED_REPLAY_BUDGET_BYTES})`)
  assert.ok(res.droppedMessages > 0, 'overflowing history must report droppedMessages > 0')

  const cpPos = fullText.indexOf('CHECKPOINT_ANCHOR:')
  const taskPos = fullText.indexOf('TASK_ANCHOR:')
  const newestToolPos = fullText.indexOf('FILE_29_TAIL')
  assert.ok(cpPos >= 0, 'DSH compact-checkpoint must survive overflow replay')
  assert.ok(taskPos > cpPos, 'substantive human task must survive after compact-checkpoint in chronological order')
  assert.ok(newestToolPos > taskPos, 'newest tool output must stay verbatim at the tail')
  assert.match(fullText, /\[tool result truncated to fit the context replay budget\]/, 'bulky older tool outputs should be head-compacted to fit more recent turns')
  assert.match(fullText, /history messages omitted to fit the context replay budget/)
})

test('Patch A+: same-account RATE_LIMIT keeps warm session with chunked-write guidance, and internal agy retries mark reasoning boundaries without leaking into text', async () => {
  const bash = { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { command: { type: 'string' } } } }
  const home = mkTemp('agy-patch-a-plus-')
  const lifecycle = join(home, 'lifecycle.jsonl')
  const plan = [
    {
      thought: 'Initial analysis before tool call',
      tool: { name: 'bash', args: { command: 'ls' } },
      text: '',
      afterTool: { text: '⚠ Our servers are experiencing high traffic right now, please try again in a minute.' },
    },
    {
      thought: 'First attempt thought before disconnect.',
      chunks: ['\n⚠ API error (attempt 1): stream reading error: local error: tls: bad record MAC\n'],
      text: 'Finished cleanly in smaller chunks.',
    },
  ]
  const h = makeHarness({
    home,
    env: { FAKE_AGY_LIFECYCLE: lifecycle, FAKE_AGY_PLAN: JSON.stringify(plan) },
  })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-patch-a-plus', tools: [bash] }
  const s0 = sysMsg('s0', makeDshSystem('gemini-4-argon'))
  const u1 = userMsg('u1', 'Generate the integration doc.')
  const step1 = await collect(h.adapter.stream({ ...base, messages: [s0, u1] }))
  const [call1] = callsOf(step1)
  assert.ok(call1)
  const a1 = asstMsg('a1', step1)
  const tr1 = { id: 'tr1', role: 'tool', toolCallId: call1.id, content: [{ type: 'text', text: 'Controller.java' }] }

  // Single account receives high-traffic RATE_LIMIT -> keeps warm ACP session for same-account retry.
  await assert.rejects(
    () => collect(h.adapter.stream({ ...base, messages: [s0, u1, a1, tr1] })),
    (err) => err?.code === 'RATE_LIMIT',
  )

  const retry = await collect(h.adapter.stream({ ...base, messages: [s0, u1, a1, tr1] }))
  const reasoning = retry.filter(c => c.type === 'reasoning-delta').map(c => c.text).join('')
  const answer = retry.filter(c => c.type === 'text-delta').map(c => c.text).join('')
  assert.match(reasoning, /attempt 1/, 'internal agy retry after thought must surface a separator in reasoning')
  assert.doesNotMatch(answer, /API error/, 'internal agy retry notice must never leak into visible answer text')
  assert.match(answer, /Finished cleanly in smaller chunks\./)

  const seen = h.prompts()
  assert.equal(seen.length, 2)
  assert.equal(seen[1].session, seen[0].session, 'same-account RATE_LIMIT retry must reuse warm ACP session')
  assert.match(seen[1].text, /smaller incremental writes\/edits/i, 'warm retry prompt must guide splitting oversized writes')
  const events = readFileSync(lifecycle, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(events.filter(e => e.op === 'new').length, 1)
  assert.equal(events.filter(e => e.op === 'close').length, 0)
})

test('Patch B+: overflow replay pins compact-checkpoint, up to 6 recent human messages, 2 substantive assistant conclusions, deduplicates background snapshots, and applies two-tier tool compaction', async () => {
  const history = []
  history.push({
    id: 'cp-1',
    role: 'user',
    source: { kind: 'compact-checkpoint' },
    content: [{ type: 'text', text: `CP_V13: Checkpoint summary ${'c'.repeat(4000)}` }],
  })
  // Stale background skill-catalog snapshot that should be dropped in favor of the newer one below.
  history.push({
    id: 'bg-skill-old',
    role: 'user',
    source: { kind: 'skill-catalog' },
    content: [{ type: 'text', text: `STALE_SKILL_CATALOG ${'k'.repeat(11_000)}` }],
  })
  // 6 concise human turns + 2 substantive assistant conclusions separated by bulky tool loops.
  for (let i = 1; i <= 6; i++) {
    history.push(userMsg(`hu-${i}`, `HUMAN_REQ_${i}: Requirement detail number ${i} for bidding module.`))
    if (i === 4 || i === 5) {
      history.push({
        id: `ha-${i}`,
        role: 'assistant',
        content: [{
          type: 'text',
          text: `ASST_CONCLUSION_${i}: Verified backend controller, service, and mapper thoroughly; confirmed scalingAttachment reuse and strict form-urlencoded payload rules across all endpoints.`,
        }],
        source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' },
      })
    }
  }
  history.push({
    id: 'bg-skill-new',
    role: 'user',
    source: { kind: 'skill-catalog' },
    content: [{ type: 'text', text: `FRESH_SKILL_CATALOG ${'n'.repeat(2_000)}` }],
  })
  for (let step = 0; step < 35; step++) {
    const callId = `tc_${step}`
    history.push({
      id: `a-s-${step}`,
      role: 'assistant',
      content: [{ type: 'tool-call', id: callId, name: 'read', arguments: JSON.stringify({ path: `Src${step}.java` }) }],
      source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' },
    })
    history.push({
      id: `t-s-${step}`,
      role: 'tool',
      toolCallId: callId,
      content: [{ type: 'text', text: `STEP_${step}_HEAD ${'q'.repeat(9_000)} STEP_${step}_TAIL` }],
    })
  }

  const res = await replayPromptWithStats(history, [], async () => undefined, LOCKED_REPLAY_BUDGET_BYTES, false)
  const fullText = res.blocks.filter(b => b.type === 'text').map(b => b.text).join('')
  const totalBytes = Buffer.byteLength(fullText, 'utf8')
  assert.ok(totalBytes <= LOCKED_REPLAY_BUDGET_BYTES, `replay must fit locked budget (${totalBytes} <= ${LOCKED_REPLAY_BUDGET_BYTES})`)

  let lastPos = fullText.indexOf('CP_V13:')
  assert.ok(lastPos >= 0, 'compact-checkpoint must be pinned')
  for (let i = 1; i <= 6; i++) {
    const pos = fullText.indexOf(`HUMAN_REQ_${i}:`)
    assert.ok(pos > lastPos, `HUMAN_REQ_${i} must be preserved in strict chronological order`)
    lastPos = pos
  }
  assert.ok(fullText.includes('ASST_CONCLUSION_4:'), 'first recent substantive assistant conclusion must be preserved')
  assert.ok(fullText.includes('ASST_CONCLUSION_5:'), 'second recent substantive assistant conclusion must be preserved')
  assert.ok(!fullText.includes('STALE_SKILL_CATALOG'), 'superseded duplicate background snapshot must be omitted during overflow')
  assert.ok(fullText.includes('STEP_34_TAIL'), 'newest tool output must remain verbatim')
  assert.ok(fullText.includes('STEP_10_HEAD'), 'two-tier tool compaction must keep far more earlier tool steps inside 160 KB')
  assert.ok(!fullText.includes('STEP_10_TAIL'), 'older bulky tool output must be head-compacted')
})

test('v0.6.14: agySafeCompactionTokensFor uses real agy cwmMaxTokens (f1.9.10.4) instead of hardcoded 200K and persists across restarts', async () => {
  const home = mkTemp('agy-cwm-max-')
  const plan = [
    {
      gen: { inputTokens: 12_000, cachedReadTokens: 185_000, outputTokens: 800, cwmEstTokens: 205_000, cwmMaxTokens: 512_000 },
      thought: 'Analyzing files',
      text: 'Done with step 1.',
    },
  ]
  const h1 = makeHarness({
    home,
    contextWindow: 1_048_576,
    env: { FAKE_AGY_PLAN: JSON.stringify(plan) },
  })
  const base = { provider: 'antigravity', model: 'gemini-4-argon', sessionId: 'S-cwm-max-512k' }
  await collect(h1.adapter.stream({ ...base, messages: [sysMsg('s0', makeDshSystem('gemini-4-argon')), userMsg('u1', 'Audit module')] }))

  // After observing cwmMaxTokens=512000 from gen_metadata, safe compaction ceiling rises from 200K to floor(512000 * 0.76) = 389120.
  assert.equal(h1.runtime.agySafeCompactionTokensFor('gemini-4-argon'), Math.floor(512_000 * 0.76))
  // Unobserved model still falls back conservatively to 200K until observed.
  assert.equal(h1.runtime.agySafeCompactionTokensFor('claude-opus-5-5'), 200_000)

  // A restarted runtime loads session-index.json and immediately preserves the 512K observed guard before step 1.
  const h2 = makeHarness({ home, contextWindow: 1_048_576 })
  assert.equal(h2.runtime.agySafeCompactionTokensFor('gemini-4-argon'), Math.floor(512_000 * 0.76))

  // Once the binary is unlocked (1M), a stale pre-unlock 512K persisted entry is superseded by 740K until live gen_metadata reports the unlocked window.
  const fakePatch = join(home, 'fake-patch.py')
  writeFileSync(fakePatch, '# stub\n')
  const h3Home = mkTemp('agy-cwm-unlocked-')
  writeFileSync(join(h3Home, 'session-index.json'), readFileSync(join(home, 'session-index.json')))
  const h3Runtime = new AntigravityRuntime({
    config: {
      ...Config({ home: h3Home, warmup: false }),
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: fakeAgy,
      home: h3Home,
      autoPatch: true,
      patchScript: fakePatch,
      contextWindow: 1_048_576,
      defaultEffort: 'high',
      visibleModels: [],
      parkSettleMs: 80,
      keepAliveMs: 1_000,
      longDecodeContinuations: 3,
      degradeAction: 'observe',
      engineMode: 'bridge',
      promptCloak: false,
      realUsageCompaction: true,
      cliOnlyQuota: true,
      coldSwitchSettleMs: 0,
      accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
    },
    platform: 'linux',
    spawnAcp: (argv, cwd, env) => {
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], {
        cwd,
        env: { ...process.env, ...env, FAKE_AGY_PLAN: JSON.stringify([{ gen: { inputTokens: 20_000, cachedReadTokens: 100_000, outputTokens: 200, cwmEstTokens: 120_000, cwmMaxTokens: 900_000 }, text: 'Unlocked OK.' }]) },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
      return { stdin: child.stdin, stdout: child.stdout, exited, terminate: () => child.kill(), stderrTail: () => stderr }
    },
    runCommand: async (argv) => {
      if (argv.includes('--version')) return { code: 0, stdout: 'fake-agy 1.5.30', stderr: '' }
      if (argv.includes('--dry-run')) return { code: 0, stdout: '[=] all gates already unlocked; nothing to write\n', stderr: '' }
      return { code: 0, stdout: '{}', stderr: '' }
    },
    readImage: async () => undefined,
    canReadImages: () => false,
    onModelsChanged: () => undefined,
    log: { info: () => undefined, warn: () => undefined },
  })
  runtimes.push(h3Runtime)
  // Trigger preflight via a lightweight turn on another model so gemini-4-argon still only has its stale persisted 512K.
  const h3Adapter = new AntigravityAdapter(h3Runtime)
  await collect(h3Adapter.stream({ provider: 'antigravity', model: 'claude-opus-5-5', sessionId: 'S-unlock-probe', messages: [sysMsg('s0', makeDshSystem('claude-opus-5-5')), userMsg('u1', 'hi')] }))
  assert.equal(h3Runtime.agySafeCompactionTokensFor('gemini-4-argon'), 740_000, 'stale pre-unlock 512K cache must not cap unlocked 1M binary')
  // Live 900K observation from unlocked agy takes effect cleanly (~684K guard below 720K silent checkpoint).
  assert.equal(h3Runtime.agySafeCompactionTokensFor('claude-opus-5-5'), Math.floor(900_000 * 0.76))
})

test('Batch 1 stability: cloakProse preserves Windows drive paths, JsonRpcPeer survives error:null, and historyTranscript ignores superseded background duplicates in dropped count', async () => {
  // 1. Windows drive paths must not get zero-width spaces injected.
  const cloaked = cloakProse('Inspect C:\\Users\\Administrator\\projects\\ServiceImpl.java and \\\\server\\share\\folder\\file.txt please.')
  assert.ok(cloaked.includes('C:\\Users\\Administrator\\projects\\ServiceImpl.java'), `Windows drive path corrupted: ${cloaked}`)
  assert.ok(cloaked.includes('\\\\server\\share\\folder\\file.txt'), `UNC path corrupted: ${cloaked}`)

  // 2. JsonRpcPeer must treat `"error": null` as a valid result without throwing uncaught TypeError.
  const input = new PassThrough()
  const output = new PassThrough()
  const peer = new JsonRpcPeer(input, output, {
    onNotification: () => undefined,
    onRequest: async () => null,
  })
  const reqPromise = peer.request('ping', {})
  input.write('{"jsonrpc":"2.0","id":1,"result":{"ok":true},"error":null}\n')
  const res = await reqPromise
  assert.deepEqual(res, { ok: true })
  peer.close(new Error('done'))

  // 3. Trailing superseded background snapshots must not emit false `[N later history messages omitted]` or count as dropped.
  const h = [
    userMsg('u1', `Primary task ${'x'.repeat(30_000)}`),
    { id: 'bg-old', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'old time' }] },
  ]
  const liveInput = [
    { id: 'bg-new', role: 'user', source: { kind: 'time-context' }, content: [{ type: 'text', text: 'new time' }] },
    userMsg('u2', 'continue'),
  ]
  const rep = await replayPromptWithStats(h, liveInput, async () => undefined, 20_000, false)
  const repText = rep.blocks.filter(b => b.type === 'text').map(b => b.text).join('')
  assert.doesNotMatch(repText, /later history messages omitted/)
  assert.equal(rep.droppedMessages, 0)
})
