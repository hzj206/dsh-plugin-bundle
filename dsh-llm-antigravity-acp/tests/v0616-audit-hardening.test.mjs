import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { AccountHealthStore } from '../lib/account-health.js'
import { accountEnv, AccountPool, buildLayouts } from '../lib/accounts.js'
import { inspectCloudCodeAccount } from '../lib/cloudcode.js'
import { groupForModel, QuotaReader } from '../lib/quota.js'
import { parseConfigureRequest } from '../lib/remote.js'
import { newSlot, rebaseSlot, slotDisablesModel } from '../lib/slots.js'
import { answerPermission, recordReportedToolCall } from '../lib/tool-bridge.js'
import { redactSecrets, Semaphore } from '../lib/util.js'

test('v0.6.16: Semaphore enforces strict maxConcurrency without permit-jump overshoots', async () => {
  const sem = new Semaphore(2)
  let inFlight = 0
  let peak = 0
  const workers = Array.from({ length: 12 }, async (_, idx) => {
    const release = await sem.acquire()
    inFlight += 1
    peak = Math.max(peak, inFlight)
    await new Promise(resolve => setTimeout(resolve, (idx % 3) * 5))
    inFlight -= 1
    release()
    // Idempotent double release must not inflate permits.
    release()
  })
  await Promise.all(workers)
  assert.equal(peak, 2)

  // Non-positive concurrency clamps to 1 instead of deadlocking.
  const clamped = new Semaphore(0)
  const rel = await clamped.acquire()
  rel()
})

test('v0.6.16: parseConfigureRequest allowlists account.env and validates home & account cap', () => {
  const ok = parseConfigureRequest({
    accounts: [{
      id: 'work',
      displayName: 'Work',
      home: '/tmp/work',
      enabled: true,
      env: { HTTPS_PROXY: 'http://127.0.0.1:7890', http_proxy: 'http://127.0.0.1:7890', SSL_CERT_FILE: '/etc/ssl/cert.pem' },
      contextWindow: 0,
      visibleModels: [],
      priority: 1,
      weight: 1,
    }],
  })
  assert.equal(ok.accounts.length, 1)
  assert.equal(Object.getPrototypeOf(ok.accounts[0].env), null)
  assert.equal(ok.accounts[0].env.HTTPS_PROXY, 'http://127.0.0.1:7890')

  for (const badEnv of [
    { LD_PRELOAD: '/tmp/evil.so' },
    { NODE_OPTIONS: '--require /tmp/evil.js' },
    { PATH: '/tmp/bin' },
    { HTTPS_PROXY: 'http://127.0.0.1:7890\nEvil: 1' },
  ]) {
    assert.throws(() => parseConfigureRequest({
      accounts: [{ id: 'work', env: badEnv }],
    }), /Invalid antigravity configure request\.accounts\[0\]\.env/)
  }

  assert.throws(() => parseConfigureRequest({
    accounts: [{ id: 'work', home: '/tmp/bad\0path' }],
  }), /Invalid antigravity configure request\.accounts\[0\]\.home/)

  const tooMany = Array.from({ length: 101 }, (_, i) => ({ id: `acc-${i}` }))
  assert.throws(() => parseConfigureRequest({ accounts: tooMany }), /Invalid antigravity configure request\.accounts/)
})

test('v0.6.16: accountEnv strips case-insensitive isolation overrides and AccountPool.exhaust preserves longer cooldowns', () => {
  const [layout] = buildLayouts({
    home: '/base',
    accounts: [{
      id: 'work',
      displayName: 'Work',
      home: '',
      enabled: true,
      env: { home: '/hijack', UserProfile: 'C:\\hijack', wsl_interop: 'bad', HTTPS_PROXY: 'http://127.0.0.1:7890' },
      contextWindow: 0,
      visibleModels: [],
      priority: 1,
      weight: 1,
    }],
  })
  const winEnv = accountEnv(layout, 'win32')
  assert.equal(winEnv.home, undefined)
  assert.equal(winEnv.UserProfile, undefined)
  assert.equal(winEnv.wsl_interop, undefined)
  assert.equal(winEnv.USERPROFILE, layout.homeDir)
  assert.equal(winEnv.HOME, layout.homeDir)
  assert.equal(winEnv.WSL_INTEROP, 'dsh-isolated-slot')
  assert.equal(winEnv.HTTPS_PROXY, 'http://127.0.0.1:7890')

  const pool = new AccountPool([layout])
  const longUntil = Date.now() + 60 * 60_000
  const shortUntil = Date.now() + 30_000
  pool.exhaust('work', 'gemini', longUntil, 'weekly quota')
  pool.exhaust('work', 'gemini', shortUntil, 'transient')
  assert.ok(pool.cooldownMs('work', 'gemini') > 50 * 60_000, 'shorter cooldown must not overwrite longer cooldown')
})

