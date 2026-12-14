/**
 * Local-first, read-only token usage analytics and equivalent API cost engine
 * for Google Antigravity (`agy`) accounts.
 *
 * Reads only local SQLite conversation stores (`<appDir>/conversations/*.db`
 * and optional standalone `~/.gemini/antigravity-cli/conversations/*.db`) via
 * Node's built-in `node:sqlite` in strict `{ readOnly: true }` mode, decodes
 * `steps.metadata` Protobuf billing counters (`f1` timestamp, `f9` usage stats),
 * auto-learns unknown model enums from lightweight `gen_metadata` rows, and
 * persists an incremental per-file summary ledger (`usage-ledger.json`) so
 * repeat queries stay sub-millisecond and historical totals survive `.db`
 * cleanup. Zero network requests and zero OAuth credential access.
 * @module dsh-llm-antigravity-acp/usage-stats
 */

import { randomBytes } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { createRequire } from 'node:module'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'

/** Supported time ranges for usage analytics queries. */
export type UsageRange = 'today' | 'week' | 'month' | '30d' | 'all'

/** Grouping granularity for model breakdown rows. */
export type UsageGroupBy = 'family' | 'variant'

/** Semantic palette key shared between backend aggregation and client charts. */
export type ModelColorGroup =
  | 'neon'
  | 'hydrogen'
  | 'argon'
  | 'carbon'
  | 'orchestrator'
  | 'flash'
  | 'claude'
  | 'gpt'
  | 'other'

/** Input descriptor for one configured account's local conversation stores. */
export interface UsageAccountSource {
  accountId: string
  label: string
  email?: string
  system: boolean
  appDir: string
  geminiDir: string
  homeDir: string
}

/** Query parameters accepted by `UsageLedgerStore.query` and the `usageStats` RPC. */
export interface UsageStatsRequest {
  /** `'all'` (default) or a specific configured account id. */
  accountId?: string
  /** Defaults to `'week'`; `'all'` includes the entire persisted history, with no date cutoff. */
  range?: UsageRange
  /** `'family'` collapses effort tiers; `'variant'` splits XHigh/High/Medium/Low. */
  groupBy?: UsageGroupBy
  /** Include standalone `~/.gemini/antigravity-cli/conversations` in `default`/`all`. */
  includeStandaloneCli?: boolean
  /** Force a fresh filesystem scan even inside the short in-memory debounce window. */
  force?: boolean
}

/** Core five-dimensional token counters plus equivalent API cost estimates. */
export interface UsageCounters {
  calls: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  thoughtTokens: number
  textOutTokens: number
  totalTokens: number
  /** `cacheReadTokens / (inputTokens + cacheReadTokens + cacheWriteTokens)` in `[0, 1]`. */
  cacheHitRate: number
  /** Equivalent public API list price estimate in USD (reference only; not subscription billing). */
  estimatedUsd: number
  /** Estimated USD saved by prompt caching compared to uncached input pricing. */
  cacheSavingsUsd: number
}

/** Per-model (or per-variant) aggregated breakdown row. */
export interface UsageModelBreakdown extends UsageCounters {
  key: string
  familyId: string
  /** Collapsed family label (e.g. `Gemini 4 Neon`), even when `name` is a variant label. */
  familyName: string
  name: string
  colorGroup: ModelColorGroup
  /** Share of the active view's total tokens in `[0, 1]`. */
  share: number
}

/** One model family's contribution inside a timeline period. */
export interface UsageDailySegment {
  familyId: string
  name: string
  colorGroup: ModelColorGroup
  totalTokens: number
  estimatedUsd: number
}

interface ChartPeriod {
  /** Inclusive local calendar start in YYYY-MM-DD format. */
  day: string
  /** Inclusive end for a grouped all-history period; omitted for daily views. */
  endDay?: string
  label: string
}

/** One calendar day or grouped all-history period in the chart timeline. */
export interface UsageDailyPoint extends UsageCounters, ChartPeriod {
  isToday: boolean
  isFuture: boolean
  inRange: boolean
  segments: UsageDailySegment[]
}

/** Per-account totals over the selected time range for switcher badges and comparison. */
export interface UsageAccountSummary extends UsageCounters {
  accountId: string
  label: string
  email?: string
  system: boolean
  share: number
}

/** Complete analytics snapshot returned to the Web UI. */
export interface UsageStatsSnapshot {
  status: 'ok' | 'error'
  error?: string
  updatedAt: string
  range: UsageRange
  rangeLabel: string
  accountId: string
  groupBy: UsageGroupBy
  includeStandaloneCli: boolean
  hasStandaloneCli: boolean
  totals: UsageCounters
  models: UsageModelBreakdown[]
  daily: UsageDailyPoint[]
  accounts: UsageAccountSummary[]
  scannedFiles: number
  cachedFiles: number
  elapsedMs: number
}

/** Public list API pricing rates in USD per 1,000,000 tokens. */
export interface ModelPricingRate {
  inputPerM: number
  cacheReadPerM: number
  cacheWritePerM: number
  outputPerM: number
}

interface KnownModelEnumEntry {
  modelId: string
  displayName: string
}

interface LedgerBucketRow {
  day: string
  modelEnum?: number
  modelId: string
  familyId: string
  familyName: string
  variantName: string
  calls: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  thoughtTokens: number
  textOutTokens: number
}

interface LedgerFileEntry {
  sourceKey: string
  path: string
  mtimeMs: number
  size: number
  buckets: LedgerBucketRow[]
}

interface UsageLedgerDisk {
  version: 1
  updatedAt: string
  knownEnums: Record<string, KnownModelEnumEntry>
  files: Record<string, LedgerFileEntry>
}

type DatabaseSync = new (
  path: string,
  options?: { readOnly?: boolean; timeout?: number },
) => {
  prepare(sql: string): {
    iterate(...params: unknown[]): Iterable<Record<string, unknown>>
  }
  close(): void
}

let cachedDatabaseSync: DatabaseSync | null | undefined

function loadDatabaseSync(): DatabaseSync | undefined {
  if (cachedDatabaseSync !== undefined) return cachedDatabaseSync ?? undefined
  try {
    const req = createRequire(import.meta.url)
    const sqlite = req('node:sqlite') as { DatabaseSync?: DatabaseSync }
    cachedDatabaseSync = typeof sqlite.DatabaseSync === 'function' ? sqlite.DatabaseSync : null
  } catch {
    cachedDatabaseSync = null
  }
  return cachedDatabaseSync ?? undefined
}

/** Dedicated source key for the user's standalone `~/.gemini/antigravity-cli` directory. */
export const STANDALONE_CLI_SOURCE_KEY = '__standalone_cli__'

/** Maximum `gen_metadata.data` byte size inspected when auto-learning an unknown `modelEnum`. */
const MAX_GEN_METADATA_INSPECT_BYTES = 262_144

/** Default in-memory throttle between filesystem scans on non-forced queries. */
const DEFAULT_SCAN_TTL_MS = 5_000

/**
 * Verified built-in mapping of Antigravity Protobuf `modelEnum` integers observed
 * in `agy` SQLite stores. Unknown enums encountered in future CLI updates are
 * automatically learned from `gen_metadata` (`f1.19` / `f1.21`) and persisted in
 * `usage-ledger.json`.
 */
