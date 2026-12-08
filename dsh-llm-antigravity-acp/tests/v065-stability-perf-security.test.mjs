import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { AccountHealthStore } from '../lib/account-health.js'
import { buildLayouts } from '../lib/accounts.js'
import { parseAcpTierMeta } from '../lib/cloudcode.js'
import { cliHomeCredentialDir, credentialFilePath, syncSlotCredentialMirror, writeSlotCredentialFile, writeStoredCredentialFile } from '../lib/credential.js'
import { runWindowsHiddenCommand } from '../lib/index.js'
import { pruneOldAcpLogs } from '../lib/preflight.js'
import { QuotaReader } from '../lib/quota.js'
import { AntigravityRemote } from '../lib/remote.js'
import { AntigravityRuntime } from '../lib/runtime.js'
import { classifyCliAuthPromptFromLog, delay, isInteractiveAuthPrompt, isPermanentAuthErrorText, nonInteractiveCliEnv, redactSecrets } from '../lib/util.js'
import { readWindowsCredential } from '../lib/wincred.js'

function makeTokenJson(email, accessToken = 'ya29.test-access-token-123456', refreshToken = '1//test-refresh-token-123456') {
  return JSON.stringify({
    email,
    token: {
      access_token: accessToken,
      refresh_token: refreshToken,
      expiry: new Date(Date.now() + 3600_000).toISOString(),
    },
  })
}

