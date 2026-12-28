/**
 * Shared file-slot resolution for Antigravity CLI's two independent OAuth
 * channels: legacy (`antigravity-oauth-token`) and 2.40+ Unified
 * (`antigravity-oauth-token-unified` + `-session` marker).
 *
 * Only the active channel may cross the CLI/ACP boundary so switching between
 * legacy and Unified logins never revives an older credential from the
 * inactive slot.
 * @module dsh-llm-antigravity-acp/credential-files
 */

import { randomBytes } from 'node:crypto'
import { chmodSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

/** Legacy OAuth token filename used by `agy` (< 1.5.28 or `AGY_UNIFIED_LOGIN=0`). */
export const LEGACY_TOKEN_FILE = 'antigravity-oauth-token'
/** Unified 2.40+ OAuth token filename used by `agy` (>= 1.5.28 with Unified login). */
export const UNIFIED_TOKEN_FILE = `${LEGACY_TOKEN_FILE}-unified`
/** File-backed Unified session marker placed beside the active Unified token file. */
export const UNIFIED_MARKER_FILE = `${UNIFIED_TOKEN_FILE}-session`
/** Desktop keychain/WinCred Unified session marker under `<homeDir>/.gemini/`. */
export const DESKTOP_UNIFIED_MARKER = 'antigravity-unified-session'
/** Provenance marker distinguishing a CLI-synced sandbox from a manually seeded one. */
const CLI_OWNER_MARKER = '.dsh-cli-login'

/** Metadata of one non-empty regular OAuth token file on disk. */
export interface TokenFileStat {
  path: string
  mtimeMs: number
}

/** Resolved active-channel token file state for one account layout. */
export interface ResolvedLoginFiles {
  enabled: boolean
  forced: boolean
  desktop: boolean
  unified: boolean
  name: typeof LEGACY_TOKEN_FILE | typeof UNIFIED_TOKEN_FILE
  cliDir: string
  cli: TokenFileStat | undefined
  hasCli: boolean
  app: TokenFileStat | undefined
  newest: TokenFileStat | undefined
  signedOut: boolean
}

function regular(path: string) {
  const stat = lstatSync(path, { throwIfNoEntry: false })
  if (stat && !stat.isFile()) throw new Error(`Antigravity login entry is not a regular file: ${path}`)
  return stat
}

function token(dir: string, name: string): TokenFileStat | undefined {
  const path = join(dir, name)
  const stat = regular(path)
  return stat && stat.size > 0 ? { path, mtimeMs: stat.mtimeMs } : undefined
}

function safeToken(dir: string, name: string): TokenFileStat | undefined {
  try {
    return token(dir, name)
  } catch {
    return undefined
  }
}

function safeRegular(path: string): boolean {
  try {
    return !!regular(path)
  } catch {
    return false
  }
}

/** Whether Unified 2.40+ OAuth is enabled by the given environment (default true when unset). */
export function unifiedEnabled(env: NodeJS.ProcessEnv = {}): boolean {
  return /^(?:1|true|on)?$/i.test((env.AGY_UNIFIED_LOGIN ?? process.env.AGY_UNIFIED_LOGIN ?? '').trim())
}

/**
 * Whether the account uses a file-backed Unified session marker (without a
 * desktop keychain/WinCred Unified session marker).
 */
export function hasFileSession(homeDir: string, env: NodeJS.ProcessEnv = {}): boolean {
  const base = join(homeDir, '.gemini')
  try {
    return unifiedEnabled(env)
      && !regular(join(base, DESKTOP_UNIFIED_MARKER))
      && !!regular(join(base, 'antigravity-cli', UNIFIED_MARKER_FILE))
  } catch {
    return false
  }
}

/**
 * Resolve the active OAuth token slot (Unified vs. legacy) and newest readable
 * token file across the account's ACP `appDir` and `<homeDir>/.gemini/*` dirs.
 * The CLI's session marker selects the slot even when the inactive file has a
 * newer timestamp.
 */
export function loginFiles(appDir: string, homeDir: string, env: NodeJS.ProcessEnv = {}): ResolvedLoginFiles {
  const base = join(homeDir, '.gemini')
  const cliDir = join(base, 'antigravity-cli')
  const agyDir = join(base, 'agy')
  const otherDir = join(base, 'antigravity')
  const enabled = unifiedEnabled(env)
  const forced = (env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE ?? process.env.AGY_CLI_FORCE_FILE_TOKEN_STORAGE) === '1'
  const desktop = !forced && enabled && safeRegular(join(base, DESKTOP_UNIFIED_MARKER))
  const cliMarked = safeRegular(join(cliDir, UNIFIED_MARKER_FILE))
  const appMarked = safeRegular(join(appDir, UNIFIED_MARKER_FILE))
  const cliLegacy = safeToken(cliDir, LEGACY_TOKEN_FILE)
  const cliUnified = safeToken(cliDir, UNIFIED_TOKEN_FILE)
  const hasCli = cliMarked || cliLegacy !== undefined || cliUnified !== undefined
  const otherMarked = !hasCli && (safeRegular(join(otherDir, UNIFIED_MARKER_FILE)) || safeRegular(join(agyDir, UNIFIED_MARKER_FILE)))

  let unified = false
  if (enabled) {
    if (desktop) {
      unified = true
    } else if (hasCli) {
      unified = cliMarked || (cliLegacy === undefined && cliUnified !== undefined)
    } else if (otherMarked || appMarked) {
      unified = true
    } else {
      const anyLegacy = safeToken(appDir, LEGACY_TOKEN_FILE) !== undefined
        || safeToken(agyDir, LEGACY_TOKEN_FILE) !== undefined
        || safeToken(otherDir, LEGACY_TOKEN_FILE) !== undefined
      const anyUnified = safeToken(appDir, UNIFIED_TOKEN_FILE) !== undefined
        || safeToken(agyDir, UNIFIED_TOKEN_FILE) !== undefined
        || safeToken(otherDir, UNIFIED_TOKEN_FILE) !== undefined
      unified = !anyLegacy && anyUnified
    }
  }

  const name = unified ? UNIFIED_TOKEN_FILE : LEGACY_TOKEN_FILE
  const cli = unified ? cliUnified : cliLegacy
  const signedOut = !desktop && cli === undefined && ((cliMarked && enabled) || safeRegular(join(appDir, CLI_OWNER_MARKER)))

  let other: TokenFileStat | undefined
  if (!hasCli) {
    const candidates = [agyDir, otherDir]
    for (const dir of candidates) {
      const dirMarked = safeRegular(join(dir, UNIFIED_MARKER_FILE))
      if (!enabled || desktop || dirMarked === unified || (!dirMarked && unified && safeToken(dir, LEGACY_TOKEN_FILE) === undefined)) {
        const found = safeToken(dir, name)
        if (found !== undefined && (other === undefined || found.mtimeMs > other.mtimeMs)) {
          other = found
        }
      }
    }
  }
  const source = cli ?? other
  // Don't revive a previous account from an inactive ACP slot after a CLI channel switch.
  const switching = enabled && !desktop && hasCli && (appMarked !== unified)
  const app = !switching && (!hasCli || cli !== undefined) ? safeToken(appDir, name) : undefined
  const newest = signedOut
    ? undefined
    : (app !== undefined && (source === undefined || app.mtimeMs > source.mtimeMs) ? app : source)

  return { enabled, forced, desktop, unified, name, cliDir, cli, hasCli, app, newest, signedOut }
}

/** Publish only a complete private copy without following an existing destination symlink. */
function publishTokenFile(source: TokenFileStat, destination: string, previous: TokenFileStat | undefined): void {
  if (source.path === destination || (previous !== undefined && source.mtimeMs <= previous.mtimeMs)) return
  mkdirSync(dirname(destination), { recursive: true, mode: 0o700 })
  const temp = `${destination}.${process.pid}.${Date.now()}.${randomBytes(4).toString('hex')}.tmp`
  try {
    const data = readFileSync(source.path)
    if (data.length === 0) return
    if (previous !== undefined && source.mtimeMs - previous.mtimeMs < 1) {
      try {
        if (data.equals(readFileSync(destination))) return
      } catch {
        // Destination vanished; continue publishing.
      }
    }
    writeFileSync(temp, data, { mode: 0o600 })
    try { chmodSync(temp, 0o600) } catch { /* Mode bits are advisory on Windows. */ }
    const seconds = source.mtimeMs / 1000
    try { utimesSync(temp, seconds, seconds) } catch { /* Best-effort mtime preserve. */ }
    renameSync(temp, destination)
  } catch (error) {
    try { rmSync(temp, { force: true }) } catch { /* best-effort cleanup */ }
    throw error
  }
}

/** Ensure the Unified session marker in `dir` matches `unified`. */
export function setUnifiedMarker(dir: string, unified: boolean): void {
  const path = join(dir, UNIFIED_MARKER_FILE)
  const exists = safeRegular(path)
  if (unified && !exists) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    writeFileSync(path, '', { mode: 0o600 })
    try { chmodSync(path, 0o600) } catch { /* Mode bits are advisory on Windows. */ }
  } else if (!unified && exists) {
    try { rmSync(path, { force: true }) } catch { /* best-effort cleanup */ }
  }
}

