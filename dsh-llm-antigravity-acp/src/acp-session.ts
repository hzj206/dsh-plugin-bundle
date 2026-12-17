/**
 * The ACP session layer: one conversation's binding state, how a prompt is
 * split into replayed history and fresh input, the MCP attachment shared by
 * `session/new` and `session/load`, and the model/effort selection that follows
 * a session opening.
 *
 * Nothing here owns runtime state: callers pass the tenant registry, catalog,
 * and logging through explicit ports so both session-open paths stay one code
 * path.
 * @module dsh-llm-antigravity-acp/acp-session
 */

import { randomBytes } from 'node:crypto'
import { closeSync, existsSync, fstatSync, openSync, readSync } from 'node:fs'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { RequestMessage } from '@deepseek-ai/dsh-llm'
import type { AcpConfigOption, AcpPermissionOutcome, AcpPermissionRequest, AcpProcess, AcpSessionListener } from './acp-process.ts'
import { nearestEffort } from './catalog.ts'
import { EFFORTS, type Effort, type EngineMode } from './config.ts'
import type { AcpTurn } from './conversation.ts'
import { bridgeSystemPrompt, canIncrementallyUpdateSystem, MCP_SERVER_NAME, nativeBridgeSystemPrompt, type AcpPromptBlock, type NativeSandboxMode } from './history.ts'
import { labeled } from './labels.ts'
import type { BridgeTool } from './mcp-bridge.ts'
import type { RouteHealth } from './route-health.ts'
import { recordReportedToolCall, type PermissionGateState, type ReportedToolCall } from './tool-bridge.ts'
import { digest } from './util.ts'

/** Purpose of the conversation serving the user-visible turn rather than an auxiliary call. */
export const MAIN_PURPOSE = 'main'

/** One DSH conversation bound to at most one live ACP session. */
export interface Conversation {
  readonly key: string
  readonly dshSessionId: string | undefined
  readonly isSubagent?: boolean
  readonly purpose: string
  readonly tag: string
  /** Account this conversation is pinned to; kept across steps for prompt-cache affinity. */
  accountId: string | undefined
  tenantKey: string | undefined
  /** Per-tenant bearer credential presented by the agent on the MCP bridge. */
  tenantSecret: string | undefined
  sessionId: string | undefined
  process: AcpProcess | undefined
  /** Engine mode this ACP session was opened with (`'bridge'` or `'native'`). */
  engineMode: EngineMode | undefined
  /** Whether this ACP session was opened with prompt cloaking enabled. */
  promptCloak: boolean | undefined
  /** Working directory this ACP session was bound to on `session/new` or `session/load`. */
  sessionCwd: string | undefined
  /** File sandbox mode extracted from `runtime-context` for native built-in tool checks. */
  sandboxMode: NativeSandboxMode | undefined
  /** Writable roots allowed under `workspace-write` for native built-in edit tools. */
  writableRoots: readonly string[]
  configOptions: AcpConfigOption[]
  systemHash: string | undefined
  /** Leading system prompt text matching `systemHash`, preserved separately from mid-history `<system_update>` text. */
  leadingSystemText: string | undefined
  /** Latest raw DSH system prompt text sent to this ACP session, used to diff mid-turn updates. */
  lastSystemText: string | undefined
  /** Oversized mid-turn notices deferred to the next user prompt so MCP tool results stay under 10 KB. */
  pendingNextPromptText: string[]
  advertisedTools: BridgeTool[]
  advertisedToolNames: Set<string>
  knownTools: Map<string, string>
  toolNames: Set<string>
  /** Tool calls the agent reported via `session/update` — the only trusted permission source. */
  reportedToolCalls: Map<string, ReportedToolCall>
  /** True while this conversation is being acquired or its session is opening; never evicted as idle. */
  opening: boolean
  /**
   * Which table reports this ACP session's per-step usage, decided once per session
   * so one generation is never billed by both paths: `gen` for a session DB carrying
   * `gen_metadata` rows, `steps` for an old `agy` that has none, `undefined` before
   * the first decision.
   */
  usageSource: 'gen' | 'steps' | undefined
  /** Exclusive lower-bound `gen_metadata.idx` of the merged usage read. */
  genMetaCursor: number
  /** Exclusive lower-bound `steps.idx`, used only by the legacy fallback path. */
  usageCursor: number
  /** Cumulative billed `gen_metadata` rows observed up to `genMetaCursor` for this ACP session. */
  genBilledCount: number
  /** Completed steps already back-filled from `steps` because `gen_metadata` never billed them. */
  backfilledSteps: number
  /** Completed `STEP_TYPE_CHECKPOINT` (23) rows observed in this ACP session's DB. */
  checkpointCount: number
  /** Latest billed prompt+cache context tokens reported by `consumeStepUsage` (before any new step overwrites `health.lastContextTokens`). */
  lastReportedContextTokens: number
  /** Degradation fingerprint state and the numbers the quota pill reads. */
  health: RouteHealth
  /** Automatic re-answer bookkeeping; replaced as a whole whenever the ACP session is replaced. */
  reanswer: ReanswerState
  /** Request key preserved across transient upstream network blips so retries continue in place. */
  resumeTransportKey: string | undefined
  /** Consecutive warm transport retries attempted without tool progress on the current request. */
  transportRetryCount: number
  promptGen: number
  promptSettled: Promise<void>
  knownIds: string[] | undefined
  issuedIds: Set<string>
  turn: AcpTurn | undefined
  dirty: boolean
  lastUsed: number
  model: string | undefined
  effort: Effort | undefined
}