function makeUsageJson(geminiPct = 0.82, claudePct = 0.91) {
  return JSON.stringify({
    status: 'SUCCESS',
    command: {
      name: 'usage',
      data: {
        groups: [
          {
            name: 'Gemini Models',
            description: 'Gemini 4 Neon, Gemini 4 Hydrogen',
            buckets: [{ id: 'gemini-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: geminiPct, reset_time: '2026-12-20T00:00:00Z' }],
          },
          {
            name: 'Claude and GPT models',
            description: 'Claude Opus 5.5',
            buckets: [{ id: '3p-weekly', name: 'Weekly Limit Remaining', window: 'weekly', remaining_fraction: claudePct, reset_time: '2026-12-20T00:00:00Z' }],
          },
        ],
      },
    },
  })
}

const SAMPLE_MODELS_TXT = [
  'gemini-4-neon-high\tGemini 4 Neon (High)',
  'gemini-4-neon-xhigh\tGemini 4 Neon (XHigh)',
  'gemini-4-hydrogen-high\tGemini 4 Hydrogen (High)',
  'claude-opus-5-5-high\tClaude Opus 5.5 (High)',
].join('\n')

test('redactSecrets, nonInteractiveCliEnv, and isInteractiveAuthPrompt harden diagnostics and CLI env', () => {
  const dirty = [
    'Authorization: Bearer ya29.a0ARrdaM_SUPER_SECRET_TOKEN',
    '{"access_token":"ya29.abc1234567890","refresh_token":"1//0gSECRET_REFRESH_999","client_secret":"GOCSPX-secret"}',
    'go-keyring-base64:eyJ0b2tlbiI6InNlY3JldCJ9',
    'https://accounts.google.com/o/oauth2/auth?code=4/0AX_SECRET&code_challenge=XYZ123456&scope=openid',
  ].join('\n')
  const clean = redactSecrets(dirty)
  assert.doesNotMatch(clean, /SUPER_SECRET_TOKEN/)
  assert.doesNotMatch(clean, /ya29\.abc1234567890/)
  assert.doesNotMatch(clean, /0gSECRET_REFRESH_999/)
  assert.doesNotMatch(clean, /GOCSPX-secret/)
  assert.doesNotMatch(clean, /eyJ0b2tlbiI6InNlY3JldCJ9/)
  assert.doesNotMatch(clean, /4\/0AX_SECRET/)
  assert.doesNotMatch(clean, /XYZ123456/)

  const env = nonInteractiveCliEnv({ CUSTOM: '1', AGY_CLI_DISABLE_AUTO_UPDATE: '0' })
  assert.equal(env.CUSTOM, '1')
  assert.equal(env.AGY_CLI_DISABLE_AUTO_UPDATE, '0', 'caller override must be preserved')
  assert.ok(env.SSH_CONNECTION)
  assert.ok(env.SSH_CLIENT)
  assert.equal(env.SSH_TTY, '/dev/null')

  assert.equal(isInteractiveAuthPrompt('Authentication required. Please visit the URL to log in:\nhttps://accounts.google.com/...'), true)
  assert.equal(isInteractiveAuthPrompt('Opening browser to authenticate with Google...'), true)
  assert.equal(isInteractiveAuthPrompt('{"groups":[]}'), false)
})

test('readWindowsCredential invokes PowerShell with -WindowStyle Hidden', async () => {
  let seenArgv = []
  const res = await readWindowsCredential(async (argv) => {
    seenArgv = [...argv]
    return { code: 0, stdout: 'AGY_WINCRED_NOT_FOUND\n', stderr: '' }
  })
  assert.equal(res, undefined)
  assert.equal(seenArgv[0], 'powershell.exe')
  const idx = seenArgv.indexOf('-WindowStyle')
  assert.ok(idx > 0 && seenArgv[idx + 1] === 'Hidden', `expected -WindowStyle Hidden in argv: ${seenArgv.join(' ')}`)
})

test('QuotaReader persists disk cache, skips redundant agy models on routine refresh, coalesces concurrent force refreshes, caps CLI concurrency, and redacts auth prompts', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-quota-v065-'))
  const cacheFile = join(dir, 'quota-cache.json')
  let usageCalls = 0
  let modelsCalls = 0
  let inFlight = 0
  let maxObservedConcurrency = 0
  let seenEnv = {}

  const reader = new QuotaReader(
    () => '/fake/agy',
    async (argv, _timeout, env) => {
      inFlight += 1
      maxObservedConcurrency = Math.max(maxObservedConcurrency, inFlight)
      seenEnv = env ?? {}
      try {
        await delay(30)
        if (argv.includes('/usage')) {
          usageCalls += 1
          if (env?.FAIL_AUTH === '1') {
            return {
              code: 1,
              stdout: '',
              stderr: 'Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth?code_challenge=SECRET_CHALLENGE',
            }
          }
          return { code: 0, stdout: makeUsageJson(0.77, 0.88), stderr: '' }
        }
        if (argv[1] === 'models') {
          modelsCalls += 1
          return { code: 0, stdout: SAMPLE_MODELS_TXT, stderr: '' }
        }
        return { code: 0, stdout: '', stderr: '' }
      } finally {
        inFlight -= 1
      }
    },
    300_000,
    undefined,
    60_000,
    300_000,
    { cacheFile, maxCliConcurrency: 2, modelsTtlMs: 30 * 60_000 },
  )

  // 1. First CLI query runs both /usage and models and passes non-interactive env guards
  const first = await reader.readFor('acc-1', {}, true, undefined, { cliOnlyQuota: true })
  assert.equal(first.status, 'ok')
  assert.equal(usageCalls, 1)
  assert.equal(modelsCalls, 1)
  assert.ok(seenEnv.SSH_CONNECTION, 'CLI quota probe must suppress browser launch via SSH_CONNECTION')
  assert.equal(seenEnv.AGY_CLI_DISABLE_AUTO_UPDATE, '1', 'CLI quota probe must disable detached bg-updater')

  // 2. Routine force:true refresh skips redundant agy models when recently cached (2x faster!)
  const second = await reader.readFor('acc-1', {}, true, undefined, { cliOnlyQuota: true })
  assert.equal(second.status, 'ok')
  assert.equal(usageCalls, 2)
  assert.equal(modelsCalls, 1, 'routine force refresh must not re-spawn agy models within modelsTtlMs')
  assert.ok(second.availableModels?.length > 0, 'cached availableModels must be preserved')

  // 3. Explicit refreshModels:true DOES refresh agy models
  await reader.readFor('acc-1', {}, true, undefined, { cliOnlyQuota: true }, true)
  assert.equal(usageCalls, 3)
  assert.equal(modelsCalls, 2)

  // 4. Duplicate concurrent force:true calls for the same account coalesce into 1 CLI spawn
  const beforeCoalesce = usageCalls
  const [c1, c2] = await Promise.all([
    reader.readFor('acc-1', {}, true, undefined, { cliOnlyQuota: true }),
    reader.readFor('acc-1', {}, true, undefined, { cliOnlyQuota: true }),
  ])
  assert.equal(c1.status, 'ok')
  assert.equal(c2.status, 'ok')
  assert.equal(usageCalls, beforeCoalesce + 1, 'concurrent force refreshes for same account must coalesce')

  // 5. Disk cache hydrates cleanly across cold restarts (0 CLI calls!)
  assert.equal(existsSync(cacheFile), true)
  let coldCalls = 0
  const reloaded = new QuotaReader(
    () => '/fake/agy',
    async () => { coldCalls += 1; return { code: 0, stdout: makeUsageJson(), stderr: '' } },
    300_000,
    undefined,
    60_000,
    300_000,
    { cacheFile },
  )
  const hydrated = await reloaded.readFor('acc-1', {}, false, undefined, { cliOnlyQuota: true })
  assert.equal(hydrated.status, 'ok')
  assert.equal(hydrated.groups[0].buckets[0].remainingFraction, 0.77)
  assert.equal(coldCalls, 0, 'fresh disk-cached quota must be served with zero CLI spawns after restart')

  // 6. Interactive auth prompt produces clean redacted error without leaking code_challenge
  const authErr = await reader.readFor('acc-expired', { FAIL_AUTH: '1' }, true, undefined, { cliOnlyQuota: true })
  assert.equal(authErr.status, 'error')
  assert.match(authErr.error ?? '', /Authentication required/)
  assert.doesNotMatch(authErr.error ?? '', /SECRET_CHALLENGE/)

  // 7. Semaphore caps concurrent CLI spawns across multiple accounts at maxCliConcurrency=2
  await Promise.all([
    reader.readFor('acc-c1', {}, true, undefined, { cliOnlyQuota: true }),
    reader.readFor('acc-c2', {}, true, undefined, { cliOnlyQuota: true }),
    reader.readFor('acc-c3', {}, true, undefined, { cliOnlyQuota: true }),
    reader.readFor('acc-c4', {}, true, undefined, { cliOnlyQuota: true }),
    reader.readFor('acc-c5', {}, true, undefined, { cliOnlyQuota: true }),
  ])
  assert.ok(maxObservedConcurrency <= 2, `expected max CLI concurrency <= 2, got ${maxObservedConcurrency}`)
})

test('remote.accounts() refreshes local identities only (zero upstream storm), caches WinCred reads, and switchAccount completes immediately without blocking on slow quota fetch', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-remote-v065-'))
  const fakeAgy = join(home, 'agy.exe')
  writeFileSync(fakeAgy, 'fake')
  const accounts = [
    { id: 'default', displayName: '', home: '', enabled: true, env: {}, contextWindow: 0, system: true, visibleModels: [], priority: 1, weight: 1 },
    { id: 'acc-b', displayName: 'Account B', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 },
    { id: 'acc-c', displayName: 'Account C', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 3, weight: 1 },
  ]
  const layouts = buildLayouts({ home, accounts })
  for (const l of layouts) {
    mkdirSync(l.appDir, { recursive: true })
    writeStoredCredentialFile(l.appDir, makeTokenJson(`${l.id}@example.com`), false)
  }

  let winCredCalls = 0
  let usageCalls = 0
  const runtime = new AntigravityRuntime({
    platform: 'win32',
    config: {
      provider: 'antigravity', displayName: 'Antigravity', command: fakeAgy, home,
      accounts, configVersion: 2, visibleModels: [], contextWindow: 0, defaultEffort: 'high',
      autoPatch: false, patchScript: '', maxLiveSessions: 4, idleSessionTtlMs: 600_000,
      parkSettleMs: 50, coldSwitchSettleMs: 0, keepAliveMs: 5_000, relayAfterMs: 85_000,
      longDecodeContinuations: 3, warmup: false, quotaTtlMs: 300_000, degradeAction: 'truncation',
      engineMode: 'bridge', cliOnlyQuota: true,
    },
    spawnAcp: () => { throw new Error('ACP should not spawn') },
    runCommand: async (argv, _timeout, env) => {
      if (argv[0] === 'powershell.exe' && env?.AGY_WINCRED_TARGET) {
        winCredCalls += 1
        return {
          code: 0,
          stdout: `AGY_WINCRED_B64:${Buffer.from(makeTokenJson('default@example.com'), 'utf8').toString('base64')}\n`,
          stderr: '',
        }
      }
      if (argv.includes('/usage')) {
        usageCalls += 1
        await delay(250)
        return { code: 0, stdout: makeUsageJson(0.9, 0.95), stderr: '' }
      }
      if (argv[1] === 'models') {
        return { code: 0, stdout: SAMPLE_MODELS_TXT, stderr: '' }
      }
      return { code: 0, stdout: '1.5.18', stderr: '' }
    },
    readImage: async () => undefined,
    canReadImages: () => false,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })
  const ctx = new Context()
  const remote = new AntigravityRemote(ctx, { runtime, settingsNs: 'dsh-llm-antigravity-acp' })

  try {
    // Wait briefly for constructor's initial local identity load to finish
    await delay(20)
    const callsBeforeOpen = winCredCalls

    // Opening Settings panel multiple times calls remote.accounts() -> ZERO /usage spawns and ZERO extra PowerShell WinCred calls!
    const rows1 = await remote.accounts()
    const rows2 = await remote.accounts()
    assert.equal(rows1.length, 3)
    assert.equal(rows2.find(r => r.id === 'acc-b')?.email, 'acc-b@example.com')
    assert.equal(usageCalls, 0, 'opening Settings panel must NOT fire an upstream quota storm across all accounts')
    assert.equal(winCredCalls, callsBeforeOpen, 'repeated Settings opens must reuse cached WinCred read instead of spawning PowerShell')

    // Switching account returns immediately without blocking on the 250ms quota fetch!
    const t0 = Date.now()
    const switched = await remote.switchAccount({ accountId: 'acc-b', sessionId: 'sess-fast' })
    const elapsed = Date.now() - t0
    assert.equal(switched.pinnedSessions?.['sess-fast'], 'acc-b')
    assert.ok(elapsed < 150, `switchAccount should return immediately without awaiting 250ms quota fetch (took ${elapsed}ms)`)

    // Wait for the single coalesced background warmup to finish cleanly before dispose
    await delay(320)
    assert.equal(usageCalls, 1, 'background warmup runs once for the newly switched cold account')
  } finally {
    await runtime.dispose()
  }
})

