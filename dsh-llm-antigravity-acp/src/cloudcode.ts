/**
 * Direct Cloud Code PA account inspector (`loadCodeAssist`,
 * `retrieveUserQuotaSummary`, `fetchAvailableModels`) modeled on official
 * Antigravity Hub traffic and `lbjlaq/Antigravity-Manager`.
 *
 * Querying the upstream endpoints with each account's own OAuth credential
 * yields three facts that `agy -p /usage` omits:
 * 1. Authoritative subscription tier (`ULTRA` / `PRO` / `FREE` / `ENTERPRISE`)
 *    from `v1internal:loadCodeAssist` (`paidTier` -> `currentTier`).
 * 2. Per-account entitled model inventory (`agentModelSorts` + `models` from
 *    `v1internal:fetchAvailableModels`), which differs between Ultra (`5.5` +
 *    Argon), standard Pro (dedicated Argon weekly bucket), and promotional /
 *    Jio / Student Pro (`4.6` Claude, `gemini-4-argon-disabled`).
 * 3. Live grouped quota windows from `daily-cloudcode-pa.googleapis.com`
 *    (primary; `cloudcode-pa.googleapis.com` is kept only as a fallback because
 *    it can report stale `1.0` Gemini fractions), preserving any dedicated Pro
 *    Argon weekly bucket (`gemini-argon-wtu-weekly`) separately from Gemini 3.8.
 * @module dsh-llm-antigravity-acp/cloudcode
 */

import { createHash, randomBytes } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_TOS_APPEAL_URL } from './account-health.ts'
import { envWithProxy, proxyUrlFromEnv, type AccountLayout } from './accounts.ts'
import type { CatalogModel } from './catalog.ts'
import { EFFORTS, type Effort } from './config.ts'
import { decodeStoredCredential, persistRefreshedCredentialFile, readStoredCredential, type ReadCredentialOptions } from './credential.ts'
import type { CommandRunner, LoginChannel } from './preflight.ts'
import type { QuotaBucket, QuotaGroup } from './quota.ts'
import { redactSecrets } from './util.ts'

/** Normalized subscription tier of an Antigravity account. */
export type SubscriptionTier = 'ULTRA' | 'PRO' | 'FREE' | 'ENTERPRISE'

/** Fallback order: Daily first (authoritative live usage), Sandbox second. Production `cloudcode-pa` rejects consumer OAuth tokens with HTTP 429 and is excluded. */
export const CLOUD_CODE_HOSTS = [
  'https://daily-cloudcode-pa.googleapis.com',
  'https://daily-cloudcode-pa.sandbox.googleapis.com',
] as const

/**
 * Build an Antigravity Hub egress User-Agent matching the host OS & CPU architecture
 * so Cloud Code PA traffic agrees with the local `agy` binary instead of spoofing
 * a conflicting OS fingerprint on Windows or Linux.
 * @param platform - Node platform id (`win32`, `darwin`, `linux`).
 * @param arch - Node CPU architecture (`x64`, `arm64`, ...).
 * @returns formatted User-Agent header value.
 */
export function buildHubUserAgent(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): string {
  const osType = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'darwin' : 'linux'
  const goArch = arch === 'x64' ? 'amd64' : arch === 'ia32' ? '386' : arch
  return `antigravity/hub/2.42.0 (aidev_client; os_type=${osType}; arch=${goArch}; cl=1047352452)`
}

/** Official Hub egress User-Agent aligned with this host's OS and architecture. */
export const OFFICIAL_HUB_USER_AGENT = buildHubUserAgent()

const OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
const OAUTH_CANDIDATE_CLIENTS = [
  {
    id: '1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com',
    secret: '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',
  },
  {
    id: '884354919052-36trc1jjb3tguiac32ov6cod268c5blh.apps.googleusercontent.com',
    secret: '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',
  },
] as const

const TOKEN_REFRESH_SKEW_MS = 5 * 60_000
const REQUEST_TIMEOUT_MS = 15_000
const ENDPOINT_UNHEALTHY_TTL_MS = 60_000

/** Stored OAuth credential decoded from keychain or token file. */
export interface StoredOAuthCredential {
  accessToken: string
  refreshToken?: string
  expiryMs?: number
  email?: string
  /** Unified (2.40+) login blob rather than the legacy channel. */
  unified?: boolean
  /** Upstream auth method recorded by the CLI (`oauth-personal`, `gcp`, `enterprise`, ...). */
  authMethod?: string
  /** CLI writer id recorded alongside the token. */
  writerId?: string
  /** Upstream user tier recorded alongside the token. */
  userTier?: string
  /** Whether this credential uses a GCP / enterprise TOS login track. */
  isGcpTos?: boolean
}

/**
 * Raised when OAuth credential renewal was permanently rejected
 * (`unauthorized_client`, `invalid_grant`, `invalid_client`): the stored login
 * is no longer usable and the account owner has to sign in again.
 */
export class AuthRejectedError extends Error {
  readonly code = 'AUTH_REJECTED'
  /** @param message - upstream rejection text. */
  constructor(message: string) {
    super(message)
    this.name = 'AuthRejectedError'
  }
}

/** HTTP response shape for injectable Cloud Code transport. */
export interface CloudCodeHttpResponse {
  status: number
  body: unknown
}

/** Injectable HTTP POST transport (supports per-account proxy environment). */
export type CloudCodeTransport = (
  url: string,
  headers: Record<string, string>,
  body: string,
  env?: NodeJS.ProcessEnv,
) => Promise<CloudCodeHttpResponse>

/** Full per-account inspection result from Cloud Code endpoints. */
export interface CloudCodeInspection {
  email?: string
  projectId?: string
  consumerTrack?: boolean
  subscriptionTier?: SubscriptionTier
  subscriptionName?: string
  groups: QuotaGroup[]
  models: CatalogModel[]
  rawModelIds?: string[]
  effortsByModel: Record<string, Effort[]>
  maxTokensByModel: Record<string, number>
  disabledModels: string[]
  argonSharedWithGemini: boolean
}

function orderedHosts(unhealthyUntil: Map<string, number>, now = Date.now()): string[] {
  const healthy: string[] = []
  const degraded: string[] = []
  for (const host of CLOUD_CODE_HOSTS) {
    const until = unhealthyUntil.get(host)
    if (until !== undefined && until > now) degraded.push(host)
    else {
      if (until !== undefined) unhealthyUntil.delete(host)
      healthy.push(host)
    }
  }
  return [...healthy, ...degraded]
}

function markHostFailure(unhealthyUntil: Map<string, number>, host: string, now = Date.now()): void {
  unhealthyUntil.set(host, now + ENDPOINT_UNHEALTHY_TTL_MS)
}

function markHostSuccess(unhealthyUntil: Map<string, number>, host: string): void {
  unhealthyUntil.delete(host)
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * Decode a stored keychain or oauth-token payload into its OAuth fields.
 * @param raw - raw string from `security find-generic-password` or token file.
 * @returns decoded credential, or undefined when malformed or missing tokens.
 */
export function parseStoredOAuthCredential(
  raw: string,
  meta?: { channel?: LoginChannel },
): StoredOAuthCredential | undefined {
  const jsonText = decodeStoredCredential(raw)
  if (jsonText === undefined) return undefined
  try {
    const outer = asRecord(JSON.parse(jsonText))
    if (outer === undefined) return undefined
    const inner = asRecord(outer.token) ?? outer
    const accessToken = typeof inner.access_token === 'string' ? inner.access_token.trim() : ''
    const refreshToken = typeof inner.refresh_token === 'string' && inner.refresh_token.trim().length > 0
      ? inner.refresh_token.trim()
      : (typeof outer.refresh_token === 'string' && outer.refresh_token.trim().length > 0
        ? outer.refresh_token.trim()
        : undefined)
    if (accessToken.length === 0 && refreshToken === undefined) return undefined
    let expiryMs: number | undefined
    if (typeof inner.expiry === 'string') {
      const parsed = Date.parse(inner.expiry)
      if (Number.isFinite(parsed)) expiryMs = parsed
    } else if (typeof inner.expires_at === 'number' && Number.isFinite(inner.expires_at)) {
      expiryMs = inner.expires_at > 1e12 ? inner.expires_at : inner.expires_at * 1000
    }
    const email = typeof outer.id_token_email === 'string' && outer.id_token_email.trim().length > 0
      ? outer.id_token_email.trim()
      : (typeof outer.email === 'string' && outer.email.trim().length > 0 ? outer.email.trim() : undefined)
    const unified = outer.unified === true || meta?.channel === 'unified'
    const authMethod = typeof outer.auth_method === 'string' && outer.auth_method.trim().length > 0
      ? outer.auth_method.trim()
      : undefined
    const writerId = typeof outer.writer_id === 'string' && outer.writer_id.trim().length > 0
      ? outer.writer_id.trim()
      : undefined
    const userTier = typeof outer.user_tier === 'string' && outer.user_tier.trim().length > 0
      ? outer.user_tier.trim()
      : undefined
    const isGcpTos = outer.is_gcp_tos === true
      || (authMethod !== undefined && /gcp|enterprise|workspace|vertex/i.test(authMethod))
    return {
      accessToken,
      ...(refreshToken !== undefined ? { refreshToken } : {}),
      ...(expiryMs !== undefined ? { expiryMs } : {}),
      ...(email !== undefined ? { email } : {}),
      ...(unified ? { unified: true } : {}),
      ...(authMethod !== undefined ? { authMethod } : {}),
      ...(writerId !== undefined ? { writerId } : {}),
      ...(userTier !== undefined ? { userTier } : {}),
      ...(isGcpTos ? { isGcpTos: true } : {}),
    }
  } catch {
    return undefined
  }
}

/**
 * Read one account's stored OAuth credential from its isolated keychain or file.
 * @param layout - account layout.
 * @param run - command runner.
 * @param platform - host platform.
 * @returns the stored credential, or undefined when not signed in.
 */
export async function readAccountOAuthCredential(
  layout: AccountLayout,
  run: CommandRunner,
  platform: NodeJS.Platform = process.platform,
  credentialOptions?: ReadCredentialOptions,
): Promise<StoredOAuthCredential | undefined> {
  const read = await readStoredCredential(
    layout,
    run,
    platform,
    (blob) => parseStoredOAuthCredential(blob) !== undefined,
    credentialOptions,
  )
  return read === undefined ? undefined : parseStoredOAuthCredential(read.raw, { channel: read.channel })
}

/**
 * Default HTTP POST transport. Uses `curl` whenever either the account overlay
 * or the host environment declares an HTTP / HTTPS / SOCKS5 proxy (because
 * Node's built-in `fetch` ignores proxy environment variables by default),
 * and uses zero-overhead direct `fetch` when no proxy env is configured
 * (e.g. direct connections or transparent TUN proxies).
 * @param run - command runner for proxied curl calls.
 * @param parentEnv - optional host environment override for tests.
 * @returns transport function.
 */
/** Escape a string value for a curl `-K` double-quoted config parameter. */
function escapeCurlConfigValue(value: string): string {
  return value
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\r/g, '\\r')
    .replace(/\n/g, '\\n')
    .replace(/\t/g, '\\t')
}