/** How one request is delivered to its ACP session. */
export interface PromptPlan {
  rebuild: boolean
  history: readonly RequestMessage[]
  input: readonly RequestMessage[]
}

/**
 * One conversation's automatic re-answer bookkeeping. A degraded attempt fails
 * the step with `DEGRADED_ROUTE`; DSH's request-retry layer then calls
 * `stream()` again with the identical request, which is recognized through
 * {@link ReanswerState.key} and answered inside the same ACP session.
 */
export interface ReanswerState {
  /** `session/prompt` rounds this ACP session already completed (reset with the session). */
  rounds: number
  /** Identity of the request the conversation is serving: message ids, system digest, model, purpose. */
  key: string | undefined
  /** Prompt blocks of that request, replayed verbatim when a cold session is replaced. */
  blocks: AcpPromptBlock[]
  /** Whether {@link blocks} replay the full harness history (a rebuild request) or carry only incremental input. */
  blocksAreReplay: boolean
  /** Automatic re-answers already granted for this key. */
  granted: number
  /** The last attempt degraded; the next request with the same key re-answers instead of answering. */
  awaiting: boolean
  /** The re-answer must open a fresh ACP session (the degraded one never finished a round). */
  freshSession: boolean
}

/** Fresh bookkeeping for one ACP session. */
export function freshReanswer(): ReanswerState {
  return { rounds: 0, key: undefined, blocks: [], blocksAreReplay: false, granted: 0, awaiting: false, freshSession: false }
}

/** Snapshot the conflict, identity, and liveness facts the permission gate reads. */
export function permissionState(conv: Conversation): PermissionGateState {
  return {
    sessionId: conv.sessionId,
    tenantKey: conv.tenantKey,
    turnLive: conv.turn !== undefined && !conv.turn.finished,
    engineMode: conv.engineMode ?? 'bridge',
    sandboxMode: conv.sandboxMode,
    sessionCwd: conv.sessionCwd,
    writableRoots: conv.writableRoots,
    reportedToolCalls: conv.reportedToolCalls,
    advertisedToolNames: conv.advertisedToolNames,
    activeToolNames: conv.toolNames,
  }
}

/**
 * Whether one message is this provider's own earlier output rather than new input.
 * @param message - request message to classify.
 * @param provider - provider id this runtime answers for.
 * @param issuedIds - tool call ids this provider's turns issued.
 * @returns true for the model's own assistant text and for results of its own tool calls.
 */
export function isOwnMessage(message: RequestMessage, provider: string, issuedIds: ReadonlySet<string>): boolean {
  if (message.role === 'assistant') return message.source.kind === 'model' && message.source.provider === provider
  if (message.role === 'tool') return issuedIds.has(message.toolCallId)
  return false
}

/**
 * Drop the provider's own trailing assistant/tool messages and decide whether
 * what remains is new input for the same ACP session.
 * @param messages - candidate messages after the session's already-known prefix.
 * @param isOwn - classifies one message as the provider's own earlier output.
 * @returns the new input messages, or `[]` when there is nothing new to send.
 */