function canonical(path: string): string {
  const absolute = realpathSync(resolve(path))
  return process.platform === 'win32' ? absolute.toLowerCase() : absolute
}

function requireChild(root: string, dir: string): void {
  const rel = relative(canonical(root), canonical(dir))
  if (!rel || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error('Antigravity login directory escapes the account sandbox.')
  }
}

/**
 * Seed or refresh the isolated active OAuth token file (`antigravity-oauth-token`
 * or `antigravity-oauth-token-unified`) under `<home>/agy` from the account's
 * CLI home (`<userHome>/.gemini/*`), preserving any newer refreshed copy already
 * present in `<home>/agy`.
 */
export function syncOAuthTokenFiles(
  home: string,
  userHome: string = homedir(),
  env: NodeJS.ProcessEnv = {},
): boolean {
  const appDir = join(home, 'agy')
  const files = loginFiles(appDir, userHome, env)
  const { newest, name, unified } = files
  if (newest === undefined) {
    return !files.signedOut || (!files.forced && !files.hasCli)
  }
  if (lstatSync(appDir, { throwIfNoEntry: false })) requireChild(home, appDir)
  publishTokenFile(newest, join(appDir, name), files.app)
  if (files.enabled && !files.desktop) setUnifiedMarker(appDir, unified)
  return true
}
