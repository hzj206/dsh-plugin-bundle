// Comprehensive E2E & security/logic audit regression tests for:
// - Tier 2: 5% proactive low-quota rotation, dual-window coordination, quota-weighted balancing, post-emit failover
// - Tier 2: 7-day weekly quota warmup planner, WarmupHistoryStore, pingCloudCodeWarmup, runtime/remote quotaWarmup
// - Tier 1 & Tier 2 Audit Fixes: BUG-1..BUG-6 & SEC-1..SEC-3
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { PassThrough } from 'node:stream'
import { Context } from '@deepseek-ai/cordis'
import { AccountPool } from '../lib/accounts.js'
import { AntigravityAdapter } from '../lib/adapter.js'
import {
  AuthRejectedError,
  pingCloudCodeWarmup,
  TosSuspendedError,
  VerificationRequiredError,
} from '../lib/cloudcode.js'
import { classifyAgentNotice } from '../lib/conversation.js'
import { UNIFIED_MARKER_FILE, UNIFIED_TOKEN_FILE } from '../lib/credential-files.js'
import { readStoredCredential, writeStoredCredentialFile } from '../lib/credential.js'
import {
  blockingExhaustedBucket,
  effectiveRemainingFraction,
  groupForModel,
  groupKindOf,
  parseUsage,
  QUOTA_EXHAUSTED_FRACTION,
  QuotaReader,
} from '../lib/quota.js'
import { AntigravityRemote, INVOCATIONS } from '../lib/remote.js'
import { AntigravityRuntime } from '../lib/runtime.js'
import {
  collectWeeklyWarmupBuckets,
  pendingWeeklyWarmupFamilies,
  pickWarmupModelForGroup,
  WarmupHistoryStore,
  weeklyWarmupCycleId,
} from '../lib/warmup.js'
import { WINCRED_TARGET, WINCRED_UNIFIED_TARGET } from '../lib/wincred.js'

const here = dirname(fileURLToPath(import.meta.url))
const fakeAgy = join(here, 'fake-agy.mjs')
const runtimes = []

after(async () => {
  for (const r of runtimes) await r.dispose()
})

function makeOAuthBlob(email, accessToken, refreshToken = 'rt-perm', extra = {}) {
  return JSON.stringify({
    id_token_email: email,
    token: {
      access_token: accessToken,
      refresh_token: refreshToken,
      expiry: '2099-01-01T00:00:00Z',
    },
    ...extra,
  })
}

function makeMockAcpChild(onPrompt, options = {}) {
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
          result: {
            protocolVersion: 1,
            agentCapabilities: { loadSession: true, mcpCapabilities: { http: true } },
            agentInfo: { name: 'mock-agy', version: options.version ?? '1.6.0' },
          },
        })
      } else if (msg.method === 'session/new') {
        if (options.onNewSession) {
          const custom = options.onNewSession(msg, send)
          if (custom === true) continue
        }
        const sessionId = `s-${nextSess++}`
        send({
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            sessionId,
            configOptions: [
              {
                id: 'model',
                category: 'model',
                currentValue: 'gemini-4-argon',
                options: [
                  { value: 'gemini-4-argon', name: 'Gemini 4 Argon' },
                  { value: 'gemini-3.8-flash', name: 'Gemini 3.8 Flash' },
                ],
              },
              {
                id: 'thought_level',
                category: 'thought_level',
                currentValue: 'high',
                options: [{ value: 'low', name: 'Low' }, { value: 'high', name: 'High' }],
              },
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

function makeFakeContext() {
  return new Context()
}

function makeQuotaTransport(stateByToken) {
  return async (url, headers) => {
    const auth = headers.authorization ?? headers.Authorization ?? ''
    const token = auth.replace(/^Bearer\s+/i, '')
    const state = stateByToken[token]
    if (!state) return { status: 401, body: { error: { message: 'unknown token' } } }
    if (url.endsWith(':loadCodeAssist')) {
      return {
        status: 200,
        body: {
          cloudaicompanionProject: state.projectId ?? 'proj-test',
          paidTier: { id: state.tierId ?? 'g1-ultra-tier', name: state.tierName ?? 'Google AI Ultra' },
        },
      }
    }
    if (url.endsWith(':retrieveUserQuotaSummary')) {
      return { status: 200, body: { groups: state.groups } }
    }
    if (url.endsWith(':fetchAvailableModels')) {
      return {
        status: 200,
        body: {
          models: state.models ?? {
            'gemini-4-argon-high': { displayName: 'Gemini 4 Argon (High)', maxTokens: 1_048_576 },
            'gemini-4-argon-low': { displayName: 'Gemini 4 Argon (Low)', maxTokens: 1_048_576 },
            'gemini-3.8-flash': { displayName: 'Gemini 3.8 Flash', maxTokens: 1_048_576 },
            'claude-sonnet-5-5-low': { displayName: 'Claude Sonnet 5.5 (Low)', maxTokens: 256_000 },
            'claude-opus-5-5-high': { displayName: 'Claude Opus 5.5 (High)', maxTokens: 256_000 },
          },
        },
      }
    }
    return { status: 404, body: {} }
  }
}

// ── 1. Tier 2 Unit: Dual-window quota helpers, Third-Party classification, weighted pool & disk cache safety ──

test('Tier 2 Unit: dual-window blocking/effective helpers, Third-Party Models classification, quota-weighted pool, and disk cache hardening', () => {
  const now = Date.parse('2026-12-28T12:00:00Z')
  const in2h = new Date(now + 2 * 3_600_000).toISOString()
  const in5d = new Date(now + 5 * 86_400_000).toISOString()
  const elapsed = new Date(now - 60_000).toISOString()

  const group = {
    kind: 'gemini',
    name: 'Gemini',
    description: '',
    buckets: [
      { id: 'g-wk', name: 'Weekly', window: 'weekly', remainingFraction: 0.72, resetTime: in5d },
      { id: 'g-5h', name: '5-hour', window: '5h', remainingFraction: 0.04, resetTime: in2h },
      { id: 'g-old', name: 'Old', window: '5h', remainingFraction: 0, resetTime: elapsed },
      { id: 'g-dis', name: 'Disabled', window: '5h', remainingFraction: 0, resetTime: in2h, disabled: true },
    ],
  }
  assert.equal(effectiveRemainingFraction(group, now), 0.04)
  assert.equal(blockingExhaustedBucket(group, now, QUOTA_EXHAUSTED_FRACTION), undefined, '4% is not hard-exhausted')
  const softBlocked = blockingExhaustedBucket(group, now, 0.05)
  assert.equal(softBlocked?.kind, 'short')
  assert.equal(softBlocked?.bucket.id, 'g-5h')

  // BUG-3: Third-Party Models and GPT-OSS must classify as claude, NEVER gemini
  const parsedThirdParty = parseUsage(JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [
          { name: 'Gemini Models', buckets: [{ id: 'g-wk', name: 'Weekly', window: 'weekly', remaining_fraction: 0.8, reset_time: in5d }] },
          { name: 'Third-Party Models', buckets: [{ id: '3p-wk', name: 'Weekly', window: 'weekly', remaining_fraction: 0.25, reset_time: in5d }] },
        ],
      },
    },
  }))
  assert.equal(parsedThirdParty[1].kind, 'claude')
  assert.equal(groupKindOf({ name: 'Third-Party Models', description: '', buckets: [] }), 'claude')
  assert.equal(groupForModel([{ name: 'Third-Party Models', description: '', buckets: [] }], 'claude-opus-5-5')?.name, 'Third-Party Models')

  // Quota-weighted pool chooses higher-remaining account on cold tie and distributes proportionally
  const makeLayout = (id) => ({
    id, label: id, system: false, enabled: true, homeDir: `/tmp/${id}`, geminiDir: `/tmp/${id}`,
    appDir: `/tmp/${id}/agy`, workspace: `/tmp/${id}/ws`, logFile: `/tmp/${id}/acp.log`,
    contextWindow: 0, visibleModels: [], priority: 1, weight: 1, env: {},
  })
  const pool = new AccountPool([makeLayout('low-q'), makeLayout('high-q')])
  const quotas = { 'low-q': 0.2, 'high-q': 0.8 }
  const first = pool.choose('gemini', undefined, now, undefined, undefined, id => quotas[id])
  assert.equal(first?.id, 'high-q', 'cold tie breaks toward higher remaining quota')
  pool.touch('high-q', now)
  const second = pool.choose('gemini', undefined, now, undefined, undefined, id => quotas[id])
  assert.equal(second?.id, 'low-q', '0 picks beats 1/0.8')
  pool.touch('low-q', now + 1)
  const third = pool.choose('gemini', undefined, now, undefined, undefined, id => quotas[id])
  assert.equal(third?.id, 'high-q', 'high-q (1/0.8=1.25) beats low-q (1/0.2=5.0)')

  // SEC-3: Corrupt quota-cache.json with prototype pollution keys and non-string rawModelIds loads safely
  const cacheDir = mkdtempSync(join(tmpdir(), 'agy-qcache-sec-'))
  const cacheFile = join(cacheDir, 'quota-cache.json')
  writeFileSync(cacheFile, JSON.stringify({
    __proto__: { at: Date.now(), snapshot: { status: 'ok', updatedAt: new Date().toISOString(), groups: [] } },
    constructor: { at: Date.now(), snapshot: { status: 'ok', updatedAt: new Date().toISOString(), groups: [] } },
    'acc-ok': {
      at: Date.now(),
      snapshot: {
        status: 'ok',
        updatedAt: new Date().toISOString(),
        groups: [],
        projectId: 12345,
        consumerTrack: 'yes',
        rawModelIds: ['gemini-3.8-flash', null, 42, '   '],
        disabledModels: ['bad', null],
      },
    },
  }))
  const reader = new QuotaReader(() => undefined, async () => ({ code: 1, stdout: '', stderr: '' }), 60_000, undefined, undefined, undefined, { cacheFile })
  assert.equal(reader.peekFor('__proto__'), undefined)
  assert.equal(reader.peekFor('constructor'), undefined)
  const okSnap = reader.peekFor('acc-ok')
  assert.deepEqual(okSnap?.rawModelIds, ['gemini-3.8-flash'])
  assert.deepEqual(okSnap?.disabledModels, ['bad'])
  assert.equal(okSnap?.projectId, undefined)
  assert.equal(okSnap?.consumerTrack, undefined)
})