export function pendingInput(
  messages: readonly RequestMessage[],
  isOwn: (message: RequestMessage) => boolean,
): RequestMessage[] {
  let skip = 0
  while (skip < messages.length && isOwn(messages[skip] as RequestMessage)) skip++
  const rest = messages.slice(skip)
  return rest.every(m => m.role === 'user' || m.role === 'developer' || m.role === 'system') ? rest : []
}

/**
 * Whether this ACP session already owns a prefix of the request history.
 * @param conv - conversation holding the known ids and system digest.
 * @param system - request system text.
 * @param messages - full request history.
 * @returns true when the session may be continued incrementally.
 */
export function historyPrefixIntact(conv: Conversation, system: string, messages: readonly RequestMessage[]): boolean {
  if (conv.knownIds === undefined) return false
  const systemIntact = conv.systemHash === digest(system)
    || canIncrementallyUpdateSystem(conv.leadingSystemText ?? conv.lastSystemText, system)
  if (!systemIntact) return false
  const known = conv.knownIds
  return known.length <= messages.length
    && known.every((id, index) => messages[index]?.id === id)
}

/**
 * Decide whether the request continues the live ACP session with fresh input or
 * must rebuild it by replaying the harness history.
 * @param conv - conversation bound to the session.
 * @param system - request system text.
 * @param messages - full request history.
 * @param provider - provider id this runtime answers for.
 * @returns the prompt plan.
 */
export function planPrompt(
  conv: Conversation,
  system: string,
  messages: readonly RequestMessage[],
  provider: string,
): PromptPlan {
  const reusable = conv.sessionId !== undefined
    && !conv.dirty
    && conv.purpose === MAIN_PURPOSE
    && historyPrefixIntact(conv, system, messages)
  if (reusable) {
    const known = conv.knownIds as string[]
    const input = pendingInput(messages.slice(known.length), message => isOwnMessage(message, provider, conv.issuedIds))
    if (input.length > 0) return { rebuild: false, history: [], input }
  }
  let cut = messages.length
  while (cut > 0) {
    const role = messages[cut - 1]?.role
    if (role !== 'user' && role !== 'developer' && role !== 'system') break
    cut--
  }
  return { rebuild: true, history: messages.slice(0, cut), input: messages.slice(cut) }
}

/** One MCP endpoint advertised to agy for a new or resumed ACP session. */
export interface McpServerEntry {
  type: 'http'
  name: string
  url: string
  headers: { name: string; value: string }[]
}

/** What one bridge mount contributes to `session/new` or `session/load`. */
export interface BridgeMount {
  mcpServers: McpServerEntry[]
  systemAppend: string
  listener: AcpSessionListener
}

/** Runtime state the bridge mount needs but does not own. */
export interface BridgeMountPort {
  /** Base URL of the shared MCP bridge; the tenant key is appended per session. */
  bridgeUrl: string
  /** Active ACP engine mode (`'bridge'` or `'native'`). */
  engineMode?: EngineMode
  /** Whether prompt sentence rewriting and zero-width spacing are enabled. */
  promptCloak?: boolean
  /** Request system text (full DSH system prompt in `bridge`, lifted `rulesText` in `native`). */
  system: string
  /** Rendered tool contracts appended to the agent system prompt. */
  toolContracts: string
  /** Real OS user home directory when the account runs under an isolated `$HOME`, omitted for the system account. */
  userHome?: string
  registerTenant(tenantKey: string, conv: Conversation): void
  observeConfigOptions(options: AcpConfigOption[]): void
  permission(request: AcpPermissionRequest): AcpPermissionOutcome | undefined
  warn(message: string): void
}

/**
 * Reserve the conversation's MCP tenant and build the listener pair both
 * `session/new` and `session/load` install. The caller assigns
 * `advertisedTools`/`knownTools` first, because that differs between a fresh
 * and a resumed session.
 * @param conv - conversation the session belongs to.
 * @param port - runtime state the mount borrows.
 * @returns the MCP endpoints, the system prompt suffix, and the session listener.
 */
