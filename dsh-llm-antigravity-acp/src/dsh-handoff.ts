/**
 * Account changes invalidate a worker, not the DSH session. The only writer
 * here is DSH's public compactRegion transaction. Never manufacture a user
 * message, edit an event, read raw shadowed history or run an LLM directly.
 */
import type { Context } from '@deepseek-ai/cordis'
import { LlmError, type RequestMessage } from '@deepseek-ai/dsh-llm'
import { LOCKED_REPLAY_BUDGET_BYTES, MAX_REPLAY_HISTORY_IMAGES, messageSourceKind, renderTranscript } from './history.ts'
import { labeled } from './labels.ts'
import { unwrapCordisService } from './compaction-calibration.ts'

/** Distinct from a lost trajectory, an aborted turn and a provider rejection. */
export const HANDOFF_REQUIRED = 'AGY_HANDOFF_REQUIRED'
export const DEFAULT_HANDOFF_SEGMENTS = 4
const SUMMARY_RESERVE = 12_288 // DSH's instruction, image labels, delimiters and projection slack
const REPLAY_RESERVE = 8_192 // new runtime context, tool registry and framing
const SLICE = LOCKED_REPLAY_BUDGET_BYTES - SUMMARY_RESERVE
const TARGET = LOCKED_REPLAY_BUDGET_BYTES - REPLAY_RESERVE
const ESTIMATED_CHECKPOINT_BYTES = 16_384 // typical UTF-8 size of a real CJK/mixed DSH checkpoint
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
interface Agent { session: Surface; status?: string; ctx?: Context }
interface Presets {
  composedPreset?(ctx: Context): string | undefined
  serviceFor?(agent: Agent, name: 'compaction'): Compactor | undefined
}
type ResolveCompactor = (agent: Agent) => Compactor | undefined
interface Approval { limit: number; expires: number; model: string; generation: number; length: number; service: Compactor }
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
  contextWindow(model: string, signal?: AbortSignal): number
  /** Match DSH's per-turn model resolution without changing request objects. */
  bindTurn?(id: string, signal: AbortSignal): void | Promise<void>
  /** True only when the main worker definitely needs a conservative rebuild. */
  cold?(id: string, model: string): boolean
  /** Let DSH admit the user input before surfacing a same-route budget stop. */
  deferPause?(id: string, signal: AbortSignal, message: string): boolean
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

interface GroupSelection {
  startIdx: number
  endIdx: number
  size: number
}

