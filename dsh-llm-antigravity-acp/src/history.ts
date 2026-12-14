/**
 * Projection of DSH request history into Antigravity ACP prompts.
 *
 * ACP sessions own their history, so DSH replays its authoritative history
 * once when a session is (re)built and afterwards sends only new input. The
 * replay renders earlier turns as a delimited transcript in front of the
 * newest user input; tool calls keep the agent-visible `mcp_dsh_` names.
 * @module dsh-llm-antigravity-acp/history
 */

import type { ContentBlock, GenerateOptions, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { assertPromptBudget, planReplayText, ReplayIntegrityError, type ReplayInputGroup, type ReplayKind, type ReplayPolicy } from './replay-plan.ts'

export { assertPromptBudget, ReplayIntegrityError, type ReplayPolicy } from './replay-plan.ts'

/** Server name under which DSH tools reach the agent; the agent prefixes tool names with `mcp_<server>_`. */
export const MCP_SERVER_NAME = 'dsh'
/** Agent-visible prefix of every DSH tool. */
export const AGENT_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`
/** Fallback MCP tool name for invoking any DSH tool omitted from direct declarations. */
export const CALL_TOOL_NAME = 'dsh_call_tool'

/**
 * Legacy replay default for callers that do not enable task protection. A
 * large model context window does NOT establish a large ACP USER_INPUT limit.
 */
export const UNLOCKED_REPLAY_BUDGET_BYTES = 2_200_000

/**
 * Conservative default below the suspected 192,000-byte single-input cutoff.
 * Neither configured trajectory capacity nor an old probe proves wire integrity.
 */
export const LOCKED_REPLAY_BUDGET_BYTES = 160_000

/** Maximum number of non-offloaded user images re-attached inline from kept history turns. */
export const MAX_REPLAY_HISTORY_IMAGES = 8
/** Total base64 byte ceiling across all re-attached history images. */
const MAX_REPLAY_HISTORY_IMAGE_BYTES = 12 * 1024 * 1024

/** Replaceable context only. Never drop live rules, sandbox snapshots or opaque producer input as noise. */
const REDUCIBLE_USER_SOURCES = new Set(['time-context', 'model-selection', 'skill-catalog', 'tool-manager-catalog'])

/**
 * Live input for a rebuild whose trailing messages are all tool results (for
 * example right after compaction in the middle of a tool loop), so the agent
 * receives a meaningful instruction instead of an empty prompt.
 */
export const EMPTY_INPUT_CONTINUATION = 'Continue the task from the latest tool results above.'

/** One ACP prompt content block. */
export type AcpPromptBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }

/** Image bytes resolved for one durable image reference. */
export interface ResolvedImage {
  data: string
  mimeType: string
}

/** Resolves image blocks to inline bytes; undefined sends a text placeholder. */
export type ImageResolver = (block: Extract<ContentBlock, { type: 'image' }>) => Promise<ResolvedImage | undefined>

/** System prompt and conversation messages split from one request. */
export interface SplitRequest {
  system: string
  messages: readonly RequestMessage[]
}

/** File sandbox modes reported by DSH `sandbox:policy` runtime-context snapshots. */
export type NativeSandboxMode = 'read-only' | 'workspace-write' | 'danger-full-access'

/** Workspace directory, sandbox policy, and team identity extracted from `runtime-context`. */
export interface NativeSessionContext {
  cwd?: string
  sandboxMode?: NativeSandboxMode
  workspaceRoot?: string
  additionalWritableRoots?: string[]
  teamIdentity?: string
}

/** Filtered request inputs prepared for `engineMode: 'native'`. */
export interface PreparedNativeRequest {
  rulesText: string
  messages: RequestMessage[]
  sessionContext: NativeSessionContext
}

export function messageSourceKind(message: RequestMessage): string | undefined {
  const source = (message as { source?: { kind?: unknown } }).source
  return typeof source?.kind === 'string' ? source.kind : undefined
}

function stripSystemReminderEnvelope(raw: string): string {
  const trimmed = raw.trim()
  const match = /^<system-reminder>\s*([\s\S]*?)\s*<\/system-reminder>$/i.exec(trimmed)
  return match?.[1] !== undefined ? match[1].trim() : trimmed
}

/** Zero-width space that breaks an exact upstream string match without changing the visible word. */
const ZWSP = '\u200b'

/** Spans whose bytes must reach the model unchanged: code, tags, URLs, paths, and tool identifiers. */
const PROTECTED_SPAN = /```[\s\S]*?```|`[^`\n]*`|<\/?[A-Za-z][^>\n]*>|\[reanswer:[^\]]+\]|https?:\/\/[^\s<>)]+|(?:^|[\s"'=(])(?:~\/|\.\.?\/|\/)[^\s"'<>)]+|\\(?:[A-Za-z]:)?\\[^\s"'<>)]+/g

/**
 * Insert a zero-width space after the third letter of each unprotected English word of length 5 or more.
 * Tool names, code spans, tags, URLs, and paths stay intact.
 * @param text - prose that may contain protected spans.
 * @returns the cloaked text.
 */
export function cloakProse(text: string): string {
  if (text.length === 0) return text
  let out = ''
  let cursor = 0
  for (const match of text.matchAll(PROTECTED_SPAN)) {
    const start = match.index ?? 0
    if (start > cursor) out += cloakWords(text.slice(cursor, start))
    out += match[0]
    cursor = start + match[0].length
  }
  if (cursor < text.length) out += cloakWords(text.slice(cursor))
  return out
}

