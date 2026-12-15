/**
 * The MCP tool bridge as `agy` sees it: the schemas advertised on each prompt,
 * the incremental tool deltas appended to keep the agent's view current, and the
 * permission gate that decides which agent tool calls may touch DSH tools.
 *
 * Everything here is pure: the live tenant registry, the bridge transport, and
 * the conversation objects stay with the runtime, which passes in only the
 * facts a decision needs.
 * @module dsh-llm-antigravity-acp/tool-bridge
 */

import { lstatSync, readlinkSync, realpathSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { AcpPermissionOutcome, AcpPermissionRequest, AcpSessionUpdate, AcpToolCallMeta, AcpToolLocation } from './acp-process.ts'
import type { EngineMode } from './config.ts'
import { AWAIT_TOOL_NAME, CALL_TOOL_NAME, type McpPermissionDenial, type NativePermissionDenial } from './conversation.ts'
import { AGENT_TOOL_PREFIX, cloakProse, MCP_SERVER_NAME, type NativeSandboxMode } from './history.ts'
import type { BridgeContent, BridgeTool } from './mcp-bridge.ts'
import { digest } from './util.ts'

/**
 * agy's built-in generic MCP dispatcher tool. Instead of exposing every MCP
 * tool as `mcp_<server>_<tool>`, `agy` (>= 1.5.18, especially with deferred
 * tool loading) sometimes routes an MCP invocation through this single tool and
 * carries the target in its raw arguments (`ServerName` + `ToolName`) rather
 * than in `_meta`. The permission gate must recognize it as an MCP call.
 */
export const CALL_MCP_TOOL_NAME = 'call_mcp_tool'

/**
 * DSH built-in filesystem, shell, job, and MCP-resource tools that duplicate
 * Antigravity's own native workspace tools and are filtered out in `native` mode.
 */
export const NATIVE_OVERLAPPING_DSH_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'write',
  'edit',
  'bash',
  'glob',
  'grep',
  'working_directory',
  'job_list',
  'job_output',
  'job_kill',
  'list_mcp_resources',
  'list_mcp_resource_templates',
  'read_mcp_resource',
])

/**
 * Filter request tools according to the active engine mode. `bridge` mode keeps
 * every declared DSH tool; `native` mode drops only {@link NATIVE_OVERLAPPING_DSH_TOOLS}
 * so subagent, team, workflow, skill, UI, goal, schedule, web, and custom DSH
 * plugin tools remain available over the MCP bridge.
 * @param tools - declared request tools.
 * @param engineMode - active ACP engine mode.
 * @returns tools exposed to the session on the MCP bridge.
 */
export function filterToolsForEngineMode(
  tools: readonly ToolSchema[] | undefined,
  engineMode: EngineMode,
): ToolSchema[] {
  if (tools === undefined || tools.length === 0) return []
  if (engineMode === 'bridge') return [...tools]
  return tools.filter(tool => !NATIVE_OVERLAPPING_DSH_TOOLS.has(tool.name))
}

/** Structured MCP and built-in tool metadata the agent reported for one tool call. */
export interface ReportedToolCall {
  kind?: string
  serverName?: string
  /** True when the server identity came from an explicit field/key rather than omitted-ServerName inference. */
  explicitServer?: boolean
  toolName?: string
  name?: string
  title?: string
  locations?: { path?: string }[]
  rawInput?: unknown
  /** Set when later updates contradicted an already established field. */
  conflict?: boolean
}

/** Live conversation facts the permission gate reads. */
export interface PermissionGateState {
  sessionId: string | undefined
  /** Set only while an MCP bridge endpoint is mounted for this session. */
  tenantKey: string | undefined
  turnLive: boolean
  engineMode?: EngineMode | undefined
  sandboxMode?: NativeSandboxMode | undefined
  sessionCwd?: string | undefined
  writableRoots?: readonly string[] | undefined
  reportedToolCalls: ReadonlyMap<string, ReportedToolCall>
  advertisedToolNames: ReadonlySet<string>
  /** Currently active DSH tool names, including tools added dynamically after `session/new`. */
  activeToolNames?: ReadonlySet<string>
}

/**
 * High-frequency core DSH tools marked with `_meta: { "antigravity/alwaysLoad": true }`
 * so `agy >= 1.5.26` keeps them eagerly loaded even when 100+ plugin MCP tools
 * are mounted on the same `dsh` server.
 */
export const ALWAYS_LOAD_BRIDGE_TOOLS: ReadonlySet<string> = new Set([
  'read',
  'edit',
  'write',
  'glob',
  'grep',
  'bash',
  'ops_bash',
  'working_directory',
  AWAIT_TOOL_NAME,
  CALL_TOOL_NAME,
])

const ALWAYS_LOAD_META: Record<string, unknown> = { 'antigravity/alwaysLoad': true }
const MAX_REPORTED_TOOL_CALLS = 512
const MAX_CALL_MCP_RAW_INPUT_CHARS = 4 * 1024 * 1024
const TARGET_PATH_KEYS = ['Path', 'path', 'TargetFile', 'targetFile', 'file_path', 'filePath'] as const
const CALL_MCP_SERVER_KEYS = ['ServerName', 'serverName', 'mcpServerName', 'server'] as const
const CALL_MCP_TOOL_KEYS = ['ToolName', 'toolName', 'mcpToolName', 'tool', 'name'] as const

function nonEmpty(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function trimmedNonEmpty(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 ? trimmed : undefined
}

function parseAgentMcpName(name: string | undefined): { serverName: string; toolName: string } | undefined {
  if (name === undefined || !name.startsWith(AGENT_TOOL_PREFIX)) return undefined
  const toolName = name.slice(AGENT_TOOL_PREFIX.length)
  return toolName.length > 0 ? { serverName: MCP_SERVER_NAME, toolName } : undefined
}

function parseCallMcpRawObject(rawInput: unknown): Record<string, unknown> | undefined {
  if (rawInput !== null && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    return rawInput as Record<string, unknown>
  }
  if (typeof rawInput === 'string' && rawInput.length <= MAX_CALL_MCP_RAW_INPUT_CHARS) {
    const trimmed = rawInput.trim()
    if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return undefined
    try {
      const parsed: unknown = JSON.parse(trimmed)
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>
      }
    } catch {
      return undefined
    }
  }
  return undefined
}

/**
 * Parse agy's generic `call_mcp_tool` raw arguments for the MCP target
 * identity. `call_mcp_tool` declares `ServerName` and `ToolName` (JSON keys)
 * at the top level of its arguments; be liberal and accept the common
 * lower-camel and snake variants too, as well as a JSON-encoded argument string.
 * Explicit empty or non-string server keys are never coerced to the bridge name.
 * @param rawInput - the tool call's raw argument object or JSON string.
 * @returns the target server/tool names when present, plus any key conflict.
 */
