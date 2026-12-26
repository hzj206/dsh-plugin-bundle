/**
 * DeepSeek Harness primary-model provider for Google Antigravity.
 *
 * The plugin drives the locally installed, signed-in official CLI through its
 * Agent Client Protocol server (`agy acp`), exposes DSH tools to the agent
 * through a loopback MCP bridge, and registers the `antigravity` route with
 * the LLM service so Gemini and Claude models appear in the model picker
 * beside every other provider.
 * @module dsh-llm-antigravity-acp
 */

import { spawn as nodeSpawn } from 'node:child_process'
import { homedir } from 'node:os'
import type { Context } from '@deepseek-ai/cordis'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { accountVisibleModels, cliEnv, pluginHome } from './accounts.ts'
import { AntigravityAdapter } from './adapter.ts'
import type { AcpChild, AcpSpawner } from './acp-process.ts'
import { FALLBACK_MODELS } from './catalog.ts'
import { installRealUsageCompactionCalibrator, type TokenMeterLike } from './compaction-calibration.ts'
import { Config, current, type AccountProfile } from './config.ts'
import type { ImageResolver } from './history.ts'
import { CONFIG_VERSION, migrateConfig, normalizeAccounts, storedEqual, type MigrationResult } from './migrate.ts'
import { pruneOldAcpLogs, reapOrphanAntigravityProcesses, type CommandOutput, type CommandRunner } from './preflight.ts'
import { AntigravityRemote, registerRemote } from './remote.ts'
import { AntigravityRuntime } from './runtime.ts'
import { isInteractiveAuthPrompt, nonInteractiveCliEnv, redactSecrets } from './util.ts'

export { Config } from './config.ts'
export const name = 'llm-antigravity-acp'
export const inject = ['llm', 'subprocess']

/**
 * Read a configuration object as plain data, with every volatile field taken at
 * its current value, so the migration sees arrays and numbers instead of live
 * settings references.
 * @param config - validated configuration.
 * @returns a plain snapshot.
 */
function storedConfig(config: Config): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(config)) out[key] = current(value)
  return out
}

/** Target passed to DSH's `attachments.readImageRequest`, compatible with both 0.2.x (`maxBytes`) and 0.3.x (`maxImageBytes` + `imageTargetBytes`). */
export interface ImageRequestTargetLike {
  width: number
  height: number
  maxImageBytes: number
  imageTargetBytes: number
  maxBytes?: number
}

interface ImageStore {
  readImageRequest(ref: unknown, target: ImageRequestTargetLike, signal?: AbortSignal): Promise<{ data: Uint8Array; mediaType: string }>
}

/** Hard encoded-byte ceiling for one inline ACP request image (7 MiB). */
export const REQUEST_IMAGE_MAX_BYTES = 7 * 1024 * 1024
/** Preferred soft encoded-byte target before resolution shrinking (4 MiB; <= REQUEST_IMAGE_MAX_BYTES). */
export const REQUEST_IMAGE_TARGET_BYTES = 4 * 1024 * 1024

/** Build a dual-compatible image request target for DSH 0.2.x and 0.3.x attachment stores. */
export function buildImageRequestTarget(ref: { width: number; height: number }): ImageRequestTargetLike {
  return {
    width: ref.width,
    height: ref.height,
    maxImageBytes: REQUEST_IMAGE_MAX_BYTES,
    imageTargetBytes: REQUEST_IMAGE_TARGET_BYTES,
    maxBytes: REQUEST_IMAGE_MAX_BYTES,
  }
}

/**
 * Whether a DSH session header represents a short-lived subagent child rather
 * than a user-facing `side` or `rewind` session. Preserves compatibility with
 * legacy 0.2.x headers that wrote `parentSession` without `origin`.
 */
export function isSubagentSessionHeader(header: { origin?: string; parentSession?: string } | undefined): boolean {
  return header?.origin === 'subagent' || (header?.origin === undefined && header?.parentSession !== undefined)
}

/** Settings surface the boot write-back needs; the card writes through the same one. */
interface SettingsWriter {
  writable?: boolean
  update?(ns: string, values: Record<string, unknown>): Promise<void>
}

/** What a boot write-back did. */
export type MigrationWriteOutcome = 'written' | 'skipped' | 'failed'