test('syncSlotCredentialMirror syncs fresher valid token and blocks corrupt or cross-email overwrites', () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-mirror-v065-'))
  const [layout] = buildLayouts({
    home,
    accounts: [{ id: 'acc-1', displayName: 'A1', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 }],
  })
  const appTok = credentialFilePath(layout.appDir)
  const cliTok = credentialFilePath(cliHomeCredentialDir(layout.homeDir))

  // App token exists, CLI token missing -> mirrors app -> cli
  writeStoredCredentialFile(layout.appDir, makeTokenJson('alice@example.com', 'ya29.v1', '1//ref1'), false)
  assert.equal(syncSlotCredentialMirror(layout), true)
  assert.equal(existsSync(cliTok), true)
  assert.match(readFileSync(cliTok, 'utf8'), /ya29\.v1/)

  // Newer CLI token (same email) -> mirrors cli -> app
  const newerCli = makeTokenJson('alice@example.com', 'ya29.v2', '1//ref1')
  writeStoredCredentialFile(cliHomeCredentialDir(layout.homeDir), newerCli, false)
  const future = new Date(Date.now() + 10_000)
  utimesSync(cliTok, future, future)
  assert.equal(syncSlotCredentialMirror(layout), true)
  assert.match(readFileSync(appTok, 'utf8'), /ya29\.v2/)

  // Newer CLI token with DIFFERENT email -> refused!
  writeStoredCredentialFile(cliHomeCredentialDir(layout.homeDir), makeTokenJson('bob@example.com', 'ya29.bob', '1//refbob'), false)
  const further = new Date(Date.now() + 20_000)
  utimesSync(cliTok, further, further)
  assert.equal(syncSlotCredentialMirror(layout), false, 'must refuse cross-email overwrite')
  assert.match(readFileSync(appTok, 'utf8'), /ya29\.v2/)
})