function extractCallMcpToolIdentity(rawInput: unknown): { serverName?: string; explicitServer?: boolean; toolName?: string; conflict?: boolean } {
  const rec = parseCallMcpRawObject(rawInput)
  if (rec === undefined) return {}
  let hasExplicitServerKey = false
  let invalidServerKeys = 0
  const serverValues: string[] = []
  for (const key of CALL_MCP_SERVER_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rec, key) && rec[key] !== undefined) {
      hasExplicitServerKey = true
      const v = trimmedNonEmpty(rec[key])
      if (v !== undefined) serverValues.push(v)
      else invalidServerKeys++
    }
  }
  let invalidToolKeys = 0
  const toolValues: string[] = []
  for (const key of CALL_MCP_TOOL_KEYS) {
    if (Object.prototype.hasOwnProperty.call(rec, key) && rec[key] !== undefined) {
      let v = trimmedNonEmpty(rec[key])
      // A tool name carried with the `mcp_dsh_` prefix still identifies the raw
      // tool this session advertises, so strip it before the allowlist check.
      if (v !== undefined && v.startsWith(AGENT_TOOL_PREFIX)) {
        v = trimmedNonEmpty(v.slice(AGENT_TOOL_PREFIX.length))
      }
      if (v !== undefined) toolValues.push(v)
      else invalidToolKeys++
    }
  }
  const conflict = (invalidServerKeys > 0 && serverValues.length > 0)
    || (invalidToolKeys > 0 && toolValues.length > 0)
    || (serverValues.length > 1 && !serverValues.every(v => v === serverValues[0]))
    || (toolValues.length > 1 && !toolValues.every(v => v === toolValues[0]))
  let serverName = serverValues[0]
  const explicitServer = hasExplicitServerKey && serverName !== undefined
  const toolName = toolValues[0]
  // `call_mcp_tool`'s schema makes `ServerName` required, so when a run omits
  // every server key completely, the dispatch can only be reaching this
  // session's own bridge (the sole MCP server mounted on `agy` here). Never
  // infer the bridge name when an explicit server key was provided with an
  // empty, whitespace, or non-string value.
  if (!hasExplicitServerKey && serverName === undefined && toolName !== undefined) {
    serverName = MCP_SERVER_NAME
  }
  return {
    ...(serverName !== undefined ? { serverName } : {}),
    ...(explicitServer ? { explicitServer: true } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(conflict ? { conflict: true } : {}),
  }
}

function extractTargetPathSummary(rawInput: unknown): Record<string, string> | undefined {
  const rec = parseCallMcpRawObject(rawInput)
  if (rec === undefined) return undefined
  let summary: Record<string, string> | undefined
  for (const key of TARGET_PATH_KEYS) {
    const value = rec[key]
    if (typeof value === 'string' && value.trim().length > 0 && value.length <= 4_096) {
      summary ??= {}
      summary[key] = value
    }
  }
  return summary
}

/**
 * Extract structured MCP tool identity from explicit metadata fields, the
 * agent's protocol tool `name` (`mcp_dsh_<tool>`), or — for agy's generic
 * `call_mcp_tool` dispatcher — its raw `ServerName`/`ToolName` arguments.
 * Contradictions across any of these sources are flagged. `title` is
 * deliberately never consulted.
 */
function extractMcpIdentity(
  carrier: {
    mcpServerName?: unknown
    mcpToolName?: unknown
    name?: unknown
    rawInput?: unknown
    _meta?: AcpToolCallMeta
  } | undefined,
  fallbackName?: string,
): { serverName?: string; explicitServer?: boolean; toolName?: string; name?: string; conflict?: boolean } {
  const meta: AcpToolCallMeta | undefined = carrier?._meta
  const explicitServer = trimmedNonEmpty(carrier?.mcpServerName) ?? trimmedNonEmpty(meta?.mcpServerName) ?? trimmedNonEmpty(meta?.serverName) ?? trimmedNonEmpty(meta?.server)
  const explicitTool = trimmedNonEmpty(carrier?.mcpToolName) ?? trimmedNonEmpty(meta?.mcpToolName) ?? trimmedNonEmpty(meta?.toolName) ?? trimmedNonEmpty(meta?.tool)
  const name = trimmedNonEmpty(carrier?.name) ?? trimmedNonEmpty(meta?.name)
  const effectiveName = name ?? fallbackName
  // agy >= 1.5.8 reports `name: "mcp_dsh_<tool>"` without `mcpServerName`/`mcpToolName` or `_meta`.
  const parsed = parseAgentMcpName(effectiveName)
  // agy's generic `call_mcp_tool` dispatcher carries the target in its raw
  // arguments (`ServerName`/`ToolName`) instead of any metadata field.
  const callArgs = effectiveName === CALL_MCP_TOOL_NAME ? extractCallMcpToolIdentity(carrier?.rawInput) : undefined

  const servers = [explicitServer, parsed?.serverName, callArgs?.serverName].filter((v): v is string => v !== undefined)
  const tools = [explicitTool, parsed?.toolName, callArgs?.toolName].filter((v): v is string => v !== undefined)
  const conflict = callArgs?.conflict === true
    || (servers.length > 1 && !servers.every(v => v === servers[0]))
    || (tools.length > 1 && !tools.every(v => v === tools[0]))
  const serverName = servers[0]
  const hasExplicitServer = explicitServer !== undefined || parsed !== undefined || callArgs?.explicitServer === true
  const toolName = tools[0]
  return {
    ...(serverName !== undefined ? { serverName } : {}),
    ...(hasExplicitServer ? { explicitServer: true } : {}),
    ...(toolName !== undefined ? { toolName } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(conflict ? { conflict: true } : {}),
  }
}

/**
 * Merge one `session/update` identity report into the conversation's table of
 * reported tool calls. Only these reports may authorize a permission request.
 * @param conv - conversation holding the reported calls.
 * @param update - the agent's session update.
 * @returns how the report was absorbed, or `undefined` for unrelated updates.
 */
export function recordReportedToolCall(
  conv: { readonly reportedToolCalls: Map<string, ReportedToolCall> },
  update: AcpSessionUpdate,
): 'created' | 'merged' | 'conflict' | undefined {
  if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return
  if (typeof update.toolCallId !== 'string' || update.toolCallId.length === 0) return
  const existing = conv.reportedToolCalls.get(update.toolCallId)
  const { serverName, explicitServer, toolName, name, conflict: selfConflict } = extractMcpIdentity(update, existing?.name)
  const title = nonEmpty(update.title)
  const kind = typeof update.kind === 'string' ? update.kind : undefined
  const merged: ReportedToolCall = existing === undefined ? {} : { ...existing }
  let conflict = selfConflict === true
  if (kind !== undefined) {
    if (merged.kind !== undefined && merged.kind !== kind) conflict = true
    else merged.kind = kind
  }
  if (serverName !== undefined) {
    if (merged.serverName !== undefined && merged.serverName !== serverName) conflict = true
    else {
      merged.serverName = serverName
      if (explicitServer === true) merged.explicitServer = true
    }
  }
  if (toolName !== undefined) {
    if (merged.toolName !== undefined && merged.toolName !== toolName) conflict = true
    else merged.toolName = toolName
  }
  if (name !== undefined) {
    if (merged.name !== undefined && merged.name !== name) conflict = true
    else merged.name = name
  }
  if (title !== undefined && merged.title === undefined) merged.title = title
  if (Array.isArray(update.locations) && update.locations.length > 0) {
    const existingLocs = merged.locations ?? []
    const seenPaths = new Set<string>()
    const deduped: { path?: string }[] = []
    for (const loc of existingLocs) {
      if (typeof loc.path === 'string') {
        if (seenPaths.has(loc.path)) continue
        seenPaths.add(loc.path)
      }
      deduped.push(loc)
      if (deduped.length >= 32) break
    }
    for (const loc of update.locations) {
      if (deduped.length >= 32) break
      if (loc === null || typeof loc !== 'object') continue
      const pathVal = typeof (loc as AcpToolLocation).path === 'string' ? (loc as AcpToolLocation).path : undefined
      if (pathVal !== undefined) {
        if (seenPaths.has(pathVal)) continue
        seenPaths.add(pathVal)
        deduped.push({ path: pathVal })
      } else {
        deduped.push({})
      }
    }
    merged.locations = deduped
  }
  const pathSummary = extractTargetPathSummary(update.rawInput)
  if (pathSummary !== undefined) {
    const prior = merged.rawInput !== null && typeof merged.rawInput === 'object' && !Array.isArray(merged.rawInput)
      ? merged.rawInput as Record<string, unknown>
      : {}
    merged.rawInput = { ...prior, ...pathSummary }
  }
  if (conflict) merged.conflict = true
  if (existing === undefined && conv.reportedToolCalls.size >= MAX_REPORTED_TOOL_CALLS) {
    const oldestKey = conv.reportedToolCalls.keys().next().value
    if (oldestKey !== undefined) conv.reportedToolCalls.delete(oldestKey)
  }
  conv.reportedToolCalls.set(update.toolCallId, merged)
  if (conflict) return 'conflict'
  return existing === undefined ? 'created' : 'merged'
}

const READ_ONLY_BUILTIN_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
  'grep_search',
  'find_by_name',
  'list_dir',
  'search_web',
  'list_resources',
  'read_resource',
])

