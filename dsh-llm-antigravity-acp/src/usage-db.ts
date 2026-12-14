/**
 * Read per-step model token usage, timing, context windows and checkpoints
 * written by `agy` into its local SQLite conversation store
 * (`$home/agy/conversations/<sessionId>.db`, tables `steps` and `gen_metadata`),
 * and evaluate the 5-dimensional shadow-degradation fingerprint.
 * @module dsh-llm-antigravity-acp/usage-db
 */

import { existsSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import type { AcpPromptResult } from './acp-process.ts'

type DatabaseSync = new (
  path: string,
  options?: { readOnly?: boolean; timeout?: number },
) => {
  exec(sql: string): void
  prepare(sql: string): {
    get(...params: unknown[]): Record<string, unknown> | undefined
    all(...params: unknown[]): Record<string, unknown>[]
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

/** Decoded `ModelUsageStats` submessage from `steps.metadata` field `9` or `gen_metadata` `f1.4`. */
export interface DecodedModelUsage {
  inputTokens: number
  outputTokens: number
  cachedWriteTokens: number
  cachedReadTokens: number
  thoughtTokens: number
}

/** Full per-step metrics decoded from one `steps.metadata` row (`step_type = 15, status = 3`). */
export interface DecodedStepRecord extends DecodedModelUsage {
  idx: number
  textOutTokens: number
  modelEnum?: number
  ttftSeconds: number
  streamSeconds: number
  wallSeconds: number
}

/** Usage of the model steps one read returned, as reported for one DSH step. */
export interface StepUsageSample {
  /** Billed model steps read. */
  calls: number
  /** Summed usage, `totalTokens = input + cachedRead + cachedWrite + output`. */
  usage: NonNullable<AcpPromptResult['usage']>
  /** Per-step billed counters with optional stream duration and context metadata, oldest first. */
  steps: Array<DecodedModelUsage & CwmTokens & { streamSeconds?: number }>
}

/** Aggregated model-step usage and per-step records read after a step cursor. */
export interface StepUsageBatch extends StepUsageSample {
  maxIdx: number
  steps: DecodedStepRecord[]
}

/** Aggregated `gen_metadata` usage read after a generation cursor. */
export interface GenUsageBatch extends StepUsageSample {
  /** Highest `gen_metadata.idx` read — zero rows included — so the cursor never re-reads them. */
  maxIdx: number
  /** Rows decoded after the cursor, including the all-zero (failed or refused) ones. */
  rows: number
  /** The billed rows only, oldest first. */
  steps: DecodedGenMetadataRecord[]
}

/** Real-time billing and context information decoded from one `gen_metadata` row. */
export interface DecodedGenMetadataRecord extends DecodedStepRecord {
  /** Pre-send local context token estimate (`f1.9.10.1`). */
  cwmEstTokens?: number
  /** Context window reported by `agy` (`f1.9.10.4`), not a configured preset. */
  cwmMaxTokens?: number
}

type CwmTokens = Pick<DecodedGenMetadataRecord, 'cwmEstTokens' | 'cwmMaxTokens'>

/** Read-only checkpoint cursor and optional observations from the session's billing history. */
export interface ContextProbe extends CwmTokens {
  /** Highest completed checkpoint index seen, never lower than the supplied cursor. */
  checkpointMaxIdx: number
  /** Completed checkpoints strictly after the supplied cursor. */
  newCheckpoints: number
  /** Latest billed input, including cache reads and writes, excluding output and thoughts. */
  lastContextTokens?: number
}

/** Batch of `gen_metadata` rows read after a cursor. */
export interface GenMetadataBatch {
  maxIdx: number
  records: DecodedGenMetadataRecord[]
}

/** Identifier for each orthogonal signal in the composite shadow-degradation fingerprint. */
export type DegradeSignalKind =
  | 'context_truncated'
  | 'cache_cliff'
  | 'fast_decode'
  | 'block_cache'
  | 'shallow_thought'

/** One matched signal contributing points toward shadow-degradation diagnosis. */
export interface DegradeSignal {
  kind: DegradeSignalKind
  points: number
  detail: string
  cwmEstTokens?: number
  droppedTokens?: number
  streamTps?: number
  wallTps?: number
  cachedReadTokens?: number
  consecutiveBlocks?: number
  thoughtTokens?: number
  ttftSeconds?: number
}

/** Gemini 4 flagship families judged by the route-health fingerprint. */
export const GEMINI4_FAMILIES = ['hydrogen', 'neon', 'carbon', 'argon'] as const
/** One Gemini 4 flagship family. */
export type Gemini4Family = typeof GEMINI4_FAMILIES[number]
/** Per-family wall-clock decode ceilings in tokens per second; `0` disables `fast_decode` for that family. */
export type FastDecodeCeilings = Partial<Record<Gemini4Family, number>>

/**
 * Default wall-clock decode ceilings: the p99 of each family's steps in the
 * official Antigravity App (local `gen_metadata`, 60 days, outputs >= 350
 * tokens) plus about 20%: Hydrogen 274, Neon 146, Carbon 106, Argon 97 tok/s.
 */
export const DEFAULT_FAST_DECODE_WALL_TPS: Readonly<Record<Gemini4Family, number>> = {
  hydrogen: 330,
  neon: 175,
  carbon: 130,
  argon: 120,
}

/** Inputs required to evaluate the 5-dimensional fingerprint on one model step. */
export interface DegradeFingerprintInput {
  model: string
  effort: string
  step: Pick<
    DecodedStepRecord,
    | 'inputTokens'
    | 'outputTokens'
    | 'cachedReadTokens'
    | 'thoughtTokens'
    | 'textOutTokens'
    | 'ttftSeconds'
    | 'streamSeconds'
    | 'wallSeconds'
  >
  /** Pre-send local context token estimate (`gen_metadata` `f1.9.10.1`). */
  cwmEstTokens?: number
  /** Whether the step is currently attempting to invoke an external tool. */
  isToolStep?: boolean
  /** Previous step's `cachedReadTokens` in the same unbroken ACP session. */
  prevCacheRead?: number
  /** Previous step's `inputTokens + cachedReadTokens` in the same unbroken ACP session. */
  prevTotalInput?: number
  /** Consecutive immediately preceding steps with `cachedReadTokens >= 4096` divisible by `2048`. */
  priorBlockAlignedCount?: number
  /** Per-family wall-clock decode ceilings; missing families use {@link DEFAULT_FAST_DECODE_WALL_TPS}. */
  fastDecodeWallTps?: FastDecodeCeilings
}

/** Scored verdict of the 5-dimensional composite shadow-degradation evaluator. */
export interface DegradeFingerprintResult {
  evaluated: boolean
  degraded: boolean
  score: number
  signals: DegradeSignal[]
  streamTps: number
  wallTps: number
  ttftSeconds: number
  thoughtTokens: number
  contextTokens: number
  blockAlignedCache: boolean
  exactPrefixCache: boolean
}

/**
 * Resolve the SQLite conversation DB path for one ACP session.
 * @param home - isolated Antigravity home directory.
 * @param sessionId - ACP session id.
 * @returns absolute path to `<sessionId>.db`.
 */
export function sessionDbPath(home: string, sessionId: string): string {
  return join(home, 'agy', 'conversations', `${sessionId}.db`)
}

function readVarint(buf: Uint8Array, offset: number): { value: bigint; next: number } | undefined {
  let value = 0n
  let shift = 0n
  for (let i = 0; i < 10; i++) {
    const byte = buf[offset + i]
    if (byte === undefined) return undefined
    value |= BigInt(byte & 0x7f) << shift
    if ((byte & 0x80) === 0) return { value, next: offset + i + 1 }
    shift += 7n
  }
  return undefined
}

function toNonNegativeCount(raw: bigint): number {
  const signed = BigInt.asIntN(64, raw)
  if (signed <= 0n) return 0
  if (signed > BigInt(Number.MAX_SAFE_INTEGER)) return Number.MAX_SAFE_INTEGER
  return Number(signed)
}

interface InternalUsageDecode extends DecodedModelUsage {
  textOutTokens: number
  modelEnum?: number
}

/** Visitor verdict for one decoded field: keep walking, stop on a found value, or reject the blob. */
type ProtoVisit = 'next' | 'stop' | 'invalid'

/** One top-level field of a Protobuf message: a varint value or a length-delimited payload. */
type ProtoField =
  | { field: number; wire: 0; value: bigint }
  | { field: number; wire: 2; bytes: Uint8Array }
  | { field: number; wire: 1 | 5 }

/**
 * Walk the top-level fields of one Protobuf message, validating every tag, wire type and length
 * prefix and skipping fields the visitor does not consume.
 * @param buf - raw message bytes.
 * @param visit - per-field handler; `'stop'` ends the walk successfully, `'invalid'` rejects the blob.
 * @returns `false` when the blob is malformed, `true` when the walk completed or was stopped.
 */
function walkProtoFields(buf: Uint8Array, visit: (entry: ProtoField) => ProtoVisit): boolean {
  let pos = 0
  while (pos < buf.length) {
    const tag = readVarint(buf, pos)
    if (tag === undefined) return false
    pos = tag.next
    const field = Number(tag.value >> 3n)
    const wire = Number(tag.value & 7n)
    if (field <= 0) return false
    let outcome: ProtoVisit
    if (wire === 0) {
      const val = readVarint(buf, pos)
      if (val === undefined) return false
      pos = val.next
      outcome = visit({ field, wire: 0, value: val.value })
    } else if (wire === 2) {
      const len = readVarint(buf, pos)
      if (len === undefined) return false
      const byteLen = Number(len.value)
      if (len.value < 0n || !Number.isSafeInteger(byteLen) || len.next + byteLen > buf.length) return false
      const bytes = buf.subarray(len.next, len.next + byteLen)
      pos = len.next + byteLen
      outcome = visit({ field, wire: 2, bytes })
    } else if (wire === 1 || wire === 5) {
      const width = wire === 1 ? 8 : 4
      if (pos + width > buf.length) return false
      pos += width
      outcome = visit({ field, wire })
    } else {
      return false
    }
    if (outcome === 'stop') return true
    if (outcome === 'invalid') return false
  }
  return true
}

function parseModelUsageSubmessage(buf: Uint8Array, target: InternalUsageDecode): boolean {
  return walkProtoFields(buf, (entry) => {
    if (entry.wire !== 0) return 'next'
    const { field, value } = entry
    const count = toNonNegativeCount(value)
    if (field === 1) target.modelEnum = count
    else if (field === 2) target.inputTokens = count
    else if (field === 3) target.outputTokens = count
    else if (field === 4) target.cachedWriteTokens = count
    else if (field === 5) target.cachedReadTokens = count
    else if (field === 9) target.thoughtTokens = count
    else if (field === 10) target.textOutTokens = count
    return 'next'
  })
}

function parseSecondsAndNanos(buf: Uint8Array, requirePositiveSeconds: boolean): number | undefined {
  let seconds = 0
  let nanos = 0
  let sawSeconds = false
  let sawAny = false
  const ok = walkProtoFields(buf, (entry) => {
    if (entry.wire !== 0) return 'next'
    const { field, value } = entry
    const num = toNonNegativeCount(value)
    if (field === 1) {
      seconds = num
      sawSeconds = true
      sawAny = true
    } else if (field === 2) {
      nanos = num
      sawAny = true
    }
    return 'next'
  })
  if (!ok) return undefined
  if (requirePositiveSeconds) {
    return sawSeconds && seconds > 0 ? seconds + nanos / 1_000_000_000 : undefined
  }
  return sawAny ? seconds + nanos / 1_000_000_000 : 0
}

/** Read both CWM fields in any order, without inferring a limit from the estimate. */
function parseChatStartCwmTokens(buf: Uint8Array): CwmTokens | undefined {
  const cwm: CwmTokens = {}
  const ok = walkProtoFields(buf, (entry) => {
    if (entry.wire !== 2 || entry.field !== 10) return 'next'
    const valid = walkProtoFields(entry.bytes, (token) => {
      if (token.wire !== 0) return 'next'
      if (token.field === 1) {
        const estimate = toNonNegativeCount(token.value)
        if (estimate > 0) cwm.cwmEstTokens = estimate
      } else if (token.field === 4 && token.value >= 16_384n && token.value <= 2_097_152n) {
        // Sanity check before conversion: accept non-preset limits (e.g. 786432), never clamp.
        cwm.cwmMaxTokens = Number(token.value)
      }
      return 'next'
    })
    return valid ? 'next' : 'invalid'
  })
  return ok ? cwm : undefined
}

function parseGenChatSubmessage(buf: Uint8Array): Omit<DecodedGenMetadataRecord, 'idx'> | undefined {
  let sawUsage = false
  let chatModelEnum: number | undefined
  const cwm: CwmTokens = {}
  let ttftSeconds = 0
  let streamSeconds = 0
  const stats: InternalUsageDecode = {
    inputTokens: 0,
    outputTokens: 0,
    cachedWriteTokens: 0,
    cachedReadTokens: 0,
    thoughtTokens: 0,
    textOutTokens: 0,
  }
  const ok = walkProtoFields(buf, (entry) => {
    if (entry.wire === 0) {
      if (entry.field === 3) chatModelEnum = toNonNegativeCount(entry.value)
      return 'next'
    }
    if (entry.wire !== 2) return 'next'
    const { field, bytes } = entry
    if (field === 4) {
      if (!parseModelUsageSubmessage(bytes, stats)) return 'invalid'
      sawUsage = true
    } else if (field === 9) {
      Object.assign(cwm, parseChatStartCwmTokens(bytes))
    } else if (field === 11) {
      const dur = parseSecondsAndNanos(bytes, false)
      if (dur !== undefined) ttftSeconds = dur
    } else if (field === 12) {
      const dur = parseSecondsAndNanos(bytes, false)
      if (dur !== undefined) streamSeconds = dur
    }
    return 'next'
  })
  if (!ok) return undefined
  if (!sawUsage && cwm.cwmEstTokens === undefined && cwm.cwmMaxTokens === undefined) return undefined
  const modelEnum = stats.modelEnum ?? chatModelEnum
  return {
    inputTokens: stats.inputTokens,
    outputTokens: stats.outputTokens,
    cachedWriteTokens: stats.cachedWriteTokens,
    cachedReadTokens: stats.cachedReadTokens,
    thoughtTokens: stats.thoughtTokens,
    textOutTokens: stats.textOutTokens,
    ...(modelEnum !== undefined ? { modelEnum } : {}),
    ...cwm,
    ttftSeconds,
    streamSeconds,
    wallSeconds: ttftSeconds + streamSeconds,
  }
}

/**
 * Decode full per-step token counts and timing (`f1`, `f6`, `f7`, `f9`) from `steps.metadata`.
 * @param metadata - raw Protobuf bytes from `steps.metadata`.
 * @returns decoded step metrics, or `undefined` if field `9` is absent or malformed.
 */
export function decodeStepMetadata(metadata: Uint8Array): Omit<DecodedStepRecord, 'idx'> | undefined {
  let found = false
  let startSec: number | undefined
  let firstSec: number | undefined
  let endSec: number | undefined
  const stats: InternalUsageDecode = {
    inputTokens: 0,
    outputTokens: 0,
    cachedWriteTokens: 0,
    cachedReadTokens: 0,
    thoughtTokens: 0,
    textOutTokens: 0,
  }
  const ok = walkProtoFields(metadata, (entry) => {
    if (entry.wire !== 2) return 'next'
    const { field, bytes } = entry
    if (field === 1) startSec = parseSecondsAndNanos(bytes, true)
    else if (field === 6) firstSec = parseSecondsAndNanos(bytes, true)
    else if (field === 7) endSec = parseSecondsAndNanos(bytes, true)
    else if (field === 9) {
      if (!parseModelUsageSubmessage(bytes, stats)) return 'invalid'
      found = true
    }
    return 'next'
  })
  if (!ok || !found) return undefined
  const ttftSeconds = startSec !== undefined && firstSec !== undefined && firstSec >= startSec ? firstSec - startSec : 0
  const streamSeconds = firstSec !== undefined && endSec !== undefined && endSec >= firstSec ? endSec - firstSec : 0
  const wallSeconds = startSec !== undefined && endSec !== undefined && endSec >= startSec ? endSec - startSec : 0
  return {
    inputTokens: stats.inputTokens,
    outputTokens: stats.outputTokens,
    cachedWriteTokens: stats.cachedWriteTokens,
    cachedReadTokens: stats.cachedReadTokens,
    thoughtTokens: stats.thoughtTokens,
    textOutTokens: stats.textOutTokens,
    ...(stats.modelEnum !== undefined ? { modelEnum: stats.modelEnum } : {}),
    ttftSeconds,
    streamSeconds,
    wallSeconds,
  }
}

/**
 * Decode real-time generation billing (`f1.4`), the optional context estimate and limit
 * (`f1.9.10.1`, `f1.9.10.4`), and streaming durations (`f1.11`, `f1.12`) from `gen_metadata.data`.
 * Committed by `agy` immediately when model generation finishes, before MCP tool execution.
 * @param data - raw Protobuf bytes from `gen_metadata.data`.
 * @returns decoded generation record, or `undefined` when `f1` is absent or malformed.
 */
export function decodeGenMetadata(data: Uint8Array): Omit<DecodedGenMetadataRecord, 'idx'> | undefined {
  let decoded: Omit<DecodedGenMetadataRecord, 'idx'> | undefined
  const ok = walkProtoFields(data, (entry) => {
    if (entry.wire !== 2 || entry.field !== 1) return 'next'
    decoded = parseGenChatSubmessage(entry.bytes)
    return 'next'
  })
  return ok ? decoded : undefined
}

/**
 * Read the current maximum completed model-step index (`step_type = 15, status = 3`).
 * @param dbPath - path to `<sessionId>.db`.
 * @returns maximum step `idx`, or `-1` when absent or empty.
 */
export function peekMaxModelStepIdx(dbPath: string): number {
  if (!existsSync(dbPath)) return -1
  const Database = loadDatabaseSync()
  if (Database === undefined) return -1
  try {
    const db = new Database(dbPath, { readOnly: true, timeout: 100 })
    try {
      const row = db.prepare('SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM steps WHERE step_type = 15 AND status = 3').get()
      const raw = row?.['maxIdx']
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
      if (typeof raw === 'bigint') return Number(raw)
      return -1
    } finally {
      db.close()
    }
  } catch {
    return -1
  }
}

/**
 * Read the current maximum `gen_metadata` row index.
 * @param dbPath - path to `<sessionId>.db`.
 * @returns maximum `gen_metadata.idx`, or `-1` when absent or empty.
 */
export function peekMaxGenMetadataIdx(dbPath: string): number {
  if (!existsSync(dbPath)) return -1
  const Database = loadDatabaseSync()
  if (Database === undefined) return -1
  try {
    const db = new Database(dbPath, { readOnly: true, timeout: 100 })
    try {
      const row = db.prepare('SELECT COALESCE(MAX(idx), -1) AS maxIdx FROM gen_metadata').get()
      const raw = row?.['maxIdx']
      if (typeof raw === 'number' && Number.isFinite(raw)) return raw
      if (typeof raw === 'bigint') return Number(raw)
      return -1
    } finally {
      db.close()
    }
  } catch {
    return -1
  }
}

function asBytes(raw: unknown): Uint8Array | undefined {
  if (raw instanceof Uint8Array) return raw
  if (ArrayBuffer.isView(raw)) return new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength)
  return undefined
}

function asIndex(raw: unknown): number | undefined {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw
  if (typeof raw === 'bigint') return Number(raw)
  return undefined
}

/**
 * Read all `gen_metadata` rows after `afterIdx` and decode their real-time billing records.
 * @param dbPath - path to `<sessionId>.db`.
 * @param afterIdx - exclusive lower-bound `gen_metadata.idx`.
 * @returns batch of generation records, or `undefined` when none exist.
 */
export function readGenMetadataAfter(dbPath: string, afterIdx: number): GenMetadataBatch | undefined {
  if (!existsSync(dbPath)) return undefined
  const Database = loadDatabaseSync()
  if (Database === undefined) return undefined
  try {
    const db = new Database(dbPath, { readOnly: true, timeout: 100 })
    try {
      const rows = db.prepare('SELECT idx, data FROM gen_metadata WHERE idx > ? ORDER BY idx ASC').all(afterIdx)
      let maxIdx = afterIdx
      const records: DecodedGenMetadataRecord[] = []
      for (const row of rows) {
        const idx = asIndex(row['idx'])
        const bytes = asBytes(row['data'])
        if (idx === undefined || bytes === undefined) continue
        if (idx > maxIdx) maxIdx = idx
        const decoded = decodeGenMetadata(bytes)
        if (decoded !== undefined) records.push({ idx, ...decoded })
      }
      return records.length > 0 ? { maxIdx, records } : undefined
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

/** Five counters `agy` bills for one generation. */
function billedTokenTotal(step: DecodedModelUsage): number {
  return step.inputTokens + step.outputTokens + step.cachedReadTokens + step.cachedWriteTokens + step.thoughtTokens
}

/** Sum decoded model steps into the usage reported for one DSH step. */
function sumDecodedUsage(steps: readonly DecodedModelUsage[]): NonNullable<AcpPromptResult['usage']> {
  let inputTokens = 0
  let outputTokens = 0
  let cachedReadTokens = 0
  let cachedWriteTokens = 0
  let thoughtTokens = 0
  for (const step of steps) {
    inputTokens += step.inputTokens
    outputTokens += step.outputTokens
    cachedReadTokens += step.cachedReadTokens
    cachedWriteTokens += step.cachedWriteTokens
    thoughtTokens += step.thoughtTokens
  }
  return {
    inputTokens,
    outputTokens,
    cachedReadTokens,
    cachedWriteTokens,
    thoughtTokens,
    totalTokens: inputTokens + cachedReadTokens + cachedWriteTokens + outputTokens,
  }
}

/** Completed model steps in one session DB, the only rows that carry billing. */
const MODEL_STEP_ROWS = 'SELECT idx, metadata FROM steps WHERE step_type = 15 AND status = 3'

/** Decode and aggregate raw `steps` rows; undecodable rows are skipped, not counted. */
function stepBatchFrom(rows: readonly Record<string, unknown>[], afterIdx: number): StepUsageBatch | undefined {
  let maxIdx = afterIdx
  const steps: DecodedStepRecord[] = []
  for (const row of rows) {
    const idx = asIndex(row['idx'])
    const bytes = asBytes(row['metadata'])
    if (idx === undefined || bytes === undefined) continue
    const decoded = decodeStepMetadata(bytes)
    if (decoded === undefined) continue
    if (idx > maxIdx) maxIdx = idx
    steps.push({ idx, ...decoded })
  }
  if (steps.length === 0) return undefined
  return { maxIdx, calls: steps.length, usage: sumDecodedUsage(steps), steps }
}

/**
 * Whether one session DB declares the `gen_metadata` real-time generation billing table.
 * Checks SQLite schema (`sqlite_master`) rather than row presence because `agy 1.5.27`
 * creates `<sessionId>.db` with an empty `gen_metadata` table on `session/new`; an old
 * `agy` has no `gen_metadata` table at all, so its `steps` table stays the only usage source.
 * @param dbPath - path to `<sessionId>.db`.
 * @returns true when the `gen_metadata` table exists in the DB schema.
 */
export function hasGenMetadata(dbPath: string): boolean {
  return detectUsageTableSource(dbPath) === 'gen'
}

/** Exclusive lower bounds in two independent index spaces. */
export interface UsageWatermark { gen: number; steps: number }

// On a resumed trajectory, a busy DB is not an empty one. Never use -1 on
// a failed snapshot: that would mistake old bills for this prompt's first bill.
export function usageWatermark(dbPath: string): UsageWatermark | undefined {
  const Database = loadDatabaseSync()
  if (!Database || !existsSync(dbPath)) return undefined
  try {
    const db = new Database(dbPath, { readOnly: true, timeout: 80 })
    try {
      db.exec('BEGIN')
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('gen_metadata','steps')").all().map(row => row.name)
      if (!tables.length) return undefined
      const gen = tables.includes('gen_metadata') ? asIndex(db.prepare('SELECT COALESCE(MAX(idx),-1) n FROM gen_metadata').get()?.n) : -1
      const steps = tables.includes('steps') ? asIndex(db.prepare('SELECT COALESCE(MAX(idx),-1) n FROM steps WHERE step_type=15 AND status=3').get()?.n) : -1
      db.exec('END')
      if (gen === undefined || steps === undefined || !Number.isSafeInteger(gen) || !Number.isSafeInteger(steps)) return undefined
      return { gen, steps }
    } finally { db.close() }
  } catch { return undefined }
}

/** Compare only this prompt's rows, in one read-only SQLite snapshot. A gap
 * from before session/load or a prior tool loop is never this turn's bill.
 * Missing tables, busy snapshots or ambiguous bills are not zero generations. */
export function readTurnUsageGap(dbPath: string, start: UsageWatermark, billedCalls = 0): StepUsageBatch | undefined {
  const Database = loadDatabaseSync()
  if (!Database || !Number.isSafeInteger(start.steps) || !Number.isSafeInteger(start.gen)) return undefined
  try {
    const db = new Database(dbPath, { readOnly: true, timeout: 0 })
    try {
      db.exec('BEGIN')
      // Normal case: we already emitted or staged every completed model call.
      // No protobuf or large blob crosses the SQLite/JS boundary on this path.
      const extra = db.prepare('SELECT 1 FROM steps WHERE idx > ? AND step_type = 15 AND status = 3 ORDER BY idx LIMIT 1 OFFSET ?').get(start.steps, billedCalls)
      if (!extra) return undefined
      const bills: DecodedModelUsage[] = []
      for (const row of db.prepare('SELECT data FROM gen_metadata WHERE idx > ? ORDER BY idx').iterate(start.gen)) {
        const bytes = asBytes(row.data)
        const bill = bytes && decodeGenMetadata(bytes)
        if (!bill) return undefined
        if (billedTokenTotal(bill) > 0) bills.push(bill)
      }
      if (bills.length < billedCalls) return undefined
      const rows = db.prepare(`${MODEL_STEP_ROWS} AND idx > ? ORDER BY idx`).iterate(start.steps)
      const steps: DecodedStepRecord[] = []
      for (const row of rows) {
        const idx = asIndex(row.idx)
        const bytes = asBytes(row.metadata)
        const decoded = bytes && decodeStepMetadata(bytes)
        if (idx === undefined || decoded === undefined) return undefined
        if (billedTokenTotal(decoded) > 0) steps.push({ idx, ...decoded })
      }
      db.exec('END')
      if (steps.length <= bills.length) return undefined
      // Only repair a missing tail. Mismatched counters mean we cannot tell a
      // missing middle row from reordering; never duplicate a later bill.
      for (const [i, bill] of bills.entries()) {
        const step = steps[i]!
        if (bill.inputTokens !== step.inputTokens || bill.outputTokens !== step.outputTokens
          || bill.cachedReadTokens !== step.cachedReadTokens || bill.cachedWriteTokens !== step.cachedWriteTokens
          || bill.thoughtTokens !== step.thoughtTokens) return undefined
      }
      const tail = steps.slice(bills.length)
      return { maxIdx: tail.at(-1)!.idx, calls: tail.length, steps: tail, usage: sumDecodedUsage(tail) }
    } finally { db.close() }
  } catch { return undefined }
}

function usageTableSource(db: InstanceType<DatabaseSync>): 'gen' | 'steps' | undefined {
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('gen_metadata', 'steps')",
  ).all()
  if (rows.some(row => row['name'] === 'gen_metadata')) return 'gen'
  return rows.some(row => row['name'] === 'steps') ? 'steps' : undefined
}

/**
 * Inspect `<sessionId>.db`'s schema to decide whether per-step usage comes from
 * `gen_metadata` (`'gen'`) or legacy `steps` (`'steps'`), returning `undefined`
 * when the file is missing, unreadable, or has not yet initialized either table.
 * @param dbPath - path to `<sessionId>.db`.
 * @returns `'gen'`, `'steps'`, or `undefined`.
 */
export function detectUsageTableSource(dbPath: string): 'gen' | 'steps' | undefined {
  if (!existsSync(dbPath)) return undefined
  const Database = loadDatabaseSync()
  if (Database === undefined) return undefined
  try {
    const db = new Database(dbPath, { readOnly: true, timeout: 100 })
    try {
      return usageTableSource(db)
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

// Cap each blob inside SQLite, before it is copied to JS. CASE (rather than WHERE)
// keeps oversized rows inside the row budget so they cannot force an unbounded scan.
const PROBE_BLOB_BYTES = 1_048_576
const PROBE_GEN_ROWS = `SELECT idx, CASE WHEN typeof(data) = 'blob' AND length(data) <= ? THEN data END AS bytes
  FROM gen_metadata`
const PROBE_STEP_ROWS = `SELECT idx, CASE WHEN typeof(metadata) = 'blob' AND length(metadata) <= ? THEN metadata END AS bytes
  FROM steps WHERE step_type = 15 AND status = 3`

/** Restore only the latest bill's context and estimate. An older bill can supply the window, never the context. */
function readProbeUsage(db: InstanceType<DatabaseSync>, probe: ContextProbe): void {
  const gen = usageTableSource(db) === 'gen'
  // Some checkpoint-only schemas have no usage column at all.
  if (!gen && !db.prepare("SELECT 1 FROM pragma_table_info('steps') WHERE name = 'metadata'").get()) return
  const source = gen ? PROBE_GEN_ROWS : PROBE_STEP_ROWS
  const decode: typeof decodeGenMetadata = gen ? decodeGenMetadata : decodeStepMetadata
  const tail = db.prepare(`${source} ORDER BY idx DESC LIMIT 8`).iterate(PROBE_BLOB_BYTES)
  let oldestIdx: number | undefined
  let canRestoreContext = true
  for (const row of tail) {
    oldestIdx = asIndex(row['idx'])
    const bytes = asBytes(row['bytes'])
    const bill = bytes === undefined ? undefined : decode(bytes)
    if (bill !== undefined && billedTokenTotal(bill) === 0) continue
    if (canRestoreContext && bill !== undefined) {
      const context = bill.inputTokens + bill.cachedReadTokens + bill.cachedWriteTokens
      if (context > 0 && Number.isSafeInteger(context)) probe.lastContextTokens = context
      if (bill.cwmEstTokens !== undefined) probe.cwmEstTokens = bill.cwmEstTokens
    }
    // An unreadable row may itself be billed. Only a confirmed zero is safe to skip.
    canRestoreContext = false
    if (!gen) return
    if (bill?.cwmMaxTokens !== undefined) {
      probe.cwmMaxTokens = bill.cwmMaxTokens
      return
    }
  }
  // Some sessions report the limit only on startup. Do not decode the same rows twice.
  if (!gen || oldestIdx === undefined || oldestIdx <= 0) return
  const head = db.prepare(`${PROBE_GEN_ROWS} WHERE idx < ? ORDER BY idx ASC LIMIT 4`).iterate(PROBE_BLOB_BYTES, oldestIdx)
  for (const row of head) {
    const bytes = asBytes(row['bytes'])
    if (bytes === undefined) continue
    const bill = decodeGenMetadata(bytes)
    if (bill?.cwmMaxTokens === undefined || billedTokenTotal(bill) === 0) continue
    probe.cwmMaxTokens = bill.cwmMaxTokens
    return
  }
}

/**
 * Observe completed `agy` checkpoints (step type 23, status 3) and optionally the
 * latest billed context in one read-only snapshot. A pending checkpoint or a later
 * non-checkpoint step must not advance the cursor past a delayed completion.
 * @param dbPath - path to `<sessionId>.db`.
 * @param afterCheckpointIdx - exclusive checkpoint cursor; omitted means start at -1.
 * @param includeUsage - false for steps whose billing was already decoded by the caller.
 * @returns observations, or `undefined` when SQLite or the checkpoint table is unavailable or busy.
 */
export function readContextProbe(dbPath: string, afterCheckpointIdx?: number, includeUsage = true): ContextProbe | undefined {
  const cursor = afterCheckpointIdx ?? -1
  if (!Number.isSafeInteger(cursor) || !existsSync(dbPath)) return undefined
  const Database = loadDatabaseSync()
  if (Database === undefined) return undefined
  try {
    const db = new Database(dbPath, { readOnly: true, timeout: 0 })
    try {
      if (includeUsage) db.exec('BEGIN')
      const row = db.prepare(`SELECT COALESCE(MAX(idx), ?) AS maxIdx, COUNT(*) AS count
        FROM steps WHERE step_type = 23 AND status = 3 AND idx > ?`).get(cursor, cursor)
      const checkpointMaxIdx = asIndex(row?.['maxIdx'])
      const newCheckpoints = asIndex(row?.['count'])
      if (checkpointMaxIdx === undefined || newCheckpoints === undefined) return undefined
      const probe: ContextProbe = { checkpointMaxIdx, newCheckpoints }
      if (includeUsage) {
        readProbeUsage(db, probe)
        db.exec('END')
      }
      return probe
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

/**
 * Count all completed internal `STEP_TYPE_CHECKPOINT` steps (23, status 3).
 * @param dbPath - path to `<sessionId>.db`.
 * @returns the count, or `0` when unavailable for backward compatibility. Use
 * {@link readContextProbe} for a cursor that distinguishes unavailable from empty.
 */
export function countCheckpointSteps(dbPath: string): number {
  return readContextProbe(dbPath, -1, false)?.newCheckpoints ?? 0
}

/**
 * Read per-step usage from `gen_metadata` after `afterIdx`, dropping the rows whose five
 * token counters are all zero: they belong to failed or refused requests that never
 * produced a model step. The cursor still advances past them, so a zero row is read once.
 * @param dbPath - path to `<sessionId>.db`.
 * @param afterIdx - exclusive lower-bound `gen_metadata.idx`.
 * @returns the billed rows with their aggregate and the cursor to resume from, or
 * `undefined` when the table is absent or holds no row after the cursor.
 */
export function readGenUsageAfter(dbPath: string, afterIdx: number): GenUsageBatch | undefined {
  const batch = readGenMetadataAfter(dbPath, afterIdx)
  if (batch === undefined) return undefined
  const steps = batch.records.filter(record => billedTokenTotal(record) > 0)
  return {
    maxIdx: batch.maxIdx,
    rows: batch.records.length,
    calls: steps.length,
    usage: sumDecodedUsage(steps),
    steps,
  }
}

/**
 * Read and sum all completed model steps (`step_type = 15, status = 3`) after `afterIdx`.
 * @param dbPath - path to `<sessionId>.db`.
 * @param afterIdx - exclusive lower-bound step `idx`.
 * @returns aggregated batch with individual step records, or `undefined` when none exist.
 */
export function readModelStepsAfter(dbPath: string, afterIdx: number): StepUsageBatch | undefined {
  if (!existsSync(dbPath)) return undefined
  const Database = loadDatabaseSync()
  if (Database === undefined) return undefined
  try {
    const db = new Database(dbPath, { readOnly: true, timeout: 100 })
    try {
      const rows = db.prepare(`${MODEL_STEP_ROWS} AND idx > ? ORDER BY idx ASC`).all(afterIdx)
      return stepBatchFrom(rows, afterIdx)
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

/**
 * Read the highest-`idx` completed model steps, oldest first: the tail a session DB
 * can end with steps `gen_metadata` never billed.
 * @param dbPath - path to `<sessionId>.db`.
 * @param limit - how many steps of the tail to read.
 * @returns the tail batch, or `undefined` when no step exists.
 */
export function readModelStepTail(dbPath: string, limit: number): StepUsageBatch | undefined {
  if (limit <= 0) return undefined
  if (!existsSync(dbPath)) return undefined
  const Database = loadDatabaseSync()
  if (Database === undefined) return undefined
  try {
    const db = new Database(dbPath, { readOnly: true, timeout: 100 })
    try {
      const rows = db.prepare(`${MODEL_STEP_ROWS} ORDER BY idx DESC LIMIT ?`).all(limit)
      return stepBatchFrom(rows.reverse(), -1)
    } finally {
      db.close()
    }
  } catch {
    return undefined
  }
}

/**
 * Whether a reasoning effort represents High or higher (`high`, `xhigh`) where
 * zero-thought non-trivial output is a shadow-degradation indicator.
 * @param effort - reasoning effort id.
 * @returns true for `high` and `xhigh`.
 */
export function isHighReasoningEffort(effort: string | undefined): boolean {
  return effort === 'high' || effort === 'xhigh' || effort === 'max'
}

/**
 * Resolve which Gemini 4 flagship family one model id belongs to, excluding
 * orchestrator wrapper models that dispatch across heterogeneous sub-models.
 * @param model - model id or display name.
 * @returns the flagship family id, or undefined for other models.
 */
export function gemini4Family(model: string): Gemini4Family | undefined {
  if (/orchestrator/i.test(model)) return undefined
  if (/hydrogen/i.test(model)) return 'hydrogen'
  if (/neon/i.test(model)) return 'neon'
  if (/carbon/i.test(model)) return 'carbon'
  if (/argon/i.test(model)) return 'argon'
  return undefined
}

/**
 * Whether one model id belongs to the Gemini 4 flagship families (`gemini-4-argon`,
 * `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`) that the route-health
 * fingerprint monitors. Orchestrator wrapper models (e.g. `gemini-pro-orchestrator-neon`)
 * are explicitly excluded because they dispatch across heterogeneous sub-models.
 * @param model - model id or display name.
 * @returns true for Argon, Carbon, Gemini 4 Neon, or Gemini 4 Hydrogen variants.
 */
export function isGemini4Flagship(model: string): boolean {
  return gemini4Family(model) !== undefined
}

/**
 * Whether one Gemini 4 flagship belongs to the high-throughput Hydrogen tier
 * whose healthy decode speed naturally reaches 160-320 tok/s and TTFT ~3-4.5s.
 * @param model - model id or display name.
 * @returns true for Gemini 4 Hydrogen variants.
 */
export function isHighSpeedGemini4(model: string): boolean {
  return gemini4Family(model) === 'hydrogen'
}

/**
 * Evaluate the 5-dimensional physical shadow-degradation fingerprint on one model step.
 * Gemini 4 flagship (`gemini-4-argon`, `gemini-4-carbon`, `gemini-4-neon`, `gemini-4-hydrogen`)
 * requests with non-zero billing are evaluated; a total score `>= 3` diagnoses upstream
 * fallback routing while keeping single borderline metrics below threshold.
 * `block_cache` is only corroborating evidence, so signals consisting solely of it never degrade
 * on their own.
 * @param input - step metrics, pre-send context estimate, and prior same-session cache state.
 * @returns scored fingerprint verdict and matched signals.
 */
export function evaluateDegradeFingerprint(input: DegradeFingerprintInput): DegradeFingerprintResult {
  const { step } = input
  const contextTokens = Math.max(0, step.inputTokens) + Math.max(0, step.cachedReadTokens)
  const rawStreamTps = step.streamSeconds > 0.05 && step.textOutTokens > 0 ? step.textOutTokens / step.streamSeconds : 0
  const rawWallTps = step.wallSeconds > 0.05 && step.outputTokens > 0 ? step.outputTokens / step.wallSeconds : 0
  const streamTps = Math.round(rawStreamTps * 10) / 10
  const wallTps = Math.round(rawWallTps * 10) / 10
  const ttftSeconds = Math.round(Math.max(0, step.ttftSeconds) * 100) / 100
  const blockAlignedCache = step.cachedReadTokens >= 4_096 && step.cachedReadTokens % 2048 === 0
  const exactPrefixCache = step.cachedReadTokens > 0 && step.cachedReadTokens % 2048 !== 0

  const family = gemini4Family(input.model)
  if (family === undefined || (contextTokens === 0 && step.outputTokens === 0)) {
    return {
      evaluated: false,
      degraded: false,
      score: 0,
      signals: [],
      streamTps,
      wallTps,
      ttftSeconds,
      thoughtTokens: step.thoughtTokens,
      contextTokens,
      blockAlignedCache: false,
      exactPrefixCache: false,
    }
  }

  let score = 0
  const signals: DegradeSignal[] = []

  // F1: Hard 128K head-slice truncation (`127,997` ceiling on the fallback pool, +5).
  const near128kCap = contextTokens >= 127_950 && contextTokens <= 128_000 && !exactPrefixCache
  if (
    near128kCap
    && (
      (input.cwmEstTokens !== undefined && input.cwmEstTokens >= 140_000)
      || (input.prevTotalInput !== undefined && input.prevTotalInput >= 140_000)
      || blockAlignedCache
    )
  ) {
    score += 5
    const origin = input.cwmEstTokens ?? input.prevTotalInput ?? contextTokens
    signals.push({
      kind: 'context_truncated',
      points: 5,
      detail: `${Math.round(origin / 1000)}K→128K`,
      ...(input.cwmEstTokens !== undefined ? { cwmEstTokens: input.cwmEstTokens } : {}),
    })
  }

  // F2: Same-session KV cache cliff + stripped Argon thoughtSignature shrinkage (+4),
  // excluding legitimate client-side trajectory compaction where `cwmEstTokens` also drops.
  const uncompactedSession = input.cwmEstTokens !== undefined
    ? (input.prevTotalInput !== undefined && input.cwmEstTokens >= input.prevTotalInput)
    : (input.prevTotalInput !== undefined && contextTokens >= input.prevTotalInput * 0.65)
  if (
    contextTokens > 0
    && input.prevCacheRead !== undefined
    && input.prevCacheRead >= 16_000
    && step.cachedReadTokens === 0
    && input.prevTotalInput !== undefined
    && input.prevTotalInput - contextTokens >= 2_000
    && uncompactedSession
  ) {
    const dropped = input.prevTotalInput - contextTokens
    score += 4
    signals.push({
      kind: 'cache_cliff',
      points: 4,
      detail: `-${(dropped / 1000).toFixed(1)}K`,
      droppedTokens: dropped,
    })
  }

  // F3: Wall-clock decode speed above the family's ceiling (+2). Text-only stream speed is not
  // judged: text that follows thinking or a tool call often arrives in one burst, so its
  // stream window can be near zero on a healthy route.
  const wallCeiling = input.fastDecodeWallTps?.[family] ?? DEFAULT_FAST_DECODE_WALL_TPS[family]
  if (wallCeiling > 0 && step.outputTokens >= 350 && rawWallTps >= wallCeiling) {
    score += 2
    signals.push({
      kind: 'fast_decode',
      points: 2,
      detail: `${Math.round(rawWallTps)} tok/s`,
      streamTps,
      wallTps,
    })
  }

  // F4: 2048-token block-quantized KV cache granularity (+2 single, +3 consecutive).
  if (blockAlignedCache) {
    const consecutiveBlocks = (input.priorBlockAlignedCount ?? 0) + 1
    const pts = consecutiveBlocks >= 2 ? 3 : 2
    score += pts
    signals.push({
      kind: 'block_cache',
      points: pts,
      detail: String(step.cachedReadTokens),
      cachedReadTokens: step.cachedReadTokens,
      consecutiveBlocks,
    })
  }

  // F5: Zero thinking under High / XHigh / Max effort.
  if (isHighReasoningEffort(input.effort)) {
    const nonTrivialZeroThought = step.thoughtTokens === 0
      && (step.outputTokens >= 60 || (input.isToolStep === true && step.outputTokens > 0))
    if (nonTrivialZeroThought) {
      const pts = (step.ttftSeconds > 0 && step.ttftSeconds < 15) || blockAlignedCache ? 3 : 2
      score += pts
      signals.push({
        kind: 'shallow_thought',
        points: pts,
        detail: '0 tok',
        thoughtTokens: 0,
        ttftSeconds,
      })
    }
  }

  // Truncation proves the model never saw the full request. Every other signal also appears on
  // healthy routes (cache expiry, fast families, adaptive thinking), so it needs a second one.
  const truncated = signals.some(signal => signal.kind === 'context_truncated')

  return {
    evaluated: true,
    degraded: truncated || signals.length >= 2,
    score,
    signals,
    streamTps,
    wallTps,
    ttftSeconds,
    thoughtTokens: step.thoughtTokens,
    contextTokens,
    blockAlignedCache,
    exactPrefixCache,
  }
}
