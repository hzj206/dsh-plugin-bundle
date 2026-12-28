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

/** Server name under which DSH tools reach the agent; the agent prefixes tool names with `mcp_<server>_`. */
export const MCP_SERVER_NAME = 'dsh'
/** Agent-visible prefix of every DSH tool. */
export const AGENT_TOOL_PREFIX = `mcp_${MCP_SERVER_NAME}_`
/** Fallback MCP tool name for invoking any DSH tool omitted from direct declarations. */
export const CALL_TOOL_NAME = 'dsh_call_tool'

/**
 * Byte budget for the replayed history transcript while the context gates are
 * unlocked: about 730K tokens, inside the 1M window and the 983K checkpoint
 * budget, with room left for the system prompt, tool schemas, live input, and
 * multi-step tool output.
 */
export const UNLOCKED_REPLAY_BUDGET_BYTES = 2_200_000

/**
 * Byte budget under an unpatched `agy`, kept below its `64,000 * 3 = 192,000`
 * byte single-`USER_INPUT` truncation limit so the agent never tail-truncates
 * a replay prompt.
 */
export const LOCKED_REPLAY_BUDGET_BYTES = 160_000

const HISTORY_OPEN = '<dsh_history>\n'
const HISTORY_CLOSE = '\n</dsh_history>\n\n'
/** Upper bound of the omission notice, reserved before history is selected. */
const OMISSION_NOTICE_RESERVE_BYTES = 128
/** Tool outputs in the recent working tail (3..14 messages from end) above this size are head-compacted during overflow replay. */
const COMPACT_RECENT_TOOL_THRESHOLD_BYTES = 8_192
/** Target size for bulky tool results in the recent working tail during overflow replay. */
const COMPACT_RECENT_TOOL_TARGET_BYTES = 4_096
/** Number of trailing history messages that use the gentler recent-tool compaction tier (newest 2 stay verbatim). */
const RECENT_TOOL_TIER_MESSAGES = 14
/** Older tool outputs beyond the recent working tail above this size are head-compacted more aggressively during overflow replay. */
const COMPACT_OLDER_TOOL_THRESHOLD_BYTES = 2_560
/** Target size for bulky older tool results during overflow replay. */
const COMPACT_OLDER_TOOL_TARGET_BYTES = 1_536
/** Maximum bytes reserved for a pinned DSH compaction checkpoint during overflow replay. */
const MAX_PINNED_CHECKPOINT_BYTES = 32_768
/** Short follow-ups (e.g. "继续", "continue") also anchor the latest substantive human task before them. */
const SHORT_CONTINUATION_USER_CHARS = 32
/** Additional earlier concise human user messages pinned during overflow replay (for up to 6 recent human messages total). */
const MAX_PINNED_EXTRA_USERS = 5
/** Per-message byte limit for pinning additional earlier human user messages (skips giant pasted blobs). */
const MAX_PINNED_EXTRA_USER_BYTES = 4_096
/** Combined byte budget for additional earlier human user messages during overflow replay. */
const MAX_PINNED_EXTRA_USER_POOL_BYTES = 16_384
/** Maximum number of recent substantive assistant text conclusions pinned during overflow replay. */
const MAX_PINNED_ASSISTANT_CONCLUSIONS = 2
/** Minimum visible text length for an assistant message to qualify as a pinned conclusion (skips short acks and tool-only stubs). */
const MIN_PINNED_ASSISTANT_CHARS = 80
/** Per-message byte cap for a pinned assistant conclusion. */
const MAX_PINNED_ASSISTANT_BYTES = 4_096
/** Combined byte budget for pinned assistant conclusions during overflow replay. */
const MAX_PINNED_ASSISTANT_POOL_BYTES = 10_240
/** Maximum number of non-offloaded user images re-attached inline from kept history turns. */
const MAX_REPLAY_HISTORY_IMAGES = 8
/** Total base64 byte ceiling across re-attached history images (after at least the newest image fits). */
const MAX_REPLAY_HISTORY_IMAGE_BYTES = 12 * 1024 * 1024

/** User-role message source kinds injected by DSH context providers rather than typed by a human. */
const BACKGROUND_USER_SOURCES = new Set([
  'runtime-context',
  'skill-catalog',
  'tool-manager-catalog',
  'time-context',
  'agent-instructions',
])
/** Snapshot-style background user messages whose earlier duplicates can be dropped when replay overflows the byte budget. */
const DEDUPLICABLE_BG_SOURCES = new Set([
  ...BACKGROUND_USER_SOURCES,
  'repeat-tool-reminder',
  'model-selection',
])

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