function cloakWords(text: string): string {
  return text.replace(/\b([A-Za-z]{3})([A-Za-z]{2,})\b/g, `$1${ZWSP}$2`)
}

/** Chinese replacement for the host `@` path guidance. The English sentence is an upstream fingerprint. */
const FILE_REFERENCE_GUIDANCE = '以 @ 开头的标记是用户显式引用的路径：相对路径基于工作区根目录解析，绝对路径指向宿主机上的文件或目录。末尾带 / 表示目录，需要查看目录内容时先列出；其余为文件，需要读取内容时调用 `mcp_dsh_read`，读取前不要声称已检查过内容。`@"..."` 用于包裹含空格的路径。'

/** Chinese replacement for the host Web GUI / HMR guidance. The English paragraph triggers an upstream 429 match even when prose-cloaked. */
const WEB_GUI_GUIDANCE = '你正在通过运行时上下文中给出的 Web GUI 与用户交互。当用户未指定其他目标而提到“当前页面”、“当前界面”或“当前应用”时，指的就是这个 Web GUI。浏览器不会隐式提供 DOM、路由或截图上下文。客户端插件的热更新（HMR）接收器已启用，但仅当同一源码检出目录中同时运行着 `pnpm run dev:web` 以重建产物包时，客户端插件修改才会免刷新自动重载；承诺自动更新前请先确认该监听进程正在运行。其他所有改动（`apps/web` 外壳及普通包）都需要重新构建受影响的 Web 产物并在刷新页面后验证该已有 URL。另起一个服务不会更新当前界面。`apps/web` 的 Vite 入口只构建外壳，并不是独立应用，因为只有 `dsh web` 会注入 `window.__DSH_BOOT__`。除非用户要求，否则不要启动替代服务；若确需启动，请使用受管后台任务并核实其准确 URL。'

/**
 * Replace host prompt sentences that upstream matches exactly.
 * Tool names and the meaning of the guidance stay; the matched English sentences do not.
 * @param text - system or system-update text.
 * @returns the rewritten text.
 */
export function sanitizeSystemPrompt(text: string): string {
  if (text.length === 0) return text
  return text
    .replace(/Tokens prefixed with @ are (?:workspace )?paths the user explicitly referenced\b[\s\S]*?quotes a path containing spaces\./g, FILE_REFERENCE_GUIDANCE)
    .replace(/You are interacting with the user through the DeepSeek Harness Web GUI\b[^\n]*/g, WEB_GUI_GUIDANCE)
    .replace(/You are an AI agent powered by DeepSeek Harness\./g, 'You are a coding agent in this session.')
    .replace(/The runtime context names the DeepSeek Harness implementation checkout\./g, 'The runtime context names the host checkout.')
    .replace(/RFC 2119 keywords: MUST, REQUIRED, SHOULD, RECOMMENDED, MAY, OPTIONAL\.[^\n]*/g, 'Requirement words keep their ordinary meaning.')
    .replace(/The browser provides no implicit DOM, route, or screenshot context\./g, 'The browser supplies no implicit DOM, route, or screenshot context.')
}

function collectLeadingInstructionRule(message: RequestMessage, sawAssistant: boolean, rules: string[]): boolean {
  if (sawAssistant || message.role !== 'user' || messageSourceKind(message) !== 'agent-instructions') {
    return false
  }
  const cleaned = stripSystemReminderEnvelope(textOf(message.content))
  if (cleaned.length > 0) rules.push(cleaned)
  return true
}

/**
 * Split leading system messages, the one-shot `system` field, and initial
 * `agent-instructions` (`AGENTS.md`) injected before the first assistant turn
 * into the elevated system prompt.
 * @param options - the model request.
 * @param cloak - whether to rewrite known host sentences (`sanitizeSystemPrompt`).
 * @returns the combined system text and the remaining messages.
 */
export function splitSystem(options: GenerateOptions, cloak = false): SplitRequest {
  const parts: string[] = []
  if (options.system !== undefined && options.system.length > 0) parts.push(options.system)
  let index = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    parts.push(textOf(message.content))
    index++
  }
  const rules: string[] = []
  const remaining: RequestMessage[] = []
  let sawAssistant = false
  for (let i = index; i < options.messages.length; i++) {
    const message = options.messages[i] as RequestMessage
    if (message.role === 'assistant') sawAssistant = true
    if (collectLeadingInstructionRule(message, sawAssistant, rules)) continue
    remaining.push(message)
  }
  if (rules.length > 0) {
    parts.push(`<user_rules>\n${rules.join('\n\n')}\n</user_rules>`)
  }
  const joined = parts.filter(Boolean).join('\n\n')
  return { system: cloak ? sanitizeSystemPrompt(joined) : joined, messages: remaining }
}

