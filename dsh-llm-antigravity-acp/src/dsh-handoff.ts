/**
 * Account changes invalidate a worker, not the DSH session. The only writer
 * here is DSH's public compactRegion transaction. Never manufacture a user
 * message, edit an event, read raw shadowed history or run an LLM directly.
 */
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { LOCKED_REPLAY_BUDGET_BYTES, MAX_REPLAY_HISTORY_IMAGES, messageSourceKind, renderTranscript } from './history.ts'
import { labeled } from './labels.ts'

/** Distinct from a lost trajectory, an aborted turn and a provider rejection. */
export const HANDOFF_REQUIRED = 'AGY_HANDOFF_REQUIRED'
export const DEFAULT_HANDOFF_SEGMENTS = 4
const SUMMARY_RESERVE = 12_288 // DSH's instruction, image labels, delimiters and projection slack
const REPLAY_RESERVE = 8_192 // new runtime context, tool registry and framing
const SLICE = LOCKED_REPLAY_BUDGET_BYTES - SUMMARY_RESERVE
const TARGET = LOCKED_REPLAY_BUDGET_BYTES - REPLAY_RESERVE
const minimumSegments = (bytes: number) => Math.max(0, Math.ceil((bytes - TARGET) / SLICE))
const MAX_APPROVED = 64

export function handoffError(message: string, code = 'CONTEXT_INTEGRITY'): LlmError {
  return LlmError.fromFailure({ code, message: labeled('CONTEXT_INTEGRITY', message) })
}

// Structural contracts keep the provider usable without the optional DSH
// compaction package. The host validates both edges and the whole snapshot.
interface Route { provider: string; model: string; maxTokens?: number }
interface Header { config: Route }
export interface HandoffMeter {
  measure(session: Surface, header: Header): { totalTokens: number }
}
interface Event { type: string; seq: number }
interface Surface {
  id: string
  readonly seq?: number
  surface: { nodes: readonly number[]; replaceGeneration: number }
  eventAt(seq: number): Event | undefined
  deriveEventMessage(event: Event): RequestMessage | null
  requestHeader(): { config: Route } | undefined
}
interface Agent { session: Surface; status?: string }
interface Approval { limit: number; expires: number; model: string; generation: number; length: number }
interface CommandResult { kind: 'success' | 'error'; text: string }
interface Invocation { agent: Agent; signal: AbortSignal; rawInput: string }
export interface Commands {
  register(definition: {
    name: string; description: string; input: { hint: string }; recordInput: false
    handler(request: Invocation): CommandResult
  }): () => void
}
interface Policy { summarizationProvider?: string; thresholdRatio?: number; headroomTokens?: number }
export interface Compactor {
  config?: Policy & { auto?: boolean; modelPolicies?: readonly (Route & Policy)[] }
  compactRegion(start: number, end: number, agent: Agent, signal: AbortSignal): Promise<{
    shadowedSeqs: readonly number[]
  }>
}
interface Boundary { agent: Agent; signal: AbortSignal; turn: number; step: number }
interface Before extends Boundary { modelSelection: Route }
interface Failed extends Boundary { provider: string; failure: { code: string } }
interface Decision { kind: string; messages?: readonly RequestMessage[] }
type Retry = { kind: 'retry' } | undefined | void
export interface HandoffEvents {
  on(name: 'agent/pre-step', listener: (event: Before, next: () => Promise<Decision>) => Promise<Decision>, options: { prepend: true }): () => void
  on(name: 'agent/request-error', listener: (event: Failed, next: () => Promise<Retry>) => Promise<Retry>, options: { prepend: true }): () => void
}
export interface HandoffPolicy {
  provider: string
  enabled(): boolean
  cloak(): boolean
  limit: number
  reduced(id: string): boolean
  meter?: HandoffMeter
  contextWindow(model: string): number
  /** Only an oversized summary, not a transient/auth failure, needs a smaller range. */
  consumeOversize(id: string, signal: AbortSignal): boolean
}