test('pruneOldAcpLogs deletes only old rotated acp.log.<pid> files beyond retention while preserving live acp.log and recent logs', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-logs-v065-'))
  writeFileSync(join(root, 'acp.log'), 'live')
  const now = Date.now()
  for (let i = 0; i < 6; i++) {
    const p = join(root, `acp.log.${1000 + i}`)
    writeFileSync(p, `log ${i}`)
    // Make first 4 files older than 48h, newest 2 files recent
    const ts = new Date(i < 4 ? now - (48 + i) * 3600_000 : now - i * 60_000)
    utimesSync(p, ts, ts)
  }
  const removed = pruneOldAcpLogs([root], { keepNewest: 3, maxAgeMs: 24 * 3600_000, now })
  assert.equal(removed, 3, 'should delete 3 old logs beyond keepNewest=3')
  assert.equal(existsSync(join(root, 'acp.log')), true, 'live acp.log must never be deleted')
  assert.equal(existsSync(join(root, 'acp.log.1005')), true)
  assert.equal(existsSync(join(root, 'acp.log.1004')), true)
  assert.equal(existsSync(join(root, 'acp.log.1000')), true, '3rd newest kept by keepNewest=3')
  assert.equal(existsSync(join(root, 'acp.log.1003')), false)
})

test('runWindowsHiddenCommand aborts immediately on interactive OAuth prompt instead of waiting for timeout', async () => {
  const script = [
    'process.stderr.write("Authentication required. ");',
    'setTimeout(() => { process.stderr.write("Please visit the URL to log in:\\nhttps://accounts.google.com/o/oauth2/auth\\n"); }, 40);',
    'setTimeout(() => {}, 30000);',
  ].join(' ')
  const t0 = Date.now()
  const out = await runWindowsHiddenCommand([process.execPath, '-e', script], 15_000)
  const elapsed = Date.now() - t0
  assert.equal(out.code, 1)
  assert.match(out.stderr, /Authentication required/)
  assert.ok(elapsed < 3_000, `expected fail-fast abort on interactive OAuth prompt, took ${elapsed}ms`)
})