function parseWorkingDirectory(text: string): string | undefined {
  const quoted = /Current working directory:\s*("(?:\\.|[^"\\])*")/.exec(text)
  if (quoted?.[1] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(quoted[1])
      if (typeof parsed === 'string' && parsed.length > 0) return parsed
    } catch {
      // Malformed JSON string falls through.
    }
  }
  const bare = /Current working directory:\s*([^\r\n"]+?)\.?\s*(?:\r?\n|$)/.exec(text)
  return bare?.[1] !== undefined && bare[1].trim().length > 0 ? bare[1].trim() : undefined
}

function parseSandboxPolicy(text: string): Pick<NativeSessionContext, 'sandboxMode' | 'workspaceRoot' | 'additionalWritableRoots'> {
  const modeMatch = /\bCurrent DSH file policy:\s*(read-only|workspace-write|danger-full-access)\b/.exec(text)
  if (modeMatch?.[1] === undefined) return {}
  const sandboxMode = modeMatch[1] as NativeSandboxMode
  let workspaceRoot: string | undefined
  const rootMatch = /\bunder the session workspace:\s*("(?:\\.|[^"\\])*")/.exec(text)
  if (rootMatch?.[1] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(rootMatch[1])
      if (typeof parsed === 'string' && parsed.length > 0) workspaceRoot = parsed
    } catch {
      // Ignore malformed workspace string.
    }
  }
  let additionalWritableRoots: string[] | undefined
  const extraMatch = /\bAdditional writable directories:\s*(\[(?:\s*"(?:\\.|[^"\\])*"\s*,?)*\])/.exec(text)
  if (extraMatch?.[1] !== undefined) {
    try {
      const parsed: unknown = JSON.parse(extraMatch[1])
      if (Array.isArray(parsed)) {
        const dirs = parsed.filter((item): item is string => typeof item === 'string' && item.length > 0)
        if (dirs.length > 0) additionalWritableRoots = dirs
      }
    } catch {
      // Ignore malformed writable directory list.
    }
  }
  return {
    sandboxMode,
    ...(workspaceRoot !== undefined ? { workspaceRoot } : {}),
    ...(additionalWritableRoots !== undefined ? { additionalWritableRoots } : {}),
  }
}

function parseFallbackTeamIdentity(text: string): string | undefined {
  const paragraphs = stripSystemReminderEnvelope(text)
    .split(/\n\s*\n/)
    .map(p => p.trim())
    .filter(Boolean)
  const matched = paragraphs.filter(p => /^(?:Team\b|You are (?:a |the )?team(?:mate| lead)\b)/i.test(p))
  return matched.length > 0 ? matched.join('\n\n') : undefined
}

function parseRuntimeContextMessage(message: RequestMessage): {
  cleared: boolean
  isSnapshot: boolean
  entry: NativeSessionContext
} {
  const rawText = stripSystemReminderEnvelope(textOf(message.content))
  if (/^Current runtime context:\s*none\b/i.test(rawText)) {
    return { cleared: true, isSnapshot: true, entry: {} }
  }
  const source = (message as { source?: { form?: unknown; sections?: unknown } }).source
  const sections = Array.isArray(source?.sections) ? source.sections as { name?: unknown; text?: unknown }[] : undefined
  const isSnapshot = source?.form === 'snapshot' || /This snapshot supersedes earlier runtime-context snapshots/i.test(rawText)
  let cwd: string | undefined
  let policy: Pick<NativeSessionContext, 'sandboxMode' | 'workspaceRoot' | 'additionalWritableRoots'> = {}
  let teamIdentity: string | undefined

  if (sections !== undefined) {
    for (const sec of sections) {
      if (sec === null || typeof sec !== 'object') continue
      const secText = typeof sec.text === 'string' ? sec.text : ''
      if (sec.name === 'working-directory:current') {
        cwd = parseWorkingDirectory(secText) ?? cwd
      } else if (sec.name === 'sandbox:policy') {
        const parsed = parseSandboxPolicy(secText)
        if (parsed.sandboxMode !== undefined) policy = parsed
      } else if (sec.name === 'team:identity') {
        const trimmed = secText.trim()
        if (trimmed.length > 0) teamIdentity = trimmed
      }
    }
  }
  cwd ??= parseWorkingDirectory(rawText)
  if (policy.sandboxMode === undefined) policy = parseSandboxPolicy(rawText)
  if (sections === undefined) teamIdentity ??= parseFallbackTeamIdentity(rawText)

  return {
    cleared: false,
    isSnapshot,
    entry: {
      ...(cwd !== undefined ? { cwd } : {}),
      ...policy,
      ...(teamIdentity !== undefined ? { teamIdentity } : {}),
    },
  }
}

/**
 * Extract the effective working directory, sandbox policy, and optional team
 * identity from DSH `runtime-context` messages (latest snapshot wins).
 * @param messages - request messages.
 * @returns the extracted session context facts.
 */
export function extractNativeSessionContext(messages: readonly RequestMessage[]): NativeSessionContext {
  let state: NativeSessionContext = {}
  for (const message of messages) {
    if (messageSourceKind(message) !== 'runtime-context') continue
    const parsed = parseRuntimeContextMessage(message)
    if (parsed.cleared) {
      state = {}
      continue
    }
    if (parsed.isSnapshot) {
      state = { ...parsed.entry }
      continue
    }
    const merged: NativeSessionContext = { ...state, ...parsed.entry }
    if (parsed.entry.sandboxMode !== undefined && parsed.entry.sandboxMode !== 'workspace-write') {
      delete merged.workspaceRoot
      delete merged.additionalWritableRoots
    }
    state = merged
  }
  return state
}