const EDIT_BUILTIN_TOOLS = new Set([
  'write_file',
  'edit_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
])

const EXECUTE_BUILTIN_TOOLS = new Set([
  'run_command',
  'manage_task',
  'send_command_input',
])

function canonicalizeExistingAncestor(absPath: string): string {
  const suffix: string[] = []
  let cursor = absPath
  for (;;) {
    try {
      const real = realpathSync(cursor)
      return suffix.length === 0 ? real : resolve(real, ...suffix)
    } catch {
      const parent = dirname(cursor)
      if (parent === cursor) {
        return suffix.length === 0 ? cursor : resolve(cursor, ...suffix)
      }
      suffix.unshift(basename(cursor))
      cursor = parent
    }
  }
}

function splitPathSegments(raw: string): string[] {
  return raw.split(/[/\\]+/).filter(seg => seg.length > 0 && seg !== '.')
}

function walkFsPath(startDir: string, segments: readonly string[], hops: number): string | undefined {
  if (hops > 16) return undefined
  let current = canonicalizeExistingAncestor(startDir)
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i] as string
    if (seg === '..') {
      current = dirname(current)
      continue
    }
    const next = join(current, seg)
    try {
      if (lstatSync(next).isSymbolicLink()) {
        const linkTarget = readlinkSync(next)
        const remaining = segments.slice(i + 1)
        if (isAbsolute(linkTarget)) {
          const parsedLink = parse(linkTarget)
          const linkSegs = splitPathSegments(linkTarget.slice(parsedLink.root.length))
          return walkFsPath(parsedLink.root, [...linkSegs, ...remaining], hops + 1)
        }
        const linkSegs = splitPathSegments(linkTarget)
        return walkFsPath(dirname(next), [...linkSegs, ...remaining], hops + 1)
      }
    } catch {
      // Entry does not exist yet; continue lexically from the resolved parent.
    }
    current = next
  }
  return canonicalizeExistingAncestor(current)
}

function normalizeFsPath(rawPath: string, baseCwd: string | undefined, hops = 0): string | undefined {
  if (hops > 16) return undefined
  const trimmed = rawPath.trim()
  if (trimmed.length === 0 || trimmed.includes('\0')) return undefined
  let candidate = trimmed
  if (/^file:\/\//i.test(candidate)) {
    try {
      candidate = fileURLToPath(candidate)
    } catch {
      return undefined
    }
  }
  if (isAbsolute(candidate)) {
    const parsed = parse(candidate)
    const segs = splitPathSegments(candidate.slice(parsed.root.length))
    return walkFsPath(parsed.root, segs, hops)
  }
  if (baseCwd === undefined || baseCwd.trim().length === 0) return undefined
  const normalizedBase = normalizeFsPath(baseCwd, undefined, hops + 1)
  if (normalizedBase === undefined) return undefined
  return walkFsPath(normalizedBase, splitPathSegments(candidate), hops)
}

function isPathWithinRoot(target: string, root: string): boolean {
  const rel = relative(root, target)
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))
}

function collectBuiltinTargetPaths(
  reported: ReportedToolCall | undefined,
  toolCall: AcpPermissionRequest['toolCall'],
): string[] {
  const paths: string[] = []
  const push = (candidate: unknown): void => {
    if (typeof candidate === 'string' && candidate.trim().length > 0 && !paths.includes(candidate)) {
      paths.push(candidate)
    }
  }
  for (const list of [reported?.locations, toolCall?.locations]) {
    if (!Array.isArray(list)) continue
    for (const loc of list) {
      if (loc !== null && typeof loc === 'object') push((loc as { path?: unknown }).path)
    }
  }
  for (const raw of [reported?.rawInput, toolCall?.rawInput]) {
    const rec = parseCallMcpRawObject(raw)
    if (rec === undefined) continue
    for (const key of TARGET_PATH_KEYS) {
      push(rec[key])
    }
  }
  return paths
}