test('v0.6.16: inspectCloudCodeAccount does not fabricate FREE on loadCodeAssist 503 and does not double-refresh on 401', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cc-v0616-'))
  const appDir = join(dir, 'agy')
  mkdirSync(appDir, { recursive: true })
  writeFileSync(join(appDir, 'antigravity-oauth-token'), JSON.stringify({
    access_token: 'expired-tok',
    refresh_token: '1//refresh-perm-token-12345',
    expiry: new Date(Date.now() - 60_000).toISOString(),
    id_token_email: 'pro@example.com',
  }))
  const layout = {
    id: 'pro',
    label: 'Pro',
    system: false,
    enabled: true,
    homeDir: dir,
    geminiDir: dir,
    appDir,
    workspace: join(dir, 'ws'),
    logFile: join(dir, 'acp.log'),
    declaredHome: '',
    env: {},
    contextWindow: 0,
    visibleModels: [],
    priority: 1,
    weight: 1,
  }

  let refreshCalls = 0
  const inspected = await inspectCloudCodeAccount({
    layout,
    platform: 'linux',
    runCommand: async () => ({ code: 1, stdout: '', stderr: '' }),
    transport: async (url) => {
      if (url.includes('oauth2.googleapis.com')) {
        refreshCalls += 1
        return { status: 200, body: { access_token: 'fresh-tok', expires_in: 3600 } }
      }
      if (url.includes('loadCodeAssist')) {
        return { status: 503, body: { error: { message: 'unavailable' } } }
      }
      if (url.includes('retrieveUserQuotaSummary')) {
        return {
          status: 200,
          body: {
            groups: [{
              displayName: 'Gemini Models',
              buckets: [
                { id: 'gemini-weekly', name: 'Weekly', window: 'weekly', remainingFraction: 0.9, resetTime: '2027-01-01T00:00:00Z' },
                { id: 'gemini-5h', name: '5h', window: '5h', remainingFraction: 0.8, resetTime: '2027-01-01T00:00:00Z' },
              ],
            }],
          },
        }
      }
      return {
        status: 200,
        body: {
          models: {
            'gemini-4-neon-high': { displayName: 'Gemini 4 Neon (High)', maxTokens: 1048576 },
          },
        },
      }
    },
  })
  assert.equal(refreshCalls, 1)
  assert.equal(inspected.subscriptionTier, undefined, 'loadCodeAssist 503 must leave tier undefined instead of fabricating FREE')
  assert.equal(inspected.groups[0].buckets.length, 2, '5h bucket must not be stripped when tier is unknown')

  // Proactive refresh followed by 401 must NOT trigger a second refresh in the same call.
  let refreshCalls401 = 0
  await assert.rejects(() => inspectCloudCodeAccount({
    layout,
    platform: 'linux',
    runCommand: async () => ({ code: 1, stdout: '', stderr: '' }),
    transport: async (url) => {
      if (url.includes('oauth2.googleapis.com')) {
        refreshCalls401 += 1
        return { status: 200, body: { access_token: 'fresh-but-401', expires_in: 3600 } }
      }
      return { status: 401, body: { error: { message: 'unauthorized' } } }
    },
  }), /HTTP 401/)
  assert.equal(refreshCalls401, 1, 'must not double-refresh OAuth token within one inspectCloudCodeAccount call')
})