function selectGroupRange(
  groups: readonly Group[],
  incomingBytes: number,
  bytes: number,
  options: { throwOnBlocked: boolean },
): GroupSelection | undefined {
  const pinned = groups.map(g => g.pinned)
  const originalIdx = groups.findIndex(g => g.checkpoint)
  const required = groups.reduce((n, g, i) => n + (pinned[i] ? g.bytes : 0), incomingBytes)
  if (originalIdx >= 0) {
    const original = groups[originalIdx]!
    if (original.bytes <= 32_768 && original.bytes + required < TARGET - 32_768) pinned[originalIdx] = true
  }
  if (required >= TARGET) {
    if (options.throwOnBlocked) throw handoffError('当前指令或最近的完整工具组超出安全交接预算。请缩短本次输入，或用可容纳该范围的模型整理。')
    return undefined
  }
  const indivisible = groups.reduce((n, g, i) => n + (!pinned[i] && (g.bytes > SLICE || g.images > MAX_REPLAY_HISTORY_IMAGES) ? g.bytes : 0), 0)
  if (required + indivisible >= TARGET) {
    if (options.throwOnBlocked) throw handoffError('没有可完整压缩的连续历史区间。单个工具组或附件过大，请保留原会话并改用能处理该范围的摘要模型。')
    return undefined
  }
  // Retain a short verbatim suffix when several older chunks will later
  // need merging. Do not sacrifice the only available reduction for it.
  const recent = new Set<number>()
  let tail = 16_384
  for (let i = groups.length - 1; i >= 0; --i) {
    const g = groups[i]!
    if (g.checkpoint || g.bytes > tail) break
    tail -= g.bytes
    recent.add(i)
  }
  // Prefer raw regions over repeatedly re-summarizing the same checkpoint.
  // Adjacent checkpoints can subsequently be consolidated by DSH itself.
  const choose = (merge: boolean, keepRecent = true): GroupSelection | undefined => {
    const desired = Math.min(SLICE, bytes - TARGET + 32_768)
    let startIdx = -1, endIdx = -1, used = 0, images = 0, count = 0
    let best: GroupSelection | undefined
    for (let i = 0; i < groups.length; i++) {
      const g = groups[i]!
      const skip = pinned[i] || (!merge && g.checkpoint) || (keepRecent && recent.has(i))
      if (skip || used + g.bytes > SLICE || images + g.images > MAX_REPLAY_HISTORY_IMAGES) {
        startIdx = endIdx = -1
        used = images = count = 0
      }
      if (skip || g.bytes > SLICE || g.images > MAX_REPLAY_HISTORY_IMAGES) continue
      if (startIdx < 0) startIdx = i
      endIdx = i
      used += g.bytes
      images += g.images
      count += g.end - g.start + 1
      if ((count === 1 && g.checkpoint) || used < 4096) continue
      if (used >= desired || used >= SLICE * 0.9) return { startIdx, endIdx, size: used }
      if (!best || best.size < used) best = { startIdx, endIdx, size: used }
    }
    return best
  }
  const raw = choose(false)
  // A short remainder can be tens of KB yet price below a normal checkpoint
  // (e.g. two repetitive CJK messages). Prefer a larger balanced merge to
  // spending a transaction DSH must reject as non-shrinking.
  const selected = raw && raw.size >= SLICE / 2 ? raw : choose(true) ?? choose(true, false)
  if (!selected && options.throwOnBlocked) {
    throw handoffError('没有可完整压缩的连续历史区间。请保留原会话，使用能容纳该工具组或附件的摘要模型。')
  }
  return selected
}

/** Local zero-model simulation of how many segments the current surface will
 * realistically need once typical checkpoint sizes and rollups are included. */
function estimateSegments(groups: readonly Group[], incomingBytes: number, initialBytes: number): number {
  const min = minimumSegments(initialBytes)
  if (min <= 0) return 0
  const sim = groups.map(g => ({ ...g }))
  let steps = 0
  let total = initialBytes
  while (total > TARGET && steps <= MAX_APPROVED) {
    const selected = selectGroupRange(sim, incomingBytes, total, { throwOnBlocked: false })
    if (!selected || selected.size <= ESTIMATED_CHECKPOINT_BYTES) break
    sim.splice(selected.startIdx, selected.endIdx - selected.startIdx + 1, {
      start: 0, end: 0, bytes: ESTIMATED_CHECKPOINT_BYTES, images: 0,
      task: false, tool: false, system: false, pinned: false, checkpoint: true,
    })
    total = total - selected.size + ESTIMATED_CHECKPOINT_BYTES
    steps++
  }
  return Math.max(min, steps)
}

/** Select one complete contiguous span. DSH may already have shadowed most of
 * the original log. Never expand a prior checkpoint back into those messages.
 * A protected prompt can be in the middle of a long tool loop, so ranges on
 * either side must remain independently eligible. */
export function planHandoff(session: Surface, incoming: readonly RequestMessage[], cloak: boolean,
  admitted?: ReadonlySet<number>, triggerBytes = TARGET) {
  const nodes = [...session.surface.nodes]
  const groups = groupsOf(session, nodes, cloak, admitted)
  const incomingBytes = incoming.reduce((n, m) => n + sizeOf(m, cloak), 0)
  const bytes = groups.reduce((n, g) => n + g.bytes, incomingBytes)
  if (bytes <= triggerBytes) return { bytes, nodes, range: undefined, estimatedSegments: 0 }
  // Prefer to keep a recent tail in addition to the last atomic step.
  const last = groups.at(-1)
  if (last) last.pinned = true
  // A new prompt can be just “continue”. Keep the last concrete user task,
  // and a complete recent tool exchange even behind model/runtime notices.
  const system = groups.findLast(g => g.system)
  if (system) system.pinned = true
  // Late recovery may see a newly admitted “continue” as the last user.
  // Keep the prior task as well; admitted messages are already pinned above.
  const task = groups.findLast(g => g.task && !admitted?.has(nodes[g.start]!)) ?? groups.findLast(g => g.task)
  if (task) task.pinned = true
  const receipt = groups.findLast(g => g.tool)
  if (receipt && (!task || receipt.end >= task.start)) receipt.pinned = true
  const selected = selectGroupRange(groups, incomingBytes, bytes, { throwOnBlocked: true })!
  const range = { start: groups[selected.startIdx]!.start, end: groups[selected.endIdx]!.end, size: selected.size }
  return { bytes, nodes, range, estimatedSegments: estimateSegments(groups, incomingBytes, bytes) }
}