export function createCloudCodeTransport(
  run: CommandRunner,
  parentEnv: NodeJS.ProcessEnv = process.env,
): CloudCodeTransport {
  return async (url, headers, body, env) => {
    const accountProxy = env !== undefined ? proxyUrlFromEnv(env as Record<string, string>) : ''
    const hostProxy = accountProxy.length === 0 ? proxyUrlFromEnv(parentEnv as Record<string, string>) : ''
    const proxy = accountProxy || hostProxy
    if (proxy.length > 0) {
      const effectiveEnv: NodeJS.ProcessEnv = accountProxy.length > 0
        ? (env ?? {})
        : envWithProxy((env ?? {}) as Record<string, string>, hostProxy)
      // Pass Authorization headers and OAuth refresh_token request bodies via an
      // ephemeral 0600 `-K` config file inside a private 0700 directory rather
      // than CLI argv so secrets are never visible in process listings or shared /tmp.
      const cfgDir = mkdtempSync(join(tmpdir(), 'dsh-agy-curl-'))
      try { chmodSync(cfgDir, 0o700) } catch { /* advisory on Windows */ }
      const cfgPath = join(cfgDir, `${process.pid}-${randomBytes(8).toString('hex')}.cfg`)
      const cfgLines: string[] = []
      for (const [key, value] of Object.entries(headers)) {
        const cleanKey = key.replace(/[\r\n]/g, '')
        const cleanValue = value.replace(/[\r\n]/g, '')
        cfgLines.push(`header = "${escapeCurlConfigValue(`${cleanKey}: ${cleanValue}`)}"`)
      }
      cfgLines.push(`data-raw = "${escapeCurlConfigValue(body)}"`)
      writeFileSync(cfgPath, `${cfgLines.join('\n')}\n`, { encoding: 'utf8', mode: 0o600 })
      try {
        const argv = ['curl', '-sS', '--max-time', '15', '-X', 'POST', url, '-K', cfgPath, '-w', '\n__HTTP_STATUS__:%{http_code}']
        const res = await run(argv, REQUEST_TIMEOUT_MS + 2_000, effectiveEnv)
        if (res.code !== 0) throw new Error(res.stderr.trim() || `curl exit ${String(res.code)}`)
        const statusMatch = /\r?\n__HTTP_STATUS__:(\d+)\s*$/.exec(res.stdout)
        if (statusMatch === null) throw new Error('missing HTTP status from curl')
        const rawBody = res.stdout.slice(0, statusMatch.index)
        const status = Number(statusMatch[1])
        let parsed: unknown = rawBody
        try { parsed = JSON.parse(rawBody) } catch { /* non-JSON error text */ }
        return { status, body: parsed }
      } finally {
        try { rmSync(cfgDir, { recursive: true, force: true }) } catch { /* best-effort temp cleanup */ }
      }
    }
    const response = await fetch(url, {
      method: 'POST',
      headers,
      body,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    })
    const text = await response.text()
    let parsed: unknown = text
    try { parsed = JSON.parse(text) } catch { /* non-JSON error text */ }
    return { status: response.status, body: parsed }
  }
}

interface RefreshedOAuthToken {
  accessToken: string
  expiresInSeconds?: number
  refreshToken?: string
}

interface RefreshOutcome {
  token?: RefreshedOAuthToken
  invalidGrant: boolean
  authRejectedCode?: string
  networkError?: string
}

async function refreshAccessToken(
  refreshToken: string,
  transport: CloudCodeTransport,
  env?: NodeJS.ProcessEnv,
  preferUnified = false,
): Promise<RefreshOutcome> {
  let sawInvalidGrant = false
  let authRejectedCode: string | undefined
  let lastNetworkError: string | undefined
  const clients = preferUnified
    ? [OAUTH_CANDIDATE_CLIENTS[1], OAUTH_CANDIDATE_CLIENTS[0]]
    : OAUTH_CANDIDATE_CLIENTS
  for (const client of clients) {
    const form = new URLSearchParams({
      client_id: client.id,
      client_secret: client.secret,
      refresh_token: refreshToken,
      grant_type: 'refresh_token',
    }).toString()
    try {
      const res = await transport(
        OAUTH_TOKEN_URL,
        { 'content-type': 'application/x-www-form-urlencoded' },
        form,
        env,
      )
      const body = asRecord(res.body)
      if (res.status >= 200 && res.status < 300 && typeof body?.access_token === 'string' && body.access_token.length > 0) {
        const expiresInSeconds = typeof body.expires_in === 'number' && Number.isFinite(body.expires_in) ? body.expires_in : undefined
        const nextRefresh = typeof body.refresh_token === 'string' && body.refresh_token.trim().length > 0 ? body.refresh_token.trim() : undefined
        return {
          token: {
            accessToken: body.access_token,
            ...(expiresInSeconds !== undefined ? { expiresInSeconds } : {}),
            ...(nextRefresh !== undefined ? { refreshToken: nextRefresh } : {}),
          },
          invalidGrant: false,
        }
      }
      if ((res.status === 400 || res.status === 401) && typeof body?.error === 'string' && /^(?:invalid_grant|unauthorized_client|invalid_client)$/i.test(body.error.trim())) {
        sawInvalidGrant = true
        authRejectedCode = body.error.trim()
      } else if (res.status === 0 || res.status >= 500) {
        lastNetworkError = `HTTP ${String(res.status)}`
        break
      }
    } catch (error) {
      lastNetworkError = error instanceof Error ? error.message : String(error)
      break
    }
  }
  return {
    invalidGrant: sawInvalidGrant,
    ...(authRejectedCode !== undefined ? { authRejectedCode } : {}),
    ...(lastNetworkError !== undefined ? { networkError: lastNetworkError } : {}),
  }
}

/**
 * Normalize a raw `loadCodeAssist` tier id or name into a canonical tier.
 * Mirrors `Antigravity-Manager`'s `normalize_subscription_tier` and never infers
 * tier from model lists.
 * @param raw - raw tier id or display name.
 * @returns canonical tier, or `'FREE'` when unrecognized.
 */
export function normalizeSubscriptionTier(raw: string | undefined): SubscriptionTier {
  const lower = (raw ?? '').trim().toLowerCase()
  if (lower.length === 0) return 'FREE'
  if (lower.includes('ultra') || lower.includes('helium')) return 'ULTRA'
  if (lower.includes('free') || lower.includes('starter')) return 'FREE'
  if (lower.includes('pro') || lower.includes('premium') || lower.includes('advanced')) return 'PRO'
  if (
    lower.includes('enterprise')
    || lower.includes('standard')
    || lower.includes('business')
    || lower.startsWith('gcp_')
    || lower.includes('vertex')
  ) {
    return 'ENTERPRISE'
  }
  return 'FREE'
}

/**
 * Extract project id and authoritative subscription tier from `loadCodeAssist`.
 * Priority: `paidTier` -> `currentTier` -> `allowedTiers` default/`free-tier` -> `FREE`.
 * @param body - parsed JSON response from `v1internal:loadCodeAssist`.
 * @returns project id, normalized tier, and human-readable plan name.
 */