export function mountBridge(conv: Conversation, port: BridgeMountPort): BridgeMount {
  const attachMcp = conv.advertisedTools.length > 0 || conv.purpose === MAIN_PURPOSE
  const tenantKey = attachMcp ? randomBytes(16).toString('hex') : undefined
  const tenantSecret = tenantKey !== undefined ? randomBytes(24).toString('hex') : undefined
  const mcpServers: McpServerEntry[] = tenantKey !== undefined && tenantSecret !== undefined
    ? [{ type: 'http', name: MCP_SERVER_NAME, url: `${port.bridgeUrl}/${tenantKey}`, headers: [{ name: 'Authorization', value: `Bearer ${tenantSecret}` }] }]
    : []
  conv.tenantKey = tenantKey
  conv.tenantSecret = tenantSecret
  if (tenantKey !== undefined) port.registerTenant(tenantKey, conv)
  const listener: AcpSessionListener = {
    onUpdate: (update) => {
      if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
        conv.configOptions = update.configOptions
        port.observeConfigOptions(update.configOptions)
      }
      if (recordReportedToolCall(conv, update) === 'conflict') {
        port.warn(`antigravity-acp: agent reported conflicting identity for tool call ${String(update.toolCallId)}`)
      }
      conv.turn?.onUpdate(update)
    },
    onPermission: request => port.permission(request),
  }
  const mode = port.engineMode ?? conv.engineMode ?? 'bridge'
  const cloak = port.promptCloak ?? conv.promptCloak ?? false
  const systemAppend = mode === 'native'
    ? nativeBridgeSystemPrompt(port.system, port.toolContracts, conv.sessionCwd, cloak, port.userHome)
    : bridgeSystemPrompt(port.system, port.toolContracts, cloak)
  return { mcpServers, systemAppend, listener }
}

/**
 * Drop a conversation's bridge attachment after `session/new` or `session/load`
 * failed, releasing the tenant slot before the key is cleared.
 * @param conv - conversation whose attachment is discarded.
 * @param releaseTenant - revokes the tenant in the runtime and the bridge.
 */
export function detachBridge(conv: Conversation, releaseTenant: (conv: Conversation) => void): void {
  releaseTenant(conv)
  conv.tenantKey = undefined
  conv.tenantSecret = undefined
  conv.advertisedTools = []
  conv.advertisedToolNames.clear()
  conv.knownTools.clear()
}

/** Runtime hooks the model/effort selection needs. */
export interface SelectionPort {
  /** Reasoning levels this model offers; empty means the account exposes no level. */
  selectableEfforts(model: string): readonly Effort[]
  /** Maps a transport failure onto the provider's stable error. */
  fail(error: unknown): Error
}

/** Writes per option: the first switch, plus one retry when the read-back still differs. */
const CONFIG_CONFIRM_ATTEMPTS = 2

function configOption(options: readonly AcpConfigOption[], kind: string): AcpConfigOption | undefined {
  return options.find(o => o.id === kind || o.category === kind)
}

/**
 * Value the agent reports for one option. A missing `currentValue` means the
 * agent did not report the option, so the conversation cache is the fallback.
 */
function reportedValue(option: AcpConfigOption | undefined, cached: string | undefined): string | undefined {
  return option?.currentValue !== undefined ? option.currentValue : cached
}

/**
 * Switch one option until `configOptions` reports `target`. A read-back that
 * already matches is left untouched. A write whose read-back reports another
 * value is repeated once; the step then fails without recording `target`.
 * @returns whether a write was issued.
 */
async function confirmConfigOption(
  conv: Conversation,
  proc: AcpProcess,
  sessionId: string,
  kind: string,
  target: string,
  cached: string | undefined,
  configId: string,
  port: SelectionPort,
): Promise<boolean> {
  if (reportedValue(configOption(conv.configOptions, kind), cached) === target) return false
  let option = configOption(conv.configOptions, kind)
  let id = option?.id ?? configId
  for (let attempt = 0; attempt < CONFIG_CONFIRM_ATTEMPTS; attempt++) {
    conv.configOptions = await proc.setConfigOption(sessionId, id, target).catch((error: unknown) => { throw port.fail(error) })
    option = configOption(conv.configOptions, kind)
    // An agent that does not report the option cannot confirm it either way; only a
    // reported value that differs is a failed switch.
    if (option?.currentValue === undefined || option.currentValue === target) return true
    if (option?.id !== undefined) id = option.id
  }
  const actual = option?.currentValue === undefined ? 'undefined' : option.currentValue
  throw new LlmError(
    labeled('INVALID_MODEL_CONFIG', `Antigravity kept ${kind} at "${actual}" after switching to "${target}"`),
    'INVALID_MODEL_CONFIG' as never,
  )
}

/**
 * Point the ACP session at the requested model and reasoning level. agy replaces
 * the whole option list on each switch, so every step re-reads it. The read-back
 * `currentValue` is authoritative and is recorded only when it equals the request.
 * @param conv - conversation bound to the session.
 * @param proc - its ACP front.
 * @param model - requested model id.
 * @param effort - resolved reasoning effort.
 * @param port - runtime hooks.
 * @returns whether the session was reconfigured.
 */