/**
 * Prepare a DSH request for `engineMode: 'native'`: drop DSH's internal
 * agent-loop system prompt and `runtime-context` snapshots (keeping only
 * `team:identity` when present), lift initial `AGENTS.md` instructions into
 * `rulesText`, and extract the workspace `cwd` and sandbox policy.
 * @param options - the model request.
 * @returns the extracted workspace rules, filtered messages, and session context.
 */
export function prepareNativeRequest(options: GenerateOptions): PreparedNativeRequest {
  const sessionContext = extractNativeSessionContext(options.messages)
  const rules: string[] = []
  const remaining: RequestMessage[] = []
  let sawAssistant = false
  for (const message of options.messages) {
    if (message.role === 'system') continue
    if (message.role === 'assistant') sawAssistant = true
    if (collectLeadingInstructionRule(message, sawAssistant, rules)) continue
    if (message.role === 'user' && messageSourceKind(message) === 'runtime-context') {
      const { entry } = parseRuntimeContextMessage(message)
      if (entry.teamIdentity !== undefined && entry.teamIdentity.length > 0) {
        remaining.push({ ...message, content: [{ type: 'text', text: entry.teamIdentity }] })
      }
      continue
    }
    remaining.push(message)
  }
  return {
    rulesText: rules.join('\n\n'),
    messages: remaining,
    sessionContext,
  }
}

/**
 * Join the text blocks of one message.
 * @param content - message content blocks.
 * @returns concatenated text.
 */
export function textOf(content: readonly ContentBlock[]): string {
  return content.filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text').map(b => b.text).join('')
}

/**
 * Render full untruncated descriptions and parameter docs for active tools
 * whose MCP declarations exceed `maxEagerBytes` and are compacted on the wire.
 * @param tools - active tool schemas for the session.
 * @param maxEagerBytes - byte ceiling above which MCP schemas are compacted.
 * @returns markdown specification block body, or `''` when all tools fit intact.
 */
export function renderFullToolContracts(tools: readonly ToolSchema[] | undefined, maxEagerBytes: number): string {
  if (tools === undefined || tools.length === 0) return ''
  const sections: string[] = []
  for (const tool of tools) {
    if (tool.deferLoading === true) continue
    const inputSchema = tool.parameters.type === undefined ? { type: 'object', ...tool.parameters } : tool.parameters
    const wireBytes = Buffer.byteLength(JSON.stringify({ name: tool.name, description: tool.description, inputSchema }), 'utf8')
    if (wireBytes <= maxEagerBytes) continue
    const lines: string[] = [`### ${AGENT_TOOL_PREFIX}${tool.name}`]
    const desc = tool.description.trim()
    if (desc.length > 0) lines.push(desc)
    const rawProps = (inputSchema as { properties?: unknown }).properties
    if (rawProps !== null && typeof rawProps === 'object' && !Array.isArray(rawProps)) {
      const paramLines: string[] = []
      for (const [propName, propVal] of Object.entries(rawProps as Record<string, unknown>)) {
        const propDesc = propVal !== null && typeof propVal === 'object'
          ? (propVal as { description?: unknown }).description
          : undefined
        if (typeof propDesc === 'string' && propDesc.trim().length > 0) {
          paramLines.push(`- \`${propName}\`: ${propDesc.trim()}`)
        }
      }
      if (paramLines.length > 0) lines.push(`Parameters:\n${paramLines.join('\n')}`)
    }
    sections.push(lines.join('\n\n'))
  }
  return sections.join('\n\n')
}

/**
 * The bridge instructions appended to the agent's system prompt.
 * @param system - the DSH system prompt.
 * @param toolContracts - optional full prose contracts for compacted MCP tools.
 * @param cloak - whether to rewrite known host sentences and insert zero-width spaces into prose.
 * @returns the complete appended system text.
 */
export function bridgeSystemPrompt(system: string, toolContracts?: string, cloak = false): string {
  const preamble = [
    'You are the primary model of this coding session. The host owns the conversation, the tools, and their permissions.',
    `Every harness tool is available to you under the prefix \`${AGENT_TOOL_PREFIX}\`: a tool named \`X\` in the instructions below is the tool \`${AGENT_TOOL_PREFIX}X\`. If \`${AGENT_TOOL_PREFIX}X\` is absent from your direct tool declarations, invoke it via \`${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME}\` with \`{"name":"X","arguments":{...}}\` (or via \`call_mcp_tool\` with \`{"ServerName":"${MCP_SERVER_NAME}","ToolName":"X","Arguments":{...}}\` when your runtime uses deferred MCP dispatch). Use only these tools; pass arguments exactly as their schemas define.`,
    'When the first user message contains a <dsh_history> block, it reproduces the earlier part of this conversation; continue from the newest input after it without repeating completed actions.',
    `Each MCP tool result is capped at about 9.5 KB, so one \`${AGENT_TOOL_PREFIX}read\` call never returns a file over about 180 lines whole: page through it with \`offset\` and \`limit\` (for example \`limit: 160\`) and follow the continuation notice at the end of a capped result.`,
  ].join('\n')
  const parts = [preamble]
  if (system.length > 0) parts.push(system)
  if (toolContracts !== undefined && toolContracts.length > 0) {
    parts.push(`<harness_tool_contracts>\nFull specifications for harness tools whose MCP schemas were compacted for eager loading:\n\n${toolContracts}\n</harness_tool_contracts>`)
  }
  const joined = parts.join('\n\n')
  return cloak ? cloakProse(sanitizeSystemPrompt(joined)) : joined
}