export function parseLoadCodeAssist(body: unknown): {
  projectId?: string
  subscriptionTier: SubscriptionTier
  subscriptionName?: string
} {
  const data = asRecord(body)
  if (data === undefined) return { subscriptionTier: 'FREE' }
  const projectId = typeof data.cloudaicompanionProject === 'string' && data.cloudaicompanionProject.trim().length > 0
    ? data.cloudaicompanionProject.trim()
    : undefined
  const paidTier = asRecord(data.paidTier)
  const currentTier = asRecord(data.currentTier)
  const allowedTiers = Array.isArray(data.allowedTiers) ? data.allowedTiers.map(asRecord).filter((t): t is Record<string, unknown> => t !== undefined) : []

  const tierString = (tier: Record<string, unknown> | undefined): string | undefined => {
    if (tier === undefined) return undefined
    if (typeof tier.id === 'string' && tier.id.trim().length > 0) return tier.id.trim()
    if (typeof tier.name === 'string' && tier.name.trim().length > 0) return tier.name.trim()
    return undefined
  }

  const rawTier = tierString(paidTier)
    ?? tierString(currentTier)
    ?? tierString(allowedTiers.find(t => t.id === 'free-tier' || t.isDefault === true))
    ?? 'free-tier'

  const subscriptionTier = normalizeSubscriptionTier(rawTier)
  const paidName = typeof paidTier?.name === 'string' && paidTier.name.trim().length > 0 ? paidTier.name.trim() : undefined
  const currentName = typeof currentTier?.name === 'string' && currentTier.name.trim().length > 0 ? currentTier.name.trim() : undefined
  const subscriptionName = paidName
    ?? (subscriptionTier === 'ULTRA' ? 'Google AI Ultra'
      : subscriptionTier === 'PRO' ? 'Google AI Pro'
        : subscriptionTier === 'ENTERPRISE' ? 'Enterprise'
          : currentName && currentName.toLowerCase() !== 'antigravity' ? currentName : 'Free / Starter')

  return {
    ...(projectId !== undefined ? { projectId } : {}),
    subscriptionTier,
    subscriptionName,
  }
}

/**
 * Extract authoritative subscription tier from an ACP `session/new` or
 * `session/load` response `_meta` payload (`_meta.antigravity.tier`).
 * Official `agy acp` advertises `_meta.antigravity.tier: true` and returns
 * `{ id: "g1-pro-tier", name: "Google AI Pro", upgradeUri: "..." }` without
 * requiring direct Cloud Code HTTP calls or OAuth token extraction.
 * @param meta - raw `_meta` field from `AcpNewSessionResult`.
 * @returns canonical tier and human-readable plan name, or `undefined` when absent.
 */
export function parseAcpTierMeta(meta: unknown): {
  subscriptionTier: SubscriptionTier
  subscriptionName: string
} | undefined {
  const root = asRecord(meta)
  const agy = asRecord(root?.antigravity)
  const tier = asRecord(agy?.tier)
  if (tier === undefined) return undefined
  const rawId = typeof tier.id === 'string' && tier.id.trim().length > 0 ? tier.id.trim() : undefined
  const rawName = typeof tier.name === 'string' && tier.name.trim().length > 0 ? tier.name.trim() : undefined
  if (rawId === undefined && rawName === undefined) return undefined
  const subscriptionTier = normalizeSubscriptionTier(rawId ?? rawName)
  const subscriptionName = rawName
    ?? (subscriptionTier === 'ULTRA' ? 'Google AI Ultra'
      : subscriptionTier === 'PRO' ? 'Google AI Pro'
        : subscriptionTier === 'ENTERPRISE' ? 'Enterprise'
          : 'Free / Starter')
  return { subscriptionTier, subscriptionName }
}

interface RawSummaryGroup {
  displayName: string
  description: string
  buckets: QuotaBucket[]
}

interface RawModelEntry {
  id: string
  displayName?: string
  disabled: boolean
  maxTokens?: number
  remainingFraction?: number
  resetTime?: string
}

function parseQuotaSummaryGroups(body: unknown): RawSummaryGroup[] {
  const data = asRecord(body)
  const rawGroups = Array.isArray(data?.groups) ? data.groups : []
  return rawGroups.map((entry) => {
    const group = asRecord(entry) ?? {}
    const rawBuckets = Array.isArray(group.buckets) ? group.buckets : []
    const buckets: QuotaBucket[] = []
    for (const rawBucket of rawBuckets) {
      const b = asRecord(rawBucket)
      if (b === undefined) continue
      const fraction = typeof b.remainingFraction === 'number'
        ? b.remainingFraction
        : (typeof b.remaining_fraction === 'number' ? b.remaining_fraction : undefined)
      if (fraction === undefined && b.disabled !== true) continue
      buckets.push({
        id: String(b.bucketId ?? b.id ?? ''),
        name: String(b.displayName ?? b.name ?? ''),
        window: String(b.window ?? ''),
        remainingFraction: fraction ?? 0,
        resetTime: String(b.resetTime ?? b.reset_time ?? ''),
        ...(b.disabled === true ? { disabled: true } : {}),
      })
    }
    return {
      displayName: String(group.displayName ?? group.name ?? ''),
      description: String(group.description ?? ''),
      buckets,
    }
  })
}

function isGroupArgon(group: { displayName: string; buckets: readonly QuotaBucket[] }): boolean {
  if (/argon/i.test(group.displayName)) return true
  return group.buckets.some(b => /argon/i.test(`${b.id} ${b.name}`))
}

function isGroupThirdParty(group: { displayName: string; buckets: readonly QuotaBucket[] }): boolean {
  if (/claude|gpt|3p/i.test(group.displayName)) return true
  return group.buckets.some(b => /3p|claude|gpt/i.test(b.id))
}

/**
 * Determine whether one account is genuinely entitled to Gemini 4 Argon.
 * Mirrors `Antigravity-Manager`'s `checkArgonEligibility`:
 * 1. `ULTRA` / `ENTERPRISE` enjoy Argon via the privileged shared pool unless
 *    upstream explicitly marks Argon disabled.
 * 2. `PRO` requires a dedicated Argon quota group/bucket in
 *    `retrieveUserQuotaSummary` (such as `gemini-argon-wtu-weekly`), or when
 *    summary groups are absent, an active non-disabled Argon model entry.
 * 3. `FREE` or `PRO` without an Argon bucket (e.g. Jio/Student Pro returning
 *    `gemini-4-argon-disabled`) is not eligible.
 * @param summaryGroups - parsed summary groups.
 * @param rawModels - parsed `fetchAvailableModels` entries.
 * @param tier - normalized subscription tier.
 * @returns true when Argon is usable on this account.
 */
export function checkArgonEligibility(
  summaryGroups: readonly RawSummaryGroup[],
  rawModels: readonly RawModelEntry[],
  tier: SubscriptionTier | undefined,
): boolean {
  const hasExplicitDisabled = rawModels.some((m) => {
    if (!m.disabled || !/argon/i.test(m.id)) return false
    const base = m.id.replace(/-disabled$|_disabled$/i, '')
    return isCompliantAgentModel(base)
  })
  if (hasExplicitDisabled) return false
  if (tier === 'ULTRA' || tier === 'ENTERPRISE') {
    return true
  }
  if (summaryGroups.some(isGroupArgon)) {
    return true
  }
  // Current Google AI Pro accounts expose active, non-disabled Argon models in
  // `fetchAvailableModels` and include Argon inside the shared Gemini quota
  // group description instead of a separate `gemini-argon-wtu-weekly` group.
  if (rawModels.some(m => /argon/i.test(m.id) && !m.disabled)) {
    return true
  }
  if (summaryGroups.some(g => !isGroupThirdParty(g) && /\bargon\b/i.test(g.description))) {
    return true
  }
  return false
}

function isCompliantAgentModel(id: string): boolean {
  const lower = id.trim().toLowerCase()
  if (
    lower.length === 0
    || lower.includes('-disabled')
    || lower.endsWith('_disabled')
    || lower.startsWith('chat_')
    || lower.startsWith('tab_')
    || lower.includes('internal')
    || lower.includes('-exp')
    || lower.endsWith('-agent')
    || lower.endsWith('-tiered')
    || lower.endsWith('-image')
    || lower === 'gemini-3-flash'
    || lower.startsWith('gemini-2.')
    || lower.startsWith('gemini-2-')
    || lower.startsWith('gemini-1.')
  ) {
    return false
  }
  return true
}

const EFFORT_VARIANT_SUFFIX = /^(.+)-(xhigh|low|medium|high|max)$/

function stripEffortLabel(displayName: string): string {
  return displayName.replace(/\s*\((XHigh|Low|Medium|High|Max)\)\s*$/i, '').trim()
}

const DEFAULT_FAMILY_DISPLAY_NAMES: Record<string, string> = {
  'gemini-helium': 'Gemini Helium',
  'gemini-4-carbon': 'Gemini 4 Carbon',
  'gemini-4-neon': 'Gemini 4 Neon',
  'gemini-4-argon': 'Gemini 4 Argon',
  'gemini-4-hydrogen': 'Gemini 4 Hydrogen',
  'gemini-pro-orchestrator-neon': 'Orchestrator (Neon)',
  'gemini-pro-orchestrator': 'Orchestrator (Carbon)',
  'gemini-pro-orchestrator-argon': 'Orchestrator (Argon)',
  'gemini-pro-orchestrator-g1-pro': 'Orchestrator (Argon)',
  'gemini-3.8-flash': 'Gemini 3.8 Flash',
  'claude-opus-5-5': 'Claude Opus 5.5',
  'claude-sonnet-5-5': 'Claude Sonnet 5.5',
  'claude-opus-4-6-thinking': 'Claude Opus 4.6 (Thinking)',
  'claude-sonnet-4-6': 'Claude Sonnet 4.6 (Thinking)',
  'gpt-oss-120b-medium': 'GPT-OSS 120B (Medium)',
}

