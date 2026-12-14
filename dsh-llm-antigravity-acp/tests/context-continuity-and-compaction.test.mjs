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
import { canIncrementallyUpdateSystem, LOCKED_REPLAY_BUDGET_BYTES, replayPromptWithStats } from '../lib/history.js'
import { DEFAULT_SEEDED_CONTEXT_WINDOW, prepareHome, presetContextWindowFor } from '../lib/preflight.js'
import { RouteHealth } from '../lib/route-health.js'
import { AntigravityRuntime } from '../lib/runtime.js'
import { countCheckpointSteps, usageWatermark } from '../lib/usage-db.js'
import { contextLoss, runningBuild, ContextJournal } from '../lib/context-policy.js'
import { computeBinaryDigest } from '../lib/run-fingerprint.js'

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
      if (opts.runCommand) return opts.runCommand(argv)
      if (argv.includes('--version')) return { code: 0, stdout: 'antigravity 1.5.27', stderr: '' }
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
  let seen = null
  const disabled = calibrateTokenMeterMeasurement(raw500, session500, session500.requestHeader(), {
    provider: 'antigravity', enabled: () => false, agySafeCompactionTokens: () => { seen = true; return 1 },
  })
  assert.equal(seen, null)
  assert.equal(disabled, raw500)
  const sessionWithId = { ...session500, id: 'calibration-session' }
  calibrateTokenMeterMeasurement(raw500, sessionWithId, session500.requestHeader(), {
    provider: 'antigravity', enabled: () => true, agySafeCompactionTokens: (_, id) => { seen = id; return 1 },
  })
  assert.equal(seen, 'calibration-session')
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