export async function applyModelAndEffort(
  conv: Conversation,
  proc: AcpProcess,
  model: string,
  effort: Effort,
  port: SelectionPort,
): Promise<boolean> {
  const sessionId = conv.sessionId as string
  const modelOption = configOption(conv.configOptions, 'model')
  if (modelOption?.options !== undefined && modelOption.options.length === 0) {
    throw new LlmError(
      labeled('TRANSPORT', 'Antigravity returned an empty model catalog for this ACP session (likely a transient upstream timeout); rebuilding session to retry.'),
      'TRANSPORT',
    )
  }
  if (modelOption?.options !== undefined && !modelOption.options.some(o => o.value === model)) {
    throw new LlmError(labeled('UNKNOWN_MODEL', `Antigravity does not offer model "${model}" to this account; available: ${modelOption.options.map(o => o.value).join(', ')}`), 'UNKNOWN_MODEL')
  }
  const modelSwitched = await confirmConfigOption(conv, proc, sessionId, 'model', model, conv.model, modelOption?.id ?? 'model', port)
  const levelOption = configOption(conv.configOptions, 'thought_level')
  const selectable = port.selectableEfforts(model)
  let levelSwitched = false
  let effectiveEffort = effort
  if (selectable.length > 0 && levelOption !== undefined) {
    const offered = levelOption.options
      ?.map(o => o.value)
      .filter((v): v is Effort => (EFFORTS as readonly string[]).includes(v)) ?? []
    effectiveEffort = offered.length > 0 && !offered.includes(effort)
      ? nearestEffort(effort, offered)
      : effort
    levelSwitched = await confirmConfigOption(conv, proc, sessionId, 'thought_level', effectiveEffort, conv.effort, levelOption.id, port)
  }
  conv.model = model
  conv.effort = effectiveEffort
  return modelSwitched || levelSwitched
}

const LOG_TAIL_MAX_BYTES = 256 * 1024

function readFileTailUtf8(filePath: string, maxBytes = LOG_TAIL_MAX_BYTES): string | undefined {
  if (!existsSync(filePath)) return undefined
  let fd: number | undefined
  try {
    fd = openSync(filePath, 'r')
    const size = fstatSync(fd).size
    if (size <= 0) return ''
    const length = Math.min(size, maxBytes)
    const offset = Math.max(0, size - length)
    const buf = Buffer.allocUnsafe(length)
    const read = readSync(fd, buf, 0, length, offset)
    return buf.subarray(0, read).toString('utf8')
  } catch {
    return undefined
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd) } catch { /* ignore */ }
    }
  }
}

/** Diagnostic verdict from inspecting an `agy acp` worker's boot log for one session. */
export type SessionBootHealth =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'list-experiments-failed' | 'bridge-agent-fallback' | 'model-catalog-failed'; readonly detail: string }

/**
 * Inspect `agy acp`'s front router log (`<logFile>`) and per-session worker log
 * (`<logFile>.<pid>`) immediately after `session/new` or `session/load` settles.
 *
 * When `/v1internal:listExperiments` fails transiently (e.g. `EOF`, HTTP 500),
 * `agy 1.5.27` still succeeds on `session/new` / `session/load` and completes
 * MCP `initialize` + `tools/list`, while silently stripping all `mcp_dsh_*`
 * declarations (on `session/load`) or falling back from `--agent dsh-bridge`
 * to its default 12 built-in tools permanently in SQLite (on `session/new`).
 * @param logFile - path passed via `--log-file` to `agy acp`.
 * @param sessionId - ACP session id returned by `session/new` or `session/load`.
 * @param engineMode - active DSH engine mode (`bridge` or `native`).
 * @returns whether the worker booted with customization flags & bridge agent intact.
 */