/**
 * Derive an account's exact ACP-selectable models, per-model efforts, context
 * windows, and disabled model ids from `fetchAvailableModels` + `quotaSummary`.
 * @param body - parsed JSON from `v1internal:fetchAvailableModels`.
 * @param summaryGroups - parsed groups from `v1internal:retrieveUserQuotaSummary`.
 * @param tier - authoritative subscription tier.
 * @returns derived per-account model inventory.
 */
export function deriveAccountModels(
  body: unknown,
  summaryGroups: readonly RawSummaryGroup[],
  tier: SubscriptionTier | undefined,
): {
  models: CatalogModel[]
  effortsByModel: Record<string, Effort[]>
  maxTokensByModel: Record<string, number>
  disabledModels: string[]
  rawModels: RawModelEntry[]
  argonEligible: boolean
} {
  const data = asRecord(body)
  const modelsMap = asRecord(data?.models) ?? {}
  const rawModels: RawModelEntry[] = []
  const byId = new Map<string, RawModelEntry>()
  const disabledSet = new Set<string>()

  for (const [rawId, rawInfo] of Object.entries(modelsMap)) {
    const id = rawId.trim()
    const info = asRecord(rawInfo) ?? {}
    const lower = id.toLowerCase()
    const disabled = info.disabled === true || lower.includes('-disabled') || lower.endsWith('_disabled')
    const quotaInfo = asRecord(info.quotaInfo)
    const entry: RawModelEntry = {
      id,
      ...(typeof info.displayName === 'string' && info.displayName.trim().length > 0 ? { displayName: info.displayName.trim() } : {}),
      disabled,
      ...(typeof info.maxTokens === 'number' && info.maxTokens > 0 ? { maxTokens: info.maxTokens } : {}),
      ...(typeof quotaInfo?.remainingFraction === 'number' ? { remainingFraction: quotaInfo.remainingFraction } : {}),
      ...(typeof quotaInfo?.resetTime === 'string' && quotaInfo.resetTime.length > 0 ? { resetTime: quotaInfo.resetTime } : {}),
    }
    rawModels.push(entry)
    byId.set(id, entry)
    if (disabled) {
      const baseDisabled = id.replace(/-disabled$|_disabled$/i, '')
      if (baseDisabled.length > 0 && isCompliantAgentModel(baseDisabled)) disabledSet.add(baseDisabled)
    }
  }

  const argonEligible = checkArgonEligibility(summaryGroups, rawModels, tier)
  if (!argonEligible && rawModels.some(m => /argon/i.test(m.id))) {
    disabledSet.add('gemini-4-argon')
  }

  // Ordered candidate ids from `agentModelSorts` (`Recommended`), matching
  // official Antigravity IDE and `agy acp` ordering.
  const orderedRawIds: string[] = []
  const sorts = Array.isArray(data?.agentModelSorts) ? data.agentModelSorts : []
  for (const sort of sorts) {
    const groups = Array.isArray(asRecord(sort)?.groups) ? (asRecord(sort)!.groups as unknown[]) : []
    for (const group of groups) {
      const ids = Array.isArray(asRecord(group)?.modelIds) ? (asRecord(group)!.modelIds as unknown[]) : []
      for (const candidate of ids) {
        if (typeof candidate === 'string' && candidate.trim().length > 0 && !orderedRawIds.includes(candidate.trim())) {
          orderedRawIds.push(candidate.trim())
        }
      }
    }
  }
  if (orderedRawIds.length === 0) {
    for (const entry of rawModels) {
      if (!entry.disabled && isCompliantAgentModel(entry.id)) orderedRawIds.push(entry.id)
    }
  }

  // Keep only active, compliant, and Argon-eligible raw ids.
  const activeRawIds = orderedRawIds.filter((id) => {
    if (!isCompliantAgentModel(id)) return false
    const info = byId.get(id)
    if (info?.disabled === true) return false
    if (/argon/i.test(id) && !argonEligible) return false
    return true
  })

  // Count how many distinct effort variants share a stem: families with >=2
  // variants (`gemini-4-argon-{low,medium,high}`, `claude-opus-5-5-{low,medium,high}`)
  // collapse into their base family id, while standalone fixed variants like
  // `gpt-oss-120b-medium` stay intact.
  const stemEfforts = new Map<string, Effort[]>()
  for (const id of activeRawIds) {
    const match = EFFORT_VARIANT_SUFFIX.exec(id)
    if (match === null) continue
    const stem = match[1] as string
    const effort = match[2] as Effort
    const list = stemEfforts.get(stem) ?? []
    if (!list.includes(effort)) list.push(effort)
    stemEfforts.set(stem, list)
  }

  const models: CatalogModel[] = []
  const effortsByModel: Record<string, Effort[]> = {}
  const maxTokensByModel: Record<string, number> = {}
  const seenFamilies = new Set<string>()

  for (const rawId of activeRawIds) {
    const match = EFFORT_VARIANT_SUFFIX.exec(rawId)
    const stem = match?.[1]
    const variants = stem !== undefined ? stemEfforts.get(stem) : undefined
    const collapsible = stem !== undefined && variants !== undefined && (variants.length >= 2 || byId.has(stem))
    const familyId = collapsible ? stem : rawId
    const info = byId.get(rawId) ?? byId.get(familyId)
    if (info?.maxTokens !== undefined) {
      maxTokensByModel[familyId] = Math.max(maxTokensByModel[familyId] ?? 0, info.maxTokens)
    }
    if (seenFamilies.has(familyId)) continue
    seenFamilies.add(familyId)

    if (collapsible && variants !== undefined) {
      effortsByModel[familyId] = EFFORTS.filter(e => variants.includes(e))
      const baseName = info?.displayName !== undefined ? stripEffortLabel(info.displayName) : undefined
      models.push({
        id: familyId,
        name: DEFAULT_FAMILY_DISPLAY_NAMES[familyId] ?? (baseName && baseName.length > 0 ? baseName : familyId),
      })
    } else {
      effortsByModel[familyId] = []
      models.push({
        id: familyId,
        name: info?.displayName ?? DEFAULT_FAMILY_DISPLAY_NAMES[familyId] ?? familyId,
      })
    }
  }

  // If upstream granted Argon via a dedicated Pro group or Ultra tier without
  // listing split Argon entries in `models`, inject `gemini-4-argon` (matching
  // Antigravity-Manager lines 715-791) unless the account already lists newer Gemini flagship models.
  const hasNewerGemini = models.some(m => /hydrogen|neon|helium/i.test(m.id))
  if (argonEligible && !models.some(m => /argon/i.test(m.id)) && rawModels.length > 0 && (summaryGroups.some(isGroupArgon) || !hasNewerGemini)) {
    models.unshift({ id: 'gemini-4-argon', name: 'Gemini 4 Argon' })
    effortsByModel['gemini-4-argon'] = ['low', 'medium', 'high']
    maxTokensByModel['gemini-4-argon'] = 1_048_576
  }

  return {
    models,
    effortsByModel,
    maxTokensByModel,
    disabledModels: [...disabledSet],
    rawModels,
    argonEligible,
  }
}

export function summarizeClaudeGptLabel(models: readonly CatalogModel[]): string {
  const versions = new Set<string>()
  let hasClaude = false
  let hasGpt = false
  for (const model of models) {
    const lower = model.id.toLowerCase()
    if (lower.startsWith('claude')) {
      hasClaude = true
      const m = /claude-[a-z]+-(\d+)[.-](\d+)/i.exec(lower) ?? /claude-(\d+)[.-](\d+)/i.exec(lower)
      if (m !== null) versions.add(`${m[1]}.${m[2]}`)
    } else if (lower.startsWith('gpt')) {
      hasGpt = true
    }
  }
  const sorted = [...versions].sort((a, b) => Number.parseFloat(b) - Number.parseFloat(a))
  const claudePart = sorted.length > 0 ? `Claude ${sorted.join('/')}` : (hasClaude ? 'Claude' : '')
  if (claudePart && hasGpt) return `${claudePart} / GPT`
  if (claudePart) return claudePart
  return hasGpt ? 'GPT-OSS' : 'Claude / GPT'
}

export function summarizeGeminiLabel(models: readonly CatalogModel[], includeArgon: boolean): string {
  const hasHelium = models.some(m => m.id.toLowerCase().startsWith('gemini-helium'))
  const hasNeon = models.some(m => m.id.toLowerCase().startsWith('gemini-4-neon'))
  const hasCarbon = models.some(m => m.id.toLowerCase().startsWith('gemini-4-carbon'))
  const hasHydrogen = models.some(m => m.id.toLowerCase().startsWith('gemini-4-hydrogen'))
  const hasFlash38 = models.some(m => m.id.toLowerCase().startsWith('gemini-3.8'))
  const gen4: string[] = []
  if (hasNeon) gen4.push('Neon')
  if (hasCarbon) gen4.push('Carbon')
  if (includeArgon) gen4.push('Argon')
  if (hasHydrogen) gen4.push('Hydrogen')
  if (hasHelium) {
    const base = `Gemini ${['Helium', ...gen4].join(' / ')}`
    return hasFlash38 ? `${base} / 3.8` : base
  }
  if (gen4.length > 0) {
    const prefix = `Gemini 4 ${gen4.join(' / ')}`
    return hasFlash38 ? `${prefix} / 3.8` : prefix
  }
  if (hasFlash38) return 'Gemini 3.8 Flash'
  return 'Gemini'
}