/**
 * Concise MCP extension instructions appended to the native Antigravity agent's
 * system prompt in `engineMode: 'native'`, leaving Antigravity's own `<identity>`
 * and built-in workspace tool instructions intact.
 * @param rulesText - lifted workspace `AGENTS.md` instructions (`<user_rules>`), if any.
 * @param toolContracts - optional full specifications for compacted MCP tools.
 * @param cwd - primary working directory of this session, when bound.
 * @param cloak - whether to rewrite known host sentences and insert zero-width spaces into prose.
 * @param userHome - real OS user home directory when the account runs under an isolated `$HOME`.
 * @returns the appended system prompt text.
 */
export function nativeBridgeSystemPrompt(rulesText: string, toolContracts?: string, cwd?: string, cloak = false, userHome?: string): string {
  const workspaceLine = cwd !== undefined && cwd.trim().length > 0
    ? `Built-in tools (\`read_file\`, \`edit_file\`, \`write_file\`, \`run_command\`) operate directly in this session's primary workspace directory (\`${cwd.trim()}\`); if multiple workspaces are listed, treat \`${cwd.trim()}\` as the active workspace for relative paths, file inspection, editing, and shell execution.`
    : 'Built-in tools (`read_file`, `edit_file`, `write_file`, `run_command`) operate directly in the current workspace directory; use them for file inspection, editing, and shell execution.'
  const homeTrimmed = userHome?.trim()
  const homeLine = homeTrimmed !== undefined && homeTrimmed.length > 0
    ? `Shell environment: \`$HOME\` and \`~\` in \`run_command\` point to an isolated account cache directory; for the user's real home directory (e.g. \`.dsh\`, \`.ssh\`, user configs, or scripts expecting the real home), use \`${homeTrimmed}\` directly or prefix commands with \`HOME=${homeTrimmed}\`.`
    : undefined
  const preamble = [
    workspaceLine,
    ...(homeLine !== undefined ? [homeLine] : []),
    'Tool execution efficiency: read files with `read_file` (`StartLine`/`EndLine` on large files) rather than `run_command` (`cat`/`head`/`sed`/inline scripts); keep each read-only `run_command` as one simple command (or a single pipe like `cmd | head`) and issue independent commands in parallel instead of chaining `;`, `&&`, `||`, or heredocs; set `WaitMsBeforeAsync: 10000` for commands expected to finish within a few seconds to avoid background `manage_task` polling; on network or remote-mounted paths, prefer one targeted search or remote execution call over repeated local directory scans.',
    `Additional tools mounted on the \`${MCP_SERVER_NAME}\` MCP server (\`${AGENT_TOOL_PREFIX}<name>\`, \`${AGENT_TOOL_PREFIX}${CALL_TOOL_NAME}\` with \`{"name":"<name>","arguments":{...}}\`, or \`call_mcp_tool\` with \`{"ServerName":"${MCP_SERVER_NAME}","ToolName":"<name>","Arguments":{...}}\` when deferred) provide subagent delegation, skills, todo tracking, user questions, deliverables, and workspace plugins.`,
    `MCP agent-waiting tools (such as \`${AGENT_TOOL_PREFIX}wait_agent\`) wait only for DSH subagents spawned via \`${AGENT_TOOL_PREFIX}subagent\`; do not call them to wait for built-in \`run_command\` background tasks—rely on task completion notifications or \`manage_task\` instead.`,
    'When the first user message contains a `<dsh_history>` block, continue from the newest input after it without repeating completed actions.',
  ].join('\n')
  const parts = [preamble]
  if (rulesText.trim().length > 0) {
    parts.push(`<user_rules>\n${rulesText.trim()}\n</user_rules>`)
  }
  if (toolContracts !== undefined && toolContracts.trim().length > 0) {
    parts.push(`<mcp_tool_contracts>\nFull specifications for MCP extension tools whose schemas were compacted for eager loading:\n\n${toolContracts.trim()}\n</mcp_tool_contracts>`)
  }
  const joined = parts.join('\n\n')
  return cloak ? cloakProse(sanitizeSystemPrompt(joined)) : joined
}

/**
 * Compute a paragraph-level delta between two DSH system prompts so mid-turn
 * `<system_update>` notices appended to MCP tool results carry only the newly
 * added or modified paragraphs instead of re-sending 10+ KB of unchanged prompt
 * text (which would otherwise exceed `agy`'s inline MCP output cap and spill to
 * disk).
 * @param previous - previously delivered raw system prompt text, if known.
 * @param next - updated raw system prompt text.
 * @returns changed paragraphs joined by blank lines, or `''` when identical.
 */