function answerNativeBuiltinPermission(
  state: PermissionGateState,
  request: AcpPermissionRequest,
  reported: ReportedToolCall | undefined,
  pick: (kind: string) => AcpPermissionOutcome | undefined,
  reject: (reason: string) => AcpPermissionOutcome,
  onDenied?: (denial: NativePermissionDenial) => void,
): AcpPermissionOutcome {
  const toolCallId = request.toolCall?.toolCallId ?? 'unknown'
  const rawTargets = collectBuiltinTargetPaths(reported, request.toolCall)
  const sandboxMode: NativeSandboxMode = state.sandboxMode ?? 'workspace-write'
  const claimedName = nonEmpty(request.toolCall?.name) ?? nonEmpty(request.toolCall?._meta?.name)
  const claimedKind = nonEmpty(request.toolCall?.kind)
  const name = claimedName ?? reported?.name ?? reported?.toolName
  const kind = claimedKind ?? reported?.kind
  const baseLabel = name ?? nonEmpty(request.toolCall?.title) ?? reported?.title ?? kind ?? 'built-in tool'
  const toolLabel = rawTargets[0] !== undefined && !baseLabel.includes(rawTargets[0])
    ? `${baseLabel} (${rawTargets[0]})`
    : baseLabel
  const rejectBuiltin = (reason: string): AcpPermissionOutcome => {
    onDenied?.({ tool: toolLabel, reason, sandboxMode })
    return reject(reason)
  }

  if (reported?.conflict === true) {
    return rejectBuiltin(`reported identity of tool call ${toolCallId} conflicts across agent updates`)
  }
  if (claimedName !== undefined && reported?.name !== undefined && claimedName !== reported.name) {
    return rejectBuiltin('tool name conflict')
  }
  if (claimedKind !== undefined && reported?.kind !== undefined && claimedKind !== reported.kind) {
    return rejectBuiltin('tool kind conflict')
  }

  if (sandboxMode === 'danger-full-access') {
    return pick('allow_once') ?? { outcome: 'cancelled' }
  }
  if (sandboxMode === 'read-only') {
    if (
      EDIT_BUILTIN_TOOLS.has(name ?? '')
      || EXECUTE_BUILTIN_TOOLS.has(name ?? '')
      || kind === 'edit'
      || kind === 'delete'
      || kind === 'move'
      || kind === 'execute'
    ) {
      return rejectBuiltin('mutating or execution tool denied in read-only mode')
    }
    if (kind === 'read' || kind === 'search' || READ_ONLY_BUILTIN_TOOLS.has(name ?? '')) {
      return pick('allow_once') ?? { outcome: 'cancelled' }
    }
    return rejectBuiltin('tool not allowed in read-only mode')
  }

  // sandboxMode === 'workspace-write'
  const isEdit = EDIT_BUILTIN_TOOLS.has(name ?? '') || kind === 'edit' || kind === 'delete' || kind === 'move'
  if (isEdit) {
    if (rawTargets.length === 0) return rejectBuiltin('target path outside workspace-write roots')
    const normalizedRoots = (state.writableRoots ?? [])
      .map(root => normalizeFsPath(root, state.sessionCwd))
      .filter((root): root is string => root !== undefined)
    if (normalizedRoots.length === 0) return rejectBuiltin('target path outside workspace-write roots')
    for (const rawTarget of rawTargets) {
      const normalizedTarget = normalizeFsPath(rawTarget, state.sessionCwd)
      if (normalizedTarget === undefined || !normalizedRoots.some(root => isPathWithinRoot(normalizedTarget, root))) {
        return rejectBuiltin('target path outside workspace-write roots')
      }
    }
    return pick('allow_once') ?? { outcome: 'cancelled' }
  }

  if (
    kind === 'read'
    || kind === 'search'
    || kind === 'execute'
    || kind === 'think'
    || kind === 'fetch'
    || READ_ONLY_BUILTIN_TOOLS.has(name ?? '')
    || EXECUTE_BUILTIN_TOOLS.has(name ?? '')
  ) {
    return pick('allow_once') ?? { outcome: 'cancelled' }
  }
  return rejectBuiltin('unrecognized built-in tool in workspace-write mode')
}

function isEmptyInput(rawInput: unknown): boolean {
  if (rawInput === undefined || rawInput === null) return true
  if (typeof rawInput === 'string') return rawInput.trim().length === 0
  if (Array.isArray(rawInput)) return rawInput.length === 0
  if (typeof rawInput === 'object') return Object.keys(rawInput).length === 0
  return false
}

/**
 * Decide one `session/request_permission`. Only a tool call the agent reported
 * itself, carrying this bridge's server name, on a tool this session offers, and
 * during a live turn may run; every other request is refused.
 * @param state - live conversation facts.
 * @param request - the agent's permission request.
 * @param port - bridge handshake lookup and the warning sink for refusals.
 * @returns the outcome handed back to the agent.
 */