function applyWeeklyExhaustionConstraint(buckets: readonly QuotaBucket[], isFreeTier: boolean): QuotaBucket[] {
  const filtered = isFreeTier
    ? buckets.filter(b => !/5h|hour/i.test(`${b.window} ${b.id}`))
    : [...buckets]
  const weeklyExhausted = filtered.some(b => /week|7d/i.test(`${b.window} ${b.id}`) && b.remainingFraction <= 0.005 && !b.disabled)
  if (!weeklyExhausted) return filtered
  return filtered.map((b) => {
    if (/5h|hour/i.test(`${b.window} ${b.id}`)) {
      return { ...b, disabled: true }
    }
    return b
  })
}

/**
 * Normalize upstream quota groups with full subscription-tier and per-account
 * model awareness:
 * - Preserves dedicated Pro Argon weekly groups (`kind: 'argon'`) separately.
 * - Marks Ultra's shared Gemini+Argon pool (`argonSharedWithGemini: true`).
 * - Applies `[3P ISOLATION]` (drops phantom 3P buckets when the account has no
 *   active Claude/GPT models) and labels actual Claude versions (`5.5` vs `4.6`).
 * @param summaryGroups - parsed groups from `retrieveUserQuotaSummary`.
 * @param accountModels - derived active models of this account.
 * @param rawModels - raw entries from `fetchAvailableModels` (fallback quotaInfo).
 * @param tier - normalized subscription tier.
 * @param argonEligible - whether Argon is active on this account.
 * @returns normalized quota groups and Argon sharing flag.
 */
export function normalizeCloudCodeQuotaGroups(
  summaryGroups: readonly RawSummaryGroup[],
  accountModels: readonly CatalogModel[],
  rawModels: readonly RawModelEntry[],
  tier: SubscriptionTier | undefined,
  argonEligible: boolean,
): { groups: QuotaGroup[]; argonSharedWithGemini: boolean } {
  const isFreeTier = tier === 'FREE'
  const hasClaudeOrGpt = accountModels.some((m) => {
    const lower = m.id.toLowerCase()
    return lower.startsWith('claude') || lower.startsWith('gpt')
  })

  const dedicatedArgonGroups = summaryGroups.filter(isGroupArgon)
  const hasDedicatedArgon = dedicatedArgonGroups.length > 0
  const argonSharedWithGemini = argonEligible && !hasDedicatedArgon && (
    tier === 'ULTRA'
    || tier === 'ENTERPRISE'
    || summaryGroups.length > 0
  )

  const out: QuotaGroup[] = []

  if (summaryGroups.length > 0) {
    // 1. Standard Gemini pool (or shared Gemini + Argon pool on Ultra).
    const geminiSource = summaryGroups.filter(g => !isGroupArgon(g) && !isGroupThirdParty(g))
    const geminiBuckets = applyWeeklyExhaustionConstraint(
      geminiSource.flatMap(g => g.buckets),
      isFreeTier,
    )
    if (geminiBuckets.length > 0) {
      out.push({
        kind: 'gemini',
        name: summarizeGeminiLabel(accountModels, argonSharedWithGemini),
        description: geminiSource[0]?.description ?? '',
        buckets: geminiBuckets,
      })
    }

    // 2. Independent Argon weekly pool (e.g. Google AI Pro `gemini-argon-wtu-weekly`).
    if (argonEligible && hasDedicatedArgon) {
      const argonBuckets = dedicatedArgonGroups.flatMap(g => g.buckets)
      if (argonBuckets.length > 0) {
        out.push({
          kind: 'argon',
          name: 'Gemini 4 Argon',
          description: dedicatedArgonGroups[0]?.description || 'Independent weekly limit',
          buckets: argonBuckets,
        })
      }
    }

    // 3. Claude & GPT pool (omitted when the account has zero active 3P models).
    if (hasClaudeOrGpt || accountModels.length === 0) {
      const thirdPartySource = summaryGroups.filter(g => !isGroupArgon(g) && isGroupThirdParty(g))
      const thirdPartyBuckets = applyWeeklyExhaustionConstraint(
        thirdPartySource.flatMap(g => g.buckets),
        isFreeTier,
      )
      if (thirdPartyBuckets.length > 0) {
        out.push({
          kind: 'claude',
          name: accountModels.length > 0 ? summarizeClaudeGptLabel(accountModels) : 'Claude / GPT',
          description: thirdPartySource[0]?.description ?? '',
          buckets: thirdPartyBuckets,
        })
      }
    }

    return { groups: out, argonSharedWithGemini }
  }

  // Fallback when `retrieveUserQuotaSummary` returned no groups: synthesize from
  // `fetchAvailableModels` per-model `quotaInfo` (distinguishing <=6h vs >6h).
  const now = Date.now()
  const buildFallbackBuckets = (predicate: (id: string) => boolean, forceWeeklyOnly: boolean): QuotaBucket[] => {
    const matched = rawModels.filter(m => !m.disabled && predicate(m.id.toLowerCase()) && m.remainingFraction !== undefined)
    if (matched.length === 0) return []
    const fiveHour = matched.filter((m) => {
      if (!m.resetTime || forceWeeklyOnly) return false
      const diff = Date.parse(m.resetTime) - now
      return diff > 0 && diff <= 6 * 3600_000
    })
    const weekly = matched.filter((m) => {
      if (!m.resetTime) return forceWeeklyOnly
      const diff = Date.parse(m.resetTime) - now
      return forceWeeklyOnly || diff > 6 * 3600_000
    })
    const buckets: QuotaBucket[] = []
    if (weekly.length > 0) {
      const minW = weekly.reduce((a, b) => (b.remainingFraction! < a.remainingFraction! ? b : a))
      buckets.push({
        id: 'fallback-weekly',
        name: 'Weekly Limit Remaining',
        window: 'weekly',
        remainingFraction: minW.remainingFraction!,
        resetTime: minW.resetTime ?? '',
      })
    }
    if (!isFreeTier && !forceWeeklyOnly && fiveHour.length > 0) {
      const minH = fiveHour.reduce((a, b) => (b.remainingFraction! < a.remainingFraction! ? b : a))
      buckets.push({
        id: 'fallback-5h',
        name: 'Five Hour Limit Remaining',
        window: '5h',
        remainingFraction: minH.remainingFraction!,
        resetTime: minH.resetTime ?? '',
      })
    }
    return applyWeeklyExhaustionConstraint(buckets, isFreeTier)
  }

  const gemBuckets = buildFallbackBuckets(id => id.startsWith('gemini') && !id.includes('argon'), false)
  if (gemBuckets.length > 0) {
    out.push({
      kind: 'gemini',
      name: summarizeGeminiLabel(accountModels, argonSharedWithGemini),
      description: '',
      buckets: gemBuckets,
    })
  }
  if (argonEligible && !argonSharedWithGemini) {
    const argBuckets = buildFallbackBuckets(id => id.includes('argon'), true)
    if (argBuckets.length > 0) {
      out.push({
        kind: 'argon',
        name: 'Gemini 4 Argon',
        description: 'Independent weekly limit',
        buckets: argBuckets,
      })
    }
  }
  if (hasClaudeOrGpt) {
    const claudeBuckets = buildFallbackBuckets(id => id.startsWith('claude') || id.startsWith('gpt'), false)
    if (claudeBuckets.length > 0) {
      out.push({
        kind: 'claude',
        name: summarizeClaudeGptLabel(accountModels),
        description: '',
        buckets: claudeBuckets,
      })
    }
  }

  return { groups: out, argonSharedWithGemini }
}

async function postWithFallback(
  path: string,
  accessToken: string,
  payload: Record<string, unknown>,
  transport: CloudCodeTransport,
  unhealthyUntil: Map<string, number>,
  env?: NodeJS.ProcessEnv,
  platform?: NodeJS.Platform,
  extraHeaders?: Record<string, string>,
): Promise<CloudCodeHttpResponse> {
  const headers: Record<string, string> = {
    authorization: `Bearer ${accessToken}`,
    'content-type': 'application/json',
    'user-agent': platform !== undefined ? buildHubUserAgent(platform) : OFFICIAL_HUB_USER_AGENT,
    ...extraHeaders,
  }
  const body = JSON.stringify(payload)
  const hosts = orderedHosts(unhealthyUntil)
  let lastResponse: CloudCodeHttpResponse = { status: 0, body: undefined }
  for (const [index, host] of hosts.entries()) {
    try {
      const res = await transport(`${host}${path}`, headers, body, env)
      if (res.status >= 200 && res.status < 300) {
        markHostSuccess(unhealthyUntil, host)
        return res
      }
      // 400/401/403 is an account auth/track/entitlement result, not a host outage.
      if (res.status === 400 || res.status === 401 || res.status === 403) {
        return res
      }
      markHostFailure(unhealthyUntil, host)
      lastResponse = res
      if (index + 1 < hosts.length) continue
    } catch (error) {
      markHostFailure(unhealthyUntil, host)
      lastResponse = { status: 0, body: error instanceof Error ? error.message : String(error) }
    }
  }
  return lastResponse
}