test('v0.6.16: QuotaReader.clearAccount invalidates stale in-flight fetches and groupForModel avoids cross-family fallback', async () => {
  let resolveProbe
  const reader = new QuotaReader(
    () => '/fake/agy',
    async () => new Promise(resolve => { resolveProbe = resolve }),
    60_000,
  )
  const pending = reader.readFor('acc-1', {}, true)
  await new Promise(resolve => setTimeout(resolve, 10))
  reader.clearAccount('acc-1')
  resolveProbe({
    code: 0,
    stdout: JSON.stringify({
      groups: [{ name: 'Gemini Models', buckets: [{ id: 'w', name: 'Weekly', window: 'weekly', remainingFraction: 0.5, resetTime: '2027-01-01T00:00:00Z' }] }],
    }),
    stderr: '',
  })
  await pending
  assert.equal(reader.peekFor('acc-1'), undefined, 'cleared account must not be repopulated by stale in-flight probe')

  const geminiOnly = [{ kind: 'gemini', name: 'Gemini', description: '', buckets: [] }]
  assert.equal(groupForModel(geminiOnly, 'claude-opus-5-5'), undefined, 'Claude must not fall back to Gemini group')
})

test('v0.6.16: slotDisablesModel avoids orchestrator cross-family collisions and rebaseSlot invalidates preflight on dir change', () => {
  assert.equal(slotDisablesModel({ disabledModels: ['gemini-pro-orchestrator-neon'] }, 'gemini-4-neon'), false)
  assert.equal(slotDisablesModel({ disabledModels: ['gemini-4-neon'] }, 'gemini-pro-orchestrator-neon'), false)
  assert.equal(slotDisablesModel({ disabledModels: ['gemini-4-neon'] }, 'gemini-4-neon-xhigh'), true)

  const [layoutA] = buildLayouts({ home: '/base-a', accounts: [{ id: 'w', displayName: 'W', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }] })
  const [layoutB] = buildLayouts({ home: '/base-b', accounts: [{ id: 'w', displayName: 'W', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }] })
  const slot = newSlot(layoutA, 'linux')
  slot.preflight = { binary: '/usr/bin/agy', version: '1.5.30', home: layoutA.geminiDir, workspace: layoutA.workspace, logFile: layoutA.logFile, unlock: { status: 'unlocked', applied: false, detail: 'ok' } }
  slot.preflightBinarySig = 'sig'
  const changed = rebaseSlot(slot, layoutB, 'linux')
  assert.equal(changed, true)
  assert.equal(slot.preflight, undefined)
  assert.equal(slot.preflightBinarySig, undefined)
})