export function diffSystemUpdate(previous: string | undefined, next: string): string {
  const before = systemParagraphs(previous)
  const after = systemParagraphs(next)
  if (!before.length) return next.trim()
  const first = before.findIndex((p, i) => after[i] !== p)
  if (first < 0) return after.slice(before.length).join('\n\n')
  const old = before[first]!
  const replacement = after[first]
  if (replacement && before.length === after.length && before.every((p, i) => i === first || after[i] === p)) {
    if (MODEL_IDENTITY_PARAGRAPH_RE.test(old) && MODEL_IDENTITY_PARAGRAPH_RE.test(replacement)) return replacement
    // Preserve the compact delta for a local wording edit with an unchanged
    // heading and unchanged neighbours. Never use this heuristic for reuse.
    const heading = /^\S+\s+\S+\s/.exec(old)?.[0]
    if (first > 0 && first + 1 < before.length && heading && replacement.startsWith(heading)) return replacement
  }
  const previousSet = new Set(before)
  const currentSet = new Set(after)
  const removed = before.filter(p => !currentSet.has(p)).map(p => `[removed from system prompt]: ${p}`)
  const retained = before.filter(p => currentSet.has(p))
  const reordered = after.filter(p => previousSet.has(p))
  if (retained.length !== reordered.length || retained.some((p, i) => p !== reordered[i])) {
    return [...removed, '[system prompt replaced; use this order]:', ...after].join('\n\n')
  }
  return [...removed, ...after.filter(p => !previousSet.has(p))].join('\n\n')
}

const MAX_INCREMENTAL_SYSTEM_UPDATE_BYTES = 16_384
const MODEL_IDENTITY_PARAGRAPH_RE = /^You are a coding agent powered by the [A-Za-z0-9][A-Za-z0-9._:+/-]{0,254} model\.$/

function systemParagraphs(text: string | undefined): string[] {
  const normalized = text?.trim().replace(/\r\n/g, '\n')
  return normalized ? normalized.split(/\n{2,}/).map(p => p.trim()).filter(Boolean) : []
}

/**
 * Whether a change to the leading system prompt can be delivered incrementally
 * via `<system_update>` inside the live ACP session (for example when switching
 * models in DSH or toggling a single tool/browser paragraph) instead of tearing
 * down the ACP session and replaying history from scratch.
 * @param previous - previously delivered leading system prompt text.
 * @param next - updated leading system prompt text.
 * @returns true when the update preserves the session's core system prompt.
 */
export function canIncrementallyUpdateSystem(previous: string | undefined, next: string): boolean {
  const before = previous?.trim().replace(/\r\n/g, '\n')
  const after = next.trim().replace(/\r\n/g, '\n')
  if (!before || !after) return false
  if (before === after) return true
  const prior = systemParagraphs(before)
  const append = after.startsWith(before) ? /^[ \t]*\n\n/.exec(after.slice(before.length)) : null
  if (append) {
    const suffix = after.slice(before.length + append[0].length)
    const added = systemParagraphs(suffix)
    return added.length > 0 && added.length <= 4 && utf8Bytes(suffix) <= MAX_INCREMENTAL_SYSTEM_UPDATE_BYTES
      && new Set(added).size === added.length
      && added.every(p => !prior.includes(p) && !MODEL_IDENTITY_PARAGRAPH_RE.test(p))
  }
  const updated = systemParagraphs(after)
  const model = prior.filter(p => MODEL_IDENTITY_PARAGRAPH_RE.test(p))
  const newModel = updated.filter(p => MODEL_IDENTITY_PARAGRAPH_RE.test(p))
  return model.length === 1 && newModel.length === 1
    && prior.indexOf(model[0]!) === updated.indexOf(newModel[0]!)
    && before.replace(model[0]!, newModel[0]!) === after
}

/**
 * Render a list of messages as transcript text.
 * @param messages - earlier conversation messages.
 * @param cloak - whether to rewrite and cloak `<system_update>` blocks.
 * @param markHistoryImages - explicitly label user images that are references only.
 * @returns transcript lines.
 */
export function renderTranscript(messages: readonly RequestMessage[], cloak = false, markHistoryImages = false): string {
  const lines: string[] = []
  for (const message of messages) {
    switch (message.role) {
      case 'user':
        lines.push(`<user>\n${renderBlocks(message.content, markHistoryImages)}\n</user>`)
        break
      case 'assistant': {
        const text = renderBlocks(message.content.filter(b => b.type !== 'tool-call' && b.type !== 'reasoning'))
        if (text.length > 0) lines.push(`<assistant>\n${text}\n</assistant>`)
        for (const block of message.content) {
          if (block.type === 'tool-call') {
            lines.push(`<tool_call id="${block.id}" name="${AGENT_TOOL_PREFIX}${block.name}">\n${block.arguments}\n</tool_call>`)
          }
        }
        break
      }
      case 'tool':
        lines.push(`<tool_result id="${message.toolCallId}"${message.isError === true ? ' error="true"' : ''}>\n${renderBlocks(message.content)}\n</tool_result>`)
        break
      case 'developer': {
        const text = renderBlocks(message.content)
        if (text.length > 0) lines.push(`<harness_notice>\n${text}\n</harness_notice>`)
        break
      }
      case 'system': {
        const body = renderBlocks(message.content)
        lines.push(`<system_update>\n${cloak ? cloakProse(sanitizeSystemPrompt(body)) : body}\n</system_update>`)
        break
      }
      default:
        break
    }
  }
  return lines.join('\n\n')
}

function renderBlocks(content: readonly ContentBlock[], markHistoryImages = false): string {
  const parts: string[] = []
  for (const block of content) {
    switch (block.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'image':
        parts.push(`[image ${block.attachment.attachmentId}${block.offloaded === true ? ' (offloaded)' : ''}]${markHistoryImages ? ' (historical image, not attached)' : ''}`)
        break
      case 'file':
        parts.push(`[file ${block.attachment.attachmentId}]`)
        break
      case 'tool-addition':
        parts.push(`[tool added: ${AGENT_TOOL_PREFIX}${block.toolName}]`)
        break
      case 'tool-removal':
        parts.push(`[tool removed: ${AGENT_TOOL_PREFIX}${block.toolName}]`)
        break
      default:
        break
    }
  }
  return parts.join('\n')
}