/**
 * Raised when Cloud Code PA answers 403 `VALIDATION_REQUIRED`: Google wants the
 * account owner to confirm the account in a browser before it serves again.
 */
export class VerificationRequiredError extends Error {
  readonly code = 'VALIDATION_REQUIRED'
  /**
   * @param message - upstream message, e.g. "Verify your account to continue."
   * @param verificationUrl - browser link that clears the check, when upstream gave one.
   */
  constructor(message: string, readonly verificationUrl?: string) {
    super(message)
    this.name = 'VerificationRequiredError'
  }
}

/**
 * Raised when Cloud Code PA answers 403 for a Terms of Service suspension.
 */
export class TosSuspendedError extends Error {
  readonly code = 'TOS_SUSPENDED'
  /**
   * @param message - upstream ToS suspension message.
   * @param appealUrl - appeal form link when present or the official default.
   */
  constructor(message: string, readonly appealUrl: string = DEFAULT_TOS_APPEAL_URL) {
    super(message)
    this.name = 'TosSuspendedError'
  }
}

/**
 * Whether raw text looks like Google's account-verification demand.
 * @param text - error or response text.
 * @returns true when account verification is required.
 */
export function isVerificationText(text: string): boolean {
  return /VALIDATION_REQUIRED|verify your account|not eligible for antigravity/i.test(text)
}

/**
 * Whether raw text looks like a Google Terms of Service suspension.
 * @param text - error or response text.
 * @returns true when the account is suspended for ToS violations.
 */
export function isTosSuspensionText(text: string): boolean {
  return /violation of terms of service|disabled in this account.*terms of service|submit an appeal to continue using this product/i.test(text)
}

/**
 * Read a Cloud Code 403 body for Google's account-verification demand.
 * @param body - parsed JSON body or raw text.
 * @returns the message and link, or undefined when the body is not a verification demand.
 */