/** One controller per provider registration. No history, outputs or account
 * identities are retained. A turn shares a cap even across retries and tools. */
export class DshHandoff {
  private readonly state = new WeakMap<Surface, { turn: number; service: Compactor | undefined; attempts: number; limit: number; approved: boolean; retriedStep?: number; busy: boolean }>()
  private readonly approvals = new WeakMap<Surface, Approval>()
  private readonly admission = new WeakMap<Surface, { turn: number; step: number; from: number }>()
  private commandsAvailable = false
  private readonly lifetime = new AbortController()
  private readonly resolve: ResolveCompactor
  constructor(service: Compactor | ResolveCompactor, private readonly policy: HandoffPolicy) {
    this.resolve = typeof service === 'function' ? service : () => service
  }

  private unavailable(service: Compactor | undefined, current?: Route): string | undefined {
    if (!this.policy.enabled()) return '此命令只适用于 Antigravity Bridge 模式。'
    if (this.policy.limit <= 0) return 'maxHandoffSegments 为 0，额外交接已关闭。'
    if (!current || current.provider !== this.policy.provider) return '当前会话最近的请求不是本 Antigravity 供应商，未启动交接。'
    if (typeof service?.compactRegion !== 'function') return '当前 DSH 预设没有可用的区域压缩服务。请保留原会话，检查预设的压缩组件。'
    const config = service.config
    if (config?.auto !== true) return 'DSH 自动压缩未启用，未启动交接。'
    const override = config.modelPolicies?.find(p => p.provider === current.provider && p.model === current.model)
    const provider = override?.summarizationProvider ?? config.summarizationProvider
    // A configured external summary policy remains solely the host's choice.
    if (provider && provider !== current.provider) return 'DSH 已指定其他摘要供应商，插件不额外跨供应商提交历史。'
    return undefined
  }

  private eligible(agent: Agent): Compactor | undefined {
    const service = this.resolve(agent)
    return this.unavailable(service, agent.session.requestHeader()?.config) ? undefined : service
  }

  private validApproval(session: Surface, service: Compactor | undefined): Approval | undefined {
    const grant = this.approvals.get(session)
    return grant && grant.service === service && grant.expires > Date.now() && grant.generation === session.surface.replaceGeneration
      && grant.length === session.surface.nodes.length && grant.model === session.requestHeader()?.config.model ? grant : undefined
  }