interface Group {
  start: number
  end: number
  bytes: number
  images: number
  task: boolean
  tool: boolean
  system: boolean
  pinned: boolean
  checkpoint: boolean
}

const isUser = (message: RequestMessage) => message.role === 'user' && (!message.source || message.source.kind === 'user')
const isCheckpoint = (message: RequestMessage) => message.role === 'user' && messageSourceKind(message) === 'compact-checkpoint'

function sizeOf(message: RequestMessage, cloak: boolean): number {
  // Charge both the history wrapper and labels needed by a complete summary.
  let bytes = Buffer.byteLength(renderTranscript([message], cloak, true)) + 2
  for (const block of message.content) {
    if (block.type === 'image' && !block.offloaded) bytes += Buffer.byteLength(block.attachment.attachmentId) + 32
  }
  return bytes
}

/** Snapshot the visible order (NOT numeric seq order). Keep parallel tools
 * together, including notifications interleaved with their results. */
function groupsOf(session: Surface, nodes: readonly number[], cloak: boolean, admitted?: ReadonlySet<number>): Group[] {
  const groups: Group[] = []
  const pending = new Set<string>()
  let group: Group | undefined
  for (let index = 0; index < nodes.length; index++) {
    const seq = nodes[index]!
    const event = session.eventAt(seq)
    if (!event || event.seq !== seq) throw handoffError('会话正在变化，已停止交接。')
    if (index === 0 && event.type === 'system/message') continue
    const message = session.deriveEventMessage(event)
    group ??= { start: index, end: index, bytes: 0, images: 0, task: false, tool: false, system: false, pinned: false, checkpoint: false }
    group.end = index
    group.pinned ||= admitted?.has(seq) === true
    if (message) {
      group.bytes += sizeOf(message, cloak)
      group.task ||= isUser(message) && message.content.some(b => b.type !== 'text' || b.text.trim().length > 0)
      group.tool ||= message.role === 'tool'
      group.system ||= message.role === 'system'
      group.checkpoint ||= isCheckpoint(message)
      group.pinned ||= message.role === 'user' && messageSourceKind(message) === 'agent-instructions'
      for (const b of message.content) {
        if (b.type === 'image' && !b.offloaded) group.images++
        if (message.role === 'assistant' && b.type === 'tool-call') {
          if (pending.has(b.id)) throw handoffError('工具调用标识重复，已停止交接。')
          pending.add(b.id)
        }
      }
      if (message.role === 'tool' && !pending.delete(message.toolCallId)) throw handoffError('工具结果缺少对应调用，已停止交接。')
    }
    if (!pending.size) { groups.push(group); group = undefined }
  }
  if (pending.size) throw handoffError('工具尚未全部返回，已停止交接。')
  return groups
}

/** Select one complete contiguous span. DSH may already have shadowed most of
 * the original log. Never expand a prior checkpoint back into those messages.
 * A protected prompt can be in the middle of a long tool loop, so ranges on
 * either side must remain independently eligible. */