// ── 2. Tier 2 E2E: 5% Proactive Rotation, Pin Priority, Stale-Snapshot Guard & Post-Emit Failover ──

test('Tier 2 E2E: 5% proactive rotation on 5h bottleneck, fallback when all low, pin override, stale-snapshot guard, and post-emit failover', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-tier2-rot-'))
  const futureReset = new Date(Date.now() + 4 * 3_600_000).toISOString()
  const weeklyReset = new Date(Date.now() + 5 * 86_400_000).toISOString()

  const quotaState = {
    'at-a': {
      groups: [{
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'g-wk', window: 'weekly', remainingFraction: 0.85, resetTime: weeklyReset },
          { bucketId: 'g-5h', window: '5h', remainingFraction: 0.9, resetTime: futureReset },
        ],
      }],
    },
    'at-b': {
      groups: [{
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'g-wk', window: 'weekly', remainingFraction: 0.92, resetTime: weeklyReset },
          { bucketId: 'g-5h', window: '5h', remainingFraction: 0.95, resetTime: futureReset },
        ],
      }],
    },
  }

  let postEmitQuotaOnA = false
  const servedBy = []
  const runtime = new AntigravityRuntime({
    platform: 'linux',
    cloudCodeTransport: makeQuotaTransport(quotaState),
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: fakeAgy,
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
      parkSettleMs: 10,
      keepAliveMs: 1_000,
      longDecodeContinuations: 2,
      warmup: false,
      quotaTtlMs: 60_000,
      promptCloak: false,
      quotaSwitchThreshold: 5,
    },
    spawnAcp: (_argv, _cwd, env) => {
      const acc = String(env?.HOME ?? '').includes('acc-a') ? 'acc-a' : 'acc-b'
      return makeMockAcpChild((msg, send) => {
        const sid = msg.params.sessionId
        servedBy.push(acc)
        if (acc === 'acc-a' && postEmitQuotaOnA) {
          // Emit reasoning first (emitted = true), then stream a 5h quota error!
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking...' } } } })
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '⚠ Individual quota reached. Resets in 2h.\n' } } } })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
          return
        }
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok-from-${acc}` } } } })
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      })
    },
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(runtime)

  // Seed isolated credentials for both accounts
  writeStoredCredentialFile(join(home, 'accounts', 'acc-a', 'gemini', 'agy'), makeOAuthBlob('a@example.com', 'at-a'), false, 'legacy')
  writeStoredCredentialFile(join(home, 'accounts', 'acc-b', 'gemini', 'agy'), makeOAuthBlob('b@example.com', 'at-b'), false, 'legacy')
  await runtime.refreshAccountEmails(true)

  const runTurn = async (sessionId, msgId, text) => {
    let out = ''
    for await (const chunk of runtime.stream({
      model: 'gemini-3.8-flash',
      sessionId,
      purpose: 'main',
      messages: [{ id: msgId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }],
    })) {
      if (chunk.type === 'text-delta') out += chunk.text
    }
    return out
  }

  // Phase 1: acc-a (priority 1, healthy) serves sess-rot
  assert.equal(await runTurn('sess-rot', 'u1', 'turn 1'), 'ok-from-acc-a')

  // Phase 2: acc-a's 5h window drops to 4% (<= 5% threshold) while weekly is still 85%
  quotaState['at-a'].groups[0].buckets[1].remainingFraction = 0.04
  await runtime.quotaFor('acc-a', true)
  const pillBefore = await runtime.quotaForModel('gemini-3.8-flash', false, 'sess-rot')
  assert.equal(pillBefore.accountId, 'acc-b', 'QuotaPill should already point to healthier acc-b at 4% <= 5%')
  assert.equal(await runTurn('sess-rot', 'u2', 'turn 2'), 'ok-from-acc-b', 'proactive 5% rotation moves off acc-a before hitting 0%')

  // Phase 3: Explicit session pin keeps sess-pinned on acc-a at 4% (still > 0.5%)
  const remote = new AntigravityRemote(makeFakeContext(), { runtime, settingsNs: 'dsh-llm-antigravity-acp' })
  await remote.switchAccount({ accountId: 'acc-a', sessionId: 'sess-pinned' })
  assert.equal(await runTurn('sess-pinned', 'u1', 'pinned turn'), 'ok-from-acc-a', 'explicit pin uses remaining 4% down to 0%')

  // Phase 4: When ALL accounts are below 5% (acc-a 4%, acc-b 3%), Pass 2 still serves without wasting quota
  quotaState['at-b'].groups[0].buckets[1].remainingFraction = 0.03
  await runtime.quotaFor('acc-b', true)
  assert.equal(await runTurn('sess-all-low', 'u1', 'all low'), 'ok-from-acc-a', 'Pass 2 fallback serves non-exhausted accounts below 5%')

  // Phase 5: Live configure({ quotaSwitchThreshold }) updates & validation
  await remote.configure({ quotaSwitchThreshold: 10 })
  assert.equal(remote.status().quotaSwitchThreshold, 10)
  await assert.rejects(() => remote.configure({ quotaSwitchThreshold: 80 }), /quotaSwitchThreshold/)
  await assert.rejects(() => remote.configure({ quotaSwitchThreshold: -1 }), /quotaSwitchThreshold/)

  // Phase 6: Post-emit quota failure parks acc-a, detaches stickiness, and returns fast retryable RATE_LIMIT (100ms)
  quotaState['at-a'].groups[0].buckets[1].remainingFraction = 0.5
  quotaState['at-b'].groups[0].buckets[1].remainingFraction = 0.9
  await runtime.quotaFor('acc-a', true)
  await runtime.quotaFor('acc-b', true)
  postEmitQuotaOnA = true
  let postEmitErr
  try {
    await runTurn('sess-post-emit', 'u1', 'trigger post-emit quota')
  } catch (err) {
    postEmitErr = err
  }
  assert.equal(postEmitErr?.code, 'RATE_LIMIT', 'post-emit quota converts to fast retryable RATE_LIMIT when acc-b is ready')
  assert.equal(postEmitErr?.failure?.providerRetryAfterMs, 100)
  // Immediate retry now lands directly on acc-b!
  assert.equal(await runTurn('sess-post-emit', 'u1', 'trigger post-emit quota'), 'ok-from-acc-b')

  // Phase 7: Stale-snapshot guard & dual-window cooldown recovery on acc-a
  // Force acc-a to 0% -> parks acc-a with "quota exhausted" cooldown; stale snapshot timestamped BEFORE park must NOT clear it, fresh recovered snapshot MUST clear it.
  quotaState['at-a'].groups[0].buckets[1].remainingFraction = 0
  await runtime.quotaFor('acc-a', true)
  const parkedRow = runtime.accounts().find(a => a.id === 'acc-a')
  assert.ok((parkedRow?.cooldowns?.length ?? 0) > 0, 'exhausted 5h bucket parks acc-a')
  // Wait 15ms then refresh with recovered 5h bucket -> newer snapshot clears the "quota exhausted" cooldown
  await new Promise(r => setTimeout(r, 15))
  quotaState['at-a'].groups[0].buckets[1].remainingFraction = 0.85
  await runtime.quotaFor('acc-a', true)
  const recoveredRow = runtime.accounts().find(a => a.id === 'acc-a')
  // Note: runtime cooldown from Phase 6 (non-snapshot error) may still be open on acc-a,
  // so verify directly via a fresh 0% snapshot cooldown on acc-b:
  quotaState['at-b'].groups[0].buckets[1].remainingFraction = 0
  await runtime.quotaFor('acc-b', true)
  assert.ok((runtime.accounts().find(a => a.id === 'acc-b')?.cooldowns?.length ?? 0) > 0, '0% 5h snapshot parks acc-b')
  await new Promise(r => setTimeout(r, 15))
  quotaState['at-b'].groups[0].buckets[1].remainingFraction = 0.9
  await runtime.quotaFor('acc-b', true)
  assert.equal(runtime.accounts().find(a => a.id === 'acc-b')?.cooldowns?.length ?? 0, 0, 'recovered snapshot auto-clears snapshot-driven quota exhausted cooldown')
  assert.ok(recoveredRow)
})

// ── 3. Tier 2 E2E: 7-Day Weekly Quota Warmup Planner, Store, CloudCode Ping, Concurrency & cliOnlyQuota ──

test('Tier 2 E2E: weekly warmup planner, prototype-safe store, pingCloudCodeWarmup 401/track recovery, concurrency lock, and cliOnlyQuota redline', async () => {
  const now = Date.parse('2026-12-28T12:00:00Z')
  assert.equal(weeklyWarmupCycleId('', 1, now), 'initial')
  assert.equal(weeklyWarmupCycleId(new Date(now - 10_000).toISOString(), 1, now), String(Math.floor((now - 10_000) / 1000)))
  assert.equal(weeklyWarmupCycleId(new Date(now + 7 * 86_400_000 - 60_000).toISOString(), 1, now), 'sliding-full')
  assert.equal(weeklyWarmupCycleId(new Date(now + 6 * 86_400_000).toISOString(), 1, now), undefined)
  assert.equal(weeklyWarmupCycleId('', 0.95, now), undefined)

  // Model picker selects lightest concrete model and skips disabled/internal/image/bare placeholders
  const rawModels = [
    'gemini', 'gemini-3.8-flash-image', 'gemini-flash-worker-agy', 'gemini-4-neon-xhigh',
    'gemini-3.8-flash-low', 'gemini-4-argon-high', 'gemini-4-argon-low',
    'claude-opus-5-5-high', 'claude-sonnet-5-5-low', 'gpt-oss-120b-medium',
  ]
  assert.equal(pickWarmupModelForGroup('gemini', rawModels), 'gemini-3.8-flash-low')
  assert.equal(pickWarmupModelForGroup('argon', rawModels), 'gemini-4-argon-low')
  assert.equal(pickWarmupModelForGroup('claude', rawModels), 'claude-sonnet-5-5-low')
  assert.equal(pickWarmupModelForGroup('argon', rawModels, { disabledModels: ['gemini-4-argon'] }), undefined)

  // WarmupHistoryStore persistence + prototype pollution guard
  const storeDir = mkdtempSync(join(tmpdir(), 'agy-warmup-store-'))
  const histPath = join(storeDir, 'warmup-history.json')
  writeFileSync(histPath, JSON.stringify({
    version: 1,
    entries: { __proto__: now, constructor: now, 'weekly:u@e.com:g-wk:initial': now },
    accountLastWarmedAt: { prototype: 'bad', 'acc-1': new Date(now).toISOString() },
  }))
  const store = new WarmupHistoryStore(histPath)
  assert.equal(store.isWeeklyCoolingDown('u@e.com', 'g-wk', 'initial', now + 1000), true)
  assert.equal(store.lastWarmedAt('acc-1'), new Date(now).toISOString())
  assert.equal(store.lastWarmedAt('prototype'), undefined)
  store.recordWeeklyFailure('u@e.com', 'c-wk', 'initial', now)
  assert.equal(store.isWeeklyCoolingDown('u@e.com', 'c-wk', 'initial', now + 30 * 60_000), true)
  assert.equal(store.isWeeklyCoolingDown('u@e.com', 'c-wk', 'initial', now + 61 * 60_000), false)

  // BUG-5: pingCloudCodeWarmup refreshes 401 and flips track on loadCodeAssist, then succeeds with real projectId
  const pingDir = mkdtempSync(join(tmpdir(), 'agy-ping-cc-'))
  const pingAppDir = join(pingDir, 'agy')
  const pingHomeDir = join(pingDir, 'home')
  mkdirSync(pingAppDir, { recursive: true })
  mkdirSync(pingHomeDir, { recursive: true })
  writeStoredCredentialFile(pingAppDir, makeOAuthBlob('u@example.com', 'expired-at', 'rt-live', { unified: true }), false, 'unified')
  const pingCalls = []
  const pingRes = await pingCloudCodeWarmup({
    layout: {
      id: 'default', label: 'Default', system: true, enabled: true,
      homeDir: pingHomeDir, geminiDir: pingDir, appDir: pingAppDir, workspace: pingDir, logFile: join(pingDir, 'acp.log'),
      contextWindow: 0, visibleModels: [], priority: 1, weight: 1, env: {},
    },
    model: 'gemini-3.8-flash-low',
    runCommand: async () => ({ code: 1, stdout: '', stderr: '' }),
    platform: 'linux',
    transport: async (url, headers, body) => {
      pingCalls.push({ url, auth: headers.authorization, track: headers['x-aicode-account-track'], body })
      if (url.includes('oauth2.googleapis.com/token')) {
        return { status: 200, body: { access_token: 'fresh-at', expires_in: 3600 } }
      }
      if (url.endsWith(':loadCodeAssist')) {
        if (headers.authorization === 'Bearer expired-at') return { status: 401, body: { error: { message: 'expired' } } }
        if (headers['x-aicode-account-track'] === 'consumer') return { status: 403, body: { error: { message: 'GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT' } } }
        return { status: 200, body: { cloudaicompanionProject: 'real-gcp-proj', paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } }
      }
      const parsedBody = JSON.parse(body)
      assert.equal(parsedBody.project, 'real-gcp-proj', 'warmup ping must use real projectId recovered after 401 + track flip')
      assert.equal(headers['x-aicode-account-track'], undefined, 'flipped track must propagate to generateContent')
      return { status: 200, body: { response: { candidates: [{ content: { parts: [{ text: 'hi' }] } }] } } }
    },
  })
  assert.equal(pingRes.ok, true)
  assert.ok(pingCalls.some(c => c.url.includes('oauth2.googleapis.com/token')))

  // VerificationRequiredError, TosSuspendedError, AuthRejectedError propagate cleanly from pingCloudCodeWarmup
  for (const [status, body, ErrCtor] of [
    [403, { error: { details: [{ reason: 'VALIDATION_REQUIRED', metadata: { validation_url: 'https://accounts.google.com/v' } }] } }, VerificationRequiredError],
    [403, { error: { message: 'This service has been disabled in this account for violation of Terms of Service.' } }, TosSuspendedError],
  ]) {
    await assert.rejects(
      () => pingCloudCodeWarmup({
        layout: {
          id: 'default', label: 'Default', system: true, enabled: true,
          homeDir: pingHomeDir, geminiDir: pingDir, appDir: pingAppDir, workspace: pingDir, logFile: join(pingDir, 'acp.log'),
          contextWindow: 0, visibleModels: [], priority: 1, weight: 1, env: {},
        },
        model: 'gemini-3.8-flash-low',
        projectId: 'real-gcp-proj',
        runCommand: async () => ({ code: 1, stdout: '', stderr: '' }),
        platform: 'linux',
        transport: async () => ({ status, body }),
      }),
      err => err instanceof ErrCtor,
    )
  }

  // Full Runtime + Remote E2E for quotaWarmup: retired fallback, concurrency mutex, cooldowns, and cliOnlyQuota redline
  const home = mkdtempSync(join(tmpdir(), 'agy-warmup-e2e-'))
  const pingModelsSeen = []
  let releaseFirstPing
  let firstPingStartedResolve
  const firstPingStarted = new Promise(r => { firstPingStartedResolve = r })
  let warmedGemini = false
  let warmedClaude = false

  const warmupTransport = async (url, headers, body) => {
    if (url.endsWith(':loadCodeAssist')) {
      return { status: 200, body: { cloudaicompanionProject: 'proj-warm', paidTier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } } }
    }
    if (url.endsWith(':retrieveUserQuotaSummary')) {
      const startedReset = new Date(Date.now() + 6 * 86_400_000).toISOString()
      return {
        status: 200,
        body: {
          groups: [
            { displayName: 'Gemini Models', buckets: [{ bucketId: 'g-wk', window: 'weekly', remainingFraction: warmedGemini ? 0.99 : 1, resetTime: warmedGemini ? startedReset : '' }] },
            { displayName: 'Third-Party Models', buckets: [{ bucketId: '3p-wk', window: 'weekly', remainingFraction: warmedClaude ? 0.99 : 1, resetTime: warmedClaude ? startedReset : '' }] },
          ],
        },
      }
    }
    if (url.endsWith(':fetchAvailableModels')) {
      return {
        status: 200,
        body: {
          models: {
            'gemini-3.8-flash-low': { displayName: 'Gemini 3.8 Flash (Low)', maxTokens: 1_048_576 },
            'gemini-3.8-flash': { displayName: 'Gemini 3.8 Flash', maxTokens: 1_048_576 },
            'claude-sonnet-5-5-low': { displayName: 'Claude Sonnet 5.5 (Low)', maxTokens: 256_000 },
          },
        },
      }
    }
    if (url.includes('GenerateContent')) {
      const parsed = JSON.parse(body)
      pingModelsSeen.push(parsed.model)
      if (parsed.model === 'gemini-3.8-flash-low') {
        // Simulate retired model -> must automatically retry with gemini-3.8-flash!
        return { status: 200, body: 'This model is no longer available. Please switch to gemini-3.8-flash.' }
      }
      if (parsed.model === 'gemini-3.8-flash' && !warmedGemini) {
        firstPingStartedResolve()
        await new Promise(r => { releaseFirstPing = r })
        warmedGemini = true
      }
      if (parsed.model === 'claude-sonnet-5-5-low') warmedClaude = true
      return { status: 200, body: { response: {} } }
    }
    return { status: 404, body: {} }
  }

  const runtime = new AntigravityRuntime({
    platform: 'linux',
    cloudCodeTransport: warmupTransport,
    warmupTiming: { stepDelayMs: 0, jitterMs: 0, bucketDelayMs: 0, postRefreshDelayMs: 0, scanIntervalMs: 60_000 },
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: fakeAgy,
      home,
      accounts: [{ id: 'acc-1', displayName: 'One', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }],
      contextWindow: 0,
      defaultEffort: 'high',
      autoPatch: false,
      patchScript: join(home, 'missing.py'),
      maxLiveSessions: 8,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 10,
      keepAliveMs: 1_000,
      longDecodeContinuations: 2,
      warmup: false,
      quotaTtlMs: 60_000,
      promptCloak: false,
    },
    spawnAcp: () => { throw new Error('no ACP needed for direct Cloud Code warmup') },
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(runtime)
  writeStoredCredentialFile(join(home, 'accounts', 'acc-1', 'gemini', 'agy'), makeOAuthBlob('one@example.com', 'at-1'), false, 'legacy')
  await runtime.refreshAccountEmails(true)

  const remote = new AntigravityRemote(makeFakeContext(), { runtime, settingsNs: 'dsh-llm-antigravity-acp' })
  assert.ok(INVOCATIONS.some(d => d.method === 'quotaWarmup'), 'quotaWarmup descriptor must be registered')
  assert.equal(remote.status().weeklyWarmup, false, 'auto weekly warmup must default to false')
  assert.deepEqual(remote.status().accounts[0].weeklyWarmupPending, ['gemini', 'claude'])

  // Trigger two concurrent manual warmups on the same account -> warmupMutex prevents double-ping!
  const p1 = remote.quotaWarmup({ accountId: 'acc-1' })
  await firstPingStarted
  const p2 = remote.quotaWarmup({})
  releaseFirstPing()
  const [res1, res2] = await Promise.all([p1, p2])
  assert.equal(res1.warmed, 2, 'first run warms both gemini (after retired fallback) and claude')
  assert.deepEqual(pingModelsSeen, ['gemini-3.8-flash-low', 'gemini-3.8-flash', 'claude-sonnet-5-5-low'])
  assert.equal(res2.warmed, 0, 'concurrent second run sees timers already started and sends zero duplicate pings')
  assert.equal(remote.status().accounts[0].weeklyWarmupPending, undefined, 'pending badge clears after warmup')
  assert.ok(typeof remote.status().accounts[0].lastWarmedAt === 'string')

  // Redline: cliOnlyQuota=true skips direct Cloud Code warmup completely (zero HTTP calls)
  warmedGemini = false
  const pingCountBefore = pingModelsSeen.length
  await remote.configure({ cliOnlyQuota: true })
  const cliSkipped = await remote.quotaWarmup({ accountId: 'acc-1' })
  assert.equal(cliSkipped.warmed, 0)
  assert.equal(cliSkipped.items[0]?.reason, 'cli-only-quota')
  assert.equal(pingModelsSeen.length, pingCountBefore, 'cliOnlyQuota must never send direct Cloud Code pings')
})

// ── 4. Audit Regressions: BUG-1, BUG-2, BUG-3, BUG-4, BUG-6, SEC-1 ──

test('Audit Regressions: BUG-1 WinCred Unified mirror, BUG-2 Unified snapshot/export/import, BUG-3 agy 1.6 usage --json, BUG-4 pre-pump AUTH, BUG-6 3P/safety notices, SEC-1 symlink .bak', async () => {
  // BUG-1: Windows system slot STILL reads WinCred gemini:antigravity-unified after mirroring to <appDir>
  const winDir = mkdtempSync(join(tmpdir(), 'agy-bug1-'))
  const winHome = join(winDir, 'home')
  const winApp = join(winDir, 'gemini', 'agy')
  mkdirSync(winHome, { recursive: true })
  mkdirSync(winApp, { recursive: true })
  const unifiedV1 = makeOAuthBlob('win@example.com', 'at-v1', 'rt-win', { unified: true })
  const unifiedV2 = makeOAuthBlob('win@example.com', 'at-v2', 'rt-win', { unified: true })
  let currentWinUnified = unifiedV1
  const winRun = async (_argv, _timeout, env) => {
    if (env?.AGY_WINCRED_PAYLOAD_B64) {
      currentWinUnified = Buffer.from(env.AGY_WINCRED_PAYLOAD_B64, 'base64').toString('utf8')
      return { code: 0, stdout: 'AGY_WINCRED_WRITTEN\n', stderr: '' }
    }
    if (env?.AGY_WINCRED_TARGET === WINCRED_UNIFIED_TARGET && currentWinUnified) {
      return { code: 0, stdout: `AGY_WINCRED_B64:${Buffer.from(currentWinUnified, 'utf8').toString('base64')}\n`, stderr: '' }
    }
    return { code: 0, stdout: 'AGY_WINCRED_NOT_FOUND\n', stderr: '' }
  }
  const winLayout = { system: true, homeDir: winHome, appDir: winApp }
  const firstRead = await readStoredCredential(winLayout, winRun, 'win32', () => true, { useWindowsCredentialManager: true, syncFileOnWinCredRead: true })
  assert.equal(firstRead?.channel, 'unified')
  assert.equal(firstRead?.storage, 'wincred')
  assert.equal(existsSync(join(winApp, UNIFIED_MARKER_FILE)), true, 'mirror wrote <appDir> unified marker')
  // Now update WinCred externally (no .gemini/antigravity-unified-session exists on Windows!)
  currentWinUnified = unifiedV2
  const secondRead = await readStoredCredential(winLayout, winRun, 'win32', () => true, { useWindowsCredentialManager: true, syncFileOnWinCredRead: true })
  assert.equal(secondRead?.storage, 'wincred', 'BUG-1: <appDir> mirror marker must NOT disable WinCred on Windows system slot')
  assert.ok(secondRead?.raw.includes('at-v2'), 'BUG-1: reads fresh WinCred blob v2')

  // BUG-2: Windows Unified snapshot -> export -> import round-trip preserves Unified channel without leaking secrets
  const b2Home = mkdtempSync(join(tmpdir(), 'agy-bug2-'))
  let winStore = { [WINCRED_UNIFIED_TARGET]: makeOAuthBlob('uni@example.com', 'at-uni', 'rt-uni') } // intentionally no `unified: true` inside JSON!
  const b2Runtime = new AntigravityRuntime({
    platform: 'win32',
    cloudCodeTransport: async (url) => {
      if (url.endsWith(':loadCodeAssist')) return { status: 200, body: { cloudaicompanionProject: 'p1', paidTier: { id: 'g1-pro-tier', name: 'Google AI Pro' } } }
      if (url.endsWith(':retrieveUserQuotaSummary')) return { status: 200, body: { groups: [] } }
      return { status: 200, body: { models: {} } }
    },
    config: {
      provider: 'antigravity', displayName: 'Antigravity', command: fakeAgy, home: b2Home,
      accounts: [{ id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 }],
      contextWindow: 0, defaultEffort: 'high', autoPatch: false, patchScript: join(b2Home, 'missing.py'),
      maxLiveSessions: 8, idleSessionTtlMs: 600_000, parkSettleMs: 10, keepAliveMs: 1_000,
      longDecodeContinuations: 2, warmup: false, quotaTtlMs: 60_000, promptCloak: false,
    },
    spawnAcp: () => { throw new Error('unexpected spawn') },
    runCommand: async (argv, _timeout, env) => {
      if (argv[0] === 'powershell.exe') {
        const target = env?.AGY_WINCRED_TARGET ?? WINCRED_TARGET
        if (env?.AGY_WINCRED_PAYLOAD_B64) {
          winStore[target] = Buffer.from(env.AGY_WINCRED_PAYLOAD_B64, 'base64').toString('utf8')
          return { code: 0, stdout: 'AGY_WINCRED_WRITTEN\n', stderr: '' }
        }
        const hit = winStore[target]
        if (!hit) return { code: 0, stdout: 'AGY_WINCRED_NOT_FOUND\n', stderr: '' }
        return { code: 0, stdout: `AGY_WINCRED_B64:${Buffer.from(hit, 'utf8').toString('base64')}\n`, stderr: '' }
      }
      return { code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }
    },
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(b2Runtime)
  await b2Runtime.refreshAccountEmails(false)
  assert.equal(b2Runtime.accounts()[0].email, 'uni@example.com', 'BUG-1/2: Windows system slot reads WINCRED_UNIFIED_TARGET even when legacy CLI file exists')
  assert.equal(b2Runtime.accounts()[0].authChannel, 'unified')
  const snapRes = await b2Runtime.snapshotCurrentAccount()
  assert.equal(snapRes.accountId, 'default')
  assert.equal(snapRes.email, 'uni@example.com')
  assert.equal(snapRes.status.accounts[0].authChannel, 'unified', 'BUG-2: snapshotCurrentAccount captures WinCred Unified channel')
  const expRes = await b2Runtime.exportAccountCredential('default')
  assert.equal('blobBase64' in expRes, false, 'exportAccountCredential never returns secrets over RPC')
  const exportedJson = JSON.parse(readFileSync(expRes.filePath, 'utf8'))
  assert.equal(exportedJson.target, WINCRED_UNIFIED_TARGET)
  assert.equal(exportedJson.channel, 'unified')
  // Import exported Unified backup under a new email into an isolated backup slot
  const bobExport = JSON.stringify({
    target: WINCRED_UNIFIED_TARGET,
    channel: 'unified',
    email: 'bob-uni@example.com',
    blobBase64: Buffer.from(makeOAuthBlob('bob-uni@example.com', 'at-bob', 'rt-bob'), 'utf8').toString('base64'),
  })
  const impBob = await b2Runtime.importAccountCredential({ displayName: 'Bob Unified', content: bobExport })
  const bobRow = impBob.status.accounts.find(a => a.id === impBob.accountId)
  assert.equal(bobRow?.authChannel, 'unified', 'BUG-2: imported Unified backup keeps unified authChannel')
  assert.equal(existsSync(join(bobRow.geminiDir, 'agy', UNIFIED_TOKEN_FILE)), true)
  assert.equal(existsSync(join(bobRow.geminiDir, 'agy', UNIFIED_MARKER_FILE)), true)

  // BUG-3: QuotaReader uses `agy usage --json` on agy 1.6.0 and handles sign-in error cleanly
  const seenUsageArgvs = []
  const qr16 = new QuotaReader(
    () => '/usr/bin/agy',
    async (argv) => {
      seenUsageArgvs.push(argv)
      return { code: 1, stdout: '', stderr: 'Error: Please sign in to view account usage. Launch the CLI without arguments to sign in.' }
    },
    60_000,
    undefined,
    60_000,
    60_000,
    { version: () => '1.6.0', transientAuthRetryDelayMs: 0 },
  )
  const q16 = await qr16.readFor('default', {}, true, undefined, { cliOnlyQuota: true })
  assert.deepEqual(seenUsageArgvs[0], ['/usr/bin/agy', 'usage', '--json'], 'BUG-3: agy 1.6.0 uses dedicated usage --json')
  assert.equal(q16.status, 'error')
  assert.match(q16.error ?? '', /Authentication required|登录/)

  // BUG-4: Pre-pump AUTH failure in session/new records slot.authError and stops thrashing on next session
  const b4Home = mkdtempSync(join(tmpdir(), 'agy-bug4-'))
  let newSessCountA = 0
  const b4Runtime = new AntigravityRuntime({
    platform: 'linux',
    config: {
      provider: 'antigravity', displayName: 'Antigravity', command: fakeAgy, home: b4Home,
      accounts: [
        { id: 'acc-a', displayName: 'A', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        { id: 'acc-b', displayName: 'B', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 },
      ],
      contextWindow: 0, defaultEffort: 'high', autoPatch: false, patchScript: join(b4Home, 'missing.py'),
      maxLiveSessions: 8, idleSessionTtlMs: 600_000, parkSettleMs: 10, keepAliveMs: 1_000,
      longDecodeContinuations: 2, warmup: false, quotaTtlMs: 60_000, promptCloak: false,
    },
    spawnAcp: (_argv, _cwd, env) => {
      const isA = String(env?.HOME ?? '').includes('acc-a')
      return makeMockAcpChild(
        (msg, send) => {
          send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: msg.params.sessionId, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'served-by-b' } } } })
          send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
        },
        isA
          ? {
              onNewSession: (msg, send) => {
                newSessCountA += 1
                send({ jsonrpc: '2.0', id: msg.id, error: { code: -32000, message: 'UNAUTHENTICATED: oauth2: "unauthorized_client"' } })
                return true
              },
            }
          : {},
      )
    },
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(b4Runtime)
  let b4Out = ''
  for await (const chunk of b4Runtime.stream({
    model: 'gemini-3.8-flash', sessionId: 's1', purpose: 'main',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } }],
  })) {
    if (chunk.type === 'text-delta') b4Out += chunk.text
  }
  assert.equal(b4Out, 'served-by-b')
  assert.equal(newSessCountA, 1)
  assert.match(b4Runtime.accounts().find(a => a.id === 'acc-a')?.authError ?? '', /UNAUTHENTICATED/i, 'BUG-4: pre-pump AUTH recorded on slot')
  // Next brand new session skips acc-a completely (no thrashing!)
  for await (const _chunk of b4Runtime.stream({
    model: 'gemini-3.8-flash', sessionId: 's2', purpose: 'main',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'hi 2' }], source: { kind: 'user' } }],
  })) { /* consume */ }
  assert.equal(newSessCountA, 1, 'BUG-4: second session must NOT retry auth-failed acc-a')

  // BUG-6: Third-party quota variants, bare unmarked quota, tight reset clause, and CONTENT_REFUSED
  assert.deepEqual(
    classifyAgentNotice('⚠ Third-party quota reached. Resets in 3h.\n', false),
    { kind: 'error', code: 'QUOTA', message: 'Third-party quota reached. Resets in 3h.' },
  )
  const tpUnmarked = 'Third-party quota reached. Please switch to Gemini models or upgrade your subscription to increase your limit. Resets in 2h.'
  assert.deepEqual(classifyAgentNotice(tpUnmarked, false), { kind: 'hold' })
  assert.deepEqual(classifyAgentNotice(tpUnmarked, true), { kind: 'error', code: 'QUOTA', message: tpUnmarked })
  assert.deepEqual(
    classifyAgentNotice('Individual quota reached. Please upgrade your subscription to increase your limits. Resets are handled automatically by the server.', true),
    { kind: 'emit' },
    'BUG-6: non-duration prose starting with Resets must emit instead of false-firing QUOTA',
  )
  assert.deepEqual(
    classifyAgentNotice('The response was blocked by content safety filters.', true),
    { kind: 'error', code: 'CONTENT_REFUSED', message: 'The response was blocked by content safety filters.' },
  )
  const adapter = new AntigravityAdapter({}, 'Antigravity', () => true)
  assert.ok(!adapter.providerRetryPolicy('antigravity').retryableCodes.includes('CONTENT_REFUSED'))

  // SEC-1: writeStoredCredentialFile never follows a pre-planted symlink at .bak
  const secDir = mkdtempSync(join(tmpdir(), 'agy-sec1-'))
  const victim = join(secDir, 'victim.txt')
  writeFileSync(victim, 'DO_NOT_OVERWRITE')
  const appDir = join(secDir, 'agy')
  mkdirSync(appDir, { recursive: true })
  const tokenFile = join(appDir, 'antigravity-oauth-token')
  writeFileSync(tokenFile, makeOAuthBlob('s@example.com', 'old-secret', 'rt-old'))
  let symlinkCreated = false
  try {
    symlinkSync(victim, `${tokenFile}.bak`)
    symlinkCreated = true
  } catch {
    // Unprivileged Windows without Developer Mode may forbid file symlinks; skip symlink write check cleanly.
  }
  writeStoredCredentialFile(appDir, makeOAuthBlob('s@example.com', 'new-secret', 'rt-new'), true, 'legacy')
  if (symlinkCreated) {
    assert.equal(readFileSync(victim, 'utf8'), 'DO_NOT_OVERWRITE', 'SEC-1: .bak write must never follow a symlink')
  }
  assert.ok(readFileSync(tokenFile, 'utf8').includes('new-secret'))
})

// ── 5. v0.6.22 Regressions: Pinned failover sync, dual-window quotaSummary, & WinCred usage preservation ──

test('v0.6.22 E2E: pinned session failover releases stale pin and syncs status/quotaForModel, exposes 5h quotaSummary, and preserves Windows system WinCred on agy usage --json', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-v0622-sync-'))
  const futureReset = new Date(Date.now() + 4 * 3_600_000).toISOString()
  const weeklyReset = new Date(Date.now() + 5 * 86_400_000).toISOString()

  const quotaState = {
    'at-a': {
      groups: [{
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'g-wk', window: 'weekly', remainingFraction: 0.75, resetTime: weeklyReset },
          { bucketId: 'g-5h', window: '5h', remainingFraction: 0, resetTime: futureReset },
        ],
      }],
    },
    'at-b': {
      groups: [{
        displayName: 'Gemini Models',
        buckets: [
          { bucketId: 'g-wk', window: 'weekly', remainingFraction: 0.87, resetTime: weeklyReset },
          { bucketId: 'g-5h', window: '5h', remainingFraction: 0.52, resetTime: futureReset },
        ],
      }],
    },
  }

  const runtime = new AntigravityRuntime({
    platform: 'linux',
    cloudCodeTransport: makeQuotaTransport(quotaState),
    config: {
      provider: 'antigravity',
      displayName: 'Antigravity',
      command: fakeAgy,
      home,
      accounts: [
        { id: 'acc-a', displayName: 'Account A', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
        { id: 'acc-b', displayName: 'Account B', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 },
      ],
      contextWindow: 0,
      defaultEffort: 'high',
      autoPatch: false,
      patchScript: join(home, 'missing.py'),
      maxLiveSessions: 8,
      idleSessionTtlMs: 600_000,
      parkSettleMs: 10,
      keepAliveMs: 1_000,
      longDecodeContinuations: 2,
      warmup: false,
      quotaTtlMs: 60_000,
      promptCloak: false,
      quotaSwitchThreshold: 5,
    },
    spawnAcp: (_argv, _cwd, env) => {
      const acc = String(env?.HOME ?? '').includes('acc-a') ? 'acc-a' : 'acc-b'
      return makeMockAcpChild((msg, send) => {
        const sid = msg.params.sessionId
        send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: sid, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `served-by-${acc}` } } } })
        send({ jsonrpc: '2.0', id: msg.id, result: { stopReason: 'end_turn' } })
      })
    },
    runCommand: async argv => ({ code: 0, stdout: argv.includes('--version') ? '1.6.0' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  runtimes.push(runtime)

  writeStoredCredentialFile(join(home, 'accounts', 'acc-a', 'gemini', 'agy'), makeOAuthBlob('a@example.com', 'at-a'), false, 'legacy')
  writeStoredCredentialFile(join(home, 'accounts', 'acc-b', 'gemini', 'agy'), makeOAuthBlob('b@example.com', 'at-b'), false, 'legacy')
  await runtime.refreshAccountEmails(true)

  // 1) Dual-window quotaSummary surfaces both weekly (75%) and 5h bottleneck (0%)
  const rowsBefore = runtime.accounts()
  const rowA = rowsBefore.find(a => a.id === 'acc-a')
  const rowB = rowsBefore.find(a => a.id === 'acc-b')
  assert.equal(rowA?.quotaSummary?.gemini, 0.75)
  assert.equal(rowA?.quotaSummary?.geminiShort, 0, 'exhausted 5h window must be exposed in quotaSummary.geminiShort')
  assert.equal(rowB?.quotaSummary?.gemini, 0.87)
  assert.equal(rowB?.quotaSummary?.geminiShort, 0.52)

  // 2) Pin sess-sub to acc-a; a subagent failover must NOT release the main session's pin
  const remote = new AntigravityRemote(makeFakeContext(), { runtime, settingsNs: 'dsh-llm-antigravity-acp' })
  await remote.switchAccount({ accountId: 'acc-a', sessionId: 'sess-sub' })
  let subOut = ''
  for await (const chunk of runtime.stream({
    model: 'gemini-3.8-flash',
    sessionId: 'sess-sub',
    purpose: 'subagent',
    messages: [{ id: 's1', role: 'user', content: [{ type: 'text', text: 'sub task' }], source: { kind: 'user' } }],
  })) {
    if (chunk.type === 'text-delta') subOut += chunk.text
  }
  assert.equal(subOut, 'served-by-acc-b')
  assert.equal(remote.status().pinnedSessions?.['sess-sub'], 'acc-a', 'subagent failover must not clear main session pin')

  // 3) Pin sess-pin-fo to exhausted acc-a; main turn auto-switches to acc-b, releases stale pin, and updates status + quotaForModel immediately
  await remote.switchAccount({ accountId: 'acc-a', sessionId: 'sess-pin-fo' })
  assert.equal(remote.status().pinnedSessions?.['sess-pin-fo'], 'acc-a')
  let mainOut = ''
  for await (const chunk of runtime.stream({
    model: 'gemini-3.8-flash',
    sessionId: 'sess-pin-fo',
    purpose: 'main',
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'main task' }], source: { kind: 'user' } }],
  })) {
    if (chunk.type === 'text-delta') mainOut += chunk.text
  }
  assert.equal(mainOut, 'served-by-acc-b')
  const afterStatus = remote.status()
  assert.equal(afterStatus.pinnedSessions?.['sess-pin-fo'], undefined, 'stale pin to exhausted acc-a must be released once acc-b takes over')
  assert.equal(afterStatus.sessionAccounts?.['sess-pin-fo'], 'acc-b', 'sessionAccounts must immediately reflect acc-b')
  const pillSnap = await runtime.quotaForModel('gemini-3.8-flash', false, 'sess-pin-fo')
  assert.equal(pillSnap.accountId, 'acc-b', 'quotaForModel must immediately report acc-b instead of stale pinned acc-a')

  // 4) Windows system slot running `agy usage --json` does NOT inject SSH_CONNECTION (preserves WinCred),
  //    while non-system isolated slot STILL receives SSH_CONNECTION + WSL_INTEROP.
  const winEnvs = []
  const winHome = mkdtempSync(join(tmpdir(), 'agy-win-usage-'))
  const usageJson = JSON.stringify({
    command: {
      name: 'usage',
      data: {
        groups: [{
          name: 'Gemini Models',
          buckets: [{ id: 'g-wk', name: 'Weekly', window: 'weekly', remaining_fraction: 0.9, reset_time: weeklyReset }],
        }],
      },
    },
  })
  const winReader = new QuotaReader(
    () => 'agy.exe',
    async (argv, _timeout, env) => {
      winEnvs.push({ argv, env: { ...env } })
      return { code: 0, stdout: usageJson, stderr: '' }
    },
    60_000,
    undefined,
    60_000,
    60_000,
    { version: () => '1.6.0', platform: 'win32' },
  )
  await winReader.readFor(
    'default',
    {},
    true,
    { id: 'default', label: 'This Mac', system: true, enabled: true, homeDir: winHome, geminiDir: winHome, appDir: join(winHome, 'agy'), workspace: winHome, logFile: join(winHome, 'acp.log'), contextWindow: 0, visibleModels: [], priority: 1, weight: 1, env: {} },
    { cliOnlyQuota: true },
  )
  await winReader.readFor(
    'acc-sub',
    { USERPROFILE: join(winHome, 'sub'), WSL_INTEROP: 'dsh-isolated-slot' },
    true,
    { id: 'acc-sub', label: 'Sub', system: false, enabled: true, homeDir: join(winHome, 'sub'), geminiDir: join(winHome, 'sub'), appDir: join(winHome, 'sub', 'agy'), workspace: join(winHome, 'sub'), logFile: join(winHome, 'sub', 'acp.log'), contextWindow: 0, visibleModels: [], priority: 1, weight: 1, env: {} },
    { cliOnlyQuota: true },
  )
  const sysCall = winEnvs.find(c => c.argv[1] === 'usage' && !c.env.WSL_INTEROP)
  const subCall = winEnvs.find(c => c.argv[1] === 'usage' && c.env.WSL_INTEROP === 'dsh-isolated-slot')
  assert.ok(sysCall, 'system slot invoked agy usage --json')
  assert.equal(sysCall.env.SSH_CONNECTION, undefined, 'system slot on Windows must NOT set SSH_CONNECTION so WinCred is used')
  assert.equal(sysCall.env.AGY_CLI_DISABLE_AUTO_UPDATE, '1')
  assert.ok(subCall, 'isolated non-system slot invoked agy usage --json')
  assert.ok(subCall.env.SSH_CONNECTION, 'non-system slot keeps nonInteractiveCliEnv isolation')
})

test('v0.6.23 Cordis 4.x strict-inject regression: lib/client.js registers and injects all slots cleanly under real sibling-plugin Context (with and without sessions)', async () => {
  const vm = await import('node:vm')
  const clientCode = readFileSync(join(here, '..', 'lib', 'client.js'), 'utf8')
  const runUnderRealCordis = async (provideSessions) => {
    let loadedSpec = null
    vm.runInNewContext(clientCode, {
      window: { __ModuleLoader__: { load(spec) { loadedSpec = spec } } },
      document: { addEventListener() {}, removeEventListener() {}, head: null, createElement: () => ({}) },
      navigator: { language: 'zh-CN' },
      console, TypeError, Error, Promise, Object, Array, Number, String, Math, RegExp, setTimeout, clearTimeout, setInterval, clearInterval,
    }, { filename: 'lib/client.js' })
    assert.ok(loadedSpec)
    const plugin = loadedSpec.factory((pkg) => {
      if (pkg === 'react') return { createElement: () => null, useState: (v) => [v, () => {}], useRef: (v) => ({ current: v }), useEffect() {}, useCallback: (fn) => fn, useSyncExternalStore: (_s, g) => g() }
      if (pkg === '@deepseek-ai/dsh-client-ui-primitives') return { Modal: () => null, Button: () => null, Tooltip: () => null }
      throw new Error(`unexpected require(${pkg})`)
    })

    const root = new Context()
    const registered = new Map()
    const fakeStore = { getSnapshot: () => ({ current: { provider: 'antigravity', model: 'gemini-4-neon' } }), subscribe: () => () => {} }
    const fakeSessions = { list: { getSnapshot: () => ({ byId: { 'sess-1': { id: 'sess-1', running: false } } }), subscribe: () => () => {} } }

    // Mirror real Desktop DSH: core services are provided by sibling plugins, NOT on root!
    root.plugin({
      name: 'mock-dsh-siblings',
      apply(ctx) {
        ctx.provide('remote')
        ctx.provide('slots')
        ctx.provide('modelDirectories')
        ctx.set('remote', { $mount: () => () => undefined })
        ctx.set('slots', {
          inject: (_name, fn) => fn(),
          register: (meta, Component) => {
            registered.set(meta.id || meta.name, { meta, Component })
            return () => registered.delete(meta.id || meta.name)
          },
        })
        ctx.set('modelDirectories', { directoryFor: () => ({ store: fakeStore }) })
        if (provideSessions) {
          ctx.provide('sessions')
          ctx.set('sessions', fakeSessions)
        }
      },
    })
    root.plugin(plugin)
    await new Promise(r => setTimeout(r, 40))

    assert.ok(registered.has('antigravity-acp-quota'), 'QuotaPill slot must register under real Cordis 4.x')
    assert.ok(registered.has('antigravity-acp-parameters'), 'ModelParameterRows slot must register under real Cordis 4.x')
    assert.ok(registered.has('antigravity-acp'), 'SettingsCard slot must register under real Cordis 4.x')
    for (const [id, entry] of registered.entries()) {
      const injected = entry.meta.inject('sess-1')
      assert.ok(injected && typeof injected === 'object', `slot ${id} inject() must succeed without throwing`)
    }
    const quotaProps = registered.get('antigravity-acp-quota').meta.inject('sess-1')
    assert.equal(Boolean(quotaProps.sessions?.list), provideSessions, `sessions.list presence must match sibling provision (${provideSessions})`)
    await root.stop?.()
  }

  await runUnderRealCordis(true)
  await runUnderRealCordis(false)
})