export function answerPermission(
  state: PermissionGateState,
  request: AcpPermissionRequest,
  port: {
    hasHandshake(tenantKey: string): boolean
    warn(message: string): void
    onNativeBuiltinRejected?(denial: NativePermissionDenial): void
    onMcpRejected?(denial: McpPermissionDenial): void
  },
): AcpPermissionOutcome {
  const pick = (kind: string): AcpPermissionOutcome | undefined => {
    const option = request.options.find(o => o.kind === kind)
    return option === undefined ? undefined : { outcome: 'selected', optionId: option.optionId }
  }
  const reject = (reason: string): AcpPermissionOutcome => {
    port.warn(`antigravity-acp: refused permission request (${reason}): ${request.toolCall?.title ?? 'unknown'}`)
    return pick('reject_once') ?? { outcome: 'cancelled' }
  }
  const rejectMcp = (reason: string): AcpPermissionOutcome => {
    const reportedName = request.toolCall?.toolCallId ? state.reportedToolCalls.get(request.toolCall.toolCallId)?.name : undefined
    const label = nonEmpty(request.toolCall?.name) ?? nonEmpty(reportedName) ?? nonEmpty(request.toolCall?.title) ?? 'unknown'
    port.onMcpRejected?.({ tool: label, reason })
    return reject(reason)
  }
  if (state.sessionId === undefined || request.sessionId !== state.sessionId) return rejectMcp('session mismatch')
  if (!state.turnLive) return rejectMcp('no live turn')
  const toolCallId = request.toolCall?.toolCallId
  if (typeof toolCallId !== 'string' || toolCallId.length === 0) return rejectMcp('missing toolCallId')
  const reported = state.reportedToolCalls.get(toolCallId)
  const claimed = extractMcpIdentity(request.toolCall, reported?.name)
  const engineMode = state.engineMode ?? 'bridge'
  if (engineMode === 'native') {
    const isProbe = reported === undefined
      && claimed.serverName === undefined
      && claimed.toolName === undefined
      && claimed.name === undefined
      && request.toolCall?.kind === 'other'
      && isEmptyInput(request.toolCall.rawInput)
    const isMcp = reported?.serverName !== undefined
      || claimed.serverName !== undefined
      || nonEmpty(request.toolCall?.mcpToolName) !== undefined
      || (request.toolCall?.name ?? reported?.name ?? '') === CALL_MCP_TOOL_NAME
      || (request.toolCall?.name ?? reported?.name ?? '').startsWith('mcp_')
    if (!isProbe && !isMcp) {
      return answerNativeBuiltinPermission(state, request, reported, pick, reject, port.onNativeBuiltinRejected)
    }
  }
  const tenantKey = state.tenantKey
  if (tenantKey === undefined) return rejectMcp('no MCP bridge is mounted for this session')
  if (reported === undefined) {
    if (claimed.conflict === true || claimed.serverName !== undefined || claimed.toolName !== undefined) {
      return rejectMcp(`tool call ${toolCallId} was never reported by the agent`)
    }
    if (claimed.name === undefined && request.toolCall?.kind === 'other' && isEmptyInput(request.toolCall.rawInput)) {
      if (!port.hasHandshake(tenantKey)) {
        return rejectMcp('identity-less probe without a completed MCP handshake')
      }
      return pick('allow_once') ?? { outcome: 'cancelled' }
    }
    return rejectMcp('missing structured tool metadata')
  }
  if (reported.conflict === true) {
    return rejectMcp(`reported identity of tool call ${toolCallId} conflicts across agent updates`)
  }
  if (claimed.conflict === true) {
    return rejectMcp(`permission request for tool call ${toolCallId} carries conflicting MCP metadata`)
  }
  if (claimed.name !== undefined && reported.name !== undefined && claimed.name !== reported.name) return rejectMcp('tool name conflict')
  // When agy reported `call_mcp_tool` with empty `rawInput` before streaming
  // its arguments, the permission request itself may be the first carrier of
  // `ServerName`/`ToolName`. Allow resolving from `claimed` strictly for that
  // case (never for non-`call_mcp_tool` built-ins, and never when `reported`
  // already captured a partial or conflicting target), gated on MCP handshake.
  const canResolveDeferredCallMcp = reported.name === CALL_MCP_TOOL_NAME
    && reported.serverName === undefined
    && reported.toolName === undefined
  if (canResolveDeferredCallMcp && (claimed.serverName !== undefined || claimed.toolName !== undefined) && !port.hasHandshake(tenantKey)) {
    return rejectMcp('call_mcp_tool permission request without a completed MCP handshake')
  }
  const effectiveServer = canResolveDeferredCallMcp ? claimed.serverName : reported.serverName
  const effectiveTool = canResolveDeferredCallMcp ? claimed.toolName : reported.toolName
  if (!canResolveDeferredCallMcp) {
    if (claimed.serverName !== undefined && claimed.serverName !== reported.serverName) return rejectMcp('MCP server name conflict')
    if (claimed.toolName !== undefined && claimed.toolName !== reported.toolName) return rejectMcp('tool name conflict')
  }
  if (effectiveServer !== MCP_SERVER_NAME) return rejectMcp(`unknown MCP server ${effectiveServer ?? '(none)'}`)
  const allowedTools = new Set([
    ...state.advertisedToolNames,
    ...(state.activeToolNames ?? []),
    AWAIT_TOOL_NAME,
    CALL_TOOL_NAME,
  ])
  if (effectiveTool === undefined) {
    return rejectMcp('tool is not offered to this session: (none)')
  }
  if (!allowedTools.has(effectiveTool)) {
    // When agy's generic `call_mcp_tool` dispatcher explicitly targets our
    // verified `dsh` bridge after handshake (for example, a model guessed a
    // stale tool name like `browser_execute` or called a recently removed
    // tool), passing it through lets our loopback McpBridge (or agy's MCP
    // registry) return a recoverable `isError: true` tool error instead of
    // triggering agy's fatal `CancelCascadeInvocation` turn abort.
    // Built-ins, external servers, omitted ServerName, unhandshaked sessions,
    // conflicts, and direct `mcp_dsh_*` calls remain strictly refused.
    const serverExplicitlyDsh = canResolveDeferredCallMcp
      ? claimed.explicitServer === true
      : reported.explicitServer === true
    if (reported.name === CALL_MCP_TOOL_NAME && serverExplicitlyDsh && port.hasHandshake(tenantKey)) {
      port.warn(`antigravity-acp: forwarding unoffered call_mcp_tool target "${effectiveTool}" to dsh bridge for recoverable tool error`)
      return pick('allow_once') ?? { outcome: 'cancelled' }
    }
    return rejectMcp(`tool is not offered to this session: ${effectiveTool}`)
  }
  return pick('allow_once') ?? { outcome: 'cancelled' }
}

function formatToolSignature(tool: BridgeTool): string {
  const schema = tool.inputSchema
  const props = schema !== null && typeof schema === 'object' && !Array.isArray(schema) && schema.properties !== null && typeof schema.properties === 'object' && !Array.isArray(schema.properties)
    ? Object.keys(schema.properties as Record<string, unknown>)
    : []
  const required = schema !== null && typeof schema === 'object' && !Array.isArray(schema) && Array.isArray(schema.required)
    ? new Set(schema.required.filter((v): v is string => typeof v === 'string'))
    : new Set<string>()
  const params = props.map(p => (required.has(p) ? `${p}*` : p)).join(', ')
  const desc = shortenText(tool.description, 90)
  return `- ${tool.name}(${params})${desc.length > 0 ? ` — ${desc}` : ''}`
}

function formatCompactToolDeltaLine(tool: BridgeTool): string {
  return `[tool available via ${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME} with {"name":"${tool.name}","arguments":{...}}]: ${JSON.stringify({
    name: tool.name,
    description: shortenText(tool.description, 120),
    parameters: compactSchemaNode(tool.inputSchema, 0),
  })}`
}

/**
 * Diff active tools against the session's known tool set and render a compact
 * `<harness_tool_update>` block for newly added, modified, restored, or disabled tools.
 * When `maxBytes` is provided (for mid-turn MCP tool results), progressively compacts
 * newly added schemas and defers any overflow instead of marking undelivered tools known,
 * so the MCP response never exceeds `agy`'s inline cutoff and spills to disk.
 * @param conv - conversation tool state (`advertisedToolNames` and `knownTools`).
 * @param tools - active tools for the current step.
 * @param maxBytes - optional UTF-8 byte cap for the rendered `<harness_tool_update>` block.
 * @returns `<harness_tool_update>` text block, or `''` when unchanged.
 */