export function planHandoff(session: Surface, incoming: readonly RequestMessage[], cloak: boolean, admitted?: ReadonlySet<number>) {
  const nodes = [...session.surface.nodes]
  const groups = groupsOf(session, nodes, cloak, admitted)
  const incomingBytes = incoming.reduce((n, m) => n + sizeOf(m, cloak), 0)
  const bytes = groups.reduce((n, g) => n + g.bytes, incomingBytes)
  if (bytes <= TARGET) return { bytes, nodes, range: undefined }
  // Prefer to keep a recent tail in addition to the last atomic step.
  const last = groups.at(-1)
  if (last) last.pinned = true
  // A new prompt can be just “continue”. Keep the last concrete user task,
  // and a complete recent tool exchange even behind model/runtime notices.
  const system = groups.findLast(g => g.system)
  if (system) system.pinned = true
  const task = groups.findLast(g => g.task)
  if (task) task.pinned = true
  const receipt = groups.findLast(g => g.tool)
  if (receipt && (!task || receipt.end >= task.start)) receipt.pinned = true
  // Keep a normal-sized original checkpoint verbatim even when many newly
  // generated adjacent checkpoints need consolidation. Do not reserve so
  // much space that this prevents progress on a large protected task.
  const original = groups.find(g => g.checkpoint)
  const required = groups.reduce((n, g) => n + (g.pinned ? g.bytes : 0), incomingBytes)
  if (original && original.bytes <= 32_768 && original.bytes + required < TARGET - 32_768) original.pinned = true
  if (required >= TARGET) throw handoffError('当前指令或最近的完整工具组超出安全交接预算。请缩短本次输入，或用可容纳该范围的模型整理。')
  const indivisible = groups.reduce((n, g) => n + (!g.pinned && (g.bytes > SLICE || g.images > MAX_REPLAY_HISTORY_IMAGES) ? g.bytes : 0), 0)
  if (required + indivisible >= TARGET) throw handoffError('没有可完整压缩的连续历史区间。单个工具组或附件过大，请保留原会话并改用能处理该范围的摘要模型。')
  // Retain a short verbatim suffix when several older chunks will later
  // need merging. Do not sacrifice the only available reduction for it.
  const recent = new Set<Group>()
  let tail = 16_384
  for (let i = groups.length - 1; i >= 0; --i) {
    const g = groups[i]!
    if (g.checkpoint || g.bytes > tail) break
    tail -= g.bytes
    recent.add(g)
  }
  // Prefer raw regions over repeatedly re-summarizing the same checkpoint.
  // Adjacent checkpoints can subsequently be consolidated by DSH itself.
  const choose = (merge: boolean, keepRecent = true) => {
    const desired = Math.min(SLICE, bytes - TARGET + 32_768)
    let start = -1, end = -1, used = 0, images = 0, count = 0
    let best: { start: number; end: number; size: number } | undefined
    for (const g of groups) {
      const skip = g.pinned || (!merge && g.checkpoint) || (keepRecent && recent.has(g))
      if (skip || used + g.bytes > SLICE || images + g.images > MAX_REPLAY_HISTORY_IMAGES) {
        start = end = -1
        used = images = count = 0
      }
      if (skip || g.bytes > SLICE || g.images > MAX_REPLAY_HISTORY_IMAGES) continue
      if (start < 0) start = g.start
      end = g.end
      used += g.bytes
      images += g.images
      count += g.end - g.start + 1
      if ((count === 1 && g.checkpoint) || used < 4096) continue
      if (used >= desired || used >= SLICE * 0.9) return { start, end, size: used }
      if (!best || best.size < used) best = { start, end, size: used }
    }
    return best
  }
  const raw = choose(false)
  const range = raw && (raw.size >= 32_768 || bytes - raw.size < TARGET) ? raw : choose(true) ?? choose(true, false)
  if (!range) throw handoffError('没有可完整压缩的连续历史区间。请保留原会话，使用能容纳该工具组或附件的摘要模型。')
  return { bytes, nodes, range }
}

/** One controller per provider registration. No history, outputs or account
 * identities are retained. A turn shares a cap even across retries and tools. */
export class DshHandoff {
  private readonly state = new WeakMap<Surface, { turn: number; attempts: number; limit: number; approved: boolean; retriedStep?: number; busy: boolean }>()
  private readonly approvals = new WeakMap<Surface, Approval>()
  private readonly admission = new WeakMap<Surface, { turn: number; step: number; from: number }>()
  private commandsAvailable = false
  private readonly lifetime = new AbortController()
  constructor(private readonly service: Compactor, private readonly policy: HandoffPolicy) {}