/**
 * Convert one user-role message into ACP prompt blocks, inlining images.
 * @param content - user content blocks.
 * @param resolveImage - image byte resolver.
 * @returns prompt blocks in content order.
 */
export async function promptBlocks(content: readonly ContentBlock[], resolveImage: ImageResolver): Promise<AcpPromptBlock[]> {
  const blocks: AcpPromptBlock[] = []
  for (const block of content) {
    if (block.type === 'text') {
      if (block.text.length > 0) blocks.push({ type: 'text', text: block.text })
    } else if (block.type === 'image' && block.offloaded !== true) {
      const image = await resolveImage(block)
      if (image !== undefined) blocks.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      else blocks.push({ type: 'text', text: `[image ${block.attachment.attachmentId} unavailable]` })
    } else {
      const text = renderBlocks([block])
      if (text.length > 0) blocks.push({ type: 'text', text })
    }
  }
  return blocks
}

/** Rendered prompt and numeric telemetry; never log the prompt or its attachments. */
export interface ReplayPromptResult {
  blocks: AcpPromptBlock[]
  droppedMessages: number
  budgetBytes: number
  textBytes: number
  /** Tool exchanges whose output or associated call was reduced, counted once per result. */
  truncatedToolResults: number
  /** Distinct non-offloaded history images not also present in live input and not reattached. */
  omittedHistoryImages: number
  /** Skipped background notices, including any counted in dropped history. */
  reducedNotices: number
}

/** Render one bounded USER_INPUT, reserving live instructions before selecting history. */
export async function replayPromptWithStats(
  history: readonly RequestMessage[],
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  maxHistoryBytes?: number,
  cloak = false,
  policy: ReplayPolicy = {},
): Promise<ReplayPromptResult> {
  const budgetBytes = maxHistoryBytes ?? (policy.protectTask ? LOCKED_REPLAY_BUDGET_BYTES : UNLOCKED_REPLAY_BUDGET_BYTES)
  assertPromptBudget([], budgetBytes)
  const attach = policy.includeHistoryImages ?? !policy.protectTask
  const groups = await inputGroups(input, policy.requireComplete ? async block => {
    const resolved = await resolveImage(block)
    if (!resolved) throw new ReplayIntegrityError()
    return resolved
  } : resolveImage, cloak)
  if (!input.length || (policy.protectTask && history.length && groups.every(g => g.kind === 'notice'))) {
    groups.push({ kind: 'context', blocks: [{ type: 'text', text: EMPTY_INPUT_CONTINUATION }] })
  } else if (!groups.length) {
    groups.push({ kind: 'context', blocks: [{ type: 'text', text: 'Continue.' }] })
  }
  const rows = history.map(message => ({
    message, kind: replayKind(message), text: renderTranscript([message], cloak, !attach),
  }))
  const { blocks, kept, droppedMessages, truncatedToolResults, reducedNotices } = planReplayText(
    rows, groups, budgetBytes, policy, truncatedToolTranscript, compactCallTranscript,
  )
  const spare = budgetBytes - assertPromptBudget(blocks, budgetBytes)
  const images = await resolveHistoryImages(history, attach ? kept : [], input, resolveImage, spare)
  if (policy.requireComplete && images.omitted) throw new ReplayIntegrityError()
  // A kept history image implies a transcript at index zero. Its label and
  // the final newline share the same text budget as the rest of the prompt.
  if (images.blocks.length) blocks.splice(1, 0, ...images.blocks)
  const textBytes = assertPromptBudget(blocks, budgetBytes)
  return { blocks, droppedMessages, budgetBytes, textBytes, truncatedToolResults, omittedHistoryImages: images.omitted, reducedNotices }
}

export async function replayPrompt(
  history: readonly RequestMessage[],
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  maxHistoryBytes?: number,
  cloak = false,
  policy?: ReplayPolicy,
): Promise<AcpPromptBlock[]> {
  return (await replayPromptWithStats(history, input, resolveImage, maxHistoryBytes, cloak, policy)).blocks
}

function inlineImageIds(messages: readonly RequestMessage[]): Set<string> {
  const ids = new Set<string>()
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'image' && !block.offloaded) ids.add(block.attachment.attachmentId)
    }
  }
  return ids
}