export function inspectSessionBootHealth(
  logFile: string | undefined,
  sessionId: string,
  engineMode: EngineMode,
): SessionBootHealth {
  if (logFile === undefined || logFile.length === 0 || sessionId.length === 0) return { ok: true }
  const frontTail = readFileTailUtf8(logFile)
  if (frontTail === undefined || frontTail.length === 0) return { ok: true }

  // Narrow to the current front process segment when logs were appended across restarts.
  const frontStart = frontTail.lastIndexOf('Starting ACP front')
  const frontSegment = frontStart >= 0 ? frontTail.slice(frontStart) : frontTail

  // Under `--process-per-session`, map `sessionId` -> worker number -> worker PID -> `<logFile>.<pid>`.
  const workerPidByNum = new Map<string, string>()
  const startedRe = /front: started worker (\d+) \(pid (\d+)\)/g
  let match: RegExpExecArray | null
  while ((match = startedRe.exec(frontSegment)) !== null) {
    if (match[1] !== undefined && match[2] !== undefined) workerPidByNum.set(match[1], match[2])
  }

  let workerNum: string | undefined
  const servedMarker = `front: session ${sessionId} served by worker `
  const servedAt = frontSegment.lastIndexOf(servedMarker)
  if (servedAt >= 0) {
    const rest = frontSegment.slice(servedAt + servedMarker.length)
    const numMatch = /^(\d+)/.exec(rest)
    if (numMatch?.[1] !== undefined) workerNum = numMatch[1]
  }

  const workerPid = workerNum !== undefined ? workerPidByNum.get(workerNum) : undefined
  const workerLogPath = workerPid !== undefined ? `${logFile}.${workerPid}` : logFile
  const workerText = workerLogPath === logFile ? frontSegment : readFileTailUtf8(workerLogPath)
  if (workerText === undefined || workerText.length === 0) return { ok: true }

  // Inspect only lines from the latest `session/new` or `session/load` handled by this worker.
  const newAt = workerText.lastIndexOf('ACP Request received: session/new')
  const loadAt = workerText.lastIndexOf('ACP Request received: session/load')
  const reqStart = Math.max(newAt, loadAt)
  const relevant = reqStart >= 0 ? workerText.slice(reqStart) : workerText

  let experimentFailureDetail: string | undefined
  let pluginsDisabledDetail: string | undefined
  let modelCatalogFailureDetail: string | undefined
  let bridgeFallbackDetail: string | undefined

  for (const rawLine of relevant.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (line.length === 0) continue
    if (engineMode === 'bridge' && line.includes('Agent "dsh-bridge" not found')) {
      bridgeFallbackDetail = line.slice(-200)
    }
    if (line.includes('Failed to poll ListExperiments:')) {
      // Pre-auth bootstrap always logs "You are not logged into Antigravity." before OAuth loads; ignore it.
      if (!line.includes('You are not logged into Antigravity')) {
        experimentFailureDetail = line.slice(-200)
      }
    } else if (line.includes('[Admin Control] Plugins disabled by admin controls: true')) {
      pluginsDisabledDetail = line.slice(-200)
    } else if (line.includes('[Admin Control] Plugins disabled by admin controls: false')) {
      pluginsDisabledDetail = undefined
    } else if (line.includes('Mendel flags or policy changed')) {
      // Only a genuinely hydrated Mendel update clears a prior ListExperiments failure;
      // agy 1.5.30+ also logs this line with `admin_disabled=true` / `mendel_stale=true`
      // when ListExperiments fails and falls back to restrictive defaults.
      const isDegradedFallback = /admin_disabled=true|admin_unknown=true|mendel_stale=true/i.test(line)
      if (!isDegradedFallback) {
        experimentFailureDetail = undefined
      }
    }
    if (
      line.includes('Failed to poll FetchAvailableModels:')
      || line.includes('Cache(availableModels): Singleflight refresh failed:')
      || line.includes('failed to get model config:')
    ) {
      if (!line.includes('You are not logged into Antigravity')) {
        modelCatalogFailureDetail = line.slice(-200)
      }
    } else if (
      line.includes('v1internal:fetchAvailableModels')
      || line.includes('Advertising available models to client:')
    ) {
      modelCatalogFailureDetail = undefined
    }
  }

  if (bridgeFallbackDetail !== undefined) {
    return { ok: false, reason: 'bridge-agent-fallback', detail: bridgeFallbackDetail }
  }
  if (experimentFailureDetail !== undefined) {
    return { ok: false, reason: 'list-experiments-failed', detail: experimentFailureDetail }
  }
  if (pluginsDisabledDetail !== undefined) {
    return { ok: false, reason: 'list-experiments-failed', detail: pluginsDisabledDetail }
  }
  if (modelCatalogFailureDetail !== undefined) {
    return { ok: false, reason: 'model-catalog-failed', detail: modelCatalogFailureDetail }
  }
  return { ok: true }
}