test('parseAcpTierMeta and QuotaReader.updateSubscription surface PRO/ULTRA/FREE tier from ACP _meta in cliOnlyQuota mode and persist to disk', async () => {
  assert.deepEqual(
    parseAcpTierMeta({ antigravity: { tier: { id: 'g1-pro-tier', name: 'Google AI Pro', upgradeUri: 'https://antigravity.google/g1-upgrade' } } }),
    { subscriptionTier: 'PRO', subscriptionName: 'Google AI Pro' },
  )
  assert.deepEqual(
    parseAcpTierMeta({ antigravity: { tier: { id: 'g1-ultra-tier', name: 'Google AI Ultra' } } }),
    { subscriptionTier: 'ULTRA', subscriptionName: 'Google AI Ultra' },
  )
  assert.deepEqual(
    parseAcpTierMeta({ antigravity: { tier: { id: 'free-tier', name: 'Antigravity Starter Quota' } } }),
    { subscriptionTier: 'FREE', subscriptionName: 'Antigravity Starter Quota' },
  )
  assert.equal(parseAcpTierMeta({}), undefined)

  // End-to-end: QuotaReader caches cliOnlyQuota snapshot (no tier), then updateSubscription merges PRO from ACP _meta and persists across restart
  const dir = mkdtempSync(join(tmpdir(), 'agy-tier-v066-'))
  const cacheFile = join(dir, 'quota-cache.json')
  const reader = new QuotaReader(
    () => '/fake/agy',
    async (argv) => {
      if (argv.includes('/usage')) return { code: 0, stdout: makeUsageJson(0.84, 1), stderr: '' }
      if (argv[1] === 'models') return { code: 0, stdout: SAMPLE_MODELS_TXT, stderr: '' }
      return { code: 0, stdout: '', stderr: '' }
    },
    300_000,
    undefined,
    60_000,
    300_000,
    { cacheFile },
  )
  const snap = await reader.readFor('acc-pro', {}, true, undefined, { cliOnlyQuota: true })
  assert.equal(snap.status, 'ok')
  assert.equal(snap.subscriptionTier, undefined)

  reader.updateSubscription('acc-pro', 'PRO', 'Google AI Pro')
  assert.equal(reader.peekFor('acc-pro')?.subscriptionTier, 'PRO')
  assert.equal(reader.peekFor('acc-pro')?.subscriptionName, 'Google AI Pro')

  // Reloading from disk keeps the ACP-discovered tier
  const reloaded = new QuotaReader(() => '/fake/agy', async () => ({ code: 0, stdout: '', stderr: '' }), 300_000, undefined, 60_000, 300_000, { cacheFile })
  assert.equal(reloaded.peekFor('acc-pro')?.subscriptionTier, 'PRO')
  assert.equal(reloaded.peekFor('acc-pro')?.subscriptionName, 'Google AI Pro')
})