  /** A warm worker can switch models incrementally even when its accumulated
   * history is larger than a single prompt. Anticipate only the host's
   * mandatory pressure check; never change or skip that check. A cold worker
   * which unexpectedly needs the whole surface will signal recover() instead. */
  private switchPressure(session: Surface, target: Route, service: Compactor, signal: AbortSignal): boolean {
    const header = session.requestHeader()
    const config = service.config
    if (!header || !config || !this.policy.meter) return false
    const override = config.modelPolicies?.find(p => p.provider === target.provider && p.model === target.model)
    const ratio = override?.thresholdRatio ?? config.thresholdRatio
    const headroom = override?.headroomTokens ?? config.headroomTokens
    if (ratio === undefined || headroom === undefined) return false
    const window = this.policy.contextWindow(target.model, signal)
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
    const service = this.resolve(agent)
    const reason = this.unavailable(service, route)
    if (reason || !route || !service) return { kind: 'error', text: reason ?? '当前会话没有可交接的请求。' }
    if (agent.status !== 'idle') return { kind: 'error', text: '请等待当前任务结束后再检查交接。' }
    if (arg && (!/^[1-9]\d?$/.test(arg) || Number(arg) > MAX_APPROVED)) {
      return { kind: 'error', text: '用法：/agy-handoff 预估；/agy-handoff 1–64 授权下一轮段数；/agy-handoff cancel 取消。' }
    }
    try {
      const { bytes, range, estimatedSegments } = planHandoff(session, [], this.policy.cloak())
      const label = `当前有效历史约 ${bytes.toLocaleString('zh-CN')} 字节`
      if (!range) {
        this.approvals.delete(session)
        return { kind: 'success', text: `${label}，暂不需要额外分段。未调用模型，未保留额外授权。` }
      }
      if (!arg) {
        const min = minimumSegments(bytes)
        const grant = this.validApproval(session, service)
        const pending = grant ? `下一轮上限 ${grant.limit} 段，剩余 ${Math.ceil((grant.expires - Date.now()) / 60_000)} 分钟。`
          : this.approvals.has(session) ? '原授权已过期或历史已变化，请重新授权或撤销。' : '当前无待用授权。'
        const estimate = estimatedSegments > min
          ? `按保守预算估计至少 ${min} 段，计入摘要合并预计约 ${estimatedSegments} 段（实际可能略有出入）。`
          : `按保守预算估计至少 ${min} 段，实际可能更多。`
        const direct = !grant && estimatedSegments <= this.policy.limit ? `当前预计未超默认上限（${this.policy.limit} 段），可直接继续原任务。` : ''
        return { kind: 'success', text: `${label}。如需重建，${estimate}${pending}${direct}默认每轮最多 ${this.policy.limit} 段。每段会调用模型并消耗额度。输入 /agy-handoff N（1–64）设置下一轮上限，或 /agy-handoff cancel 撤销。本次仅预估。` }
      }
      this.approvals.set(session, { service, model: route.model, generation: session.surface.replaceGeneration,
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
      const service = this.resolve(event.agent)
      const grant = this.validApproval(session, service)
      const stale = this.approvals.delete(session) && !grant
      // Do not silently spend a higher default after a smaller override expired.
      state = { turn: event.turn, service, attempts: 0, busy: false, approved: !!grant, limit: stale ? 0 : grant?.limit ?? this.policy.limit }
      this.state.set(session, state)
    }
    return state
  }

  private pause(event: Boundary, incoming: readonly RequestMessage[], message: string): false {
    // pre-step runs before user/message. For the same route we can allow DSH
    // to commit the original input, then stop locally at the adapter boundary.
    // A switch must stop here, before DSH changes the request header.
    const session = event.agent.session
    if ('modelSelection' in event && (event as Before).modelSelection.model === session.requestHeader()?.config.model
      && incoming.some(isUser) && this.policy.deferPause?.(session.id, event.signal, message)) return false
    throw handoffError(message)
  }

  private async compact(event: Boundary, incoming: readonly RequestMessage[], coldOnly = false): Promise<boolean> {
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
        const service = this.eligible(agent)
        if (!model || !service || service !== state.service || session.requestHeader()?.config.model !== model) {
          throw handoffError('交接时预设、模型或压缩配置已变化，请核对后重试。')
        }
        // Never spend merely to make room for a conservative estimate. When
        // cold detection is the only trigger, defer marginal cases to the
        // exact wire check (and its request-error recovery if necessary).
        const { bytes, range, nodes, estimatedSegments } = planHandoff(session, incoming, this.policy.cloak(), admitted,
          coldOnly && previousBytes === Infinity ? LOCKED_REPLAY_BUDGET_BYTES : TARGET)
        if (bytes >= previousBytes) throw handoffError('摘要未减少实际回放字节，已停止重复压缩。')
        if (!range) return previousBytes < Infinity
        const min = minimumSegments(bytes)
        const hint = this.commandsAvailable
          ? '用 /agy-handoff 查看预计剩余段数，再用 /agy-handoff N 授权，10 分钟内继续原任务。每段消耗模型额度。'
          : '当前宿主不提供交接命令。请核对额度后调整 maxHandoffSegments，或选择能处理该范围的摘要模型。'
        if (state.limit === 0) return this.pause(event, incoming, `原授权已过期或历史已变化，尚未启动额外交接。${hint}`)
        if (!state.approved && state.attempts === 0 && min > state.limit) {
          const detail = estimatedSegments > min ? `（计入摘要合并预计约 ${estimatedSegments} 段）` : ''
          return this.pause(event, incoming, `预计至少需 ${min} 段${detail}，超过本轮默认 ${state.limit} 段，尚未启动额外交接。${hint}`)
        }
        if (state.attempts >= state.limit) {
          const nextStep = estimatedSegments <= this.policy.limit
            ? `剩余预计约 ${estimatedSegments} 段（未超默认 ${this.policy.limit} 段），可直接继续原任务；也可`
            : ''
          return this.pause(event, incoming, `本轮已达到 ${state.limit} 段交接上限。已完成的 DSH 摘要有效，剩余历史未丢弃。${nextStep}${hint}`)
        }
        const { start, end } = range
        const generation = session.surface.replaceGeneration
        state.attempts++
        const result = await service.compactRegion(nodes[start]!, nodes[end]!, agent, signal)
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
    const local = event.modelSelection?.provider === this.policy.provider && this.policy.enabled()
    if (local && !event.signal.aborted && this.policy.bindTurn) await this.policy.bindTurn(session.id, event.signal)
    // Consume a one-shot approval before DSH's own pruning changes the
    // generation. A rejected or unrelated turn cannot transfer the grant.
    if (this.approvals.has(session)) {
      if (local && this.eligible(event.agent)) this.turn(event)
      else this.approvals.delete(session)
    }
    const decision = await next()
    if (!local || event.signal.aborted || decision.kind !== 'enter') return decision
    const service = this.eligible(event.agent)
    if (service) {
      const oversized = this.policy.consumeOversize(session.id, event.signal)
      const target = event.modelSelection
      const changed = session.requestHeader()?.config.model !== target.model
      const pressure = oversized || (changed && this.switchPressure(session, target, service, event.signal))
      if (pressure || this.policy.reduced(session.id) || this.policy.cold?.(session.id, target.model)) {
        await this.compact(event, decision.messages ?? [], !pressure)
      }
    }
    // Only log positions are retained: inputs claimed in this step must not
    // become historical summary material if a late failover forces a retry.
    if (session.seq !== undefined) this.admission.set(session, { turn: event.turn, step: event.step, from: session.seq })
    return decision
  }

  async recover(event: Failed, next: () => Promise<Retry>): Promise<Retry> {
    if (event.signal.aborted || event.provider !== this.policy.provider || event.failure.code !== HANDOFF_REQUIRED
      || !this.policy.enabled()) return next()
    const unavailable = this.unavailable(this.resolve(event.agent), event.agent.session.requestHeader()?.config)
    if (unavailable) throw handoffError(`${unavailable}本次未发送裁剪版，请保留当前会话。`)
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
  // Desktop deliberately disables Host compaction. Presets retain their own
  // isolated group; even agent.ctx.get('compaction') sees the Host realm. The
  // registry resolves the exact generation the agent (or its child) joined.
  ctx.inject(['tokenMeter'], host => {
    const meter = host.get('tokenMeter') as HandoffMeter | undefined
    if (typeof meter?.measure !== 'function') return
    let fallback: Compactor | undefined
    host.inject(['compaction'], child => {
      const service = child.get('compaction') as Compactor | undefined
      child.effect(() => {
        fallback = service
        return () => { if (fallback === service) fallback = undefined }
      }, 'antigravity-acp: preset-free compaction')
    })
    const handoff = new DshHandoff(agent => {
      const presets = host.get('agentPresets') as Presets | undefined
      if (agent.ctx && presets) {
        const scoped = presets.serviceFor?.(agent, 'compaction')
        // A Cordis traced read creates a fresh facade per lookup. Keep the
        // owning engine's context and identity, never the caller's facade.
        if (scoped) return unwrapCordisService(scoped)
        if (presets.composedPreset?.(agent.ctx) !== undefined) return undefined
      }
      return fallback
    }, { ...policy, meter })
    host.effect(() => handoff.install(host as unknown as HandoffEvents), 'antigravity-acp: DSH history handoff')
    host.inject(['commands'], commandCtx => {
      const commands = commandCtx.get('commands') as Commands | undefined
      if (typeof commands?.register !== 'function') return
      commandCtx.effect(() => handoff.registerCommand(commands), 'antigravity-acp: handoff budget')
    })
  })
}