/** @param version - stored `configVersion`. @returns whether the file already declares the merged shape. */
function isCurrentShape(version: unknown): boolean {
  return typeof version === 'number' && Number.isFinite(version) && version >= CONFIG_VERSION
}

/**
 * Store the migrated configuration in the plugin's settings profile.
 *
 * Only the two volatile fields the migration touches are written, and only
 * when they still differ from what the profile holds, so a second start writes
 * nothing. A write that the host refuses stays in memory for this run: the
 * provider keeps working and the next start simply migrates again.
 * @param input.settings - settings service, when the host offers one.
 * @param input.namespace - plugin settings namespace, the one the card uses.
 * @param input.migrated - result of the boot migration.
 * @param input.accounts - account list the profile holds right now.
 * @param input.configVersion - `configVersion` the profile holds right now.
 * @param input.warn - logger for a write that could not be stored.
 * @returns whether the profile was written, skipped, or refused.
 */
export async function writeMigrationBack(input: {
  settings: SettingsWriter | undefined
  namespace: string
  migrated: MigrationResult
  accounts: unknown
  configVersion: unknown
  warn(message: string): void
}): Promise<MigrationWriteOutcome> {
  const { settings, migrated } = input
  if (!migrated.changed) return 'skipped'
  if (settings?.writable !== true || typeof settings.update !== 'function') return 'skipped'
  const values: Record<string, unknown> = {}
  if (Object.hasOwn(migrated.config, 'accounts') && !storedEqual(migrated.config.accounts, input.accounts)) {
    values.accounts = migrated.config.accounts
  }
  if (!storedEqual(migrated.config.configVersion, input.configVersion)) {
    values.configVersion = migrated.config.configVersion
  }
  if (Object.keys(values).length === 0) return 'skipped'
  try {
    await settings.update(input.namespace, values)
    return 'written'
  } catch (error) {
    input.warn(`antigravity-acp: could not store the migrated configuration: ${error instanceof Error ? error.message : String(error)}`)
    return 'failed'
  }
}

/**
 * The account list as the runtime reads it.
 *
 * The stored setting stays a live reference, and this view normalizes it on
 * every read: a list edited in the settings page carries the merged shape at
 * once, and a file that already declares `configVersion` 2 never gets the
 * machine account it no longer lists.
 * @param config - validated configuration.
 * @param catalogIds - model ids the current catalog advertises.
 * @returns a view whose `get()` yields the normalized accounts.
 */
export function liveAccounts(
  config: Pick<Config, 'accounts' | 'configVersion' | 'visibleModels'>,
  catalogIds: readonly string[],
): { get(): AccountProfile[] } {
  return {
    get: () => normalizeAccounts(current(config.accounts), {
      modern: isCurrentShape(current(config.configVersion)),
      providerVisible: accountVisibleModels(current(config.visibleModels)),
      catalogIds,
    }) as unknown as AccountProfile[],
  }
}

const ACP_STDERR_TAIL_MAX_BYTES = 64 * 1024
const CMD_STDOUT_MAX_BYTES = 8 * 1024 * 1024
const CMD_STDERR_MAX_BYTES = 256 * 1024

/** Append a chunk into a bounded UTF-8 buffer, keeping the newest bytes when `tail` is true. */
function appendBounded(chunks: Buffer[], total: number, chunk: Buffer, maxBytes: number, tail: boolean): number {
  if (chunk.length === 0 || maxBytes <= 0) return total
  if (tail) {
    chunks.push(chunk)
    let next = total + chunk.length
    while (next > maxBytes && chunks.length > 1) {
      const dropped = chunks.shift()!
      next -= dropped.length
    }
    if (next > maxBytes && chunks.length === 1) {
      chunks[0] = chunks[0]!.subarray(chunks[0]!.length - maxBytes)
      next = chunks[0]!.length
    }
    return next
  }
  const remaining = maxBytes - total
  if (remaining <= 0) return total
  const slice = chunk.length <= remaining ? chunk : chunk.subarray(0, remaining)
  chunks.push(slice)
  return total + slice.length
}

/**
 * Spawn an ACP process on Windows with `windowsHide: true` (Win32 `CREATE_NO_WINDOW`)
 * so console-subsystem binaries (`agy.exe`) never flash a terminal window on the desktop.
 * Also applies non-interactive browser/auto-updater guards.
 */