  private unavailable(current?: Route): string | undefined {
    if (!this.policy.enabled()) return '此命令只适用于 Antigravity Bridge 模式。'
    if (this.policy.limit <= 0) return 'maxHandoffSegments 为 0，额外交接已关闭。'
    if (!current || current.provider !== this.policy.provider) return '当前会话最近的请求不是本 Antigravity 供应商，未启动交接。'
    const config = this.service.config
    if (config?.auto !== true) return 'DSH 自动压缩未启用，未启动交接。'
    const override = config.modelPolicies?.find(p => p.provider === current.provider && p.model === current.model)
    const provider = override?.summarizationProvider ?? config.summarizationProvider
    // A configured external summary policy remains solely the host's choice.
    if (provider && provider !== current.provider) return 'DSH 已指定其他摘要供应商，插件不额外跨供应商提交历史。'
    return undefined
  }

  private eligible(session: Surface): Route | undefined {
    const current = session.requestHeader()?.config
    return this.unavailable(current) ? undefined : current
  }

  private validApproval(session: Surface): Approval | undefined {
    const grant = this.approvals.get(session)
    return grant && grant.expires > Date.now() && grant.generation === session.surface.replaceGeneration
      && grant.length === session.surface.nodes.length && grant.model === session.requestHeader()?.config.model ? grant : undefined
  }

  /** A warm worker can switch models incrementally even when its accumulated
   * history is larger than a single prompt. Anticipate only the host's
   * mandatory pressure check; never change or skip that check. A cold worker
   * which unexpectedly needs the whole surface will signal recover() instead. */
  private switchPressure(session: Surface, target: Route): boolean {
    const header = session.requestHeader()
    const config = this.service.config
    if (!header || !config || !this.policy.meter) return false
    const override = config.modelPolicies?.find(p => p.provider === target.provider && p.model === target.model)
    const ratio = override?.thresholdRatio ?? config.thresholdRatio
    const headroom = override?.headroomTokens ?? config.headroomTokens
    if (ratio === undefined || headroom === undefined) return false
    const window = this.policy.contextWindow(target.model)
    const proposed = { ...header, config: { ...header.config, ...target } }
    const threshold = Math.floor(Math.min(window * ratio, window - (proposed.config.maxTokens ?? 0) - headroom))
    return threshold > 0 && this.policy.meter.measure(session, proposed).totalTokens >= threshold
  }

  /** A human command may authorize more auxiliary requests on the next turn.
   * It never starts a request, admits tool work or writes a memory document. */
  command({ agent, rawInput, signal }: Invocation): CommandResult {
    const arg = rawInput.trim()
    const session = agent.session
    if (signal.aborted || this.lifetime.signal.aborted) return { kind: 'error', text: '操作已取消。' }
    if (arg === 'cancel') {
      this.approvals.delete(session)
      return { kind: 'success', text: `已撤销待用授权。后续每轮恢复默认上限 ${this.policy.limit} 段；不会中断正在执行的任务。` }
    }
    const route = session.requestHeader()?.config
    const reason = this.unavailable(route)
    if (reason || !route) return { kind: 'error', text: reason ?? '当前会话没有可交接的请求。' }
    if (agent.status !== 'idle') return { kind: 'error', text: '请等待当前任务结束后再检查交接。' }
    if (arg && (!/^[1-9]\d?$/.test(arg) || Number(arg) > MAX_APPROVED)) {
      return { kind: 'error', text: '用法：/agy-handoff 预估；/agy-handoff 1–64 授权下一轮段数；/agy-handoff cancel 取消。' }
    }
    try {
      const { bytes, range } = planHandoff(session, [], this.policy.cloak())
      const label = `当前有效历史约 ${bytes.toLocaleString('zh-CN')} 字节`
      if (!range) {
        this.approvals.delete(session)
        return { kind: 'success', text: `${label}，暂不需要额外分段。未调用模型，未保留额外授权。` }
      }
      if (!arg) {
        const grant = this.validApproval(session)
        const pending = grant ? `下一轮上限 ${grant.limit} 段，剩余 ${Math.ceil((grant.expires - Date.now()) / 60_000)} 分钟。`
          : this.approvals.has(session) ? '原授权已过期或历史已变化，请重新授权或撤销。' : '当前无待用授权。'
        return { kind: 'success', text: `${label}。如需重建，按保守预算估计至少 ${minimumSegments(bytes)} 段，实际可能更多。${pending}默认每轮最多 ${this.policy.limit} 段。每段会调用模型并消耗额度。输入 /agy-handoff N（1–64）设置下一轮上限，或 /agy-handoff cancel 撤销。本次仅预估。` }
      }
      this.approvals.set(session, { model: route.model, generation: session.surface.replaceGeneration,
        length: session.surface.nodes.length, limit: Number(arg), expires: Date.now() + 600_000 })
      return { kind: 'success', text: `只对本会话下一轮生效，10 分钟内发送任务或重试，最多 ${arg} 段。每段会消耗模型额度；达到上限时保留已完成的 DSH 摘要并暂停。可用 /agy-handoff cancel 撤销。` }
    } catch (error) {
      return { kind: 'error', text: error instanceof LlmError ? error.message : '无法确认当前历史范围，未调用模型。' }
    }
  }