test('classifyCliAuthPromptFromLog and isPermanentAuthErrorText separate 10s keyringAuth timeout / network EOF from real invalid_grant revocation', () => {
  assert.equal(
    classifyCliAuthPromptFromLog('W1208 13:11:25 keyring.go:111] keyringAuth: timed out after 10s, skipping keyring auth\nI1208 Print mode: triggering interactive OAuth'),
    'transient_network',
  )
  assert.equal(
    classifyCliAuthPromptFromLog('W1207 17:51:57 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF\nW1207 keyring.go:74] keyringAuth: token validation failed due to network error (token may still be valid)'),
    'transient_network',
  )
  assert.equal(
    classifyCliAuthPromptFromLog('W1123 01:57:07 browser.go:258] token refresh failed: oauth2: "invalid_grant" "Token has been expired or revoked."\nI1123 keyring.go:76] keyringAuth: saved token invalid'),
    'invalid_grant',
  )
  assert.equal(classifyCliAuthPromptFromLog(''), 'unknown')

  assert.equal(isPermanentAuthErrorText('OAuth 令牌刷新因网络超时或代理波动暂时失败（凭据未失效，稍后自动重试）。'), false)
  assert.equal(isPermanentAuthErrorText('OAuth token refresh network error (token may still be valid): EOF'), false)
  assert.equal(isPermanentAuthErrorText('Post "https://oauth2.googleapis.com/token": context deadline exceeded'), false)
  assert.equal(isPermanentAuthErrorText('Authentication required: 该账号登录凭据已失效或尚未登录'), true)
  assert.equal(isPermanentAuthErrorText('oauth2: "invalid_grant" "Token has been expired or revoked."'), true)
  assert.equal(isPermanentAuthErrorText('Antigravity OAuth token expired or revoked (HTTP 401)'), true)
})