const BUILTIN_MODEL_ENUMS: Readonly<Record<number, KnownModelEnumEntry>> = {
  342: { modelId: 'gpt-oss-120b-medium', displayName: 'GPT-OSS 120B (Medium)' },
  1318: { modelId: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash (High)' },
  1319: { modelId: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash (Medium)' },
  1320: { modelId: 'gemini-3.8-flash', displayName: 'Gemini 3.8 Flash (Low)' },
  1401: { modelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5 (Medium)' },
  1402: { modelId: 'claude-opus-5-5', displayName: 'Claude Opus 5.5 (High)' },
  1403: { modelId: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5 (Low)' },
  1404: { modelId: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5 (Medium)' },
  1405: { modelId: 'claude-sonnet-5-5', displayName: 'Claude Sonnet 5.5 (High)' },
  1417: { modelId: 'gemini-4-argon', displayName: 'Gemini 4 Argon (High)' },
  1418: { modelId: 'gemini-4-argon', displayName: 'Gemini 4 Argon (Medium)' },
  1419: { modelId: 'gemini-4-argon', displayName: 'Gemini 4 Argon (Low)' },
  1525: { modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen (High)' },
  1526: { modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen (Medium)' },
  1527: { modelId: 'gemini-4-hydrogen', displayName: 'Gemini 4 Hydrogen (Low)' },
  1532: { modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon (High)' },
  1533: { modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon (Medium)' },
  1534: { modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon (Low)' },
  1535: { modelId: 'gemini-4-neon', displayName: 'Gemini 4 Neon (XHigh)' },
  1537: { modelId: 'gemini-pro-orchestrator-neon', displayName: 'Orchestrator (Neon)' },
  1668: { modelId: 'gemini-pro-orchestrator-argon', displayName: 'Orchestrator (Argon)' },
  1669: { modelId: 'gemini-flash-worker-agy', displayName: 'Gemini 4 Hydrogen (Orchestrator)' },
}

/**
 * Resolve reference official API list pricing (USD per 1M tokens) for one model
 * family on a given calendar day (`YYYY-MM-DD`).
 *
 * Output rates apply to total `outputTokens` (which in `agy` already includes
 * `thoughtTokens`, matching both Google and Anthropic reasoning billing).
 * Carbon & Argon reflect Google's published introductory rate through
 * `2026-11-30` ($2/$10) and standard rate from `2026-12-01` ($4/$20).
 * @param familyId - normalized model family identifier.
 * @param day - optional local calendar date `YYYY-MM-DD`.
 * @returns USD rates per 1M tokens.
 */
export function referenceApiRatesFor(familyId: string, day?: string): ModelPricingRate {
  const lower = familyId.toLowerCase()
  const postDec1 = typeof day === 'string' && day >= '2026-12-01'

  if (lower.includes('orchestrator-neon') || lower.startsWith('gemini-4-neon')) {
    return { inputPerM: 3.0, cacheReadPerM: 0.15, cacheWritePerM: 3.0, outputPerM: 15.0 }
  }
  if (
    lower.startsWith('gemini-4-carbon')
    || lower.startsWith('gemini-4-argon')
    || lower === 'gemini-pro-orchestrator'
    || lower.includes('orchestrator-argon')
    || lower.includes('orchestrator-g1-pro')
  ) {
    return postDec1
      ? { inputPerM: 4.0, cacheReadPerM: 0.2, cacheWritePerM: 4.0, outputPerM: 20.0 }
      : { inputPerM: 2.0, cacheReadPerM: 0.1, cacheWritePerM: 2.0, outputPerM: 10.0 }
  }
  if (lower.startsWith('gemini-4-hydrogen') || lower.includes('flash-worker')) {
    return { inputPerM: 1.5, cacheReadPerM: 0.075, cacheWritePerM: 1.5, outputPerM: 7.5 }
  }
  if (lower.includes('flash')) {
    return { inputPerM: 0.75, cacheReadPerM: 0.075, cacheWritePerM: 0.75, outputPerM: 3.75 }
  }
  if (lower.startsWith('claude-opus-5-5') || lower.startsWith('claude-opus-5.5')) {
    return { inputPerM: 4.0, cacheReadPerM: 0.2, cacheWritePerM: 5.0, outputPerM: 20.0 }
  }
  if (lower.startsWith('claude-opus')) {
    return { inputPerM: 5.0, cacheReadPerM: 0.5, cacheWritePerM: 6.25, outputPerM: 25.0 }
  }
  if (lower.startsWith('claude-sonnet-5-5') || lower.startsWith('claude-sonnet-5.5')) {
    return { inputPerM: 2.0, cacheReadPerM: 0.1, cacheWritePerM: 2.5, outputPerM: 10.0 }
  }
  if (lower.startsWith('claude-sonnet') || lower.startsWith('claude-')) {
    return { inputPerM: 3.0, cacheReadPerM: 0.3, cacheWritePerM: 3.75, outputPerM: 15.0 }
  }
  if (lower.startsWith('gpt-oss') || lower.startsWith('gpt-')) {
    return { inputPerM: 0.15, cacheReadPerM: 0.075, cacheWritePerM: 0.15, outputPerM: 0.6 }
  }
  return { inputPerM: 2.0, cacheReadPerM: 0.1, cacheWritePerM: 2.0, outputPerM: 10.0 }
}

/**
 * Estimate equivalent official API USD cost and prompt-caching USD savings for
 * one bucket of tokens.
 * @param input - token counts and model/day context.
 * @returns `{ estimatedUsd, cacheSavingsUsd }`.
 */
export function estimateApiCostUsd(input: {
  familyId: string
  day?: string
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
}): { estimatedUsd: number; cacheSavingsUsd: number } {
  const rate = referenceApiRatesFor(input.familyId, input.day)
  const estimatedUsd = (
    input.inputTokens * rate.inputPerM
    + input.cacheReadTokens * rate.cacheReadPerM
    + input.cacheWriteTokens * rate.cacheWritePerM
    + input.outputTokens * rate.outputPerM
  ) / 1_000_000
  const cacheSavingsUsd = (
    input.cacheReadTokens * Math.max(0, rate.inputPerM - rate.cacheReadPerM)
  ) / 1_000_000
  return { estimatedUsd, cacheSavingsUsd }
}

/**
 * Classify a normalized model family into a semantic color group.
 *
 * Orchestrators take their sibling's hue (Neon's emerald-free blue family aside,
 * Argon's violet, Carbon's slate) so a legend never paints two different rows in
 * the same colour while still reading as "the orchestrator of that family".
 * @param familyId - normalized model family identifier.
 * @returns the palette group the UI paints this family with.
 */
export function colorGroupForModel(familyId: string): ModelColorGroup {
  const lower = familyId.toLowerCase()
  if (lower.includes('orchestrator-argon') || lower.includes('orchestrator-g1-pro')) return 'argon'
  if (lower.includes('orchestrator') && lower.includes('carbon')) return 'carbon'
  if (lower.includes('orchestrator')) return 'orchestrator'
  if (lower.includes('neon')) return 'neon'
  if (lower.includes('hydrogen') || lower.includes('flash-worker')) return 'hydrogen'
  if (lower.includes('argon')) return 'argon'
  if (lower.includes('carbon')) return 'carbon'
  if (lower.includes('flash')) return 'flash'
  if (lower.includes('claude')) return 'claude'
  if (lower.includes('gpt') || lower.includes('oss')) return 'gpt'
  return 'other'
}

function stripEffortSuffixFromId(id: string): string {
  const lower = id.toLowerCase()
  if (lower === 'gpt-oss-120b-medium') return lower
  return id.replace(/-(xhigh|high|medium|low)$/i, '')
}

function stripEffortSuffixFromName(name: string): string {
  return name.replace(/\s*\((XHigh|High|Medium|Low)\)\s*$/i, '').trim()
}

function normalizeModelIdentity(
  modelEnum: number | undefined,
  knownEnums: Readonly<Record<string, KnownModelEnumEntry>>,
): { modelId: string; familyId: string; familyName: string; variantName: string } {
  const key = modelEnum !== undefined ? String(modelEnum) : undefined
  const learned = key !== undefined ? knownEnums[key] : undefined
  const builtin = modelEnum !== undefined ? BUILTIN_MODEL_ENUMS[modelEnum] : undefined
  const rawId = (learned?.modelId || builtin?.modelId || '').trim()
  const rawName = (learned?.displayName || builtin?.displayName || '').trim()

  if (rawId.length === 0 && rawName.length === 0) {
    const fallbackId = modelEnum !== undefined ? `model-${modelEnum}` : 'unknown'
    const fallbackName = modelEnum !== undefined ? `Model #${modelEnum}` : 'Unknown Model'
    return { modelId: fallbackId, familyId: fallbackId, familyName: fallbackName, variantName: fallbackName }
  }

  const lowerId = rawId.toLowerCase()
  const lowerName = rawName.toLowerCase()
  let familyId: string
  let familyName: string

  if (lowerId.includes('orchestrator-neon') || lowerName.includes('orchestrator (neon)')) {
    familyId = 'gemini-pro-orchestrator-neon'
    familyName = 'Orchestrator (Neon)'
  } else if (lowerId.includes('orchestrator-g1-pro') || lowerId.includes('orchestrator-argon') || lowerName.includes('orchestrator (argon)')) {
    familyId = 'gemini-pro-orchestrator-argon'
    familyName = 'Orchestrator (Argon)'
  } else if (lowerId === 'gemini-pro-orchestrator' || lowerName.includes('orchestrator (carbon)')) {
    familyId = 'gemini-pro-orchestrator'
    familyName = 'Orchestrator (Carbon)'
  } else if (lowerId.includes('flash-worker') || lowerName.includes('hydrogen (orchestrator)')) {
    familyId = 'gemini-flash-worker-agy'
    familyName = 'Gemini 4 Hydrogen (Worker)'
  } else if (lowerId.startsWith('gemini-4-neon') || lowerName.includes('gemini 4 neon')) {
    familyId = 'gemini-4-neon'
    familyName = 'Gemini 4 Neon'
  } else if (lowerId.startsWith('gemini-4-hydrogen') || lowerName.includes('gemini 4 hydrogen')) {
    familyId = 'gemini-4-hydrogen'
    familyName = 'Gemini 4 Hydrogen'
  } else if (lowerId.startsWith('gemini-4-argon') || lowerName.includes('gemini 4 argon')) {
    familyId = 'gemini-4-argon'
    familyName = 'Gemini 4 Argon'
  } else if (lowerId.startsWith('gemini-4-carbon') || lowerName.includes('gemini 4 carbon')) {
    familyId = 'gemini-4-carbon'
    familyName = 'Gemini 4 Carbon'
  } else if (lowerId.startsWith('gemini-3.8-flash') || lowerName.includes('gemini 3.8 flash')) {
    familyId = 'gemini-3.8-flash'
    familyName = 'Gemini 3.8 Flash'
  } else if (lowerId.startsWith('claude-opus-5-5') || lowerName.includes('claude opus 5.5')) {
    familyId = 'claude-opus-5-5'
    familyName = 'Claude Opus 5.5'
  } else if (lowerId.startsWith('claude-sonnet-5-5') || lowerName.includes('claude sonnet 5.5')) {
    familyId = 'claude-sonnet-5-5'
    familyName = 'Claude Sonnet 5.5'
  } else if (lowerId.startsWith('claude-opus-4-6') || lowerName.includes('claude opus 4.6')) {
    familyId = 'claude-opus-4-6-thinking'
    familyName = 'Claude Opus 4.6'
  } else if (lowerId.startsWith('claude-sonnet-4-6') || lowerName.includes('claude sonnet 4.6')) {
    familyId = 'claude-sonnet-4-6-thinking'
    familyName = 'Claude Sonnet 4.6'
  } else if (lowerId.startsWith('gpt-oss-120b') || lowerName.includes('gpt-oss 120b')) {
    familyId = 'gpt-oss-120b-medium'
    familyName = 'GPT-OSS 120B (Medium)'
  } else {
    familyId = stripEffortSuffixFromId(rawId || rawName.toLowerCase().replace(/[^a-z0-9._-]+/g, '-'))
    familyName = stripEffortSuffixFromName(rawName) || familyId
  }

  const variantName = rawName.length > 0 ? rawName : familyName
  return { modelId: rawId || familyId, familyId, familyName, variantName }
}

// ── Minimal Protobuf Wire Decoding (zero external dependencies) ──────────────

const UTF8_DECODER = new TextDecoder('utf-8', { fatal: false })

function readVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } | undefined {
  let value = 0n
  let shift = 0n
  for (let i = 0; i < 10; i += 1) {
    const byte = buf[offset + i]
    if (byte === undefined) return undefined
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value, next: offset + i + 1 }
    shift += 7n
  }
  return undefined
}

function toNonNegativeInt(raw: bigint): number {
  const signed = BigInt.asIntN(64, raw)
  if (signed <= 0n) return 0
  if (signed > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER
  return Number(signed)
}

type WireEntry =
  | { field: number; wire: 0; value: bigint }
  | { field: number; wire: 2; bytes: Uint8Array }

function walkProto(buf: Uint8Array, visit: (entry: WireEntry) => boolean | void): boolean {
  let pos = 0
  while (pos < buf.length) {
    const tag = readVarint(buf, pos)
    if (tag === undefined) return false
    pos = tag.next
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (field <= 0) return false
    if (wire === 0) {
      const val = readVarint(buf, pos)
      if (val === undefined) return false
      pos = val.next
      if (visit({ field, wire: 0, value: val.value }) === false) return true
    } else if (wire === 2) {
      const len = readVarint(buf, pos)
      if (len === undefined) return false
      const n = Number(len.value)
      if (len.value < 0n || !Number.isSafeInteger(n) || len.next + n > buf.length) return false
      const bytes = buf.subarray(len.next, len.next + n)
      pos = len.next + n
      if (visit({ field, wire: 2, bytes }) === false) return true
    } else if (wire === 1) {
      if (pos + 8 > buf.length) return false
      pos += 8
    } else if (wire === 5) {
      if (pos + 4 > buf.length) return false
      pos += 4
    } else {
      return false
    }
  }
  return true
}

function readTimestampSeconds(buf: Uint8Array): number | undefined {
  let sec: number | undefined
  walkProto(buf, (entry) => {
    if (entry.wire === 0 && entry.field === 1) {
      const n = toNonNegativeInt(entry.value)
      if (n > 0) sec = n
      return false
    }
    return true
  })
  return sec
}

interface DecodedStepBilling {
  timestampSec?: number
  modelEnum?: number
  requestId?: string
  inputTokens: number
  outputTokens: number
  cacheWriteTokens: number
  cacheReadTokens: number
  thoughtTokens: number
  textOutTokens: number
}

/**
 * Decode timestamp, model enum, request dedup id, and 5D billing counters from
 * a `steps.metadata` Protobuf blob.
 */
function decodeStepBilling(buf: Uint8Array): DecodedStepBilling | undefined {
  let startSec: number | undefined
  let endSec: number | undefined
  let topModelEnum: number | undefined
  let foundUsage = false
  let modelEnum: number | undefined
  let requestId: string | undefined
  let inputTokens = 0
  let outputTokens = 0
  let cacheWriteTokens = 0
  let cacheReadTokens = 0
  let thoughtTokens = 0
  let textOutTokens = 0

  const ok = walkProto(buf, (entry) => {
    if (entry.wire === 0 && entry.field === 11) {
      const n = toNonNegativeInt(entry.value)
      if (n > 0) topModelEnum = n
      return true
    }
    if (entry.wire !== 2) return true
    if (entry.field === 1 && startSec === undefined) {
      startSec = readTimestampSeconds(entry.bytes)
    } else if (entry.field === 7 && endSec === undefined) {
      endSec = readTimestampSeconds(entry.bytes)
    } else if (entry.field === 9) {
      walkProto(entry.bytes, (u) => {
        if (u.wire === 0) {
          const n = toNonNegativeInt(u.value)
          if (u.field === 1 && n > 0) modelEnum = n
          else if (u.field === 2) inputTokens = n
          else if (u.field === 3) outputTokens = n
          else if (u.field === 4) cacheWriteTokens = n
          else if (u.field === 5) cacheReadTokens = n
          else if (u.field === 9) thoughtTokens = n
          else if (u.field === 10) textOutTokens = n
        } else if (u.wire === 2 && u.field === 7 && u.bytes.length > 0 && u.bytes.length <= 128) {
          requestId = UTF8_DECODER.decode(u.bytes)
        }
      })
      foundUsage = true
    }
    return true
  })

  if (!ok || !foundUsage) return undefined
  if (inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens <= 0) return undefined
  // `f3` (`outputTokens`) includes `thoughtTokens` (`f9`); guard against malformed inputs.
  const effectiveTextOut = textOutTokens > 0
    ? textOutTokens
    : Math.max(0, outputTokens - thoughtTokens)
  const effectiveEnum = modelEnum ?? topModelEnum
  const ts = startSec ?? endSec
  return {
    ...(ts !== undefined ? { timestampSec: ts } : {}),
    ...(effectiveEnum !== undefined ? { modelEnum: effectiveEnum } : {}),
    ...(requestId !== undefined ? { requestId } : {}),
    inputTokens,
    outputTokens,
    cacheWriteTokens,
    cacheReadTokens,
    thoughtTokens,
    textOutTokens: effectiveTextOut,
  }
}

/** Auto-learn `modelEnum -> { modelId, displayName }` from a `gen_metadata.data` blob. */
function decodeGenModelInfo(buf: Uint8Array): { modelEnum: number; modelId: string; displayName: string } | undefined {
  let modelEnum: number | undefined
  let usageModelEnum: number | undefined
  let modelId = ''
  let displayName = ''

  walkProto(buf, (entry) => {
    if (entry.wire !== 2 || entry.field !== 1) return true
    walkProto(entry.bytes, (f2) => {
      if (f2.wire === 0 && f2.field === 3) {
        const n = toNonNegativeInt(f2.value)
        if (n > 0) modelEnum = n
      } else if (f2.wire === 2 && f2.field === 4) {
        walkProto(f2.bytes, (f3) => {
          if (f3.wire === 0 && f3.field === 1) {
            const n = toNonNegativeInt(f3.value)
            if (n > 0) usageModelEnum = n
            return false
          }
          return true
        })
      } else if (f2.wire === 2 && f2.field === 19 && f2.bytes.length > 0 && f2.bytes.length <= 128) {
        modelId = UTF8_DECODER.decode(f2.bytes).trim()
      } else if (f2.wire === 2 && f2.field === 21 && f2.bytes.length > 0 && f2.bytes.length <= 128) {
        displayName = UTF8_DECODER.decode(f2.bytes).trim()
      }
    })
    return false
  })

  const resolvedEnum = modelEnum ?? usageModelEnum
  if (resolvedEnum === undefined || (modelId.length === 0 && displayName.length === 0)) return undefined
  return { modelEnum: resolvedEnum, modelId, displayName }
}

// ── Date / Calendar Helpers (local timezone) ─────────────────────────────────

function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n)
}

/** Format a local Date as `YYYY-MM-DD`. */
export function localDayKey(date: Date): string {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`
}

function addLocalDays(base: Date, delta: number): Date {
  const next = new Date(base.getFullYear(), base.getMonth(), base.getDate() + delta)
  return next
}

function compactDayLabel(day: string): string {
  const parts = day.split('-')
  const m = Number(parts[1] ?? 0)
  const d = Number(parts[2] ?? 0)
  return `${m}/${d}`
}

function resolveRangeBounds(range: Exclude<UsageRange, 'all'>, nowMs: number): {
  filterStart: string
  filterEnd: string
  chartDays: string[]
  todayKey: string
  rangeLabel: string
} {
  const now = new Date(nowMs)
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate())
  const todayKey = localDayKey(today)

  if (range === 'today') {
    const chartDays: string[] = []
    for (let i = -6; i <= 0; i += 1) chartDays.push(localDayKey(addLocalDays(today, i)))
    return {
      filterStart: todayKey,
      filterEnd: todayKey,
      chartDays,
      todayKey,
      rangeLabel: todayKey,
    }
  }

  if (range === 'week') {
    const dowFromMon = (today.getDay() + 6) % 7
    const monday = addLocalDays(today, -dowFromMon)
    const chartDays: string[] = []
    for (let i = 0; i < 7; i += 1) chartDays.push(localDayKey(addLocalDays(monday, i)))
    const start = chartDays[0] ?? todayKey
    const end = chartDays[6] ?? todayKey
    return {
      filterStart: start,
      filterEnd: end,
      chartDays,
      todayKey,
      rangeLabel: `${compactDayLabel(start)} – ${compactDayLabel(end)}`,
    }
  }

  if (range === 'month') {
    const monthStart = new Date(today.getFullYear(), today.getMonth(), 1)
    const chartDays: string[] = []
    for (let d = new Date(monthStart.getTime()); d <= today; d = addLocalDays(d, 1)) {
      chartDays.push(localDayKey(d))
    }
    const start = chartDays[0] ?? todayKey
    return {
      filterStart: start,
      filterEnd: todayKey,
      chartDays,
      todayKey,
      rangeLabel: `${compactDayLabel(start)} – ${compactDayLabel(todayKey)}`,
    }
  }

  // '30d' rolling window ending today
  const chartDays: string[] = []
  for (let i = -29; i <= 0; i += 1) chartDays.push(localDayKey(addLocalDays(today, i)))
  const start = chartDays[0] ?? todayKey
  return {
    filterStart: start,
    filterEnd: todayKey,
    chartDays,
    todayKey,
    rangeLabel: `${compactDayLabel(start)} – ${compactDayLabel(todayKey)}`,
  }
}

const MAX_HISTORY_PERIODS = 36
const DAY_MS = 86_400_000

/** Group only the chart, never the ledger query; do not allocate every day in a long history. */
function allHistoryPeriods(sources: readonly { selected: boolean; buckets: LedgerBucketRow[] }[]): ChartPeriod[] {
  let first: string | undefined
  let last: string | undefined
  for (const { selected, buckets } of sources) {
    if (!selected) continue
    for (const { day } of buckets) {
      if (first === undefined || day < first) first = day
      if (last === undefined || day > last) last = day
    }
  }
  if (first === undefined || last === undefined) return []

  // The keys already represent local civil dates. Arithmetic on their UTC
  // midnights counts calendar days correctly across 23- and 25-hour DST days.
  const start = Date.parse(`${first}T00:00:00Z`)
  const end = Date.parse(`${last}T00:00:00Z`)
  if (!Number.isFinite(start) || !Number.isFinite(end)) {
    // Old ledgers can contain a malformed timestamp. Keep its tokens visible.
    return [{ day: first, endDay: last, label: `${first} – ${last}` }]
  }
  const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10)
  const days = (end - start) / DAY_MS + 1
  const periods: ChartPeriod[] = []
  if (days <= MAX_HISTORY_PERIODS * 7) {
    const step = days <= MAX_HISTORY_PERIODS ? 1 : 7
    for (let cursor = start; cursor <= end; cursor += step * DAY_MS) {
      const day = isoDay(cursor)
      const label = compactDayLabel(day)
      if (step === 1) periods.push({ day, label })
      else {
        const endDay = isoDay(Math.min(cursor + (step - 1) * DAY_MS, end))
        periods.push({ day, endDay, label: day === endDay ? label : `${label}–${compactDayLabel(endDay)}` })
      }
    }
  } else {
    const monthIndex = (day: string) => Number(day.slice(0, 4)) * 12 + Number(day.slice(5, 7)) - 1
    const monthStart = (index: number) => Date.UTC(Math.floor(index / 12), index % 12, 1)
    const startMonth = monthIndex(first)
    const endMonth = monthIndex(last)
    const step = Math.ceil((endMonth - startMonth + 1) / MAX_HISTORY_PERIODS)
    for (let month = startMonth; month <= endMonth; month += step) {
      const day = isoDay(Math.max(start, monthStart(month)))
      const endDay = isoDay(Math.min(end, monthStart(month + step) - DAY_MS))
      const from = day.slice(0, 7)
      const to = endDay.slice(0, 7)
      periods.push({ day, endDay, label: from === to ? from : `${from}–${to}` })
    }
  }
  return periods
}

/** Locate the unique inclusive period containing a ledger day, if the chart displays it. */
function periodForDay<T extends ChartPeriod>(periods: readonly T[], day: string): T | undefined {
  let lo = 0
  let hi = periods.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const period = periods[mid]!
    if (day < period.day) hi = mid - 1
    else if (day > (period.endDay ?? period.day)) lo = mid + 1
    else return period
  }
  return undefined
}

// ── SQLite Single-File Read-Only Scanner ─────────────────────────────────────

function asBytes(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return raw
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  return undefined
}

function fileFreshness(dbPath: string): { mtimeMs: number; size: number } | undefined {
  try {
    const st = statSync(dbPath)
    if (!st.isFile() || st.size === 0) return undefined
    let mtimeMs = st.mtimeMs
    let size = st.size
    const walPath = `${dbPath}-wal`
    if (existsSync(walPath)) {
      try {
        const wal = statSync(walPath)
        if (wal.isFile() && wal.size > 0) {
          mtimeMs = Math.max(mtimeMs, wal.mtimeMs)
          size += wal.size
        }
      } catch {
        // Ignore transient WAL race.
      }
    }
    return { mtimeMs, size }
  } catch {
    return undefined
  }
}

function scanConversationDb(
  dbPath: string,
  fallbackMtimeMs: number,
  knownEnums: Record<string, KnownModelEnumEntry>,
): { buckets: LedgerBucketRow[]; learnedEnums: boolean } | undefined {
  const Database = loadDatabaseSync()
  if (Database === undefined) return undefined

  let db: InstanceType<DatabaseSync> | undefined
  try {
    db = new Database(dbPath, { readOnly: true, timeout: 150 })
    // Every completed step that carries billing, regardless of `step_type`: the
    // plugin's own calibration reads `status = 3` only, and failed or refused
    // steps (`6` / `7`) are not counted as consumption here either.
    const rows = db.prepare(
      'SELECT metadata FROM steps WHERE status = 3 AND metadata IS NOT NULL AND length(metadata) > 0',
    ).iterate()

    const decodedSteps: DecodedStepBilling[] = []
    const seenReqIds = new Set<string>()
    const unknownEnums = new Set<number>()

    for (const row of rows) {
      const bytes = asBytes(row['metadata'])
      if (bytes === undefined) continue
      const billing = decodeStepBilling(bytes)
      if (billing === undefined) continue
      if (billing.requestId !== undefined) {
        if (seenReqIds.has(billing.requestId)) continue
        seenReqIds.add(billing.requestId)
      }
      decodedSteps.push(billing)
      if (
        billing.modelEnum !== undefined
        && knownEnums[String(billing.modelEnum)] === undefined
        && BUILTIN_MODEL_ENUMS[billing.modelEnum] === undefined
      ) {
        unknownEnums.add(billing.modelEnum)
      }
    }

    let learnedEnums = false
    if (unknownEnums.size > 0) {
      try {
        const genRows = db.prepare(
          'SELECT data FROM gen_metadata WHERE data IS NOT NULL AND length(data) > 0 AND length(data) <= ?',
        ).iterate(MAX_GEN_METADATA_INSPECT_BYTES)
        for (const g of genRows) {
          const bytes = asBytes(g['data'])
          if (bytes === undefined) continue
          const info = decodeGenModelInfo(bytes)
          if (info === undefined) continue
          const k = String(info.modelEnum)
          if (knownEnums[k] === undefined) {
            knownEnums[k] = { modelId: info.modelId, displayName: info.displayName }
            learnedEnums = true
          }
          unknownEnums.delete(info.modelEnum)
          if (unknownEnums.size === 0) break
        }
      } catch {
        // Older DBs may omit `gen_metadata`; fall back cleanly to built-in/enum labels.
      }
    }

    const grouped = new Map<string, LedgerBucketRow>()
    for (const step of decodedSteps) {
      const tsMs = step.timestampSec !== undefined ? step.timestampSec * 1000 : fallbackMtimeMs
      const day = localDayKey(new Date(tsMs))
      const identity = normalizeModelIdentity(step.modelEnum, knownEnums)
      const key = `${day}\t${step.modelEnum ?? -1}\t${identity.familyId}\t${identity.variantName}`
      const existing = grouped.get(key)
      if (existing !== undefined) {
        existing.calls += 1
        existing.inputTokens += step.inputTokens
        existing.cacheReadTokens += step.cacheReadTokens
        existing.cacheWriteTokens += step.cacheWriteTokens
        existing.outputTokens += step.outputTokens
        existing.thoughtTokens += step.thoughtTokens
        existing.textOutTokens += step.textOutTokens
      } else {
        grouped.set(key, {
          day,
          ...(step.modelEnum !== undefined ? { modelEnum: step.modelEnum } : {}),
          modelId: identity.modelId,
          familyId: identity.familyId,
          familyName: identity.familyName,
          variantName: identity.variantName,
          calls: 1,
          inputTokens: step.inputTokens,
          cacheReadTokens: step.cacheReadTokens,
          cacheWriteTokens: step.cacheWriteTokens,
          outputTokens: step.outputTokens,
          thoughtTokens: step.thoughtTokens,
          textOutTokens: step.textOutTokens,
        })
      }
    }

    return { buckets: [...grouped.values()], learnedEnums }
  } catch {
    // Gracefully skip locked (`SQLITE_BUSY`) or malformed DBs; never block chat turns.
    return undefined
  } finally {
    try { db?.close() } catch { /* ignore */ }
  }
}

// ── Atomic Ledger Persistence ────────────────────────────────────────────────

function atomicWriteJson(filePath: string, data: unknown): void {
  let tmp: string | undefined
  try {
    mkdirSync(dirname(filePath), { recursive: true })
    tmp = `${filePath}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
    writeFileSync(tmp, `${JSON.stringify(data)}\n`, { encoding: 'utf8', mode: 0o600 })
    renameSync(tmp, filePath)
  } catch {
    if (tmp !== undefined) {
      try { unlinkSync(tmp) } catch { /* ignore */ }
    }
  }
}

function emptyLedger(): UsageLedgerDisk {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    knownEnums: {},
    files: {},
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFiniteNonNegative(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0
}

function parseLedgerBucketRow(raw: unknown): LedgerBucketRow | undefined {
  if (!isPlainObject(raw)) return undefined
  if (
    typeof raw['day'] !== 'string' || raw['day'].length === 0
    || typeof raw['modelId'] !== 'string'
    || typeof raw['familyId'] !== 'string'
    || typeof raw['familyName'] !== 'string'
    || typeof raw['variantName'] !== 'string'
    || !isFiniteNonNegative(raw['calls'])
    || !isFiniteNonNegative(raw['inputTokens'])
    || !isFiniteNonNegative(raw['cacheReadTokens'])
    || !isFiniteNonNegative(raw['cacheWriteTokens'])
    || !isFiniteNonNegative(raw['outputTokens'])
    || !isFiniteNonNegative(raw['thoughtTokens'])
    || !isFiniteNonNegative(raw['textOutTokens'])
  ) {
    return undefined
  }
  const modelEnum = typeof raw['modelEnum'] === 'number' && Number.isFinite(raw['modelEnum'])
    ? raw['modelEnum']
    : undefined
  return {
    day: raw['day'],
    ...(modelEnum !== undefined ? { modelEnum } : {}),
    modelId: raw['modelId'],
    familyId: raw['familyId'],
    familyName: raw['familyName'],
    variantName: raw['variantName'],
    calls: raw['calls'],
    inputTokens: raw['inputTokens'],
    cacheReadTokens: raw['cacheReadTokens'],
    cacheWriteTokens: raw['cacheWriteTokens'],
    outputTokens: raw['outputTokens'],
    thoughtTokens: raw['thoughtTokens'],
    textOutTokens: raw['textOutTokens'],
  }
}

function parseLedgerFileEntry(raw: unknown): LedgerFileEntry | undefined {
  if (!isPlainObject(raw)) return undefined
  if (
    typeof raw['sourceKey'] !== 'string' || raw['sourceKey'].length === 0
    || typeof raw['path'] !== 'string'
    || !isFiniteNonNegative(raw['mtimeMs'])
    || !isFiniteNonNegative(raw['size'])
    || !Array.isArray(raw['buckets'])
  ) {
    return undefined
  }
  const buckets: LedgerBucketRow[] = []
  for (const item of raw['buckets']) {
    const parsedRow = parseLedgerBucketRow(item)
    if (parsedRow !== undefined) buckets.push(parsedRow)
  }
  return {
    sourceKey: raw['sourceKey'],
    path: raw['path'],
    mtimeMs: raw['mtimeMs'],
    size: raw['size'],
    buckets,
  }
}

function readLedgerFromDisk(filePath: string): UsageLedgerDisk {
  if (!existsSync(filePath)) return emptyLedger()
  try {
    const raw = readFileSync(filePath, 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (!isPlainObject(parsed) || parsed['version'] !== 1) return emptyLedger()
    const knownEnums: Record<string, KnownModelEnumEntry> = {}
    if (isPlainObject(parsed['knownEnums'])) {
      for (const [key, value] of Object.entries(parsed['knownEnums'])) {
        if (isPlainObject(value) && typeof value['modelId'] === 'string' && typeof value['displayName'] === 'string') {
          knownEnums[key] = { modelId: value['modelId'], displayName: value['displayName'] }
        }
      }
    }
    const files: Record<string, LedgerFileEntry> = {}
    if (isPlainObject(parsed['files'])) {
      for (const [key, value] of Object.entries(parsed['files'])) {
        const entry = parseLedgerFileEntry(value)
        if (entry !== undefined) files[key] = entry
      }
    }
    return {
      version: 1,
      updatedAt: typeof parsed['updatedAt'] === 'string' ? parsed['updatedAt'] : new Date().toISOString(),
      knownEnums,
      files,
    }
  } catch {
    return emptyLedger()
  }
}

// ── Counter Accumulator ──────────────────────────────────────────────────────

interface MutableCounters {
  calls: number
  inputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
  outputTokens: number
  thoughtTokens: number
  textOutTokens: number
  estimatedUsd: number
  cacheSavingsUsd: number
}

function createMutableCounters(): MutableCounters {
  return {
    calls: 0,
    inputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    thoughtTokens: 0,
    textOutTokens: 0,
    estimatedUsd: 0,
    cacheSavingsUsd: 0,
  }
}

function addBucketToCounters(target: MutableCounters, row: LedgerBucketRow, cost: { estimatedUsd: number; cacheSavingsUsd: number }): void {
  target.calls += row.calls
  target.inputTokens += row.inputTokens
  target.cacheReadTokens += row.cacheReadTokens
  target.cacheWriteTokens += row.cacheWriteTokens
  target.outputTokens += row.outputTokens
  target.thoughtTokens += row.thoughtTokens
  target.textOutTokens += row.textOutTokens
  target.estimatedUsd += cost.estimatedUsd
  target.cacheSavingsUsd += cost.cacheSavingsUsd
}

function finalizeCounters(m: MutableCounters): UsageCounters {
  const totalInput = m.inputTokens + m.cacheReadTokens + m.cacheWriteTokens
  const totalTokens = totalInput + m.outputTokens
  const cacheHitRate = totalInput > 0 ? m.cacheReadTokens / totalInput : 0
  return {
    calls: m.calls,
    inputTokens: m.inputTokens,
    cacheReadTokens: m.cacheReadTokens,
    cacheWriteTokens: m.cacheWriteTokens,
    outputTokens: m.outputTokens,
    thoughtTokens: m.thoughtTokens,
    textOutTokens: m.textOutTokens,
    totalTokens,
    cacheHitRate: Math.round(cacheHitRate * 10_000) / 10_000,
    estimatedUsd: Math.round(m.estimatedUsd * 10_000) / 10_000,
    cacheSavingsUsd: Math.round(m.cacheSavingsUsd * 10_000) / 10_000,
  }
}

function normalizePathKey(p: string, platform: NodeJS.Platform): string {
  const abs = resolve(p)
  return platform === 'win32' ? abs.toLowerCase() : abs
}

function conversationDirsForAccount(account: UsageAccountSource, platform: NodeJS.Platform): string[] {
  const raw = [
    join(account.appDir, 'conversations'),
    join(account.geminiDir, 'antigravity-cli', 'conversations'),
  ]
  // Non-system accounts own a private isolated `homeDir`; include its CLI dir
  // so `agy -p` activity inside that sandbox is credited to that account.
  if (!account.system) {
    raw.push(join(account.homeDir, '.gemini', 'antigravity-cli', 'conversations'))
  }
  const seen = new Set<string>()
  const out: string[] = []
  for (const dir of raw) {
    const key = normalizePathKey(dir, platform)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(dir)
  }
  return out
}

function standaloneCliDirFor(accounts: readonly UsageAccountSource[], fallbackHomeDir?: string): string | undefined {
  const sys = accounts.find(a => a.system && a.homeDir.length > 0)
  const home = sys?.homeDir ?? (fallbackHomeDir !== undefined && fallbackHomeDir.length > 0 ? fallbackHomeDir : homedir())
  if (home.length === 0) return undefined
  return join(home, '.gemini', 'antigravity-cli', 'conversations')
}

/**
 * Persistent incremental token usage ledger and query engine across all
 * configured Antigravity accounts.
 */
export class UsageLedgerStore {
  private ledger: UsageLedgerDisk | undefined
  private lastScanAt = 0
  private lastSources = ''
  private standaloneDetected = false

  /**
   * @param ledgerPath - absolute path to `usage-ledger.json`.
   * @param options - injectable platform, scan TTL, clock, and standalone home directory for tests.
   */
  constructor(
    private readonly ledgerPath: string,
    private readonly options: {
      platform?: NodeJS.Platform
      scanTtlMs?: number
      now?: () => number
      standaloneHomeDir?: string
    } = {},
  ) {}

  private platform(): NodeJS.Platform {
    return this.options.platform ?? process.platform
  }

  private now(): number {
    return this.options.now !== undefined ? this.options.now() : Date.now()
  }

  private ensureLoaded(): UsageLedgerDisk {
    if (this.ledger === undefined) {
      this.ledger = readLedgerFromDisk(this.ledgerPath)
    }
    return this.ledger
  }

  /**
   * Incrementally refresh changed `.db` files on disk and return an aggregated
   * usage snapshot for the requested account, range, and grouping.
   * @param accounts - configured Antigravity account sources.
   * @param request - filter, grouping, and refresh options.
   * @param modelDisplayNames - optional user-configured display aliases by family id.
   * @returns complete analytics snapshot.
   */
  query(
    accounts: readonly UsageAccountSource[],
    request: UsageStatsRequest = {},
    modelDisplayNames: Readonly<Record<string, string>> = {},
  ): UsageStatsSnapshot {
    const t0 = Date.now()
    const nowMs = this.now()
    const range: UsageRange = request.range ?? 'week'
    const groupBy: UsageGroupBy = request.groupBy ?? 'family'
    const includeStandaloneCli = request.includeStandaloneCli === true
    const requestedAccount = request.accountId !== undefined && request.accountId.trim().length > 0
      ? request.accountId.trim()
      : 'all'
    const accountId = requestedAccount === 'all' || accounts.some(a => a.accountId === requestedAccount)
      ? requestedAccount
      : 'all'

    const ledger = this.ensureLoaded()
    const scanTtl = this.options.scanTtlMs ?? DEFAULT_SCAN_TTL_MS
    let scannedFiles = 0
    let cachedFiles = 0
    let dirty = false

    const scanStandalone = includeStandaloneCli || accounts.some(a => a.system)
    const sources = JSON.stringify([scanStandalone, accounts.map(a => [a.accountId, a.appDir, a.geminiDir, a.homeDir, a.system])])
    const shouldScan = request.force === true || this.lastScanAt === 0 || sources !== this.lastSources
      || nowMs < this.lastScanAt || nowMs - this.lastScanAt >= scanTtl
    if (shouldScan) {
      this.lastSources = sources
      const scanDirs: { sourceKey: string; dir: string }[] = []
      const seenDirKeys = new Set<string>()
      for (const acc of accounts) {
        for (const dir of conversationDirsForAccount(acc, this.platform())) {
          const dk = normalizePathKey(dir, this.platform())
          if (seenDirKeys.has(dk)) continue
          seenDirKeys.add(dk)
          scanDirs.push({ sourceKey: acc.accountId, dir })
        }
      }
      // An isolated-only pool must never scan the machine's personal history
      // by default, or charge the first unrelated profile for standalone use.
      const standaloneDir = standaloneCliDirFor(accounts, this.options.standaloneHomeDir)
      this.standaloneDetected = false
      if (standaloneDir !== undefined && !seenDirKeys.has(normalizePathKey(standaloneDir, this.platform()))) {
        if (scanStandalone) {
          scanDirs.push({ sourceKey: STANDALONE_CLI_SOURCE_KEY, dir: standaloneDir })
        } else {
          // Keep the opt-in switch discoverable without reading any personal
          // billing rows or adding them to this isolated account's disk ledger.
          try { this.standaloneDetected = readdirSync(standaloneDir).some(name => name.endsWith('.db')) }
          catch { /* personal CLI history is optional */ }
        }
      }

      for (const { sourceKey, dir } of scanDirs) {
        if (!existsSync(dir)) continue
        let names: string[]
        try {
          names = readdirSync(dir)
        } catch {
          continue
        }
        for (const name of names) {
          if (!name.endsWith('.db')) continue
          const dbPath = join(dir, name)
          const fresh = fileFreshness(dbPath)
          if (fresh === undefined) continue
          const fileKey = `${sourceKey}::${normalizePathKey(dbPath, this.platform())}`
          const prev = ledger.files[fileKey]
          if (prev !== undefined && prev.mtimeMs === fresh.mtimeMs && prev.size === fresh.size) {
            cachedFiles += 1
            continue
          }
          const result = scanConversationDb(dbPath, fresh.mtimeMs, ledger.knownEnums)
          if (result === undefined) {
            if (prev !== undefined) cachedFiles += 1
            continue
          }
          scannedFiles += 1
          ledger.files[fileKey] = {
            sourceKey,
            path: dbPath,
            mtimeMs: fresh.mtimeMs,
            size: fresh.size,
            buckets: result.buckets,
          }
          dirty = true
        }
      }
      this.lastScanAt = nowMs
      if (dirty) {
        ledger.updatedAt = new Date(nowMs).toISOString()
        atomicWriteJson(this.ledgerPath, ledger)
      }
    } else {
      cachedFiles = Object.keys(ledger.files).length
    }

    // `all` keeps every persisted row: the ledger's own earliest and latest days
    // become the timeline, so an unused month never pads the chart with zeros.
    const todayKey = localDayKey(new Date(nowMs))
    const bounds = range === 'all'
      ? { filterStart: '', filterEnd: '\uffff', todayKey, chartDays: [] as string[], rangeLabel: '' }
      : resolveRangeBounds(range, nowMs)
    const chartDaySet = new Set(bounds.chartDays)
    const systemAccountId = accounts.find(a => a.system)?.accountId ?? STANDALONE_CLI_SOURCE_KEY

    const totalsMut = createMutableCounters()
    const modelMap = new Map<string, {
      key: string
      familyId: string
      familyName: string
      name: string
      colorGroup: ModelColorGroup
      counters: MutableCounters
    }>()
    const dailyMap = new Map<string, {
      counters: MutableCounters
      segments: Map<string, { familyId: string; name: string; colorGroup: ModelColorGroup; totalTokens: number; estimatedUsd: number }>
    }>()
    /** Rows the chart may show; assigned to a period once the timeline is known. */
    const chartRows: {
      row: LedgerBucketRow
      familyId: string
      displayFamilyName: string
      colorGroup: ModelColorGroup
      cost: { estimatedUsd: number; cacheSavingsUsd: number }
    }[] = []
    for (const day of bounds.chartDays) {
      dailyMap.set(day, { counters: createMutableCounters(), segments: new Map() })
    }

    const accountMutMap = new Map<string, MutableCounters>()
    for (const acc of accounts) {
      accountMutMap.set(acc.accountId, createMutableCounters())
    }
    let hasStandaloneCli = this.standaloneDetected

    const resolveFamilyName = (familyId: string, fallbackName: string): string => {
      const alias = Object.hasOwn(modelDisplayNames, familyId) ? modelDisplayNames[familyId]?.trim() : ''
      return alias !== undefined && alias.length > 0 ? alias : fallbackName
    }

    for (const entry of Object.values(ledger.files)) {
      const isStandalone = entry.sourceKey === STANDALONE_CLI_SOURCE_KEY
      if (isStandalone && entry.buckets.length > 0) hasStandaloneCli = true
      if (isStandalone && !includeStandaloneCli) continue

      const creditedAccountId = isStandalone ? systemAccountId : entry.sourceKey
      const matchesAccountFilter = accountId === 'all' || creditedAccountId === accountId

      for (const row of entry.buckets) {
        const inFilterRange = row.day >= bounds.filterStart && row.day <= bounds.filterEnd
        // `all` has no cutoff, so every row it keeps can reach the chart.
        const onChart = range === 'all' || chartDaySet.has(row.day)
        if (!inFilterRange && !onChart) continue

        // Re-resolve model names dynamically in case new enum mappings or user aliases were learned.
        const resolved = row.modelEnum !== undefined
          ? normalizeModelIdentity(row.modelEnum, ledger.knownEnums)
          : { modelId: row.modelId, familyId: row.familyId, familyName: row.familyName, variantName: row.variantName }
        const familyId = resolved.familyId
        const displayFamilyName = resolveFamilyName(familyId, resolved.familyName)
        const displayVariantName = resolved.variantName
        const colorGroup = colorGroupForModel(familyId)
        const cost = estimateApiCostUsd({
          familyId,
          day: row.day,
          inputTokens: row.inputTokens,
          cacheReadTokens: row.cacheReadTokens,
          cacheWriteTokens: row.cacheWriteTokens,
          outputTokens: row.outputTokens,
        })

        if (inFilterRange) {
          const accMut = accountMutMap.get(creditedAccountId)
          if (accMut !== undefined) {
            addBucketToCounters(accMut, row, cost)
          }
        }

        if (!matchesAccountFilter) continue

        if (inFilterRange) {
          addBucketToCounters(totalsMut, row, cost)
          const modelKey = groupBy === 'variant' ? `${familyId}::${displayVariantName}` : familyId
          const modelLabel = groupBy === 'variant' ? displayVariantName : displayFamilyName
          let mEntry = modelMap.get(modelKey)
          if (mEntry === undefined) {
            mEntry = {
              key: modelKey,
              familyId,
              familyName: displayFamilyName,
              name: modelLabel,
              colorGroup,
              counters: createMutableCounters(),
            }
            modelMap.set(modelKey, mEntry)
          }
          addBucketToCounters(mEntry.counters, row, cost)
        }

        if (onChart) chartRows.push({ row, familyId, displayFamilyName, colorGroup, cost })
      }
    }

    // The timeline: fixed days for a bounded range, or the selected view's own
    // history for `all`, grouped so a long ledger never draws thousands of bars.
    const periods: ChartPeriod[] = range === 'all'
      ? allHistoryPeriods([{ selected: true, buckets: chartRows.map(item => item.row) }])
      : bounds.chartDays.map(day => ({ day, label: compactDayLabel(day) }))
    for (const period of periods) {
      if (!dailyMap.has(period.day)) {
        dailyMap.set(period.day, { counters: createMutableCounters(), segments: new Map() })
      }
    }
    for (const item of chartRows) {
      const period = periodForDay(periods, item.row.day)
      if (period === undefined) continue
      const dayBucket = dailyMap.get(period.day)
      if (dayBucket === undefined) continue
      addBucketToCounters(dayBucket.counters, item.row, item.cost)
      const seg = dayBucket.segments.get(item.familyId)
      const rowTokens = item.row.inputTokens + item.row.cacheReadTokens + item.row.cacheWriteTokens + item.row.outputTokens
      if (seg !== undefined) {
        seg.totalTokens += rowTokens
        seg.estimatedUsd += item.cost.estimatedUsd
      } else {
        dayBucket.segments.set(item.familyId, {
          familyId: item.familyId,
          name: item.displayFamilyName,
          colorGroup: item.colorGroup,
          totalTokens: rowTokens,
          estimatedUsd: item.cost.estimatedUsd,
        })
      }
    }

    const totals = finalizeCounters(totalsMut)
    const models: UsageModelBreakdown[] = [...modelMap.values()]
      .map((item) => {
        const finalized = finalizeCounters(item.counters)
        return {
          key: item.key,
          familyId: item.familyId,
          familyName: item.familyName,
          name: item.name,
          colorGroup: item.colorGroup,
          ...finalized,
          share: totals.totalTokens > 0 ? Math.round((finalized.totalTokens / totals.totalTokens) * 10_000) / 10_000 : 0,
        }
      })
      .sort((a, b) => b.totalTokens - a.totalTokens || b.calls - a.calls || a.name.localeCompare(b.name))

    const daily: UsageDailyPoint[] = periods.map((period) => {
      const bucket = dailyMap.get(period.day) ?? { counters: createMutableCounters(), segments: new Map() }
      const finalized = finalizeCounters(bucket.counters)
      const segments: UsageDailySegment[] = [...bucket.segments.values()]
        .map(s => ({
          ...s,
          estimatedUsd: Math.round(s.estimatedUsd * 10_000) / 10_000,
        }))
        .sort((a, b) => b.totalTokens - a.totalTokens)
      const periodEnd = period.endDay ?? period.day
      return {
        day: period.day,
        ...(period.endDay !== undefined ? { endDay: period.endDay } : {}),
        label: period.label,
        isToday: bounds.todayKey >= period.day && bounds.todayKey <= periodEnd,
        isFuture: period.day > bounds.todayKey,
        inRange: range === 'all' || (period.day >= bounds.filterStart && period.day <= bounds.filterEnd),
        ...finalized,
        segments,
      }
    })

    // `all` names its own span; a bounded range already has one.
    const rangeLabel = range === 'all'
      ? periods.length === 0
        ? ''
        : periods.length === 1 && periods[0]!.endDay === undefined
          ? periods[0]!.day
          : `${periods[0]!.day} – ${periods[periods.length - 1]!.endDay ?? periods[periods.length - 1]!.day}`
      : bounds.rangeLabel

    let allAccountsTotalTokens = 0
    const rawAccountRows = accounts.map((acc) => {
      const finalized = finalizeCounters(accountMutMap.get(acc.accountId) ?? createMutableCounters())
      allAccountsTotalTokens += finalized.totalTokens
      return { acc, finalized }
    })
    const accountSummaries: UsageAccountSummary[] = rawAccountRows.map(({ acc, finalized }) => ({
      accountId: acc.accountId,
      label: acc.label,
      ...(acc.email !== undefined ? { email: acc.email } : {}),
      system: acc.system,
      ...finalized,
      share: allAccountsTotalTokens > 0
        ? Math.round((finalized.totalTokens / allAccountsTotalTokens) * 10_000) / 10_000
        : 0,
    }))

    return {
      status: 'ok',
      updatedAt: new Date(nowMs).toISOString(),
      range,
      rangeLabel,
      accountId,
      groupBy,
      includeStandaloneCli,
      hasStandaloneCli,
      totals,
      models,
      daily,
      accounts: accountSummaries,
      scannedFiles,
      cachedFiles,
      elapsedMs: Date.now() - t0,
    }
  }
}