  registerCommand(commands: Commands): () => void {
    const remove = commands.register({ name: 'agy-handoff', description: 'Antigravity Bridge · 预估上下文交接用量或设置下一轮分段上限 / Check handoff budget',
      input: { hint: '留空仅检查，输入 1–64 授权，cancel 撤销' }, recordInput: false,
      handler: request => this.command(request) })
    this.commandsAvailable = true
    return () => { this.commandsAvailable = false; remove() }
  }

  private turn(event: Boundary) {
    const session = event.agent.session
    let state = this.state.get(session)
    if (!state || state.turn !== event.turn) {
      const grant = this.validApproval(session)
      const stale = this.approvals.delete(session) && !grant
      // Do not silently spend a higher default after a smaller override expired.
      state = { turn: event.turn, attempts: 0, busy: false, approved: !!grant, limit: stale ? 0 : grant?.limit ?? this.policy.limit }
      this.state.set(session, state)
    }
    return state
  }

  private async compact(event: Boundary, incoming: readonly RequestMessage[]): Promise<boolean> {
    const { agent } = event
    const { session } = agent
    const state = this.turn(event)
    if (state.busy) throw handoffError('该会话正在交接，已阻止重复压缩。')
    const signal = AbortSignal.any([event.signal, this.lifetime.signal])
    const model = session.requestHeader()?.config.model
    const mark = this.admission.get(session)
    const admitted = mark?.turn === event.turn && mark.step === event.step
      ? new Set(session.surface.nodes.filter(seq => seq >= mark.from)) : undefined
    let previousBytes = Infinity
    state.busy = true
    try {
      for (;;) {
        signal.throwIfAborted()
        if (!model || this.eligible(session)?.model !== model) throw handoffError('交接时模型或压缩配置已变化，请核对后重试。')
        const { bytes, range, nodes } = planHandoff(session, incoming, this.policy.cloak(), admitted)
        if (bytes >= previousBytes) throw handoffError('摘要未减少实际回放字节，已停止重复压缩。')
        if (!range) return previousBytes < Infinity
        const min = minimumSegments(bytes)
        if (state.limit === 0) throw handoffError('原授权已过期或历史已变化，尚未启动额外交接。请用 /agy-handoff 重新检查后重试。')
        if (!state.approved && state.attempts === 0 && min > state.limit) {
          const hint = this.commandsAvailable ? '请先用 /agy-handoff 检查，再用 /agy-handoff N 设置下一轮上限后重试。'
            : '当前宿主不提供交接命令。请核对额度后调整 maxHandoffSegments，或选择能处理该范围的摘要模型。'
          throw handoffError(`预计至少需 ${min} 段，超过本轮默认 ${state.limit} 段，尚未启动额外交接。${hint}每段消耗模型额度。`)
        }
        if (state.attempts >= state.limit) {
          const hint = this.commandsAvailable ? '可用 /agy-handoff 检查剩余用量，再授权下一轮。' : '请核对额度后重试。'
          throw handoffError(`本轮已达到 ${state.limit} 段交接上限。已完成的 DSH 摘要有效，剩余历史未丢弃。${hint}`)
        }
        const { start, end } = range
        const generation = session.surface.replaceGeneration
        state.attempts++
        const result = await this.service.compactRegion(nodes[start]!, nodes[end]!, agent, signal)
        signal.throwIfAborted()
        const after = session.surface.nodes
        const changed = session.eventAt(after[start]!)
        const checkpoint = changed && session.deriveEventMessage(changed)
        if (session.surface.replaceGeneration !== generation + 1 || !checkpoint || !isCheckpoint(checkpoint)
          || after.length !== nodes.length - (end - start) || result?.shadowedSeqs?.length !== end - start + 1
          || !nodes.every((seq, i) => i < start ? after[i] === seq : i > end ? after[i - end + start] === seq : result.shadowedSeqs[i - start] === seq)) {
          throw handoffError('未能核实 DSH 摘要替换范围，已停止交接。')
        }
        previousBytes = bytes
      }
    } finally { state.busy = false }
  }