export function parseVerificationRequired(body: unknown): { message: string; verificationUrl?: string } | undefined {
  let data: unknown = body
  if (typeof body === 'string') {
    try {
      data = JSON.parse(body)
    } catch {
      if (!isVerificationText(body)) return undefined
      const link = /https:\/\/accounts\.google\.com\/[^\s"'<>\\]+/.exec(body)
      return { message: 'Verify your account to continue.', ...(link ? { verificationUrl: link[0] } : {}) }
    }
  }
  const record = asRecord(data)
  const error = asRecord(record?.error) ?? record
  const details = Array.isArray(error?.details) ? error.details as Array<Record<string, unknown>> : []
  const info = details.find(d => d !== null && typeof d === 'object' && d.reason === 'VALIDATION_REQUIRED')
  const helpUrl = details
    .flatMap(d => (Array.isArray(d?.links) ? d.links as Array<{ url?: unknown }> : []))
    .map(l => l?.url)
    .find((u): u is string => typeof u === 'string' && /^https:\/\/accounts\.google\.com\//.test(u))
  const errMsg = typeof error?.message === 'string' ? error.message : ''
  if (info === undefined && !isVerificationText(errMsg)) return undefined
  const meta = asRecord(info?.metadata)
  const validationUrl = meta?.validation_url
  const url = typeof validationUrl === 'string' && /^https:\/\//.test(validationUrl) ? validationUrl : helpUrl
  const message = typeof meta?.validation_error_message === 'string' && meta.validation_error_message.length > 0
    ? meta.validation_error_message
    : (errMsg.length > 0 ? errMsg : 'Verify your account to continue.')
  return { message, ...(url !== undefined ? { verificationUrl: url } : {}) }
}

/**
 * Read a Cloud Code 403 body for a Terms-of-Service account suspension.
 * @param body - parsed JSON body or raw text.
 * @returns the message and appeal link, or undefined when not a ToS suspension.
 */
export function parseTosSuspended(body: unknown): { message: string; appealUrl: string } | undefined {
  const raw = typeof body === 'string' ? body : JSON.stringify(body ?? '')
  if (!isTosSuspensionText(raw)) return undefined
  let message = 'This service has been disabled in this account for violation of Terms of Service.'
  let appealUrl = DEFAULT_TOS_APPEAL_URL
  const record = typeof body === 'string'
    ? (() => { try { return asRecord(JSON.parse(body)) } catch { return undefined } })()
    : asRecord(body)
  const error = asRecord(record?.error) ?? record
  if (typeof error?.message === 'string' && error.message.trim().length > 0) {
    message = error.message.trim()
  }
  const details = Array.isArray(error?.details) ? error.details as Array<Record<string, unknown>> : []
  for (const d of details) {
    const meta = asRecord(d?.metadata)
    if (typeof meta?.appeal_url === 'string' && /^https:\/\//.test(meta.appeal_url)) {
      appealUrl = meta.appeal_url
      break
    }
    if (Array.isArray(d?.links)) {
      for (const link of d.links as Array<{ url?: unknown }>) {
        if (typeof link?.url === 'string' && /^https:\/\/(?:forms\.gle|docs\.google\.com\/forms)\//.test(link.url)) {
          appealUrl = link.url
          break
        }
      }
    }
  }
  return { message, appealUrl }
}

/**
 * Whether upstream rejected the request because the account's billing track
 * (consumer vs. legacy/GCP) did not match the credential's login channel.
 * A `VALIDATION_REQUIRED` demand or ToS suspension is never a track mismatch.
 * @param res - upstream HTTP response.
 * @returns true when retrying with the opposite `x-aicode-account-track` may succeed.
 */
export function isTrackMismatchError(res: CloudCodeHttpResponse): boolean {
  if (res.status !== 403 && res.status !== 400) return false
  if (parseVerificationRequired(res.body) !== undefined) return false
  if (parseTosSuspended(res.body) !== undefined) return false
  const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '')
  return /\b(?:GOOGLE_TOS_NOT_SUPPORTED_BY_CLIENT|UNSUPPORTED_CLIENT|SUBSCRIPTION_REQUIRED|PERMISSION_DENIED)\b/i.test(text)
}

function trackHeaders(enabled: boolean): Record<string, string> | undefined {
  return enabled ? { 'x-aicode-account-track': 'consumer' } : undefined
}

/**
 * Inspect one Antigravity account directly against Cloud Code PA (`loadCodeAssist`,
 * `retrieveUserQuotaSummary`, `fetchAvailableModels`).
 * @param options - account layout, environment, command runner, and optional transport override.
 * @returns structured inspection, or undefined when no OAuth token is stored locally.
 * @throws when the stored token is rejected or all upstream endpoints fail.
 */
export async function inspectCloudCodeAccount(options: {
  layout: AccountLayout
  env?: NodeJS.ProcessEnv
  runCommand: CommandRunner
  transport?: CloudCodeTransport
  platform?: NodeJS.Platform
  credentialOptions?: ReadCredentialOptions
  unhealthyHosts?: Map<string, number>
}): Promise<CloudCodeInspection | undefined> {
  const cred = await readAccountOAuthCredential(
    options.layout,
    options.runCommand,
    options.platform,
    options.credentialOptions,
  )
  if (cred === undefined) return undefined

  const unhealthyHosts = options.unhealthyHosts ?? new Map<string, number>()
  const transport = options.transport ?? createCloudCodeTransport(options.runCommand)
  const credChannel: LoginChannel = cred.unified === true ? 'unified' : 'legacy'
  let accessToken = cred.accessToken
  let lastRefreshOutcome: RefreshOutcome | undefined
  let refreshedInCall = false
  const needsRefresh = accessToken.length === 0
    || (cred.expiryMs !== undefined && cred.expiryMs <= Date.now() + TOKEN_REFRESH_SKEW_MS)
  if (needsRefresh && cred.refreshToken !== undefined) {
    refreshedInCall = true
    lastRefreshOutcome = await refreshAccessToken(cred.refreshToken, transport, options.env, cred.unified === true)
    if (lastRefreshOutcome.token !== undefined) {
      accessToken = lastRefreshOutcome.token.accessToken
      persistRefreshedCredentialFile(options.layout.appDir, lastRefreshOutcome.token, options.layout, credChannel)
    }
  }
  if (accessToken.length === 0) {
    if (lastRefreshOutcome?.invalidGrant) {
      throw new AuthRejectedError(`Antigravity OAuth token expired or revoked (${lastRefreshOutcome.authRejectedCode ?? 'invalid_grant'})`)
    }
    return undefined
  }

  let useConsumerTrack = cred.unified === true && cred.isGcpTos !== true
  let loadRes = await postWithFallback(
    '/v1internal:loadCodeAssist',
    accessToken,
    { metadata: { ideType: 'ANTIGRAVITY' } },
    transport,
    unhealthyHosts,
    options.env,
    options.platform,
    trackHeaders(useConsumerTrack),
  )
  // Retry once on 401 if a refresh token is available and we haven't already refreshed in this call.
  if (loadRes.status === 401 && !refreshedInCall && cred.refreshToken !== undefined) {
    refreshedInCall = true
    lastRefreshOutcome = await refreshAccessToken(cred.refreshToken, transport, options.env, cred.unified === true)
    if (lastRefreshOutcome.token !== undefined) {
      accessToken = lastRefreshOutcome.token.accessToken
      persistRefreshedCredentialFile(options.layout.appDir, lastRefreshOutcome.token, options.layout, credChannel)
      loadRes = await postWithFallback(
        '/v1internal:loadCodeAssist',
        accessToken,
        { metadata: { ideType: 'ANTIGRAVITY' } },
        transport,
        unhealthyHosts,
        options.env,
        options.platform,
        trackHeaders(useConsumerTrack),
      )
    }
  }
  if (loadRes.status === 401) {
    if (lastRefreshOutcome?.networkError !== undefined && !lastRefreshOutcome.invalidGrant) {
      throw new Error(`OAuth token refresh network error (token may still be valid): ${lastRefreshOutcome.networkError}`)
    }
    const detail = lastRefreshOutcome?.authRejectedCode !== undefined
      ? `Antigravity OAuth token expired or revoked (HTTP 401; ${lastRefreshOutcome.authRejectedCode})`
      : 'Antigravity OAuth token expired or revoked (HTTP 401)'
    if (lastRefreshOutcome?.invalidGrant) throw new AuthRejectedError(detail)
    throw new Error(detail)
  }
  // Single track flip retry when Unified consumer vs. GCP/legacy track disagrees.
  if (isTrackMismatchError(loadRes)) {
    const flipped = !useConsumerTrack
    const retried = await postWithFallback(
      '/v1internal:loadCodeAssist',
      accessToken,
      { metadata: { ideType: 'ANTIGRAVITY' } },
      transport,
      unhealthyHosts,
      options.env,
      options.platform,
      trackHeaders(flipped),
    )
    if (retried.status >= 200 && retried.status < 300) {
      useConsumerTrack = flipped
      loadRes = retried
    }
  }
  if (loadRes.status === 403) {
    const verification = parseVerificationRequired(loadRes.body)
    if (verification !== undefined) throw new VerificationRequiredError(verification.message, verification.verificationUrl)
    const tos = parseTosSuspended(loadRes.body)
    if (tos !== undefined) throw new TosSuspendedError(tos.message, tos.appealUrl)
  }

  const tierInfo: { projectId?: string; subscriptionTier?: SubscriptionTier; subscriptionName?: string } = loadRes.status >= 200 && loadRes.status < 300
    ? parseLoadCodeAssist(loadRes.body)
    : {}

  const projectPayload: Record<string, unknown> = tierInfo.projectId !== undefined
    ? { project: tierInfo.projectId }
    : {}
  const activeTrack = trackHeaders(useConsumerTrack)

  const [summaryRes, modelsRes] = await Promise.all([
    postWithFallback('/v1internal:retrieveUserQuotaSummary', accessToken, projectPayload, transport, unhealthyHosts, options.env, options.platform, activeTrack),
    postWithFallback('/v1internal:fetchAvailableModels', accessToken, projectPayload, transport, unhealthyHosts, options.env, options.platform, activeTrack),
  ])

  // Check every 403 for verification or ToS suspension before judging the account fine.
  for (const res of [loadRes, summaryRes, modelsRes]) {
    if (res.status !== 403) continue
    const verification = parseVerificationRequired(res.body)
    if (verification !== undefined) throw new VerificationRequiredError(verification.message, verification.verificationUrl)
    const tos = parseTosSuspended(res.body)
    if (tos !== undefined) throw new TosSuspendedError(tos.message, tos.appealUrl)
  }

  if (modelsRes.status === 403) {
    throw new Error(`Account forbidden (HTTP 403): ${typeof modelsRes.body === 'string' ? modelsRes.body : JSON.stringify(modelsRes.body)}`)
  }
  if ((summaryRes.status < 200 || summaryRes.status >= 300) && (modelsRes.status < 200 || modelsRes.status >= 300)) {
    throw new Error(`Cloud Code quota endpoints failed (summary HTTP ${String(summaryRes.status)}, models HTTP ${String(modelsRes.status)})`)
  }

  const summaryGroups = summaryRes.status >= 200 && summaryRes.status < 300
    ? parseQuotaSummaryGroups(summaryRes.body)
    : []

  const derived = modelsRes.status >= 200 && modelsRes.status < 300
    ? deriveAccountModels(modelsRes.body, summaryGroups, tierInfo.subscriptionTier)
    : {
      models: [] as CatalogModel[],
      effortsByModel: {} as Record<string, Effort[]>,
      maxTokensByModel: {} as Record<string, number>,
      disabledModels: [] as string[],
      rawModels: [] as RawModelEntry[],
      argonEligible: checkArgonEligibility(summaryGroups, [], tierInfo.subscriptionTier),
    }

  const normalized = normalizeCloudCodeQuotaGroups(
    summaryGroups,
    derived.models,
    derived.rawModels,
    tierInfo.subscriptionTier,
    derived.argonEligible,
  )

  const rawModelIds = derived.rawModels
    .filter(m => !m.disabled && isCompliantAgentModel(m.id) && (!/argon/i.test(m.id) || derived.argonEligible))
    .map(m => m.id)

  return {
    ...(cred.email !== undefined ? { email: cred.email } : {}),
    ...(tierInfo.projectId !== undefined ? { projectId: tierInfo.projectId } : {}),
    consumerTrack: useConsumerTrack,
    ...(tierInfo.subscriptionTier !== undefined ? { subscriptionTier: tierInfo.subscriptionTier } : {}),
    ...(tierInfo.subscriptionName !== undefined ? { subscriptionName: tierInfo.subscriptionName } : {}),
    groups: normalized.groups,
    models: derived.models,
    rawModelIds,
    effortsByModel: derived.effortsByModel,
    maxTokensByModel: derived.maxTokensByModel,
    disabledModels: derived.disabledModels,
    argonSharedWithGemini: normalized.argonSharedWithGemini,
  }
}

/** Result of one minimal Cloud Code PA warmup ping. */
export interface CloudCodeWarmupPingResult {
  ok: boolean
  status: number
  durationMs: number
  retired?: boolean
  forbidden?: boolean
  error?: string
}

/** Options for sending one direct warmup ping via Cloud Code PA. */
export interface CloudCodeWarmupPingOptions {
  layout: AccountLayout
  model: string
  projectId?: string
  consumerTrack?: boolean
  env?: NodeJS.ProcessEnv
  runCommand: CommandRunner
  transport?: CloudCodeTransport
  platform?: NodeJS.Platform
  credentialOptions?: ReadCredentialOptions
  unhealthyHosts?: Map<string, number>
}

const DEFAULT_WARMUP_PROJECT = 'aicode-consumers'
const PLACEHOLDER_PROJECTS = new Set(['aicode-consumers', 'test-project', 'project-id'])

function isCustomGcpProject(project: string): boolean {
  return project.length > 0 && !PLACEHOLDER_PROJECTS.has(project)
}

/** Detect upstream 2xx payloads that actually report a retired or unavailable model. */
export function isRetiredModelResponse(body: unknown): boolean {
  const text = typeof body === 'string' ? body : JSON.stringify(body ?? '')
  return /no longer available|is not available|is retired|Please switch to/i.test(text)
}

function isGenerationConfigBudgetError(res: CloudCodeHttpResponse): boolean {
  if (res.status !== 400) return false
  const text = typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? '')
  return /maxOutputTokens|max_output_tokens|thinking|budget/i.test(text)
}

function formatWarmupErrorBody(body: unknown, status: number): string {
  const raw = typeof body === 'string'
    ? body
    : (() => {
        const rec = asRecord(body)
        const err = asRecord(rec?.error)
        if (typeof err?.message === 'string' && err.message.trim().length > 0) return err.message.trim()
        try { return JSON.stringify(body ?? '') } catch { return '' }
      })()
  const safe = redactSecrets(raw).replace(/\s+/g, ' ').trim()
  if (safe.length === 0) return `HTTP ${String(status)}`
  const clipped = safe.length > 220 ? `${safe.slice(0, 219)}…` : safe
  return `HTTP ${String(status)}: ${clipped}`
}

/**
 * Build a minimal, official-shaped `v1internal` generateContent envelope in the
 * exact field order expected by Cloud Code PA (`project`, `requestId`,
 * `request`, `model`, `userAgent`, optional `enabledCreditTypes`).
 */
export function buildWarmupRequestEnvelope(
  model: string,
  projectId?: string,
  options?: { omitMaxOutputTokens?: boolean },
): { envelope: Record<string, unknown>; project: string } {
  const project = projectId !== undefined && projectId.trim().length > 0
    ? projectId.trim()
    : DEFAULT_WARMUP_PROJECT
  const now = Date.now()
  const sessionId = `warmup_${String(now)}_${randomBytes(4).toString('hex')}`
  const convHash = createHash('sha256').update(sessionId).digest('hex').slice(0, 16)
  const trajectory = randomBytes(4).toString('hex')
  const requestId = `agent/${convHash}/${String(now)}/${trajectory}/1`
  const lower = model.toLowerCase()
  const isClaude = lower.includes('claude')
  const isImage = lower.includes('image') || lower.includes('imagen')
  const isThinking = lower.includes('thinking')

  const generationConfig: Record<string, unknown> = isImage
    ? { maxOutputTokens: 10, temperature: 0, responseModalities: ['TEXT'] }
    : (options?.omitMaxOutputTokens === true || isThinking)
      ? { temperature: 0 }
      : isClaude
        ? { maxOutputTokens: 1, temperature: 0 }
        : { maxOutputTokens: 8, temperature: 0 }

  const innerRequest: Record<string, unknown> = {
    contents: [{ role: 'user', parts: [{ text: isClaude ? 'ping' : 'Say hi' }] }],
    generationConfig,
    sessionId,
  }

  const envelope: Record<string, unknown> = {
    project,
    requestId,
    request: innerRequest,
    model,
    userAgent: 'antigravity',
  }
  if (isCustomGcpProject(project)) {
    envelope.enabledCreditTypes = ['GOOGLE_ONE_AI']
  }
  return { envelope, project }
}