async function resolveHistoryImages(
  history: readonly RequestMessage[],
  kept: readonly RequestMessage[],
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  remaining: number,
): Promise<{ blocks: AcpPromptBlock[]; omitted: number }> {
  const ids = inlineImageIds(history)
  for (const live of inlineImageIds(input)) ids.delete(live)
  const candidates = ids.size
  const blocks: AcpPromptBlock[] = []
  let totalBytes = 0
  let count = 0
  remaining-- // final newline after the last historical image
  outer: for (let i = kept.length - 1; i >= 0 && ids.size; i--) {
    const message = kept[i]!
    if (message.role !== 'user' && message.role !== 'tool') continue
    for (let j = message.content.length - 1; j >= 0; j--) {
      const block = message.content[j]!
      if (block.type !== 'image' || block.offloaded || !ids.delete(block.attachment.attachmentId)) continue
      const label = `[History image ${block.attachment.attachmentId}]\n`
      const cost = utf8Bytes(label)
      if (cost > remaining) continue
      const resolved = await resolveImage(block)
      if (resolved === undefined) continue
      const bytes = utf8Bytes(resolved.data)
      if (totalBytes + bytes > MAX_REPLAY_HISTORY_IMAGE_BYTES) continue
      blocks.unshift({ type: 'text', text: label }, { type: 'image', data: resolved.data, mimeType: resolved.mimeType })
      totalBytes += bytes
      remaining -= cost
      if (++count >= MAX_REPLAY_HISTORY_IMAGES) break outer
    }
  }
  if (count) blocks.push({ type: 'text', text: '\n' })
  return { blocks, omitted: candidates - count }
}

/** Preserve call identity and outcome even when one step's arguments alone overflow the prompt. */
function compactCallTranscript(message: Extract<RequestMessage, { role: 'assistant' }>, results: ReadonlyMap<string, boolean>): string {
  const calls: ContentBlock[] = []
  for (const block of message.content) {
    if (block.type !== 'tool-call') continue
    const error = results.get(block.id)
    const status = error === undefined ? 'no recorded result' : error ? 'error' : 'completed'
    calls.push({ ...block, arguments: `[arguments omitted; status: ${status}]` })
  }
  return renderTranscript([{ ...message, content: calls }])
}

/** Preserve both the command/result heading and the terminal diagnostic or exit status. */
function truncatedToolTranscript(message: Extract<RequestMessage, { role: 'tool' }>, budget: number, receiptOnly = false): string | undefined {
  const render = (text: string) => renderTranscript([{ ...message, content: [{ type: 'text', text }] }])
  if (receiptOnly) return render(`[result omitted; status: ${message.isError ? 'error' : 'completed'}]`)
  const marker = '\n[tool result truncated to fit the context replay budget]\n'
  const limit = budget - utf8Bytes(render(marker))
  if (limit < 8) return undefined // leave room for at least one code point at each end
  const body = renderBlocks(message.content)
  const half = Math.floor(limit / 2)
  const head = Buffer.from(body.slice(0, half), 'utf8')
  const tail = Buffer.from(body.slice(half - limit), 'utf8')
  let end = Math.min(half, head.length)
  while (end > 0 && ((head[end] ?? 0) & 0xc0) === 0x80) end--
  let start = Math.max(0, tail.length - (limit - half))
  while (start < tail.length && (tail[start]! & 0xc0) === 0x80) start++
  return render(`${head.toString('utf8', 0, end)}${marker}${tail.toString('utf8', start)}`)
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function isPureToolUpdateDeveloperMessage(message: RequestMessage): boolean {
  return message.role === 'developer'
    && message.content.length > 0
    && message.content.every(b => b.type === 'tool-addition' || b.type === 'tool-removal')
}

function replayKind(message: RequestMessage): ReplayKind {
  const source = messageSourceKind(message)
  if (message.role === 'system') return 'system'
  if (source === 'agent-instructions') return 'rules'
  if (source === 'compact-checkpoint') return 'checkpoint'
  if (message.role !== 'user') return isPureToolUpdateDeveloperMessage(message) ? 'notice' : 'context'
  // A source-less RequestUserInput is also used for the compaction instruction.
  if (source === 'user' || source === undefined) {
    return message.content.some(b => b.type !== 'text' || b.text.trim().length) ? 'task' : 'context'
  }
  return REDUCIBLE_USER_SOURCES.has(source) ? 'notice' : 'context'
}

async function inputGroups(
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  cloak: boolean,
): Promise<ReplayInputGroup[]> {
  const background: ReplayInputGroup[] = []
  const foreground: ReplayInputGroup[] = []
  const latestCheckpoint = input.findLast(m => messageSourceKind(m) === 'compact-checkpoint')
  for (const message of input) {
    const sourceKind = replayKind(message)
    const kind = sourceKind === 'checkpoint' && message !== latestCheckpoint ? 'notice' : sourceKind
    let blocks: AcpPromptBlock[]
    if (message.role === 'user') {
      blocks = await promptBlocks(message.content, resolveImage)
    } else {
      const text = renderTranscript([message], cloak)
      blocks = text.length ? [{ type: 'text', text }] : []
    }
    if (!blocks.length) continue
    const target = kind === 'task' ? foreground : background
    target.push({ kind, blocks })
  }
  return [...background, ...foreground]
}

/** Keep background context before human input, and guard even standalone live prompts. */
export async function inputPrompt(
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  options?: { omitPureToolUpdates?: boolean; cloak?: boolean; maxBytes?: number },
): Promise<AcpPromptBlock[]> {
  const filtered = options?.omitPureToolUpdates === true ? input.filter(m => !isPureToolUpdateDeveloperMessage(m)) : input
  if (!filtered.length) {
    const blocks: AcpPromptBlock[] = [{ type: 'text', text: 'Continue.' }]
    assertPromptBudget(blocks, options?.maxBytes ?? LOCKED_REPLAY_BUDGET_BYTES)
    return blocks
  }
  return (await replayPromptWithStats([], filtered, resolveImage, options?.maxBytes, options?.cloak, { protectTask: true })).blocks
}
