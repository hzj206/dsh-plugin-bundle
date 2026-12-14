/** Short-lived billing metadata, independent of ACP session/trajectory reuse. */
import { createHash } from 'node:crypto'
import { readFileSync, statSync } from 'node:fs'
import { atomicWriteJson } from './account-health.ts'

const MAX_ROWS = 256
const TTL = 7 * 24 * 60 * 60_000
const digest = (parts: readonly string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex')
const validDigest = (v: unknown) => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v)
interface Row { owner: string; binary: string; build: string; model: string; tokens: number; at: number }

/** Never use the account key alone: a slot can be imported, moved or reused.
 * This metadata contains no task text, tokens from auth, email or raw paths. */
export function windowOwner(id: string, home: string, email: string | undefined, mode: string): string | undefined {
  return email?.trim() ? digest([id, home, email.trim().toLowerCase(), mode]) : undefined
}

export function windowBinary(signature?: string, sha256?: string): string | undefined {
  return signature && sha256 && validDigest(sha256) ? digest([signature, sha256]) : undefined
}

export function validWindow(tokens: number): boolean {
  return Number.isSafeInteger(tokens) && tokens >= 16_384 && tokens <= 2_097_152
}

/** Capacity hints never authorize a larger single input or a session/load. */
export class WindowObservations {
  private rows: Row[] = []
  constructor(private readonly path: string) {
    try {
      if (statSync(path).size > 256 * 1024) return
      const raw: unknown = JSON.parse(readFileSync(path, 'utf8'))
      if (!Array.isArray(raw)) return
      for (const row of raw.slice(-MAX_ROWS)) {
        if (!row || !validDigest(row.owner) || !validDigest(row.binary) || !validDigest(row.build)
          || !validWindow(row.tokens) || typeof row.model !== 'string' || !/^[\w.:/-]{1,128}$/.test(row.model)
          || !Number.isSafeInteger(row.at) || !this.fresh(row.at)) continue
        const { owner, binary, build, model, tokens, at } = row
        this.rows.push({ owner, binary, build, model, tokens, at })
      }
    } catch { /* absent or corrupt optional metadata */ }
  }

  fresh(at: number): boolean { const age = Date.now() - at; return age >= 0 && age < TTL }
  get empty(): boolean { return !this.rows.length }
  has(owner: string): boolean { return this.rows.some(r => r.owner === owner && this.fresh(r.at)) }
  read(owner: string, binary: string, buildId?: string): Row[] {
    const build = buildId && digest([buildId])
    return this.rows.filter(r => r.owner === owner && r.binary === binary && (!build || r.build === build) && this.fresh(r.at))
  }
  forget(owner?: string): void {
    if (!owner || !this.rows.some(r => r.owner === owner)) return
    this.rows = this.rows.filter(r => r.owner !== owner)
    atomicWriteJson(this.path, this.rows)
  }
  remember(owner: string, binary: string, buildId: string, model: string, tokens: number, at: number): void {
    if (!validWindow(tokens) || !/^[\w.:/-]{1,128}$/.test(model)) return
    const build = digest([buildId])
    // One current build per account. Avoid a JSON write on every tool round.
    const same = this.rows.find(r => r.owner === owner && r.binary === binary && r.build === build && r.model === model)
    if (same?.tokens === tokens && this.fresh(same.at) && at - same.at < 3_600_000) return
    this.rows = this.rows.filter(r => this.fresh(r.at) && (r.owner !== owner
      || (r.binary === binary && r.build === build && r.model !== model))).slice(1 - MAX_ROWS)
    this.rows.push({ owner, binary, build, model, tokens, at })
    atomicWriteJson(this.path, this.rows)
  }
}