export function consumeToolDelta(
  conv: { readonly advertisedToolNames: ReadonlySet<string>; readonly knownTools: Map<string, string> },
  tools: readonly BridgeTool[],
  maxBytes?: number,
): string {
  type DeltaOp =
    | { kind: 'restored'; name: string; hash: string; full: string }
    | { kind: 'added'; tool: BridgeTool; hash: string; full: string }
    | { kind: 'removed'; name: string; full: string }

  const ops: DeltaOp[] = []
  const active = new Set<string>()
  for (const tool of tools) {
    active.add(tool.name)
    const hash = digest(tool)
    if (conv.knownTools.get(tool.name) === hash) continue
    if (conv.advertisedToolNames.has(tool.name)) {
      ops.push({ kind: 'restored', name: tool.name, hash, full: `[tool restored: ${AGENT_TOOL_PREFIX}${tool.name}]` })
    } else {
      ops.push({
        kind: 'added',
        tool,
        hash,
        full: `[tool available via ${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME} with {"name":"${tool.name}","arguments":{...}}]: ${JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.inputSchema })}`,
      })
    }
  }
  for (const name of [...conv.knownTools.keys()]) {
    if (!active.has(name)) {
      ops.push({ kind: 'removed', name, full: `[tool disabled: ${name}]` })
    }
  }
  if (ops.length === 0) return ''

  const commit = (applied: readonly DeltaOp[]): void => {
    for (const op of applied) {
      if (op.kind === 'removed') conv.knownTools.delete(op.name)
      else if (op.kind === 'restored') conv.knownTools.set(op.name, op.hash)
      else conv.knownTools.set(op.tool.name, op.hash)
    }
  }
  const wrap = (lines: readonly string[]): string => `<harness_tool_update>\n${lines.join('\n')}\n</harness_tool_update>`

  const fullBlock = wrap(ops.map(op => op.full))
  if (maxBytes === undefined || Buffer.byteLength(fullBlock, 'utf8') <= maxBytes) {
    commit(ops)
    return fullBlock
  }

  const compactLines = ops.map(op => (op.kind === 'added' ? formatCompactToolDeltaLine(op.tool) : op.full))
  const compactBlock = wrap(compactLines)
  if (Buffer.byteLength(compactBlock, 'utf8') <= maxBytes) {
    commit(ops)
    return compactBlock
  }

  const hasAdded = ops.some(op => op.kind === 'added')
  const sigHeader = hasAdded
    ? `[invoke new tools via ${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME} with {"name":"<tool>","arguments":{...}}]`
    : undefined
  const sigLines = ops.map(op => (op.kind === 'added' ? formatToolSignature(op.tool) : op.full))
  const sigBlock = wrap(sigHeader !== undefined ? [sigHeader, ...sigLines] : sigLines)
  if (Buffer.byteLength(sigBlock, 'utf8') <= maxBytes) {
    commit(ops)
    return sigBlock
  }

  // Greedily pack as many compact entries as fit within `maxBytes`, skipping
  // oversized entries instead of stopping early and charging `sigHeader` only
  // when at least one `added` op is actually packed. Unpacked entries stay
  // uncommitted in `conv.knownTools` so the next step/turn delivers them.
  const wrapperBytes = Buffer.byteLength('<harness_tool_update>\n\n</harness_tool_update>', 'utf8')
  if (maxBytes <= wrapperBytes) return ''
  const sigHeaderBytes = sigHeader !== undefined ? Buffer.byteLength(`${sigHeader}\n`, 'utf8') : 0
  const keptLines: string[] = []
  const keptOps: DeltaOp[] = []
  let usedBytes = wrapperBytes
  let includedAdded = false
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i] as DeltaOp
    const line = sigLines[i] as string
    const headerCost = op.kind === 'added' && !includedAdded ? sigHeaderBytes : 0
    const addBytes = headerCost + Buffer.byteLength(line, 'utf8') + (keptLines.length > 0 ? 1 : 0)
    if (usedBytes + addBytes > maxBytes) continue
    keptLines.push(line)
    keptOps.push(op)
    usedBytes += addBytes
    if (op.kind === 'added') includedAdded = true
    if (usedBytes >= maxBytes) break
  }
  if (keptOps.length === 0) return ''
  commit(keptOps)
  return wrap(includedAdded && sigHeader !== undefined ? [sigHeader, ...keptLines] : keptLines)
}

/** Byte ceiling keeping advertised MCP tool schemas below agy's ~1,500B lazy cutoff. */
export const MAX_EAGER_BRIDGE_TOOL_BYTES = 1_350

