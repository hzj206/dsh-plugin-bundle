/**
 * Durable DSH-to-ACP session bindings, kept in `session-index.json` under the
 * primary account's Gemini home. The index lets a restarted provider resume an
 * ACP session with `session/load` instead of replaying the whole transcript, so
 * it survives both process restarts and capacity eviction.
 *
 * The file is a cache, never the source of truth: unreadable entries are skipped
 * and a failed write falls back cleanly to the in-memory sessions.
 * @module dsh-llm-antigravity-acp/session-store
 */

import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { asEngineMode, type EngineMode } from './config.ts'
import type { BridgeTool } from './mcp-bridge.ts'

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function parseBridgeTool(raw: unknown): BridgeTool | undefined {
  if (!isPlainRecord(raw)) return undefined
  if (
    typeof raw['name'] !== 'string' || raw['name'].length === 0
    || typeof raw['description'] !== 'string'
    || !isPlainRecord(raw['inputSchema'])
  ) {
    return undefined
  }
  const meta = isPlainRecord(raw['_meta']) ? raw['_meta'] : undefined
  return {
    name: raw['name'],
    description: raw['description'],
    inputSchema: raw['inputSchema'],
    ...(meta !== undefined ? { _meta: meta } : {}),
  }
}

/** Maximum durable DSH -> ACP session bindings retained in `session-index.json`. */
const MAX_PERSISTED_SESSIONS = 128

/** Durable DSH-to-ACP session binding stored in `session-index.json` for `session/load` resumption. */
export interface PersistedSessionEntry {
  acpSessionId: string
  accountId: string
  engineMode?: EngineMode
  promptCloak?: boolean
  sessionCwd?: string
  systemHash: string
  leadingSystemText?: string
  lastSystemText?: string
  pendingNextPromptText?: string[]
  /** Cursor in the DSH surface; not an acknowledgement of every original history byte. */
  knownIds: string[]
  userPrefixHash?: string
  buildId?: string
  checkpointCursor?: number
  lastContextTokens?: number
  replayReduced?: boolean
  advertisedTools: BridgeTool[]
  knownTools: [string, string][]
  issuedIds: string[]
  updatedAt: number
}

/** Reader and writer of the session index file. */
export class SessionStore {
  private readonly entries = new Map<string, PersistedSessionEntry>()

  private batchDepth = 0
  private pendingWrite = false

  /** Synchronous only: publish a group of shutdown/eviction changes as a
   * single atomic snapshot, without a timer or a durability gap after return. */
  batch(apply: () => void): void {
    this.batchDepth++
    try { apply() } finally {
      if (--this.batchDepth === 0 && this.pendingWrite) this.flush()
    }
  }

  /** @param filePath - absolute path of `session-index.json`. */
  constructor(private readonly filePath: string) {
    this.load()
  }

  /**
   * Binding recorded for one DSH session.
   * @param dshSessionId - DSH session id.
   * @returns the binding, or undefined when the session has none.
   */
  get(dshSessionId: string): PersistedSessionEntry | undefined {
    return this.entries.get(dshSessionId)
  }

  /**
   * Record one binding and rewrite the index.
   * @param dshSessionId - DSH session id.
   * @param entry - the binding without its timestamp.
   */
  save(dshSessionId: string, entry: Omit<PersistedSessionEntry, 'updatedAt'>): void {
    this.entries.set(dshSessionId, { ...entry, updatedAt: Date.now() })
    this.flush()
  }

  /**
   * Drop one binding, rewriting the index only when it was recorded.
   * @param dshSessionId - DSH session id, or undefined when the session has none.
   */
  forget(dshSessionId: string | undefined): void {
    if (dshSessionId === undefined) return
    if (this.entries.delete(dshSessionId)) this.flush()
  }

  /** A reused slot id is not proof of continuity across a home/identity change. */
  forgetAccount(accountId: string): void {
    let changed = false
    for (const [sid, entry] of this.entries) {
      if (entry.accountId !== accountId) continue
      this.entries.delete(sid)
      changed = true
    }
    if (changed) this.flush()
  }