export function spawnWindowsHiddenAcp(
  argv: readonly string[],
  cwd: string,
  env?: Readonly<NodeJS.ProcessEnv>,
): AcpChild {
  const [command, ...args] = argv
  if (command === undefined || command.length === 0) {
    throw new Error('antigravity-acp: empty ACP argv')
  }
  const child = nodeSpawn(command, args, {
    cwd,
    env: nonInteractiveCliEnv(cliEnv(env as NodeJS.ProcessEnv | undefined)),
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    detached: false,
  })
  if (child.stdin === null || child.stdout === null) {
    try { child.kill() } catch { /* ignore */ }
    throw new Error('antigravity-acp: ACP process has no stdio pipes')
  }
  const stderrChunks: Buffer[] = []
  let stderrBytes = 0
  child.stderr?.on('data', (chunk: Buffer) => {
    stderrBytes = appendBounded(stderrChunks, stderrBytes, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk), ACP_STDERR_TAIL_MAX_BYTES, true)
  })
  let finished = false
  const exited = new Promise<{ code: number | null; signal: string | null }>((resolve) => {
    const done = (result: { code: number | null; signal: string | null }): void => {
      if (finished) return
      finished = true
      resolve(result)
    }
    child.once('exit', (code, signal) => done({ code, signal: signal ?? null }))
    child.once('error', (error) => done({ code: null, signal: redactSecrets(error.message) }))
  })
  return {
    stdin: child.stdin,
    stdout: child.stdout,
    exited,
    terminate: () => {
      if (finished) return
      try { child.stdin?.end() } catch { /* ignore */ }
      try { child.kill() } catch { /* ignore */ }
    },
    stderrTail: () => redactSecrets(Buffer.concat(stderrChunks).toString('utf8')),
  }
}

/**
 * Run a one-shot helper command on Windows with `windowsHide: true` (Win32
 * `CREATE_NO_WINDOW`) so `powershell.exe`, `csc.exe`, `agy.exe -p /usage`, and
 * `agy.exe models` never flash console windows on the user's desktop.
 *
 * Also aborts immediately when a non-login command prints an interactive Google
 * OAuth prompt instead of hanging until `timeoutMs`.
 */
export function runWindowsHiddenCommand(
  argv: readonly string[],
  timeoutMs: number,
  env?: NodeJS.ProcessEnv,
): Promise<CommandOutput> {
  const [command, ...args] = argv
  if (command === undefined || command.length === 0) {
    return Promise.resolve({ code: null, stdout: '', stderr: 'empty argv' })
  }
  const isLoginCommand = args.includes('--login')
  return new Promise<CommandOutput>((resolve) => {
    const child = nodeSpawn(command, args, {
      cwd: homedir(),
      env: { ...nonInteractiveCliEnv(cliEnv(env)), PYTHONUTF8: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      detached: false,
    })
    const stdoutChunks: Buffer[] = []
    const stderrChunks: Buffer[] = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let authAborted = false

    const finish = (code: number | null, extraErr?: string): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      const stdout = Buffer.concat(stdoutChunks).toString('utf8')
      let stderr = Buffer.concat(stderrChunks).toString('utf8')
      if (extraErr !== undefined && extraErr.length > 0 && !stderr.includes(extraErr)) {
        stderr = stderr.length > 0 ? `${stderr}\n${extraErr}` : extraErr
      }
      resolve({ code, stdout, stderr })
    }

    const abortForInteractiveAuth = (): void => {
      if (authAborted || settled) return
      authAborted = true
      try { child.kill() } catch { /* ignore */ }
    }

    child.stdout?.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stdoutBytes = appendBounded(stdoutChunks, stdoutBytes, buf, CMD_STDOUT_MAX_BYTES, false)
      if (!isLoginCommand && !authAborted && stdoutBytes <= 16_384 && isInteractiveAuthPrompt(Buffer.concat(stdoutChunks).toString('utf8'))) {
        abortForInteractiveAuth()
      }
    })
    child.stderr?.on('data', (chunk: Buffer) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      stderrBytes = appendBounded(stderrChunks, stderrBytes, buf, CMD_STDERR_MAX_BYTES, false)
      if (!isLoginCommand && !authAborted && isInteractiveAuthPrompt(Buffer.concat(stderrChunks).toString('utf8'))) {
        abortForInteractiveAuth()
      }
    })

    const timer = setTimeout(() => {
      try { child.kill() } catch { /* ignore */ }
      finish(null, `command timed out after ${timeoutMs}ms`)
    }, Math.max(1_000, timeoutMs))
    timer.unref?.()

    child.once('exit', (code) => {
      finish(authAborted ? 1 : code)
    })
    child.once('error', (error) => {
      finish(null, redactSecrets(error.message))
    })
  })
}