  async before(event: Before, next: () => Promise<Decision>): Promise<Decision> {
    const { session } = event.agent
    const local = event.modelSelection?.provider === this.policy.provider
    // Bind a one-shot approval before stock pressure pruning changes the
    // generation; changing provider, rejection or cancellation consumes it too.
    if (this.approvals.has(session)) {
      if (local && this.eligible(session)) this.turn(event)
      else this.approvals.delete(session)
    }
    const decision = await next()
    if (!local || event.signal.aborted || decision.kind !== 'enter') return decision
    const route = this.eligible(session)
    if (route) {
      const oversized = this.policy.consumeOversize(session.id, event.signal)
      if (oversized || this.policy.reduced(session.id)
        || (route.model !== event.modelSelection.model && this.switchPressure(session, event.modelSelection))) {
        await this.compact(event, decision.messages ?? [])
      }
    }
    // Only log positions are retained: inputs claimed in this step must not
    // become historical summary material if a late failover forces a retry.
    if (session.seq !== undefined) this.admission.set(session, { turn: event.turn, step: event.step, from: session.seq })
    return decision
  }

  async recover(event: Failed, next: () => Promise<Retry>): Promise<Retry> {
    if (event.signal.aborted || event.provider !== this.policy.provider || event.failure.code !== HANDOFF_REQUIRED
      || !this.eligible(event.agent.session)) return next()
    const state = this.turn(event)
    if (state.retriedStep === event.step) return next()
    state.retriedStep = event.step
    // The request has settled, its mutex has been released, and live input is
    // now in DSH's surface. DSH alone re-derives the next request after a commit.
    if (await this.compact(event, [])) return { kind: 'retry' }
    return next()
  }

  install(ctx: HandoffEvents): () => void {
    const before = ctx.on('agent/pre-step', (event, next) => this.before(event, next), { prepend: true })
    const failed = ctx.on('agent/request-error', (event, next) => this.recover(event, next), { prepend: true })
    return () => { this.lifetime.abort(); failed(); before() }
  }
}

/** Keep all event listeners and optional human commands scoped to the same
 * DSH service lifetime. Older compositions still have the strict wire guard. */
export function installDshHandoff(ctx: Context, policy: Omit<HandoffPolicy, 'meter'>): void {
  ctx.inject(['compaction', 'tokenMeter'], compactionCtx => {
    const service = compactionCtx.get('compaction') as Compactor | undefined
    const meter = compactionCtx.get('tokenMeter') as HandoffMeter | undefined
    if (typeof service?.compactRegion !== 'function' || typeof meter?.measure !== 'function') return
    const handoff = new DshHandoff(service, { ...policy, meter })
    compactionCtx.effect(() => handoff.install(compactionCtx as unknown as HandoffEvents), 'antigravity-acp: DSH history handoff')
    compactionCtx.inject(['commands'], commandCtx => {
      const commands = commandCtx.get('commands') as Commands | undefined
      if (typeof commands?.register !== 'function') return
      commandCtx.effect(() => handoff.registerCommand(commands), 'antigravity-acp: handoff budget')
    })
  })
}