  private load(): void {
    if (!existsSync(this.filePath)) return
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, 'utf8')) as unknown
      if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return
      for (const [dshId, raw] of Object.entries(parsed as Record<string, unknown>)) {
        if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) continue
        const rec = raw as Record<string, unknown>
        if (
          typeof rec['acpSessionId'] !== 'string'
          || typeof rec['accountId'] !== 'string'
          || typeof rec['systemHash'] !== 'string'
          || !Array.isArray(rec['knownIds'])
        ) continue
        const engineMode = asEngineMode(rec['engineMode'])
        const promptCloak = typeof rec['promptCloak'] === 'boolean' ? rec['promptCloak'] : undefined
        const sessionCwd = typeof rec['sessionCwd'] === 'string' && rec['sessionCwd'].length > 0 ? rec['sessionCwd'] : undefined
        const leadingSystemText = typeof rec['leadingSystemText'] === 'string' ? rec['leadingSystemText'] : undefined
        const lastSystemText = typeof rec['lastSystemText'] === 'string' ? rec['lastSystemText'] : undefined
        const pendingNextPromptText = Array.isArray(rec['pendingNextPromptText'])
          ? (rec['pendingNextPromptText'] as unknown[]).filter((x): x is string => typeof x === 'string' && x.length > 0)
          : undefined
        this.entries.set(dshId, {
          acpSessionId: rec['acpSessionId'],
          accountId: rec['accountId'],
          ...(engineMode !== undefined ? { engineMode } : {}),
          ...(promptCloak !== undefined ? { promptCloak } : {}),
          ...(sessionCwd !== undefined ? { sessionCwd } : {}),
          systemHash: rec['systemHash'],
          ...(leadingSystemText !== undefined ? { leadingSystemText } : {}),
          ...(lastSystemText !== undefined ? { lastSystemText } : {}),
          ...(pendingNextPromptText !== undefined && pendingNextPromptText.length > 0 ? { pendingNextPromptText } : {}),
          knownIds: rec['knownIds'].filter((x): x is string => typeof x === 'string'),
          ...(typeof rec.userPrefixHash === 'string' ? { userPrefixHash: rec.userPrefixHash } : {}),
          ...(typeof rec.buildId === 'string' ? { buildId: rec.buildId } : {}),
          ...(typeof rec.checkpointCursor === 'number' && Number.isSafeInteger(rec.checkpointCursor) && rec.checkpointCursor >= -1
            ? { checkpointCursor: rec.checkpointCursor } : {}),
          ...(typeof rec.lastContextTokens === 'number' && Number.isSafeInteger(rec.lastContextTokens) && rec.lastContextTokens > 0
            ? { lastContextTokens: rec.lastContextTokens } : {}),
          ...(rec.replayReduced === true ? { replayReduced: true } : {}),
          advertisedTools: Array.isArray(rec['advertisedTools'])
            ? (rec['advertisedTools'] as unknown[]).flatMap((item) => {
                const tool = parseBridgeTool(item)
                return tool !== undefined ? [tool] : []
              })
            : [],
          knownTools: Array.isArray(rec['knownTools'])
            ? (rec['knownTools'] as unknown[]).filter(
                (pair): pair is [string, string] => Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string',
              )
            : [],
          issuedIds: Array.isArray(rec['issuedIds']) ? rec['issuedIds'].filter((x): x is string => typeof x === 'string') : [],
          updatedAt: typeof rec['updatedAt'] === 'number' && Number.isFinite(rec['updatedAt']) ? rec['updatedAt'] : 0,
        })
      }
    } catch {
      // Corrupt or outdated index file: start fresh without interrupting startup.
    }
  }

  private flush(): void {
    if (this.batchDepth) { this.pendingWrite = true; return }
    this.pendingWrite = false
    let tmp: string | undefined
    try {
      if (this.entries.size > MAX_PERSISTED_SESSIONS) {
        const sorted = [...this.entries.entries()].sort((a, b) => a[1].updatedAt - b[1].updatedAt)
        while (this.entries.size > MAX_PERSISTED_SESSIONS && sorted.length > 0) {
          const oldest = sorted.shift()
          if (oldest !== undefined) this.entries.delete(oldest[0])
        }
      }
      mkdirSync(dirname(this.filePath), { recursive: true })
      const out: Record<string, PersistedSessionEntry> = {}
      for (const [k, v] of this.entries.entries()) out[k] = v
      tmp = `${this.filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      writeFileSync(tmp, JSON.stringify(out), { encoding: 'utf8', mode: 0o600 })
      renameSync(tmp, this.filePath)
    } catch {
      if (tmp !== undefined) {
        try { unlinkSync(tmp) } catch { /* best-effort cleanup */ }
      }
      // Best-effort cache index; failure falls back cleanly to in-memory sessions.
    }
  }
}