test('Unit 3D: native replay truncation surfaces in sessionHealth + warnings, RouteHealth preserves context notices across reset, and configure() syncs agy settings.json', async () => {
  const { home, runtime, adapter, warnings } = makeHarness({ config: { engineMode: 'native' } })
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

const step = (h, id, messages, opts = {}) => collect(h.adapter.stream({ provider: 'antigravity', model: 'gemini-4-argon', sessionId: id, messages, ...opts }))
const failedIntegrity = e => e.code === 'CONTEXT_INTEGRITY' && e.message.includes('上下文保护')
const withPlan = entries => ({ FAKE_AGY_PLAN: JSON.stringify(entries), FAKE_AGY_VERSION: '1.5.27' })
const receiptTool = { name: 'echo', description: 'Echo a string', parameters: { type: 'object', properties: {} } }
const incident = () => [
  { ...userMsg('checkpoint', 'PRIOR_SUMMARY_97'), source: { kind: 'compact-checkpoint' } },
  { ...userMsg('u0', 'historical image'), content: [{ type: 'image', attachment: { attachmentId: 'old-img' } }] },
  ...Array.from({ length: 150 }, (_, i) => ({ id: `a${i}`, role: 'assistant', content: [{ type: 'text', text: 'h'.repeat(7700) }], source: { kind: 'model', provider: 'other', model: 'other' } })),
  userMsg('latest', 'TASK_927_请检查附件接口'),
  { ...userMsg('switch', 'now on another model'), source: { kind: 'model-selection' } },
]

test('Bridge cold handoff never runs a clipped DSH history or acknowledges omitted messages as inherited', async () => {
  const h = makeHarness({ env: withPlan([{text:'MUST_NOT_BE_SENT'}]) })
  await assert.rejects(step(h,'over-cap',incident(),{tools:[receiptTool]}), e => e.code === 'AGY_HANDOFF_REQUIRED')
  assert.equal(h.prompts().length,0)
  assert.equal(h.runtime.sessions.get('over-cap'),undefined)
  const closed = [incident()[0],userMsg('last','NEW_DSH_TASK')]
  await step(h,'over-cap',closed)
  assert.match(h.prompts()[0].text,/PRIOR_SUMMARY_97[\s\S]*NEW_DSH_TASK/)
})

test('a v0.6.13 partial binding is not evidence of a full DSH prefix at restart', async () => {
  const h = makeHarness(), old = userMsg('a','PRIOR_STATE')
  const r = await step(h,'old-reduced',[old])
  await h.runtime.dispose()
  const path = join(h.home,'session-index.json'), index = JSON.parse(readFileSync(path,'utf8'))
  index['old-reduced'].replayReduced = true
  writeFileSync(path,JSON.stringify(index))
  const next = makeHarness({home:h.home})
  await step(next,'old-reduced',[old,asstMsg('b',r),userMsg('c','CONTINUE_TASK')])
  assert.equal(next.mcps().some(x=>x.op==='load'),false)
  assert.match(next.prompts().at(-1).text,/PRIOR_STATE[\s\S]*CONTINUE_TASK/)
  assert.notEqual(next.runtime.sessions.get('old-reduced').replayReduced,true)
})

test('a measured model window is not replaced by an unrelated sibling preflight guess', async () => {
  const account = id => ({id,enabled:true,displayName:'',home:'',env:{},contextWindow:0,visibleModels:[],weight:1,priority:1})
  const h = makeHarness({config:{accounts:[account('a'),account('b')]},contextWindow:1048576})
  const a=h.runtime.slots.get('a'), b=h.runtime.slots.get('b')
  a.preflight = b.preflight = {unlock:{status:'unknown'}}
  const model='gemini-4-neon'
  assert.equal(h.runtime.contextWindowFor(model),256000)
  a.observedWindows.set(model,512000)
  assert.equal((await h.adapter.resolveModel('antigravity',model)).context.contextWindow,512000)
  assert.equal(h.runtime.contextWindowFor('gemini-4-hydrogen'),256000)
  b.observedWindows.set(model,256000)
  assert.equal(h.runtime.contextWindowFor(model),256000,'a measured smaller sibling still constrains the global route')
  assert.equal(h.runtime.contextWindowFor(model,'a'),512000,'session status follows the serving account')
})

test('settings show the same declared capacity and observed model, not the unqualified 256K CLI fallback', async () => {
  const h = makeHarness({contextWindow:1048576, env:withPlan([{text:'ok',gen:{inputTokens:6100,cwmEstTokens:7200,cwmMaxTokens:512000}}])})
  await step(h,'status-route',[userMsg('job','start')])
  const status=h.runtime.status()
  assert.equal(status.contextPolicy.observedWindow,512000)
  assert.equal(status.configuredContextWindow,1048576)
  assert.equal(status.contextWindow,512000)
  assert.equal(status.contextPolicy.model,'gemini-4-argon')
  assert.equal(status.contextWindow,(await h.adapter.resolveModel('antigravity','gemini-4-argon')).context.contextWindow)
  assert.equal(status.contextPolicy.replayBytes,160000)
})

test('turn-scoped adapter resolution distinguishes pinned accounts and never leaks a sibling window',async()=>{
  const account=id=>({id,enabled:true,displayName:'',home:'',env:{},contextWindow:0,visibleModels:[],weight:1,priority:1})
  const h=makeHarness({config:{accounts:[account('a'),account('b')]},contextWindow:1048576})
  await h.runtime.initialWindows
  const model='gemini-4-neon', signals=[]
  for(const [id,n] of [['a',512000],['b',256000]]) {
    const slot=h.runtime.slots.get(id)
    slot.preflight={unlock:{status:'unknown'}}
    slot.observedWindows.set(model,n)
    h.runtime.sessionAccountPins.set(`s-${id}`,{accountId:id,updatedAt:Date.now()})
    const ctrl=new AbortController(); signals.push(ctrl)
    await h.runtime.bindContextTurn(`s-${id}`,ctrl.signal)
  }
  const read=async (ctrl,m=model)=>(await h.adapter.prepareCall('antigravity',m,ctrl?.signal)).model.context.contextWindow
  assert.deepEqual(await Promise.all([read(signals[0]),read(signals[1]),read(),read(signals[0],'gemini-4-carbon')]),[512000,256000,256000,256000])
  assert.equal(h.runtime.agySafeCompactionTokensFor(model,'s-a'),409600)
  await h.runtime.bindContextTurn('s-b',signals[0].signal)
  assert.equal(await read(signals[0]),256000,'ambiguous signals must fall back to global pricing')
  h.runtime.configure({contextWindow:128000})
  assert.equal(await read(signals[1]),128000)
})

test('an over-budget pause reaches only the admitted main request and starts no worker',async()=>{
  const h=makeHarness(), {signal}=new AbortController()
  const id='same-owner'
  assert.equal(h.runtime.deferHandoffPause(id,signal,'paused'),false)
  await h.runtime.bindContextTurn(id,signal)
  assert.equal(h.runtime.deferHandoffPause('other',signal,'paused'),false)
  assert.equal(h.runtime.deferHandoffPause(id,signal,'paused'),true)
  await assert.rejects(step(h,id,[userMsg('v','current')],{signal}),/paused/)
  assert.equal(h.runtime.slots.get('default').process,undefined)
  assert.equal(h.prompts().length,0)
  const other=new AbortController()
  await h.runtime.bindContextTurn(id,other.signal)
  await step(h,id,[userMsg('v','current'),userMsg('v2','continue')],{signal:other.signal})
  assert.equal(h.prompts().length,1)
})

test('same owner and CLI restore metadata before prepareCall, without launching ACP or trusting a stale binding',async()=>{
  const home=mkTemp('agy-window-'), model='gemini-4-neon', id='restarted'
  const accountFile=join(home,'agy','antigravity-oauth-token')
  mkdirSync(dirname(accountFile),{recursive:true})
  const identity=email=>writeFileSync(accountFile,JSON.stringify({id_token_email:email}))
  identity('offline-one@example.invalid')
  const bill=n=>({...withPlan([{text:'ok',gen:{inputTokens:4000,cwmEstTokens:5000,cwmMaxTokens:n}}]),FAKE_AGY_EXTRA_MODELS:model})
  const h=makeHarness({home,contextWindow:1048576,env:bill(512000)})
  const user=userMsg('old','UNIQUE_PRIVATE_TASK'), output=await step(h,id,[user],{model})
  assert.equal(h.runtime.requiresColdReplay(id,model),false)
  assert.equal(h.runtime.status().contextPolicy.windowSource,'bill')
  await h.runtime.dispose()
  const path=join(home,'context-windows.json'), saved=readFileSync(path,'utf8')
  assert.doesNotMatch(saved,/offline-one|@example|UNIQUE_PRIVATE_TASK|restarted|agy-window-/)
  assert.equal(JSON.parse(saved).length,1)
  const reboot=async (extra={})=>{
    const h2=makeHarness({home,contextWindow:1048576,env:bill(384000),...extra})
    const {signal}=new AbortController()
    await h2.runtime.bindContextTurn(id,signal)
    const window=(await h2.adapter.prepareCall('antigravity',model,signal)).model.context.contextWindow
    return {...h2,window}
  }
  const next=await reboot()
  assert.equal(next.window,512000)
  assert.equal(next.runtime.status().contextPolicy.windowSource,'cache')
  assert.equal(next.runtime.status().contextWindow,512000)
  assert.equal(next.runtime.status().contextPolicy.replayBytes,160000)
  assert.equal(next.runtime.slots.get('default').process,undefined)
  assert.equal(next.runtime.requiresColdReplay(id,model),false)
  assert.equal(next.runtime.requiresColdReplay('new-id',model),true)
  assert.equal(next.runtime.sessionContextWindow('gemini-4-hydrogen',id),256000)
  await step(next,id,[user,asstMsg('a',output),userMsg('n','resume')],{model})
  assert.equal(next.runtime.status().contextWindow,384000)
  assert.equal(next.runtime.status().contextPolicy.windowSource,'bill')
  assert.ok(next.mcps().some(v=>v.op==='load'))
  await next.runtime.dispose()
  const switched=await reboot({env:{FAKE_AGY_VERSION:'1.5.30'}})
  assert.equal(switched.window,384000)
  await switched.runtime.ensureReady()
  assert.equal(switched.runtime.status().contextPolicy.observedWindow,undefined,'changed ACP handshake rejects cached measurement')
  await switched.runtime.dispose()
  const again=await reboot()
  assert.equal(again.runtime.status().contextPolicy.observedWindow,undefined,'a disproved handshake must stay invalid across another restart')
  await again.runtime.dispose()
  writeFileSync(path,saved)
  identity('offline-two@example.invalid')
  const replaced=await reboot()
  assert.notEqual(replaced.window,384000)
  assert.equal(replaced.runtime.status().contextPolicy.observedWindow,undefined)
  await replaced.runtime.dispose()
  identity('offline-one@example.invalid')
  for(const bad of ['{broken',JSON.stringify(JSON.parse(saved).map(r=>({...r,at:Date.now()-8*86400000}))),
      JSON.stringify(JSON.parse(saved).map(r=>({...r,binary:'a'.repeat(64)})))]){
    writeFileSync(path,bad)
    const rejected=await reboot()
    assert.equal(rejected.runtime.status().contextPolicy.observedWindow,undefined)
    await rejected.runtime.dispose()
  }
})

test('version + exact digest + handshake required; never interpret unlock as a step budget', () => {
  const pre = { binary: 'fake', version: '1.5.30', unlock: { status: 'unlocked' } }
  const sha = 'b'.repeat(64), profiles = [{ version: '1.5.30', sha256: sha, maxInputBytes: 500000 }]
  const policy = (hash, version, entries = profiles) => runningBuild(pre, 'stable', hash, { agentInfo: { version } }, entries)
  assert.equal(policy(sha, '1.5.30').replayBytes, 500000)
  for (const p of [policy(sha, '1.5.31'), policy(undefined, '1.5.30'), policy(sha, undefined), policy('a'.repeat(64), '1.5.30'), policy(sha, '1.5.30', [])]) {
    assert.equal(p.replayBytes, 160000)
    assert.notEqual(p.mode, 'verified')
  }
  assert.equal(Config({}).autoPatch, false)
  assert.equal(contextLoss(0, 1159639, 68283, 84387), true)
  assert.equal(contextLoss(449152, 1670, 104695, 111700), true)
  assert.equal(contextLoss(0, 160000, 68283, 84387), false)
})

test('old capability on disk or cached in a live front cannot restore a stale worker after CLI replacement', async () => {
  const home = mkTemp('agy-build-'), binary = join(home, 'cli.mjs')
  // A synthetic CLI shim, replaced at an unchanged path while the front is live.
  const fakeURL = new URL('./fake-agy.mjs', import.meta.url).href
  writeFileSync(binary, `import ${JSON.stringify(fakeURL)}; // old`)
  const oldHash = await computeBinaryDigest(binary, true)
  let version = '1.5.27', checks = 0
  const env = withPlan([{ text: 'done' }])
  const h = makeHarness({ home, env, contextWindow: 1048576, config: { command: binary,
    verifiedReplayProfiles: [{ version, sha256: oldHash, maxInputBytes: 420000 }] },
    runCommand: async argv => {
      if (argv.includes('--version')) checks++
      return { code: 0, stdout: argv.includes('--version') ? version : '{}', stderr: '' }
    } })
  const first = await step(h, 'build', [userMsg('a', 'hello')])
  assert.equal(h.runtime.status().sessionContextPolicies.build.replayBytes, 420000)
  const n = checks
  version = env.FAKE_AGY_VERSION = '1.5.30'
  writeFileSync(binary, `import ${JSON.stringify(fakeURL)}; // new`)
  await step(h, 'build', [userMsg('a', 'hello'), asstMsg('b', first), userMsg('c', 'new question')])
  assert.ok(checks > n)
  assert.equal(h.runtime.status().sessionContextPolicies.build.replayBytes, 160000)
  assert.equal(h.runtime.status().sessionContextPolicies.build.version, version)
  assert.ok(h.runtime.status().contextNotices.build.some(e => e.reason === 'changed'))
  assert.equal(h.mcps().filter(x => x.op === 'load').length, 0)
  assert.match(h.prompts().at(-1).text, /hello[\s\S]*new question$/)
})

test('incident reconstruction stays bounded and observable, guard refuses incomplete auxiliary snapshots without erasing the main binding', async () => {
  const h = makeHarness({ env: withPlan([{ text: 'ok' }]) })
  const originalHistory = incident()
  await assert.rejects(step(h, 'incident', originalHistory), {code:'AGY_HANDOFF_REQUIRED'})
  assert.equal(h.prompts().length,0)
  // Only a valid, smaller DSH surface may start the main worker.
  const msgs = [...originalHistory.slice(0, 2), ...originalHistory.slice(-12)]
  const first = await step(h, 'incident', msgs)
  const sent = h.prompts()[0]
  assert.ok(sent.text.endsWith('TASK_927_请检查附件接口'))
  assert.match(sent.text, /PRIOR_SUMMARY_97/)
  assert.equal(sent.images, 0)
  assert.ok(Buffer.byteLength(sent.text) <= 160000)
  const index = () => JSON.parse(readFileSync(join(h.home, 'session-index.json'), 'utf8')).incident
  assert.notEqual(index().replayReduced, true)
  for (const original of [originalHistory, [userMsg('u', 'x'.repeat(161000))], [toolMsg('t', 'a', 'x'.repeat(161000))], [{ ...toolMsg('t', 'a', ''), content: [{ type: 'image', attachment: { attachmentId: 'only-image' } }] }]]) {
    await assert.rejects(step(h, 'incident', [...original, { role: 'user', content: [{ type: 'text', text: 'summarize' }] }], { purpose: 'compaction' }), failedIntegrity)
    assert.equal(index().acpSessionId, sent.session)
  }
  assert.equal(h.prompts().length, 1)
  await step(h, 'incident', [...msgs, asstMsg('ans', first), userMsg('next', 'one more')])
  assert.equal(h.prompts().at(-1).session, sent.session)
  assert.equal(h.prompts().at(-1).text, 'one more')
  await h.runtime.dispose()
  const notices = makeHarness({ home: h.home }).runtime.status().contextNotices.incident
  assert.ok(!notices.some(n => n.reason === 'too-large' && n.kind === 'blocked'), 'successful handoff must not leave a false terminal warning')
  assert.ok(notices.some(n => n.droppedMessages === 0 && n.omittedHistoryImages === 1))
  assert.ok(notices.some(n => n.reason === 'incomplete-summary'))
  assert.doesNotMatch(JSON.stringify(notices), /TASK_927|old-img/)
})

test('unverifiable extended input never hands a proposed tool to DSH, and the next retry is demoted', async () => {
  const h = makeHarness({ contextWindow: 1048576,
    config: { verifiedReplayProfiles: [{ version: '1.5.27', sha256: await computeBinaryDigest(fakeAgy, true), maxInputBytes: 500000 }] },
    env: withPlan([{ tool: { name: 'echo', args: {} } }, { text: 'safe retry' }]) })
  const output = []
  // Exercise the verified 160–500KB range without sacrificing any text.
  const extended = [...incident().slice(0, 42), ...incident().slice(-2)]
  await assert.rejects(async () => {
    for await (const c of h.adapter.stream({ sessionId: 'risky', provider: 'antigravity', model: 'gemini-3.8-flash', tools: [receiptTool], messages: extended })) output.push(c)
  }, failedIntegrity)
  assert.deepEqual(callsOf(output), [])
  assert.equal(h.runtime.status().contextNotices.risky.at(-1).reason, 'no-usage')
  assert.equal(h.runtime.sessions.get('risky'), undefined)
  await assert.rejects(step(h, 'risky', extended, { model: 'gemini-3.8-flash' }), {code:'AGY_HANDOFF_REQUIRED'})
  assert.equal(h.prompts().length, 1)
  await step(h, 'risky', [extended[0], ...extended.slice(-2)], { model: 'gemini-3.8-flash' })
  assert.ok(Buffer.byteLength(h.prompts()[0].text) > 160000)
  assert.ok(Buffer.byteLength(h.prompts()[1].text) <= 160000)
})

test('real 512K observation is scoped to its model and a same-session input cliff blocks before dispatch', async () => {
  const h = makeHarness({ contextWindow: 1048576, env: withPlan([
    { gen: { inputTokens: 2152, cachedReadTokens: 447000, cwmEstTokens: 453291, cwmMaxTokens: 512000 }, text: 'start' },
    { gen: { inputTokens: 104695, cwmEstTokens: 111700, cwmMaxTokens: 512000 }, tool: { name: 'echo' } },
  ]) })
  const id = 'loss', m = userMsg('u', 'question'), model = 'claude-sonnet-5-5'
  const t = await step(h, id, [m], { model })
  assert.equal(h.runtime.status().sessionContextPolicies.loss.observedWindow, 512000)
  assert.equal(h.runtime.contextWindowFor(model), 512000)
  assert.notEqual(h.runtime.contextWindowFor('gemini-4-argon'), 512000)
  await assert.rejects(step(h, id, [m, asstMsg('a', t), userMsg('u2', 'continue')], { model, tools: [receiptTool] }), failedIntegrity)
  const n = h.runtime.status().contextNotices.loss.at(-1)
  assert.deepEqual([n.reason, n.fromTokens, n.toTokens], ['context-loss', 449152, 104695])
})

test('late and batched checkpoints block the next prompt; an unreadable cursor never looks like -1', async () => {
  const h = makeHarness(), u = userMsg('u','before')
  const t = await step(h, 'cp', [u])
  const path = join(h.home, 'agy', 'conversations', `${h.prompts()[0].session}.db`)
  const db = new DatabaseSync(path)
  try {
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER); INSERT INTO steps VALUES (10,23,3),(11,23,3); BEGIN EXCLUSIVE')
    assert.equal(usageWatermark(path), undefined)
    db.exec('ROLLBACK')
  } finally { db.close() }
  await assert.rejects(step(h, 'cp', [u, asstMsg('a',t), userMsg('new','continue')]), failedIntegrity)
  assert.equal(h.prompts().length, 1)
  assert.equal(h.runtime.status().contextNotices.cp.find(n => n.kind === 'checkpoint').count, 2)
  assert.equal(h.runtime.sessions.get('cp'), undefined)
})

test('oversized summary signals only the originating turn, sends no prompt and never mounts MCP', async () => {
  const h = makeHarness({ env: withPlan([{text:'summary from fake',gen:{inputTokens:1420,outputTokens:59}}, {tool:{name:'echo'},text:'done'}]) })
  const a = new AbortController(), b = new AbortController()
  const summarize = messages => step(h, 'scope', [...messages, {role:'user',content:[{type:'text',text:'summarize'}]}],
    {purpose:'compaction', tools:[receiptTool],signal:a.signal})
  await assert.rejects(summarize(incident()),failedIntegrity)
  assert.equal(h.runtime.consumeOversizedSummary('other',a.signal),false)
  assert.equal(h.runtime.consumeOversizedSummary('scope',b.signal),false)
  assert.equal(h.runtime.consumeOversizedSummary('scope',a.signal),true)
  assert.equal(h.runtime.consumeOversizedSummary('scope',a.signal),false)
  assert.equal(h.mcps().length,0)
  const summary=await summarize([userMsg('q','first')])
  const charges=summary.filter(c=>c.type==='usage')
  assert.equal(charges.length,1)
  assert.equal(charges[0].usage.inputTokens,1420)
  assert.equal(h.runtime.slots.get('default').usage.inputTokens,1420, 'held summary is charged once to its account')
  assert.equal(h.mcps()[0].url,undefined)
  assert.equal(h.runtime.sessions.get('scope'),undefined)
  const messages=[{...userMsg('c1','CM1'),source:{kind:'compact-checkpoint'}},
    {...userMsg('c2','CM2'),source:{kind:'compact-checkpoint'}}, userMsg('q','new task')]
  const chunks=await step(h,'scope',messages,{tools:[receiptTool]})
  const [call]=callsOf(chunks)
  assert.equal(call.name,'echo')
  assert.ok(h.mcps()[1].url)
  assert.match(h.prompts()[1].text,/<dsh_history>[\s\S]*CM1[\s\S]*CM2[\s\S]*<\/dsh_history>[\s\S]*new task/)
  await step(h,'scope',[...messages,asstMsg('ack',chunks),toolMsg('tool',call.id,'completed once')],{tools:[receiptTool]})
  assert.equal(h.prompts().length,2,'DSH delivers the receipt to the parked MCP call without reexecution')
})

test('the actual worker budget wins over unrelated verified profiles; unavailable media never triggers a text-size retry', async () => {
  const h=makeHarness({config:{verifiedReplayProfiles:[{version:'2.1.0',sha256:'f'.repeat(64),maxInputBytes:500000}]}})
  const signal=new AbortController().signal
  const instruction={role:'user',content:[{type:'text',text:'summarize'}]}
  const opts={purpose:'compaction',signal}
  await assert.rejects(step(h,'actual',[userMsg('big','x'.repeat(170000)),instruction],opts),failedIntegrity)
  assert.equal(h.runtime.consumeOversizedSummary('actual',signal),true)
  await assert.rejects(step(h,'actual',[incident()[1],instruction],opts),failedIntegrity)
  assert.equal(h.runtime.consumeOversizedSummary('actual',signal),false)
  assert.equal(h.prompts().length,0)
})

test('cancellation during summary attachment resolution never starts an ACP prompt or updates main state', async () => {
  const h=makeHarness(), ctrl=new AbortController()
  h.runtime.host.readImage=async()=>{ctrl.abort();return {data:'AA==',mimeType:'image/png'}}
  await assert.rejects(step(h,'cancelled',[incident()[1],userMsg('instruction','summarize')],
    {purpose:'compaction',signal:ctrl.signal}),{name:'AbortError'})
  assert.equal(h.prompts().length,0)
  assert.equal(h.runtime.sessions.get('cancelled'),undefined)
})

test('never publish a partial compaction response when output hits the generation cap', async () => {
  const h = makeHarness({ config: { longDecodeContinuations: 3 }, env: withPlan([{ text: 'not a complete checkpoint', stop:'max_tokens' }]) })
  const chunks = []
  await assert.rejects(async () => {
    for await (const c of h.adapter.stream({ provider: 'antigravity', sessionId:'partial', model:'gemini-4-argon', purpose:'compaction',
      messages:[userMsg('u','question'),{role:'user',content:[{type:'text',text:'summarize'}]}] })) chunks.push(c)
  }, failedIntegrity)
  assert.deepEqual(chunks, [])
  assert.equal(h.runtime.status().contextNotices.partial.at(-1).reason,'incomplete-summary')
})

test('network interruption after a healthy generation keeps the warm worker exactly once', async () => {
  const network = { chunks: ['There was a network issue connecting to the server, please try again.'] }
  const h = makeHarness({ env: withPlan([{ text: 'ready' }, network, network, { text: 'recovered' }]) })
  const u = userMsg('u1', 'bootstrap'), t = await step(h, 'transport', [u])
  const msgs = [u, asstMsg('a',t), userMsg('u2', 'TASK_X')]
  for (let i = 0; i < 2; i++) await assert.rejects(step(h,'transport',msgs), { code: 'TRANSPORT' })
  await step(h,'transport',msgs)
  const p = h.prompts()
  assert.equal(p[2].session,p[1].session)
  assert.match(p[2].text,/TASK_X/)
  assert.notEqual(p[3].session,p[2].session)
  assert.match(p[3].text, /bootstrap[\s\S]*TASK_X/)
  assert.deepEqual(h.runtime.status().contextNotices.transport.filter(n => n.kind === 'transport').map(n=>n.reason), ['resume','rebuild'])
})

test('parked result + model switch selects the real target, and same-id text edits force a rebuild', async () => {
  const h = makeHarness({ env: withPlan([{ tool: { name: 'echo' } }, { text: 'confirmed' }, { text: 'edited' }]) })
  const model = 'claude-sonnet-5-5', u = userMsg('initial', 'TASK')
  const c = await step(h,'park',[u],{ tools: [receiptTool] })
  const result = toolMsg('result', callsOf(c)[0].id, 'COMPLETED')
  const a = asstMsg('a',c)
  const d = await step(h,'park',[u,a,result],{model, tools:[receiptTool]})
  assert.equal(h.prompts()[1].model,model)
  assert.match(h.prompts()[1].text,/TASK[\s\S]*COMPLETED/)
  await step(h,'park',[userMsg('initial','CORRECTED'),a,result,asstMsg('d',d),userMsg('new','follow')],{model})
  assert.notEqual(h.prompts()[2].session,h.prompts()[1].session)
  assert.match(h.prompts()[2].text,/CORRECTED/)
})

test('resume cannot reuse a previous high bill as proof of a new generation, or leak unverified text', async () => {
  for (const [entry, reason] of [[{ text:'NO_USAGE' }, 'no-usage'], [{ gen: { inputTokens: 104695 }, text:'LOSS' }, 'context-loss']]) {
    const h = makeHarness({ env: withPlan([{gen: {inputTokens: 449152},text:'one'}]) })
    const u = userMsg('first','hello')
    const one = await step(h,'persist-check',[u])
    await h.runtime.dispose()
    const second = makeHarness({ home:h.home, env:withPlan([entry]) }), chunks = []
    await assert.rejects(async () => {
      for await (const c of second.adapter.stream({sessionId:'persist-check', model:'gemini-4-argon', provider:'antigravity',
        messages:[u,asstMsg('a',one),userMsg('next','continue')]})) chunks.push(c)
    }, failedIntegrity)
    assert.equal(second.mcps().filter(m=>m.op==='load').length,1)
    assert.equal(second.runtime.status().contextNotices['persist-check'].at(-1).reason,reason)
    assert.equal(chunks.length,0)
  }
})

test('verified build with the incident-sized input and a collapsed first bill stops before tools', async () => {
  const h = makeHarness({contextWindow:1048576,
    config:{verifiedReplayProfiles:[{version:'1.5.27',sha256:await computeBinaryDigest(fakeAgy,true),maxInputBytes:1500000}]},
    env:withPlan([{ gen:{inputTokens:68283,cwmEstTokens:84387,cwmMaxTokens:512000},tool:{name:'echo'} }])})
  // Independently observed trajectory capacity does not determine the step limit.
  const original = h.runtime.select.bind(h.runtime)
  h.runtime.select = async (...args) => {
    const changed = await original(...args)
    h.runtime.slots.get('default').observedWindows.set('gemini-4-argon',786432)
    return changed
  }
  await assert.rejects(step(h,'cliff',incident(),{tools:[receiptTool]}),failedIntegrity)
  assert.ok(Buffer.byteLength(h.prompts()[0].text)>1150000)
  assert.equal(h.runtime.status().contextNotices.cliff.at(-1).reason,'context-loss')
})

test('a same-id edit or unknown generation after restart never session/loads the unsafe binding', async () => {
  for (const edit of [true,false]) {
    const h = makeHarness(), u = userMsg('u','old')
    const a = await step(h,'restore',[u])
    await h.runtime.dispose()
    if (!edit) {
      const file = join(h.home,'session-index.json'), index = JSON.parse(readFileSync(file,'utf8'))
      delete index.restore.buildId
      writeFileSync(file,JSON.stringify(index))
    }
    const h2 = makeHarness({home:h.home})
    await step(h2,'restore',[edit ? userMsg('u','edited') : u, asstMsg('a',a), userMsg('v','continue')])
    assert.equal(h2.mcps().some(m=>m.op==='load'),false)
    assert.match(h2.prompts()[1].text, edit ? /edited/ : /old/)
    if(!edit) assert.ok(h2.runtime.status().contextNotices.restore.some(n=>n.reason==='missing-proof'))
  }
})

test('bounded journal only accepts numeric details and safe reasons; it cannot resurrect prompt data', () => {
  const path = join(mkTemp('agy-journal-'),'journal.json')
  const j = new ContextJournal(path)
  for(let n=0;n<12;n++) j.add('s',{kind:'blocked',reason:'context-loss',fromTokens:n,secret:'sensitive'})
  const h = new ContextJournal(path).snapshot().s
  assert.equal(h.length,8)
  assert.equal(h[0].fromTokens,4)
  assert.doesNotMatch(readFileSync(path,'utf8'),/sensitive/)
})