/**
 * Plugin entry.
 * @param ctx - plugin context.
 * @param config - validated configuration.
 */
export function apply(ctx: Context, config: Config): void {
  const subprocess = ctx.get('subprocess') as SubprocessRuntime
  const attachments = (): ImageStore | undefined => ctx.get('attachments') as ImageStore | undefined
  // Normalize the stored shape before anything reads it: the account list is
  // the only truth for the machine account, and an older file still carries the
  // retired `useSystemAccount` / `systemProfile` pair and per-account families.
  const catalogIds = FALLBACK_MODELS.map(model => model.id)
  const migrated = migrateConfig(storedConfig(config), catalogIds)
  for (const warning of migrated.warnings) ctx.logger.warn(warning)
  const runtimeConfig: Config = {
    ...(migrated.config as unknown as Config),
    // The account list travels as a live view, so the settings surface keeps
    // editing the same value the scheduler reads.
    accounts: liveAccounts(config, catalogIds) as unknown as AccountProfile[],
    // Live settings references must survive the migration: the settings card
    // writes them through the profile patch and the next read sees the change.
    contextWindow: config.contextWindow,
    defaultEffort: config.defaultEffort,
    longDecodeContinuations: config.longDecodeContinuations,
    visibleModels: config.visibleModels,
    degradeAction: config.degradeAction,
    fastDecodeWallTps: config.fastDecodeWallTps,
    engineMode: config.engineMode,
    promptCloak: config.promptCloak,
    realUsageCompaction: config.realUsageCompaction,
    cliOnlyQuota: config.cliOnlyQuota,
    displayName: config.displayName,
    modelDisplayNames: config.modelDisplayNames,
  }
  const isWindows = process.platform === 'win32'
  // Every account runs the CLI under its own `$HOME`, which is what keeps its
  // credential store separate; callers pass that overlay, and an omitted
  // overlay keeps the legacy behaviour of running under the real home.
  // On Windows, `node:child_process.spawn(..., { windowsHide: true })` sets
  // Win32 `CREATE_NO_WINDOW`, eliminating flashing console windows on the desktop.
  const spawnAcp: AcpSpawner = (argv, cwd, env) => {
    if (isWindows) return spawnWindowsHiddenAcp(argv, cwd, env)
    const handle = subprocess.spawn({
      argv,
      cwd,
      stdio: { stdin: 'pipe', stdout: 'pipe', stderr: { maxBytes: ACP_STDERR_TAIL_MAX_BYTES } },
      graceMs: 5_000,
      env: nonInteractiveCliEnv(cliEnv(env)),
    })
    if (handle.stdin === undefined || handle.stdout === undefined) throw new Error('antigravity-acp: ACP process has no stdio pipes')
    return {
      stdin: handle.stdin,
      stdout: handle.stdout,
      exited: handle.done.then(
        outcome => ({ code: outcome.exitCode, signal: outcome.signal }),
        (error: unknown) => ({ code: null, signal: error instanceof Error ? redactSecrets(error.message) : redactSecrets(String(error)) }),
      ),
      terminate: () => handle.terminate(),
      stderrTail: () => redactSecrets(handle.collected.stderr?.readFrom(0).text ?? ''),
    }
  }

  const runCommand: CommandRunner = async (argv, timeoutMs, env) => {
    if (isWindows) return runWindowsHiddenCommand(argv, timeoutMs, env)
    const handle = subprocess.spawn({
      argv,
      cwd: homedir(),
      stdio: { stdin: 'ignore', stdout: { maxBytes: CMD_STDOUT_MAX_BYTES }, stderr: { maxBytes: CMD_STDERR_MAX_BYTES } },
      graceMs: 3_000,
      signal: AbortSignal.timeout(timeoutMs),
      env: { ...nonInteractiveCliEnv(cliEnv(env)), PYTHONUTF8: '1' },
    })
    const outcome = await handle.done
    return {
      code: outcome.exitCode,
      stdout: handle.collected.stdout?.readFrom(0).text ?? '',
      stderr: handle.collected.stderr?.readFrom(0).text ?? '',
    }
  }

  const readImage: ImageResolver = async (block) => {
    const store = attachments()
    if (store === undefined) return undefined
    const ref = block.attachment
    const image = await store.readImageRequest(ref, buildImageRequestTarget(ref))
    return { data: Buffer.from(image.data).toString('base64'), mimeType: image.mediaType }
  }

  const reapRoots = [
    pluginHome(runtimeConfig.home),
    ...current(config.accounts).map(account => account.home).filter(h => h.length > 0),
  ]
  const reaped = reapOrphanAntigravityProcesses(reapRoots)
  if (reaped > 0) ctx.logger.info(`antigravity-acp: reaped ${reaped} orphan Antigravity ACP process(es)`)
  const prunedLogs = pruneOldAcpLogs(reapRoots)
  if (prunedLogs > 0) ctx.logger.info(`antigravity-acp: pruned ${prunedLogs} stale rotated acp.log file(s)`)

  const runtime = new AntigravityRuntime({
    config: runtimeConfig,
    spawnAcp,
    runCommand,
    readImage,
    canReadImages: () => attachments() !== undefined,
    log: {
      info: message => ctx.logger.info(message),
      warn: message => ctx.logger.warn(message),
    },
    onModelsChanged: () => ctx.emit('llm/models-updated', config.provider),
    isSubagentSession: (sessionId) => {
      const sessions = ctx.get('sessions') as { get?(id: string): { header?: { origin?: string; parentSession?: string } } | undefined } | undefined
      return isSubagentSessionHeader(sessions?.get?.(sessionId)?.header)
    },
  })

  const fiberEntry = (ctx.fiber as { entry?: { options?: { id?: string } } }).entry
  const settingsNs = fiberEntry?.options?.id ?? name
  const adapter = new AntigravityAdapter(runtime, runtime.displayName(), () => attachments() !== undefined)
  let disposed = false
  let warmupTask: Promise<void> | undefined

  registerRemote(ctx)
  ctx.effect(function* () {
    yield async () => {
      disposed = true
      await runtime.dispose()
      if (warmupTask !== undefined) await warmupTask
    }
    const remoteFiber = ctx.plugin(AntigravityRemote, { runtime, settingsNs })
    if (typeof remoteFiber?.dispose === 'function') yield remoteFiber.dispose
    const offConfigurable = ctx.llm.registerConfigurableProviders([
      {
        provider: config.provider,
        displayName: runtime.displayName(),
        settingsNs,
        settingsPath: [],
        nativeAuth: { env: [], oauth: true },
      },
    ])
    if (typeof offConfigurable === 'function') yield offConfigurable
    const offAdapter = ctx.llm.registerAdapter([config.provider], adapter)
    if (typeof offAdapter === 'function') yield offAdapter
  }, 'antigravity-acp: runtime')

  ctx.inject(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get('settings') as (SettingsWriter & { configure?: (opts: { auto: boolean }, fiber: unknown) => () => void }) | undefined
    if (typeof settings?.configure === 'function') {
      settingsCtx.effect(() => settings.configure!({ auto: false }, ctx.fiber), 'antigravity-acp: custom settings card')
    }
    // An older file keeps working from this start onwards either way; writing
    // the merged list back means the next start reads the new shape directly.
    void writeMigrationBack({
      settings,
      namespace: settingsNs,
      migrated,
      accounts: current(config.accounts),
      configVersion: current(config.configVersion),
      warn: message => ctx.logger.warn(message),
    })
  })

  ctx.inject(['tokenMeter'], (meterCtx) => {
    const tokenMeter = meterCtx.get('tokenMeter') as TokenMeterLike | undefined
    if (tokenMeter === undefined || typeof tokenMeter.measure !== 'function') return
    meterCtx.effect(() => installRealUsageCompactionCalibrator(tokenMeter, {
      provider: config.provider,
      enabled: () => runtime.realUsageCompaction(),
      agySafeCompactionTokens: (model, sessionId) => runtime.agySafeCompactionTokensFor(model, sessionId),
      contextWindowFor: model => model !== undefined ? runtime.contextWindowFor(model) : runtime.contextWindow(),
    }), 'antigravity-acp: real-usage compaction calibrator')
  })

  if (config.warmup) {
    warmupTask = runtime.warmup().catch((error: unknown) => {
      if (!disposed) {
        ctx.logger.warn(`antigravity-acp: warmup failed: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }
}
