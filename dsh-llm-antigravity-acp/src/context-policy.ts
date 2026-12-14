/** Capacity of a whole trajectory and capacity of one ACP user input are independent. */
import { existsSync, readFileSync, statSync } from 'node:fs'
import { atomicWriteJson } from './account-health.ts'
import type { Config } from './config.ts'
import { LOCKED_REPLAY_BUDGET_BYTES, UNLOCKED_REPLAY_BUDGET_BYTES } from './history.ts'
import type { PreflightResult } from './preflight.ts'

export interface ContextPolicy {
  mode: 'standard' | 'verified' | 'unverified'
  replayBytes: number
  version?: string
  observedWindow?: number
  /** Display scope. A cold estimate is not a measurement. */
  model?: string
  accountId?: string
  windowSource?: 'estimate' | 'bill' | 'cache'
}

export interface RunningBuild extends ContextPolicy {
  /** Exact identity, never inferred from the currently selected account. */
  id: string
  signature: string
  binary: string
}

/** Only a positive exact-build profile may expand a single input. A successful
 * legacy check is not a long-input test. Missing/mismatched handshakes fail small. */
export function runningBuild(
  preflight: PreflightResult, signature: string, sha256: string | undefined,
  initialize: Record<string, unknown> | undefined, profiles: Config['verifiedReplayProfiles'] = [],
): RunningBuild {
  const normalize = (text: unknown) => typeof text === 'string'
    ? /^(?:(?:antigravity(?:\s+cli)?|agy)\s+)?v?(\d+\.\d+\.\d+)$/i.exec(text.trim())?.[1] : undefined
  const cli = normalize(preflight.version)
  const server = normalize((initialize?.agentInfo as { version?: unknown } | undefined)?.version)
  const matched = cli !== undefined && server === cli && sha256 !== undefined && /^[a-f0-9]{64}$/.test(sha256)
  const profile = matched ? profiles.find(p => p.version === cli && typeof p.sha256 === 'string' && p.sha256.toLowerCase() === sha256
    && Number.isSafeInteger(p.maxInputBytes) && p.maxInputBytes > LOCKED_REPLAY_BUDGET_BYTES
    && p.maxInputBytes <= UNLOCKED_REPLAY_BUDGET_BYTES) : undefined
  return {
    id: `${cli ?? '?'}:${server ?? '?'}:${sha256 ?? signature}`,
    binary: preflight.binary, signature, version: server ?? cli ?? 'unknown',
    mode: profile ? 'verified' : matched && preflight.unlock.status !== 'unknown' ? 'standard' : 'unverified',
    replayBytes: profile?.maxInputBytes ?? LOCKED_REPLAY_BUDGET_BYTES,
  }
}

export function binarySignature(binary: string): string | undefined {
  try {
    const st = statSync(binary, { bigint: true })
    return st.isFile() ? `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}` : undefined
  } catch { return undefined }
}

export type ContextReason = 'budget' | 'history-media' | 'internal' | 'too-large' | 'incomplete-summary' | 'context-loss'
  | 'no-usage' | 'version-change' | 'checkpoint' | 'observed-window' | 'resume' | 'rebuild' | 'changed' | 'unverified' | 'build-mismatch' | 'missing-proof'
export interface ContextNotice {
  kind: 'replay' | 'checkpoint' | 'blocked' | 'version' | 'transport' | 'capacity'
  at: string
  reason: ContextReason
  version?: string
  fromTokens?: number
  toTokens?: number
  droppedMessages?: number
  budgetBytes?: number
  omittedHistoryImages?: number
  truncatedToolResults?: number
  reducedNotices?: number
  count?: number
}

const validKinds = new Set(['replay', 'checkpoint', 'blocked', 'version', 'transport', 'capacity'])
const validReasons = new Set(['budget', 'history-media', 'internal', 'too-large', 'incomplete-summary', 'context-loss',
  'no-usage', 'version-change', 'checkpoint', 'observed-window', 'resume', 'rebuild', 'changed', 'unverified', 'build-mismatch', 'missing-proof'])

function cleanNotice(value: unknown): ContextNotice | undefined {
  if (!value || typeof value !== 'object') return undefined
  const v = value as ContextNotice
  if (!validKinds.has(v.kind) || !validReasons.has(v.reason) || typeof v.at !== 'string' || !Number.isFinite(Date.parse(v.at))) return undefined
  const out: ContextNotice = { kind: v.kind, at: new Date(v.at).toISOString(), reason: v.reason }
  if (typeof v.version === 'string' && /^\d+\.\d+\.\d+$/.test(v.version)) out.version = v.version
  for (const k of ['fromTokens', 'toTokens', 'droppedMessages', 'budgetBytes', 'omittedHistoryImages', 'truncatedToolResults', 'reducedNotices', 'count'] as const) {
    const n = v[k]
    if (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0) out[k] = n
  }
  return out
}

/** Independent of the resumable bindings: switching accounts or evicting the worker
 * must not erase the warning. Never persist text, attachments, tool arguments or credentials. */
export class ContextJournal {
  private readonly records = new Map<string, ContextNotice[]>()
  constructor(private readonly path: string) {
    try {
      if (!existsSync(path) || statSync(path).size > 1024 * 1024) return
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
      for (const [id, entries] of Object.entries(raw).slice(-128)) {
        if (!Array.isArray(entries) || !id || id.length > 512) continue
        const notices = entries.slice(-8).map(cleanNotice).filter((n): n is ContextNotice => n !== undefined)
        if (notices.length) this.records.set(id, notices)
      }
    } catch { /* Diagnostic cache only. */ }
  }

  add(id: string | undefined, entry: Omit<ContextNotice, 'at'>): void {
    if (!id || id.length > 512) return
    const notice = cleanNotice({ ...entry, at: new Date().toISOString() })
    if (!notice) return
    const history = this.records.get(id) ?? []
    this.records.delete(id)
    this.records.set(id, [...history.slice(-7), notice])
    if (this.records.size > 128) this.records.delete(this.records.keys().next().value as string)
    atomicWriteJson(this.path, Object.fromEntries(this.records))
  }

  hasVersion(id: string | undefined, version: string | undefined): boolean {
    return !id || !!this.records.get(id)?.some(n => n.reason === 'unverified' && n.version === version)
  }

  snapshot(): Record<string, ContextNotice[]> {
    return Object.fromEntries([...this.records].map(([key, entries]) => [key, entries.map(n => ({ ...n }))]))
  }
}

/** Evidence of a cliff, not a proof of what the model read. Only compare previous
 * usage on the SAME trajectory; legitimate rebuilds/DSH summaries reset this anchor. */
export function contextLoss(previous: number, textBytes: number, actual: number, estimate?: number): boolean {
  if (actual <= 0) return false
  if (previous >= 100_000 && previous - actual >= 64_000 && actual < previous * 0.5) return true
  // A single very large input flatlining around a 64K serializer ceiling. Require
  // an implausible byte ratio AND an implausibly small local estimate when present.
  return textBytes > LOCKED_REPLAY_BUDGET_BYTES && actual * 7 < textBytes
    && (estimate === undefined || estimate * 6 < textBytes)
}