test('v0.6.16: native answerPermission works without tenantKey, allows ..env, parses JSON rawInput, and blocks symlink+.. escape', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-perm-v0616-'))
  const ws = join(root, 'workspace')
  const outside = join(root, 'outside')
  mkdirSync(ws, { recursive: true })
  mkdirSync(outside, { recursive: true })
  writeFileSync(join(ws, '..env'), 'OK=1')
  writeFileSync(join(outside, 'secret.txt'), 'TOPSECRET')

  const options = [
    { optionId: 'allow', kind: 'allow_once', name: 'Allow' },
    { optionId: 'deny', kind: 'reject_once', name: 'Reject' },
  ]
  const port = { hasHandshake: () => false, warn: () => undefined }
  const makeState = (reported) => ({
    sessionId: 's1',
    tenantKey: undefined,
    turnLive: true,
    engineMode: 'native',
    sandboxMode: 'workspace-write',
    sessionCwd: ws,
    writableRoots: [ws],
    reportedToolCalls: reported,
    advertisedToolNames: new Set(),
  })

  // Built-in edit targeting `..env` via JSON-string rawInput must be allowed even without MCP tenantKey.
  const r1 = new Map()
  recordReportedToolCall({ reportedToolCalls: r1 }, {
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-dotdot',
    name: 'write_file',
    kind: 'edit',
    rawInput: JSON.stringify({ path: '..env' }),
  })
  const allowDotDot = answerPermission(makeState(r1), {
    sessionId: 's1',
    toolCall: { toolCallId: 'tc-dotdot', name: 'write_file', kind: 'edit', rawInput: JSON.stringify({ path: '..env' }) },
    options,
  }, port)
  assert.equal(allowDotDot.optionId, 'allow', 'filename ..env inside workspace must be allowed')

  // Built-in edit targeting outside via JSON-string rawInput must be rejected.
  const r2 = new Map()
  recordReportedToolCall({ reportedToolCalls: r2 }, {
    sessionUpdate: 'tool_call',
    toolCallId: 'tc-outside',
    name: 'write_file',
    kind: 'edit',
    rawInput: JSON.stringify({ path: '../outside/secret.txt' }),
  })
  const denyOutside = answerPermission(makeState(r2), {
    sessionId: 's1',
    toolCall: { toolCallId: 'tc-outside', name: 'write_file', kind: 'edit', rawInput: JSON.stringify({ path: '../outside/secret.txt' }) },
    options,
  }, port)
  assert.equal(denyOutside.optionId, 'deny')

  // Symlink + `..` escape: `ws/link -> outside/sub` then `ws/link/../secret.txt` resolves to `outside/secret.txt` (outside ws!).
  const outsideSub = join(outside, 'sub')
  mkdirSync(outsideSub, { recursive: true })
  const linkPath = join(ws, 'link')
  let createdLink = false
  try {
    symlinkSync(outsideSub, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
    createdLink = true
  } catch {
    // Skip symlink sub-assertion only when OS policy forbids symlinks/junctions.
  }
  if (createdLink) {
    const r3 = new Map()
    const escapePath = `${ws}/link/../secret.txt`
    recordReportedToolCall({ reportedToolCalls: r3 }, {
      sessionUpdate: 'tool_call',
      toolCallId: 'tc-sym-escape',
      name: 'write_file',
      kind: 'edit',
      rawInput: { path: escapePath },
    })
    const denySymEscape = answerPermission(makeState(r3), {
      sessionId: 's1',
      toolCall: { toolCallId: 'tc-sym-escape', name: 'write_file', kind: 'edit', rawInput: { path: escapePath } },
      options,
    }, port)
    assert.equal(denySymEscape.optionId, 'deny', 'symlink + .. escape outside workspace root must be blocked')
  }
})

test('v0.6.16: redactSecrets scrubs proxy credentials, escaped JSON, camelCase tokens, and code_verifier', () => {
  const raw = [
    'proxy=http://alice:supersecretpass@127.0.0.1:7890',
    'socks5h://bob:p4ssw0rd@proxy.local:1080',
    '{\\"refresh_token\\":\\"rt_escaped_12345\\",\\"accessToken\\":\\"at_camel_67890\\"}',
    'https://oauth2.googleapis.com/token?code_verifier=pkce_secret_xyz&scope=openid',
  ].join('\n')
  const scrubbed = redactSecrets(raw)
  assert.doesNotMatch(scrubbed, /supersecretpass/)
  assert.doesNotMatch(scrubbed, /p4ssw0rd/)
  assert.doesNotMatch(scrubbed, /rt_escaped_12345/)
  assert.doesNotMatch(scrubbed, /at_camel_67890/)
  assert.doesNotMatch(scrubbed, /pkce_secret_xyz/)
  assert.match(scrubbed, /http:\/\/alice:\[REDACTED\]@127\.0\.0\.1:7890/)
})

test('v0.6.16: AccountHealthStore updates authErrorAt on repeat failures and resets identity on email switch', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-health-v0616-'))
  const store = new AccountHealthStore(join(dir, 'account-health.json'))
  store.observeSubscription('acc', { email: 'old@example.com', tier: 'PRO', modelCount: 6, at: '2026-12-01T00:00:00Z' })
  store.recordAuthError('acc', { email: 'old@example.com', error: 'HTTP 401', at: '2026-12-02T00:00:00Z' })
  assert.equal(store.get('acc')?.authErrorAt, '2026-12-02T00:00:00Z')
  store.recordAuthError('acc', { email: 'old@example.com', error: 'HTTP 401', at: '2026-12-03T00:00:00Z' })
  assert.equal(store.get('acc')?.authErrorAt, '2026-12-03T00:00:00Z', 'authErrorAt must advance on repeated auth failures')
  store.recordAuthError('acc', { email: 'new@example.com', error: 'HTTP 401', at: '2026-12-04T00:00:00Z' })
  assert.equal(store.get('acc')?.email, 'new@example.com')
  assert.equal(store.get('acc')?.lastTier, undefined, 'email switch must reset prior account tier history')
})