test('v0.6.7: transient keyringAuth 10s timeout auto-retries seamlessly, persistent network EOF never locks account as authError, real invalid_grant marks authError, and fresh tokens auto-heal stale authError', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-v067-refresh-'))
  const fakeAgy = join(home, 'agy.exe')
  writeFileSync(fakeAgy, 'fake')
  const accounts = [
    { id: 'acc-flaky', displayName: 'Flaky', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 1, weight: 1 },
    { id: 'acc-offline', displayName: 'Offline', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 2, weight: 1 },
    { id: 'acc-revoked', displayName: 'Revoked', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 3, weight: 1 },
    { id: 'acc-heal', displayName: 'AutoHeal', home: '', enabled: true, env: {}, contextWindow: 0, visibleModels: [], priority: 4, weight: 1 },
  ]
  const layouts = buildLayouts({ home, accounts })
  for (const l of layouts) {
    mkdirSync(l.appDir, { recursive: true })
    writeSlotCredentialFile(l, makeTokenJson(`${l.id}@example.com`), false)
  }

  // Pre-seed a stale false-positive authError on acc-heal (older than its valid future token file)
  const primaryHome = layouts[0].geminiDir
  const health = new AccountHealthStore(join(primaryHome, 'account-health.json'))
  health.recordAuthError('acc-heal', { email: 'acc-heal@example.com', error: 'Authentication required: stale timeout' })

  const attempts = new Map()
  const writeCliLog = (layout, line) => {
    const dir = cliHomeCredentialDir(layout.homeDir)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'cli.log'), `${line}\n`, 'utf8')
  }

  const runtime = new AntigravityRuntime({
    platform: 'win32',
    config: {
      provider: 'antigravity', displayName: 'Antigravity', command: fakeAgy, home,
      accounts, configVersion: 2, visibleModels: [], contextWindow: 0, defaultEffort: 'high',
      autoPatch: false, patchScript: '', maxLiveSessions: 4, idleSessionTtlMs: 600_000,
      parkSettleMs: 50, coldSwitchSettleMs: 0, keepAliveMs: 5_000, relayAfterMs: 85_000,
      longDecodeContinuations: 3, warmup: false, quotaTtlMs: 300_000, degradeAction: 'truncation',
      engineMode: 'bridge', cliOnlyQuota: true,
    },
    spawnAcp: () => { throw new Error('ACP should not spawn') },
    runCommand: async (argv, _timeout, env) => {
      if (argv.includes('/usage')) {
        const matchLayout = layouts.find(l => l.homeDir === env?.USERPROFILE)
        const id = matchLayout?.id ?? 'unknown'
        const n = (attempts.get(id) ?? 0) + 1
        attempts.set(id, n)
        if (id === 'acc-flaky' && n === 1) {
          writeCliLog(matchLayout, 'W1208 keyring.go:111] keyringAuth: timed out after 10s, skipping keyring auth')
          return { code: 1, stdout: '', stderr: 'Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth' }
        }
        if (id === 'acc-offline') {
          writeCliLog(matchLayout, 'W1208 browser.go:256] token refresh failed due to network error: Post "https://oauth2.googleapis.com/token": EOF')
          return { code: 1, stdout: '', stderr: 'Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth' }
        }
        if (id === 'acc-revoked') {
          writeCliLog(matchLayout, 'W1208 browser.go:258] token refresh failed: oauth2: "invalid_grant" "Token has been expired or revoked."')
          return { code: 1, stdout: '', stderr: 'Authentication required. Please visit the URL to log in:\n  https://accounts.google.com/o/oauth2/auth' }
        }
        return { code: 0, stdout: makeUsageJson(0.88, 0.92), stderr: '' }
      }
      if (argv[1] === 'models') return { code: 0, stdout: SAMPLE_MODELS_TXT, stderr: '' }
      return { code: 0, stdout: '1.5.18', stderr: '' }
    },
    readImage: async () => undefined,
    canReadImages: () => false,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
  })

  try {
    // 1. Stale authError on acc-heal is auto-healed on refreshAccountEmails because its local token has a valid future expiry
    await runtime.refreshAccountEmails(false)
    assert.equal(runtime.accounts().find(a => a.id === 'acc-heal')?.authError, undefined, 'valid local token must auto-heal stale authError')

    // 2. acc-flaky hits 10s keyringAuth timeout on attempt 1 -> auto-retries and succeeds with ZERO authError!
    const flakySnap = await runtime.quotaFor('acc-flaky', true)
    assert.equal(flakySnap.status, 'ok')
    assert.equal(attempts.get('acc-flaky'), 2, 'transient 10s timeout must auto-retry once and succeed')
    assert.equal(runtime.accounts().find(a => a.id === 'acc-flaky')?.authError, undefined)

    // 3. acc-offline hits network EOF on both attempts -> returns transient error and NEVER records permanent authError!
    const offlineSnap = await runtime.quotaFor('acc-offline', true)
    assert.equal(offlineSnap.status, 'error')
    assert.match(offlineSnap.error ?? '', /网络超时|代理波动|凭据未失效/)
    assert.equal(attempts.get('acc-offline'), 2)
    assert.equal(runtime.accounts().find(a => a.id === 'acc-offline')?.authError, undefined, 'network EOF must NEVER lock account as authError')

    // 4. acc-revoked logs genuine invalid_grant -> fails fast (1 attempt, no wasted retry) and DOES record authError!
    const revokedSnap = await runtime.quotaFor('acc-revoked', true)
    assert.equal(revokedSnap.status, 'error')
    assert.match(revokedSnap.error ?? '', /Authentication required/)
    assert.equal(attempts.get('acc-revoked'), 1, 'confirmed invalid_grant must not waste a retry')
    assert.match(runtime.accounts().find(a => a.id === 'acc-revoked')?.authError ?? '', /Authentication required/)
  } finally {
    await runtime.dispose()
  }
})