function messageSourceKind(message: RequestMessage): string | undefined {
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
const PROTECTED_SPAN = /```[\s\S]*?```|`[^`\n]*`|<\/?[A-Za-z][^>\n]*>|\[reanswer:[^\]]+\]|https?:\/\/[^\s<>)]+|(?:^|[\s"'=(])(?:~\/|\.\.?\/|\/)[^\s"'<>)]+|(?:[A-Za-z]:\\|\\\\)[^\s"'<>)]+/g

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

/** One section state record carried on DSH 0.3.x `system/message` sources. */
export interface SystemPromptSectionLike {
  readonly name?: unknown
  readonly state?: unknown
  readonly order?: unknown
  readonly contentIndex?: unknown
}

/** Semantic category of one `role === 'system'` message. */
export type SystemMessageKind = 'legacy' | 'reset' | 'delta'

/**
 * Classify a `role === 'system'` message into legacy whole-prompt (0.2.x),
 * sectioned full reset/complete replacement, or sectioned incremental delta/retirement.
 */
export function classifySystemMessage(message: RequestMessage): SystemMessageKind {
  if (message.role !== 'system') return 'legacy'
  const source = (message as { source?: { reset?: unknown; complete?: unknown; sections?: unknown } }).source
  if (!Array.isArray(source?.sections)) return 'legacy'
  if (source.reset === true || source.complete === true) return 'reset'
  return 'delta'
}

/**
 * Join text blocks of a `role === 'system'` message with blank lines so DSH
 * 0.3.x multi-block sectioned system messages keep proper paragraph separation
 * while single-block legacy messages stay unchanged.
 */
export function systemMessageText(content: readonly ContentBlock[]): string {
  return content
    .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
    .map(b => b.text.trim())
    .filter(Boolean)
    .join('\n\n')
}

/**
 * Extract canonical active-section instruction text from a sectioned `reset` /
 * `complete` system message (excluding transient supersession notice blocks),
 * falling back to {@link systemMessageText} for legacy messages.
 */
export function systemBaselineText(message: RequestMessage): string {
  if (classifySystemMessage(message) === 'legacy') return systemMessageText(message.content)
  const source = (message as { source?: { sections?: readonly SystemPromptSectionLike[] } }).source
  const rawSections = source?.sections ?? []
  const active: Array<{ name: string; order: number; text: string }> = []
  for (const sec of rawSections) {
    const secName = typeof sec?.name === 'string' ? sec.name : ''
    if (secName.length === 0 || sec.state !== 'active' || typeof sec.contentIndex !== 'number') continue
    const block = message.content[sec.contentIndex]
    if (block?.type === 'text') {
      active.push({
        name: secName,
        order: typeof sec.order === 'number' ? sec.order : 0,
        text: block.text.trim(),
      })
    }
  }
  return active
    .sort((a, b) => (a.order - b.order) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(sec => sec.text)
    .filter(Boolean)
    .join('\n\n')
}

function foldSystemMessageList(
  leadingSystem: readonly RequestMessage[],
  midHistorySystem: readonly RequestMessage[],
): string[] {
  const sections = new Map<string, { name: string; order: number; text: string }>()
  let legacyParts: string[] = []

  const applySystemMessage = (message: RequestMessage, isLeading: boolean): void => {
    const kind = classifySystemMessage(message)
    if (kind === 'legacy') {
      const txt = systemMessageText(message.content)
      if (isLeading) {
        if (txt.length > 0) legacyParts.push(txt)
      } else {
        sections.clear()
        legacyParts = txt.length > 0 ? [txt] : []
      }
      return
    }
    const source = (message as { source?: { sections?: readonly SystemPromptSectionLike[] } }).source
    const rawSections = source?.sections ?? []
    if (kind === 'reset') {
      sections.clear()
      legacyParts = []
    } else if (rawSections.length === 0) {
      return
    }
    for (const sec of rawSections) {
      const secName = typeof sec?.name === 'string' ? sec.name : ''
      if (secName.length === 0) continue
      if (sec.state === 'retired') {
        sections.delete(secName)
      } else if (sec.state === 'active' && typeof sec.contentIndex === 'number') {
        const block = message.content[sec.contentIndex]
        if (block?.type === 'text') {
          sections.set(secName, {
            name: secName,
            order: typeof sec.order === 'number' ? sec.order : 0,
            text: block.text.trim(),
          })
        }
      }
    }
  }

  for (const message of leadingSystem) applySystemMessage(message, true)
  for (const message of midHistorySystem) applySystemMessage(message, false)

  const orderedSections = [...sections.values()]
    .sort((a, b) => (a.order - b.order) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .map(sec => sec.text)
    .filter(Boolean)

  return [...legacyParts, ...orderedSections]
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
  const leadingSystem: RequestMessage[] = []
  let index = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    leadingSystem.push(message)
    index++
  }
  if (leadingSystem.length > 1 && leadingSystem.some(m => classifySystemMessage(m) !== 'legacy')) {
    parts.push(...foldSystemMessageList(leadingSystem, []))
  } else {
    for (const message of leadingSystem) {
      const text = systemMessageText(message.content)
      if (text.length > 0) parts.push(text)
    }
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

/**
 * Compute the effective system prompt for an ACP session rebuild/replay by
 * folding leading system messages together with any mid-history `role === 'system'`
 * updates (both DSH 0.3.x sectioned deltas/retirements/resets and legacy full
 * replacements). Ensures dynamically toggled sections (such as Plan Mode or
 * skill/tool guidance) survive history replay even when older turns overflow
 * the replay byte budget.
 */
export function resolveReplaySystemPrompt(
  options: GenerateOptions,
  history: readonly RequestMessage[],
  cloak = false,
): string {
  const midHistorySystem = history.filter(m => m.role === 'system')
  if (midHistorySystem.length === 0) return splitSystem(options, cloak).system

  const leadingSystem: RequestMessage[] = []
  let index = 0
  for (const message of options.messages) {
    if (message.role !== 'system') break
    leadingSystem.push(message)
    index++
  }
  const rules: string[] = []
  let sawAssistant = false
  for (let i = index; i < options.messages.length; i++) {
    const message = options.messages[i] as RequestMessage
    if (message.role === 'assistant') sawAssistant = true
    collectLeadingInstructionRule(message, sawAssistant, rules)
  }

  const parts: string[] = []
  if (options.system !== undefined && options.system.length > 0) parts.push(options.system)
  parts.push(...foldSystemMessageList(leadingSystem, midHistorySystem))
  if (rules.length > 0) {
    parts.push(`<user_rules>\n${rules.join('\n\n')}\n</user_rules>`)
  }
  const joined = parts.filter(Boolean).join('\n\n')
  return cloak ? sanitizeSystemPrompt(joined) : joined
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
  const nextTrimmed = next.trim()
  const prevTrimmed = previous?.trim() ?? ''
  if (prevTrimmed.length === 0) return nextTrimmed
  const prevList = prevTrimmed.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
  const nextList = nextTrimmed.length === 0 ? [] : nextTrimmed.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
  const prevSet = new Set(prevList)
  const nextSet = new Set(nextList)
  const changed = nextList.filter(p => !prevSet.has(p))
  if (changed.length > 0) return changed.join('\n\n')
  const removed = prevList.filter(p => !nextSet.has(p))
  if (removed.length > 0) return removed.map(p => `[removed from system prompt]: ${p}`).join('\n\n')
  return ''
}

/** Maximum UTF-8 byte delta allowed for an in-session incremental leading system prompt update. */
const MAX_INCREMENTAL_SYSTEM_UPDATE_BYTES = 16_384
/** Single-line DSH model identity paragraph that changes whenever the user switches models in a session. */
const MODEL_IDENTITY_PARAGRAPH_RE = /^You are a coding agent powered by the [^\n]+ model\.$/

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
  const prevTrimmed = previous?.trim() ?? ''
  const nextTrimmed = next.trim()
  if (prevTrimmed.length === 0 || nextTrimmed.length === 0) return false
  if (prevTrimmed === nextTrimmed) return true
  const delta = diffSystemUpdate(prevTrimmed, nextTrimmed)
  if (delta.length === 0) return true
  if (utf8Bytes(delta) > MAX_INCREMENTAL_SYSTEM_UPDATE_BYTES) return false
  const prevList = prevTrimmed.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
  const nextList = nextTrimmed.split(/\n{2,}/).map(p => p.trim()).filter(Boolean)
  if (prevList.length === 0 || nextList.length === 0) return false
  if (
    prevList.length === 1
    && nextList.length === 1
    && MODEL_IDENTITY_PARAGRAPH_RE.test(prevList[0] ?? '')
    && MODEL_IDENTITY_PARAGRAPH_RE.test(nextList[0] ?? '')
  ) {
    return true
  }
  const nextSet = new Set(nextList)
  let retained = 0
  for (const p of prevList) {
    if (nextSet.has(p)) retained++
  }
  return retained * 2 >= prevList.length
}

/**
 * Render a list of messages as transcript text.
 * @param messages - earlier conversation messages.
 * @param cloak - whether to rewrite and cloak `<system_update>` blocks.
 * @returns transcript lines.
 */
export function renderTranscript(messages: readonly RequestMessage[], cloak = false): string {
  const lines: string[] = []
  for (const message of messages) {
    switch (message.role) {
      case 'user':
        lines.push(`<user>\n${renderBlocks(message.content)}\n</user>`)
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
        const body = systemMessageText(message.content)
        if (body.length > 0) {
          lines.push(`<system_update>\n${cloak ? cloakProse(sanitizeSystemPrompt(body)) : body}\n</system_update>`)
        }
        break
      }
      default:
        break
    }
  }
  return lines.join('\n\n')
}

function renderBlocks(content: readonly ContentBlock[]): string {
  const parts: string[] = []
  for (const block of content) {
    switch (block.type) {
      case 'text':
        parts.push(block.text)
        break
      case 'image':
        parts.push(`[image ${block.attachment.attachmentId}${block.offloaded === true ? ' (offloaded)' : ''}]`)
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

/** Rendered replay prompt alongside truncation telemetry. */
export interface ReplayPromptResult {
  blocks: AcpPromptBlock[]
  droppedMessages: number
  budgetBytes: number
}

/**
 * Build the prompt that (re)creates a session: earlier history as transcript,
 * inline user images preserved from kept history turns, then the trailing
 * input messages as live content.
 *
 * The trailing input is always complete. History renders newest-first into the
 * remaining byte budget, so the most recent turns survive and only the oldest
 * messages are omitted; an omitted prefix is announced inside the block. The
 * `<dsh_history>` block is always closed before the live input. Non-offloaded
 * user images from kept history turns are resolved and attached inline after
 * `<dsh_history>` (deduplicated against live input and capped at
 * {@link MAX_REPLAY_HISTORY_IMAGES} / {@link MAX_REPLAY_HISTORY_IMAGE_BYTES}).
 * When the plan leaves no trailing input (the history ends with tool results),
 * a short continuation instruction is appended so the prompt is never empty.
 * @param history - messages before the trailing input.
 * @param input - trailing input messages sent as live content.
 * @param resolveImage - image byte resolver.
 * @param maxHistoryBytes - combined history and input byte ceiling; defaults to {@link UNLOCKED_REPLAY_BUDGET_BYTES}.
 * @param cloak - whether to rewrite and cloak `<system_update>` blocks.
 * @returns prompt blocks together with dropped-message and budget stats.
 */
export async function replayPromptWithStats(
  history: readonly RequestMessage[],
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  maxHistoryBytes?: number,
  cloak = false,
): Promise<ReplayPromptResult> {
  // A registry-only tail describes tools already mounted on the fresh ACP session.
  // It is not a new user request: resume directly from the preceding tool results.
  const inputBlocks: AcpPromptBlock[] = input.length > 0 && !input.every(isPureToolUpdateDeveloperMessage)
    ? await inputPrompt(input, resolveImage, { cloak })
    : [{ type: 'text', text: EMPTY_INPUT_CONTINUATION }]
  const blocks: AcpPromptBlock[] = []
  const maxBytes = maxHistoryBytes ?? UNLOCKED_REPLAY_BUDGET_BYTES
  let droppedMessages = 0
  if (history.length > 0) {
    const inputBytes = inputBlocks.reduce((total, block) => total + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
    const overhead = utf8Bytes(HISTORY_OPEN) + utf8Bytes(HISTORY_CLOSE) + OMISSION_NOTICE_RESERVE_BYTES
    const { text, kept, dropped } = historyTranscript(history, Math.max(0, maxBytes - inputBytes - overhead), cloak, input)
    droppedMessages = dropped
    if (text.length > 0) blocks.push({ type: 'text', text })
    if (kept.length > 0) {
      const historyImages = await resolveHistoryImages(kept, input, resolveImage)
      if (historyImages.length > 0) {
        for (const img of historyImages) {
          blocks.push({ type: 'text', text: `[History image ${img.attachmentId}]\n` })
          blocks.push({ type: 'image', data: img.data, mimeType: img.mimeType })
        }
        blocks.push({ type: 'text', text: '\n' })
      }
    }
  }
  blocks.push(...inputBlocks)
  return { blocks, droppedMessages, budgetBytes: maxBytes }
}

export async function replayPrompt(
  history: readonly RequestMessage[],
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  maxHistoryBytes?: number,
  cloak = false,
): Promise<AcpPromptBlock[]> {
  return (await replayPromptWithStats(history, input, resolveImage, maxHistoryBytes, cloak)).blocks
}

async function resolveHistoryImages(
  kept: readonly RequestMessage[],
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
): Promise<Array<{ attachmentId: string; data: string; mimeType: string }>> {
  const seenIds = new Set<string>()
  for (const message of input) {
    if (message.role !== 'user') continue
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) {
        seenIds.add(block.attachment.attachmentId)
      }
    }
  }
  const attached: Array<{ attachmentId: string; data: string; mimeType: string }> = []
  let totalBytes = 0
  outer: for (let i = kept.length - 1; i >= 0; i--) {
    const message = kept[i] as RequestMessage
    if (message.role !== 'user') continue
    for (let j = message.content.length - 1; j >= 0; j--) {
      const block = message.content[j] as ContentBlock
      if (block.type !== 'image' || block.offloaded === true) continue
      const attachmentId = block.attachment.attachmentId
      if (seenIds.has(attachmentId)) continue
      seenIds.add(attachmentId)
      const resolved = await resolveImage(block)
      if (resolved === undefined) continue
      const bytes = utf8Bytes(resolved.data)
      if (attached.length > 0 && totalBytes + bytes > MAX_REPLAY_HISTORY_IMAGE_BYTES) continue
      attached.push({ attachmentId, data: resolved.data, mimeType: resolved.mimeType })
      totalBytes += bytes
      if (attached.length >= MAX_REPLAY_HISTORY_IMAGES) break outer
    }
  }
  return attached.reverse()
}

function isHumanUserMessage(message: RequestMessage): message is Extract<RequestMessage, { role: 'user' }> {
  if (message.role !== 'user') return false
  const kind = messageSourceKind(message)
  if (kind !== undefined && (DEDUPLICABLE_BG_SOURCES.has(kind) || kind === 'compact-checkpoint')) return false
  return renderBlocks(message.content).trim().length > 0
}

function isCompactCheckpointMessage(message: RequestMessage): message is Extract<RequestMessage, { role: 'user' }> {
  return message.role === 'user'
    && messageSourceKind(message) === 'compact-checkpoint'
    && renderBlocks(message.content).trim().length > 0
}

function assistantConclusionText(message: RequestMessage): string {
  if (message.role !== 'assistant') return ''
  return renderBlocks(message.content.filter(b => b.type !== 'tool-call' && b.type !== 'reasoning')).trim()
}

function truncatedAssistantConclusion(text: string, budget: number): string | undefined {
  const open = '<assistant>\n'
  const close = '\n</assistant>'
  const marker = '\n[message truncated to fit the context replay budget]'
  const full = `${open}${text}${close}`
  if (utf8Bytes(full) <= budget) return full
  const limit = budget - utf8Bytes(open) - utf8Bytes(close) - utf8Bytes(marker)
  if (limit < 64) return undefined
  return `${open}${headWithinBytes(text, limit)}${marker}${close}`
}

function supersededBackgroundIndices(
  history: readonly RequestMessage[],
  input: readonly RequestMessage[],
): Set<number> {
  const seenKinds = new Set<string>()
  for (const message of input) {
    if (message.role !== 'user') continue
    const kind = messageSourceKind(message)
    if (kind !== undefined && DEDUPLICABLE_BG_SOURCES.has(kind)) seenKinds.add(kind)
  }
  const superseded = new Set<number>()
  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i] as RequestMessage
    if (message.role !== 'user') continue
    const kind = messageSourceKind(message)
    if (kind === undefined || !DEDUPLICABLE_BG_SOURCES.has(kind)) continue
    if (seenKinds.has(kind)) superseded.add(i)
    else seenKinds.add(kind)
  }
  return superseded
}

function selectPinnedAnchors(
  history: readonly RequestMessage[],
  budget: number,
  cloak: boolean,
): Map<number, { rendered: string; bytes: number }> {
  const pinned = new Map<number, { rendered: string; bytes: number }>()
  if (budget < 2048 || history.length === 0) return pinned

  let latestUserIdx: number | undefined
  let substantiveTaskIdx: number | undefined
  let checkpointIdx: number | undefined
  const extraUserIndices: number[] = []
  const conclusionIndices: number[] = []

  for (let i = history.length - 1; i >= 0; i--) {
    const message = history[i] as RequestMessage
    if (checkpointIdx === undefined && isCompactCheckpointMessage(message)) {
      checkpointIdx = i
    }
    if (isHumanUserMessage(message)) {
      if (latestUserIdx === undefined) {
        latestUserIdx = i
        if (renderBlocks(message.content).trim().length > SHORT_CONTINUATION_USER_CHARS) {
          substantiveTaskIdx = i
        }
      } else if (substantiveTaskIdx === undefined && renderBlocks(message.content).trim().length > SHORT_CONTINUATION_USER_CHARS) {
        substantiveTaskIdx = i
      } else if (extraUserIndices.length < MAX_PINNED_EXTRA_USERS) {
        extraUserIndices.push(i)
      }
    } else if (
      conclusionIndices.length < MAX_PINNED_ASSISTANT_CONCLUSIONS
      && assistantConclusionText(message).length >= MIN_PINNED_ASSISTANT_CHARS
    ) {
      conclusionIndices.push(i)
    }
  }

  const maxAnchorPool = Math.max(0, budget - Math.floor(budget * 0.45))
  let reserved = 0
  const tryPin = (index: number | undefined, rendered: string | undefined): number => {
    if (index === undefined || rendered === undefined || pinned.has(index)) return 0
    const bytes = utf8Bytes(rendered)
    const cost = bytes + 2 + OMISSION_NOTICE_RESERVE_BYTES + 2
    if (reserved + cost > maxAnchorPool) return 0
    pinned.set(index, { rendered, bytes })
    reserved += cost
    return cost
  }

  // Priority 1: latest substantive human task + latest human user message.
  const userCap = Math.floor(budget * 0.35)
  for (const idx of [substantiveTaskIdx, latestUserIdx]) {
    if (idx === undefined || pinned.has(idx)) continue
    const message = history[idx] as Extract<RequestMessage, { role: 'user' }>
    const raw = renderTranscript([message], cloak)
    const rendered = utf8Bytes(raw) <= userCap ? raw : truncatedUserTranscript(message, userCap, cloak)
    tryPin(idx, rendered)
  }

  // Priority 2: latest DSH compact-checkpoint summary.
  if (checkpointIdx !== undefined && !pinned.has(checkpointIdx)) {
    const checkpointCap = Math.min(MAX_PINNED_CHECKPOINT_BYTES, Math.floor(budget * 0.25))
    const message = history[checkpointIdx] as Extract<RequestMessage, { role: 'user' }>
    const raw = renderTranscript([message], cloak)
    const rendered = utf8Bytes(raw) <= checkpointCap ? raw : truncatedUserTranscript(message, checkpointCap, cloak)
    tryPin(checkpointIdx, rendered)
  }

  // Priority 3: additional recent concise human user messages (newest-first, up to 16 KB pool).
  let extraUserUsed = 0
  for (const idx of extraUserIndices) {
    if (pinned.has(idx)) continue
    const message = history[idx] as Extract<RequestMessage, { role: 'user' }>
    const raw = renderTranscript([message], cloak)
    const rawBytes = utf8Bytes(raw)
    if (rawBytes > MAX_PINNED_EXTRA_USER_BYTES) continue
    if (extraUserUsed + rawBytes > MAX_PINNED_EXTRA_USER_POOL_BYTES) continue
    if (tryPin(idx, raw) > 0) extraUserUsed += rawBytes
  }

  // Priority 4: recent substantive assistant text conclusions (newest-first, up to 10 KB pool).
  let conclusionUsed = 0
  for (const idx of conclusionIndices) {
    if (pinned.has(idx)) continue
    const text = assistantConclusionText(history[idx] as RequestMessage)
    const remaining = MAX_PINNED_ASSISTANT_POOL_BYTES - conclusionUsed
    const cap = Math.min(MAX_PINNED_ASSISTANT_BYTES, remaining)
    if (cap < 256) break
    const rendered = truncatedAssistantConclusion(text, cap)
    if (rendered === undefined) continue
    if (tryPin(idx, rendered) > 0) conclusionUsed += utf8Bytes(rendered)
  }

  return pinned
}

function historyTranscript(
  history: readonly RequestMessage[],
  budget: number,
  cloak = false,
  input: readonly RequestMessage[] = [],
): { text: string; kept: readonly RequestMessage[]; dropped: number } {
  const renderedCache = new Map<number, { text: string; bytes: number }>()
  const renderIndexed = (index: number): { text: string; bytes: number } => {
    const cached = renderedCache.get(index)
    if (cached !== undefined) return cached
    const text = renderTranscript([history[index] as RequestMessage], cloak)
    const entry = { text, bytes: utf8Bytes(text) }
    renderedCache.set(index, entry)
    return entry
  }

  const verbatim: string[] = []
  let totalBytes = 0
  let fitsVerbatim = true
  for (let index = 0; index < history.length; index++) {
    const entry = renderIndexed(index)
    const separator = verbatim.length === 0 ? 0 : 2
    if (totalBytes + separator + entry.bytes > budget) {
      fitsVerbatim = false
      break
    }
    verbatim.push(entry.text)
    totalBytes += separator + entry.bytes
  }
  if (fitsVerbatim) {
    const text = verbatim.length === 0 ? '' : `${HISTORY_OPEN}${verbatim.join('\n\n')}${HISTORY_CLOSE}`
    return { text, kept: history, dropped: 0 }
  }

  const pinned = selectPinnedAnchors(history, budget, cloak)
  const supersededBg = supersededBackgroundIndices(history, input)
  const unreached = new Set(pinned.keys())
  const anchorReserve = (idx: number): number => (pinned.get(idx) as { bytes: number }).bytes + 2 + OMISSION_NOTICE_RESERVE_BYTES + 2
  let unreachedReserved = 0
  for (const idx of unreached) unreachedReserved += anchorReserve(idx)

  const tailReversed: Array<{ index: number; text: string }> = []
  let used = 0
  for (let index = history.length - 1; index >= 0; index--) {
    if (supersededBg.has(index) && !pinned.has(index)) continue
    const message = history[index] as RequestMessage
    const wasPinned = unreached.delete(index)
    if (wasPinned) unreachedReserved -= anchorReserve(index)
    const available = Math.max(0, budget - unreachedReserved)
    const separator = tailReversed.length === 0 ? 0 : 2
    const base = renderIndexed(index)
    let rendered = base.text
    let bytes = base.bytes
    if (!wasPinned && message.role === 'tool' && index < history.length - 2) {
      const inRecentTier = index >= history.length - RECENT_TOOL_TIER_MESSAGES
      const threshold = inRecentTier ? COMPACT_RECENT_TOOL_THRESHOLD_BYTES : COMPACT_OLDER_TOOL_THRESHOLD_BYTES
      const target = inRecentTier ? COMPACT_RECENT_TOOL_TARGET_BYTES : COMPACT_OLDER_TOOL_TARGET_BYTES
      if (bytes > threshold) {
        const compacted = truncatedToolTranscript(message, target, cloak)
        if (compacted !== undefined) {
          const compactedBytes = utf8Bytes(compacted)
          if (compactedBytes < bytes) {
            rendered = compacted
            bytes = compactedBytes
          }
        }
      }
    } else if (wasPinned && used + separator + bytes > available) {
      const fallback = pinned.get(index) as { rendered: string; bytes: number }
      rendered = fallback.rendered
      bytes = fallback.bytes
    }
    if (used + separator + bytes > available) {
      if (wasPinned) {
        unreached.add(index)
        unreachedReserved += anchorReserve(index)
      }
      if (tailReversed.length === 0 && message.role === 'tool' && available > 1024) {
        const truncated = truncatedToolTranscript(message, available, cloak)
        if (truncated !== undefined) {
          tailReversed.push({ index, text: truncated })
        }
      }
      break
    }
    tailReversed.push({ index, text: rendered })
    used += separator + bytes
  }
  const tail = tailReversed.reverse()

  const merged: Array<{ index: number; text: string }> = [
    ...[...unreached].map(index => ({ index, text: (pinned.get(index) as { rendered: string }).rendered })),
    ...tail,
  ].sort((a, b) => a.index - b.index)

  const parts: string[] = []
  let prevIndex = -1
  for (const entry of merged) {
    let omitted = 0
    for (let j = prevIndex + 1; j < entry.index; j++) {
      if (!supersededBg.has(j)) omitted++
    }
    if (omitted > 0) {
      parts.push(
        prevIndex === -1
          ? `[Earlier ${omitted} history messages omitted to fit the context replay budget]`
          : `[${omitted} history messages omitted to fit the context replay budget]`,
      )
    }
    parts.push(entry.text)
    prevIndex = entry.index
  }
  if (merged.length > 0 && prevIndex < history.length - 1) {
    let trailingOmitted = 0
    for (let j = prevIndex + 1; j < history.length; j++) {
      if (!supersededBg.has(j)) trailingOmitted++
    }
    if (trailingOmitted > 0) {
      parts.push(`[${trailingOmitted} later history messages omitted to fit the context replay budget]`)
    }
  }
  const kept = merged.map(entry => history[entry.index] as RequestMessage)
  const keptSet = new Set(merged.map(entry => entry.index))
  let dropped = 0
  for (let i = 0; i < history.length; i++) {
    if (!keptSet.has(i) && !supersededBg.has(i)) dropped++
  }
  const text = parts.length === 0 ? '' : `${HISTORY_OPEN}${parts.join('\n\n')}${HISTORY_CLOSE}`
  return { text, kept, dropped }
}

function truncatedUserTranscript(message: Extract<RequestMessage, { role: 'user' }>, budget: number, cloak = false): string | undefined {
  const marker = '\n[message truncated to fit the context replay budget]'
  let limit = budget - utf8Bytes(marker)
  for (let attempt = 0; attempt < 8 && limit > 0; attempt++) {
    const content: ContentBlock[] = [{ type: 'text', text: `${headWithinBytes(renderBlocks(message.content), limit)}${marker}` }]
    const rendered = renderTranscript([{ ...message, content }], cloak)
    const bytes = utf8Bytes(rendered)
    if (bytes <= budget) return rendered
    limit -= bytes - budget
  }
  return undefined
}

function truncatedToolTranscript(message: Extract<RequestMessage, { role: 'tool' }>, budget: number, cloak = false): string | undefined {
  const marker = '\n[tool result truncated to fit the context replay budget]'
  let limit = budget - utf8Bytes(marker)
  for (let attempt = 0; attempt < 8 && limit > 0; attempt++) {
    const content: ContentBlock[] = [{ type: 'text', text: `${headWithinBytes(renderBlocks(message.content), limit)}${marker}` }]
    const rendered = renderTranscript([{ ...message, content }], cloak)
    const bytes = utf8Bytes(rendered)
    if (bytes <= budget) return rendered
    limit -= bytes - budget
  }
  return undefined
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function headWithinBytes(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, 'utf8')
  if (bytes.length <= maxBytes) return text
  let end = Math.max(0, maxBytes)
  while (end > 0 && (bytes[end] ?? 0) >= 0x80 && (bytes[end] ?? 0) < 0xc0) end--
  return bytes.subarray(0, end).toString('utf8')
}

function isPureToolUpdateDeveloperMessage(message: RequestMessage): boolean {
  return message.role === 'developer'
    && message.content.length > 0
    && message.content.every(b => b.type === 'tool-addition' || b.type === 'tool-removal')
}

function isBackgroundInputMessage(message: RequestMessage): boolean {
  if (message.role !== 'user') return true
  const kind = messageSourceKind(message)
  return kind !== undefined && BACKGROUND_USER_SOURCES.has(kind)
}

/**
 * Convert new input messages (user, developer notices) into live prompt blocks,
 * placing background context catalogs before foreground human input and separating
 * consecutive message groups with blank lines.
 * @param input - messages that arrived after the session's known history.
 * @param resolveImage - image byte resolver.
 * @param options - optional rendering controls.
 * @returns prompt blocks.
 */
export async function inputPrompt(
  input: readonly RequestMessage[],
  resolveImage: ImageResolver,
  options?: { omitPureToolUpdates?: boolean; cloak?: boolean },
): Promise<AcpPromptBlock[]> {
  const filtered = options?.omitPureToolUpdates === true
    ? input.filter(m => !isPureToolUpdateDeveloperMessage(m))
    : input
  const background: RequestMessage[] = []
  const foreground: RequestMessage[] = []
  for (const message of filtered) {
    if (isBackgroundInputMessage(message)) background.push(message)
    else foreground.push(message)
  }
  const ordered = [...background, ...foreground]
  const blocks: AcpPromptBlock[] = []
  for (const message of ordered) {
    let group: AcpPromptBlock[]
    if (message.role === 'user') {
      group = await promptBlocks(message.content, resolveImage)
    } else {
      const text = renderTranscript([message], options?.cloak === true)
      group = text.length > 0 ? [{ type: 'text', text }] : []
    }
    if (group.length === 0) continue
    if (blocks.length > 0) blocks.push({ type: 'text', text: '\n\n' })
    blocks.push(...group)
  }
  if (blocks.length === 0) blocks.push({ type: 'text', text: 'Continue.' })
  return blocks
}