function warmupHeaders(model: string, project: string, consumer: boolean): Record<string, string> {
  const out: Record<string, string> = {}
  if (consumer) out['x-aicode-account-track'] = 'consumer'
  if (/claude/i.test(model) && isCustomGcpProject(project)) {
    out['x-goog-user-project'] = project
  }
  return out
}

/**
 * Send one ultra-lightweight (~1 output token) warmup ping directly to Cloud
 * Code PA to start an untouched 7-day weekly quota countdown without spawning
 * an ACP session.
 * @throws {VerificationRequiredError} when Google demands browser verification.
 * @throws {TosSuspendedError} when the account is ToS-suspended.
 * @throws {AuthRejectedError} when OAuth renewal was permanently rejected.
 */
export async function pingCloudCodeWarmup(options: CloudCodeWarmupPingOptions): Promise<CloudCodeWarmupPingResult> {
  const startedAt = Date.now()
  const cred = await readAccountOAuthCredential(
    options.layout,
    options.runCommand,
    options.platform,
    options.credentialOptions,
  )
  if (cred === undefined) {
    return { ok: false, status: 401, durationMs: Date.now() - startedAt, error: 'Account is not signed in.' }
  }

  const unhealthyHosts = options.unhealthyHosts ?? new Map<string, number>()
  const transport = options.transport ?? createCloudCodeTransport(options.runCommand)
  const credChannel: LoginChannel = cred.unified === true ? 'unified' : 'legacy'
  let accessToken = cred.accessToken
  let refreshedInCall = false
  let lastRefreshOutcome: RefreshOutcome | undefined
  const needsRefresh = accessToken.length === 0
    || (cred.expiryMs !== undefined && cred.expiryMs <= Date.now() + TOKEN_REFRESH_SKEW_MS)
  if (needsRefresh && cred.refreshToken !== undefined) {
    refreshedInCall = true
    lastRefreshOutcome = await refreshAccessToken(cred.refreshToken, transport, options.env, cred.unified === true)
    if (lastRefreshOutcome.token !== undefined) {
      accessToken = lastRefreshOutcome.token.accessToken
      persistRefreshedCredentialFile(options.layout.appDir, lastRefreshOutcome.token, options.layout, credChannel)
    }
  }
  if (accessToken.length === 0) {
    if (lastRefreshOutcome?.invalidGrant) {
      throw new AuthRejectedError(`Antigravity OAuth token expired or revoked (${lastRefreshOutcome.authRejectedCode ?? 'invalid_grant'})`)
    }
    return { ok: false, status: 401, durationMs: Date.now() - startedAt, error: 'OAuth access token unavailable.' }
  }

  let useConsumerTrack = options.consumerTrack !== undefined
    ? options.consumerTrack
    : (cred.unified === true && cred.isGcpTos !== true)
  let projectId = options.projectId?.trim() || undefined

  if (projectId === undefined) {
    let loadRes = await postWithFallback(
      '/v1internal:loadCodeAssist',
      accessToken,
      { metadata: { ideType: 'ANTIGRAVITY' } },
      transport,
      unhealthyHosts,
      options.env,
      options.platform,
      trackHeaders(useConsumerTrack),
    )
    if (loadRes.status === 401 && !refreshedInCall && cred.refreshToken !== undefined) {
      refreshedInCall = true
      lastRefreshOutcome = await refreshAccessToken(cred.refreshToken, transport, options.env, cred.unified === true)
      if (lastRefreshOutcome.token !== undefined) {
        accessToken = lastRefreshOutcome.token.accessToken
        persistRefreshedCredentialFile(options.layout.appDir, lastRefreshOutcome.token, options.layout, credChannel)
        loadRes = await postWithFallback(
          '/v1internal:loadCodeAssist',
          accessToken,
          { metadata: { ideType: 'ANTIGRAVITY' } },
          transport,
          unhealthyHosts,
          options.env,
          options.platform,
          trackHeaders(useConsumerTrack),
        )
      } else if (lastRefreshOutcome.invalidGrant) {
        throw new AuthRejectedError(`Antigravity OAuth token expired or revoked (${lastRefreshOutcome.authRejectedCode ?? 'invalid_grant'})`)
      }
    }
    if (isTrackMismatchError(loadRes)) {
      const flipped = !useConsumerTrack
      const retriedLoad = await postWithFallback(
        '/v1internal:loadCodeAssist',
        accessToken,
        { metadata: { ideType: 'ANTIGRAVITY' } },
        transport,
        unhealthyHosts,
        options.env,
        options.platform,
        trackHeaders(flipped),
      )
      if (retriedLoad.status >= 200 && retriedLoad.status < 300) {
        useConsumerTrack = flipped
        loadRes = retriedLoad
      }
    }
    if (loadRes.status === 403) {
      const verification = parseVerificationRequired(loadRes.body)
      if (verification !== undefined) throw new VerificationRequiredError(verification.message, verification.verificationUrl)
      const tos = parseTosSuspended(loadRes.body)
      if (tos !== undefined) throw new TosSuspendedError(tos.message, tos.appealUrl)
    }
    if (loadRes.status >= 200 && loadRes.status < 300) {
      const tierInfo = parseLoadCodeAssist(loadRes.body)
      if (tierInfo.projectId !== undefined) projectId = tierInfo.projectId
      if (tierInfo.subscriptionTier === 'ENTERPRISE') useConsumerTrack = false
    }
  }

  const preferNonStream = /flash-lite|2\.5-pro/i.test(options.model)
  const primaryPath = preferNonStream ? '/v1internal:generateContent' : '/v1internal:streamGenerateContent?alt=sse'

  const sendOnce = async (path: string, consumer: boolean, omitMaxOutputTokens = false): Promise<CloudCodeHttpResponse> => {
    const { envelope, project } = buildWarmupRequestEnvelope(options.model, projectId, { omitMaxOutputTokens })
    const headers = warmupHeaders(options.model, project, consumer)
    return postWithFallback(path, accessToken, envelope, transport, unhealthyHosts, options.env, options.platform, headers)
  }

  let res = await sendOnce(primaryPath, useConsumerTrack)

  if (res.status === 401 && !refreshedInCall && cred.refreshToken !== undefined) {
    refreshedInCall = true
    lastRefreshOutcome = await refreshAccessToken(cred.refreshToken, transport, options.env, cred.unified === true)
    if (lastRefreshOutcome.token !== undefined) {
      accessToken = lastRefreshOutcome.token.accessToken
      persistRefreshedCredentialFile(options.layout.appDir, lastRefreshOutcome.token, options.layout, credChannel)
      res = await sendOnce(primaryPath, useConsumerTrack)
    } else if (lastRefreshOutcome.invalidGrant) {
      throw new AuthRejectedError(`Antigravity OAuth token expired or revoked (${lastRefreshOutcome.authRejectedCode ?? 'invalid_grant'})`)
    }
  }

  if (isTrackMismatchError(res)) {
    const flipped = !useConsumerTrack
    const retried = await sendOnce(primaryPath, flipped)
    if (retried.status >= 200 && retried.status < 300) {
      useConsumerTrack = flipped
      res = retried
    }
  }

  if (isGenerationConfigBudgetError(res)) {
    res = await sendOnce(primaryPath, useConsumerTrack, true)
  }

  if (!preferNonStream && (res.status === 0 || res.status === 404 || res.status >= 500)) {
    const fallbackRes = await sendOnce('/v1internal:generateContent', useConsumerTrack)
    if (fallbackRes.status >= 200 && fallbackRes.status < 300) {
      res = fallbackRes
    } else if (res.status === 0) {
      res = fallbackRes
    }
  }

  const durationMs = Date.now() - startedAt
  if (res.status === 403) {
    const verification = parseVerificationRequired(res.body)
    if (verification !== undefined) throw new VerificationRequiredError(verification.message, verification.verificationUrl)
    const tos = parseTosSuspended(res.body)
    if (tos !== undefined) throw new TosSuspendedError(tos.message, tos.appealUrl)
    return {
      ok: false,
      status: 403,
      durationMs,
      forbidden: true,
      error: formatWarmupErrorBody(res.body, 403),
    }
  }
  if (res.status >= 200 && res.status < 300) {
    if (isRetiredModelResponse(res.body)) {
      return {
        ok: false,
        status: res.status,
        durationMs,
        retired: true,
        error: `Model "${options.model}" is retired or unavailable.`,
      }
    }
    return { ok: true, status: res.status, durationMs }
  }
  return {
    ok: false,
    status: res.status,
    durationMs,
    error: formatWarmupErrorBody(res.body, res.status),
  }
}