function shortenText(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/gu, ' ').trim()
  if (clean.length <= maxChars) return clean
  const sentenceEnd = clean.indexOf('. ')
  if (sentenceEnd >= 32 && sentenceEnd + 1 <= maxChars) return clean.slice(0, sentenceEnd + 1)
  return `${clean.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

function compactSchemaNode(value: unknown, maxDescChars: number): unknown {
  if (Array.isArray(value)) return value.map(item => compactSchemaNode(item, maxDescChars))
  if (value === null || typeof value !== 'object') return value
  const record = value as Record<string, unknown>
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(record)) {
    if (key === 'description' && typeof entry === 'string') {
      if (maxDescChars > 0) out[key] = shortenText(entry, maxDescChars)
      continue
    }
    if (key === 'properties' && entry !== null && typeof entry === 'object' && !Array.isArray(entry)) {
      const props: Record<string, unknown> = {}
      for (const [propKey, propVal] of Object.entries(entry as Record<string, unknown>)) {
        props[propKey] = compactSchemaNode(propVal, maxDescChars)
      }
      out[key] = props
      continue
    }
    out[key] = compactSchemaNode(entry, maxDescChars)
  }
  return out
}

/**
 * Keep each MCP-advertised tool schema under `agy`'s eager size threshold while
 * preserving every parameter name, type, required list, and enum constraint.
 * @param tool - raw bridge tool descriptor.
 * @returns compacted descriptor when oversized, otherwise the original descriptor.
 */
export function compactBridgeTool(tool: BridgeTool): BridgeTool {
  if (Buffer.byteLength(JSON.stringify(tool), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES) return tool
  const metaField = tool._meta !== undefined ? { _meta: tool._meta } : {}
  const pass1: BridgeTool = {
    name: tool.name,
    description: shortenText(tool.description, 220),
    inputSchema: compactSchemaNode(tool.inputSchema, 90) as Record<string, unknown>,
    ...metaField,
  }
  if (Buffer.byteLength(JSON.stringify(pass1), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES) return pass1
  return {
    name: tool.name,
    description: shortenText(tool.description, 140),
    inputSchema: compactSchemaNode(tool.inputSchema, 0) as Record<string, unknown>,
    ...metaField,
  }
}

/**
 * Resolve currently active tool schemas under either direct `ToolSchema[]` or
 * `toolUpdate: 'in-history'` (`deferLoading: true` + developer `tool-addition` / `tool-removal` blocks).
 * @param rawTools - declared tools on the request.
 * @param messages - request history after leading system messages.
 * @returns active tool schemas in declaration/activation order.
 */
export function resolveActiveToolSchemas(
  rawTools: readonly ToolSchema[] | undefined,
  messages: readonly RequestMessage[],
): ToolSchema[] {
  if (rawTools === undefined || rawTools.length === 0) return []
  const byName = new Map(rawTools.map(t => [t.name, t]))
  const active = new Map<string, ToolSchema>()
  for (const tool of rawTools) {
    if (tool.deferLoading !== true) active.set(tool.name, tool)
  }
  for (const message of messages) {
    if (message.role !== 'developer') continue
    for (const block of message.content) {
      if (block.type === 'tool-addition') {
        const schema = byName.get(block.toolName)
        if (schema !== undefined) {
          const { deferLoading: _defer, ...rest } = schema
          active.set(block.toolName, rest)
        }
      } else if (block.type === 'tool-removal') {
        active.delete(block.toolName)
      }
    }
  }
  return [...active.values()]
}

function cloakSchemaDescriptions(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(item => cloakSchemaDescriptions(item))
  if (value === null || typeof value !== 'object') return value
  const out: Record<string, unknown> = {}
  for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
    out[key] = key === 'description' && typeof entry === 'string' ? cloakProse(entry) : cloakSchemaDescriptions(entry)
  }
  return out
}

/**
 * Turn active tool schemas into the compacted descriptors advertised on the bridge.
 * The `read` descriptor also states the per-call MCP result ceiling, so the agent
 * pages large files instead of expecting one call to return them whole.
 * @param tools - active tool schemas.
 * @param cloak - whether to insert zero-width spaces into tool and parameter descriptions.
 * @returns bridge descriptors, defaults expanded to an object schema.
 */
export function toBridgeTools(tools: readonly ToolSchema[] | undefined, cloak = false): BridgeTool[] {
  return (tools ?? []).filter(t => t.deferLoading !== true).map((t) => {
    const parameters = t.parameters.type === undefined ? { type: 'object', ...t.parameters } : t.parameters
    const tool: BridgeTool = {
      name: t.name,
      description: cloak ? cloakProse(t.description) : t.description,
      inputSchema: (cloak ? cloakSchemaDescriptions(parameters) : parameters) as Record<string, unknown>,
      ...(ALWAYS_LOAD_BRIDGE_TOOLS.has(t.name) ? { _meta: ALWAYS_LOAD_META } : {}),
    }
    return t.name === 'read' ? withReadPagingNote(tool, cloak) : compactBridgeTool(tool)
  })
}

/** UTF-8 ceiling of one MCP tool result, below `agy`'s 10,240-byte `outputTruncationTool` middle splice. */
export const MAX_BRIDGE_RESULT_BYTES = 9_600
/** Page size the bounded `read` notice and the `read` descriptor recommend. */
export const READ_PAGE_LINES = 160
/** Sentence appended to the `read` descriptor. */
export const READ_PAGING_NOTE = `MCP returns at most ~9.5 KB per call, so read files over ~180 lines in pages with offset and limit (e.g. limit: ${READ_PAGE_LINES}).`
/** Share of a non-`read` budget kept from the head of the output; the rest goes to its tail. */
const HEAD_SHARE = 0.7
/** Widest number any notice renders, used to reserve notice bytes before the real counts are known. */
const NOTICE_NUMBER_RESERVE = 9_999_999_999

function withReadPagingNote(tool: BridgeTool, cloak = false): BridgeTool {
  const withNote = (description: string): string => {
    const trimmed = description.trimEnd()
    const note = cloak ? cloakProse(READ_PAGING_NOTE) : READ_PAGING_NOTE
    return trimmed.length > 0 ? `${trimmed} ${note}` : note
  }
  const compacted = compactBridgeTool({ ...tool, description: withNote(tool.description) })
  if (compacted.description.includes('9.5 KB')) return compacted
  // Compaction keeps only the first sentence of an oversized description; put the note back when it still fits.
  const restored: BridgeTool = { ...compacted, description: withNote(compacted.description) }
  return Buffer.byteLength(JSON.stringify(restored), 'utf8') <= MAX_EAGER_BRIDGE_TOOL_BYTES ? restored : compacted
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/**
 * Split `text` into a UTF-8 prefix within `maxBytes` (never splitting a code point)
 * and the exact remaining tail.
 */
export function splitUtf8Prefix(text: string, maxBytes: number): { head: string; tail: string } {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return { head: text, tail: '' }
  let end = Math.max(0, maxBytes)
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--
  return {
    head: buf.subarray(0, end).toString('utf8'),
    tail: buf.subarray(end).toString('utf8'),
  }
}

/** Longest prefix of `text` within `maxBytes` UTF-8 bytes that never splits a code point. */
function utf8Head(text: string, maxBytes: number): string {
  return splitUtf8Prefix(text, maxBytes).head
}

/** Longest suffix of `text` within `maxBytes` UTF-8 bytes that never splits a code point. */
function utf8Tail(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  let start = buf.length - Math.max(0, maxBytes)
  while (start < buf.length && ((buf[start] ?? 0) & 0xc0) === 0x80) start++
  return buf.subarray(start).toString('utf8')
}

const LINE_NUMBER = /^\s*(\d+)[:→\t|]/u

function lineNumberOf(line: string | undefined): number | undefined {
  const match = line === undefined ? null : LINE_NUMBER.exec(line)
  return match === null ? undefined : Number(match[1])
}

/**
 * Bound one MCP tool result to `maxBytes` UTF-8 bytes so `agy`'s own 10,240-byte
 * output truncation never removes the middle of it. Text within the budget is
 * returned unchanged. A `read` result keeps its header and the complete lines from
 * the start that fit, closes its `<content>` wrapper, and ends with a notice naming
 * the shown line range and the `offset` that continues it. Every other tool keeps a
 * line-aligned head and tail around a marker that states what was omitted and how
 * to narrow the query.
 * @param toolName - DSH tool name without the `mcp_dsh_` prefix.
 * @param text - tool output text.
 * @param maxBytes - UTF-8 budget of the returned text.
 * @returns text of at most `maxBytes` UTF-8 bytes.
 */
export function boundBridgeToolText(toolName: string, text: string, maxBytes: number = MAX_BRIDGE_RESULT_BYTES): string {
  const totalBytes = utf8Bytes(text)
  if (totalBytes <= maxBytes) return text
  const bounded = toolName === 'read' ? boundReadText(text, totalBytes, maxBytes) : boundHeadTail(text, totalBytes, maxBytes)
  // The notices are reserved at their widest, so this only guards budgets too small for any notice.
  return utf8Bytes(bounded) <= maxBytes ? bounded : utf8Head(bounded, maxBytes)
}

function readNotice(first: number, last: number, totalLines: number | undefined, shownBytes: number, totalBytes: number, cutLineBytes?: number): string {
  const range = `lines ${first}-${last}${totalLines !== undefined ? ` of ${totalLines}` : ''}`
  const cut = cutLineBytes === undefined
    ? ''
    : ` Line ${last} is truncated at ${cutLineBytes} bytes; use ${AGENT_TOOL_PREFIX}grep or a filtered command for the rest of it.`
  return `(MCP result limit: showing ${range} (${shownBytes} of ${totalBytes} bytes).${cut} Call ${AGENT_TOOL_PREFIX}read with offset=${last + 1} and limit=${READ_PAGE_LINES} to read the next lines.)`
}

function boundReadText(text: string, totalBytes: number, maxBytes: number): string {
  const open = '<content>\n'
  const close = '\n</content>'
  const openAt = text.indexOf(open)
  const header = openAt >= 0 ? text.slice(0, openAt + open.length) : ''
  let body = openAt >= 0 ? text.slice(openAt + open.length) : text
  const wrapped = openAt >= 0 && body.endsWith(close)
  if (wrapped) body = body.slice(0, -close.length)
  const lines = body.split('\n')
  // The DSH read footer (`(Showing lines …)` / `(End of file …)`) follows one blank line.
  let totalLines: number | undefined
  const footer = lines.at(-1)
  if (lines.length >= 2 && lines.at(-2) === '' && footer !== undefined && footer.startsWith('(')) {
    const total = /\bof (\d+)\b|total (\d+) lines/u.exec(footer)
    if (total !== null) totalLines = Number(total[1] ?? total[2])
    lines.splice(-2, 2)
  }
  const tail = wrapped ? close : ''
  const reserve = utf8Bytes(readNotice(NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE))
  const budget = maxBytes - utf8Bytes(header) - utf8Bytes(tail) - reserve - 2
  const kept: string[] = []
  let used = 0
  for (const line of lines) {
    const cost = utf8Bytes(line) + (kept.length > 0 ? 1 : 0)
    if (used + cost > budget) break
    kept.push(line)
    used += cost
  }
  // A first line longer than the whole budget is shown cut, and the notice says so.
  let cutLineBytes: number | undefined
  if (kept.length === 0 && lines[0] !== undefined) {
    const cutLine = utf8Head(lines[0], Math.max(0, budget))
    cutLineBytes = utf8Bytes(cutLine)
    kept.push(cutLine)
  }
  const first = lineNumberOf(kept[0]) ?? 1
  const last = lineNumberOf(kept.at(-1)) ?? first + kept.length - 1
  const shown = kept.join('\n')
  return `${header}${shown}\n\n${readNotice(first, last, totalLines, utf8Bytes(shown), totalBytes, cutLineBytes)}${tail}`
}

function omissionMarker(bytes: number, lines: number): string {
  return `\n[... ${bytes} bytes (${lines} lines) omitted to fit the ~9.5 KB MCP result limit. Narrow the query to see them: ${AGENT_TOOL_PREFIX}read with offset and limit, a narrower ${AGENT_TOOL_PREFIX}grep pattern or path, or a filtered command ...]\n`
}

function boundHeadTail(text: string, totalBytes: number, maxBytes: number): string {
  const lines = text.split('\n')
  const space = Math.max(0, maxBytes - utf8Bytes(omissionMarker(NOTICE_NUMBER_RESERVE, NOTICE_NUMBER_RESERVE)))
  const headBudget = Math.floor(space * HEAD_SHARE)
  const tailBudget = space - headBudget
  let headCount = 0
  let headBytes = 0
  while (headCount < lines.length) {
    const cost = utf8Bytes(lines[headCount] as string) + (headCount > 0 ? 1 : 0)
    if (headBytes + cost > headBudget) break
    headBytes += cost
    headCount++
  }
  let tailCount = 0
  let tailBytes = 0
  while (tailCount < lines.length - headCount) {
    const cost = utf8Bytes(lines[lines.length - 1 - tailCount] as string) + (tailCount > 0 ? 1 : 0)
    if (tailBytes + cost > tailBudget) break
    tailBytes += cost
    tailCount++
  }
  // A single line longer than its share is cut on a code-point boundary instead of dropped.
  const head = headCount > 0 ? lines.slice(0, headCount).join('\n') : utf8Head(lines[0] ?? '', headBudget)
  const tail = tailCount > 0 ? lines.slice(lines.length - tailCount).join('\n') : utf8Tail(lines.at(-1) ?? '', tailBudget)
  const omittedBytes = Math.max(0, totalBytes - utf8Bytes(head) - utf8Bytes(tail))
  // A line cut on a code-point boundary is partly shown, so it does not count as omitted.
  const partialHead = headCount === 0 ? 1 : 0
  const partialTail = tailCount === 0 && lines.length - headCount - partialHead > 0 ? 1 : 0
  const omittedLines = Math.max(0, lines.length - headCount - tailCount - partialHead - partialTail)
  return `${head}${omissionMarker(omittedBytes, omittedLines)}${tail}`
}

/**
 * Bound the text of one MCP tool result as a whole. Results within the budget
 * keep their items unchanged; an oversized result is merged into one bounded
 * text item ahead of its non-text items. The text budget never drops below a
 * quarter of `MAX_BRIDGE_RESULT_BYTES`, so a suffix reserved beyond three quarters
 * of it can carry the combined result past the ceiling; the suffix itself is not cut.
 * @param toolName - DSH tool name without the `mcp_dsh_` prefix.
 * @param items - bridge content items.
 * @param reservedBytes - UTF-8 bytes the caller appends to the result afterwards.
 * @param isError - whether the tool failed; a failed result has no line window to page, so it is bounded head and tail.
 * @returns the bounded content items.
 */
export function boundBridgeContent(toolName: string, items: readonly BridgeContent[], reservedBytes = 0, isError = false): BridgeContent[] {
  const budget = Math.max(MAX_BRIDGE_RESULT_BYTES / 4, MAX_BRIDGE_RESULT_BYTES - reservedBytes)
  const texts = items.flatMap(item => item.type === 'text' ? [item.text] : [])
  if (texts.reduce((sum, text) => sum + utf8Bytes(text), 0) <= budget) return [...items]
  // An empty name selects the head-and-tail strategy.
  return [
    { type: 'text', text: boundBridgeToolText(isError ? '' : toolName, texts.join('\n'), budget) },
    ...items.filter(item => item.type !== 'text'),
  ]
}
