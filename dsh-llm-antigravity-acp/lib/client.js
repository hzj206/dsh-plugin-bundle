;(() => {
/**
 * 共享的「模型选择」模块（浏览器半）——CodeBuddy / Cursor / Antigravity 三个 ACP
 * 提供商共用。
 *
 * 用法（各插件 build 会把本文件拼在 `src/client.js` 前面，因此这里**只能**定义
 * 工厂函数，不得引用宿主作用域的任何符号）：
 *
 * ```js
 * const { Modal, Button } = require('@deepseek-ai/dsh-client-ui-primitives')
 * const MS = createModelSelection({ React, h, t, Modal, Button })
 * // 供应商级
 * h(MS.ModelSelectionBlock, {
 *   adapter: MS.providerAdapter({ client, field: 'visibleModels' }),
 *   onStatus: (next) => setStatus(next),
 * })
 * // 账号级（子集：候选只来自供应商已启用的模型）
 * h(MS.ModelSelectionBlock, {
 *   adapter: MS.accountAdapter({ client, accountId, providerVisible }),
 * })
 * ```
 *
 * 交互分两层：
 *   · 卡片行内直接操作：每行右侧带一键移除按钮（保留至少 1 个模型），卡片底部支持
 *     本地零网络展开/添加未选模型，日常删改无需先点「获取可用模型」弹窗；
 *   · 弹窗批量选择与远程同步：「获取可用模型」用于向端点同步目录并批量搜索勾选。
 *
 * 约束：插件测试沙箱是手写 mini-React，**没有 Set / Map / useMemo**，故一律用数组。
 */
function createModelSelection(deps) {
  const MODEL_SELECTION_VERSION = 1
  const { React, h, t, Modal, Button } = deps

  /** 区块与弹窗的样式，由宿主插件拼进自己的样式表。 */
  const CSS = `
.dsh-modelselection { display: flex; flex-direction: column; gap: 8px; padding: 0; min-width: 0; }
.dsh-modelselection-compact { gap: 6px; }
.dsh-modelselection-head { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding: 0 2px; min-height: 26px; }
.dsh-modelselection-title { font-size: 14px; font-weight: 500; color: var(--dsw-alias-label-primary, inherit); }
.dsh-modelselection-compact .dsh-modelselection-title { font-size: 13px; }
.dsh-modelselection-desc { margin: -2px 2px 2px; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-tertiary, currentColor); }
.dsh-modelselection-compact .dsh-modelselection-desc { font-size: 11.5px; line-height: 16px; margin: -2px 2px 0; }
.dsh-modelselection-meta { font-size: 11px; line-height: 18px; padding: 2px 9px; border-radius: 999px; background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent)); color: var(--dsw-alias-label-tertiary, currentColor); font-variant-numeric: tabular-nums; }
.dsh-modelselection-meta-custom { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 12%, transparent) !important; color: var(--dsw-alias-state-business-primary, #4176e6) !important; font-weight: 500; }
.dsh-modelselection-actions { margin-left: auto; display: flex; gap: 6px; align-items: center; }
.dsh-modelselection-rows { display: flex; flex-direction: column; padding: 2px 6px; border: 0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 14%, transparent)); border-radius: var(--dsw-radius-lg, 16px); background: var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, transparent)); max-height: 296px; overflow-y: auto; }
.dsh-modelselection-compact .dsh-modelselection-rows { max-height: 220px; border-radius: 12px; }
.dsh-modelselection-row { display: flex; align-items: center; gap: 10px; font-size: 13px; min-height: 36px; padding: 3px 6px 3px 10px; min-width: 0; }
.dsh-modelselection-row + .dsh-modelselection-row, .dsh-modelselection-footer { border-top: 0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent)); }
.dsh-modelselection-id { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; color: var(--dsw-alias-label-primary, inherit); white-space: nowrap; flex-shrink: 0; }
.dsh-modelselection-name { margin-left: auto; font-size: 12px; color: var(--dsw-alias-label-tertiary, currentColor); text-align: right; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.dsh-modelselection-remove { box-sizing: border-box; display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; flex: 0 0 26px; padding: 0; border: 0; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary, currentColor); opacity: .62; cursor: pointer; transition: background 120ms ease, color 120ms ease, opacity 120ms ease; }
@media (hover: hover) { .dsh-modelselection-remove:hover:not(:disabled) { opacity: 1; color: var(--dsw-alias-state-error-primary, #d9534f); background: var(--dsw-alias-interactive-bg-hover-danger, color-mix(in srgb, #d9534f 10%, transparent)); } }
.dsh-modelselection-remove:focus-visible { outline: none; opacity: 1; box-shadow: 0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6)); }
.dsh-modelselection-remove:disabled { opacity: .2; cursor: default; }
.dsh-modelselection-footer { display: flex; flex-direction: column; padding: 2px 0; }
.dsh-modelselection-add-trigger { box-sizing: border-box; display: flex; align-items: center; gap: 6px; width: 100%; min-height: 34px; padding: 4px 10px; border: 0; border-radius: 10px; background: transparent; color: var(--dsw-alias-state-business-primary, #4176e6); font: inherit; font-size: 12.5px; font-weight: 500; cursor: pointer; text-align: left; transition: background 120ms ease; }
@media (hover: hover) { .dsh-modelselection-add-trigger:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent)); } }
.dsh-modelselection-add-trigger:disabled { opacity: .45; cursor: default; }
.dsh-modelselection-add-drawer { display: flex; flex-direction: column; margin: 2px 4px 4px; padding: 4px; border-radius: 10px; background: var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent)); }
.dsh-modelselection-add-option { box-sizing: border-box; display: flex; align-items: center; gap: 8px; width: 100%; min-height: 32px; padding: 2px 8px; border: 0; border-radius: 8px; background: transparent; color: var(--dsw-alias-label-primary, inherit); font: inherit; font-size: 12.5px; cursor: pointer; text-align: left; }
@media (hover: hover) { .dsh-modelselection-add-option:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent)); } }
.dsh-modelselection-add-option:disabled { opacity: .45; cursor: default; }
.dsh-modelselection-global-off { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; padding-top: 4px; border-top: 0.5px dashed var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent)); font-size: 11px; color: var(--dsw-alias-label-tertiary, currentColor); }
.dsh-modelselection-global-off-chip { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px; border-radius: 6px; background: color-mix(in srgb, currentColor 5%, transparent); font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; opacity: .72; }
.dsh-modelselection-empty { font-size: 12px; color: var(--dsw-alias-label-tertiary, currentColor); margin: 0; padding: 12px 14px; border-radius: var(--dsw-radius-lg, 14px); border: 0.5px dashed var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent)); }
.dsh-modelselection-error { color: var(--dsw-alias-state-error-primary, #d9534f); font-size: 12px; margin: 0; padding: 0 2px; }
.dsh-modelselection-toolbar { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
.dsh-modelselection-search { flex: 1; font: inherit; font-size: 13px; height: 34px; box-sizing: border-box; padding: 0 10px; border-radius: 8px; border: 0.5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 20%, transparent)); background: var(--dsw-alias-bg-layer-3, transparent); color: inherit; outline: none; }
.dsh-modelselection-search:focus-visible { border-color: var(--dsw-alias-state-business-primary, #4176e6); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 18%, transparent); }
.dsh-modelselection-list { list-style: none; margin: 0; padding: 2px 0; max-height: 46vh; overflow: auto; display: flex; flex-direction: column; gap: 2px; }
.dsh-modelselection-item { display: flex; align-items: center; border-radius: 8px; font-size: 13px; }
@media (hover: hover) { .dsh-modelselection-item:hover { background: var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 5%, transparent)); } }
.dsh-modelselection-item-label { display: flex; align-items: center; gap: 8px; width: 100%; padding: 6px 8px; cursor: pointer; min-width: 0; box-sizing: border-box; }
.dsh-modelselection-item code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; white-space: nowrap; flex-shrink: 0; }
.dsh-modelselection-item .dsh-modelselection-name { margin-left: auto; }
.dsh-modelselection-nomatch { font-size: 13px; color: var(--dsw-alias-label-tertiary, currentColor); margin: 12px 0; }
`

  const INLINE_ADD_LIMIT = 8

  const closeIcon = () => h('svg', {
    viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true',
  }, h('path', {
    d: 'M6 6l12 12M18 6L6 18',
    stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round',
  }))

  const plusIcon = () => h('svg', {
    viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none', 'aria-hidden': 'true', style: { flexShrink: 0 },
  }, h('path', {
    d: 'M12 5v14M5 12h14',
    stroke: 'currentColor', 'stroke-width': 1.9, 'stroke-linecap': 'round',
  }))

  // ── 选择代数（纯函数：三个插件共用同一份行为，测试只测这一份）─────────────

  /** 候选列表：数据源没给就是空。 */
  function candidatesOf(adapter, status) {
    if (!adapter || typeof adapter.candidates !== 'function') return []
    const list = adapter.candidates(status)
    return Array.isArray(list) ? list : []
  }

  /** 基线勾选集合（数据源默认值，通常是「已启用」的 id）。 */
  function checkedOf(adapter, status, candidates) {
    if (adapter && typeof adapter.checked === 'function') {
      const list = adapter.checked(status)
      return Array.isArray(list) ? list : []
    }
    return candidates.filter((candidate) => candidate.enabled !== false).map((candidate) => candidate.id)
  }

  /** 当前是否勾选：基线 XOR 本次翻动。 */
  function isPicked(id, checked, flipped) {
    return (checked.indexOf(id) >= 0) !== (flipped.indexOf(id) >= 0)
  }

  /** 当前勾选的全部 id。 */
  function pickedIdsOf(candidates, checked, flipped) {
    return candidates.filter((candidate) => isPicked(candidate.id, checked, flipped)).map((candidate) => candidate.id)
  }

  /** 搜索匹配 id 或显示名（大小写无关的子串）。 */
  function matchesQuery(candidate, normalizedQuery) {
    if (normalizedQuery.length === 0) return true
    if (String(candidate.id).toLowerCase().indexOf(normalizedQuery) >= 0) return true
    return typeof candidate.name === 'string' && candidate.name.toLowerCase().indexOf(normalizedQuery) >= 0
  }

  /** 翻转一个 id。 */
  function toggleId(flipped, id) {
    return flipped.indexOf(id) >= 0 ? flipped.filter((item) => item !== id) : flipped.concat([id])
  }

  /** 全选 / 取消全选：只作用于可见项。 */
  function toggleVisible(flipped, visible, checked) {
    const allVisiblePicked = visible.length > 0 && visible.every((candidate) => isPicked(candidate.id, checked, flipped))
    const target = !allVisiblePicked
    let next = flipped.slice()
    for (const candidate of visible) {
      const has = next.indexOf(candidate.id) >= 0
      if ((checked.indexOf(candidate.id) >= 0) === target) {
        if (has) next = next.filter((item) => item !== candidate.id)
      } else if (!has) {
        next = next.concat([candidate.id])
      }
    }
    return next
  }

  /** 账号级子集：候选只保留供应商已启用的 id（供应商空清单 = 全部启用）。 */
  function subsetOf(candidates, providerVisible) {
    if (!Array.isArray(providerVisible) || providerVisible.length === 0) {
      return candidates.filter((candidate) => candidate.enabled !== false)
    }
    return candidates.filter((candidate) => providerVisible.indexOf(candidate.id) >= 0)
  }

  // ── 数据源适配 ────────────────────────────────────────────────────────

  /**
   * 供应商级：读写插件自身的一个可见性字段。
   * @param options.client - 插件 remote 客户端（status / warmup / configure）。
   * @param options.field - 写入的配置字段（`visibleModels` 或 `enabledModels`）。
   * @param options.resetPatch - 「恢复默认」写入的补丁，缺省为 `{ [field]: [] }`。
   * @param options.title - 区块标题，缺省「模型」。
   * @param options.subtitle - 标题旁的补充说明。
   */
  function providerAdapter(options) {
    const client = options.client
    const field = options.field
    const candidates = (status) => (status && Array.isArray(status.availableModels) ? status.availableModels : [])
    return {
      title: options.title || t('Exposed models', '对外可用模型'),
      subtitle: options.subtitle,
      description: options.description !== undefined
        ? options.description
        : t(
          'Controls which models appear in the composer picker; turning a model off hides it across all accounts.',
          '控制对话模型菜单中展示的模型；在此关闭后全局隐藏，所有账号均不再对外提供。',
        ),
      candidates,
      checked: (status) => candidates(status).filter((model) => model.enabled !== false).map((model) => model.id),
      load: () => client.status(),
      fetch: () => client.warmup(),
      apply: (ids) => client.configure({ [field]: ids }),
      reset: () => client.configure(options.resetPatch || { [field]: [] }),
    }
  }

  /**
   * 账号级：候选来自「该账号真实支持的模型 ∩ 全局已启用模型」，写回该账号自己的清单。
   * 空数组表示「跟随全局（不额外限制）」。
   */
  function accountAdapter(options) {
    const client = options.client
    const accountId = options.accountId
    const field = options.accountField || 'visibleModels'
    const accountsOf = (status) => (status && Array.isArray(status.accounts) ? status.accounts : [])
    const rawAccountBase = (status) => {
      const account = accountsOf(status).filter((entry) => entry && entry.id === accountId)[0]
      return account && Array.isArray(account.availableModels) && account.availableModels.length > 0
        ? account.availableModels
        : (status && Array.isArray(status.availableModels) ? status.availableModels : [])
    }
    const candidates = (status) => subsetOf(
      rawAccountBase(status),
      status && Array.isArray(status.visibleModels) ? status.visibleModels : [],
    )
    const globallyHidden = (status) => {
      const activeIds = candidates(status).map((c) => c.id)
      return rawAccountBase(status).filter((item) => activeIds.indexOf(item.id) < 0)
    }
    const submit = (status, ids) => {
      if (typeof options.submit === 'function') return options.submit(status, ids)
      if (typeof options.writeAccounts !== 'function') return Promise.resolve(status)
      return client.configure({ accounts: options.writeAccounts(status, accountId, ids) })
    }
    return {
      title: options.title || t('Routable models', '账号调度模型'),
      description: options.description !== undefined
        ? options.description
        : t(
          'Limits which models the scheduler routes to this account; unchecked models route to other accounts.',
          '限定调度器允许分派给该账号的模型；未勾选的模型自动交由池内其他账号承接。',
        ),
      candidates,
      globallyHidden,
      checked: (status) => {
        const account = accountsOf(status).filter((entry) => entry && entry.id === accountId)[0]
        const own = account && Array.isArray(account[field]) ? account[field] : []
        const offeredIds = candidates(status).map((candidate) => candidate.id)
        if (own.length === 0) return offeredIds
        return own.filter((id) => offeredIds.indexOf(id) >= 0)
      },
      load: () => client.status(),
      fetch: () => (typeof options.fetch === 'function' ? options.fetch() : client.warmup()),
      apply: (ids, status) => submit(status, ids),
      reset: (status) => submit(status, []),
    }
  }

  // ── 区块 ──────────────────────────────────────────────────────────────

  /**
   * 模型选择区块：
   *   1. 已启用模型直接在卡片内每行展示，右侧带一键移除按钮（无需弹窗）；
   *   2. 有未启用模型时，卡片底部提供本地零延迟「+ 添加模型」（候选较少时原地展开即点即加，候选较多时秒开搜索弹窗）；
   *   3. 顶部「获取可用模型」用于向服务端同步最新目录并打开批量选择弹窗。
   * @param props.adapter - 见 {@link providerAdapter} / {@link accountAdapter}。
   * @param props.disabled - 额外禁用（父级写入中、只读部署等）。
   * @param props.compact - 紧凑版：账号编辑器内使用。
   * @param props.onStatus - 可选回调，状态更新后同步通知父组件。
   */
  function ModelSelectionBlock(props) {
    const adapter = props.adapter
    const adapterRef = React.useRef(adapter)
    adapterRef.current = adapter
    const seqRef = React.useRef(0)
    const [status, setStatus] = React.useState(null)
    const [busy, setBusy] = React.useState(false)
    const [failure, setFailure] = React.useState(null)
    const [open, setOpen] = React.useState(false)
    const [addingInline, setAddingInline] = React.useState(false)
    const [query, setQuery] = React.useState('')
    const [flipped, setFlipped] = React.useState([])
    const externalDisabled = props.disabled === true
    const isCompact = props.compact === true
    const isDraftControlled = Array.isArray(props.draftIds) && typeof props.onDraftChange === 'function'
    // On the Models settings page (`settings.models.provider-card`), stay
    // collapsed like DeepSeek / AxonHub until the user clicks Edit (`open === true`).
    const collapsedOnModelsPage = props.provider !== undefined && props.open === false

    const publishStatus = (next) => {
      setStatus(next)
      setFailure(next && next.error ? String(next.error) : null)
      if (typeof props.onStatus === 'function' && next !== null && typeof next === 'object') {
        props.onStatus(next)
      }
    }

    const run = async (kind) => {
      const target = adapterRef.current
      const seq = ++seqRef.current
      setBusy(true)
      try {
        const next = kind === 'fetch' ? await target.fetch() : await target.load()
        if (seq === seqRef.current) publishStatus(next)
        return next || null
      } catch (error) {
        if (seq === seqRef.current) setFailure(error instanceof Error ? error.message : String(error))
        return null
      } finally {
        if (seq === seqRef.current) setBusy(false)
      }
    }

    const hasExternalStatus = props.externalStatus !== undefined && props.externalStatus !== null && typeof props.externalStatus === 'object'
    React.useEffect(() => {
      if (!collapsedOnModelsPage && !hasExternalStatus) void run('load')
    }, [collapsedOnModelsPage, hasExternalStatus])

    React.useEffect(() => {
      if (props.externalStatus !== undefined && props.externalStatus !== null && typeof props.externalStatus === 'object') {
        seqRef.current += 1
        setStatus(props.externalStatus)
        setBusy(false)
      }
    }, [props.externalStatus])

    React.useEffect(() => () => { seqRef.current += 1 }, [])

    const candidates = candidatesOf(adapter, status)
    const candidateIds = candidates.map((c) => c.id)
    const globallyHidden = adapter && typeof adapter.globallyHidden === 'function' ? adapter.globallyHidden(status) : []
    const checked = isDraftControlled
      ? (props.draftIds.length === 0
        ? candidateIds
        : candidateIds.filter((id) => props.draftIds.indexOf(id) >= 0))
      : checkedOf(adapter, status, candidates)
    const picked = pickedIdsOf(candidates, checked, flipped)
    const unpicked = candidates.filter((candidate) => checked.indexOf(candidate.id) < 0)
    const customized = isDraftControlled
      ? (props.draftIds.length > 0 && checked.length < candidates.length)
      : ((adapter && typeof adapter.checked === 'function')
        ? checked.length !== candidates.length
        : candidates.some((model) => model.enabled === false))

    const close = () => { setOpen(false); setQuery(''); setFlipped([]) }

    const applyIds = async (nextIds) => {
      if (nextIds.length === 0) return null
      const target = adapterRef.current
      const seq = ++seqRef.current
      setBusy(true)
      try {
        const next = await target.apply(nextIds, status)
        if (seq === seqRef.current) publishStatus(next)
        return next
      } catch (error) {
        if (seq === seqRef.current) setFailure(error instanceof Error ? error.message : String(error))
        return null
      } finally {
        if (seq === seqRef.current) setBusy(false)
      }
    }

    const resetModels = async () => {
      if (isDraftControlled) {
        setAddingInline(false)
        props.onDraftChange([])
        return null
      }
      const target = adapterRef.current
      const seq = ++seqRef.current
      setBusy(true)
      try {
        const next = await target.reset(status)
        if (seq === seqRef.current) {
          setAddingInline(false)
          publishStatus(next)
        }
        return next
      } catch (error) {
        if (seq === seqRef.current) setFailure(error instanceof Error ? error.message : String(error))
        return null
      } finally {
        if (seq === seqRef.current) setBusy(false)
      }
    }

    /** 行内直接移除单个模型（保留至少 1 个启用项）。 */
    const removeInline = async (id) => {
      const nextIds = checked.filter((item) => item !== id)
      if (nextIds.length === 0) return
      if (isDraftControlled) {
        props.onDraftChange(nextIds)
        return
      }
      await applyIds(nextIds)
    }

    /** 行内直接加回单个模型，按原候选顺序排列。 */
    const addInline = async (id) => {
      if (checked.indexOf(id) >= 0) return
      const nextSet = checked.concat([id])
      const ordered = candidates.filter((candidate) => nextSet.indexOf(candidate.id) >= 0).map((candidate) => candidate.id)
      if (isDraftControlled) {
        props.onDraftChange(ordered.length >= candidates.length ? [] : ordered)
        if (ordered.length >= candidates.length) setAddingInline(false)
        return
      }
      const next = await applyIds(ordered)
      if (next !== null && ordered.length >= candidates.length) {
        setAddingInline(false)
      }
    }

    /** 本地零网络打开选择弹窗（用于候选较多时的批量增删）。 */
    const openLocalPicker = () => {
      setQuery('')
      setFlipped([])
      setOpen(true)
    }

    /** 同步远程端点目录并打开选择模型弹窗（供应商级与账号级统一交互）。 */
    const fetchModels = async () => {
      if (candidates.length > 0) {
        setQuery('')
        setFlipped([])
        setOpen(true)
        void run('fetch')
        return
      }
      const next = await run('fetch')
      if (next === null) return
      const list = candidatesOf(adapter, next)
      if (list.length === 0) {
        setFailure(t('This provider reported no models; try again later.', '该提供商没有上报任何模型，请稍后再试'))
        return
      }
      setQuery('')
      setFlipped([])
      setOpen(true)
    }

    const adopt = async () => {
      if (picked.length === 0) return
      if (isDraftControlled) {
        const ordered = candidateIds.filter((cid) => picked.indexOf(cid) >= 0)
        props.onDraftChange(ordered.length >= candidates.length ? [] : ordered)
        setAddingInline(false)
        close()
        return
      }
      if (await applyIds(picked) !== null) close()
    }

    const normalized = query.trim().toLowerCase()
    const visible = candidates.filter((candidate) => matchesQuery(candidate, normalized))
    const allVisiblePicked = visible.length > 0 && visible.every((candidate) => isPicked(candidate.id, checked, flipped))

    const summary = busy && !open
      ? t('Updating…', '正在更新…')
      : candidates.length === 0
        ? t('No catalog fetched yet', '尚未获取模型目录')
        : customized
          ? t(`${checked.length} of ${candidates.length} models selected`, `已选 ${checked.length} / ${candidates.length} 个模型`)
          : t(`All ${candidates.length} models`, `全部 ${candidates.length} 个模型`)

    const canRemoveRow = checked.length > 1 && !busy && !externalDisabled
    if (collapsedOnModelsPage) return null

    return h('section', {
      className: isCompact ? 'dsh-modelselection dsh-modelselection-compact' : 'dsh-modelselection',
      'aria-label': adapter.title || t('Models', '模型'),
    },
      h('div', { className: 'dsh-modelselection-head' },
        h('span', { className: 'dsh-modelselection-title' }, adapter.title || t('Models', '模型')),
        h('span', {
          className: customized ? 'dsh-modelselection-meta dsh-modelselection-meta-custom' : 'dsh-modelselection-meta',
        }, summary),
        adapter.subtitle === undefined ? null : h('span', { className: 'dsh-modelselection-name' }, adapter.subtitle),
        h('span', { className: 'dsh-modelselection-actions' },
          customized
            ? h(Button, {
              variant: 'ghost',
              size: 'sm',
              disabled: busy || externalDisabled,
              onClick: () => void resetModels(),
            }, t('Restore defaults', '恢复默认'))
            : null,
          h(Button, {
            variant: 'outline',
            size: 'sm',
            disabled: busy || externalDisabled,
            onClick: () => void fetchModels(),
          }, t('Fetch models', '获取可用模型')))),
      adapter.description ? h('p', { className: 'dsh-modelselection-desc' }, adapter.description) : null,
      candidates.length === 0
        ? h('p', { className: 'dsh-modelselection-empty' }, t('Use “Fetch models” to read this provider’s catalog.', '点击「获取可用模型」读取该提供商的实时模型目录'))
        : h('div', { className: 'dsh-modelselection-rows' },
          ...checked.map((id) => {
            const model = candidates.filter((candidate) => candidate.id === id)[0]
            return h('div', { key: id, className: 'dsh-modelselection-row' },
              h('code', { className: 'dsh-modelselection-id' }, id),
              h('span', { className: 'dsh-modelselection-name' }, model && model.name && model.name !== id ? model.name : ''),
              h('button', {
                type: 'button',
                className: 'dsh-modelselection-remove',
                'aria-label': t(`Remove ${id}`, `移除 ${id}`),
                title: checked.length <= 1
                  ? t('Keep at least one model enabled', '请至少保留一个启用的模型')
                  : t(`Remove ${id}`, `移除 ${id}`),
                disabled: !canRemoveRow,
                onClick: () => void removeInline(id),
              }, closeIcon()))
          }),
          unpicked.length > 0
            ? h('div', { className: 'dsh-modelselection-footer' },
              h('button', {
                type: 'button',
                className: 'dsh-modelselection-add-trigger',
                disabled: busy || externalDisabled,
                onClick: () => {
                  if (unpicked.length <= INLINE_ADD_LIMIT) setAddingInline(!addingInline)
                  else openLocalPicker()
                },
              },
                plusIcon(),
                unpicked.length <= INLINE_ADD_LIMIT && addingInline
                  ? t('Hide available models', '收起可添加模型')
                  : t(`Add model (${unpicked.length} available)`, `添加模型（还有 ${unpicked.length} 个可选）`)),
              addingInline && unpicked.length <= INLINE_ADD_LIMIT
                ? h('div', { className: 'dsh-modelselection-add-drawer' }, ...unpicked.map((candidate) =>
                  h('button', {
                    key: candidate.id,
                    type: 'button',
                    className: 'dsh-modelselection-add-option',
                    disabled: busy || externalDisabled,
                    onClick: () => void addInline(candidate.id),
                  },
                    plusIcon(),
                    h('code', { className: 'dsh-modelselection-id' }, candidate.id),
                    candidate.name && candidate.name !== candidate.id
                      ? h('span', { className: 'dsh-modelselection-name' }, candidate.name)
                      : null)))
                : null)
            : null),
      globallyHidden.length > 0
        ? h('div', { className: 'dsh-modelselection-global-off' },
          h('span', null, t('Turned off in Exposed models:', '全局已关闭（不参与调度）：')),
          ...globallyHidden.slice(0, 3).map((item) => h('span', {
            key: item.id,
            className: 'dsh-modelselection-global-off-chip',
            title: t('Enable this model in Exposed models on the main page first', '需先在外部「对外可用模型」中开启该模型'),
          }, item.id)),
          globallyHidden.length > 3
            ? h('span', {
              className: 'dsh-modelselection-global-off-chip',
              title: globallyHidden.slice(3).map((item) => item.id).join(', '),
            }, t(`+${globallyHidden.length - 3} more`, `等共 ${globallyHidden.length} 个`))
            : null)
        : null,
      failure ? h('p', { role: 'alert', className: 'dsh-modelselection-error' }, failure) : null,
      h(Modal, {
        open,
        onClose: close,
        backdropBlur: !isCompact,
        title: t('Select models', '选择模型'),
        closeLabel: t('Close', '关闭'),
        description: t('These are the models this provider offers; the checked ones become the model list.', '以下是模型提供商的可用模型，勾选的模型即为模型列表。'),
        footer: [
          h(Button, { key: 'cancel', variant: 'outline', onClick: close }, t('Cancel', '取消')),
          h(Button, {
            key: 'adopt',
            variant: 'outline',
            disabled: picked.length === 0 || busy || externalDisabled,
            title: picked.length === 0 ? t('Keep at least one model checked.', '请至少保留一个勾选的模型') : undefined,
            onClick: () => void adopt(),
          }, t('Update list', '更新列表')),
        ],
      },
      h('div', { className: 'dsh-modelselection-toolbar' },
        h('input', {
          className: 'dsh-modelselection-search',
          type: 'search',
          value: query,
          placeholder: t('Search models', '搜索模型'),
          'aria-label': t('Search models', '搜索模型'),
          'data-modal-autofocus': '',
          onChange: (event) => setQuery(event.target.value),
        }),
        h(Button, {
          variant: 'ghost',
          size: 'sm',
          disabled: visible.length === 0,
          onClick: () => setFlipped(toggleVisible(flipped, visible, checked)),
        }, allVisiblePicked ? t('Deselect all', '取消全选') : t('Select all', '全选'))),
      visible.length === 0
        ? h('p', { className: 'dsh-modelselection-nomatch', role: 'status' }, t('No matching models.', '没有匹配的模型'))
        : h('ul', { className: 'dsh-modelselection-list' }, ...visible.map((candidate) =>
          h('li', { key: candidate.id, className: 'dsh-modelselection-item' },
            h('label', { className: 'dsh-modelselection-item-label' },
              h('input', {
                type: 'checkbox',
                checked: isPicked(candidate.id, checked, flipped),
                'aria-label': candidate.id,
                onChange: () => setFlipped(toggleId(flipped, candidate.id)),
              }),
              h('code', { title: candidate.name || candidate.id }, candidate.id),
              candidate.name && candidate.name !== candidate.id
                ? h('span', { className: 'dsh-modelselection-name' }, candidate.name)
                : null)))))
    )
  }

  return {
    version: MODEL_SELECTION_VERSION,
    CSS,
    ModelSelectionBlock,
    providerAdapter,
    accountAdapter,
    // 纯函数导出，供单元测试直接覆盖选择代数。
    algebra: { candidatesOf, checkedOf, isPicked, pickedIdsOf, matchesQuery, toggleId, toggleVisible, subsetOf },
  }
}

/**
 * Minimal browser half of dsh-llm-antigravity-acp:
 * 1. Compact weekly-first quota pill beside the composer model seat (strictly hidden unless
 *    an Antigravity model is active; context occupancy uses DSH's native ContextMeter).
 * 2. Concise Settings section for tier and connection controls.
 */
window.__ModuleLoader__.load({
  id: 'dsh-llm-antigravity-acp',
  factory: (require) => {
    const React = require('react')
    const h = React.createElement
    const DEFAULT_PROVIDER = 'antigravity'
    const PACKAGE = 'dsh-llm-antigravity-acp'
    const SERVICE = 'antigravityAcp'

    // Dynamic provider id reported by the host (`config.provider`, defaulting
    // to `'antigravity'`), shared reactively across QuotaPill and ModelParameterRows.
    let activeProvider = DEFAULT_PROVIDER
    let providerResolvedFromHost = false
    const providerListeners = new Set()
    const subscribeProvider = (cb) => {
      providerListeners.add(cb)
      return () => { providerListeners.delete(cb) }
    }
    const getProviderSnapshot = () => activeProvider
    const noteProvider = (status) => {
      if (!status || typeof status !== 'object') return
      const candidate = typeof status.provider === 'string' && status.provider.trim().length > 0
        ? status.provider.trim()
        : ''
      if (!candidate) return
      providerResolvedFromHost = true
      if (candidate !== activeProvider) {
        activeProvider = candidate
        for (const cb of [...providerListeners]) cb()
      }
    }
    const useProviderId = () => (typeof React.useSyncExternalStore === 'function'
      ? React.useSyncExternalStore(subscribeProvider, getProviderSnapshot)
      : activeProvider)

    const isZh = () => typeof navigator !== 'undefined' && /^zh/i.test(navigator.language || '')
    const t = (en, cn) => (isZh() ? cn : en)

    // Shared selection UI (bundle-concatenated ahead of this file by the build).
    const { Modal, Button, Tooltip } = require('@deepseek-ai/dsh-client-ui-primitives')
    const MS = createModelSelection({ React, h, t, Modal, Button })

    /** Provider-level allowlist adapter: reads/writes `visibleModels`. */
    const antigravityModelAdapter = (client) => MS.providerAdapter({ client, field: 'visibleModels' })

    const clampInt = (value, min, max, fallback) => {
      const num = Number(value)
      if (!Number.isFinite(num)) return fallback
      return Math.min(max, Math.max(min, Math.round(num)))
    }

    /** Display label the Host gives the machine account when it has no remark. */
    const SYSTEM_ACCOUNT_LABEL = 'This Mac'
    /** Key the Host gives the machine account when it has none of its own. */
    const SYSTEM_ACCOUNT_ID = 'default'

    /**
     * Whether one status payload (or an already extracted `accounts` field) has
     * reported the account list. Every account-list save checks this first: an
     * unreported list must never be mistaken for "no accounts", because
     * submitting that would delete this Mac's own login along with every other
     * entry.
     */
    const accountsLoaded = (source) => Array.isArray(source)
      || (source !== null && typeof source === 'object' && Array.isArray(source.accounts))
    /** The refusal every account-list save reports while the list is unknown. */
    const accountsNotLoaded = () => new Error(t('Account list not loaded yet, try again shortly', '账号列表尚未加载，请稍后重试'))

    /**
     * A row's remark as it should be stored. The machine row reports its
     * default display label when the user never named it, and that label must
     * never be frozen into the profile as if it were a chosen remark.
     */
    const storedDisplayName = (row) => {
      const label = typeof row.label === 'string' ? row.label.trim() : ''
      return row.system === true && label === SYSTEM_ACCOUNT_LABEL ? '' : label
    }

    /** One account profile as the configure request spells it, `system` included. */
    const accountProfileOf = (account, visibleModels) => ({
      id: account.id,
      displayName: storedDisplayName(account),
      home: typeof account.home === 'string' ? account.home : '',
      enabled: account.system === true ? true : account.enabled !== false,
      env: account.env !== null && typeof account.env === 'object' && !Array.isArray(account.env) ? { ...account.env } : {},
      contextWindow: Number(account.contextWindow) || 0,
      ...account.system === true ? { system: true } : {},
      visibleModels: [...visibleModels],
      priority: clampInt(account.priority, 1, 999, 1),
      weight: clampInt(account.weight, 1, 100, 1),
    })

    /**
     * Write one account's model subset. The account list is the whole truth —
     * the machine row is one of its entries — so every row travels back and an
     * unrelated account never loses its value.
     */
    const submitAccountModels = (client, accountId, status, ids) => {
      if (!accountsLoaded(status)) return Promise.reject(accountsNotLoaded())
      return client.configure({
        accounts: status.accounts
          .filter((entry) => entry !== null && typeof entry === 'object')
          .map((entry) => accountProfileOf(entry, entry.id === accountId ? ids : (entry.visibleModels || []))),
      })
    }

    /**
     * Account-level subset adapter: candidates come from the provider's visible
     * models, so an account can only narrow what the provider offers, and the
     * chosen ids are written on that account's own row of the list.
     */
    const antigravityAccountAdapter = (client, accountId, title) => MS.accountAdapter({
      client,
      accountId,
      title,
      fetch: () => client.warmup({ accountId }),
      submit: (status, ids) => submitAccountModels(client, accountId, status, ids),
    })

    function codec(symbol, parse) {
      return { mode: 'strict', typeSymbol: `${PACKAGE}#${symbol}`, create: () => ({ parse }) }
    }
    const anyObject = (value) => {
      if (value === null || typeof value !== 'object' || Array.isArray(value)) throw new TypeError('Invalid antigravity payload')
      return value
    }
    const optionalObject = (value) => (value === undefined || value === null ? undefined : anyObject(value))
    const anyArray = (value) => {
      if (!Array.isArray(value)) throw new TypeError('Invalid antigravity payload')
      return value
    }
    const DESCRIPTORS = [
      { id: `${PACKAGE}#${SERVICE}/status`, service: SERVICE, namespace: SERVICE, method: 'status', invocation: { kind: 'direct' }, parameters: [], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/quota`, service: SERVICE, namespace: SERVICE, method: 'quota', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('QuotaRequest', optionalObject) }], result: codec('Quota', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/warmup`, service: SERVICE, namespace: SERVICE, method: 'warmup', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('QuotaRequest', optionalObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/configure`, service: SERVICE, namespace: SERVICE, method: 'configure', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: false, codec: codec('ConfigureRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/accounts`, service: SERVICE, namespace: SERVICE, method: 'accounts', invocation: { kind: 'direct' }, parameters: [], result: codec('Accounts', anyArray) },
      { id: `${PACKAGE}#${SERVICE}/login`, service: SERVICE, namespace: SERVICE, method: 'login', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: false, codec: codec('LoginRequest', anyObject) }], result: codec('LoginTicket', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/loginCode`, service: SERVICE, namespace: SERVICE, method: 'loginCode', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: false, codec: codec('LoginCodeRequest', anyObject) }], result: codec('LoginResult', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/cancelLogin`, service: SERVICE, namespace: SERVICE, method: 'cancelLogin', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: false, codec: codec('LoginRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/switchAccount`, service: SERVICE, namespace: SERVICE, method: 'switchAccount', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: false, codec: codec('SwitchAccountRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/snapshotAccount`, service: SERVICE, namespace: SERVICE, method: 'snapshotAccount', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('SnapshotAccountRequest', optionalObject) }], result: codec('CredentialActionResult', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/importCredential`, service: SERVICE, namespace: SERVICE, method: 'importCredential', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: false, codec: codec('ImportCredentialRequest', anyObject) }], result: codec('CredentialActionResult', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/exportCredential`, service: SERVICE, namespace: SERVICE, method: 'exportCredential', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: false, codec: codec('LoginRequest', anyObject) }], result: codec('CredentialExportResult', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/recheckAccount`, service: SERVICE, namespace: SERVICE, method: 'recheckAccount', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: false, codec: codec('LoginRequest', anyObject) }], result: codec('RecheckResult', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/ackDowngrade`, service: SERVICE, namespace: SERVICE, method: 'ackDowngrade', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: false, codec: codec('LoginRequest', anyObject) }], result: codec('Status', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/usageStats`, service: SERVICE, namespace: SERVICE, method: 'usageStats', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('UsageStatsRequest', optionalObject) }], result: codec('UsageStats', anyObject) },
      { id: `${PACKAGE}#${SERVICE}/quotaWarmup`, service: SERVICE, namespace: SERVICE, method: 'quotaWarmup', invocation: { kind: 'direct' }, parameters: [{ name: 'request', wire: 'request', source: 'json', acceptsUndefined: true, codec: codec('QuotaWarmupRequest', optionalObject) }], result: codec('QuotaWarmupResult', anyObject) },
    ]

    // A Typert call envelope is `{ ok: true, value }` or `{ ok: false, error:
    // { message } }`. A payload may carry an `ok` field of its own — the account
    // sign-in result is `{ ok, email, error }` — so the envelope markers, not
    // the `ok` flag, decide which shape a result has.
    const isEnvelope = (result) => result !== null && typeof result === 'object' && 'ok' in result
      && (result.ok === true ? 'value' in result : result.error !== null && typeof result.error === 'object')

    function unwrap(result) {
      if (isEnvelope(result)) {
        if (result.ok) return result.value
        throw new Error((result.error && result.error.message) || 'unknown error')
      }
      return result
    }

    function resolveRemoteService(scope, method) {
      const colon = scope.get(`remote:${SERVICE}`)
      if (colon && typeof colon[method] === 'function') return colon
      const dot = scope.get(`remote.${SERVICE}`)
      if (dot && typeof dot[method] === 'function') return dot
      return undefined
    }

    function makeClient(scope) {
      const call = async (method, ...args) => {
        const deadline = Date.now() + 20_000
        for (;;) {
          const service = resolveRemoteService(scope, method)
          if (service) return unwrap(await service[method](...args))
          if (Date.now() >= deadline) throw new Error(t('Antigravity service is not ready', 'Antigravity 服务尚未就绪'))
          await new Promise((resolve) => setTimeout(resolve, 400))
        }
      }
      const observeStatus = (promise) => promise.then((s) => { noteProvider(s); return s })
      return {
        status: () => observeStatus(call('status')),
        /**
         * Status that never waits for the remote service. Background reads
         * (row warm-up, live settings) use this so a page that has not mounted
         * the service yet costs nothing instead of parking a retry loop.
         * @returns the status, or undefined when the service is not mounted.
         */
        statusNow: () => {
          const service = resolveRemoteService(scope, 'status')
          if (!service) return Promise.resolve(undefined)
          return observeStatus(Promise.resolve(service.status()).then(unwrap))
        },
        quota: (request) => call('quota', request === true ? { force: true } : request && typeof request === 'object' ? request : undefined),
        warmup: (request) => observeStatus(call('warmup', request && typeof request === 'object' ? request : undefined)),
        configure: (patch) => observeStatus(call('configure', patch)),
        accounts: () => call('accounts'),
        login: (request) => call('login', request),
        loginCode: (request) => call('loginCode', request),
        cancelLogin: (request) => call('cancelLogin', request),
        switchAccount: (request) => observeStatus(call('switchAccount', request)),
        snapshotAccount: (request) => call('snapshotAccount', request && typeof request === 'object' ? request : undefined),
        importCredential: (request) => call('importCredential', request),
        exportCredential: (request) => call('exportCredential', request),
        recheckAccount: (request) => call('recheckAccount', request),
        ackDowngrade: (request) => call('ackDowngrade', request),
        /** Local read-only token usage analytics; never leaves this machine. Resolves `null` at once when the host predates the RPC. */
        usageStats: async (request) => {
          const mounted = scope.get(`remote:${SERVICE}`) ?? scope.get(`remote.${SERVICE}`)
          const service = resolveRemoteService(scope, 'usageStats')
          if (mounted && !service) return null
          return call('usageStats', request && typeof request === 'object' ? request : undefined)
        },
        /** Manually warm untouched 100%-full 7-day weekly quota buckets on one or all accounts. */
        quotaWarmup: (request) => call('quotaWarmup', request && typeof request === 'object' ? request : undefined),
      }
    }

    const pct = (fraction) => `${Math.round(Math.max(0, Math.min(1, fraction)) * 100)}%`
    // Same compact scale as the harness surfaces beside this pill: K and M are
    // decimal and a sub-100 reading keeps one decimal, so one counter never
    // prints as 1.14M here and 1.2M in the composer.
    const tokens = (n) => {
      const scaled = (value) => (value >= 100 ? String(Math.round(value)) : String(Math.round(value * 10) / 10))
      if (n < 1000) return String(Math.round(n))
      if (n < 1_000_000) return `${scaled(n / 1000)}K`
      return `${scaled(n / 1_000_000)}M`
    }
    const isThirdPartyGroup = (group) => {
      const name = (group && group.name) || ''
      return /claude|gpt|oss/i.test(name) && !/gemini/i.test(name)
    }
    const groupKindOf = (group) => {
      if (group && group.kind) return group.kind
      const name = (group && group.name) || ''
      if (/\bargon\b/i.test(name)) return 'argon'
      return isThirdPartyGroup(group) ? 'claude' : 'gemini'
    }
    const quotaFamilyOf = (model) => {
      const lower = String(model || '').toLowerCase()
      if (lower.includes('argon')) return 'argon'
      return /claude|gpt|oss/.test(lower) ? 'claude' : 'gemini'
    }
    /**
     * Windows that govern one model, and whether this account may spend it.
     *
     * The authoritative rules live on the host (`resolveModelQuota` in
     * src/quota.ts) and arrive as `quota.focus`. This local copy only runs for a
     * payload without that focus — a stubbed provider or an older host — and it
     * must never widen one family into another: a Pro plan's untouched Gemini
     * pool is not Argon capacity, which is exactly how a 100% Argon reading
     * appeared beside an account that cannot spend Argon. Returns null when the
     * payload answers a different model than the one on screen.
     */
    const quotaViewFor = (quota, model) => {
      if (!quota || typeof quota !== 'object') return null
      const family = quotaFamilyOf(model)
      const focus = quota.focus
      if (focus && typeof focus === 'object' && focus.model === model) {
        return {
          family: focus.family || family,
          entitled: focus.entitled !== false,
          reason: focus.reason,
          group: focus.entitled === false ? undefined : focus.group,
        }
      }
      if (typeof quota.model === 'string' && quota.model !== model) return null
      const groups = Array.isArray(quota.groups) ? quota.groups : []
      const pick = (kind) => groups.find((group) => groupKindOf(group) === kind)
      const entitledModels = Array.isArray(quota.availableModels) ? quota.availableModels : null
      const disabledModels = Array.isArray(quota.disabledModels) ? quota.disabledModels : []
      const tier = quota.subscriptionTier || null
      const argonDenied = () => {
        if (disabledModels.some((entry) => entry === model || /argon/i.test(String(entry)))) return true
        if (entitledModels !== null && entitledModels.length > 0) {
          return !entitledModels.some((entry) => entry && (entry.id === model || /argon/i.test(String(entry.id || ''))))
        }
        return tier === 'PRO' || tier === 'FREE'
      }
      if (family === 'argon') {
        const argon = pick('argon')
        if (argon) return { family, entitled: true, group: argon }
        const gemini = pick('gemini')
        const shared = quota.argonSharedWithGemini === true || tier === 'ULTRA' || tier === 'ENTERPRISE'
        if (gemini && (shared || !argonDenied())) return { family, entitled: true, group: gemini }
        return { family, entitled: false, reason: argonDenied() ? 'model-not-entitled' : 'no-groups' }
      }
      if (family === 'claude') {
        const claude = pick('claude')
        return claude ? { family, entitled: true, group: claude } : { family, entitled: false, reason: 'no-groups' }
      }
      const gemini = pick('gemini')
        ?? (quota.argonSharedWithGemini === true || tier === 'ULTRA' || tier === 'ENTERPRISE' ? pick('argon') : undefined)
      return gemini ? { family, entitled: true, group: gemini } : { family, entitled: false, reason: 'no-groups' }
    }
    const familyName = (group, family) => {
      const name = ((group && group.name) || '').replace(/\s*models?\s*$/i, '').trim()
      if (/claude.*gpt|gpt.*claude/i.test(name)) return t('Claude and GPT', 'Claude 与 GPT')
      if (name.length > 0) return name
      if (family === 'argon') return 'Argon'
      if (family === 'claude') return t('Claude and GPT', 'Claude 与 GPT')
      return t('Antigravity', 'Antigravity')
    }
    const safeHttpsUrl = (raw) => {
      if (typeof raw !== 'string') return ''
      const trimmed = raw.trim()
      if (!/^https:\/\/[^\s"'<>\u0000-\u001f\u007f]+$/i.test(trimmed)) return ''
      if (typeof URL === 'function') {
        try {
          const parsed = new URL(trimmed)
          return parsed.protocol === 'https:' ? trimmed : ''
        } catch {
          return ''
        }
      }
      return trimmed
    }

    const isWeeklyBucket = (b) => !!b && (b.window === 'weekly' || /week|\b7\s*d\b/i.test(b.id || '') || /week|\b7\s*d\b|7\s*天/i.test(b.name || ''))
    const isShortBucket = (b) => !!b && (b.window === '5h' || /\b5\s*h\b|five[-_\s]*hour/i.test(b.id || '') || /\b5\s*h\b|5\s*小时|five[-_\s]*hour/i.test(b.name || ''))
    // A 5-hour window with no reset is paused: the CLI omits reset_time and sets
    // remaining_fraction to 1 once the weekly window is spent. Showing that as
    // 100% would report quota that cannot be spent.
    const bucketPaused = (b) => !!b && (b.disabled === true || (isShortBucket(b) && !b.resetTime))
    const bucketRank = (b) => (isWeeklyBucket(b) ? 0 : isShortBucket(b) ? 1 : 2)
    const sortBuckets = (buckets) => [...(buckets || [])].sort((a, b) => bucketRank(a) - bucketRank(b))
    const windowLabel = (bucket) => (isShortBucket(bucket) ? t('5h', '5 小时') : isWeeklyBucket(bucket) ? t('Weekly', '每周') : bucket.name)
    const resetLabel = (iso) => {
      const ms = Date.parse(iso) - Date.now()
      if (!Number.isFinite(ms)) return ''
      if (ms <= 0) return t('now', '即将重置')
      const totalMinutes = Math.max(1, Math.round(ms / 60_000))
      const hours = Math.floor(totalMinutes / 60)
      const minutes = totalMinutes % 60
      if (hours >= 24) return t(`${Math.floor(hours / 24)}d ${hours % 24}h`, `${Math.floor(hours / 24)}天${hours % 24}小时`)
      return t(`${hours}h ${minutes}m`, `${hours}小时${minutes}分`)
    }
    const resetPhrase = (iso) => {
      const r = resetLabel(iso)
      if (!r) return ''
      if (r === 'now' || r === '即将重置') return t('Resets now', '即将重置')
      return t(`Resets in ${r}`, `${r}后重置`)
    }
    const pillTitle = (primary, short, error, family) => {
      const label = family || t('Antigravity', 'Antigravity')
      if (!primary) {
        return error ? t(`${label} quota: ${error}`, `${label} 套餐额度：${error}`) : t(`${label} quota`, `${label} 套餐额度`)
      }
      const head = isWeeklyBucket(primary)
        ? t(`${label} weekly quota ${pct(primary.remainingFraction)}`, `${label} 每周额度 ${pct(primary.remainingFraction)}`)
        : t(`${label} ${windowLabel(primary)} quota ${pct(primary.remainingFraction)}`, `${label} ${windowLabel(primary)}额度 ${pct(primary.remainingFraction)}`)
      const r = resetLabel(primary.resetTime)
      const resetPart = !r
        ? ''
        : r === 'now' || r === '即将重置'
          ? t(' (resets now)', '（即将重置）')
          : t(` (resets in ${r})`, `（${r}后重置）`)
      const shortPart = short && short !== primary
        ? t(` · 5h ${pct(short.remainingFraction)}`, ` · 5 小时 ${pct(short.remainingFraction)}`)
        : ''
      return `${head}${resetPart}${shortPart}`
    }

    const toneColor = (fraction) => (fraction < 0.15 ? '#d9534f' : fraction < 0.35 ? '#e0a800' : '#2e9e6a')
    const bar = (fraction, width = 28, height = 4) => h('span', {
      'aria-hidden': 'true',
      style: {
        display: width === '100%' ? 'block' : 'inline-block',
        width,
        height,
        borderRadius: 999,
        background: 'color-mix(in srgb, currentColor 16%, transparent)',
        overflow: 'hidden',
        verticalAlign: 'middle',
        flexShrink: 0,
      },
    }, h('span', {
      style: {
        display: 'block',
        height: '100%',
        width: pct(fraction),
        borderRadius: 999,
        background: toneColor(fraction),
      },
    }))

    function useStore(store) {
      return React.useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot)
    }

    // One scoped stylesheet for every control this package draws: the shipped
    // model-menu cell geometry, so a provider row inside the composer menu and
    // a row inside the Settings section read as the same component. Colors are
    // --dsw-alias-* tokens so every theme keeps working.
    const ROW_CSS = [
      '.dsh-agy-list{display:flex;flex-direction:column}',
      '.dsh-agy-row{box-sizing:border-box;display:flex;align-items:center;gap:8px;width:100%;min-height:34px;padding:0 8px;border:0;border-radius:var(--dsw-radius-md);background:transparent;color:var(--dsw-alias-label-primary);font:inherit;font-size:13px;line-height:20px;text-align:left}',
      'button.dsh-agy-row{cursor:pointer;outline:none}',
      'button.dsh-agy-row:disabled{cursor:default;opacity:.55}',
      'button.dsh-agy-row:focus-visible{background:var(--dsw-alias-interactive-bg-hover)}',
      '.dsh-agy-row[aria-expanded=\"true\"]{background:color-mix(in srgb, currentColor 4%, transparent)}',
      '@media(hover:hover){button.dsh-agy-row:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover)}}',
      '.dsh-agy-label{flex:0 0 auto;display:inline-flex;align-items:center;white-space:nowrap;color:var(--dsw-alias-label-primary);font-weight:500}',
      '.dsh-agy-hint{display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:18px;height:18px;margin:-2px -3px -2px 3px;border-radius:4px;color:var(--dsw-alias-label-tertiary);cursor:help}',
      '.dsh-agy-hint>svg{display:block}',
      '@media(hover:hover){.dsh-agy-hint:hover{background:var(--dsw-alias-interactive-bg-hover,color-mix(in srgb,currentColor 6%,transparent));color:var(--dsw-alias-label-secondary)}}',
      '.dsh-agy-value{flex:1 1 auto;min-width:0;text-align:right;color:var(--dsw-alias-label-tertiary);overflow-wrap:anywhere}',
      '.dsh-agy-row[data-interactive=\"true\"] .dsh-agy-value{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-agy-chevron{flex:0 0 auto;width:12px;height:12px;color:var(--dsw-alias-menu-icon);transition:transform 120ms ease}',
      '.dsh-agy-options{display:flex;flex-direction:column;margin:2px 0 4px 10px;padding-left:6px;border-left:1.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 14%, transparent))}',
      '.dsh-agy-option{min-height:30px;padding-left:10px}',
      '.dsh-agy-option .dsh-agy-value{display:inline-flex;justify-content:flex-end;align-items:center}',
      '.dsh-agy-check{display:inline-flex;align-items:center;justify-content:center;width:14px;height:14px;color:var(--dsw-alias-label-primary)}',
      '.dsh-agy-stack{display:flex;flex-wrap:wrap;gap:10px 14px;justify-content:flex-end}',
      '.antigravity-settings-card{box-sizing:border-box;max-width:680px;display:flex;flex-direction:column;gap:16px;padding:4px 0 12px;color:var(--dsw-alias-label-primary)}',
      '.dsh-agy-header{display:flex;align-items:center;justify-content:space-between;gap:12px}',
      '.dsh-agy-header h3{font-size:16px;font-weight:600;line-height:24px;margin:0;color:var(--dsw-alias-label-primary)}',
      '.dsh-agy-settings-body{display:flex;flex-direction:column;gap:18px;min-width:0}',
      '.dsh-agy-card{display:flex;flex-direction:column;padding:2px 6px;border:0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 14%, transparent));border-radius:var(--dsw-radius-xl, 20px);background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, transparent))}',
      '.antigravity-settings-card .dsh-agy-card > .dsh-agy-row{min-height:42px;padding:8px 10px;border-radius:0}',
      '.antigravity-settings-card .dsh-agy-card > .dsh-agy-list{padding:2px 0}',
      '.antigravity-settings-card .dsh-agy-card > .dsh-agy-list > .dsh-agy-row{min-height:38px;padding:6px 10px;border-radius:var(--dsw-radius-md, 12px)}',
      '.antigravity-settings-card .dsh-agy-card > * + *{border-top:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent))}',
      '.antigravity-settings-card .dsh-agy-options{margin:2px 4px 6px 10px;padding:4px;border-left:0;border-radius:var(--dsw-radius-md, 12px);background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent))}',
      '.antigravity-settings-card .dsh-agy-options .dsh-agy-option{min-height:32px;padding:0 10px;border-radius:var(--dsw-radius-sm, 8px)}',
      '.antigravity-settings-card .dsh-agy-options .dsh-agy-option[aria-checked=\"true\"]{background:var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 7%, transparent))}',
      '.dsh-agy-btn{box-sizing:border-box;display:inline-flex;align-items:center;justify-content:center;gap:5px;font:inherit;font-size:11px;line-height:18px;padding:1px 8px;border-radius:6px;white-space:nowrap;border:0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 16%, transparent));background:transparent;color:var(--dsw-alias-label-primary);outline:none;cursor:pointer;transition:background 120ms ease,border-color 120ms ease,box-shadow 120ms ease}',
      '.dsh-agy-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent))}',
      '.dsh-agy-btn:focus-visible{box-shadow:0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6))}',
      '.dsh-agy-btn:disabled{opacity:.45;cursor:default}',
      '.dsh-agy-btn-primary{background:var(--dsw-alias-button-primary-fill, #0f1115);border-color:transparent;color:var(--dsw-alias-label-primary-foreground, #fff);font-weight:500}',
      '.dsh-agy-btn-primary:hover:not(:disabled){background:var(--dsw-alias-button-primary-hover, #43454a);border-color:transparent}',
      '.dsh-agy-btn-danger{color:var(--dsw-alias-state-error-primary, #d9534f);border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary, #d9534f) 32%, transparent)}',
      '.dsh-agy-btn-danger:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover-danger, color-mix(in srgb, #d9534f 8%, transparent));border-color:color-mix(in srgb, var(--dsw-alias-state-error-primary, #d9534f) 55%, transparent)}',
      '.dsh-agy-input{box-sizing:border-box;font:inherit;font-size:12px;line-height:20px;min-width:0;padding:2px 8px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 18%, transparent));background:var(--dsw-alias-bg-layer-3, transparent);color:var(--dsw-alias-label-primary);outline:none;transition:border-color 120ms ease,box-shadow 120ms ease}',
      '.dsh-agy-input::placeholder{color:var(--dsw-alias-label-tertiary)}',
      '.dsh-agy-input:hover:not(:disabled){border-color:var(--dsw-alias-label-tertiary, color-mix(in srgb, currentColor 32%, transparent))}',
      '.dsh-agy-input:focus-visible{border-color:var(--dsw-alias-state-business-primary, #4176e6);box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 18%, transparent)}',
      '.dsh-agy-dot{display:inline-block;width:7px;height:7px;border-radius:999px;flex:0 0 auto}',
      '.dsh-agy-badge{display:inline-flex;align-items:center;gap:6px;padding:2px 9px;border-radius:999px;font-size:11px;line-height:18px;font-weight:500;white-space:nowrap;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-label-primary)}',
      '.dsh-agy-badge-system{padding:1px 7px;font-size:11px;background:color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 12%, transparent);color:var(--dsw-alias-state-business-primary, #4176e6)}',
      '.dsh-agy-badge-active{padding:1px 7px;font-size:11px;background:color-mix(in srgb, #2e9e6a 14%, transparent);color:#2e9e6a}',
      '.dsh-agy-badge-warn{padding:1px 7px;font-size:11px;background:color-mix(in srgb, #e0a800 16%, transparent);color:var(--dsw-alias-state-warn-primary, #b45309)}',
      '.dsh-agy-badge-danger{padding:1px 7px;font-size:11px;background:color-mix(in srgb, #d9534f 14%, transparent);color:#d9534f}',
      '.dsh-agy-account-card[data-agy-active=\"true\"]{border-color:color-mix(in srgb, #2e9e6a 42%, transparent)}',
      '.dsh-agy-win-toolbar{display:flex;flex-direction:column;gap:8px;padding:10px 12px;border-radius:12px;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent));border:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent))}',
      '.dsh-agy-win-toolbar-note{font-size:12px;line-height:17px;color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, currentColor));margin:0}',
      '.dsh-agy-win-toolbar-actions{display:flex;align-items:center;flex-wrap:wrap;gap:8px}',
      '.dsh-agy-import-box{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:12px;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent));border:0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 14%, transparent))}',
      '.dsh-agy-textarea{box-sizing:border-box;width:100%;min-height:76px;resize:vertical;font:inherit;font-size:12px;line-height:18px;padding:6px 8px;border-radius:6px;border:0.5px solid var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 18%, transparent));background:var(--dsw-alias-bg-layer-3, transparent);color:var(--dsw-alias-label-primary);outline:none}',
      '.dsh-agy-textarea:focus-visible{border-color:var(--dsw-alias-state-business-primary, #4176e6);box-shadow:0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 18%, transparent)}',
      '.dsh-agy-health-banner{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px 10px;padding:8px 10px;border-radius:10px;font-size:12px;line-height:17px;white-space:normal}',
      '.dsh-agy-health-banner-warn{background:color-mix(in srgb, #e0a800 11%, transparent);border:0.5px solid color-mix(in srgb, #e0a800 32%, transparent);color:var(--dsw-alias-state-warn-primary, #b45309)}',
      '.dsh-agy-health-banner-danger{background:color-mix(in srgb, #d9534f 11%, transparent);border:0.5px solid color-mix(in srgb, #d9534f 34%, transparent);color:#d9534f}',
      '.dsh-agy-health-banner-text{flex:1 1 220px;min-width:0}',
      '.dsh-agy-health-banner-actions{display:inline-flex;align-items:center;flex-wrap:wrap;gap:6px;flex:0 0 auto}',
      '.dsh-agy-health-link{display:inline-flex;align-items:center;padding:3px 9px;border-radius:6px;font-size:11px;line-height:18px;font-weight:500;text-decoration:none;border:0.5px solid currentColor;color:inherit;background:transparent}',
      '.dsh-agy-health-link:hover{background:color-mix(in srgb, currentColor 10%, transparent)}',
      '.dsh-agy-tier-history{display:flex;flex-direction:column;gap:4px;padding:8px 10px;border-radius:8px;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent));font-size:11.5px;color:var(--dsw-alias-label-secondary, currentColor)}',
      '.dsh-agy-tier-history-title{font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-agy-tier-history-items{display:flex;flex-wrap:wrap;gap:4px 8px;font-variant-numeric:tabular-nums}',
      '.dsh-agy-pill-alert{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;margin-left:2px;border-radius:999px;font-size:11px;line-height:16px;font-weight:500}',
      '.dsh-agy-pill-alert-warn{background:color-mix(in srgb, #e0a800 18%, transparent);color:var(--dsw-alias-state-warn-primary, #b45309)}',
      '.dsh-agy-pill-alert-danger{background:color-mix(in srgb, #d9534f 16%, transparent);color:#d9534f}',
      '.dsh-agy-popover-alert{margin-bottom:8px;padding:8px 10px;border-radius:8px;font-size:11.5px;line-height:16px;white-space:normal;display:flex;flex-direction:column;gap:6px}',
      '.dsh-agy-popover-alert-warn{background:color-mix(in srgb, #e0a800 10%, transparent);border:1px solid color-mix(in srgb, #e0a800 30%, transparent);color:var(--dsw-alias-state-warn-primary, #b45309)}',
      '.dsh-agy-popover-alert-danger{background:color-mix(in srgb, #d9534f 10%, transparent);border:1px solid color-mix(in srgb, #d9534f 32%, transparent);color:#d9534f}',
      '.dsh-agy-tier{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;line-height:18px;font-weight:500;letter-spacing:0.02em;white-space:nowrap;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 7%, transparent));color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary))}',
      '.dsh-agy-tier-ultra{background:color-mix(in srgb, #7c3aed 13%, transparent);color:#7c3aed}',
      '.dsh-agy-tier-pro{background:color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 13%, transparent);color:var(--dsw-alias-state-business-primary, #4176e6)}',
      '.dsh-agy-tier-enterprise{background:color-mix(in srgb, #0d9488 13%, transparent);color:#0d9488}',
      '.dsh-agy-sched{display:inline-flex;align-items:center;padding:1px 7px;border-radius:999px;font-size:11px;line-height:18px;font-weight:500;font-variant-numeric:tabular-nums;white-space:nowrap;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, currentColor))}',
      '.dsh-agy-modal{width:min(540px, calc(100vw - 32px)) !important;max-width:540px !important}',
      '.dsh-agy-editor-modal{display:flex;flex-direction:column;gap:14px;padding:4px 0;width:100%;min-width:0;box-sizing:border-box}',
      '.dsh-agy-grid2{display:grid;grid-template-columns:repeat(2, minmax(0, 1fr));gap:12px}',
      '.dsh-agy-stat-box{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:10px;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent));border:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent))}',
      '.dsh-agy-stat-label{font-size:12px;font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-agy-stat-hint{font-size:11px;line-height:15px;color:var(--dsw-alias-label-tertiary, currentColor);margin:0}',
      '.dsh-agy-stepper{display:inline-flex;align-items:center;gap:6px}',
      '.dsh-agy-step-btn{box-sizing:border-box;width:30px;height:30px;padding:0;border-radius:8px;border:0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 18%, transparent));background:var(--dsw-alias-bg-layer-3, transparent);color:var(--dsw-alias-label-primary);font:inherit;font-size:14px;cursor:pointer;display:inline-flex;align-items:center;justify-content:center}',
      '@media(hover:hover){.dsh-agy-step-btn:hover:not(:disabled){background:var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 6%, transparent))}}',
      '.dsh-agy-step-btn:disabled{opacity:.4;cursor:default}',
      '.dsh-agy-quota-note{font-size:11.5px;line-height:17px;color:var(--dsw-alias-label-tertiary, currentColor);padding:4px 4px 0;border-top:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent))}',
      '.dsh-agy-tag{display:inline-flex;align-items:center;padding:2px 8px;border-radius:999px;font-size:11px;line-height:18px;white-space:nowrap;font-variant-numeric:tabular-nums;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 5%, transparent));color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, currentColor))}',
      '.dsh-agy-chip{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;font-size:11px;line-height:18px;white-space:nowrap;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 5%, transparent));border:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent))}',
      '.dsh-agy-chip-label{font-weight:500;color:var(--dsw-alias-label-primary)}',
      '.dsh-agy-chip-pct{font-weight:500;font-variant-numeric:tabular-nums;color:var(--dsw-alias-label-primary)}',
      '.dsh-agy-chip-reset{color:var(--dsw-alias-label-tertiary);font-variant-numeric:tabular-nums}',
      '.dsh-agy-accounts{display:flex;flex-direction:column;gap:10px}',
      '.dsh-agy-accounts-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 2px}',
      '.dsh-agy-accounts-title{font-size:14px;font-weight:600;color:var(--dsw-alias-label-primary)}',
      '.dsh-agy-count{font-size:11px;padding:2px 9px;border-radius:999px;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-label-tertiary, currentColor);font-variant-numeric:tabular-nums}',
      '.dsh-agy-account-list{display:flex;flex-direction:column;gap:10px}',
      '.dsh-agy-account-card{display:flex;flex-direction:column;gap:10px;padding:12px 16px;border:0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 14%, transparent));border-radius:var(--dsw-radius-xl, 20px);background:var(--dsw-alias-settings-card-fill, var(--dsw-alias-bg-layer-2, transparent))}',
      '.dsh-agy-account-models{display:flex;flex-direction:column;gap:6px;padding-top:8px;border-top:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent))}',
      '.dsh-agy-account-models-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px;color:var(--dsw-alias-label-tertiary, currentColor)}',
      '.dsh-agy-account-models-chips{display:flex;flex-wrap:wrap;gap:5px}',
      '.dsh-agy-model-chip{display:inline-flex;align-items:center;padding:1px 8px;border-radius:999px;font-size:11px;line-height:18px;white-space:nowrap;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 5%, transparent));border:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 10%, transparent));color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-primary))}',
      '.dsh-agy-model-chip-disabled{opacity:0.55;text-decoration:line-through}',
      '.dsh-agy-account-head{display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:nowrap}',
      '.dsh-agy-account-identity{display:flex;align-items:center;gap:10px;min-width:0;flex:1 1 auto}',
      '.dsh-agy-avatar{display:inline-flex;align-items:center;justify-content:center;width:36px;height:36px;flex:0 0 36px;border-radius:var(--dsw-radius-md, 10px);background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 6%, transparent));color:var(--dsw-alias-state-business-primary, var(--dsw-alias-label-primary, currentColor))}',
      '.dsh-agy-account-meta{display:flex;flex-direction:column;gap:3px;min-width:0}',
      '.dsh-agy-account-line{display:flex;align-items:center;flex-wrap:wrap;gap:5px}',
      '.dsh-agy-account-title{font-size:14px;font-weight:500;color:var(--dsw-alias-label-primary);cursor:text;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:210px}',
      '.dsh-agy-account-sub{display:flex;align-items:center;flex-wrap:wrap;gap:4px 10px;font-size:12px;color:var(--dsw-alias-label-tertiary, currentColor)}',
      '.dsh-agy-account-email{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:240px}',
      '.dsh-agy-account-sessions{font-variant-numeric:tabular-nums}',
      '.dsh-agy-account-actions{display:flex;align-items:center;gap:5px;flex:0 0 auto}',
      '.dsh-agy-remove-confirm{display:inline-flex;align-items:center;gap:5px}',
      '.dsh-agy-btn[aria-pressed=\"true\"]{background:color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 10%, transparent);border-color:color-mix(in srgb, var(--dsw-alias-state-business-primary, #4176e6) 35%, transparent);color:var(--dsw-alias-state-business-primary, #4176e6);font-weight:500}',
      '.dsh-agy-quota-drawer{display:flex;flex-direction:column;gap:6px;padding:10px 12px;border-radius:12px;background:var(--dsw-alias-bg-module-platform, color-mix(in srgb, currentColor 4%, transparent));border:0.5px solid var(--dsw-alias-border-l2, color-mix(in srgb, currentColor 9%, transparent))}',
      '.dsh-agy-quota-drawer > .dsh-agy-row{min-height:32px;padding:2px 4px}',
      '.dsh-agy-quota-head{display:flex;align-items:center;justify-content:space-between;gap:8px;padding:0 4px 2px}',
      '.dsh-agy-quota-title{font-size:12px;font-weight:500;color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, currentColor))}',
      '.dsh-agy-degrade-pill{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;margin-left:2px;border-radius:999px;font-size:11px;line-height:16px;font-weight:500;background:color-mix(in srgb, #e0a800 16%, transparent);color:var(--dsw-alias-state-warn-primary, #b45309)}',
      '.dsh-agy-degrade-dot{display:inline-block;width:5px;height:5px;border-radius:999px;background:#e0a800;flex:0 0 auto}',
      '.dsh-agy-degrade-card{margin-top:9px;padding:8px 10px;border-radius:8px;background:color-mix(in srgb, #e0a800 9%, transparent);border:1px solid color-mix(in srgb, #e0a800 28%, transparent);display:flex;flex-direction:column;gap:6px;white-space:normal}',
      '.dsh-agy-healed-note{margin-top:9px;padding:6px 9px;border-radius:8px;font-size:11px;line-height:15px;white-space:normal;background:color-mix(in srgb, #2e9e6a 10%, transparent);color:var(--dsw-alias-label-secondary, currentColor)}',
      '.dsh-agy-degrade-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11.5px;line-height:16px}',
      '.dsh-agy-degrade-title{display:inline-flex;align-items:center;gap:5px;font-weight:500;color:var(--dsw-alias-state-warn-primary, #b45309)}',
      '.dsh-agy-degrade-tags{display:flex;flex-wrap:wrap;gap:4px}',
      '.dsh-agy-degrade-tag{display:inline-flex;align-items:center;padding:1px 6px;border-radius:5px;font-size:10.5px;line-height:15px;font-variant-numeric:tabular-nums;background:color-mix(in srgb, currentColor 6%, transparent);color:var(--dsw-alias-label-primary, inherit)}',
      '.dsh-agy-inline-row{display:flex;align-items:center;gap:8px}',
      '.dsh-agy-inline-row-wrap{display:flex;align-items:center;flex-wrap:wrap;gap:8px}',
      '.dsh-agy-inline-row > .dsh-agy-label,.dsh-agy-inline-row-wrap > .dsh-agy-label{flex:0 0 72px}',
      '.dsh-agy-number-input{width:64px;height:30px;text-align:center;padding:0 6px;font-variant-numeric:tabular-nums}',
      '.dsh-agy-usage{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:12px;color:var(--dsw-alias-label-tertiary, currentColor)}',
      '.dsh-agy-cooldowns{display:flex;flex-wrap:wrap;gap:4px 12px;font-size:12px;color:#e0a800;background:color-mix(in srgb, #e0a800 10%, transparent);padding:6px 10px;border-radius:8px}',
      '.dsh-agy-row-alert{color:#d9534f;font-size:12px;padding:4px 8px;background:color-mix(in srgb, #d9534f 10%, transparent);border-radius:6px;white-space:normal}',
      '.dsh-agy-row-notice{color:#2e9e6a;font-size:12px;padding:4px 8px;background:color-mix(in srgb, #2e9e6a 10%, transparent);border-radius:6px;white-space:normal}',
      '.dsh-agy-account-error{font-size:12px;color:#d9534f;padding:6px 10px;background:color-mix(in srgb, #d9534f 10%, transparent);border-radius:8px}',
      '.dsh-agy-error-text{color:#d9534f;font-size:12px;white-space:normal}',
      '.dsh-agy-ticket{display:flex;flex-direction:column;gap:8px;padding:12px;border-radius:12px;background:color-mix(in srgb, currentColor 5%, transparent);border:0.5px solid var(--dsw-alias-settings-card-stroke, color-mix(in srgb, currentColor 12%, transparent))}',
      '.dsh-agy-ticket-row{display:flex;align-items:flex-start;gap:6px;min-width:0}',
      '.dsh-agy-ticket-row > .dsh-agy-ticket-link,.dsh-agy-ticket-row > .dsh-agy-ticket-command{flex:1 1 auto;min-width:0}',
      '.dsh-agy-ticket-link{color:var(--dsw-alias-label-link, #2f6feb);font-size:13px;overflow-wrap:anywhere}',
      '.dsh-agy-ticket-command{font-size:12px;opacity:0.9;white-space:pre-wrap;overflow-wrap:anywhere;padding:6px 8px;background:color-mix(in srgb, currentColor 10%, transparent);border-radius:6px}',
      '.dsh-agy-copy{box-sizing:border-box;flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;width:24px;height:24px;margin-top:-2px;padding:0;border:0.5px solid var(--dsw-alias-border-l3, color-mix(in srgb, currentColor 16%, transparent));border-radius:6px;background:transparent;color:var(--dsw-alias-label-secondary, var(--dsw-alias-label-tertiary, currentColor));cursor:pointer;outline:none;transition:background 120ms ease,color 120ms ease,border-color 120ms ease}',
      '@media(hover:hover){.dsh-agy-copy:hover{background:var(--dsw-alias-interactive-bg-hover, color-mix(in srgb, currentColor 8%, transparent));border-color:var(--dsw-alias-border-l4, color-mix(in srgb, currentColor 24%, transparent));color:var(--dsw-alias-label-primary)}}',
      '.dsh-agy-copy:focus-visible{box-shadow:0 0 0 2px var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary, #4176e6))}',
      '.dsh-agy-copy[data-copied=\"true\"]{color:var(--dsw-alias-state-success-primary, #2e9e6a)}',
      '.dsh-agy-copy .dsh-agy-check{width:14px;height:14px}',
      '.dsh-agy-quota-loading{font-size:12px;opacity:0.68;padding:2px 4px}',
      '.dsh-agy-quota-error{font-size:12px;color:#d9534f;padding:2px 4px}',
      '.dsh-agy-stack-tight{justify-content:flex-end;gap:6px;flex-wrap:nowrap}',
      '.dsh-agy-btn-row{padding:4px 10px}',
      '.dsh-agy-btn-mini{height:24px;padding:0 8px}',
      '.dsh-agy-btn-dialog{height:34px;padding:0 14px}',
      '.dsh-agy-btn-dialog-start{height:34px;padding:0 12px;margin-right:auto}',
      '.dsh-agy-btn-settings{padding:3px 12px}',
      '.dsh-agy-pill-trigger{transition:background 160ms ease,opacity 160ms ease,transform 140ms cubic-bezier(.22,1,.36,1),box-shadow 160ms ease}',
      '@media(hover:hover){.dsh-agy-pill-trigger:hover{background:color-mix(in srgb,currentColor 9%,transparent)!important;opacity:1!important}}',
      '.dsh-agy-pill-trigger:active{transform:scale(.97)}',
      '.dsh-agy-pill-trigger:focus-visible{outline:none;box-shadow:0 0 0 2px var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f46e5))}',
      '.dsh-agy-pill-acc-chip{max-width:86px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;opacity:.8;padding-left:6px;margin-left:2px;border-left:1px solid color-mix(in srgb,currentColor 18%,transparent)}',
      '.agy-console-dialog{transform-origin:bottom right;animation:agy-pop-in 210ms cubic-bezier(.22,1,.36,1) both}',
      '@keyframes agy-pop-in{from{opacity:0;transform:translateY(6px) scale(.97)}to{opacity:1;transform:translateY(0) scale(1)}}',
      '.agy-console-panel-in{animation:agy-tab-in 190ms cubic-bezier(.22,1,.36,1) both}',
      '@keyframes agy-tab-in{from{opacity:0;transform:translateY(4px)}to{opacity:1;transform:translateY(0)}}',
      '.agy-console,.dsh-agy-usage-card{--aui-radius:10px;--aui-radius-sm:7px;--aui-radius-lg:14px;--aui-ease:cubic-bezier(.22,1,.36,1);--aui-accent:#5e5cff;--aui-ink:var(--dsw-alias-label-primary,#18191d);--aui-muted:var(--dsw-alias-label-secondary,#4c5360);--aui-placeholder:var(--dsw-alias-label-tertiary,#6b7485);--aui-surface:var(--dsw-alias-bg-layer-2,#ffffff);--aui-surface-elevated:#ffffff;--aui-tray:rgba(15,23,42,.055);--aui-subtle:rgba(15,23,42,.04);--aui-subtle-hover:rgba(15,23,42,.075);--aui-border:rgba(15,23,42,.10);--aui-border-strong:rgba(15,23,42,.20);--aui-rim:inset 0 1px 0 rgba(255,255,255,.85);--aui-pill-shadow:0 1px 2px rgba(15,23,42,.10),0 2px 6px -2px rgba(15,23,42,.08),0 0 0 .5px rgba(15,23,42,.08);--aui-primary:var(--dsw-alias-state-business-primary,#4f46e5);--aui-focus:var(--dsw-focus-ring-color,var(--dsw-alias-state-business-primary,#4f46e5));--aui-blue:#3b82f6;--aui-cyan:#06b6d4;--aui-teal:#14b8a6;--aui-green:#10b981;--aui-amber:#f59e0b;--aui-orange:#f97316;--aui-red:#ef4444;--aui-purple:#8b5cf6;--aui-pink:#ec4899;--aui-lilac:#a78bfa;--aui-text-success:#0f764f;--aui-bg-success:rgba(16,185,129,.12);--aui-bd-success:rgba(16,185,129,.26);--aui-text-warn:#9a5800;--aui-bg-warn:rgba(245,158,11,.13);--aui-bd-warn:rgba(245,158,11,.28);--aui-text-danger:#c4320a;--aui-bg-danger:rgba(239,68,68,.12);--aui-bd-danger:rgba(239,68,68,.28);--aui-text-live:#be185d;--aui-bg-live:rgba(236,72,153,.12);--aui-bd-live:rgba(236,72,153,.26);--aui-text-pro:#1d4ed8;--aui-bg-pro:rgba(59,130,246,.12);--aui-bd-pro:rgba(59,130,246,.24);--aui-text-ultra:#6d28d9;--aui-bg-ultra:rgba(139,92,246,.12);--aui-bd-ultra:rgba(139,92,246,.26);--aui-tip-bg:#16181f;--aui-tip-ink:#f4f6fa;--aui-tip-muted:#a3adc0;--aui-tip-bd:rgba(255,255,255,.12);--aui-hero-quota-ok:radial-gradient(120% 90% at 96% -10%,rgba(20,184,166,.12),transparent 58%),linear-gradient(180deg,rgba(15,23,42,.03),rgba(15,23,42,.015));--aui-hero-quota-mid:radial-gradient(120% 90% at 96% -10%,rgba(245,158,11,.14),transparent 58%),linear-gradient(180deg,rgba(245,158,11,.045),rgba(15,23,42,.015));--aui-hero-quota-low:radial-gradient(120% 90% at 96% -10%,rgba(239,68,68,.14),transparent 58%),linear-gradient(180deg,rgba(239,68,68,.045),rgba(15,23,42,.015));--aui-hero-usage:radial-gradient(130% 100% at 95% -15%,rgba(94,92,255,.11),transparent 60%),linear-gradient(180deg,rgba(94,92,255,.04),rgba(167,139,250,.02))}',
      ':where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .agy-console,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-usage-card{--aui-accent:#818cf8;--aui-ink:#f4f6fa;--aui-muted:#c4cbd8;--aui-placeholder:#949fb2;--aui-surface:#252831;--aui-surface-elevated:#323643;--aui-tray:rgba(0,0,0,.30);--aui-subtle:rgba(255,255,255,.05);--aui-subtle-hover:rgba(255,255,255,.085);--aui-border:rgba(255,255,255,.11);--aui-border-strong:rgba(255,255,255,.22);--aui-rim:inset 0 1px 0 rgba(255,255,255,.09);--aui-pill-shadow:inset 0 1px 0 rgba(255,255,255,.14),0 2px 6px rgba(0,0,0,.45),0 0 0 .5px rgba(255,255,255,.10);--aui-text-success:#6ee7b7;--aui-bg-success:rgba(52,211,153,.15);--aui-bd-success:rgba(110,231,183,.28);--aui-text-warn:#fcd34d;--aui-bg-warn:rgba(251,191,36,.15);--aui-bd-warn:rgba(252,211,77,.30);--aui-text-danger:#fda4af;--aui-bg-danger:rgba(251,113,133,.16);--aui-bd-danger:rgba(253,164,175,.30);--aui-text-live:#f9a8d4;--aui-bg-live:rgba(244,114,182,.16);--aui-bd-live:rgba(249,168,212,.30);--aui-text-pro:#93c5fd;--aui-bg-pro:rgba(96,165,250,.16);--aui-bd-pro:rgba(147,197,253,.28);--aui-text-ultra:#d8b4fe;--aui-bg-ultra:rgba(192,132,252,.16);--aui-bd-ultra:rgba(216,180,254,.30);--aui-tip-bg:#13151c;--aui-tip-ink:#f4f6fa;--aui-tip-muted:#a6b0c3;--aui-tip-bd:rgba(255,255,255,.16);--aui-hero-quota-ok:radial-gradient(120% 95% at 96% -12%,rgba(45,212,191,.16),transparent 62%),linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.02));--aui-hero-quota-mid:radial-gradient(120% 95% at 96% -12%,rgba(251,191,36,.17),transparent 62%),linear-gradient(180deg,rgba(251,191,36,.07),rgba(255,255,255,.02));--aui-hero-quota-low:radial-gradient(120% 95% at 96% -12%,rgba(251,113,133,.18),transparent 62%),linear-gradient(180deg,rgba(251,113,133,.07),rgba(255,255,255,.02));--aui-hero-usage:radial-gradient(135% 105% at 96% -18%,rgba(129,140,248,.19),transparent 62%),radial-gradient(90% 80% at 8% 110%,rgba(56,189,248,.10),transparent 58%),linear-gradient(180deg,rgba(255,255,255,.05),rgba(255,255,255,.02))}',
      ':where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .agy-console-dialog{box-shadow:inset 0 1px 0 rgba(255,255,255,.10),0 0 0 .5px rgba(255,255,255,.12),0 20px 50px -12px rgba(0,0,0,.72)!important}',
      ':where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-popover-alert-warn,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-pill-alert-warn,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-degrade-pill,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-degrade-title,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-health-banner-warn,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-badge-warn,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-cooldowns{color:#fcd34d}',
      ':where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-popover-alert-danger,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-pill-alert-danger,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-health-banner-danger,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-badge-danger,:where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-quota-error{color:#fda4af}',
      ':where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-tier-ultra{color:#d8b4fe;background:rgba(192,132,252,.16)}',
      ':where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-tier-pro{color:#93c5fd;background:rgba(96,165,250,.16)}',
      ':where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .dsh-agy-tier-enterprise{color:#5eead4;background:rgba(45,212,191,.15)}',
      '.agy-console{display:flex;flex-direction:column;gap:12px;min-width:0;white-space:normal;text-align:left;color:var(--aui-ink)}',
      '.agy-console *::selection{background:color-mix(in srgb,var(--aui-accent) 28%,transparent)}',
      '.agy-console-head{display:flex;align-items:center;gap:9px;min-width:0}',
      '.agy-console-heading{display:flex;flex-direction:column;gap:2px;min-width:0;flex:1 1 auto}',
      '.agy-console-title-row{display:flex;align-items:center;gap:6px;min-width:0}',
      '.agy-console-dot{flex:0 0 auto;width:7px;height:7px;border-radius:999px;background:var(--aui-teal);box-shadow:0 0 8px color-mix(in srgb,var(--aui-teal) 70%,transparent)}',
      '.agy-console-dot[data-tone="mid"]{background:var(--aui-amber);box-shadow:0 0 8px color-mix(in srgb,var(--aui-amber) 70%,transparent)}',
      '.agy-console-dot[data-tone="low"]{background:var(--aui-red);box-shadow:0 0 8px color-mix(in srgb,var(--aui-red) 75%,transparent)}',
      '.agy-console-dot[data-tone="usage"]{background:var(--aui-accent);box-shadow:0 0 8px color-mix(in srgb,var(--aui-accent) 75%,transparent)}',
      '.agy-console-title{font-size:13.5px;font-weight:650;line-height:18px;letter-spacing:-.015em;color:var(--aui-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.agy-console-sub{font-size:11px;line-height:15px;color:var(--aui-muted);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
      '.agy-console-body{display:flex;flex-direction:column;gap:11px;min-width:0}',
      '.agy-icon-btn{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:27px;height:27px;padding:0;border:.5px solid var(--aui-border);border-radius:8px;background:var(--aui-subtle);color:var(--aui-muted);font:inherit;cursor:pointer;transition:background 140ms ease,color 140ms ease,border-color 140ms ease,transform 140ms var(--aui-ease)}',
      '@media(hover:hover){.agy-icon-btn:hover:not(:disabled){background:var(--aui-subtle-hover);color:var(--aui-ink);border-color:var(--aui-border-strong)}}',
      '.agy-icon-btn:active:not(:disabled){transform:scale(.92)}',
      '.agy-icon-btn:disabled{opacity:.48;cursor:default}',
      '.agy-icon-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--aui-focus)}',
      '.agy-icon-btn[data-busy="true"]>svg{animation:agy-spin .85s linear infinite}',
      '@keyframes agy-spin{to{transform:rotate(360deg)}}',
      '.agy-seg{position:relative;display:inline-flex;align-items:stretch;box-sizing:border-box;padding:2.5px;border-radius:999px;background:var(--aui-tray);border:.5px solid var(--aui-border);box-shadow:inset 0 1px 2px rgba(0,0,0,.08);max-width:100%;flex:0 0 auto;overflow:hidden}',
      '.agy-seg-track{position:relative;display:flex;align-items:stretch;min-width:0}',
      '.agy-acc-select{position:relative;display:inline-flex;align-items:center;min-width:0;max-width:100%}',
      '.agy-acc-select-fill{flex:1 1 116px}',
      '.agy-acc-select-trigger{box-sizing:border-box;display:inline-flex;align-items:center;gap:6px;width:100%;min-width:0;max-width:100%;min-height:29px;padding:0 9px 0 10px;border-radius:999px;background:var(--aui-tray);border:.5px solid var(--aui-border);box-shadow:inset 0 1px 2px rgba(0,0,0,.08);color:var(--aui-ink);font:inherit;font-size:11.5px;font-weight:550;line-height:1;cursor:pointer;transition:background 140ms ease,border-color 140ms ease,color 140ms ease,box-shadow 140ms ease}',
      '.agy-acc-select-sm .agy-acc-select-trigger{min-height:27px;padding:0 8px 0 9px;font-size:11px}',
      '@media(hover:hover){.agy-acc-select-trigger:hover:not(:disabled){background:var(--aui-subtle-hover);border-color:var(--aui-border-strong)}}',
      '.agy-acc-select-trigger[aria-expanded="true"]{background:var(--aui-surface-elevated);border-color:var(--aui-border-strong);box-shadow:var(--aui-pill-shadow)}',
      '.agy-acc-select-trigger:disabled{opacity:.45;cursor:default}',
      '.agy-acc-select-trigger:focus-visible{outline:none;box-shadow:0 0 0 2px var(--aui-focus)}',
      '.agy-acc-select-icon{flex:0 0 auto;color:var(--aui-muted);display:inline-flex;align-items:center}',
      '.agy-acc-select-label{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;text-align:left}',
      '.agy-acc-select-count{flex:0 0 auto;padding:1px 5.5px;border-radius:999px;font-size:9.5px;font-weight:650;line-height:13px;font-variant-numeric:tabular-nums;background:var(--aui-subtle-hover);color:var(--aui-muted);border:.5px solid var(--aui-border)}',
      '.agy-acc-select-chev{flex:0 0 auto;width:11px;height:11px;color:var(--aui-muted);transition:transform 170ms var(--aui-ease),color 140ms ease}',
      '.agy-acc-select-trigger[aria-expanded="true"] .agy-acc-select-chev{transform:rotate(180deg);color:var(--aui-ink)}',
      '.agy-acc-select-menu{position:absolute;top:calc(100% + 6px);left:0;z-index:25;box-sizing:border-box;min-width:max(100%,236px);max-width:min(344px,calc(100vw - 40px));max-height:224px;overflow-y:auto;padding:4px;border-radius:12px;background:var(--dsw-alias-surface-overlay,var(--dsw-alias-bg-overlay,var(--aui-surface)));border:.5px solid var(--aui-border-strong);box-shadow:0 14px 36px -8px rgba(0,0,0,.36),var(--aui-rim);display:flex;flex-direction:column;gap:2px;scrollbar-width:thin;scrollbar-color:var(--aui-border-strong) transparent;animation:agy-tab-in 140ms var(--aui-ease) both}',
      '.agy-acc-select-right .agy-acc-select-menu{left:auto;right:0;width:min(344px,calc(100vw - 40px));min-width:240px}',
      ':where(body[data-ds-dark-theme],.dark,[data-theme="dark"]) .agy-acc-select-menu{box-shadow:inset 0 1px 0 rgba(255,255,255,.10),0 16px 40px -8px rgba(0,0,0,.68)}',
      '.agy-acc-select-opt{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:6.5px 8px;border-radius:8px;border:.5px solid transparent;background:transparent;color:var(--aui-ink);font:inherit;font-size:12px;line-height:1.35;text-align:left;cursor:pointer;transition:background 120ms ease,border-color 120ms ease}',
      '@media(hover:hover){.agy-acc-select-opt:hover{background:var(--aui-subtle-hover)}}',
      '.agy-acc-select-opt:focus-visible{outline:none;box-shadow:0 0 0 2px var(--aui-focus)}',
      '.agy-acc-select-opt[aria-selected="true"]{background:var(--aui-bg-success);border-color:var(--aui-bd-success);font-weight:600}',
      '.agy-acc-select-opt-left{display:inline-flex;align-items:center;gap:6px;min-width:0;flex:1 1 auto}',
      '.agy-acc-select-opt-dot{flex:0 0 auto;width:13px;text-align:center;font-size:11px;font-weight:700;color:var(--aui-text-success)}',
      '.agy-acc-select-opt-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;min-width:0}',
      '.agy-acc-select-opt-meta{display:inline-flex;align-items:center;gap:5px;flex:0 0 auto}',
      '.agy-acc-select-sep{height:1px;margin:2px 6px;background:var(--aui-border);flex:0 0 auto}',
      '.agy-seg-pill{position:absolute;top:0;bottom:0;left:0;right:100%;border-radius:999px;background:var(--aui-surface-elevated);box-shadow:var(--aui-pill-shadow);transition:left 310ms var(--aui-ease),right 310ms var(--aui-ease),transform 160ms var(--aui-ease),opacity 140ms ease;pointer-events:none;z-index:0}',
      '.agy-seg-pill[data-dir="right"]{transition-duration:340ms,210ms,160ms,140ms}',
      '.agy-seg-pill[data-dir="left"]{transition-duration:210ms,340ms,160ms,140ms}',
      '.agy-seg[data-pressed="true"] .agy-seg-pill{transform:scale(.965)}',
      '.agy-seg-btn{position:relative;z-index:1;box-sizing:border-box;flex:1 0 auto;min-height:24px;padding:0 10px;border:0;border-radius:999px;background:transparent;color:var(--aui-muted);font:inherit;font-size:11px;font-weight:500;line-height:1;white-space:nowrap;cursor:pointer;transition:color 160ms ease,opacity 160ms ease;display:inline-flex;align-items:center;justify-content:center;gap:4px}',
      '@media(hover:hover){.agy-seg-btn:hover:not(:disabled):not([aria-checked="true"]):not([aria-selected="true"]){color:var(--aui-ink)}}',
      '.agy-seg-btn[aria-checked="true"],.agy-seg-btn[aria-selected="true"]{color:var(--aui-ink);font-weight:600}',
      '.agy-seg-btn:disabled{opacity:.42;cursor:default}',
      '.agy-seg-btn:focus-visible{outline:none;box-shadow:0 0 0 2px var(--aui-focus)}',
      '.agy-seg-sm .agy-seg-btn{min-height:22px;padding:0 9px;font-size:11px}',
      '.agy-odo{display:inline-flex;align-items:baseline;font-variant-numeric:tabular-nums;line-height:1}',
      '.agy-odo-sr{position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0}',
      '.agy-odo-visual{display:inline-flex;align-items:baseline;overflow:hidden}',
      '.agy-odo-col{display:inline-block;height:1.06em;overflow:hidden;vertical-align:bottom;-webkit-mask-image:linear-gradient(transparent,#000 10%,#000 90%,transparent);mask-image:linear-gradient(transparent,#000 10%,#000 90%,transparent)}',
      '.agy-odo-strip{display:flex;flex-direction:column;transition:transform 580ms var(--aui-ease);will-change:transform}',
      '.agy-odo-digit{display:flex;align-items:center;justify-content:center;height:1.06em;line-height:1.06em}',
      '.agy-odo-char{display:inline-block;line-height:1.06em}',
      '.agy-meter{position:relative;display:flex;flex-direction:column;gap:10px;padding:13px 14px 13px;border-radius:var(--aui-radius-lg);background:var(--aui-hero-quota-ok);border:.5px solid var(--aui-border);box-shadow:var(--aui-rim);overflow:hidden}',
      '.agy-meter[data-tone="mid"]{background:var(--aui-hero-quota-mid);border-color:var(--aui-bd-warn)}',
      '.agy-meter[data-tone="low"]{background:var(--aui-hero-quota-low);border-color:var(--aui-bd-danger)}',
      '.agy-meter-top{display:flex;align-items:center;justify-content:space-between;gap:10px;min-width:0}',
      '.agy-meter-label{font-size:11.5px;font-weight:550;color:var(--aui-muted);white-space:nowrap}',
      '.agy-meter-reset{font-size:10.5px;line-height:15px;padding:1px 7px;border-radius:999px;background:var(--aui-subtle);border:.5px solid var(--aui-border);color:var(--aui-muted);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.agy-meter-main{display:flex;align-items:baseline;gap:7px;min-width:0}',
      '.agy-meter-value{font-size:32px;font-weight:680;line-height:1;letter-spacing:-.04em;font-variant-numeric:tabular-nums;color:var(--aui-ink)}',
      '.agy-meter-value[data-tone="low"]{color:var(--aui-text-danger)}',
      '.agy-meter-value[data-tone="mid"]{color:var(--aui-text-warn)}',
      '.agy-meter-unit{font-size:11.5px;font-weight:500;color:var(--aui-muted)}',
      '.agy-meter-note{display:inline-flex;align-items:center;gap:5px;margin-left:auto;padding:2px 8px;border-radius:999px;font-size:10px;line-height:15px;font-weight:600;letter-spacing:.01em;white-space:nowrap;border:.5px solid transparent}',
      '.agy-meter-note::before{content:"";width:5px;height:5px;border-radius:999px;background:currentColor;box-shadow:0 0 6px currentColor}',
      '.agy-meter-note[data-tone="ok"]{background:var(--aui-bg-success);color:var(--aui-text-success);border-color:var(--aui-bd-success)}',
      '.agy-meter-note[data-tone="mid"]{background:var(--aui-bg-warn);color:var(--aui-text-warn);border-color:var(--aui-bd-warn)}',
      '.agy-meter-note[data-tone="low"]{background:var(--aui-bg-danger);color:var(--aui-text-danger);border-color:var(--aui-bd-danger)}',
      '.agy-meter-bar{position:relative;display:flex;width:100%;height:10px;border-radius:999px;overflow:hidden;background:var(--aui-tray);box-shadow:inset 0 1px 2px rgba(0,0,0,.18)}',
      '.agy-meter-bar::before{content:"";position:absolute;inset:0;pointer-events:none;z-index:2;background:linear-gradient(90deg,transparent calc(25% - .5px),rgba(255,255,255,.14) 25%,transparent calc(25% + .5px),transparent calc(50% - .5px),rgba(255,255,255,.14) 50%,transparent calc(50% + .5px),transparent calc(75% - .5px),rgba(255,255,255,.14) 75%,transparent calc(75% + .5px))}',
      '.agy-meter-fill{position:relative;display:block;height:100%;border-radius:999px;transform-origin:left;animation:agy-fill 640ms var(--aui-ease) backwards;transition:width 480ms var(--aui-ease);overflow:hidden}',
      '.agy-meter-fill::after{content:"";position:absolute;inset:0;background:linear-gradient(90deg,transparent,rgba(255,255,255,.32) 50%,transparent);transform:translateX(-100%);animation:agy-bar-sweep 3.2s var(--aui-ease) infinite}',
      '@keyframes agy-bar-sweep{0%{transform:translateX(-100%)}45%,100%{transform:translateX(140%)}}',
      '@keyframes agy-fill{from{transform:scaleX(0);opacity:.5}to{transform:scaleX(1);opacity:1}}',
      '.agy-meter-fill[data-tone="ok"]{background:linear-gradient(90deg,#14b8a6,#38bdf8,#6366f1);box-shadow:0 0 12px rgba(56,189,248,.40)}',
      '.agy-meter-fill[data-tone="mid"]{background:linear-gradient(90deg,#f59e0b,#fcd34d);box-shadow:0 0 12px rgba(251,191,36,.38)}',
      '.agy-meter-fill[data-tone="low"]{background:linear-gradient(90deg,#f97316,#fb7185);box-shadow:0 0 12px rgba(251,113,133,.42)}',
      '.agy-meter-rows{display:flex;flex-direction:column;gap:3px}',
      '.agy-meter-row{display:grid;grid-template-columns:auto minmax(52px,1fr) auto auto;align-items:center;gap:10px;padding:6px 10px;border-radius:10px;line-height:17px;background:var(--aui-subtle);border:.5px solid transparent;transition:background 140ms ease,border-color 140ms ease}',
      '@media(hover:hover){.agy-meter-row:hover{background:var(--aui-subtle-hover);border-color:var(--aui-border)}}',
      '.agy-meter-row-label{font-size:11.5px;font-weight:500;color:var(--aui-muted);white-space:nowrap}',
      '.agy-meter-row-value{font-size:12px;font-weight:650;font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap;color:var(--aui-ink)}',
      '.agy-meter-row-reset{font-size:10.5px;color:var(--aui-placeholder);font-variant-numeric:tabular-nums;text-align:right;white-space:nowrap;min-width:54px}',
      '.agy-meter-row[data-bucket-disabled="true"] .agy-meter-row-label,.agy-meter-row[data-bucket-disabled="true"] .agy-meter-row-value{font-weight:500;color:var(--aui-placeholder)}',
      '.agy-meter-track{display:block;height:6px;border-radius:999px;background:var(--aui-tray);overflow:hidden;min-width:0;box-shadow:inset 0 1px 1.5px rgba(0,0,0,.14)}',
      '.agy-meter-track>span{display:block;height:100%;border-radius:999px;transform-origin:left;animation:agy-fill 620ms var(--aui-ease) backwards;transition:width 420ms var(--aui-ease)}',
      '.agy-meter-track[data-paused="true"]{background:repeating-linear-gradient(135deg,color-mix(in srgb,currentColor 11%,transparent) 0 3px,transparent 3px 6px);box-shadow:none}',
      '.dsh-agy-session-switcher{margin-top:2px;padding-top:10px;border-top:.5px solid var(--aui-border);display:flex;flex-direction:column;gap:7px;white-space:normal}',
      '.dsh-agy-session-switcher-head{display:flex;align-items:center;justify-content:space-between;gap:8px;font-size:11px}',
      '.dsh-agy-session-switcher-title{font-weight:600;color:var(--aui-muted)}',
      '.dsh-agy-session-unpin{border:none;background:transparent;padding:2px 6px;border-radius:6px;font:inherit;font-size:11px;font-weight:550;color:var(--aui-text-pro);cursor:pointer;transition:background 130ms ease,opacity 130ms ease}',
      '@media(hover:hover){.dsh-agy-session-unpin:hover{background:var(--aui-bg-pro)}}',
      '.dsh-agy-session-unpin:focus-visible{outline:none;box-shadow:0 0 0 2px var(--aui-focus)}',
      '.dsh-agy-session-acc-list{display:flex;flex-direction:column;gap:4px;max-height:204px;overflow-y:auto;padding-right:2px;scrollbar-width:thin;scrollbar-color:var(--aui-border-strong) transparent}',
      '.dsh-agy-session-acc-row{box-sizing:border-box;display:flex;align-items:center;justify-content:space-between;gap:8px;width:100%;padding:7px 9px;border-radius:10px;border:.5px solid var(--aui-border);background:var(--aui-subtle);color:var(--aui-ink);font:inherit;font-size:12px;line-height:1.35;text-align:left;cursor:pointer;transition:background 150ms ease,border-color 150ms ease,transform 140ms var(--aui-ease),box-shadow 150ms ease}',
      '@media(hover:hover){.dsh-agy-session-acc-row:hover:not(:disabled){background:var(--aui-subtle-hover);border-color:var(--aui-border-strong)}}',
      '.dsh-agy-session-acc-row:active:not(:disabled){transform:scale(.988)}',
      '.dsh-agy-session-acc-row:focus-visible{outline:none;box-shadow:0 0 0 2px var(--aui-focus)}',
      '.dsh-agy-session-acc-row[data-agy-pill-account-selected="true"]{background:var(--aui-bg-success);border-color:var(--aui-bd-success);box-shadow:var(--aui-rim);font-weight:550}',
      '.dsh-agy-session-acc-row:disabled{cursor:not-allowed;background:transparent}',
      '.dsh-agy-session-acc-row:disabled .dsh-agy-session-acc-name,.dsh-agy-session-acc-row:disabled .dsh-agy-session-acc-dot,.dsh-agy-session-acc-row:disabled .dsh-agy-session-tier{opacity:.52}',
      '.dsh-agy-session-acc-left{display:inline-flex;align-items:center;gap:7px;min-width:0;flex:1 1 auto}',
      '.dsh-agy-session-acc-dot{flex:0 0 auto;width:14px;text-align:center;font-size:11.5px;color:var(--aui-text-success);font-weight:700}',
      '.dsh-agy-session-acc-name{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--aui-ink)}',
      '.dsh-agy-session-acc-right{display:inline-flex;align-items:center;gap:6px;flex:0 0 auto;font-size:11.5px;font-variant-numeric:tabular-nums}',
      '.dsh-agy-session-tier{padding:1px 6px;border-radius:5px;font-size:10px;font-weight:650;letter-spacing:.03em;background:var(--aui-subtle-hover);color:var(--aui-muted);border:.5px solid var(--aui-border)}',
      '.dsh-agy-session-tier-ultra{color:var(--aui-text-ultra);background:var(--aui-bg-ultra);border-color:var(--aui-bd-ultra)}',
      '.dsh-agy-session-tier-pro{color:var(--aui-text-pro);background:var(--aui-bg-pro);border-color:var(--aui-bd-pro)}',
      '.dsh-agy-session-tier-enterprise{color:var(--aui-text-success);background:var(--aui-bg-success);border-color:var(--aui-bd-success)}',
      '.dsh-agy-acc-status-warn{color:var(--aui-text-warn);font-weight:600;font-size:11px}',
      '.dsh-agy-acc-status-danger{color:var(--aui-text-danger);font-weight:600;font-size:11px}',
      '.dsh-agy-acc-status-muted{color:var(--aui-placeholder);font-size:11px}',
      '.dsh-agy-acc-pct{color:var(--aui-ink);font-weight:600}',
      '.dsh-agy-acc-pct-low{color:var(--aui-text-danger);font-weight:650}',
      '.dsh-agy-usage-pill{display:flex;flex-direction:column;gap:11px;min-width:0}',
      '.dsh-agy-usage-pill-controls{display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap;min-width:0}',
      '.dsh-agy-u-hero{position:relative;display:flex;flex-direction:column;gap:7px;padding:13px 14px 12px;border-radius:var(--aui-radius-lg);background:var(--aui-hero-usage);border:.5px solid var(--aui-border);box-shadow:var(--aui-rim);overflow:hidden}',
      '.dsh-agy-u-hero-top{display:flex;align-items:center;justify-content:space-between;gap:8px;min-width:0}',
      '.dsh-agy-u-hero-label{display:inline-flex;align-items:center;gap:6px;font-size:10.5px;font-weight:600;letter-spacing:.05em;text-transform:uppercase;color:var(--aui-muted);white-space:nowrap}',
      '.dsh-agy-u-hero-main{display:flex;align-items:baseline;gap:9px;flex-wrap:wrap;min-width:0}',
      '.dsh-agy-u-hero-value{font-size:33px;font-weight:680;line-height:1;letter-spacing:-.04em;font-variant-numeric:tabular-nums;color:var(--aui-ink)}',
      '.dsh-agy-u-hover-pill{display:inline-flex;align-items:center;gap:5px;padding:2px 8px;border-radius:999px;background:var(--aui-subtle-hover);border:.5px solid var(--aui-border-strong);font-size:10.5px;font-weight:600;color:var(--aui-ink);font-variant-numeric:tabular-nums;animation:agy-tab-in 150ms var(--aui-ease) both}',
      '.dsh-agy-u-price{display:inline-flex;align-items:baseline;gap:2px;padding:2px 8.5px;border-radius:999px;font-size:11px;font-weight:650;font-variant-numeric:tabular-nums;background:var(--aui-bg-success);color:var(--aui-text-success);border:.5px solid var(--aui-bd-success);white-space:nowrap}',
      '.dsh-agy-u-hero-sub{display:flex;flex-wrap:wrap;align-items:center;gap:3px 10px;font-size:11px;line-height:16px;font-variant-numeric:tabular-nums;color:var(--aui-muted)}',
      '.dsh-agy-u-hero-sub b{font-weight:600;color:var(--aui-ink)}',
      '.dsh-agy-u-hit{display:inline-flex;align-items:center;gap:5px;font-weight:600;color:var(--aui-ink)}',
      '.dsh-agy-u-hit::before{content:"";width:6px;height:6px;border-radius:999px;background:var(--aui-teal);box-shadow:0 0 6px color-mix(in srgb,var(--aui-teal) 70%,transparent)}',
      '.dsh-agy-u-saved{color:var(--aui-text-success);font-weight:550}',
      '.dsh-agy-u-live{display:inline-flex;align-items:center;gap:5px;padding:1.5px 7.5px;border-radius:999px;background:var(--aui-bg-live);color:var(--aui-text-live);border:.5px solid var(--aui-bd-live);font-size:9.5px;font-weight:650;letter-spacing:.02em;white-space:nowrap}',
      '.dsh-agy-u-live::before{content:"";width:5px;height:5px;border-radius:999px;background:currentColor;box-shadow:0 0 6px currentColor;animation:agy-pulse 1.8s ease-in-out infinite}',
      '@keyframes agy-pulse{0%,100%{opacity:1;transform:scale(1)}50%{opacity:.4;transform:scale(.85)}}',
      '.dsh-agy-u-mix{display:flex;gap:2.5px;width:100%;height:7px;margin-top:2px;border-radius:999px;overflow:hidden;background:var(--aui-tray)}',
      '.dsh-agy-u-mix-seg{display:block;height:100%;min-width:3px;border-radius:999px;cursor:pointer;transform-origin:left;animation:agy-grow-x 560ms var(--aui-ease) backwards;transition:flex-grow 420ms var(--aui-ease),opacity 160ms ease,filter 160ms ease}',
      '.dsh-agy-u-mix-seg[data-dimmed="true"]{opacity:.24}',
      '.dsh-agy-u-mix-seg[data-active="true"]{filter:brightness(1.16)}',
      '.dsh-agy-usage-chart{position:relative;display:flex;flex-direction:column;min-width:0;padding:8px 2px 0}',
      '.dsh-agy-usage-peak{position:absolute;top:0;right:2px;font-size:9.5px;line-height:12px;font-variant-numeric:tabular-nums;color:var(--aui-placeholder);pointer-events:none}',
      '.dsh-agy-usage-bars{position:relative;display:flex;align-items:flex-end;gap:4px;height:72px;padding:0 1px}',
      '.dsh-agy-usage-chart-compact .dsh-agy-usage-bars{height:64px}',
      '.dsh-agy-usage-bars::before{content:"";position:absolute;left:0;right:0;top:50%;height:1px;border-top:1px dashed var(--aui-border);opacity:.65;pointer-events:none}',
      '.dsh-agy-usage-bars::after{content:"";position:absolute;left:0;right:0;bottom:0;height:1px;background:var(--aui-border-strong);pointer-events:none}',
      '.dsh-agy-usage-col{position:relative;display:flex;align-items:flex-end;justify-content:center;flex:1 1 0;min-width:0;height:100%;padding:0;border:0;border-radius:5px 5px 2px 2px;background:transparent;color:inherit;cursor:pointer;transition:background 130ms ease}',
      '@media(hover:hover){.dsh-agy-usage-col:hover{background:color-mix(in srgb,var(--aui-accent) 11%,transparent)}}',
      '.dsh-agy-usage-col:focus-visible{outline:none;box-shadow:0 0 0 2px var(--aui-focus);z-index:2}',
      '.dsh-agy-usage-col[data-agy-inspected="true"]{background:color-mix(in srgb,var(--aui-accent) 14%,transparent)}',
      '.dsh-agy-usage-col-out{opacity:.38}',
      '.dsh-agy-usage-stack{position:relative;display:flex;flex-direction:column-reverse;width:100%;min-width:0;border-radius:4px 4px 1px 1px;overflow:hidden;transform-origin:bottom;animation:agy-rise 560ms var(--aui-ease) backwards;transition:height 420ms var(--aui-ease)}',
      '@keyframes agy-rise{from{transform:scaleY(.04);opacity:.3}to{transform:scaleY(1);opacity:1}}',
      '.dsh-agy-usage-seg{display:block;width:100%;flex-basis:0;transition:flex-grow 420ms var(--aui-ease),opacity 160ms ease,filter 160ms ease}',
      '.dsh-agy-usage-seg[data-dimmed="true"]{opacity:.2}',
      '.dsh-agy-usage-seg[data-active="true"]{filter:brightness(1.18)}',
      '.dsh-agy-usage-stack::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(180deg,rgba(255,255,255,.28),rgba(255,255,255,.04) 50%,rgba(0,0,0,.08))}',
      '.dsh-agy-usage-seg+.dsh-agy-usage-seg{border-top:.5px solid color-mix(in srgb,var(--aui-surface) 55%,transparent)}',
      '.dsh-agy-usage-col-live .dsh-agy-usage-stack{box-shadow:0 0 0 1px color-mix(in srgb,var(--aui-accent) 55%,transparent),0 4px 16px color-mix(in srgb,var(--aui-accent) 40%,transparent)}',
      '.dsh-agy-usage-col-live .dsh-agy-usage-seg{background:linear-gradient(180deg,#818cf8,#5e5cff)!important}',
      '.dsh-agy-usage-sheen{position:absolute;inset:0;border-radius:inherit;pointer-events:none;background:linear-gradient(180deg,transparent,rgba(255,255,255,.52),transparent);transform:translateY(-100%);animation:agy-sheen 2.6s var(--aui-ease) infinite}',
      '@keyframes agy-sheen{0%{transform:translateY(-100%)}55%,100%{transform:translateY(100%)}}',
      '.dsh-agy-usage-labels{display:flex;justify-content:space-between;gap:4px;margin-top:6px;min-width:0}',
      '.dsh-agy-usage-day-label{flex:0 0 auto;font-size:10px;line-height:14px;color:var(--aui-placeholder);font-variant-numeric:tabular-nums;white-space:nowrap}',
      '.dsh-agy-usage-day-label-today{color:var(--aui-ink);font-weight:650}',
      '.dsh-agy-usage-tip{position:absolute;left:50%;bottom:calc(100% + 8px);transform:translate(-50%,5px) scale(.97);z-index:8;box-sizing:border-box;min-width:154px;max-width:244px;padding:8px 10px;border-radius:11px;background:var(--aui-tip-bg);color:var(--aui-tip-ink);border:1px solid var(--aui-tip-bd);box-shadow:0 12px 32px -6px rgba(0,0,0,.48);font-size:11px;line-height:16px;white-space:normal;text-align:left;opacity:0;pointer-events:none;transition:opacity 150ms ease,transform 170ms var(--aui-ease)}',
      '.dsh-agy-usage-col:hover .dsh-agy-usage-tip,.dsh-agy-usage-col:focus-visible .dsh-agy-usage-tip{opacity:1;transform:translate(-50%,0) scale(1)}',
      '.dsh-agy-usage-col-first .dsh-agy-usage-tip{left:0;transform:translate(0,5px) scale(.97)}',
      '.dsh-agy-usage-col-first:hover .dsh-agy-usage-tip,.dsh-agy-usage-col-first:focus-visible .dsh-agy-usage-tip{transform:translate(0,0) scale(1)}',
      '.dsh-agy-usage-col-last .dsh-agy-usage-tip{left:auto;right:0;transform:translate(0,5px) scale(.97)}',
      '.dsh-agy-usage-col-last:hover .dsh-agy-usage-tip,.dsh-agy-usage-col-last:focus-visible .dsh-agy-usage-tip{transform:translate(0,0) scale(1)}',
      '.dsh-agy-usage-tip-title{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-weight:650;margin-bottom:5px;padding-bottom:4px;border-bottom:.5px solid rgba(255,255,255,.12);font-variant-numeric:tabular-nums}',
      '.dsh-agy-usage-tip-row{display:flex;align-items:center;gap:6px;padding:1px 0}',
      '.dsh-agy-usage-tip-name{flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:var(--aui-tip-muted)}',
      '.dsh-agy-usage-tip-val{font-variant-numeric:tabular-nums;font-weight:600;color:var(--aui-tip-ink)}',
      '.dsh-agy-usage-tip-pct{color:var(--aui-tip-muted);font-variant-numeric:tabular-nums;min-width:30px;text-align:right;font-size:10px}',
      '.dsh-agy-usage-dot{display:inline-block;flex:0 0 auto;width:7.5px;height:7.5px;border-radius:999px;box-shadow:0 0 0 1.5px color-mix(in srgb,currentColor 8%,transparent)}',
      '.dsh-agy-u-reader{display:flex;align-items:center;gap:8px;margin-top:8px;padding:6px 9px;border-radius:10px;background:var(--aui-subtle);border:.5px solid var(--aui-border);min-width:0}',
      '.dsh-agy-u-readout{flex:1 1 auto;min-width:0;font-size:11px;line-height:15px;color:var(--aui-muted);font-variant-numeric:tabular-nums;white-space:normal;overflow-wrap:anywhere}',
      '.dsh-agy-u-readout b{font-weight:650;color:var(--aui-ink)}',
      '.dsh-agy-u-segment-values{display:flex;flex-wrap:wrap;gap:2px 9px;margin-top:2px;font-size:10.5px;line-height:14px;color:var(--aui-muted)}',
      '.dsh-agy-u-step{flex:0 0 auto;display:inline-flex;align-items:center;justify-content:center;box-sizing:border-box;width:24px;height:24px;padding:0;border:.5px solid var(--aui-border);border-radius:7px;background:var(--aui-surface);color:var(--aui-muted);font:inherit;font-size:13px;line-height:1;cursor:pointer;transition:background 120ms ease,color 120ms ease,border-color 120ms ease,transform 120ms var(--aui-ease),opacity 120ms ease}',
      '@media(hover:hover){.dsh-agy-u-step:hover:not(:disabled){background:var(--aui-subtle-hover);border-color:var(--aui-border-strong);color:var(--aui-ink)}}',
      '.dsh-agy-u-step:active:not(:disabled){transform:scale(.92)}',
      '.dsh-agy-u-step:disabled{opacity:.3;cursor:default}',
      '.dsh-agy-u-step:focus-visible{outline:none;box-shadow:0 0 0 2px var(--aui-focus)}',
      '.dsh-agy-usage-models{display:flex;flex-direction:column;min-width:0}',
      '.dsh-agy-usage-models-compact{max-height:none;margin-top:0}',
      '.dsh-agy-usage-model{min-width:0;border-top:.5px solid var(--aui-border);transition:opacity 170ms ease}',
      '.dsh-agy-usage-model:first-child{border-top:0}',
      '.dsh-agy-usage-model[data-dimmed="true"]{opacity:.42}',
      '.dsh-agy-usage-models:hover .dsh-agy-usage-model:not(:hover):not([data-active="true"]){opacity:.52}',
      '.dsh-agy-usage-model-head{box-sizing:border-box;display:flex;align-items:center;gap:7px;width:100%;min-height:31px;padding:5px 6px;border:0;border-radius:9px;background:transparent;color:inherit;font:inherit;font-size:12px;line-height:17px;text-align:left;cursor:pointer;transition:background 130ms ease,transform 140ms var(--aui-ease)}',
      '@media(hover:hover){.dsh-agy-usage-model-head:hover,.dsh-agy-usage-model[data-active="true"] .dsh-agy-usage-model-head{background:var(--aui-subtle-hover)}}',
      '.dsh-agy-usage-model-head:active{transform:scale(.99)}',
      '.dsh-agy-usage-model-head:focus-visible{outline:none;box-shadow:0 0 0 2px var(--aui-focus)}',
      '.dsh-agy-usage-model-rank{flex:0 0 auto;min-width:13px;text-align:right;font-size:10px;font-weight:600;font-variant-numeric:tabular-nums;color:var(--aui-placeholder)}',
      '.dsh-agy-usage-model-name{flex:0 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:550;color:var(--aui-ink)}',
      '.dsh-agy-usage-model-share{flex:1 1 28px;min-width:28px;height:4px;border-radius:999px;background:var(--aui-tray);overflow:hidden}',
      '.dsh-agy-usage-share-fill{display:block;height:100%;border-radius:999px;transform-origin:left;animation:agy-grow-x 560ms var(--aui-ease) backwards;transition:width 420ms var(--aui-ease)}',
      '@keyframes agy-grow-x{from{transform:scaleX(0)}to{transform:scaleX(1)}}',
      '.dsh-agy-usage-model-pct{flex:0 0 auto;min-width:32px;text-align:right;font-size:10.5px;font-variant-numeric:tabular-nums;color:var(--aui-muted)}',
      '.dsh-agy-usage-model-tokens{flex:0 0 auto;min-width:52px;text-align:right;font-variant-numeric:tabular-nums;font-weight:650;color:var(--aui-ink)}',
      '.dsh-agy-usage-model-usd{flex:0 0 auto;min-width:56px;text-align:right;font-variant-numeric:tabular-nums;color:var(--aui-muted);font-size:11px}',
      '.dsh-agy-usage-model .dsh-agy-chevron{width:11px;height:11px;opacity:.55;flex:0 0 auto;transition:transform 200ms var(--aui-ease),opacity 140ms ease}',
      '.dsh-agy-usage-model-open .dsh-agy-chevron{opacity:.9}',
      '.dsh-agy-usage-detail{display:grid;grid-template-rows:0fr;opacity:0;transition:grid-template-rows 240ms var(--aui-ease),opacity 200ms ease}',
      '.dsh-agy-usage-model-open .dsh-agy-usage-detail{grid-template-rows:1fr;opacity:1}',
      '.dsh-agy-usage-detail-inner{min-height:0;overflow:hidden;padding:0 4px}',
      '.dsh-agy-usage-kv{display:flex;flex-wrap:wrap;gap:3px 12px;padding:3px 4px 7px;font-size:11px;line-height:15px;color:var(--aui-muted)}',
      '.dsh-agy-usage-kv b{color:var(--aui-ink);font-weight:650;font-variant-numeric:tabular-nums;margin-left:4px}',
      '.dsh-agy-usage-detail-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:6px;padding:2px 4px 9px}',
      '.dsh-agy-usage-detail-cell{display:flex;flex-direction:column;gap:2px;padding:7px 9px;border-radius:10px;background:var(--aui-subtle);border:.5px solid var(--aui-border)}',
      '.dsh-agy-usage-detail-label{font-size:10.5px;line-height:13px;color:var(--aui-muted)}',
      '.dsh-agy-usage-detail-value{font-size:13px;font-weight:650;font-variant-numeric:tabular-nums;color:var(--aui-ink)}',
      '.dsh-agy-usage-detail-pct{font-size:10px;line-height:13px;color:var(--aui-placeholder);font-variant-numeric:tabular-nums}',
      '.dsh-agy-usage-empty{padding:16px 4px;font-size:12px;color:var(--aui-muted);text-align:center}',
      '.dsh-agy-usage-card{display:flex;flex-direction:column;gap:14px;padding:16px 17px;border:.5px solid var(--dsw-alias-settings-card-stroke,var(--aui-border));border-radius:18px;background:var(--dsw-alias-settings-card-fill,var(--dsw-alias-bg-layer-2,transparent))}',
      '.dsh-agy-usage-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px}',
      '.dsh-agy-usage-title{font-size:15px;font-weight:650;letter-spacing:-.015em;color:var(--aui-ink)}',
      '.dsh-agy-usage-subtitle{font-size:11.5px;line-height:16px;color:var(--aui-muted);margin-top:2px}',
      '.dsh-agy-usage-controls{display:flex;align-items:center;flex-wrap:wrap;gap:8px 9px}',
      '.dsh-agy-usage-range-label{font-size:11.5px;color:var(--aui-muted);font-variant-numeric:tabular-nums}',
      '.dsh-agy-usage-toggle{display:inline-flex;align-items:center;gap:6px;font-size:11.5px;color:var(--aui-muted);cursor:pointer;user-select:none}',
      '.dsh-agy-usage-toggle input{margin:0;accent-color:var(--aui-primary);cursor:pointer}',
      '.dsh-agy-kpi-grid{display:grid;grid-template-columns:repeat(4,minmax(0,1fr));gap:10px}',
      '@media (max-width:620px){.dsh-agy-kpi-grid{grid-template-columns:repeat(2,minmax(0,1fr))}}',
      '.dsh-agy-kpi{position:relative;display:flex;flex-direction:column;gap:3px;padding:11px 13px 11px 15px;border-radius:14px;background:var(--aui-subtle);border:.5px solid var(--aui-border);box-shadow:var(--aui-rim);overflow:hidden;transition:border-color 140ms ease}',
      '@media(hover:hover){.dsh-agy-kpi:hover{border-color:var(--aui-border-strong)}}',
      '.dsh-agy-kpi-accent{position:absolute;left:0;top:10px;bottom:10px;width:3px;border-radius:999px}',
      '.dsh-agy-kpi-label{font-size:11px;line-height:15px;color:var(--aui-muted)}',
      '.dsh-agy-kpi-value{font-size:24px;font-weight:650;line-height:1.05;letter-spacing:-.03em;font-variant-numeric:tabular-nums;color:var(--aui-ink)}',
      '.dsh-agy-kpi-sub{display:flex;flex-wrap:wrap;gap:2px 8px;font-size:10.5px;line-height:14px;color:var(--aui-placeholder);font-variant-numeric:tabular-nums}',
      '.dsh-agy-kpi-sub b{color:var(--aui-muted);font-weight:600}',
      '.dsh-agy-usage-chart-block{display:flex;flex-direction:column;gap:2px;padding:12px 14px 10px;border-radius:16px;background:var(--aui-subtle);border:.5px solid var(--aui-border)}',
      '.dsh-agy-usage-chart-head{display:flex;align-items:center;justify-content:space-between;gap:10px;font-size:11.5px;color:var(--aui-muted);margin-bottom:10px}',
      '.dsh-agy-usage-chart-head b{font-variant-numeric:tabular-nums;color:var(--aui-ink)}',
      '.dsh-agy-usage-models-block{display:flex;flex-direction:column;padding:6px 10px 8px;border-radius:16px;background:var(--aui-subtle);border:.5px solid var(--aui-border)}',
      '.dsh-agy-usage-models-title{font-size:11.5px;font-weight:600;color:var(--aui-muted);padding:7px 4px 3px}',
      '.dsh-agy-usage-models-block .dsh-agy-usage-models{max-height:none}',
      '.dsh-agy-usage-legend{display:flex;flex-wrap:wrap;gap:4px 12px;margin-top:10px;min-width:0}',
      '.dsh-agy-usage-legend-item{display:inline-flex;align-items:center;gap:5px;font-size:11px;line-height:15px;color:var(--aui-muted);white-space:nowrap;max-width:100%;overflow:hidden;text-overflow:ellipsis}',
      '.dsh-agy-usage-foot{font-size:11px;line-height:15px;color:var(--aui-placeholder)}',
      '@media(pointer:coarse){.agy-seg-btn{min-height:32px;padding:0 12px}.agy-icon-btn,.dsh-agy-u-step{width:32px;height:32px}.dsh-agy-usage-model-head{min-height:38px}}',
      '@media(prefers-reduced-motion:reduce){.agy-console-dialog,.agy-console-panel-in,.agy-acc-select-menu,.agy-meter-fill,.agy-meter-fill::after,.agy-meter-track>span,.dsh-agy-usage-stack,.dsh-agy-usage-share-fill,.dsh-agy-u-mix-seg,.dsh-agy-usage-sheen,.dsh-agy-u-live::before,.agy-icon-btn[data-busy="true"]>svg{animation:none!important}.agy-seg-pill,.agy-odo-strip,.agy-acc-select-trigger,.agy-acc-select-chev,.agy-acc-select-opt,.agy-meter-fill,.agy-meter-track>span,.dsh-agy-usage-stack,.dsh-agy-usage-seg,.dsh-agy-u-mix-seg,.dsh-agy-usage-share-fill,.dsh-agy-usage-detail,.dsh-agy-usage-tip,.agy-seg-btn,.agy-icon-btn,.dsh-agy-u-step,.dsh-agy-usage-model,.dsh-agy-session-acc-row,.dsh-agy-pill-trigger{transition:none!important}}',
    ].join('\n') + '\n' + MS.CSS
    const STYLE_ID = 'antigravity-acp-rows-style'
    function ensureStyles() {
      const doc = typeof document === 'undefined' ? undefined : document
      if (!doc || !doc.createElement || !doc.head || !doc.head.appendChild) return
      const existing = doc.getElementById ? doc.getElementById(STYLE_ID) : null
      if (existing) {
        existing.textContent = ROW_CSS
        return
      }
      const style = doc.createElement('style')
      style.id = STYLE_ID
      style.textContent = ROW_CSS
      doc.head.appendChild(style)
    }

    const chevron = (open) => h('svg', {
      className: 'dsh-agy-chevron',
      viewBox: '0 0 24 24',
      fill: 'none',
      'aria-hidden': 'true',
      style: open ? { transform: 'rotate(90deg)' } : undefined,
    }, h('path', {
      d: 'M9 6l6 6-6 6', stroke: 'currentColor', 'stroke-width': 2,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    const checkMark = () => h('span', { className: 'dsh-agy-check', 'aria-hidden': 'true' },
      h('svg', { viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none' },
        h('path', {
          d: 'M5 13l4 4L19 7', stroke: 'currentColor', 'stroke-width': 2,
          'stroke-linecap': 'round', 'stroke-linejoin': 'round',
        })))

    /** Semantic dot color for the provider status badge. */
    const stateDotColor = (state) => ({
      ready: '#2e9e6a',
      starting: '#e0a800',
      error: '#d9534f',
      idle: 'var(--dsw-alias-label-tertiary, currentColor)',
    }[state] || 'var(--dsw-alias-label-tertiary, currentColor)')

    // Text-free decorative glyphs. `aria-hidden` keeps them out of the
    // accessibility tree and, importantly, out of any textOf() reading.
    const refreshIcon = () => h('svg', {
      viewBox: '0 0 24 24', width: 13, height: 13, fill: 'none',
      'aria-hidden': 'true', style: { flexShrink: 0 },
    }, h('path', {
      d: 'M20 11a8 8 0 1 0-2.4 5.7M20 5v6h-6',
      stroke: 'currentColor', 'stroke-width': 2,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    const accountGlyph = (system) => h('svg', {
      viewBox: '0 0 24 24', width: 20, height: 20, fill: 'none', 'aria-hidden': 'true',
    }, h('path', {
      d: system
        ? 'M3 5.5h18v11H3zM8 20h8M12 16.5V20M7 9.5l2 2-2 2M12 13.5h4'
        : 'M12 4.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7zM5 20c0-3.6 3.1-6 7-6s7 2.4 7 6',
      stroke: 'currentColor', 'stroke-width': 1.7,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    /**
     * A glyph mark whose explanation opens in DSH's tooltip bubble, so row text
     * stays the label and value. A native `title` cannot carry this: the desktop
     * shell is Electron on macOS, where Chromium's title tooltips are unreliable
     * (often never painted), so hovering the mark showed nothing at all.
     */
    const Hint = (props) => {
      const glyph = h('svg', { viewBox: '0 0 16 16', width: 13, height: 13, fill: 'none', 'aria-hidden': 'true' },
        h('circle', { cx: 8, cy: 8, r: 6.25, stroke: 'currentColor', 'stroke-width': 1.2 }),
        h('path', {
          d: 'M8 11.3v.15M6.55 6.35a1.45 1.45 0 1 1 2.15 1.25c-.45.3-.7.6-.7 1.15V9.1',
          stroke: 'currentColor', 'stroke-width': 1.2, 'stroke-linecap': 'round',
        }))
      // The mark sits inside the row's button: clicking it pins the explanation
      // instead of expanding the choice list underneath it.
      const mark = h('span', { className: 'dsh-agy-hint', onClick: (event) => { event.stopPropagation() } }, glyph)
      // Older primitives without Tooltip keep a native title as the fallback.
      if (Tooltip === undefined) return h('span', { className: 'dsh-agy-hint', title: props.text }, glyph)
      return h(Tooltip, {
        label: props.text,
        side: 'top',
        delayMs: 120,
        portal: true,
        maxWidth: 340,
        openOnClick: true,
      }, mark)
    }

    /**
     * One setting as a row: label on the left, the current value and a chevron
     * on the right, and the available values as a check-marked list that opens
     * inline. The composer menu needs `menuitem`/`menuitemradio` roles so DSH's
     * arrow-key routing reaches the rows; a Settings section uses plain buttons.
     */
    function ChoiceRow(props) {
      // Controlled when the parent passes `open` (mutually-exclusive accordion);
      // otherwise keep the historical self-managed state for standalone uses.
      const [innerOpen, setInnerOpen] = React.useState(false)
      const isControlled = typeof props.open === 'boolean'
      const isOpen = isControlled ? props.open : innerOpen
      const toggle = (next) => {
        if (isControlled) {
          if (typeof props.onToggle === 'function') props.onToggle(next)
        } else {
          setInnerOpen(next)
        }
      }
      const current = props.options.find((option) => option.value === props.value)
      const menu = props.menu === true
      return h('div', { className: 'dsh-agy-list' },
        h('button', {
          type: 'button',
          ref: props.buttonRef || undefined,
          ...(menu ? { role: 'menuitem' } : {}),
          'aria-expanded': isOpen,
          'aria-label': `${props.label} ${current ? current.label : ''}`.trim(),
          // The hover bubble is not reachable from the keyboard, so the row
          // itself carries the same explanation as its accessible description.
          'aria-description': props.hint || undefined,
          disabled: props.disabled,
          'data-interactive': 'true',
          className: 'dsh-agy-row',
          onClick: () => { if (!props.disabled) toggle(!isOpen) },
        },
          h('span', { className: 'dsh-agy-label' }, props.label, props.hint ? h(Hint, { text: props.hint }) : null),
          h('span', { className: 'dsh-agy-value' }, current ? current.label : '—'),
          chevron(isOpen)),
        isOpen ? h('div', { className: 'dsh-agy-options' },
          ...props.options.map((option) => h('button', {
            key: String(option.value),
            type: 'button',
            ...(menu ? { role: 'menuitemradio' } : {}),
            'aria-checked': option.value === props.value,
            disabled: props.disabled,
            className: 'dsh-agy-row dsh-agy-option',
            onClick: () => {
              if (props.disabled) return
              toggle(false)
              props.onChange(option.value)
            },
          },
            h('span', { className: 'dsh-agy-label' }, option.label),
            h('span', { className: 'dsh-agy-value' }, option.value === props.value ? checkMark() : null)))) : null)
    }

    /**
     * A read-only row: same geometry as {@link ChoiceRow} without hover, focus,
     * chevron, or expansion.
     */
    function InfoRow(props) {
      return h('div', { className: 'dsh-agy-row' },
        h('span', { className: 'dsh-agy-label' }, props.label),
        h('span', { className: 'dsh-agy-value' }, props.children ?? props.value))
    }

    /** Longest remark the settings card accepts. Matches `MAX_ACCOUNT_REMARK`. */
    const REMARK_LIMIT = 64
    /** Pending marker for the add row, which has no account key of its own yet. */
    const ADD_PENDING = '__draft__'
    /** Pending marker for the "use this Mac's login" row, which owns no key yet either. */
    const USE_SYSTEM_PENDING = '__system__'
    const SNAPSHOT_PENDING = '__snapshot__'
    const IMPORT_PENDING = '__import__'
    const WARMUP_ALL_PENDING = '__warmup_all__'
    const DEFAULT_TOS_APPEAL_URL = 'https://forms.gle/hGzM9MEUv2azZsrb9'

    const weeklyWarmupGroupLabel = (group) => ({
      gemini: 'Gemini',
      argon: 'Argon',
      claude: 'Claude / GPT',
    }[group] || String(group || ''))

    const formatWarmupOutcome = (summary) => {
      if (!summary || typeof summary !== 'object') {
        return { isError: false, text: t('Warmup completed', '预热已完成') }
      }
      const warmed = Number(summary.warmed) || 0
      const skipped = Number(summary.skipped) || 0
      const failed = Number(summary.failed) || 0
      const items = Array.isArray(summary.items) ? summary.items : []
      if (warmed > 0 && failed === 0) {
        return {
          isError: false,
          text: skipped > 0
            ? t(`Warmed ${warmed} weekly bucket(s), skipped ${skipped}.`, `已预热 ${warmed} 个周配额组，跳过 ${skipped} 个。`)
            : t(`Warmed ${warmed} weekly bucket(s). 7-day countdown started.`, `已预热 ${warmed} 个周配额组，7 天倒计时已启动。`),
        }
      }
      if (warmed > 0 && failed > 0) {
        return {
          isError: true,
          text: t(`Warmed ${warmed} bucket(s), ${failed} failed.`, `已预热 ${warmed} 个配额组，${failed} 个失败。`),
        }
      }
      if (failed > 0) {
        const firstErr = items.find((i) => i && i.status === 'failed' && typeof i.error === 'string' && i.error.length > 0)?.error
        const detail = firstErr ? `: ${firstErr}` : ''
        return {
          isError: true,
          text: t(`Warmup failed (${failed})${detail}`, `预热失败（${failed}）${detail}`),
        }
      }
      const reasons = new Set(items.map((i) => (i && typeof i.reason === 'string' ? i.reason : '')).filter(Boolean))
      if (reasons.has('cli-only-quota')) {
        return { isError: false, text: t('Direct warmup is skipped while Pure agy CLI (zero OAuth extract) mode is enabled.', '当前处于纯 agy 进程（零 OAuth 提取）模式，已跳过直连预热。') }
      }
      if (reasons.has('verification-required')) {
        return { isError: true, text: t('Account requires Google verification before warmup.', '该账号需要先完成 Google 验证后再预热。') }
      }
      if (reasons.has('tos-suspended')) {
        return { isError: true, text: t('Account is suspended for ToS violation.', '该账号因服务条款（ToS）被停用，无法预热。') }
      }
      if (reasons.has('relogin-required')) {
        return { isError: true, text: t('Account OAuth token expired; sign in again first.', '该账号凭据已失效，请先重新登录。') }
      }
      if (reasons.has('manual-cooldown')) {
        return { isError: false, text: t('Recently warmed (within 4h cooldown); no action needed.', '近期已预热（4 小时冷却内），无需重复触发。') }
      }
      return { isError: false, text: t('All 7-day weekly timers are already running; no warmup needed.', '所有 7 天周配额倒计时均已启动，无需预热。') }
    }
    const PROXY_ENV_NAMES = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'NO_PROXY', 'no_proxy']
    const LOOPBACK_NO_PROXY = '127.0.0.1,localhost,::1'

    /** One account proxy URL. A missing scheme is read as HTTP. */
    const normalizeProxyUrl = (raw) => {
      const trimmed = String(raw ?? '').trim()
      if (trimmed.length === 0) return ''
      const withScheme = trimmed.includes('://') ? trimmed : `http://${trimmed}`
      let parsed
      try { parsed = new URL(withScheme) } catch { throw new Error(t('Invalid proxy URL', '代理地址无效')) }
      const scheme = parsed.protocol.slice(0, -1)
      if (!['http', 'https', 'socks5', 'socks5h'].includes(scheme)) throw new Error(t('Use an http, https, socks5, or socks5h proxy', '请使用 http、https、socks5 或 socks5h 代理'))
      if (!parsed.hostname) throw new Error(t('Proxy URL is missing a host', '代理地址缺少主机'))
      return withScheme
    }
    const envWithProxy = (env, proxyUrl) => {
      const next = {}
      const source = env !== null && typeof env === 'object' && !Array.isArray(env) ? env : {}
      for (const [key, value] of Object.entries(source)) {
        if (!PROXY_ENV_NAMES.includes(key) && typeof value === 'string') next[key] = value
      }
      const url = normalizeProxyUrl(proxyUrl)
      if (url.length === 0) return next
      return {
        ...next,
        HTTP_PROXY: url, HTTPS_PROXY: url, ALL_PROXY: url,
        http_proxy: url, https_proxy: url, all_proxy: url,
        NO_PROXY: LOOPBACK_NO_PROXY, no_proxy: LOOPBACK_NO_PROXY,
      }
    }

    /** Collapse whitespace the same way the host stores a remark. */
    const cleanRemark = (value) => String(value ?? '').trim().replace(/\s+/g, ' ')

    /**
     * Directory key for a new account. The person never sees or types it.
     * A fresh key avoids reusing the login directory of an account they removed.
     */
    const freshAccountId = (existing) => {
      const used = new Set(existing.map((row) => row && typeof row.id === 'string' ? row.id : '').filter(Boolean))
      const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789'
      const bytes = new Uint8Array(8)
      for (;;) {
        if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') crypto.getRandomValues(bytes)
        else for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256)
        let suffix = ''
        for (let i = 0; i < bytes.length; i += 1) suffix += alphabet[bytes[i] % alphabet.length]
        const id = `acc-${suffix}`
        if (!used.has(id)) return id
      }
    }

    const accountFamilyLabel = (family) => {
      if (family === 'argon') return 'Gemini 4 Argon'
      if (family === 'gemini') return 'Gemini'
      if (family === 'claude') return 'Claude'
      if (family === 'gpt-oss') return 'GPT-OSS'
      return String(family || '')
    }

    /** Remaining time of one exhausted quota family, down to the minute. */
    const cooldownLabel = (iso) => {
      const ms = Date.parse(iso) - Date.now()
      if (!Number.isFinite(ms)) return ''
      const minutes = Math.max(0, Math.ceil(ms / 60_000))
      if (minutes <= 0) return t('now', '即将')
      if (minutes < 60) return t(`${minutes}m`, `${minutes} 分`)
      const hours = Math.floor(minutes / 60)
      const rest = minutes % 60
      return rest === 0 ? t(`${hours}h`, `${hours} 小时`) : t(`${hours}h ${rest}m`, `${hours} 小时 ${rest} 分`)
    }

    /**
     * Compact secondary control of the account rows. The layout (font, padding,
     * radius) lives in the .dsh-agy-btn stylesheet; `variant` picks the shared
     * surface, `className` lets a caller extend it, and `style` is merged LAST
     * so call-site intent (primary fill, danger red, equal heights, extra
     * padding) is never silently discarded.
     */
    function SmallButton(props) {
      const disabled = props.disabled === true
      const variant = props.variant || 'default'
      const className = [
        'dsh-agy-btn',
        variant === 'primary' ? 'dsh-agy-btn-primary' : variant === 'danger' ? 'dsh-agy-btn-danger' : '',
        props.className || '',
      ].filter(Boolean).join(' ')
      const extra = {}
      for (const [k, v] of Object.entries(props)) {
        if ((k.startsWith('data-') || k === 'title' || k === 'aria-label' || k === 'aria-expanded') && v !== undefined) {
          extra[k] = v
        }
      }
      return h('button', {
        ...extra,
        type: 'button',
        className,
        disabled,
        onClick: props.onClick,
        style: {
          opacity: disabled ? 0.45 : 1,
          cursor: disabled ? 'default' : 'pointer',
          ...(props.style || {}),
        },
      }, props.children)
    }

    /**
     * Place text on the host clipboard. The async Clipboard API is preferred —
     * it needs the click's user activation, which the copy control keeps.
     * jsdom, insecure origins, and older hosts omit it, so a hidden textarea
     * plus `execCommand('copy')` stays as the documented fallback.
     */
    async function copyText(text) {
      const value = String(text ?? '')
      try {
        if (typeof navigator !== 'undefined' && navigator.clipboard !== null
          && typeof navigator.clipboard === 'object' && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(value)
          return true
        }
      } catch { /* an explicit denial falls through to the fallback path */ }
      try {
        if (typeof document === 'undefined' || typeof document.createElement !== 'function'
          || document.body === null || document.body === undefined) return false
        const area = document.createElement('textarea')
        area.value = value
        area.setAttribute('readonly', '')
        area.style.position = 'fixed'
        area.style.opacity = '0'
        document.body.appendChild(area)
        area.select()
        const ok = typeof document.execCommand === 'function' && document.execCommand('copy') === true
        area.remove()
        return ok
      } catch { return false }
    }

    /** Two offset rounded squares: the platform-neutral "copy" glyph. */
    const copyIcon = () => h('svg', {
      viewBox: '0 0 24 24', width: 14, height: 14, fill: 'none',
      'aria-hidden': 'true', style: { flexShrink: 0 },
    }, h('path', {
      d: 'M9.5 9.5h7a1.5 1.5 0 0 1 1.5 1.5v7a1.5 1.5 0 0 1-1.5 1.5h-7A1.5 1.5 0 0 1 8 18v-7a1.5 1.5 0 0 1 1.5-1.5zM5 15h-.5A1.5 1.5 0 0 1 3 13.5v-7A1.5 1.5 0 0 1 4.5 5h7A1.5 1.5 0 0 1 13 6.5V7',
      stroke: 'currentColor', 'stroke-width': 1.7,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    /**
     * One clipboard action for a read-only line of the sign-in hand-off. The
     * success tick lives inside this control, so copying never re-renders the
     * card around it and the tick can never land on the wrong row.
     */
    function CopyButton(props) {
      const [copied, setCopied] = React.useState(false)
      const timer = React.useRef(null)
      React.useEffect(() => () => {
        if (timer.current !== null) {
          clearTimeout(timer.current)
          timer.current = null
        }
      }, [])
      const label = copied ? t('Copied', '已复制') : props.label
      const onCopy = () => {
        if (copied) return
        void copyText(props.text).then((ok) => {
          if (!ok) return
          setCopied(true)
          if (timer.current !== null) clearTimeout(timer.current)
          timer.current = setTimeout(() => {
            timer.current = null
            setCopied(false)
          }, 1400)
        })
      }
      return h('button', {
        type: 'button',
        className: 'dsh-agy-copy',
        'data-agy-copy': props.kind,
        'data-copied': copied ? 'true' : undefined,
        title: label,
        'aria-label': label,
        onClick: onCopy,
      }, copied ? checkMark() : copyIcon())
    }

    // ── Account helpers shared by the panel, its cards, and its dialog ──────────

    /** Remark exactly as the Host stores it: trimmed, empty when absent. */
    const remarkOf = (row) => (typeof row.label === 'string' ? row.label.trim() : '')
    /** A row with a keychain email has a credential; a blank one still needs sign-in. */
    const signedIn = (row) => typeof row.email === 'string' && row.email.length > 0
    /** Title of a card and of its editor: remark, then email, then a placeholder. */
    const accountTitle = (row) => {
      if (row.system === true) {
        const custom = remarkOf(row)
        return custom && custom !== 'This Mac' ? custom : t('This Mac', '本机')
      }
      return remarkOf(row) || (signedIn(row) ? row.email : t('Untitled', '未命名'))
    }

    /** The proxy URL of one account env, whatever spelling it was stored with. */
    const proxyFrom = (env) => {
      if (env === null || typeof env !== 'object' || Array.isArray(env)) return ''
      return env.HTTPS_PROXY || env.https_proxy || env.ALL_PROXY || env.all_proxy || env.HTTP_PROXY || env.http_proxy || ''
    }

    // ── Token usage analytics (local read-only ledger; zero network) ─────────
    /** Reference palette keyed by the host's `colorGroup`. */
    const USAGE_COLORS = {
      helium: '#0ea5e9', neon: '#3b82f6', hydrogen: '#06b6d4', argon: '#8b5cf6', carbon: '#64748b',
      orchestrator: '#10b981', flash: '#eab308', claude: '#f97316', gpt: '#ec4899', other: '#a3a3a3',
    }
    const usageColor = (group) => USAGE_COLORS[group] || USAGE_COLORS.other
    /** Thousands-separated integer (`1,688`). */
    const formatInt = (n) => {
      const v = Math.max(0, Math.round(Number(n) || 0))
      return String(v).replace(/\B(?=(\d{3})+(?!\d))/g, ',')
    }
    /** USD reference estimate: `<$0.01`, `$4.20`, `$1,204`. */
    const formatUsd = (n) => {
      const v = Math.max(0, Number(n) || 0)
      if (v > 0 && v < 0.01) return '<$0.01'
      if (v < 1000) return `$${v.toFixed(2)}`
      return `$${formatInt(v)}`
    }
    /** Account label for analytics chips: remark, then the localized machine label. */
    const usageAccountLabel = (row, isWin) => {
      if (row && row.system === true) {
        const custom = remarkOf(row)
        return custom && custom !== 'This Mac' ? custom : t(isWin ? 'This PC' : 'This Mac', '本机')
      }
      return row ? accountTitle(row) : ''
    }
    /**
     * Motion is opt-in: the OS "reduce motion" preference disables the number
     * roll-up and the CSS grow animations. A host without `matchMedia` (the UI
     * test sandbox) paints final values immediately.
     */
    const prefersReducedMotion = () => typeof window === 'undefined' || typeof window.matchMedia !== 'function'
      || window.matchMedia('(prefers-reduced-motion: reduce)').matches
    const EMPTY_USAGE_TOTALS = {
      calls: 0, inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, thoughtTokens: 0,
      textOutTokens: 0, totalTokens: 0, cacheHitRate: 0, estimatedUsd: 0, cacheSavingsUsd: 0,
    }

    /** Ease-out roll-up from the previous value to the next one. */
    function useCountUp(target) {
      const targetNum = Number.isFinite(target) ? target : 0
      const [display, setDisplay] = React.useState(targetNum)
      const fromRef = React.useRef(targetNum)
      React.useEffect(() => {
        const from = fromRef.current
        if (prefersReducedMotion() || from === targetNum) {
          fromRef.current = targetNum
          setDisplay(targetNum)
          return undefined
        }
        const startedAt = Date.now()
        const duration = 560
        let timer = null
        const tick = () => {
          const p = Math.min(1, Math.max(0, (Date.now() - startedAt) / duration))
          const eased = 1 - Math.pow(1 - p, 3)
          const nextVal = from + (targetNum - from) * eased
          fromRef.current = nextVal
          setDisplay(nextVal)
          if (p < 1) timer = setTimeout(tick, 30)
        }
        timer = setTimeout(tick, 30)
        return () => { if (timer !== null) clearTimeout(timer) }
      }, [targetNum])
      return display
    }

    // One tab stop per group; arrow keys move both the selection and real DOM focus.
    function usageArrowIndex(key, index, length) {
      if (!length) return null
      if (key === 'Home') return 0
      if (key === 'End') return length - 1
      if (key === 'ArrowLeft') return (index + length - 1) % length
      if (key === 'ArrowRight') return (index + 1) % length
      return null
    }

    const ODO_DIGITS = ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']

    /**
     * affectUI Number Ticker adaptation: each digit sits in a vertical 0–9 slot
     * and smoothly glides to its new position on value changes. Under reduced
     * motion (including the headless test sandbox) it renders plain text.
     */
    function OdometerText(props) {
      const str = String(props.text ?? '')
      const [ready, setReady] = React.useState(false)
      React.useEffect(() => {
        if (prefersReducedMotion()) return undefined
        const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn) => setTimeout(fn, 16)
        const cancel = typeof cancelAnimationFrame === 'function' ? cancelAnimationFrame : clearTimeout
        const id = raf(() => setReady(true))
        return () => cancel(id)
      }, [])
      if (prefersReducedMotion()) return str
      const chars = Array.from(str)
      const parts = []
      let dIdx = 0
      let sIdx = 0
      for (let i = chars.length - 1; i >= 0; i--) {
        const ch = chars[i]
        if (ch >= '0' && ch <= '9') parts.unshift({ key: `d${dIdx++}`, digit: ch.charCodeAt(0) - 48 })
        else parts.unshift({ key: `s${sIdx++}`, char: ch })
      }
      return h('span', { className: `agy-odo${props.className ? ` ${props.className}` : ''}` },
        h('span', { className: 'agy-odo-sr' }, str),
        h('span', { className: 'agy-odo-visual', 'aria-hidden': 'true' },
          ...parts.map((part, idx) => part.digit !== undefined
            ? h('span', { key: part.key, className: 'agy-odo-col' },
              h('span', {
                className: 'agy-odo-strip',
                style: {
                  transform: `translateY(-${(ready ? part.digit : 0) * 10}%)`,
                  transitionDelay: `${Math.min(idx, 6) * 26}ms`,
                },
              }, ...ODO_DIGITS.map((d) => h('span', { key: d, className: 'agy-odo-digit' }, d))))
            : h('span', { key: part.key, className: 'agy-odo-char' }, part.char))))
    }

    /**
     * affectUI Segmented Control: a recessed tray with a raised pill whose leading
     * edge races ahead of the trailing edge (asymmetric left/right durations) for
     * an elastic liquid-pill glide, plus tactile press scale feedback.
     */
    function Segmented(props) {
      const items = Array.isArray(props.items) ? props.items : []
      const tablist = props.role === 'tablist'
      const activeIndex = Math.max(0, items.findIndex((item) => item.value === props.value))
      const trackRef = React.useRef(null)
      const prevLeftRef = React.useRef(null)
      // Without a laid-out DOM (the UI sandbox) the pill simply stays hidden.
      const [pill, setPill] = React.useState(null)
      const [pressed, setPressed] = React.useState(false)
      const useLayout = typeof window !== 'undefined' && typeof React.useLayoutEffect === 'function' ? React.useLayoutEffect : React.useEffect
      useLayout(() => {
        const sync = () => {
          const root = trackRef.current
          if (!root || typeof root.querySelectorAll !== 'function') return
          const buttons = root.querySelectorAll('button')
          const el = buttons && buttons[activeIndex]
          if (!el || typeof el.offsetLeft !== 'number' || typeof root.clientWidth !== 'number') return
          const left = el.offsetLeft
          const right = Math.max(0, root.clientWidth - left - el.offsetWidth)
          const prev = prevLeftRef.current
          const dir = prev !== null && left !== prev ? (left > prev ? 'right' : 'left') : undefined
          prevLeftRef.current = left
          setPill({ left, right, dir })
        }
        sync()
        const root = trackRef.current
        if (!root || typeof ResizeObserver !== 'function') return undefined
        const ro = new ResizeObserver(sync)
        ro.observe(root)
        return () => ro.disconnect()
      }, [activeIndex, props.value, items.length])
      const buttonAt = (index) => {
        const root = trackRef.current
        return root && typeof root.querySelectorAll === 'function' ? root.querySelectorAll('button')[index] : undefined
      }
      return h('div', {
        className: `agy-seg${props.size === 'sm' ? ' agy-seg-sm' : ''}`,
        role: tablist ? 'tablist' : 'radiogroup',
        'aria-label': props['aria-label'],
        'data-agy-seg-group': props.name || undefined,
        'data-pressed': pressed ? 'true' : undefined,
        onPointerDown: () => { if (props.disabled !== true) setPressed(true) },
        onPointerUp: () => setPressed(false),
        onPointerCancel: () => setPressed(false),
        onPointerLeave: () => setPressed(false),
      },
        h('div', { className: 'agy-seg-track', ref: trackRef, style: { position: 'relative' } },
          pill === null
            ? null
            : h('span', {
              className: 'agy-seg-pill',
              'aria-hidden': 'true',
              'data-dir': pill.dir,
              style: { left: `${pill.left}px`, right: `${pill.right}px` },
            }),
          ...items.map((item, i) => h('button', {
            key: String(item.value),
            type: 'button',
            ...(tablist ? { role: 'tab' } : { role: 'radio' }),
            ...(tablist
              ? { 'aria-selected': i === activeIndex ? 'true' : 'false' }
              : { 'aria-checked': i === activeIndex ? 'true' : 'false' }),
            tabIndex: i === activeIndex ? 0 : -1,
            ...(item.title ? { title: item.title } : {}),
            className: 'agy-seg-btn',
            disabled: props.disabled === true,
            'data-agy-seg': `${props.name || 'seg'}:${String(item.value)}`,
            onClick: () => { if (props.disabled !== true && i !== activeIndex) props.onChange(item.value) },
            onKeyDown: (event) => {
              if (props.disabled === true) return
              const next = usageArrowIndex(event.key, i, items.length)
              if (next === null) return
              event.preventDefault?.()
              const target = items[next]
              if (target === undefined) return
              props.onChange(target.value)
              buttonAt(next)?.focus?.()
            },
          }, item.label)),
        ),
      )
    }

    /** Semantic pill class for a compact tier badge (`ULTRA` / `PRO` / `ENTERPRISE` / `FREE`). */
    const compactTierClass = (tier) => {
      const upper = tier ? String(tier).toUpperCase() : ''
      if (upper === 'ULTRA') return 'dsh-agy-session-tier dsh-agy-session-tier-ultra'
      if (upper === 'PRO') return 'dsh-agy-session-tier dsh-agy-session-tier-pro'
      if (upper === 'ENTERPRISE') return 'dsh-agy-session-tier dsh-agy-session-tier-enterprise'
      return 'dsh-agy-session-tier'
    }

    /** Crisp 12px user / group glyph for AccountSelect (text-free, aria-hidden). */
    const accountSelectGlyph = (isAll) => h('svg', {
      viewBox: '0 0 16 16', width: 12, height: 12, fill: 'none', 'aria-hidden': 'true',
    }, isAll
      ? h('path', {
        d: 'M6 7.25a2.25 2.25 0 1 0 0-4.5 2.25 2.25 0 0 0 0 4.5zM10.75 7.5a1.75 1.75 0 1 0 0-3.5M1.75 13c0-2.1 1.9-3.5 4.25-3.5S10.25 10.9 10.25 13M11.25 9.8c1.55.35 3 1.4 3 3.2',
        stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      })
      : h('path', {
        d: 'M8 7.5a2.5 2.5 0 1 0 0-5 2.5 2.5 0 0 0 0 5zM3 13.25c0-2.25 2.2-3.75 5-3.75s5 1.5 5 3.75',
        stroke: 'currentColor', 'stroke-width': 1.4, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
      }))

    const selectChevronDown = () => h('svg', {
      className: 'agy-acc-select-chev', viewBox: '0 0 16 16', fill: 'none', 'aria-hidden': 'true',
    }, h('path', {
      d: 'M4.25 6.25 8 10l3.75-3.75', stroke: 'currentColor', 'stroke-width': 1.6,
      'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    /**
     * Compact affectUI account dropdown selector used by UsageTabPanel and
     * UsageDashboard. Scales cleanly to any number of accounts without ever
     * overflowing the popover or settings card.
     */
    function AccountSelect(props) {
      const items = Array.isArray(props.items) ? props.items : []
      const [open, setOpen] = React.useState(false)
      const rootRef = React.useRef(null)
      const triggerRef = React.useRef(null)
      const menuRef = React.useRef(null)
      const activeIndex = Math.max(0, items.findIndex((item) => item.value === props.value))
      const current = items[activeIndex] || items[0] || { value: 'all', label: t('All accounts', '全部账号') }

      React.useEffect(() => {
        if (typeof props.onOpenChange === 'function') props.onOpenChange(open)
        return () => {
          if (open && typeof props.onOpenChange === 'function') props.onOpenChange(false)
        }
      }, [open, props.onOpenChange])

      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (e) => {
          const root = rootRef.current
          if (!root) return
          const inside = typeof root.contains === 'function' ? root.contains(e.target) : root === e.target
          if (!inside) setOpen(false)
        }
        const onKeyDown = (e) => {
          if (e.key !== 'Escape') return
          e.preventDefault?.()
          e.stopImmediatePropagation?.()
          e.stopPropagation?.()
          setOpen(false)
          triggerRef.current?.focus?.()
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown, true)
        }
      }, [open])

      const pick = (value) => {
        setOpen(false)
        if (props.disabled !== true && value !== props.value) props.onChange(value)
      }

      const focusOptionAt = (idx) => {
        const menu = menuRef.current
        if (!menu || typeof menu.querySelectorAll !== 'function') return
        const opts = menu.querySelectorAll('[role="option"]')
        opts?.[idx]?.focus?.()
      }

      const currentTier = current && current.tier ? String(current.tier).toUpperCase() : ''
      const isAllSelected = current && current.value === 'all'
      const rootClass = [
        'agy-acc-select',
        props.size === 'sm' ? 'agy-acc-select-sm' : '',
        props.align === 'right' ? 'agy-acc-select-right' : '',
        props.fill === true ? 'agy-acc-select-fill' : '',
      ].filter(Boolean).join(' ')

      return h('div', {
        ref: rootRef,
        className: rootClass,
        'data-agy-acc-select-group': props.name || undefined,
      },
        h('button', {
          ref: triggerRef,
          type: 'button',
          className: 'agy-acc-select-trigger',
          'aria-haspopup': 'listbox',
          'aria-expanded': open,
          'aria-label': props['aria-label'],
          'data-agy-acc-select': props.name || 'account',
          title: [current.label, current.tier ? String(current.tier).toUpperCase() : ''].filter(Boolean).join(' · '),
          disabled: props.disabled === true,
          onClick: () => { if (props.disabled !== true) setOpen((v) => !v) },
          onKeyDown: (e) => {
            if (props.disabled === true) return
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault?.()
              setOpen(true)
            }
          },
        },
          h('span', { className: 'agy-acc-select-icon' }, accountSelectGlyph(isAllSelected)),
          h('span', { className: 'agy-acc-select-label' }, current.label),
          isAllSelected && Number(current.count) > 0
            ? h('span', { className: 'agy-acc-select-count', 'aria-hidden': 'true' }, String(current.count))
            : (currentTier ? h('span', { className: compactTierClass(currentTier), 'aria-hidden': 'true' }, currentTier) : null),
          selectChevronDown()),
        open ? h('div', {
          ref: menuRef,
          role: 'listbox',
          className: 'agy-acc-select-menu',
          'aria-label': props['aria-label'],
          'data-agy-acc-menu': props.name || 'account',
        },
          ...items.reduce((acc, item, i) => {
            const isSelected = i === activeIndex
            const itemTier = item.tier ? String(item.tier).toUpperCase() : ''
            if (i === 1 && items[0] && items[0].value === 'all') {
              acc.push(h('div', { key: '__sep__', className: 'agy-acc-select-sep', role: 'separator' }))
            }
            acc.push(h('button', {
              key: String(item.value),
              type: 'button',
              role: 'option',
              'aria-selected': isSelected ? 'true' : 'false',
              className: 'agy-acc-select-opt',
              'data-agy-acc-option': `${props.name || 'account'}:${String(item.value)}`,
              title: [item.label, item.subtitle, itemTier].filter(Boolean).join(' · '),
              onClick: () => pick(item.value),
              onKeyDown: (e) => {
                if (e.key === 'ArrowDown') {
                  e.preventDefault?.()
                  focusOptionAt((i + 1) % items.length)
                } else if (e.key === 'ArrowUp') {
                  e.preventDefault?.()
                  focusOptionAt((i - 1 + items.length) % items.length)
                } else if (e.key === 'Home') {
                  e.preventDefault?.()
                  focusOptionAt(0)
                } else if (e.key === 'End') {
                  e.preventDefault?.()
                  focusOptionAt(items.length - 1)
                }
              },
            },
              h('span', { className: 'agy-acc-select-opt-left' },
                h('span', { className: 'agy-acc-select-opt-dot', 'aria-hidden': 'true' }, isSelected ? '✓' : ''),
                h('span', { className: 'agy-acc-select-opt-name' }, item.label)),
              h('span', { className: 'agy-acc-select-opt-meta' },
                item.value === 'all' && Number(item.count) > 0
                  ? h('span', { className: 'agy-acc-select-count', 'aria-hidden': 'true' }, String(item.count))
                  : (itemTier ? h('span', { className: compactTierClass(itemTier), 'aria-hidden': 'true' }, itemTier) : null))))
            return acc
          }, [])) : null)
    }

    const hasCount = (n) => Number.isFinite(n) && n >= 0
    /** Label of one timeline period: a grouped `all` bucket shows both of its ends. */
    const usagePeriod = (d) => d.endDay && d.endDay !== d.day ? `${d.day} – ${d.endDay}` : d.day
    /** Readable value of one period, used by the tag and the compact readout. */
    const usageDayValue = (d) => d.isFuture && !d.totalTokens ? t('Upcoming', '尚未到达')
      : !hasCount(d.totalTokens) ? '—' : d.totalTokens ? `${tokens(d.totalTokens)} tokens` : t('no usage', '无用量')

    function UsageChart(props) {
      const daily = Array.isArray(props.daily) ? props.daily.filter((d) => d && d.day) : []
      const compact = props.compact === true
      const animate = !prefersReducedMotion()
      const activeFamily = props.activeFamily || null
      const [cursor, setCursor] = React.useState(null)
      const max = daily.reduce((m, d) => Math.max(m, Number(d.totalTokens) || 0), 0)
      const last = daily.length - 1
      const today = daily.findIndex((d) => d.isToday)
      const selected = cursor?.view === props.viewKey ? daily.findIndex((d) => d.day === cursor.day) : -1
      const index = selected >= 0 ? selected : today >= 0 ? today : last
      const point = daily[index]
      const select = (i) => { if (daily[i] && i !== selected) setCursor({ view: props.viewKey, day: daily[i].day }) }
      const segmentsOf = (d) => Array.isArray(d?.segments) ? d.segments.filter(Boolean) : []
      const sparse = daily.length > 7 || daily.some((d) => d.endDay && d.endDay !== d.day)
      if (!point) return null
      const stepButton = (step) => h('button', {
        type: 'button', className: 'dsh-agy-u-step', disabled: !daily[index + step],
        'aria-label': step < 0 ? t('Previous period', '上一时段') : t('Next period', '下一时段'),
        'data-agy-usage-step': String(step), onClick: () => select(index + step),
      }, h('span', { 'aria-hidden': 'true' }, step < 0 ? '‹' : '›'))
      return h('div', {
        className: `dsh-agy-usage-chart${compact ? ' dsh-agy-usage-chart-compact' : ''}`,
        'data-agy-usage-chart': props.viewKey || '', 'data-agy-dense-chart': sparse ? 'true' : undefined,
      },
        max > 0 ? h('span', { className: 'dsh-agy-usage-peak', 'aria-hidden': 'true' }, tokens(max)) : null,
        h('div', { className: 'dsh-agy-usage-bars', role: 'group', 'aria-label': t('Usage over time', '用量趋势') },
          ...daily.map((d, i) => {
            const total = Number(d.totalTokens) || 0
            const segs = segmentsOf(d)
            const period = usagePeriod(d)
            const title = `${period} · ${usageDayValue(d)}`
            const edge = i === 0 ? ' dsh-agy-usage-col-first' : (i === last ? ' dsh-agy-usage-col-last' : '')
            // Today still counting: affectUI's live bar (accent fill + running sheen).
            const isLive = d.isToday === true && d.inRange !== false
            return h('button', {
              key: d.day, type: 'button', tabIndex: i === index ? 0 : -1,
              className: `dsh-agy-usage-col${d.isToday ? ' dsh-agy-usage-col-today' : ''}${isLive ? ' dsh-agy-usage-col-live' : ''}${d.inRange === false ? ' dsh-agy-usage-col-out' : ''}${edge}`,
              'data-agy-usage-day': d.day, 'data-agy-usage-day-total': String(total),
              // The tag follows a pointed or focused bar; the default cursor must not
              // cover the hero numbers before the user shows any interest.
              'data-agy-inspected': selected === i ? 'true' : undefined,
              'aria-label': [title, ...segs.map((seg) => `${seg.name}: ${formatInt(seg.totalTokens)} tokens`)].join(' · '),
              onPointerEnter: (e) => { if (compact && e.pointerType !== 'touch') select(i) },
              onClick: () => select(i), onFocus: () => select(i),
              onKeyDown: (event) => {
                const next = usageArrowIndex(event.key, i, daily.length)
                if (next === null) return
                event.preventDefault()
                event.currentTarget.parentElement.querySelectorAll('button')[next]?.focus()
                select(next)
              },
            }, total > 0 ? h('span', {
              className: 'dsh-agy-usage-stack', 'aria-hidden': 'true',
              style: {
                height: `${Math.max(2.5, total / max * 100)}%`,
                ...(animate ? { animationDelay: `${Math.min(i, 24) * 18}ms` } : {}),
              },
            },
              ...segs.map((seg) => h('span', {
                key: seg.familyId, className: 'dsh-agy-usage-seg',
                'data-dimmed': activeFamily && activeFamily !== seg.familyId ? 'true' : undefined,
                'data-active': activeFamily && activeFamily === seg.familyId ? 'true' : undefined,
                style: { flexGrow: Math.max(0, Number(seg.totalTokens) || 0), background: usageColor(seg.colorGroup) },
              })),
              isLive ? h('span', { className: 'dsh-agy-usage-sheen' }) : null) : null,
            // The tag rides with the bar on hover, focus or the inspected day.
            h('span', { className: 'dsh-agy-usage-tip', 'data-agy-usage-tip': d.day, 'aria-hidden': 'true' },
              h('span', { className: 'dsh-agy-usage-tip-title' },
                h('span', null, period),
                h('span', null, usageDayValue(d))),
              ...segs.slice(0, 5).map((seg) => h('span', { key: seg.familyId, className: 'dsh-agy-usage-tip-row' },
                h('span', { className: 'dsh-agy-usage-dot', style: { background: usageColor(seg.colorGroup) } }),
                h('span', { className: 'dsh-agy-usage-tip-name' }, seg.name),
                h('span', { className: 'dsh-agy-usage-tip-val' }, tokens(seg.totalTokens)),
                h('span', { className: 'dsh-agy-usage-tip-pct' }, total > 0 ? pct((Number(seg.totalTokens) || 0) / total) : '—')))))
          })),
        h('div', { className: 'dsh-agy-usage-labels', 'aria-hidden': 'true' },
          ...daily.map((d, i) => sparse && i !== 0 && i !== last ? null : h('span', {
            key: d.day, className: `dsh-agy-usage-day-label${d.isToday ? ' dsh-agy-usage-day-label-today' : ''}`,
          }, sparse ? (i === last ? d.endDay || d.day : d.day) : d.label))),
        compact ? h('div', { className: 'dsh-agy-u-reader' },
          h('div', { className: 'dsh-agy-u-readout', 'data-agy-usage-tip': point.day, role: 'status' },
            h('b', null, usagePeriod(point)), ' · ', usageDayValue(point),
            selected >= 0 && segmentsOf(point).length ? h('div', { className: 'dsh-agy-u-segment-values' },
              ...segmentsOf(point).map((seg) => h('span', { key: seg.familyId }, `${seg.name}: ${tokens(seg.totalTokens)}`))) : null),
          stepButton(-1), stepButton(1)) : null)
    }

    /** Per-model ranking with share bars; a row expands into its four token dimensions. */
    function UsageModelList(props) {
      const models = Array.isArray(props.models) ? props.models : []
      const compact = props.compact === true
      const animate = !prefersReducedMotion()
      const activeFamily = props.activeFamily || null
      const onActiveFamily = typeof props.onActiveFamily === 'function' ? props.onActiveFamily : null
      const [openKey, setOpenKey] = React.useState(null)
      if (models.length === 0) {
        return h('div', { className: 'dsh-agy-usage-empty', 'data-agy-usage-empty': 'true' }, t('No usage in this range', '该时间段内暂无用量'))
      }
      return h('div', { className: `dsh-agy-usage-models${compact ? ' dsh-agy-usage-models-compact' : ''}`, role: 'list' },
        ...models.map((m, i) => {
          const isOpen = openKey === m.key
          const totalTokens = Number(m.totalTokens) || 0
          const totalInput = (Number(m.inputTokens) || 0) + (Number(m.cacheReadTokens) || 0) + (Number(m.cacheWriteTokens) || 0)
          const output = Number(m.outputTokens) || 0
          const whole = totalInput + output
          const sharePct = whole > 0 ? (v) => pct(v / whole) : () => '0%'
          return h('div', {
            key: m.key,
            role: 'listitem',
            className: `dsh-agy-usage-model${isOpen ? ' dsh-agy-usage-model-open' : ''}`,
            'data-agy-usage-model': m.familyId,
            'data-active': activeFamily && activeFamily === m.familyId ? 'true' : undefined,
            'data-dimmed': activeFamily && activeFamily !== m.familyId ? 'true' : undefined,
            onPointerEnter: onActiveFamily ? () => onActiveFamily(m.familyId) : undefined,
            onPointerLeave: onActiveFamily ? () => onActiveFamily(null) : undefined,
          },
            h('button', {
              type: 'button',
              className: 'dsh-agy-usage-model-head',
              'aria-expanded': isOpen,
              'aria-controls': `${CONSOLE_ID}-detail-${m.key}`,
              'data-agy-usage-model-toggle': m.name,
              title: `${m.name} · ${t('API list price', 'API 牌价')} ${formatUsd(m.estimatedUsd)}`,
              onClick: () => setOpenKey(isOpen ? null : m.key),
              onFocus: onActiveFamily ? () => onActiveFamily(m.familyId) : undefined,
              onBlur: onActiveFamily ? () => onActiveFamily(null) : undefined,
            },
              h('span', { className: 'dsh-agy-usage-model-rank', 'aria-hidden': 'true' }, String(i + 1)),
              h('span', { className: 'dsh-agy-usage-dot', style: { background: usageColor(m.colorGroup) } }),
              h('span', { className: 'dsh-agy-usage-model-name' }, m.name),
              h('span', { className: 'dsh-agy-usage-model-share', 'aria-hidden': 'true' },
                h('span', {
                  className: 'dsh-agy-usage-share-fill',
                  style: {
                    width: `${Math.round((Number(m.share) || 0) * 100)}%`,
                    background: usageColor(m.colorGroup),
                    ...(animate ? { animationDelay: `${Math.min(i, 12) * 40}ms` } : {}),
                  },
                })),
              h('span', { className: 'dsh-agy-usage-model-pct', 'aria-hidden': 'true' }, `${Math.round((Number(m.share) || 0) * 100)}%`),
              h('span', { className: 'dsh-agy-usage-model-tokens' }, tokens(totalTokens)),
              compact ? null : h('span', { className: 'dsh-agy-usage-model-usd' }, formatUsd(m.estimatedUsd)),
              chevron(isOpen)),
            h('div', {
              className: 'dsh-agy-usage-detail',
              id: `${CONSOLE_ID}-detail-${m.key}`,
              ...(isOpen ? {} : { 'aria-hidden': 'true', inert: '' }),
            },
              h('div', { className: 'dsh-agy-usage-detail-inner' },
                h('div', { className: 'dsh-agy-usage-kv' },
                  h('span', null, t('Calls', '调用'), h('b', null, formatInt(m.calls))),
                  h('span', null, t('Cache hit', '缓存命中'), h('b', null, pct(Number(m.cacheHitRate) || 0))),
                  compact ? h('span', null, t('API list price', 'API 牌价'), h('b', null, formatUsd(m.estimatedUsd))) : null,
                  compact ? h('span', null, t('Cache saved', '缓存节省'), h('b', null, formatUsd(m.cacheSavingsUsd))) : null),
                h('div', { className: 'dsh-agy-usage-detail-grid' },
                  ...[
                    [t('Input', '输入'), Number(m.inputTokens) || 0],
                    [t('Cache read', '缓存读取'), Number(m.cacheReadTokens) || 0],
                    [t('Output', '输出'), output],
                    [t('Thinking', '思考'), Number(m.thoughtTokens) || 0],
                  ].map(([label, value]) => h('div', { key: label, className: 'dsh-agy-usage-detail-cell' },
                    h('span', { className: 'dsh-agy-usage-detail-label' }, label),
                    h('span', { className: 'dsh-agy-usage-detail-value' }, tokens(value)),
                    h('span', { className: 'dsh-agy-usage-detail-pct' }, t('of total ', '占比 '), sharePct(value))))),
                compact ? null : h('div', { className: 'dsh-agy-usage-kv' },
                  h('span', null, t('API list price', 'API 牌价'), h('b', null, formatUsd(m.estimatedUsd))),
                  h('span', null, t('Cache saved', '缓存节省'), h('b', null, formatUsd(m.cacheSavingsUsd))),
                  h('span', null, t('Cache write', '缓存写入'), h('b', null, tokens(Number(m.cacheWriteTokens) || 0)))))))
        }))
    }

    /** Compact legend of the families present in the current view. */
    function UsageLegend(props) {
      const models = Array.isArray(props.models) ? props.models : []
      const seen = {}
      const items = []
      for (const m of models) {
        if (!m || seen[m.familyId]) continue
        seen[m.familyId] = true
        items.push(m)
      }
      if (items.length === 0) return null
      return h('div', { className: 'dsh-agy-usage-legend', 'aria-label': t('Models', '模型') },
        ...items.map((m) => h('span', { key: m.familyId, className: 'dsh-agy-usage-legend-item' },
          h('span', { className: 'dsh-agy-usage-dot', style: { background: usageColor(m.colorGroup) } }),
          m.familyName || m.name)))
    }

    /** Usage tab of the composer pill: hero total, proportion mix, timeline, ranked list. */
    function UsageTabPanel(props) {
      const s = props.snapshot && typeof props.snapshot === 'object' ? props.snapshot : null
      const totals = (s && s.totals) || EMPTY_USAGE_TOTALS
      const loading = props.busy === true
      const failed = !!(props.error && (!s || s.status === 'error'))
      const showData = s !== null && s.status !== 'error'
      const animate = !prefersReducedMotion()
      const [activeFamily, setActiveFamily] = React.useState(null)
      React.useEffect(() => { setActiveFamily(null) }, [props.range, props.accountId])
      const accountItems = Array.isArray(props.accountItems) ? props.accountItems : []
      const rangeItems = [
        { value: 'today', label: t('Today', '今日') },
        { value: 'week', label: t('Week', '本周') },
        { value: 'month', label: t('Month', '本月') },
        { value: 'all', label: t('All', '全部') },
      ]
      const mixModels = showData ? s.models.filter((m) => (Number(m.totalTokens) || 0) > 0).slice(0, 7) : []
      const hoveredModel = activeFamily && showData ? s.models.find((m) => m.familyId === activeFamily) ?? null : null
      return h('div', { className: 'dsh-agy-usage-pill', 'data-agy-usage-range': props.range, 'data-agy-usage-account': props.accountId },
        h('div', { className: 'dsh-agy-usage-pill-controls' },
          h(Segmented, {
            size: 'sm', name: 'pill-range', 'aria-label': t('Usage range', '用量时间范围'),
            items: rangeItems, value: props.range, onChange: props.onRange,
          }),
          accountItems.length > 2 ? h(AccountSelect, {
            size: 'sm', align: 'right', fill: true,
            name: 'pill-usage-account', 'aria-label': t('Usage account', '用量账号'),
            items: accountItems, value: props.accountId, onChange: props.onAccount,
            onOpenChange: props.onAccountMenuOpenChange,
          }) : null),
        failed ? h('div', { role: 'alert', className: 'dsh-agy-quota-error' }, props.error) : null,
        h('div', { className: 'dsh-agy-u-hero', 'data-agy-usage-hero': 'true', ...(loading ? { 'data-busy': 'true', 'aria-busy': 'true', 'data-stale': s === null ? 'true' : undefined } : {}) },
          h('div', { className: 'dsh-agy-u-hero-top' },
            h('span', { className: 'dsh-agy-u-hero-label' }, t('Total tokens', '总消耗'),
              s && Array.isArray(s.daily) && s.daily.some((d) => d.isToday && d.inRange !== false)
                ? h('span', { className: 'dsh-agy-u-live', 'data-agy-usage-live': 'true' }, t('Real-time', '实时'))
                : null),
            h('span', {
              className: 'dsh-agy-u-price',
              'data-agy-usage-usd': formatUsd(totals.estimatedUsd),
              title: t('Equivalent official API list price (reference only)', '等效官方 API 公开牌价（仅供参考）'),
            }, `≈ ${formatUsd(totals.estimatedUsd)}`)),
          h('div', { className: 'dsh-agy-u-hero-main' },
            // A pending read must not paint a confident 0: that reads as "nothing used".
            h('span', { className: 'dsh-agy-u-hero-value', 'data-agy-usage-total': tokens(totals.totalTokens) },
              loading && s === null ? '—' : h(OdometerText, { text: tokens(totals.totalTokens) })),
            hoveredModel ? h('span', { className: 'dsh-agy-u-hover-pill' },
              h('span', { className: 'dsh-agy-usage-dot', style: { background: usageColor(hoveredModel.colorGroup) } }),
              `${tokens(hoveredModel.totalTokens)} · ${formatUsd(hoveredModel.estimatedUsd)}`) : null),
          h('div', { className: 'dsh-agy-u-hero-sub dsh-agy-usage-pill-sub' },
            loading && s === null
              ? h('span', { 'data-agy-usage-loading': 'true' }, t('Reading the local ledger…', '正在读取本地账本…'))
              : h('span', { className: 'dsh-agy-u-hit', 'data-agy-usage-cache-hit': pct(totals.cacheHitRate) }, `${t('cache hit', '缓存命中')} ${pct(totals.cacheHitRate)}`),
            loading && s === null ? null : h('span', null, t(`${formatInt(totals.calls)} calls`, `${formatInt(totals.calls)} 次调用`)),
            totals.cacheSavingsUsd >= 0.01
              ? h('span', { className: 'dsh-agy-u-saved' }, t(`cache saved ${formatUsd(totals.cacheSavingsUsd)}`, `缓存节省 ${formatUsd(totals.cacheSavingsUsd)}`))
              : null),
          mixModels.length > 0 ? h('div', { className: 'dsh-agy-u-mix', 'aria-hidden': 'true' },
            ...mixModels.map((m, idx) => h('span', {
              key: m.key || m.familyId,
              className: 'dsh-agy-u-mix-seg',
              'data-active': activeFamily === m.familyId ? 'true' : undefined,
              'data-dimmed': activeFamily && activeFamily !== m.familyId ? 'true' : undefined,
              title: `${m.name} · ${Math.round((Number(m.share) || 0) * 100)}% (${tokens(m.totalTokens)})`,
              style: {
                flexGrow: Math.max(0.01, Number(m.totalTokens) || 0),
                background: usageColor(m.colorGroup),
                ...(animate ? { animationDelay: `${idx * 35}ms` } : {}),
              },
              onPointerEnter: () => setActiveFamily(m.familyId),
              onPointerLeave: () => setActiveFamily(null),
            }))) : null),
        showData ? h(UsageChart, {
          daily: s.daily, compact: true, models: s.models,
          activeFamily,
          viewKey: `${props.range}:${props.accountId}:${s.updatedAt}`,
        }) : null,
        showData && s.models.length > 0
          ? h(UsageModelList, { models: s.models, compact: true, activeFamily, onActiveFamily: setActiveFamily })
          : showData ? h('div', { className: 'dsh-agy-usage-empty', 'data-agy-usage-empty': 'true' }, t('No usage in this range', '该时间段内暂无用量')) : null,
        props.error && showData ? h('div', { role: 'status', className: 'dsh-agy-quota-error' }, props.error) : null)
    }

    /** Settings dashboard: KPI grid, daily stacked bars, legend, and full model ranking. */
    function UsageDashboard(props) {
      const client = props.client
      // Rendered only behind the host's capability flag, so an older host never
      // shows an empty card (and the UI sandbox's default fake stays untouched).
      const supported = props.supported === true && client !== null && typeof client === 'object' && typeof client.usageStats === 'function'
      const [range, setRange] = React.useState('week')
      const [accountId, setAccountId] = React.useState('all')
      const [groupBy, setGroupBy] = React.useState('family')
      const [includeCli, setIncludeCli] = React.useState(false)
      const [snapshot, setSnapshot] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [busy, setBusy] = React.useState(false)
      const seqRef = React.useRef(0)
      const accountRows = Array.isArray(props.accounts) ? props.accounts.filter((a) => a && typeof a === 'object') : []
      const isWin = props.platform === 'win32'
      const effectiveAccountId = accountId !== 'all' && accountRows.length > 0 && !accountRows.some((a) => a.id === accountId)
        ? 'all'
        : accountId
      const accountItems = [
        { value: 'all', label: t('All accounts', '全部账号'), count: accountRows.length },
        ...accountRows.map((a) => ({
          value: a.id,
          label: usageAccountLabel(a, isWin),
          tier: a.subscriptionTier || '',
          subtitle: a.email && a.email !== usageAccountLabel(a, isWin) ? a.email : '',
        })),
      ]
      const refresh = React.useCallback(async (force) => {
        if (!supported) return
        const seq = ++seqRef.current
        setBusy(true)
        try {
          const s = await client.usageStats({ accountId: effectiveAccountId, range, groupBy, includeStandaloneCli: includeCli, force: force === true })
          if (seq !== seqRef.current) return
          setSnapshot(s && typeof s === 'object' ? s : null)
          setError(s && s.status === 'error' ? (s.error || t('Usage is unavailable', '用量不可用')) : null)
        } catch (e) {
          if (seq !== seqRef.current) return
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          if (seq === seqRef.current) setBusy(false)
        }
      }, [client, supported, effectiveAccountId, range, groupBy, includeCli])
      // Read on mount and whenever the view changes; nothing polls in the background.
      React.useEffect(() => { void refresh(false) }, [refresh, props.reloadKey])
      if (!supported) return null
      const s = snapshot && typeof snapshot === 'object' ? snapshot : null
      const totals = (s && s.totals) || EMPTY_USAGE_TOTALS
      const models = s && Array.isArray(s.models) ? s.models : []
      const showData = s !== null && s.status !== 'error'
      return h('section', { className: 'dsh-agy-usage-card', 'data-agy-usage-card': 'true', 'data-agy-usage-range': range, 'data-agy-usage-account': s ? s.accountId : effectiveAccountId },
        h('div', { className: 'dsh-agy-usage-head' },
          h('div', { style: { display: 'flex', flexDirection: 'column', minWidth: 0 } },
            h('span', { className: 'dsh-agy-usage-title' }, t('Token usage', 'Token 用量统计')),
            h('span', { className: 'dsh-agy-usage-subtitle' },
              t('Read-only local ledger · zero network requests · USD at official API list price', '本地只读账本 · 零联网请求 · 美元按官方 API 公开牌价估算'))),
          h(SmallButton, {
            className: 'dsh-agy-btn-mini',
            disabled: busy,
            title: t('Rescan local conversation databases', '重新扫描本地会话数据库'),
            onClick: () => void refresh(true),
          }, busy ? '…' : t('Refresh', '刷新'))),
        h('div', { className: 'dsh-agy-usage-controls' },
          h(Segmented, { name: 'dash-range', 'aria-label': t('Usage range', '用量时间范围'), items: [
            { value: 'today', label: t('Today', '今日') },
            { value: 'week', label: t('This week', '本周') },
            { value: 'month', label: t('This month', '本月') },
            { value: '30d', label: t('30 days', '近30天') },
            { value: 'all', label: t('All time', '全部') },
          ], value: range, onChange: setRange }),
          accountRows.length > 0 ? h(AccountSelect, {
            align: 'left', name: 'dash-account', 'aria-label': t('Usage account', '用量账号'),
            items: accountItems, value: effectiveAccountId, onChange: setAccountId,
          }) : null,
          h(Segmented, { name: 'dash-group', 'aria-label': t('Group models', '模型分组'), items: [
            { value: 'family', label: t('By model', '按模型') },
            { value: 'variant', label: t('By tier', '按挡位') },
          ], value: groupBy, onChange: setGroupBy }),
          s && s.hasStandaloneCli === true ? h('label', { className: 'dsh-agy-usage-toggle', title: t('Include conversations of the standalone agy CLI (~/.gemini/antigravity-cli)', '并入独立 agy CLI 的历史会话（~/.gemini/antigravity-cli）') },
            h('input', { type: 'checkbox', 'data-agy-usage-include-cli': 'true', checked: includeCli, onChange: (e) => setIncludeCli(e.target.checked === true) }),
            t('Include standalone CLI', '含独立 CLI')) : null),
        error ? h('div', { role: 'alert', className: 'dsh-agy-error-text' }, error) : null,
        h('div', { className: 'dsh-agy-kpi-grid' },
          h(KpiCard, { accent: 'var(--dsw-alias-state-business-primary, #4176e6)', label: t('Total tokens', '总消耗'), value: totals.totalTokens, dataKey: 'total',
            subs: [[t('API list price', 'API 牌价'), `≈ ${formatUsd(totals.estimatedUsd)}`]] }),
          h(KpiCard, { accent: '#3b82f6', label: t('Uncached input', '非缓存输入'), value: totals.inputTokens, dataKey: 'input',
            subs: [[t('Calls', '调用次数'), formatInt(totals.calls)]] }),
          h(KpiCard, { accent: '#2e9e6a', label: t('Cache read', '缓存读取'), value: totals.cacheReadTokens, dataKey: 'cache',
            subs: [[t('Hit rate', '命中率'), pct(totals.cacheHitRate)], [t('Saved', '节省'), formatUsd(totals.cacheSavingsUsd)]] }),
          h(KpiCard, { accent: '#f97316', label: t('Output (incl. thinking)', '输出（含思考）'), value: totals.outputTokens, dataKey: 'output',
            subs: [[t('Thinking', '思考'), tokens(totals.thoughtTokens)]] })),
        h('div', { className: 'dsh-agy-usage-chart-block' },
          h('div', { className: 'dsh-agy-usage-chart-head' },
            h('span', null, t('Daily usage by model', '每日用量（按模型）')),
            h('span', { className: 'dsh-agy-usage-range-label', 'data-agy-usage-range-label': 'true' }, s ? s.rangeLabel : '')),
          showData ? h(UsageChart, { daily: s.daily, models: s.models, viewKey: `${range}:${s.accountId}:${includeCli}:${s.updatedAt}` }) : null,
          showData ? h(UsageLegend, { models }) : null),
        h('div', { className: 'dsh-agy-usage-models-block' },
          h('div', { className: 'dsh-agy-usage-models-title' }, t('By model', '按模型明细')),
          showData ? h(UsageModelList, { models }) : h('div', { className: 'dsh-agy-usage-empty' }, busy ? t('Loading…', '读取中…') : t('No usage in this range', '该时间段内暂无用量'))),
        h('div', { className: 'dsh-agy-usage-foot' }, t(
          'Source: this machine\'s agy conversation databases, read locally without prompts. USD figures are reference estimates at public API list prices, not subscription invoices.',
          '数据来源：本机 agy 会话数据库（仅本地只读计数，不读取提示词）。美元为按公开 API 牌价折算的参考估值，并非订阅账单。',
        )))
    }

    /** One glassmorphic KPI tile with a colored accent stripe and animated value. */
    function KpiCard(props) {
      const animatedValue = useCountUp(props.value)
      return h('div', { className: 'dsh-agy-kpi', 'data-agy-kpi': props.dataKey },
        h('span', { className: 'dsh-agy-kpi-accent', style: { background: props.accent }, 'aria-hidden': 'true' }),
        h('span', { className: 'dsh-agy-kpi-label' }, props.label),
        h('span', { className: 'dsh-agy-kpi-value' }, tokens(animatedValue)),
        h('span', { className: 'dsh-agy-kpi-sub' },
          ...(props.subs || []).map(([k, v]) => h('span', { key: k }, `${k} `, h('b', null, v)))))
    }

    /** Editable copy of one account, as the editor opens on it. */
    const baseDraft = (row) => ({
      remark: storedDisplayName(row),
      priority: clampInt(row.priority, 1, 999, 1),
      weight: clampInt(row.weight, 1, 100, 1),
      proxy: proxyFrom(row.env),
      contextWindow: Number(row.contextWindow) || 0,
      visibleModels: Array.isArray(row.visibleModels) ? [...row.visibleModels] : [],
    })

    /** Window chips of one quota family: weekly first, paused windows dimmed. */
    const quotaChips = (buckets) => h('span', { className: 'dsh-agy-stack dsh-agy-stack-tight' },
      ...sortBuckets(buckets).map((b) => {
        const paused = bucketPaused(b)
        return h('span', {
          key: b.id,
          className: 'dsh-agy-chip',
          'data-bucket-window': b.window || b.id,
          ...(paused ? { 'data-bucket-disabled': 'true' } : {}),
          style: paused ? { opacity: 0.72 } : undefined,
        },
          h('span', { className: 'dsh-agy-chip-label' }, windowLabel(b)),
          paused ? null : bar(b.remainingFraction, 28, 4),
          h('span', { className: 'dsh-agy-chip-pct' }, paused ? t('n/a', '不适用') : pct(b.remainingFraction)),
          paused ? null : h('span', { className: 'dsh-agy-chip-reset' }, resetLabel(b.resetTime)))
      }))

    const quotaRow = (group, label) => (group && (group.buckets || []).length > 0
      ? h(InfoRow, { label }, quotaChips(group.buckets))
      : null)

    const miniChevron = (open) => h('svg', {
      viewBox: '0 0 24 24', width: 12, height: 12, fill: 'none', 'aria-hidden': 'true',
      style: { flexShrink: 0, transition: 'transform 120ms ease', transform: open ? 'rotate(180deg)' : undefined },
    }, h('path', {
      d: 'M6 9l6 6 6-6', stroke: 'currentColor', 'stroke-width': 2, 'stroke-linecap': 'round', 'stroke-linejoin': 'round',
    }))

    const quotaGroupLabel = (group) => {
      const raw = String((group && group.name) || '').trim()
      if (raw === 'Gemini Models' || raw === 'Gemini') return t('Gemini quota', 'Gemini 额度')
      if (raw === 'Claude and GPT models' || raw === 'Claude') return t('Claude quota', 'Claude 额度')
      if (group && group.kind === 'argon') return t('Gemini 4 Argon (weekly)', 'Gemini 4 Argon（独立周限）')
      if (raw === 'Gemini 4 Carbon / Argon' || raw === 'Gemini 4 Carbon / Argon / 3.8') return t('Gemini / Carbon / Argon quota', 'Gemini / Carbon / Argon 额度')
      if (raw === 'Gemini 4 Argon / 3.8') return t('Gemini / Argon quota', 'Gemini / Argon 额度')
      if (/^Gemini 4\b/i.test(raw)) return /3\.8/.test(raw) ? t('Gemini 4 / 3.8 quota', 'Gemini 4 / 3.8 额度') : t('Gemini 4 quota', 'Gemini 4 额度')
      if (raw === 'Gemini 3.8 Flash') return t('Gemini 3.8 quota', 'Gemini 3.8 额度')
      return t(`${raw} quota`, `${raw} 额度`)
    }

    const tierBadge = (tier, tierName) => {
      const key = String(tier || '').trim().toUpperCase()
      if (!key) return null
      const mod = key === 'ULTRA' ? ' dsh-agy-tier-ultra'
        : key === 'PRO' ? ' dsh-agy-tier-pro'
          : key === 'ENTERPRISE' ? ' dsh-agy-tier-enterprise' : ''
      return h('span', {
        className: `dsh-agy-tier${mod}`,
        title: tierName || key,
        'data-agy-tier': key,
      }, key)
    }

    const schedBadge = (row) => {
      const p = clampInt(row.priority, 1, 999, 1)
      const w = clampInt(row.weight, 1, 100, 1)
      const label = w > 1 ? `P${p} · ×${w}` : `P${p}`
      return h('span', {
        className: 'dsh-agy-sched',
        'data-agy-sched': `${p}:${w}`,
        title: t(`Priority ${p} · Weight ${w}`, `优先级 ${p} · 权重 ${w}`),
      }, label)
    }

    // ── Account pool components ────────────────────────────────────────────────

    /**
     * Read-only quota drawer of one account: the per-family windows plus the
     * entitled-model note. Values arrive through props; the panel owns the read,
     * the loading flag, and the open/closed state.
     */
    function AccountQuotaDrawer(props) {
      const row = props.row
      const quota = props.quota
      const loading = props.loading === true
      const busy = props.busy === true
      const groups = quota && Array.isArray(quota.groups) ? quota.groups : []
      const planName = (quota && quota.subscriptionName) || row.subscriptionName || ''
      const headTitle = planName
        ? t(`Account quota · ${planName}`, `账号额度 · ${planName}`)
        : t('Account quota', '账号额度')
      const entitled = (quota && Array.isArray(quota.availableModels) && quota.availableModels.length > 0)
        ? quota.availableModels
        : (Array.isArray(row.entitledModels)
          ? row.entitledModels
          : (Array.isArray(row.availableModels) && (row.subscriptionTier || (quota && quota.subscriptionTier)) ? row.availableModels : []))
      const disabledList = (quota && Array.isArray(quota.disabledModels) ? quota.disabledModels : (Array.isArray(row.disabledModels) ? row.disabledModels : []))
      return h('div', { className: 'dsh-agy-quota-drawer', 'data-agy-quota': row.id },
        h('div', { className: 'dsh-agy-quota-head' },
          h('span', { className: 'dsh-agy-quota-title' }, headTitle),
          h(SmallButton, {
            disabled: busy || loading,
            onClick: props.onRefresh,
            className: 'dsh-agy-btn-mini',
          }, loading ? '…' : t('Refresh', '刷新'))),
        !quota && loading
          ? h('div', { className: 'dsh-agy-quota-loading' }, t('Loading…', '读取中…'))
          : quota && quota.status === 'error' && groups.length === 0
            ? h('div', { className: 'dsh-agy-quota-error' }, quota.error || t('Quota is unavailable', '额度不可用'))
            : h('div', { className: 'dsh-agy-list' },
              ...groups.map((group, idx) => h('div', { key: `${group.kind || 'g'}-${idx}`, title: group.description || group.name || '' }, quotaRow(group, quotaGroupLabel(group)))),
              entitled.length > 0
                ? h('div', { className: 'dsh-agy-quota-note' },
                  t(
                    `Entitled models: ${entitled.map((m) => m.name || m.id).join(' · ')}${disabledList.length > 0 ? ` · Disabled on this plan: ${disabledList.join(', ')}` : ''}`,
                    `端点可用模型：${entitled.map((m) => m.name || m.id).join(' · ')}${disabledList.length > 0 ? `（当前订阅未开放 ${disabledList.join(', ')}）` : ''}`,
                  ))
                : null))
    }

    /**
     * One account card: identity, quota toggle, scheduling controls, and the
     * inline sign-in hand-off. Every value it reads arrives through props — the
     * panel keeps the pending, loading, ticket, and draft state.
     */
    function AccountCard(props) {
      const row = props.row
      const id = row.id
      const system = row.system === true
      const isWindows = props.isWindows === true
      const isActive = row.active === true
      const hasVerify = row.verificationRequired === true
      const isTosSuspended = row.tosSuspended === true
      const downgradeAlert = row.downgradeAlert && row.downgradeAlert.acknowledged !== true ? row.downgradeAlert : null
      const authError = (typeof row.authError === 'string' && row.authError.trim().length > 0)
        ? row.authError.trim()
        : (props.quota && props.quota.status === 'error' && typeof props.quota.error === 'string'
          && /401|expired|revoked|unauthorized|invalid_grant/i.test(props.quota.error)
          ? props.quota.error
          : null)
      const cardEntitled = (props.quota && Array.isArray(props.quota.availableModels) && props.quota.availableModels.length > 0)
        ? props.quota.availableModels
        : (Array.isArray(row.entitledModels)
          ? row.entitledModels
          : (Array.isArray(row.availableModels) && row.availableModels.length > 0 && (row.subscriptionTier || (props.quota && props.quota.subscriptionTier))
            ? row.availableModels
            : []))
      const cardDisabled = (props.quota && Array.isArray(props.quota.disabledModels))
        ? props.quota.disabledModels
        : (Array.isArray(row.disabledModels) ? row.disabledModels : [])
      const busy = props.busy === true
      const running = (kind) => props.runningKind === kind
      const ticket = props.ticket
      const cooldowns = Array.isArray(row.cooldowns) ? row.cooldowns : []
      const removeStyle = { padding: '4px 10px', color: '#d9534f', borderColor: 'color-mix(in srgb, #d9534f 30%, transparent)' }
      // Removing the machine account drops this Mac's own login from the list,
      // so it asks once inline before the list is submitted. A declared account
      // is removed on the spot, as before.
      const removeControl = system
        ? (props.confirmingRemove === true
          ? h('span', { className: 'dsh-agy-remove-confirm' },
            h(SmallButton, { variant: 'danger', disabled: busy, onClick: () => props.onConfirmRemove(), style: removeStyle }, running('remove') ? '…' : t('Confirm remove', '确认移除')),
            h(SmallButton, { disabled: busy, onClick: () => props.onCancelRemove() }, t('Cancel', '取消')))
          : h(SmallButton, { variant: 'danger', disabled: busy, onClick: () => props.onAskRemove(), style: removeStyle }, t('Remove', '移除')))
        : h(SmallButton, { variant: 'danger', disabled: busy, onClick: () => props.onRemove(), style: removeStyle }, running('remove') ? '…' : t('Remove', '删除'))
      return h('div', {
        className: 'dsh-agy-account-card',
        'data-agy-account': id,
        ...(isActive ? { 'data-agy-active': 'true' } : {}),
        style: row.enabled === false ? { opacity: 0.68 } : undefined,
      },
        // Main row: avatar + two-line identity on the left, actions in ONE
        // vertically centered cluster on the right (no orphaned sign-in row).
        h('div', { className: 'dsh-agy-account-head' },
          h('div', { className: 'dsh-agy-account-identity' },
            h('span', { className: 'dsh-agy-avatar' }, accountGlyph(system)),
            h('div', { className: 'dsh-agy-account-meta' },
              h('div', { className: 'dsh-agy-account-line' },
                props.editing === true
                  ? h('input', {
                    type: 'text',
                    className: 'dsh-agy-input',
                    value: props.editValue,
                    autoFocus: true,
                    'aria-label': t('Remark', '备注名称'),
                    disabled: busy,
                    onChange: (e) => props.onChangeEditValue(e.target.value ?? ''),
                    onKeyDown: (e) => {
                      if (e.key === 'Enter') { e.preventDefault(); props.onCommitRename() }
                      if (e.key === 'Escape') { props.onCancelRename() }
                    },
                    onBlur: () => props.onCommitRename(),
                    style: { fontWeight: 600, flex: '1 1 180px' },
                  })
                  : h('span', {
                    className: 'dsh-agy-account-title',
                    title: t('Click to edit the remark', '点击修改备注'),
                    onClick: () => props.onBeginRename(),
                  }, accountTitle(row)),
                system ? h('span', { className: 'dsh-agy-badge dsh-agy-badge-system' }, t('Default', '默认')) : null,
                isActive ? h('span', { className: 'dsh-agy-badge dsh-agy-badge-active', 'data-agy-active-badge': 'true' }, t('Preferred', '新会话默认')) : null,
                tierBadge(row.subscriptionTier || (props.quota && props.quota.subscriptionTier), row.subscriptionName || (props.quota && props.quota.subscriptionName)),
                row.authChannel === 'unified'
                  ? h('span', { className: 'dsh-agy-badge', 'data-agy-channel-badge': 'unified', title: t('Antigravity 2.40+ Unified OAuth channel', 'Antigravity 2.40+ Unified 登录通道') }, '2.40+')
                  : null,
                row.dualChannel === true
                  ? h('span', { className: 'dsh-agy-badge', 'data-agy-dual-channel-badge': 'true', title: t('Both Unified (2.40+) and legacy credentials exist for this account', '该账号同时存在 2.40+ Unified 与旧版双通道凭据') }, t('Dual', '双通道'))
                  : null,
                isTosSuspended ? h('span', { className: 'dsh-agy-badge dsh-agy-badge-danger', 'data-agy-tos-badge': 'true' }, t('Suspended', '已封禁')) : null,
                !isTosSuspended && hasVerify ? h('span', { className: 'dsh-agy-badge dsh-agy-badge-warn', 'data-agy-verify-badge': 'true' }, t('Verify', '需验证')) : null,
                !isTosSuspended && !hasVerify && authError ? h('span', { className: 'dsh-agy-badge dsh-agy-badge-warn', 'data-agy-auth-badge': 'true', title: authError }, t('Token expired', '凭据失效')) : null,
                downgradeAlert ? h('span', { className: 'dsh-agy-badge dsh-agy-badge-warn', 'data-agy-downgrade-badge': 'true' }, `${downgradeAlert.fromTier}→${downgradeAlert.toTier}`) : null,
                Array.isArray(row.weeklyWarmupPending) && row.weeklyWarmupPending.length > 0 && row.enabled !== false && signedIn(row) && !isTosSuspended && !hasVerify && !authError
                  ? h('span', {
                    className: 'dsh-agy-badge dsh-agy-badge-warn',
                    'data-agy-warmup-pending': row.weeklyWarmupPending.join(','),
                    title: t(
                      `7-day weekly timer not started: ${row.weeklyWarmupPending.map(weeklyWarmupGroupLabel).join(', ')}`,
                      `7 天周配额倒计时未启动：${row.weeklyWarmupPending.map(weeklyWarmupGroupLabel).join('、')}`,
                    ),
                  }, t('Timer idle', '待预热'))
                  : null,
                schedBadge(row)),
              h('div', { className: 'dsh-agy-account-sub' },
                (!system && !remarkOf(row) && signedIn(row))
                  ? null
                  : h('span', { className: 'dsh-agy-account-email' }, row.email || t('Not signed in', '未登录')),
                h('span', { className: 'dsh-agy-account-sessions' }, t(`${Number(row.sessions) || 0} sessions`, `${Number(row.sessions) || 0} 会话`)),
                isWindows && row.hasRefreshToken === true
                  ? h('span', { 'data-agy-refresh-token': 'true' }, t('Permanent token', '永久凭据'))
                  : null,
                Array.isArray(row.visibleModels) && row.visibleModels.length > 0
                  ? h('span', {}, t(`Routes ${row.visibleModels.length} models`, `限 ${row.visibleModels.length} 个模型`))
                  : (signedIn(row)
                    ? h('span', {}, t('All global models', '跟随全局模型'))
                    : null)))),
          h('div', { className: 'dsh-agy-account-actions' },
            isWindows && !isActive && !isTosSuspended && !hasVerify && !authError && (signedIn(row) || row.hasRefreshToken === true) && typeof props.onSwitchAccount === 'function'
              ? h(SmallButton, {
                variant: 'primary',
                className: 'dsh-agy-btn-row',
                'data-agy-switch-btn': id,
                disabled: busy,
                onClick: () => props.onSwitchAccount(),
              }, running('switch') ? '…' : t('Set default', '设为默认'))
              : null,
            (system || signedIn(row)) ? h('button', {
              type: 'button',
              className: 'dsh-agy-btn dsh-agy-btn-row',
              'aria-pressed': !!props.quotaOpen,
              disabled: busy,
              onClick: () => props.onToggleQuota(),
            }, t('Quota', '额度'), miniChevron(!!props.quotaOpen)) : null,
            props.cliOnlyQuota !== true && typeof props.onWarmup === 'function' && row.enabled !== false && signedIn(row) && !isTosSuspended && !hasVerify && !authError
              ? h(SmallButton, {
                className: 'dsh-agy-btn-row',
                'data-agy-warmup-btn': id,
                title: t('Send a lightweight ping to start untouched 7-day weekly timers on this account', '发送轻量探活请求以启动此账号未开始的 7 天周配额倒计时'),
                disabled: busy,
                onClick: () => props.onWarmup(),
              }, running('warmup') ? '…' : t('Warmup', '预热'))
              : null,
            system ? null : h(SmallButton, { className: 'dsh-agy-btn-row', disabled: busy, onClick: () => props.onToggleEnabled() }, running('toggle') ? '…' : row.enabled === false ? t('Enable', '启用') : t('Disable', '停用')),
            signedIn(row)
              ? h(SmallButton, { className: 'dsh-agy-btn-row', disabled: busy, onClick: () => props.onEdit() }, running('save') ? '…' : t('Edit', '编辑'))
              : h(SmallButton, { className: 'dsh-agy-btn-row', disabled: busy, onClick: () => props.onLogin() }, running('login') ? '…' : t('Sign in', '登录')),
            removeControl)),
        isTosSuspended ? h('div', { role: 'alert', className: 'dsh-agy-health-banner dsh-agy-health-banner-danger', 'data-agy-health-banner': 'tos' },
          h('span', { className: 'dsh-agy-health-banner-text' },
            t('This account is suspended for Terms of Service violation. Switch to another account or submit an appeal.', '该账号因违反服务条款（ToS）已被停用，请切换其他账号或提交申诉。')),
          h('span', { className: 'dsh-agy-health-banner-actions' },
            h('a', {
              href: safeHttpsUrl(row.tosAppealUrl) || DEFAULT_TOS_APPEAL_URL,
              target: '_blank',
              rel: 'noreferrer',
              className: 'dsh-agy-health-link',
              'data-agy-tos-appeal-link': id,
            }, t('Submit appeal', '提交申诉')),
            typeof props.onRecheck === 'function'
              ? h(SmallButton, { className: 'dsh-agy-btn-mini', 'data-agy-recheck-btn': id, disabled: busy, onClick: () => props.onRecheck() }, running('recheck') ? '…' : t('Recheck', '重新检测'))
              : null)) : null,
        hasVerify ? h('div', { role: 'alert', className: 'dsh-agy-health-banner dsh-agy-health-banner-warn', 'data-agy-health-banner': 'verification' },
          h('span', { className: 'dsh-agy-health-banner-text' },
            t('Google requires browser verification before this account can continue.', 'Google 要求在浏览器完成账号验证后才能继续使用。')),
          h('span', { className: 'dsh-agy-health-banner-actions' },
            safeHttpsUrl(row.verificationUrl) ? h('a', {
              href: safeHttpsUrl(row.verificationUrl),
              target: '_blank',
              rel: 'noreferrer',
              className: 'dsh-agy-health-link',
              'data-agy-verify-link': id,
            }, t('Verify account', '前往验证')) : null,
            typeof props.onRecheck === 'function'
              ? h(SmallButton, { className: 'dsh-agy-btn-mini', 'data-agy-recheck-btn': id, disabled: busy, onClick: () => props.onRecheck() }, running('recheck') ? '…' : t('Recheck', '已验证，重新检测'))
              : null)) : null,
        downgradeAlert ? h('div', { role: 'status', className: 'dsh-agy-health-banner dsh-agy-health-banner-warn', 'data-agy-health-banner': 'downgrade' },
          h('span', { className: 'dsh-agy-health-banner-text' },
            t(
              `Subscription downgraded: ${downgradeAlert.fromTier} → ${downgradeAlert.toTier} (models ${downgradeAlert.fromModels} → ${downgradeAlert.toModels}).`,
              `订阅已降级：${downgradeAlert.fromTier} → ${downgradeAlert.toTier}（可用模型 ${downgradeAlert.fromModels} → ${downgradeAlert.toModels}）。`,
            )),
          h('span', { className: 'dsh-agy-health-banner-actions' },
            typeof props.onRecheck === 'function'
              ? h(SmallButton, { className: 'dsh-agy-btn-mini', disabled: busy, onClick: () => props.onRecheck() }, running('recheck') ? '…' : t('Recheck', '重新检测'))
              : null,
            typeof props.onAckDowngrade === 'function'
              ? h(SmallButton, { className: 'dsh-agy-btn-mini', 'data-agy-ack-downgrade-btn': id, disabled: busy, onClick: () => props.onAckDowngrade() }, running('ack-downgrade') ? '…' : t('Dismiss', '知道了'))
              : null)) : null,
        !isTosSuspended && !hasVerify && authError ? h('div', { role: 'alert', className: 'dsh-agy-health-banner dsh-agy-health-banner-warn', 'data-agy-health-banner': 'auth' },
          h('span', { className: 'dsh-agy-health-banner-text' },
            t('OAuth credential expired or was revoked. Sign in again or re-import a fresh backup to refresh this account.', '该账号的 OAuth 凭据已失效或被撤销，请重新登录或重新导入凭据备份以更新状态。')),
          h('span', { className: 'dsh-agy-health-banner-actions' },
            h(SmallButton, { className: 'dsh-agy-btn-mini', disabled: busy, onClick: () => props.onLogin() }, running('login') ? '…' : t('Sign in again', '重新登录')),
            typeof props.onRecheck === 'function'
              ? h(SmallButton, { className: 'dsh-agy-btn-mini', 'data-agy-recheck-btn': id, disabled: busy, onClick: () => props.onRecheck() }, running('recheck') ? '…' : t('Recheck', '重新检测'))
              : null)) : null,
        (cardEntitled.length > 0 || cardDisabled.length > 0) ? h('div', { className: 'dsh-agy-account-models', 'data-agy-account-models': id },
          h('div', { className: 'dsh-agy-account-models-head' },
            h('span', {}, t(`Upstream open models (${cardEntitled.length})`, `上游开放模型 (${cardEntitled.length})`)),
            cardDisabled.length > 0
              ? h('span', {}, t(`Unavailable: ${cardDisabled.join(', ')}`, `未开放：${cardDisabled.join(', ')}`))
              : null),
          h('div', { className: 'dsh-agy-account-models-chips' },
            ...cardEntitled.map((model) => h('span', {
              key: model.id,
              className: 'dsh-agy-model-chip',
              'data-agy-model-chip': model.id,
              title: model.id,
            }, model.name || model.id)),
            ...cardDisabled.map((mid) => h('span', {
              key: `disabled-${mid}`,
              className: 'dsh-agy-model-chip dsh-agy-model-chip-disabled',
              'data-agy-model-disabled': mid,
              title: t('Disabled on this subscription', '当前订阅未开放'),
            }, mid)))) : null,
        props.quotaOpen ? h(AccountQuotaDrawer, {
          row,
          quota: props.quota,
          loading: props.quotaLoading,
          busy,
          onRefresh: () => props.onRefreshQuota(),
        }) : null,
        cooldowns.length > 0 ? h('div', { className: 'dsh-agy-cooldowns' },
          ...cooldowns.map((entry) => h('span', { key: String(entry.family), 'data-agy-cooldown': entry.family },
            t(`${accountFamilyLabel(entry.family)} paused ${cooldownLabel(entry.until)}`, `${accountFamilyLabel(entry.family)} 冷却 ${cooldownLabel(entry.until)}`)))) : null,
        row.error ? h('div', { role: 'alert', className: 'dsh-agy-account-error' }, row.error) : null,
        // Inline sign-in hand-off: authorization link, terminal fallback, and
        // an equal-height code field + primary submit + cancel cluster. Both
        // read-only lines carry their own copy action — each one is a wall of
        // wrapped text that no one should have to drag-select.
        ticket ? h('div', { className: 'dsh-agy-ticket' },
          h('div', { className: 'dsh-agy-inline-row-wrap', 'data-agy-ticket-channel': ticket.channel || 'unified', style: { gap: 6, alignItems: 'center' } },
            h('span', { style: { fontSize: 11, opacity: 0.72 } }, t('Sign-in channel:', '登录通道：')),
            h(SmallButton, {
              className: 'dsh-agy-btn-mini',
              variant: (ticket.channel || 'unified') === 'unified' ? 'primary' : undefined,
              disabled: busy || (ticket.channel || 'unified') === 'unified',
              'data-agy-channel-switch': 'unified',
              onClick: () => props.onLogin('unified'),
            }, t('Unified (2.40+)', 'Unified (2.40+)')),
            h(SmallButton, {
              className: 'dsh-agy-btn-mini',
              variant: ticket.channel === 'legacy' ? 'primary' : undefined,
              disabled: busy || ticket.channel === 'legacy',
              'data-agy-channel-switch': 'legacy',
              onClick: () => props.onLogin('legacy'),
            }, t('Legacy', '旧版个人'))),
          isWindows && !system ? h('div', {
            'data-agy-ticket-isolated-note': 'true',
            style: { fontSize: 11, opacity: 0.72, lineHeight: 1.4 },
          }, t(
            'Isolated sign-in: will not overwrite your default Windows login.',
            '独立凭据登录：不会覆盖本机默认 Windows 账号。',
          )) : null,
          safeHttpsUrl(ticket.url) ? h('div', { className: 'dsh-agy-ticket-row', 'data-agy-ticket': 'link' },
            h('a', {
              href: safeHttpsUrl(ticket.url),
              target: '_blank',
              rel: 'noreferrer',
              className: 'dsh-agy-ticket-link',
            }, safeHttpsUrl(ticket.url)),
            h(CopyButton, {
              kind: 'link',
              text: safeHttpsUrl(ticket.url),
              label: t('Copy sign-in link', '复制授权链接'),
            })) : null,
          ticket.command ? h('div', { className: 'dsh-agy-ticket-row', 'data-agy-ticket': 'command' },
            h('code', { className: 'dsh-agy-ticket-command' }, ticket.command),
            h(CopyButton, {
              kind: 'command',
              text: ticket.command,
              label: t('Copy terminal command', '复制终端命令'),
            })) : null,
          h('div', { className: 'dsh-agy-inline-row-wrap' },
            h('input', {
              type: 'text',
              className: 'dsh-agy-input',
              value: props.code,
              autoComplete: 'off',
              spellCheck: false,
              placeholder: t('Paste authorization code or callback URL', '粘贴授权码或回调完整链接'),
              'aria-label': t('Authorization code', '授权码'),
              disabled: busy,
              onChange: (e) => props.onChangeCode(e.target.value ?? ''),
              onKeyDown: (e) => {
                if (e && e.key === 'Enter' && !busy) props.onSubmitCode()
              },
              style: { flex: '1 1 180px', height: 34, padding: '4px 10px' },
            }),
            h(SmallButton, { variant: 'primary', disabled: busy, onClick: () => props.onSubmitCode(), style: { height: 34, padding: '0 14px' } }, running('code') ? '…' : t('Submit', '提交')),
            props.error ? h(SmallButton, { disabled: busy, 'data-agy-retry-login': id, onClick: () => props.onLogin(ticket.channel), style: { height: 34 } }, running('login') ? '…' : t('New link', '重新获取链接')) : null,
            h(SmallButton, { disabled: busy, onClick: () => props.onCancelLogin(), style: { height: 34, padding: '0 14px' } }, running('cancel') ? '…' : t('Cancel', '取消')))) : null,
        props.error ? h('div', { role: 'alert', className: 'dsh-agy-row-alert' }, props.error) : null,
        props.notice ? h('div', { role: 'status', className: 'dsh-agy-row-notice' }, props.notice) : null)
    }

    /**
     * Editor dialog of one account: remark, scheduling, proxy, context window,
     * routable models, and this run's token usage. The panel owns the draft, so
     * the dialog is a controlled view with no state of its own. A null `row`
     * renders the same closed Modal the panel used to mount directly.
     */
    function AccountEditorModal(props) {
      const row = props.row
      if (row === null) {
        return h(Modal, { open: false, onClose: props.onClose, title: '', closeLabel: t('Close', '关闭') })
      }
      const draft = props.draft
      const busy = props.busy === true
      const running = (kind) => props.runningKind === kind
      const usage = row.usage && typeof row.usage === 'object' ? row.usage : { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
      const pVal = clampInt(draft.priority, 1, 999, 1)
      const wVal = clampInt(draft.weight, 1, 100, 1)
      const setDraft = (patch) => props.onDraftChange(patch)

      return h(Modal, {
        open: true,
        onClose: () => { if (!busy) props.onClose() },
        title: t(`Edit account · ${accountTitle(row)}`, `编辑账号 · ${accountTitle(row)}`),
        closeLabel: t('Close', '关闭'),
        className: 'dsh-agy-modal',
        footer: [
          h(SmallButton, {
            key: 'relogin',
            disabled: busy,
            onClick: () => props.onRelogin(),
            className: 'dsh-agy-btn-dialog-start',
          }, t('Sign in again', '重新登录')),
          (signedIn(row) || row.hasRefreshToken === true) && typeof props.onExportBackup === 'function'
            ? h(SmallButton, {
              key: 'export-backup',
              disabled: busy,
              'data-agy-export-backup-btn': row.id,
              onClick: () => props.onExportBackup(),
              className: 'dsh-agy-btn-dialog',
            }, running('export') ? '…' : t('Export backup', '导出备份'))
            : null,
          h(SmallButton, {
            key: 'cancel',
            disabled: busy,
            onClick: () => props.onClose(),
            className: 'dsh-agy-btn-dialog',
          }, t('Cancel', '取消')),
          h(SmallButton, {
            key: 'save',
            variant: 'primary',
            disabled: busy,
            onClick: () => props.onSave(),
            className: 'dsh-agy-btn-dialog',
          }, running('save') ? '…' : t('Save', '保存')),
        ].filter(Boolean),
      },
      h('div', { className: 'dsh-agy-editor-modal', 'data-agy-editor-modal': row.id },
        h('label', { className: 'dsh-agy-inline-row' },
          h('span', { className: 'dsh-agy-label' }, t('Remark', '备注名称')),
          h('input', {
            type: 'text',
            className: 'dsh-agy-input',
            value: draft.remark,
            'aria-label': t('Account remark', '账号备注'),
            placeholder: signedIn(row) ? row.email : t('Optional display name', '可选，留空默认显示邮箱'),
            disabled: busy,
            onChange: (event) => setDraft({ remark: event.target.value ?? '' }),
            style: { flex: '1 1 200px', height: 34 },
          })),
        h('div', { className: 'dsh-agy-grid2' },
          h('div', { className: 'dsh-agy-stat-box' },
            h('span', { className: 'dsh-agy-stat-label' }, t('Priority', '优先级')),
            h('div', { className: 'dsh-agy-stepper' },
              h('button', {
                type: 'button',
                className: 'dsh-agy-step-btn',
                'aria-label': t('Raise priority', '提高优先级'),
                disabled: busy || pVal <= 1,
                onClick: () => setDraft({ priority: Math.max(1, pVal - 1) }),
              }, '−'),
              h('input', {
                type: 'number',
                min: 1,
                max: 999,
                className: 'dsh-agy-input dsh-agy-number-input',
                'aria-label': t('Priority', '优先级'),
                value: String(draft.priority),
                disabled: busy,
                onChange: (event) => setDraft({ priority: event.target.value === '' ? 1 : clampInt(event.target.value, 1, 999, pVal) }),
              }),
              h('button', {
                type: 'button',
                className: 'dsh-agy-step-btn',
                'aria-label': t('Lower priority', '降低优先级'),
                disabled: busy || pVal >= 999,
                onClick: () => setDraft({ priority: Math.min(999, pVal + 1) }),
              }, '+')),
            h('p', { className: 'dsh-agy-stat-hint' }, t('Smaller runs first (1 > 2)', '数值越小越优先调度（1 优先于 2）'))),
          h('div', { className: 'dsh-agy-stat-box' },
            h('span', { className: 'dsh-agy-stat-label' }, t('Weight', '权重')),
            h('div', { className: 'dsh-agy-stepper' },
              h('button', {
                type: 'button',
                className: 'dsh-agy-step-btn',
                'aria-label': t('Decrease weight', '减小权重'),
                disabled: busy || wVal <= 1,
                onClick: () => setDraft({ weight: Math.max(1, wVal - 1) }),
              }, '−'),
              h('input', {
                type: 'number',
                min: 1,
                max: 100,
                className: 'dsh-agy-input dsh-agy-number-input',
                'aria-label': t('Weight', '权重'),
                value: String(draft.weight),
                disabled: busy,
                onChange: (event) => setDraft({ weight: event.target.value === '' ? 1 : clampInt(event.target.value, 1, 100, wVal) }),
              }),
              h('button', {
                type: 'button',
                className: 'dsh-agy-step-btn',
                'aria-label': t('Increase weight', '增大权重'),
                disabled: busy || wVal >= 100,
                onClick: () => setDraft({ weight: Math.min(100, wVal + 1) }),
              }, '+')),
            h('p', { className: 'dsh-agy-stat-hint' }, t('Load share within same priority', '同优先级下按权重比例分配会话')))),
        h('label', { className: 'dsh-agy-inline-row' },
          h('span', { className: 'dsh-agy-label' }, t('Proxy', '代理')),
          h('input', {
            type: 'text',
            className: 'dsh-agy-input',
            value: draft.proxy,
            'aria-label': t('Proxy', '代理'),
            placeholder: t('http://host:port or socks5://host:port', 'http://主机:端口 或 socks5://主机:端口'),
            disabled: busy,
            onChange: (event) => setDraft({ proxy: event.target.value ?? '' }),
            style: { flex: '1 1 160px', height: 34 },
          })),
        h('div', { className: 'dsh-agy-inline-row-wrap' },
          h('span', { className: 'dsh-agy-label' }, t('Window', '上下文')),
          ...windowOptions().map((option) => h('button', {
            key: String(option.value),
            type: 'button',
            className: 'dsh-agy-btn dsh-agy-btn-row',
            'aria-pressed': draft.contextWindow === option.value,
            disabled: busy,
            onClick: () => setDraft({ contextWindow: option.value }),
            style: { fontWeight: draft.contextWindow === option.value ? 500 : 400 },
          }, option.value === 0 ? t('Follow global default', '跟随全局默认') : option.label))),
        h(MS.ModelSelectionBlock, {
          adapter: antigravityAccountAdapter(props.client, row.id, t('Routable models', '账号调度模型')),
          disabled: busy,
          compact: true,
          draftIds: draft.visibleModels,
          onDraftChange: (nextIds) => setDraft({ visibleModels: nextIds }),
        }),
        h('div', { className: 'dsh-agy-usage' },
          h('span', {}, t(`Input ${tokens(usage.inputTokens)}`, `输入 ${tokens(usage.inputTokens)}`)),
          h('span', {}, t(`Output ${tokens(usage.outputTokens)}`, `输出 ${tokens(usage.outputTokens)}`)),
          h('span', {}, t(`Total ${tokens(usage.totalTokens)} this run`, `本次运行合计 ${tokens(usage.totalTokens)}`))),
        Array.isArray(row.tierHistory) && row.tierHistory.length > 0
          ? h('div', { className: 'dsh-agy-tier-history', 'data-agy-tier-history': row.id },
            h('span', { className: 'dsh-agy-tier-history-title' }, t('Tier history', '订阅变化记录')),
            h('div', { className: 'dsh-agy-tier-history-items' },
              ...row.tierHistory.slice(-5).map((entry, idx) => h('span', { key: `${entry.at || idx}-${idx}` },
                `${entry.tier}${Number.isFinite(entry.modelCount) ? ` (${entry.modelCount})` : ''}${typeof entry.at === 'string' ? ` · ${entry.at.slice(0, 10)}` : ''}`))))
          : null,
        props.error ? h('div', { role: 'alert', className: 'dsh-agy-row-alert' }, props.error) : null,
        props.notice ? h('div', { role: 'status', className: 'dsh-agy-row-notice', 'data-agy-editor-notice': row.id }, props.notice) : null))
    }

    /**
     * Account pool panel: one block per configured Antigravity account with its
     * sign-in state, open cooldowns, and live enable switch, plus the
     * interactive sign-in hand-off (authorization URL, terminal fallback, and
     * the code the browser shows).
     *
     * The Host replaces the whole account list instead of patching one entry,
     * so every mutation rebuilds the complete profile list from the rows the
     * status reported — this Mac's own `system: true` row included. `home` and
     * `env` do not travel in `AccountStatus` in full: an empty `home` keeps the
     * directory under the plugin home and an empty `env` adds no variables. The
     * machine row is always enabled, so it carries no switch, but its remark is
     * editable and dropping it from the list is how the user stops using this
     * Mac's own login.
     *
     * The panel owns every piece of state; its cards, quota drawer, and editor
     * dialog are controlled views that read props and report one callback.
     */
    function AccountsPanel(props) {
      // A status without an account list means "not loaded yet", never "no
      // accounts": every action waits and says so instead of saving an empty
      // list over this Mac's own login.
      const listLoaded = accountsLoaded(props.accounts)
      const rows = Array.isArray(props.accounts) ? props.accounts : []
      const isWindows = props.platform === 'win32' || rows.some((entry) => entry !== null && typeof entry === 'object' && typeof entry.active === 'boolean')
      const [draftRemark, setDraftRemark] = React.useState('')
      const [draftError, setDraftError] = React.useState(null)
      const [pending, setPending] = React.useState(null)
      const [panelError, setPanelError] = React.useState(null)
      const [panelNotice, setPanelNotice] = React.useState(null)
      const [importOpen, setImportOpen] = React.useState(false)
      const [importRemark, setImportRemark] = React.useState('')
      const [importContent, setImportContent] = React.useState('')
      const [tickets, setTickets] = React.useState({})
      const [codes, setCodes] = React.useState({})
      const [rowErrors, setRowErrors] = React.useState({})
      const [rowNotices, setRowNotices] = React.useState({})
      const [editingId, setEditingId] = React.useState(null)
      const [editValue, setEditValue] = React.useState('')
      const [editorId, setEditorId] = React.useState(null)
      const [drafts, setDrafts] = React.useState({})
      const [quotas, setQuotas] = React.useState({})
      const [openQuotas, setOpenQuotas] = React.useState({})
      const [quotaLoading, setQuotaLoading] = React.useState({})
      // The machine row asks for a second click before its login leaves the list.
      const [confirmRemoveId, setConfirmRemoveId] = React.useState(null)
      const editingRef = React.useRef(null)

      const busyId = pending === null ? null : pending.id
      const busy = busyId !== null
      const running = (id, kind) => busyId === id && pending.kind === kind
      const remember = (setter, id, value) => setter((prev) => ({ ...prev, [id]: value }))
      const messageOf = (error) => (error instanceof Error ? error.message : String(error))

      /**
       * Every profile rebuilt from the status rows, machine row included: the
       * account list is the whole truth, so a save that dropped this Mac's own
       * entry would silently delete its login. `home` and `env` are carried
       * through verbatim so toggling one account never rewrites another
       * account's root or proxy binding, and the machine row keeps `system`.
       */
      const profiles = () => rows
        .filter((row) => row !== null && typeof row === 'object')
        .map((row) => ({
          id: row.id,
          displayName: storedDisplayName(row),
          home: typeof row.home === 'string' ? row.home : '',
          enabled: row.system === true ? true : row.enabled !== false,
          env: row.env !== null && typeof row.env === 'object' && !Array.isArray(row.env) ? { ...row.env } : {},
          contextWindow: Number(row.contextWindow) || 0,
          ...row.system === true ? { system: true } : {},
          visibleModels: Array.isArray(row.visibleModels) ? row.visibleModels.filter((entry) => typeof entry === 'string') : [],
          priority: clampInt(row.priority, 1, 999, 1),
          weight: clampInt(row.weight, 1, 100, 1),
        }))

      /** Replace the declared list and adopt the status the Host reports back. */
      const apply = async (id, kind, accounts) => {
        if (!accountsLoaded(props.accounts)) {
          setPanelError(messageOf(accountsNotLoaded()))
          return false
        }
        setPending({ id, kind })
        setPanelError(null)
        try {
          const status = await props.client.configure({ accounts })
          if (typeof props.onStatus === 'function') props.onStatus(status)
          return true
        } catch (error) {
          setPanelError(messageOf(error))
          return false
        } finally {
          setPending(null)
        }
      }

      const toggleRow = (row) => {
        const next = profiles().map((profile) => profile.id === row.id ? { ...profile, enabled: row.enabled === false } : profile)
        void apply(row.id, 'toggle', next)
      }

      const removeRow = (row) => {
        setConfirmRemoveId(null)
        void apply(row.id, 'remove', profiles().filter((profile) => profile.id !== row.id))
      }

      const askRemove = (row) => {
        if (busy) return
        remember(setRowErrors, row.id, null)
        setConfirmRemoveId(row.id)
      }

      const addSystemRow = () => {
        setDraftError(null)
        void apply(USE_SYSTEM_PENDING, 'add-system', [
          {
            id: SYSTEM_ACCOUNT_ID,
            system: true,
            displayName: '',
            home: '',
            enabled: true,
            env: {},
            contextWindow: 0,
            visibleModels: [],
            priority: 1,
            weight: 1,
          },
          ...profiles(),
        ])
      }

      const beginRename = (row) => {
        if (busy) return
        editingRef.current = row.id
        setEditingId(row.id)
        setEditValue(storedDisplayName(row))
      }

      const cancelRename = () => {
        editingRef.current = null
        setEditingId(null)
      }

      const commitRename = (row) => {
        if (editingRef.current !== row.id) return
        editingRef.current = null
        setEditingId(null)
        const remark = cleanRemark(editValue)
        if ([...remark].length > REMARK_LIMIT) {
          remember(setRowErrors, row.id, t('Use at most 64 characters', '备注最多 64 个字符'))
          return
        }
        remember(setRowErrors, row.id, null)
        if (remark === storedDisplayName(row)) return
        const displayName = row.system === true && remark === SYSTEM_ACCOUNT_LABEL ? '' : remark
        const next = profiles().map((profile) => profile.id === row.id ? { ...profile, displayName } : profile)
        void apply(row.id, 'rename', next)
      }

      const addRow = () => {
        const remark = cleanRemark(draftRemark)
        if ([...remark].length > REMARK_LIMIT) {
          setDraftError(t('Use at most 64 characters', '备注最多 64 个字符'))
          return
        }
        const id = freshAccountId(rows)
        setDraftError(null)
        void apply(ADD_PENDING, 'add', [...profiles(), { id, displayName: remark, home: '', enabled: true, env: {} }])
          .then((done) => { if (done) setDraftRemark('') })
      }

      const beginLogin = async (row, channel) => {
        setPending({ id: row.id, kind: 'login' })
        remember(setRowErrors, row.id, null)
        remember(setRowNotices, row.id, null)
        try {
          const req = channel === 'unified' || channel === 'legacy'
            ? { accountId: row.id, channel }
            : { accountId: row.id }
          const ticket = await props.client.login(req)
          // Record prior email & auth channel so re-login or upgrading from
          // legacy to 2.40+ is never closed prematurely by the email poller.
          remember(setTickets, row.id, {
            url: ticket.url,
            command: ticket.command,
            channel: ticket.channel || channel || 'unified',
            initialEmail: typeof row.email === 'string' ? row.email : '',
            initialChannel: typeof row.authChannel === 'string' ? row.authChannel : '',
          })
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const submitCode = async (row) => {
        const code = (codes[row.id] || '').trim()
        if (code.length === 0) {
          remember(setRowErrors, row.id, t('Paste the authorization code first', '请先粘贴授权码'))
          return
        }
        setPending({ id: row.id, kind: 'code' })
        remember(setRowErrors, row.id, null)
        remember(setRowNotices, row.id, null)
        try {
          const result = await props.client.loginCode({ accountId: row.id, code })
          if (result !== null && typeof result === 'object' && result.ok === true) {
            remember(setTickets, row.id, null)
            remember(setCodes, row.id, '')
            remember(setRowNotices, row.id, result.email ? t(`Signed in as ${result.email}`, `已登录 ${result.email}`) : t('Signed in', '已登录'))
            const status = await props.client.status()
            if (typeof props.onStatus === 'function') props.onStatus(status)
          } else {
            remember(setRowErrors, row.id, (result && result.error) || t('The sign-in did not finish', '登录未完成'))
          }
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const cancelLogin = async (row) => {
        setPending({ id: row.id, kind: 'cancel' })
        remember(setRowErrors, row.id, null)
        try {
          const status = await props.client.cancelLogin({ accountId: row.id })
          remember(setTickets, row.id, null)
          remember(setCodes, row.id, '')
          if (typeof props.onStatus === 'function' && status !== null && typeof status === 'object') props.onStatus(status)
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const draftFor = (row) => drafts[row.id] || baseDraft(row)
      const setDraft = (id, patch) => setDrafts((prev) => {
        const row = rows.find((item) => item.id === id) || { id, label: '', env: {}, visibleModels: [], contextWindow: 0, priority: 1, weight: 1 }
        const base = prev[id] || baseDraft(row)
        return { ...prev, [id]: { ...base, ...patch } }
      })

      const loadAccountQuota = (row, force) => {
        remember(setQuotaLoading, row.id, true)
        props.client.quota({ accountId: row.id, force: force === true }).then((snapshot) => {
          setQuotas((prev) => ({ ...prev, [row.id]: snapshot }))
          if (snapshot && ((snapshot.status === 'ok' && (snapshot.subscriptionTier || snapshot.availableModels))
            || snapshot.status === 'error'
            || snapshot.verificationRequired === true
            || snapshot.tosSuspended === true
            || snapshot.downgradeAlert !== undefined)) {
            props.client.status().then((next) => {
              if (typeof props.onStatus === 'function') props.onStatus(next)
            }).catch(() => undefined)
          }
        }).catch((error) => {
          setQuotas((prev) => ({ ...prev, [row.id]: { status: 'error', groups: [], error: messageOf(error) } }))
        }).finally(() => {
          remember(setQuotaLoading, row.id, false)
        })
      }

      const toggleAccountQuota = (row) => {
        const nextOpen = !openQuotas[row.id]
        remember(setOpenQuotas, row.id, nextOpen)
        if (nextOpen && quotas[row.id] === undefined) {
          loadAccountQuota(row, false)
        }
      }

      const openEditor = (row) => {
        remember(setRowErrors, row.id, null)
        setEditorId(row.id)
        setDrafts((prev) => ({ ...prev, [row.id]: baseDraft(row) }))
      }

      const closeEditor = () => setEditorId(null)

      const saveEditor = async (row) => {
        const draft = draftFor(row)
        const remark = cleanRemark(draft.remark)
        if ([...remark].length > REMARK_LIMIT) {
          remember(setRowErrors, row.id, t(`Keep the remark under ${REMARK_LIMIT} characters`, `备注名称最多 ${REMARK_LIMIT} 个字符`))
          return
        }
        let env
        try {
          env = envWithProxy(row.env, draft.proxy)
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
          return
        }
        const contextWindow = Number(draft.contextWindow) || 0
        const priority = clampInt(draft.priority, 1, 999, 1)
        const weight = clampInt(draft.weight, 1, 100, 1)
        const visibleModels = Array.isArray(draft.visibleModels) ? [...draft.visibleModels] : []
        remember(setRowErrors, row.id, null)
        // The machine row is one entry of the same list: its edit and a
        // declared account's edit both travel through `accounts`, so saving
        // never splits the list across two wire fields.
        const displayName = row.system === true && remark === SYSTEM_ACCOUNT_LABEL ? '' : remark
        const next = profiles().map((profile) => profile.id === row.id ? { ...profile, displayName, env, contextWindow, visibleModels, priority, weight } : profile)
        const saved = await apply(row.id, 'save', next)
        if (saved) setEditorId(null)
      }

      const switchAccount = async (row) => {
        if (typeof props.client.switchAccount !== 'function') return
        setPending({ id: row.id, kind: 'switch' })
        setPanelError(null)
        setPanelNotice(null)
        remember(setRowErrors, row.id, null)
        remember(setRowNotices, row.id, null)
        try {
          const status = await props.client.switchAccount({ accountId: row.id })
          if (typeof props.onStatus === 'function' && status !== null && typeof status === 'object') props.onStatus(status)
          remember(setRowNotices, row.id, t('Switched — this account is now active', '已切换为当前生效账号（无需重启 DSH）'))
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const snapshotCurrent = async () => {
        if (typeof props.client.snapshotAccount !== 'function') return
        setPending({ id: SNAPSHOT_PENDING, kind: 'snapshot' })
        setPanelError(null)
        setPanelNotice(null)
        try {
          const remark = cleanRemark(draftRemark)
          const result = await props.client.snapshotAccount(remark.length > 0 ? { displayName: remark } : undefined)
          if (result && result.status && typeof props.onStatus === 'function') props.onStatus(result.status)
          setDraftRemark('')
          setPanelNotice(t(
            `Saved permanent credential for ${result && result.email ? result.email : 'current account'}`,
            `已备份当前登录账号的永久凭据：${result && result.email ? result.email : '当前账号'}`,
          ))
        } catch (error) {
          setPanelError(messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const submitImport = async () => {
        if (typeof props.client.importCredential !== 'function') return
        const content = importContent.trim()
        if (content.length === 0) {
          setPanelError(t('Paste credential JSON or a local backup file path first', '请先粘贴凭据 JSON 或填入本机备份文件路径'))
          return
        }
        const remark = cleanRemark(importRemark)
        if ([...remark].length > REMARK_LIMIT) {
          setPanelError(t(`Use at most ${REMARK_LIMIT} characters`, `备注最多 ${REMARK_LIMIT} 个字符`))
          return
        }
        setPending({ id: IMPORT_PENDING, kind: 'import' })
        setPanelError(null)
        setPanelNotice(null)
        try {
          const result = await props.client.importCredential({
            content,
            ...(remark.length > 0 ? { displayName: remark } : {}),
          })
          if (result && result.status && typeof props.onStatus === 'function') props.onStatus(result.status)
          setImportContent('')
          setImportRemark('')
          setImportOpen(false)
          setPanelNotice(t(
            `Imported permanent credential for ${result && result.email ? result.email : 'account'}`,
            `已导入账号永久凭据：${result && result.email ? result.email : '账号'}`,
          ))
        } catch (error) {
          setPanelError(messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const exportBackup = async (row) => {
        if (typeof props.client.exportCredential !== 'function') return
        setPending({ id: row.id, kind: 'export' })
        remember(setRowErrors, row.id, null)
        remember(setRowNotices, row.id, null)
        try {
          const result = await props.client.exportCredential({ accountId: row.id })
          const savedPath = result && typeof result.filePath === 'string' ? result.filePath : ''
          remember(setRowNotices, row.id, savedPath
            ? t(`Exported backup to ${savedPath}`, `已安全导出凭据备份至：${savedPath}`)
            : t('Exported credential backup', '已安全导出凭据备份'))
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const recheckAccount = async (row) => {
        if (typeof props.client.recheckAccount !== 'function') return
        setPending({ id: row.id, kind: 'recheck' })
        remember(setRowErrors, row.id, null)
        remember(setRowNotices, row.id, null)
        try {
          const result = await props.client.recheckAccount({ accountId: row.id })
          if (result && result.status && typeof props.onStatus === 'function') props.onStatus(result.status)
          if (result && result.quota) {
            setQuotas((prev) => ({ ...prev, [row.id]: result.quota }))
          }
          const q = result && result.quota
          if (q && q.tosSuspended === true) {
            remember(setRowErrors, row.id, t('Account is still suspended for ToS violation', '该账号仍处于服务条款（ToS）停用状态'))
          } else if (q && q.verificationRequired === true) {
            remember(setRowErrors, row.id, t('Verification is still required — complete it in your browser first', '仍需完成浏览器验证，请先点击「前往验证」'))
          } else if (q && q.status === 'error') {
            remember(setRowErrors, row.id, q.error || t('Recheck failed', '重新检测失败'))
          } else {
            remember(setRowNotices, row.id, t('Recheck passed — account is healthy', '重新检测通过，账号状态正常'))
          }
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const ackDowngrade = async (row) => {
        if (typeof props.client.ackDowngrade !== 'function') return
        setPending({ id: row.id, kind: 'ack-downgrade' })
        remember(setRowErrors, row.id, null)
        try {
          const status = await props.client.ackDowngrade({ accountId: row.id })
          if (typeof props.onStatus === 'function' && status !== null && typeof status === 'object') props.onStatus(status)
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const warmupAccount = async (row) => {
        if (busy || typeof props.client.quotaWarmup !== 'function') return
        setPending({ id: row.id, kind: 'warmup' })
        remember(setRowErrors, row.id, null)
        remember(setRowNotices, row.id, null)
        try {
          const summary = await props.client.quotaWarmup({ accountId: row.id })
          const outcome = formatWarmupOutcome(summary)
          if (outcome.isError) remember(setRowErrors, row.id, outcome.text)
          else remember(setRowNotices, row.id, outcome.text)
          const status = await props.client.status().catch(() => null)
          if (status && typeof props.onStatus === 'function') props.onStatus(status)
          if (openQuotas[row.id]) void loadAccountQuota(row, true)
        } catch (error) {
          remember(setRowErrors, row.id, messageOf(error))
        } finally {
          setPending(null)
        }
      }

      const warmupAll = async () => {
        if (busy || typeof props.client.quotaWarmup !== 'function') return
        setPending({ id: WARMUP_ALL_PENDING, kind: 'warmup' })
        setPanelError(null)
        setPanelNotice(null)
        try {
          const summary = await props.client.quotaWarmup({})
          const outcome = formatWarmupOutcome(summary)
          if (outcome.isError) setPanelError(outcome.text)
          else setPanelNotice(outcome.text)
          const status = await props.client.status().catch(() => null)
          if (status && typeof props.onStatus === 'function') props.onStatus(status)
        } catch (error) {
          setPanelError(messageOf(error))
        } finally {
          setPending(null)
        }
      }

      // Clear stale cached quota drawers when the parent SettingsCard runs an explicit Refresh.
      const openQuotasRef = React.useRef(openQuotas)
      openQuotasRef.current = openQuotas
      const rowsRef = React.useRef(rows)
      rowsRef.current = rows
      React.useEffect(() => {
        if (!props.refreshNonce) return
        setQuotas({})
        const openMap = openQuotasRef.current || {}
        for (const item of rowsRef.current) {
          if (item && openMap[item.id]) {
            loadAccountQuota(item, true)
          }
        }
      }, [props.refreshNonce])

      // Hydrate keychain emails on mount and auto-detect external terminal sign-ins while any ticket is open.
      const openTicketIds = Object.keys(tickets).filter((key) => tickets[key] !== null && tickets[key] !== undefined).join(',')
      React.useEffect(() => {
        if (!listLoaded) return undefined
        if (typeof props.client.accounts !== 'function') return undefined
        let live = true
        let inFlight = false
        const startedAt = Date.now()
        const maxPollMs = 15 * 60 * 1000
        const syncEmails = async () => {
          if (!live || inFlight) return
          inFlight = true
          try {
            const freshAccounts = await props.client.accounts()
            if (!live || !Array.isArray(freshAccounts)) return
            let completedEmail = null
            let completedId = null
            for (const item of freshAccounts) {
              const activeTicket = item ? tickets[item.id] : null
              const initialEmail = activeTicket && typeof activeTicket.initialEmail === 'string' ? activeTicket.initialEmail : ''
              const initialChannel = activeTicket && typeof activeTicket.initialChannel === 'string' ? activeTicket.initialChannel : ''
              const currentChannel = item && typeof item.authChannel === 'string' ? item.authChannel : ''
              const emailChanged = typeof item?.email === 'string' && item.email.length > 0 && item.email !== initialEmail
              const channelChanged = typeof item?.email === 'string' && item.email.length > 0 && currentChannel.length > 0 && currentChannel !== initialChannel
              if (item && activeTicket && (emailChanged || channelChanged)) {
                completedId = item.id
                completedEmail = item.email
              }
            }
            if (completedId !== null) {
              remember(setTickets, completedId, null)
              remember(setCodes, completedId, '')
              remember(setRowNotices, completedId, t(`Signed in as ${completedEmail}`, `已登录 ${completedEmail}`))
            }
            const status = await props.client.status()
            if (live && typeof props.onStatus === 'function') props.onStatus(status)
          } catch { /* ignore transient poll errors */ } finally {
            inFlight = false
          }
        }
        void syncEmails()
        if (openTicketIds.length === 0) return () => { live = false }
        const handle = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          if (Date.now() - startedAt > maxPollMs) {
            clearInterval(handle)
            return
          }
          void syncEmails()
        }, 2500)
        if (typeof handle?.unref === 'function') handle.unref()
        return () => {
          live = false
          clearInterval(handle)
        }
      }, [openTicketIds, listLoaded])

      const activeEditorRow = editorId === null ? null : (rows.filter((entry) => entry && entry.id === editorId)[0] || null)
      const hasSystem = rows.some((entry) => entry !== null && typeof entry === 'object' && entry.system === true)
      const supportsQuotaWarmup = typeof props.client.quotaWarmup === 'function' && props.cliOnlyQuota !== true
      const hasWarmableRow = rows.some((entry) => entry !== null && typeof entry === 'object' && entry.enabled !== false && signedIn(entry) && entry.tosSuspended !== true && entry.verificationRequired !== true && !(typeof entry.authError === 'string' && entry.authError.trim().length > 0))
      const shownError = listLoaded ? panelError : messageOf(accountsNotLoaded())

      return h('div', { className: 'dsh-agy-accounts' },
        h('div', { className: 'dsh-agy-accounts-head' },
          h('span', { className: 'dsh-agy-accounts-title' }, t('Accounts', '账号')),
          h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: 8 } },
            supportsQuotaWarmup && listLoaded && hasWarmableRow
              ? h(SmallButton, {
                className: 'dsh-agy-btn-mini',
                'data-agy-warmup-all-btn': 'true',
                title: t('Warm all eligible accounts whose 7-day weekly quota timer has not started yet', '一键预热所有未开始 7 天周配额倒计时的健康账号'),
                disabled: busy,
                onClick: () => void warmupAll(),
              }, running(WARMUP_ALL_PENDING, 'warmup') ? t('Warming…', '预热中…') : t('Warmup all', '一键预热'))
              : null,
            h('span', { className: 'dsh-agy-count' }, listLoaded ? t(`${rows.length} configured`, `共 ${rows.length} 个`) : '—'))),
        isWindows && listLoaded ? h('div', { className: 'dsh-agy-win-toolbar', 'data-agy-win-toolbar': 'true' },
          h('p', { className: 'dsh-agy-win-toolbar-note' },
            t(
              'Windows concurrent multi-account: each added or imported account runs in its own isolated credential file. Switch accounts per conversation from the Quota panel beside the composer, or back up / import credentials here.',
              'Windows 多账号并发隔离：每个新增或导入的账号均使用独立凭据文件并行运行，互不干扰。可在输入框右侧「额度」面板按会话一键切换账号，也可在此备份本机登录或导入凭据。',
            )),
          h('div', { className: 'dsh-agy-win-toolbar-actions' },
            typeof props.client.snapshotAccount === 'function'
              ? h(SmallButton, {
                className: 'dsh-agy-btn-row',
                'data-agy-snapshot-btn': 'true',
                disabled: busy,
                onClick: () => void snapshotCurrent(),
              }, running(SNAPSHOT_PENDING, 'snapshot') ? '…' : t('Backup current login', '备份当前登录'))
              : null,
            typeof props.client.importCredential === 'function'
              ? h(SmallButton, {
                className: 'dsh-agy-btn-row',
                'data-agy-import-toggle': 'true',
                'aria-expanded': importOpen,
                disabled: busy,
                onClick: () => {
                  const nextOpen = !importOpen
                  setImportOpen(nextOpen)
                  if (!nextOpen) { setImportContent(''); setImportRemark('') }
                  setPanelError(null)
                },
              }, importOpen ? t('Hide import', '收起导入') : t('Import backup', '导入凭据备份'))
              : null)) : null,
        importOpen ? h('div', { className: 'dsh-agy-import-box', 'data-agy-import-box': 'true' },
          h('input', {
            type: 'text',
            className: 'dsh-agy-input',
            value: importRemark,
            placeholder: t('Remark (optional, defaults to email prefix)', '账号备注（可选，留空自动使用邮箱前缀）'),
            'aria-label': t('Import remark', '导入账号备注'),
            disabled: busy,
            onChange: (e) => setImportRemark(e.target.value ?? ''),
            style: { height: 34 },
          }),
          h('textarea', {
            className: 'dsh-agy-textarea',
            value: importContent,
            autoComplete: 'off',
            spellCheck: false,
            placeholder: t(
              'Paste OAuth JSON, agy_cred.ps1 backup JSON, or an absolute local backup file path',
              '粘贴 OAuth JSON、agy_cred.ps1 备份 JSON，或直接填入本机备份文件绝对路径',
            ),
            'aria-label': t('Credential JSON or backup file path', '凭据 JSON 或备份文件路径'),
            disabled: busy,
            onChange: (e) => { setImportContent(e.target.value ?? ''); setPanelError(null) },
          }),
          h('div', { className: 'dsh-agy-inline-row-wrap' },
            h(SmallButton, {
              variant: 'primary',
              'data-agy-import-submit': 'true',
              disabled: busy,
              onClick: () => void submitImport(),
              style: { height: 32, padding: '0 14px' },
            }, running(IMPORT_PENDING, 'import') ? '…' : t('Import credential', '确认导入')),
            h(SmallButton, {
              disabled: busy,
              onClick: () => { setImportOpen(false); setImportContent(''); setImportRemark('') },
              style: { height: 32, padding: '0 12px' },
            }, t('Cancel', '取消')))) : null,
        panelNotice ? h('div', { role: 'status', className: 'dsh-agy-row-notice', 'data-agy-panel-notice': 'true' }, panelNotice) : null,
        h('div', { className: 'dsh-agy-account-list' }, ...rows.map((row) => h(AccountCard, {
          key: row.id,
          row,
          isWindows,
          busy,
          runningKind: busyId === row.id ? pending.kind : null,
          editing: editingId === row.id,
          editValue,
          quotaOpen: !!openQuotas[row.id],
          quota: quotas[row.id],
          quotaLoading: !!quotaLoading[row.id],
          ticket: tickets[row.id],
          code: codes[row.id] || '',
          error: editorId === row.id ? null : (rowErrors[row.id] || null),
          notice: rowNotices[row.id] || null,
          onSwitchAccount: typeof props.client.switchAccount === 'function' ? () => void switchAccount(row) : undefined,
          onRecheck: typeof props.client.recheckAccount === 'function' ? () => void recheckAccount(row) : undefined,
          onAckDowngrade: typeof props.client.ackDowngrade === 'function' ? () => void ackDowngrade(row) : undefined,
          onWarmup: typeof props.client.quotaWarmup === 'function' ? () => void warmupAccount(row) : undefined,
          cliOnlyQuota: props.cliOnlyQuota === true,
          onToggleQuota: () => toggleAccountQuota(row),
          onRefreshQuota: () => loadAccountQuota(row, true),
          onToggleEnabled: () => toggleRow(row),
          onRemove: () => removeRow(row),
          confirmingRemove: confirmRemoveId === row.id,
          onAskRemove: () => askRemove(row),
          onConfirmRemove: () => removeRow(row),
          onCancelRemove: () => setConfirmRemoveId(null),
          onEdit: () => openEditor(row),
          onLogin: (channel) => void beginLogin(row, channel),
          onSubmitCode: () => void submitCode(row),
          onCancelLogin: () => void cancelLogin(row),
          onChangeCode: (value) => remember(setCodes, row.id, value),
          onBeginRename: () => beginRename(row),
          onCommitRename: () => commitRename(row),
          onCancelRename: () => cancelRename(),
          onChangeEditValue: (value) => setEditValue(value),
        }))),
        // Input and button are pixel-level equal height (34px each).
        h('div', { className: 'dsh-agy-inline-row' },
          h('input', {
            type: 'text',
            className: 'dsh-agy-input',
            value: draftRemark,
            placeholder: t('Remark (optional)', '备注名称（可选）'),
            'aria-label': t('Remark (optional)', '备注名称（可选）'),
            disabled: busy || !listLoaded,
            onChange: (e) => { setDraftRemark(e.target.value ?? ''); setDraftError(null) },
            onKeyDown: (e) => { if (e.key === 'Enter') { e.preventDefault(); addRow() } },
            style: { flex: '1 1 140px', height: 34 },
          }),
          h(SmallButton, { variant: 'primary', disabled: busy || !listLoaded, onClick: addRow, style: { height: 34, padding: '0 14px' } }, running(ADD_PENDING, 'add') ? '…' : t('Add account', '添加账号')),
          listLoaded && !hasSystem ? h(SmallButton, { disabled: busy, onClick: addSystemRow, style: { height: 34, padding: '0 14px' } }, running(USE_SYSTEM_PENDING, 'add-system') ? '…' : t("Use this Mac's login", '使用本机登录')) : null),
        draftError ? h('div', { role: 'alert', className: 'dsh-agy-error-text' }, draftError) : null,
        shownError ? h('div', { role: 'alert', className: 'dsh-agy-error-text' }, shownError) : null,
        h(AccountEditorModal, {
          row: activeEditorRow,
          draft: activeEditorRow === null ? null : draftFor(activeEditorRow),
          busy,
          runningKind: activeEditorRow !== null && busyId === activeEditorRow.id ? pending.kind : null,
          client: props.client,
          error: activeEditorRow === null ? null : (rowErrors[activeEditorRow.id] || null),
          notice: activeEditorRow === null ? null : (rowNotices[activeEditorRow.id] || null),
          onClose: closeEditor,
          onSave: () => { void saveEditor(activeEditorRow) },
          onRelogin: () => { setEditorId(null); void beginLogin(activeEditorRow) },
          onExportBackup: typeof props.client.exportCredential === 'function' ? () => { void exportBackup(activeEditorRow) } : undefined,
          onDraftChange: (patch) => setDraft(activeEditorRow.id, patch),
        }))
    }


    const degradeSignalLabel = (sig) => {
      if (!sig || typeof sig !== 'object') return ''
      // Every label states what the user saw and what it means, never the
      // internal metric that produced it. `detail` supplies the only number
      // worth showing; when it cannot be read, it is shown as-is.
      const detail = typeof sig.detail === 'string' ? sig.detail.trim() : ''
      if (sig.kind === 'context_truncated') {
        // `detail` is `342K→128K`; the left side is the context size before the cut.
        const arrow = detail.indexOf('→')
        const was = arrow > 0 ? detail.slice(0, arrow).trim() : detail
        return was
          ? t(`Context cut to 128K (was ${was})`, `上下文被截到 128K（原 ${was}）`)
          : t('Context cut to 128K', '上下文被截到 128K')
      }
      if (sig.kind === 'cache_cliff') {
        // `detail` is `-20.7K`; the amount is what the session lost.
        const amount = detail.replace(/^-\s*/, '')
        return amount
          ? t(`Context shrank by ${amount}`, `上下文少了 ${amount}`)
          : t('Context shrank', '上下文少了')
      }
      if (sig.kind === 'fast_decode') {
        return detail
          ? t(`Decoding too fast ${detail}`, `输出过快 ${detail}`)
          : t('Decoding too fast', '输出过快')
      }
      if (sig.kind === 'block_cache') {
        return t('Cache aligned to 2048-token blocks', '缓存按 2048 块对齐')
      }
      if (sig.kind === 'shallow_thought') {
        if (sig.thoughtTokens === 0) return t('No thinking', '没有思考')
        return detail
          ? t(`Thinking too short (first token at ${detail})`, `思考过短（${detail} 出字）`)
          : t('Thinking too short', '思考过短')
      }
      return String(sig.detail || '')
    }

    /** Stable id so the dialog can be labelled by its own heading. */
    const CONSOLE_ID = 'dsh-agy-console'
    const CONSOLE_TITLE_ID = `${CONSOLE_ID}-title`

    function QuotaPill(props) {
      const state = useStore(props.store)
      const selection = state && state.current
      const providerId = useProviderId()
      const active = !!selection && selection.provider === providerId
      const rootRef = React.useRef(null)
      // Closing with Escape hands focus back to the trigger instead of the page top.
      const triggerRef = React.useRef(null)
      const [quota, setQuota] = React.useState(null)
      const [runtimeStatus, setRuntimeStatus] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [open, setOpen] = React.useState(false)
      const [busy, setBusy] = React.useState(false)
      const [switchingId, setSwitchingId] = React.useState(null)
      const [switchError, setSwitchError] = React.useState(null)
      const [rechecking, setRechecking] = React.useState(false)

      // The model on screen, read through a ref so a refresh always asks about
      // the current selection, and a sequence counter so an answer that arrives
      // after a switch is dropped instead of painted over the new model.
      const modelRef = React.useRef(undefined)
      modelRef.current = selection && selection.model
      const seqRef = React.useRef(0)
      const lastActivityAtRef = React.useRef(Date.now())
      const lastRefreshAtRef = React.useRef(0)
      const quotaCacheRef = React.useRef(Object.create(null))
      const subMenuOpenRef = React.useRef(false)
      const onAccountMenuOpenChange = React.useCallback((isOpen) => {
        subMenuOpenRef.current = isOpen === true
      }, [])
      const runtimeStatusRef = React.useRef(null)
      runtimeStatusRef.current = runtimeStatus
      // Accounts and the one serving this conversation are derived before the
      // effects so the Usage tab follows the same account as the quota view.
      const statusAccounts = runtimeStatus && Array.isArray(runtimeStatus.accounts)
        ? runtimeStatus.accounts.filter((a) => a && typeof a === 'object')
        : []
      const pinnedMap = runtimeStatus && runtimeStatus.pinnedSessions && typeof runtimeStatus.pinnedSessions === 'object'
        ? runtimeStatus.pinnedSessions
        : null
      const sessionAccountsMap = runtimeStatus && runtimeStatus.sessionAccounts && typeof runtimeStatus.sessionAccounts === 'object'
        ? runtimeStatus.sessionAccounts
        : null
      const pinnedAccountId = props.sessionId && pinnedMap && typeof pinnedMap[props.sessionId] === 'string'
        ? pinnedMap[props.sessionId]
        : null
      const hostSessionAccountId = props.sessionId && sessionAccountsMap && typeof sessionAccountsMap[props.sessionId] === 'string'
        ? sessionAccountsMap[props.sessionId]
        : null
      const currentAccountId = (quota && typeof quota.accountId === 'string' && quota.accountId.length > 0)
        ? quota.accountId
        : hostSessionAccountId || pinnedAccountId
      const currentAccountRow = currentAccountId
        ? statusAccounts.find((a) => a.id === currentAccountId) || null
        : null
      const isWinRuntime = runtimeStatus && runtimeStatus.platform === 'win32'
      const autoResyncKeyRef = React.useRef(null)

      const statusSeqRef = React.useRef(0)
      const syncStatus = React.useCallback(() => {
        if (typeof props.client.statusNow !== 'function') return
        const seq = ++statusSeqRef.current
        props.client.statusNow().then((s) => {
          if (seq === statusSeqRef.current && s && typeof s === 'object') setRuntimeStatus(s)
        }).catch(() => undefined)
      }, [props.client])

      // Cold-boot provider discovery: if `apply()` ran before remote connected
      // and the host uses a custom `config.provider`, probe `statusNow()` once
      // until the host reports its authoritative provider id.
      React.useEffect(() => {
        if (active || providerResolvedFromHost || !selection || !selection.provider) return undefined
        if (typeof props.client.statusNow !== 'function') return undefined
        let live = true
        props.client.statusNow().then((s) => {
          if (live && s && typeof s === 'object') setRuntimeStatus(s)
        }).catch(() => undefined)
        return () => { live = false }
      }, [active, props.client, selection && selection.provider])

      const refresh = React.useCallback(async (force) => {
        const model = modelRef.current
        const seq = ++seqRef.current
        setBusy(true)
        syncStatus()
        try {
          // Ask by model, not by "whatever ran last": the host resolves the
          // account that actually serves this model and reads its own windows.
          const q = await props.client.quota({ model, force: force === true, sessionId: props.sessionId || undefined })
          if (seq !== seqRef.current || model !== modelRef.current) return
          // The host echoes the model it resolved; an answer for another model
          // stays stale even when it is the newest response to arrive.
          if (q && typeof q === 'object' && typeof q.model === 'string' && q.model !== model) return
          lastRefreshAtRef.current = Date.now()
          if (q && typeof q === 'object' && q.status === 'ok' && typeof q.accountId === 'string' && q.accountId.length > 0 && model) {
            quotaCacheRef.current[`${model}|${q.accountId}`] = q
          }
          setQuota(q && typeof q === 'object' ? q : null)
          setError(q && q.status === 'error' ? q.error || null : null)
          // Re-sync status once the remote service has answered `quota`, so
          // cold-boot mounts where `statusNow()` ran before remote connected
          // still hydrate the account list and per-session pin state.
          syncStatus()
        } catch (e) {
          if (seq !== seqRef.current || model !== modelRef.current) return
          lastRefreshAtRef.current = Date.now()
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          if (seq === seqRef.current) setBusy(false)
        }
      }, [props.client, props.sessionId, syncStatus])

      const switchSessionAccount = React.useCallback(async (targetId) => {
        if (typeof props.client.switchAccount !== 'function' || switchingId !== null) return
        setSwitchingId(targetId)
        setSwitchError(null)
        try {
          const nextStatus = await props.client.switchAccount({
            accountId: targetId,
            ...(props.sessionId ? { sessionId: props.sessionId } : {}),
          })
          if (nextStatus && typeof nextStatus === 'object') setRuntimeStatus(nextStatus)
          // Instant optimistic paint from local per-account cache when available,
          // then use non-forced refresh so host cache / coalesced fetch answers without double-spawning CLI.
          const cachedForTarget = modelRef.current ? quotaCacheRef.current[`${modelRef.current}|${targetId}`] : null
          if (cachedForTarget) {
            setQuota(cachedForTarget)
            setError(null)
          }
          await refresh(false)
        } catch (e) {
          setSwitchError(e instanceof Error ? e.message : String(e))
        } finally {
          setSwitchingId(null)
        }
      }, [props.client, props.sessionId, switchingId, refresh])

      const unpinSessionAccount = React.useCallback(async () => {
        if (typeof props.client.switchAccount !== 'function' || !props.sessionId || switchingId !== null) return
        setSwitchingId('__auto__')
        setSwitchError(null)
        try {
          const nextStatus = await props.client.switchAccount({ sessionId: props.sessionId, clear: true })
          if (nextStatus && typeof nextStatus === 'object') setRuntimeStatus(nextStatus)
          await refresh(false)
        } catch (e) {
          setSwitchError(e instanceof Error ? e.message : String(e))
        } finally {
          setSwitchingId(null)
        }
      }, [props.client, props.sessionId, switchingId, refresh])

      const recheckCurrentAccount = React.useCallback(async (targetId) => {
        if (typeof props.client.recheckAccount !== 'function' || !targetId || rechecking) return
        setRechecking(true)
        setSwitchError(null)
        try {
          const result = await props.client.recheckAccount({ accountId: targetId })
          if (result && result.status && typeof result.status === 'object') setRuntimeStatus(result.status)
          // `recheckAccount` already performed a live forced refresh and populated host cache.
          await refresh(false)
        } catch (e) {
          setSwitchError(e instanceof Error ? e.message : String(e))
        } finally {
          setRechecking(false)
        }
      }, [props.client, rechecking, refresh])

      // ── Usage tab: lazy, local-only token analytics ────────────────────────
      const [tab, setTab] = React.useState('quota')
      const [usage, setUsage] = React.useState(null)
      const [usageError, setUsageError] = React.useState(null)
      const [usageBusy, setUsageBusy] = React.useState(false)
      const [usageRange, setUsageRange] = React.useState('week')
      // `null` follows the account serving the model on screen; a string pins one.
      const [usageAccountOverride, setUsageAccountOverride] = React.useState(null)
      const usageSeqRef = React.useRef(0)
      // The host advertises the analytics RPC in `status`; an older host never
      // mounts the tab switcher at all, so the quota popover stays as it was.
      const usageSupported = props.client !== null && typeof props.client === 'object' && typeof props.client.usageStats === 'function'
        && !!runtimeStatus && runtimeStatus.usageStatsSupported === true
      const validOverride = usageAccountOverride !== null
        && (usageAccountOverride === 'all' || statusAccounts.length === 0 || statusAccounts.some((acc) => acc.id === usageAccountOverride))
        ? usageAccountOverride
        : null
      const usageAccountId = validOverride === null ? (currentAccountId || 'all') : validOverride
      const refreshUsage = React.useCallback(async (force) => {
        if (!usageSupported) return
        const seq = ++usageSeqRef.current
        setUsageBusy(true)
        try {
          const s = await props.client.usageStats({ accountId: usageAccountId, range: usageRange, groupBy: 'family', force: force === true })
          if (seq !== usageSeqRef.current) return
          setUsage(s && typeof s === 'object' ? s : null)
          setUsageError(s && s.status === 'error' ? (s.error || t('Usage is unavailable', '用量不可用')) : null)
        } catch (e) {
          if (seq !== usageSeqRef.current) return
          setUsageError(e instanceof Error ? e.message : String(e))
        } finally {
          if (seq === usageSeqRef.current) setUsageBusy(false)
        }
      }, [props.client, usageSupported, usageAccountId, usageRange])
      // Only an open Usage tab reads the ledger; nothing polls usage in the background.
      React.useEffect(() => {
        if (!open || tab !== 'usage' || !usageSupported) return undefined
        void refreshUsage(false)
        return undefined
      }, [open, tab, usageSupported, refreshUsage])
      React.useEffect(() => () => {
        seqRef.current += 1
        usageSeqRef.current += 1
        statusSeqRef.current += 1
      }, [])
      // A snapshot that answered another view is never painted over the new one.
      const usageView = usage && usage.range === usageRange && usage.accountId === usageAccountId ? usage : null
      const usageAccountItems = [
        { value: 'all', label: t('All accounts', '全部账号'), count: statusAccounts.length },
        ...statusAccounts.map((acc) => {
          const label = usageAccountLabel(acc, isWinRuntime)
          return {
            value: acc.id,
            label,
            tier: acc.subscriptionTier || '',
            subtitle: acc.email && acc.email !== label ? acc.email : '',
          }
        }),
      ]
      const showUsageTab = usageSupported && tab === 'usage'

      React.useEffect(() => {
        if (!active) { setOpen(false); return undefined }
        // A switch invalidates the previous model's windows immediately, so no
        // other account's number can stand in for the new model while the read
        // is in flight.
        setQuota(null)
        setError(null)
        lastActivityAtRef.current = Date.now()
        void refresh(false)
        // Anti-risk hygiene: never poll on a robotic 3-minute clock overnight.
        // Pause completely when the window is hidden or idle for >= 10 minutes
        // (unless a turn is actively streaming), add jitter to the 5-minute cycle,
        // and refresh once on wake when returning after >= 5 minutes away.
        const QUOTA_POLL_MS = 300_000
        const QUOTA_IDLE_PAUSE_MS = 10 * 60_000
        const pollIntervalMs = QUOTA_POLL_MS + Math.floor(Math.random() * 30_000)
        const markActive = () => { lastActivityAtRef.current = Date.now() }
        const onWake = () => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          const now = Date.now()
          lastActivityAtRef.current = now
          if (lastRefreshAtRef.current > 0 && now - lastRefreshAtRef.current >= QUOTA_POLL_MS) {
            void refresh(false)
          }
        }
        const quotaTimer = setInterval(() => {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return
          const idleMs = Date.now() - lastActivityAtRef.current
          const activeTurns = runtimeStatusRef.current ? Number(runtimeStatusRef.current.activeTurns) || 0 : 0
          if (idleMs >= QUOTA_IDLE_PAUSE_MS && activeTurns === 0) return
          void refresh(false)
        }, pollIntervalMs)
        const hasDocEvents = typeof document !== 'undefined' && typeof document.addEventListener === 'function'
        const hasWinEvents = typeof window !== 'undefined' && typeof window.addEventListener === 'function'
        if (hasDocEvents) {
          document.addEventListener('pointerdown', markActive)
          document.addEventListener('keydown', markActive)
          document.addEventListener('visibilitychange', onWake)
        }
        if (hasWinEvents) {
          window.addEventListener('focus', onWake)
        }
        return () => {
          clearInterval(quotaTimer)
          if (hasDocEvents && typeof document.removeEventListener === 'function') {
            document.removeEventListener('pointerdown', markActive)
            document.removeEventListener('keydown', markActive)
            document.removeEventListener('visibilitychange', onWake)
          }
          if (hasWinEvents && typeof window.removeEventListener === 'function') {
            window.removeEventListener('focus', onWake)
          }
        }
      }, [active, selection && selection.model, refresh])

      // Keep the pill in lockstep with automatic mid-turn account rotation/failover
      // and turn completion using the host's in-memory status + cache (zero upstream storm).
      React.useEffect(() => {
        if (!active || !props.sessionId) return undefined
        const listStore = props.sessions && props.sessions.list
        if (!listStore || typeof listStore.subscribe !== 'function' || typeof listStore.getSnapshot !== 'function') {
          return undefined
        }
        const readRunning = () => {
          try {
            const snap = listStore.getSnapshot()
            const row = snap && snap.byId && snap.byId[props.sessionId]
            return row ? row.running === true : false
          } catch {
            return false
          }
        }
        let prevRunning = readRunning()
        let syncTimer = null
        let live = true
        const clearSyncTimer = () => {
          if (syncTimer !== null) {
            clearTimeout(syncTimer)
            syncTimer = null
          }
        }
        const scheduleRunningSync = (delayMs) => {
          clearSyncTimer()
          syncTimer = setTimeout(() => {
            syncTimer = null
            if (!live || !readRunning()) return
            if (typeof document === 'undefined' || document.visibilityState !== 'hidden') {
              syncStatus()
            }
            scheduleRunningSync(8000)
          }, delayMs)
        }
        if (prevRunning) scheduleRunningSync(1200)
        const onListChange = () => {
          const nextRunning = readRunning()
          if (nextRunning === prevRunning) return
          prevRunning = nextRunning
          lastActivityAtRef.current = Date.now()
          if (nextRunning) {
            scheduleRunningSync(1200)
          } else {
            clearSyncTimer()
            void refresh(false)
          }
        }
        const unsubscribe = listStore.subscribe(onListChange)
        return () => {
          live = false
          clearSyncTimer()
          if (typeof unsubscribe === 'function') unsubscribe()
        }
      }, [active, props.sessionId, props.sessions, syncStatus, refresh])

      // When host status reports that this session is now served by a different
      // account than the stale quota snapshot on screen (e.g. automatic failover
      // or proactive 5% rotation), immediately resync the pill to the new account.
      React.useEffect(() => {
        if (!active || !hostSessionAccountId) return
        const shownAccountId = quota && typeof quota.accountId === 'string' && quota.accountId.length > 0
          ? quota.accountId
          : null
        if (shownAccountId === hostSessionAccountId) {
          autoResyncKeyRef.current = null
          return
        }
        if (!shownAccountId) return
        const resyncKey = `${props.sessionId || ''}|${(selection && selection.model) || ''}|${hostSessionAccountId}`
        if (autoResyncKeyRef.current === resyncKey) return
        autoResyncKeyRef.current = resyncKey
        const cachedForTarget = modelRef.current ? quotaCacheRef.current[`${modelRef.current}|${hostSessionAccountId}`] : null
        if (cachedForTarget) {
          setQuota(cachedForTarget)
          setError(null)
        }
        void refresh(false)
      }, [active, props.sessionId, selection && selection.model, hostSessionAccountId, quota && quota.accountId, refresh])

      React.useEffect(() => {
        if (!open) return undefined
        const onPointerDown = (e) => {
          const root = rootRef.current
          if (!root) return
          const inside = typeof root.contains === 'function' ? root.contains(e.target) : root === e.target
          if (!inside) setOpen(false)
        }
        const onKeyDown = (e) => {
          if (e.key !== 'Escape' || e.defaultPrevented === true || subMenuOpenRef.current) return
          setOpen(false)
          triggerRef.current?.focus?.()
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onKeyDown)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onKeyDown)
        }
      }, [open])

      if (!active) return null
      // Route health covers Gemini 4 flagship families (Argon, Carbon, Neon, Hydrogen),
      // excluding orchestrator wrapper models.
      const selectedModelId = String((selection && selection.model) || '')
      const isFlagship = !/orchestrator/i.test(selectedModelId)
        && /(?:argon|carbon|gemini[-\s_]*4[-\s_]*(?:neon|hydrogen))/i.test(selectedModelId)
      const healthMap = runtimeStatus && runtimeStatus.sessionHealth && typeof runtimeStatus.sessionHealth === 'object'
        ? runtimeStatus.sessionHealth
        : null
      const rawSessionHealth = props.sessionId && healthMap ? healthMap[props.sessionId] || null : null
      const sessionHealth = isFlagship ? rawSessionHealth : null
      const isDegraded = !!(sessionHealth && sessionHealth.degraded === true)
      const interceptedCount = sessionHealth && Number(sessionHealth.interceptedSteps) > 0
        ? Number(sessionHealth.interceptedSteps)
        : 0
      const agyCompaction = rawSessionHealth && Number(rawSessionHealth.agyCompactions) > 0
        ? { count: Number(rawSessionHealth.agyCompactions), last: rawSessionHealth.lastAgyCompaction || null }
        : null
      const replayTruncation = rawSessionHealth && rawSessionHealth.lastReplayTruncation && Number(rawSessionHealth.lastReplayTruncation.droppedMessages) > 0
        ? rawSessionHealth.lastReplayTruncation
        : null

      // Windows that govern the model on screen. `null` means the payload
      // answers a different model and must not be shown at all; an unentitled
      // view means this account cannot spend the model, so no other family's
      // windows may be substituted for it.
      const view = quota ? quotaViewFor(quota, selection.model) : null
      const group = view && view.entitled ? view.group : undefined
      const family = familyName(group, view && view.family)
      // An empty group list is "not read yet", not "not offered": only a payload
      // that reports windows but none for this family proves the account cannot
      // spend the model.
      const unknown = !!(quota && view && view.entitled === false
        && view.reason === 'no-groups'
        && (!Array.isArray(quota.groups) || quota.groups.length === 0))
      const unavailable = !!(quota && view && view.entitled === false && !unknown)
      const modelFamily = quotaFamilyOf(selection.model)
      const familyShort = modelFamily === 'claude' ? 'Claude' : modelFamily === 'argon' ? 'Argon' : 'Gemini'
      const rawAccountLabel = quota && (quota.accountLabel || quota.accountId)
        ? String(quota.accountLabel || quota.accountId)
        : ''
      const accountText = rawAccountLabel === SYSTEM_ACCOUNT_LABEL
        ? t(isWinRuntime ? 'This PC' : 'This Mac', '本机')
        : rawAccountLabel
          || (currentAccountRow ? accountTitle(currentAccountRow) : '')
      const planText = quota && (quota.subscriptionName || quota.subscriptionTier)
        ? String(quota.subscriptionName || quota.subscriptionTier)
        : currentAccountRow && (currentAccountRow.subscriptionName || currentAccountRow.subscriptionTier)
          ? String(currentAccountRow.subscriptionName || currentAccountRow.subscriptionTier)
          : ''
      const attribution = [accountText, planText].filter(Boolean).join(' · ')
      // The Usage tab's quiet line must describe the account it is filtered to,
      // not the account serving the composer, or "全部" would still read 本机.
      const usageAccountRow = usageAccountId === 'all'
        ? null
        : statusAccounts.find((acc) => acc.id === usageAccountId) ?? null
      const usageAttribution = usageAccountId === 'all'
        ? (statusAccounts.length > 1
          ? t(`All accounts · ${statusAccounts.length}`, `全部账号 · ${statusAccounts.length} 个`)
          : accountText || t('All accounts', '全部账号'))
        : [usageAccountRow ? usageAccountLabel(usageAccountRow, isWinRuntime) : usageAccountId,
           usageAccountRow ? (usageAccountRow.subscriptionName || usageAccountRow.subscriptionTier || '') : '']
          .filter(Boolean).join(' · ')
      const showPillAccountChip = statusAccounts.length >= 2 && typeof props.client.switchAccount === 'function'
      const showSessionAccountPanel = statusAccounts.length >= 1 && typeof props.client.switchAccount === 'function'
      const rawBuckets = group ? group.buckets : []
      const buckets = sortBuckets(rawBuckets)
      const primary = rawBuckets.find(isWeeklyBucket) || rawBuckets[0]
      const short = buckets.find((b) => isShortBucket(b) && !bucketPaused(b))
      const secondary = primary ? buckets.filter((b) => b !== primary) : []
      const summaryWindowFor = (acc) => {
        let weekly = null
        let shortFrac = null
        if (acc.id === currentAccountId) {
          if (primary && Number.isFinite(primary.remainingFraction)) weekly = primary.remainingFraction
          if (short && Number.isFinite(short.remainingFraction)) shortFrac = short.remainingFraction
        }
        const qs = acc.quotaSummary && typeof acc.quotaSummary === 'object' ? acc.quotaSummary : null
        if (qs) {
          if (weekly === null) {
            if (modelFamily === 'claude') {
              if (typeof qs.claude === 'number') weekly = qs.claude
            } else if (modelFamily === 'argon') {
              if (typeof qs.argon === 'number') weekly = qs.argon
              else if ((acc.subscriptionTier === 'ULTRA' || acc.argonSharedWithGemini === true) && typeof qs.gemini === 'number') weekly = qs.gemini
            } else {
              if (typeof qs.gemini === 'number') weekly = qs.gemini
              else if (typeof qs.primary === 'number') weekly = qs.primary
            }
          }
          if (shortFrac === null) {
            if (modelFamily === 'claude') {
              if (typeof qs.claudeShort === 'number') shortFrac = qs.claudeShort
            } else if (modelFamily === 'argon') {
              if (typeof qs.argonShort === 'number') shortFrac = qs.argonShort
              else if ((acc.subscriptionTier === 'ULTRA' || acc.argonSharedWithGemini === true) && typeof qs.geminiShort === 'number') shortFrac = qs.geminiShort
            } else {
              if (typeof qs.geminiShort === 'number') shortFrac = qs.geminiShort
            }
          }
        }
        const shortCritical = shortFrac !== null && (
          shortFrac <= 0.005
          || (shortFrac < 0.15 && (weekly === null || shortFrac < weekly))
        )
        const familyCooldown = Array.isArray(acc.cooldowns)
          ? acc.cooldowns.find((c) => {
            if (!c || typeof c !== 'object') return false
            if (c.family === modelFamily) return true
            if (modelFamily === 'argon' && c.family === 'gemini' && (acc.subscriptionTier === 'ULTRA' || acc.argonSharedWithGemini === true)) return true
            if (modelFamily === 'claude' && c.family === 'gpt-oss') return true
            return false
          }) || null
          : null
        return { weekly, shortFrac, shortCritical, familyCooldown }
      }
      // Surface a critically low or exhausted 5-hour window right on the collapsed
      // pill so a 0%/<15% 5h bottleneck is never hidden behind a healthy weekly bar.
      const pillBucket = short && (
        short.remainingFraction <= 0.005
        || (short.remainingFraction < 0.15 && (!primary || short.remainingFraction < primary.remainingFraction))
      ) ? short : primary
      const pillPrefix = !pillBucket ? (unavailable ? familyShort : t('Wk', '周')) : (isWeeklyBucket(pillBucket) ? t('Wk', '周') : windowLabel(pillBucket))
      const pillValue = pillBucket ? pct(pillBucket.remainingFraction) : unavailable ? t('n/a', '未开通') : error ? '!' : '…'
      const baseTooltip = unavailable
        ? `${family}${t(' is not included in this account', ' 未包含在当前账号的订阅中')}${attribution ? ` · ${attribution}` : ''}`
        : pillTitle(primary, short, error, family)
      // Name the account behind the number: two signed-in plans must never look
      // like one shared quota.
      const needsVerify = !!(quota && quota.verificationRequired === true)
      const isTosSuspended = !!(quota && quota.tosSuspended === true)
      const downgradeAlert = quota && quota.downgradeAlert && quota.downgradeAlert.acknowledged !== true ? quota.downgradeAlert : null
      const tooltipBase = !unavailable && primary && attribution.length > 0
        ? `${baseTooltip} · ${attribution}`
        : baseTooltip
      const healthNote = isTosSuspended
        ? t(' · Account suspended (ToS)', ' · 账号已封禁（ToS）')
        : needsVerify
          ? t(' · Verification required', ' · 需要验证账号')
          : downgradeAlert
            ? t(` · Downgraded ${downgradeAlert.fromTier}→${downgradeAlert.toTier}`, ` · 订阅已降级 ${downgradeAlert.fromTier}→${downgradeAlert.toTier}`)
            : ''
      const tooltip = `${tooltipBase}${healthNote}${isDegraded ? t(' · May be degraded', ' · 可能降智') : ''}`

      return h('span', { ref: rootRef, className: 'antigravity-quota-pill', style: { position: 'relative', display: 'inline-flex', alignItems: 'center' } },
        h('button', {
          type: 'button',
          className: 'dsh-agy-pill-trigger',
          ref: triggerRef,
          title: tooltip,
          'aria-label': tooltip,
          'aria-haspopup': 'dialog',
          'aria-expanded': open,
          'data-agy-quota-model': selection.model || '',
          'data-agy-quota-account': accountText,
          'data-agy-quota-plan': planText,
          'data-agy-quota-entitled': unavailable ? 'false' : primary ? 'true' : 'pending',
          onClick: () => { setOpen(!open); if (!open) { setSwitchError(null); void refresh(false) } },
          style: {
            display: 'inline-flex',
            alignItems: 'center',
            gap: 5,
            padding: '2px 8px',
            border: 'none',
            borderRadius: 999,
            background: open ? 'color-mix(in srgb, currentColor 10%, transparent)' : 'transparent',
            color: 'inherit',
            font: 'inherit',
            fontSize: 12,
            lineHeight: '18px',
            whiteSpace: 'nowrap',
            opacity: open ? 0.98 : (isDegraded || isTosSuspended || needsVerify ? 0.96 : 0.84),
            cursor: 'pointer',
          },
        },
          pillBucket ? bar(pillBucket.remainingFraction, 24, 4) : null,
          h('span', { style: { display: 'inline-flex', alignItems: 'baseline', gap: 3, fontVariantNumeric: 'tabular-nums' } },
            h('span', { style: { opacity: 0.72, fontSize: 11 } }, pillPrefix),
            ' ',
            h('span', {
              style: {
                fontWeight: 500,
                color: !pillBucket && error ? '#d9534f' : 'inherit',
                opacity: unavailable ? 0.66 : 1,
              },
            }, pillValue)),
          showPillAccountChip && accountText ? h('span', {
            className: 'dsh-agy-pill-acc-chip',
            'data-agy-pill-account-chip': 'true',
          }, accountText) : null,
          isTosSuspended ? h('span', {
            className: 'dsh-agy-pill-alert dsh-agy-pill-alert-danger',
            'data-agy-pill-tos': 'true',
          }, t('Suspended', '已封禁')) : null,
          !isTosSuspended && needsVerify ? h('span', {
            className: 'dsh-agy-pill-alert dsh-agy-pill-alert-warn',
            'data-agy-pill-verify': 'true',
          }, t('Verify', '需验证')) : null,
          !isTosSuspended && !needsVerify && downgradeAlert ? h('span', {
            className: 'dsh-agy-pill-alert dsh-agy-pill-alert-warn',
            'data-agy-pill-downgrade': 'true',
          }, `${downgradeAlert.fromTier}→${downgradeAlert.toTier}`) : null,
          isDegraded ? h('span', {
            className: 'dsh-agy-degrade-pill',
            'data-agy-degraded': 'true',
          },
            h('span', { className: 'dsh-agy-degrade-dot', 'aria-hidden': 'true' }),
            t('Degraded', '降智')) : null),
        open ? h('div', {
          role: 'dialog',
          className: 'agy-console-dialog',
          // The heading names the current view, so a screen reader never announces
          // "Quota" while the Usage tab is showing.
          'aria-labelledby': `${CONSOLE_ID}-title`,
          id: CONSOLE_ID,
          style: {
            position: 'absolute',
            bottom: 'calc(100% + 8px)',
            right: 0,
            zIndex: 50,
            boxSizing: 'border-box',
            // One stable width for both Quota and Usage views: switching tabs never jumps the edge.
            width: 'min(372px, calc(100vw - 24px))',
            minWidth: 300,
            maxWidth: 'min(396px, calc(100vw - 24px))',
            padding: '13px 14px 14px',
            borderRadius: 16,
            // The host surface is opaque, so a blur pass would cost GPU for nothing.
            background: 'var(--dsw-alias-surface-overlay, var(--dsw-alias-bg-overlay, var(--dsw-specific-menu, Canvas)))',
            color: 'var(--dsw-alias-label-primary, CanvasText)',
            boxShadow: 'var(--dsw-elevation-prominent, 0 12px 36px rgba(0,0,0,.22))',
            border: '1px solid color-mix(in srgb, currentColor 12%, transparent)',
            fontSize: 12,
            lineHeight: 1.5,
            whiteSpace: 'nowrap',
          },
        },
          h('div', { className: 'agy-console' },
            h('div', { className: 'agy-console-head' },
              h('div', { className: 'agy-console-heading' },
                h('div', { className: 'agy-console-title-row' },
                  h('span', {
                    className: 'agy-console-dot',
                    'aria-hidden': 'true',
                    'data-tone': showUsageTab
                      ? 'usage'
                      : (isTosSuspended || (!pillBucket && error) || (pillBucket && pillBucket.remainingFraction < 0.15))
                        ? 'low'
                        : (needsVerify || isDegraded || (pillBucket && pillBucket.remainingFraction < 0.35))
                          ? 'mid'
                          : 'ok',
                  }),
                  // The title names the family the numbers belong to; the tab
                  // switcher already says 额度/用量, so repeating it here wasted the line.
                  h('span', { className: 'agy-console-title', id: CONSOLE_TITLE_ID }, showUsageTab ? t('Token usage', 'Token 用量') : family)),
                (showUsageTab ? usageAttribution : attribution)
                  ? h('span', { className: 'agy-console-sub', title: showUsageTab ? usageAttribution : attribution }, showUsageTab ? usageAttribution : attribution)
                  : null),
              usageSupported
                ? h(Segmented, {
                  role: 'tablist', size: 'sm', name: 'pill-tab', 'aria-label': t('Popover view', '浮窗视图'),
                  items: [
                    { value: 'quota', label: t('Quota', '额度') },
                    { value: 'usage', label: t('Usage', '用量') },
                  ],
                  value: tab, onChange: setTab,
                })
                : null,
              h('button', {
                type: 'button',
                className: 'agy-icon-btn',
                disabled: showUsageTab ? usageBusy : busy,
                'data-busy': (showUsageTab ? usageBusy : busy) ? 'true' : undefined,
                title: t('Refresh', '刷新'),
                'aria-label': t('Refresh', '刷新'),
                onClick: () => void (showUsageTab ? refreshUsage(true) : refresh(true)),
              }, refreshIcon())),
            showUsageTab
            ? h('div', { key: 'tab-usage', className: 'agy-console-panel-in' },
              h(UsageTabPanel, {
                snapshot: usageView,
                error: usageError,
                busy: usageBusy,
                range: usageRange,
                onRange: setUsageRange,
                accountId: usageAccountId,
                accountItems: usageAccountItems,
                onAccount: setUsageAccountOverride,
                onAccountMenuOpenChange,
              }))
            : h('div', { key: 'tab-quota', className: 'agy-console-body agy-console-panel-in' },
          isTosSuspended ? h('div', {
            role: 'alert',
            className: 'dsh-agy-popover-alert dsh-agy-popover-alert-danger',
            'data-agy-popover-tos': 'true',
          },
            h('span', null, t('This account is suspended for Terms of Service violation. Switch accounts below or submit an appeal.', '当前账号因违反服务条款（ToS）已被停用，可在下方切换其他账号或提交申诉。')),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              h('a', {
                href: safeHttpsUrl(quota.tosAppealUrl) || DEFAULT_TOS_APPEAL_URL,
                target: '_blank',
                rel: 'noreferrer',
                className: 'dsh-agy-health-link',
              }, t('Submit appeal', '提交申诉')),
              currentAccountId && typeof props.client.recheckAccount === 'function' ? h('button', {
                type: 'button',
                className: 'dsh-agy-session-unpin',
                'data-agy-popover-recheck': currentAccountId,
                disabled: rechecking,
                onClick: () => void recheckCurrentAccount(currentAccountId),
              }, rechecking ? '…' : t('Recheck', '重新检测')) : null)) : null,
          needsVerify ? h('div', {
            role: 'alert',
            className: 'dsh-agy-popover-alert dsh-agy-popover-alert-warn',
            'data-agy-popover-verify': 'true',
          },
            h('span', null, t('Google requires browser verification before this account can continue.', 'Google 要求先完成浏览器验证后才能继续使用此账号。')),
            h('div', { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
              safeHttpsUrl(quota.verificationUrl) ? h('a', {
                href: safeHttpsUrl(quota.verificationUrl),
                target: '_blank',
                rel: 'noreferrer',
                className: 'dsh-agy-health-link',
              }, t('Verify account', '前往验证')) : null,
              currentAccountId && typeof props.client.recheckAccount === 'function' ? h('button', {
                type: 'button',
                className: 'dsh-agy-session-unpin',
                'data-agy-popover-recheck': currentAccountId,
                disabled: rechecking,
                onClick: () => void recheckCurrentAccount(currentAccountId),
              }, rechecking ? '…' : t('Recheck', '已验证，重新检测')) : null)) : null,
          downgradeAlert ? h('div', {
            role: 'status',
            className: 'dsh-agy-popover-alert dsh-agy-popover-alert-warn',
            'data-agy-popover-downgrade': 'true',
          },
            h('span', null, t(
              `Subscription downgraded: ${downgradeAlert.fromTier} → ${downgradeAlert.toTier}.`,
              `订阅已降级：${downgradeAlert.fromTier} → ${downgradeAlert.toTier}。`,
            ))) : null,
          unavailable
            ? h('div', {
              'data-agy-quota-unavailable': familyShort,
              style: { opacity: 0.8, whiteSpace: 'normal', padding: '2px 1px' },
            },
              t(`${family} is not included in this account${planText ? ` (${planText})` : ''}`, `${family} 未包含在此账号的订阅中${planText ? `（${planText}）` : ''}`),
              h('div', { style: { marginTop: 4, opacity: 0.72 } },
                t('Switch to an account that offers it, or pick another model.', '请切换到有该权限的账号，或改选其他模型。')))
            : !primary
              ? error
                ? h('div', { role: 'alert', className: 'dsh-agy-popover-alert dsh-agy-popover-alert-warn', 'data-agy-quota-error': 'true' },
                  t(`Quota could not be read: ${error}`, `额度读取失败：${error}`))
                : h('div', { style: { opacity: 0.68, whiteSpace: 'normal' } }, t('Loading…', '读取中…'))
              : null,
          primary ? h('div', {
            key: primary.id || 'primary',
            'data-bucket-window': primary.window || primary.id,
            'data-bucket-role': 'primary',
            'data-tone': primary.remainingFraction < 0.15 ? 'low' : primary.remainingFraction < 0.35 ? 'mid' : 'ok',
            className: 'agy-meter',
          },
            h('div', { className: 'agy-meter-top' },
              h('span', { className: 'agy-meter-label' }, isWeeklyBucket(primary) ? t('Weekly quota', '每周额度') : windowLabel(primary)),
              h('span', { className: 'agy-meter-reset' }, resetPhrase(primary.resetTime))),
            h('div', { className: 'agy-meter-main' },
              h('span', {
                className: 'agy-meter-value',
                ...(primary.remainingFraction < 0.15 ? { 'data-tone': 'low' } : primary.remainingFraction < 0.35 ? { 'data-tone': 'mid' } : {}),
              }, h(OdometerText, { text: pct(primary.remainingFraction) })),
              h('span', { className: 'agy-meter-unit' }, t('remaining', '剩余')),
              // Colour alone is not a status: say it in words too.
              primary.remainingFraction < 0.15
                ? h('span', { className: 'agy-meter-note', 'data-tone': 'low' }, t('nearly out', '即将用尽'))
                : primary.remainingFraction < 0.35
                  ? h('span', { className: 'agy-meter-note', 'data-tone': 'mid' }, t('running low', '余量偏紧'))
                  : h('span', { className: 'agy-meter-note', 'data-tone': 'ok' }, t('healthy', '余量充足'))),
            h('div', { className: 'agy-meter-bar' },
              h('span', {
                className: 'agy-meter-fill',
                'data-tone': primary.remainingFraction < 0.15 ? 'low' : primary.remainingFraction < 0.35 ? 'mid' : 'ok',
                style: { width: pct(primary.remainingFraction) },
              }))) : null,
          secondary.length > 0 ? h('div', { className: 'agy-meter-rows' }, ...secondary.map((b) => {
            const paused = bucketPaused(b)
            return h('div', {
              key: b.id,
              'data-bucket-window': b.window || b.id,
              'data-bucket-role': 'secondary',
              ...(paused ? { 'data-bucket-disabled': 'true' } : {}),
              className: 'agy-meter-row',
            },
              h('span', { className: 'agy-meter-row-label' }, windowLabel(b)),
              // A styled track reads at 5px where the inline bar's fill vanished;
              // a paused window shows the striped "does not apply" track instead.
              h('span', { className: 'agy-meter-track', 'aria-hidden': 'true', ...(paused ? { 'data-paused': 'true' } : {}) },
                paused ? null : h('span', {
                  style: {
                    width: pct(b.remainingFraction),
                    background: b.remainingFraction < 0.15 ? 'linear-gradient(90deg,var(--aui-orange),var(--aui-red))'
                      : b.remainingFraction < 0.35 ? 'linear-gradient(90deg,var(--aui-green),var(--aui-amber))'
                        : 'linear-gradient(90deg,var(--aui-teal),var(--aui-blue))',
                  },
                })),
              h('span', {
                className: 'agy-meter-row-value',
                ...(!paused && b.remainingFraction < 0.15 ? { style: { color: '#d9534f' } } : {}),
              }, paused ? t('n/a', '不适用') : pct(b.remainingFraction)),
              h('span', { className: 'agy-meter-row-reset' }, paused ? '' : resetLabel(b.resetTime)))
          })) : null,
          showSessionAccountPanel ? h('div', {
            className: 'dsh-agy-session-switcher',
            'data-agy-session-switcher': 'true',
            'data-agy-quota-account': accountText,
            'data-agy-quota-plan': planText,
          },
            h('div', { className: 'dsh-agy-session-switcher-head' },
              h('span', { className: 'dsh-agy-session-switcher-title' },
                props.sessionId
                  ? (pinnedAccountId && (!currentAccountId || pinnedAccountId === currentAccountId)
                    ? t('Session account (pinned)', '当前会话账号（已指定）')
                    : t('Session account', '当前会话账号'))
                  : t('Default account', '默认账号')),
              pinnedAccountId && props.sessionId ? h('button', {
                type: 'button',
                className: 'dsh-agy-session-unpin',
                'data-agy-session-unpin': 'true',
                disabled: switchingId !== null,
                onClick: () => void unpinSessionAccount(),
              }, switchingId === '__auto__' ? '…' : t('Auto', '恢复自动')) : null),
            h('div', { className: 'dsh-agy-session-acc-list', role: 'group', 'aria-label': t('Switch session account', '切换当前会话账号') },
              ...statusAccounts.map((acc) => {
                const isSelected = acc.id === currentAccountId
                const hasCred = signedIn(acc) || acc.hasRefreshToken === true
                const hasAuthError = typeof acc.authError === 'string' && acc.authError.trim().length > 0
                const blocked = acc.tosSuspended === true || acc.verificationRequired === true || hasAuthError
                const canSelect = hasCred && !blocked
                const rowTier = acc.subscriptionTier ? String(acc.subscriptionTier).toUpperCase() : ''
                const rowTierCls = compactTierClass(rowTier)
                const win = summaryWindowFor(acc)
                const frac = win.weekly
                const isSwitchingThis = switchingId === acc.id
                const displayName = accountTitle(acc)
                const rowSubtitle = acc.email && acc.email !== displayName ? acc.email : ''
                const quotaTip = [
                  win.weekly !== null ? `${t('Wk', '周')} ${pct(win.weekly)}` : '',
                  win.shortFrac !== null ? `${t('5h', '5小时')} ${pct(win.shortFrac)}` : '',
                  win.familyCooldown ? t('Cooling down', '冷却中') : '',
                ].filter(Boolean).join(' · ')
                return h('button', {
                  key: acc.id,
                  type: 'button',
                  'aria-pressed': isSelected ? 'true' : 'false',
                  className: 'dsh-agy-session-acc-row',
                  'data-agy-pill-switch-account': acc.id,
                  'data-agy-pill-account-selected': isSelected ? 'true' : 'false',
                  disabled: !canSelect || switchingId !== null,
                  style: statusAccounts.length < 2 && isSelected ? { cursor: 'default' } : undefined,
                  title: [displayName, rowSubtitle, acc.subscriptionName || rowTier, quotaTip, hasAuthError ? acc.authError : ''].filter(Boolean).join(' · '),
                  onClick: () => {
                    if (!canSelect) return
                    if (isSelected && (pinnedAccountId === acc.id || statusAccounts.length < 2)) return
                    void switchSessionAccount(acc.id)
                  },
                },
                  h('span', { className: 'dsh-agy-session-acc-left' },
                    h('span', { className: 'dsh-agy-session-acc-dot', 'aria-hidden': 'true' }, isSwitchingThis ? '…' : (isSelected ? '✓' : '')),
                    h('span', { className: 'dsh-agy-session-acc-name' },
                      statusAccounts.length === 1 && rowSubtitle ? `${displayName} (${rowSubtitle})` : displayName)),
                  h('span', { className: 'dsh-agy-session-acc-right' },
                    rowTier ? h('span', { className: rowTierCls }, rowTier) : null,
                    acc.tosSuspended === true
                      ? h('span', { className: 'dsh-agy-acc-status-danger' }, t('Suspended', '已封禁'))
                      : acc.verificationRequired === true
                        ? h('span', { className: 'dsh-agy-acc-status-warn' }, t('Verify', '需验证'))
                        : hasAuthError
                          ? h('span', { 'data-agy-pill-auth-expired': 'true', className: 'dsh-agy-acc-status-warn' }, t('Expired', '凭据失效'))
                          : !hasCred
                            ? h('span', { className: 'dsh-agy-acc-status-muted' }, t('Signed out', '未登录'))
                            : win.shortCritical
                              ? h('span', {
                                className: 'dsh-agy-acc-pct-low',
                                'data-agy-acc-bottleneck': '5h',
                              }, `5h ${pct(win.shortFrac)}`)
                              : frac !== null
                                ? h('span', {
                                  className: (frac < 0.15 || win.familyCooldown) ? 'dsh-agy-acc-pct-low' : 'dsh-agy-acc-pct',
                                  ...(win.familyCooldown ? { 'data-agy-acc-cooldown': 'true' } : {}),
                                }, pct(frac))
                                : null))
              })),
            statusAccounts.length === 1 ? h('div', {
              'data-agy-single-account-hint': 'true',
              style: { opacity: 0.62, fontSize: 11, lineHeight: 1.4, whiteSpace: 'normal', padding: '1px 2px 0' },
            }, t(
              'Add or import more accounts in Settings → Antigravity to switch per session here.',
              '在「设置 → Antigravity」添加或导入更多账号后，即可在此按会话一键切换。',
            )) : null,
            switchError ? h('div', {
              role: 'alert',
              'data-agy-switch-error': 'true',
              style: { color: '#d9534f', fontSize: 11, whiteSpace: 'normal' },
            }, switchError) : null)
            : attribution ? h('div', {
              className: 'dsh-agy-quota-attr',
              'data-agy-quota-account': accountText,
              'data-agy-quota-plan': planText,
              style: {
                marginTop: 9,
                paddingTop: 8,
                borderTop: '1px solid color-mix(in srgb, currentColor 10%, transparent)',
                display: 'flex',
                alignItems: 'baseline',
                gap: 6,
                fontSize: 11,
                whiteSpace: 'normal',
              },
            },
              h('span', { style: { opacity: 0.62 } }, t('Account', '账号')),
              h('span', { style: { fontWeight: 500, opacity: 0.9 } }, accountText || attribution),
              planText ? h('span', { style: { opacity: 0.62 } }, `· ${planText}`) : null) : null,
          isDegraded ? h('div', {
            className: 'dsh-agy-degrade-card',
            'data-agy-degrade-card': 'true',
          },
            h('div', { className: 'dsh-agy-degrade-head' },
              h('span', { className: 'dsh-agy-degrade-title' },
                h('span', { className: 'dsh-agy-degrade-dot', 'aria-hidden': 'true' }),
                t('This answer may be degraded', '这条回答可能降智了'))),
            Array.isArray(sessionHealth.signals) && sessionHealth.signals.length > 0
              ? h('div', { className: 'dsh-agy-degrade-tags' },
                ...sessionHealth.signals.map((sig, idx) => h('span', {
                  key: `${sig.kind || 'sig'}-${idx}`,
                  className: 'dsh-agy-degrade-tag',
                  'data-agy-signal': sig.kind,
                }, degradeSignalLabel(sig))))
              : null)
            : interceptedCount > 0
              ? h('div', { className: 'dsh-agy-healed-note', 'data-agy-gatekeeper-healed': String(interceptedCount) },
                t(
                  `Auto-regenerated ${interceptedCount} time(s) in this session`,
                  `本会话已自动重答 ${interceptedCount} 次`,
                ))
              : null,
          agyCompaction ? h('div', {
            role: 'status',
            className: 'dsh-agy-popover-alert dsh-agy-popover-alert-warn',
            'data-agy-internal-compaction': String(agyCompaction.count),
            style: { marginTop: 9, marginBottom: 0 },
          }, (() => {
            const fromTok = agyCompaction.last && Number(agyCompaction.last.fromTokens) > 0 ? Math.round(Number(agyCompaction.last.fromTokens) / 1000) : 0
            const toTok = agyCompaction.last && Number(agyCompaction.last.toTokens) > 0 ? Math.round(Number(agyCompaction.last.toTokens) / 1000) : 0
            const range = fromTok > 0 && toTok > 0 ? ` (${fromTok}K → ${toTok}K)` : ''
            return t(
              `Antigravity internally compacted context ${agyCompaction.count} time(s)${range} without DSH compaction.`,
              `Antigravity 内部已静默压缩上下文 ${agyCompaction.count} 次${range}（DSH 消息记录未压缩）。`,
            )
          })()) : null,
          replayTruncation ? h('div', {
            role: 'status',
            className: 'dsh-agy-popover-alert dsh-agy-popover-alert-warn',
            'data-agy-replay-truncation': String(replayTruncation.droppedMessages),
            style: { marginTop: 9, marginBottom: 0 },
          }, (() => {
            const dropped = Number(replayTruncation.droppedMessages)
            const kb = Math.max(1, Math.round(Number(replayTruncation.budgetBytes || 0) / 1024))
            const locked = replayTruncation.unlockStatus && replayTruncation.unlockStatus !== 'unlocked'
            return t(
              `Session rebuild omitted ${dropped} earlier message(s) to fit the ${kb} KB replay budget${locked ? ' (256K locked)' : ''}.`,
              `会话重建因 ${kb} KB 回放上限省略了较早的 ${dropped} 条消息${locked ? '（当前 256K 未解锁）' : ''}。`,
            )
          })()) : null,
          primary && error ? h('div', { role: 'status', style: { marginTop: 4, color: '#d9534f', fontSize: 11, whiteSpace: 'normal', opacity: 0.9 } }, error) : null)))
          : null)
    }

    const EFFORT_OPTIONS = [
      { value: 'low', label: 'Low' },
      { value: 'medium', label: 'Medium' },
      { value: 'high', label: 'High' },
      { value: 'xhigh', label: 'XHigh' },
      { value: 'max', label: 'Max' },
    ]

    /** Context-window choices, shared by the Settings row, account editor, and composer menu row. */
    const windowOptions = (status) => {
      const locked = !!(status && status.unlock && status.unlock.status && status.unlock.status !== 'unlocked')
      return [
        { value: 0, label: locked ? t('Auto (256K · locked)', '自动 (256K · 未解锁)') : t('Auto (1M)', '自动 (1M)') },
        { value: 1048576, label: '1M' },
        { value: 900000, label: '900K' },
        { value: 512000, label: '512K' },
        { value: 256000, label: '256K' },
      ]
    }

    /** Route-health intervention levels for Gemini 4 flagship (Argon / Carbon / Neon / Hydrogen) steps the fingerprint flags. */
    const degradeOptions = () => [
      { value: 'truncation', label: t('Re-answer on 128K truncation', '128K截断重答') },
      { value: 'legacy', label: t('Re-answer on any flag', '全量降智拦截重答') },
      { value: 'observe', label: t('Observe only', '仅监测提示') },
    ]

    /** ACP agent engine modes: DSH tool bridge vs native Antigravity agent with non-overlapping MCP tools. */
    const engineOptions = () => [
      { value: 'bridge', label: t('DSH tool bridge', 'DSH 工具桥接') },
      { value: 'native', label: t('Native agent (full strength)', '原生 Agent（满血）') },
    ]

    /** Compaction trigger calibration: real provider usage vs DSH character heuristic. */
    const compactionOptions = () => [
      { value: true, label: t('Real billed usage (recommended)', '按真实账单校准（推荐）') },
      { value: false, label: t('DSH heuristic default', 'DSH 默认字符估算') },
    ]

    /** Quota & model discovery transport: pure official `agy` CLI vs direct Cloud Code PA HTTP. */
    const quotaQueryOptions = () => [
      { value: true, label: t('Pure agy CLI (zero OAuth extract)', '纯 agy 进程（零 OAuth 提取）') },
      { value: false, label: t('Cloud Code direct (with plan tier)', 'Cloud Code 直连（含套餐等级）') },
    ]

    /** Proactive low-quota rotation threshold choices. */
    const quotaSwitchOptions = () => [
      { value: 0, label: t('Off (exhausted only)', '关闭（耗尽再切）') },
      { value: 5, label: t('5% (default)', '5%（默认）') },
      { value: 10, label: '10%' },
      { value: 15, label: '15%' },
      { value: 20, label: '20%' },
    ]

    /** 7-day weekly quota warmup scheduler mode. */
    const weeklyWarmupOptions = () => [
      { value: false, label: t('Off (manual only)', '关闭（仅手动）') },
      { value: true, label: t('Auto background warmup', '开启自动预热') },
    ]

    /** Long-decode choices: Antigravity's control over how far one reply may run. */
    const decodeOptions = () => [
      { value: 0, label: t('Off', '关闭') },
      { value: 3, label: t('3x', '3 段') },
      { value: 8, label: t('8x', '8 段') },
    ]

    // Live settings last reported by the Host, mirrored into localStorage: the
    // menu rows mount before any round-trip finishes, and a slow or failed
    // status call must not leave the rows blank.
    const SETTINGS_STORAGE_KEY = 'dsh.antigravity.settings.v1'
    const readStoredSettings = () => {
      try {
        const raw = typeof localStorage === 'undefined' ? null : localStorage.getItem(SETTINGS_STORAGE_KEY)
        const parsed = raw === null ? null : JSON.parse(raw)
        return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
      } catch { return null }
    }
    const stored = readStoredSettings()
    if (stored && typeof stored.provider === 'string' && stored.provider.trim().length > 0) {
      activeProvider = stored.provider.trim()
    }
    let cachedSettings = stored === null ? null : {
      ...(typeof stored.provider === 'string' && stored.provider.trim().length > 0 ? { provider: stored.provider.trim() } : {}),
      configuredContextWindow: Number(stored.configuredContextWindow) || 0,
      longDecodeContinuations: Number.isFinite(stored.longDecodeContinuations) ? stored.longDecodeContinuations : 3,
    }
    /** Remember the settings-bearing half of a status snapshot. */
    const rememberSettings = (status) => {
      if (!status || typeof status !== 'object') return
      noteProvider(status)
      cachedSettings = {
        ...cachedSettings,
        ...(typeof status.provider === 'string' && status.provider.trim().length > 0 ? { provider: status.provider.trim() } : {}),
        ...(Number.isFinite(status.configuredContextWindow) ? { configuredContextWindow: status.configuredContextWindow } : {}),
        ...(Number.isFinite(status.longDecodeContinuations) ? { longDecodeContinuations: status.longDecodeContinuations } : {}),
      }
      try {
        if (typeof localStorage !== 'undefined') localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(cachedSettings))
      } catch { /* storage may be unavailable; the in-memory copy still serves */ }
    }

    /** Presentation-only aliases; the canonical model ids remain visible. */
    function DisplayAliases(props) {
      const [editing, setEditing] = React.useState(false)
      const [providerName, setProviderName] = React.useState('')
      const [names, setNames] = React.useState({})
      const [busy, setBusy] = React.useState(false)
      const [error, setError] = React.useState(null)
      const saving = React.useRef(false)
      const begin = () => {
        setProviderName(props.status.displayName || 'Antigravity')
        setNames({ ...(props.status.modelDisplayNames || {}) })
        setError(null)
        setEditing(true)
      }
      const models = props.status.availableModels || props.status.models || []
      const ids = models.map((model) => model.id)
      const rows = models.concat(Object.keys(names).filter((id) => ids.indexOf(id) < 0).map((id) => ({ id, name: id })))
      const save = async () => {
        if (saving.current) return
        saving.current = true
        setBusy(true)
        setError(null)
        try {
          const status = await props.client.configure({ displayName: providerName, modelDisplayNames: names })
          props.onStatus(status)
          setEditing(false)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          saving.current = false
          setBusy(false)
        }
      }
      return h('div', { className: 'dsh-agy-card', style: { padding: 14 } },
        h('div', { className: 'dsh-agy-stack', style: { justifyContent: 'space-between' } },
          h('strong', null, t('Display aliases', '显示别名')),
          !editing ? h('button', { type: 'button', className: 'dsh-agy-btn', onClick: begin }, t('Edit aliases', '编辑别名')) : null),
        editing ? h('fieldset', { disabled: busy, style: { border: 0, padding: 0, margin: '12px 0 0', minWidth: 0 } },
          h('p', { className: 'dsh-agy-muted', style: { margin: '0 0 12px' } }, t('Only display names change. Routing and quota still use the original ids. Clear an alias to restore its default name.', '仅修改显示名称，调用与额度仍使用原始 ID；清空别名可恢复默认名称。')),
          h('label', { style: { display: 'grid', gap: 6 } }, t('Provider alias', '分组别名'),
            h('input', { 'aria-label': t('Provider alias', '分组别名'), maxLength: 80, value: providerName, placeholder: 'Antigravity', onChange: (e) => setProviderName(e.target.value) })),
          h('div', { style: { display: 'grid', gap: 12, maxHeight: 320, overflowY: 'auto', margin: '12px 0' } }, rows.map((model) =>
            h('label', { key: model.id, style: { display: 'grid', gap: 6, minWidth: 0 } },
              h('code', { style: { overflowWrap: 'anywhere' } }, model.id),
              h('input', { 'aria-label': `${t('Model alias', '模型别名')} ${model.id}`, maxLength: 80,
                value: Object.prototype.hasOwnProperty.call(names, model.id) ? names[model.id] : '', placeholder: model.name || model.id,
                onChange: (e) => setNames({ ...names, [model.id]: e.target.value }) })))),
          error ? h('p', { role: 'alert', style: { color: '#d9534f' } }, error) : null,
          h('div', { className: 'dsh-agy-stack', style: { gap: 8, justifyContent: 'flex-end' } },
            h('button', { type: 'button', className: 'dsh-agy-btn', onClick: () => { setProviderName(''); setNames({}) } }, t('Reset aliases', '重置别名')),
            h('button', { type: 'button', className: 'dsh-agy-btn', onClick: () => setEditing(false) }, t('Cancel', '取消')),
            h('button', { type: 'button', className: 'dsh-agy-btn', disabled: busy, onClick: () => void save() }, busy ? '…' : t('Save aliases', '保存别名')))) : null)
    }

    function SettingsCard(props) {
      const [status, setStatus] = React.useState(null)
      const [error, setError] = React.useState(null)
      const [refreshing, setRefreshing] = React.useState(false)
      const [refreshNonce, setRefreshNonce] = React.useState(0)
      const [busy, setBusy] = React.useState(false)
      // Accordion: at most one choice row is expanded at a time.
      const [openKey, setOpenKey] = React.useState(null)
      const rootRef = React.useRef(null)
      const load = React.useCallback(async (warm) => {
        setRefreshing(true)
        try {
          const s = warm ? await props.client.warmup() : await props.client.status()
          setStatus(s)
          rememberSettings(s)
          setError(s.error || null)
          if (warm) setRefreshNonce((n) => n + 1)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setRefreshing(false)
        }
      }, [props.client])
      const applyPatch = React.useCallback(async (patch) => {
        setBusy(true)
        try {
          const s = await props.client.configure(patch)
          setStatus(s)
          rememberSettings(s)
          setError(s.error || null)
        } catch (e) {
          setError(e instanceof Error ? e.message : String(e))
        } finally {
          setBusy(false)
        }
      }, [props.client])
      // Account operations report their own status back (sign-in changes the
      // credential store, not only the account list), so the card adopts it
      // without flashing the shared busy state.
      const adoptStatus = React.useCallback((s) => {
        if (s === null || typeof s !== 'object') return
        setStatus(s)
        rememberSettings(s)
        setError(s.error || null)
      }, [])
      React.useEffect(() => { void load(false) }, [load])
      // Outside pointerdown or Escape collapses the open settings sub-list.
      React.useEffect(() => {
        if (openKey === null) return undefined
        const onPointerDown = (e) => {
          const root = rootRef.current
          if (!root) return
          const inside = typeof root.contains === 'function' ? root.contains(e.target) : root === e.target
          if (!inside) setOpenKey(null)
        }
        const onDocKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault?.()
            e.stopPropagation?.()
            setOpenKey(null)
          }
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onDocKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onDocKeyDown, true)
        }
      }, [openKey])
      const stateText = status ? { idle: t('Idle', '待命'), starting: t('Starting', '启动中'), ready: t('Connected', '已连接'), error: t('Error', '异常') }[status.state] : '…'
      // Status row: a semantic-color dot badge plus version / context / unlock
      // tags. All decoration is text-free so textOf() stays readable.
      const statusBadges = h('span', { className: 'dsh-agy-stack', style: { justifyContent: 'flex-end', alignItems: 'center', gap: 8 } },
        status && status.state === 'idle' ? null : h('span', { className: 'dsh-agy-badge' },
          h('span', { className: 'dsh-agy-dot', style: { background: stateDotColor(status && status.state) } }),
          stateText),
        h('span', { className: 'dsh-agy-tag' }, `v${(status && status.version) || '—'}`),
        h('span', { className: 'dsh-agy-tag' }, tokens((status && status.contextWindow) || 0)),
        status && status.unlock && status.unlock.status === 'unlocked'
          ? h('span', { className: 'dsh-agy-tag', 'data-agy-unlock': 'unlocked' }, t('Unlocked', '已解锁'))
          : (status && status.unlock && status.unlock.status
            ? h('span', {
              className: 'dsh-agy-badge dsh-agy-badge-warn',
              'data-agy-unlock': status.unlock.status,
              title: status.unlock.detail || '',
            }, t('Locked 256K', '未解锁 256K'))
            : null))
      return h('section', { className: 'antigravity-settings-card' },
        h('div', { className: 'dsh-agy-header' },
          h('h3', { style: { margin: 0, fontSize: 16, fontWeight: 600, lineHeight: '24px' } }, 'Antigravity'),
          h('button', {
            type: 'button',
            className: 'dsh-agy-btn dsh-agy-btn-settings',
            disabled: refreshing || busy,
            onClick: () => void load(true),
          }, refreshIcon(), refreshing || busy ? '…' : t('Refresh', '刷新'))),
        h('div', { className: 'dsh-agy-settings-body', ref: rootRef },
          status ? h('div', { className: 'dsh-agy-card' },
            h(InfoRow, { label: t('Status', '状态') }, statusBadges),
            h(ChoiceRow, {
              label: t('Window', '上下文窗口'),
              options: windowOptions(status),
              value: status.configuredContextWindow ?? 0,
              disabled: busy,
              open: openKey === 'window',
              onToggle: (next) => setOpenKey(next ? 'window' : null),
              onChange: (v) => void applyPatch({ contextWindow: v }),
            }),
            h(ChoiceRow, {
              label: t('Default effort', '默认思考'),
              options: EFFORT_OPTIONS,
              value: status.defaultEffort || 'high',
              disabled: busy,
              open: openKey === 'effort',
              onToggle: (next) => setOpenKey(next ? 'effort' : null),
              onChange: (v) => void applyPatch({ defaultEffort: v }),
            }),
            h(ChoiceRow, {
              label: t('Long decode', '超长续写'),
              hint: t(
                'When one reply hits the length limit before it is finished, this is how many times it continues on its own. Off stops there.',
                '一次写到长度上限、没写完时，自动接着写的段数。选「关闭」就写满停下。',
              ),
              options: decodeOptions(),
              value: status.longDecodeContinuations ?? 3,
              disabled: busy,
              open: openKey === 'decode',
              onToggle: (next) => setOpenKey(next ? 'decode' : null),
              onChange: (v) => void applyPatch({ longDecodeContinuations: v }),
            }),
            h(ChoiceRow, {
              label: t('Degraded route', '降智处理'),
              hint: t(
                'What happens when an answer looks off.\n128K re-asks: only when the request was cut at 128K and the rest was not seen; other signs are only marked.\nFull re-asks: whenever it looks downgraded.\nMonitor: keeps the answer and only marks it.',
                '发现这次回答不正常时怎么处理。\n128K截断重答：只有内容被砍到前 128K、后面没被看到时才重答，其他异常只提示。\n全量降智拦截重答：只要像被降智了就丢掉重答。\n仅监测提示：回答照常显示，只在胶囊上做记号。',
              ),
              options: degradeOptions(),
              value: status.degradeAction || 'truncation',
              disabled: busy,
              open: openKey === 'degrade',
              onToggle: (next) => setOpenKey(next ? 'degrade' : null),
              onChange: (v) => void applyPatch({ degradeAction: v }),
            }),
            h(ChoiceRow, {
              label: t('Engine mode', '引擎模式'),
              hint: t(
                'Who reads files, edits them, and runs commands.\nBridge: the model thinks and DSH does that work.\nNative: Antigravity’s own tools do that work, while subagents, skills, and todos stay with DSH.',
                '谁来读文件、改文件、跑命令。\nDSH 工具桥接：模型只负责想，这些活由 DSH 来做。\n原生 Agent（满血）：这些活由 Antigravity 自己的工具来做，子代理、技能、待办仍由 DSH 提供。',
              ),
              options: engineOptions(),
              value: status.engineMode || 'bridge',
              disabled: busy,
              open: openKey === 'engine',
              onToggle: (next) => setOpenKey(next ? 'engine' : null),
              onChange: (v) => void applyPatch({ engineMode: v }),
            }),
            (status.engineMode || 'bridge') === 'bridge' ? h(ChoiceRow, {
              label: t('Prompt cloaking', '提示词混淆'),
              hint: t(
                'Bridge mode only: rewrites known DSH prompt sentences and inserts zero-width spaces into prose words to reduce upstream signature matching. Always off in Native mode.',
                '仅在 DSH 工具桥接模式下生效：改写已知 DSH 特征英文句并在散文词中插入零宽空格，降低上游特征匹配；原生 Agent 模式下自动关闭。',
              ),
              options: [
                { value: true, label: t('Enabled (default)', '开启（默认）') },
                { value: false, label: t('Disabled (raw prompts)', '关闭（原样发送）') },
              ],
              value: status.promptCloak !== false,
              disabled: busy,
              open: openKey === 'promptCloak',
              onToggle: (next) => setOpenKey(next ? 'promptCloak' : null),
              onChange: (v) => void applyPatch({ promptCloak: v }),
            }) : null,
            h(ChoiceRow, {
              label: t('Compaction meter', '压缩触发计量'),
              hint: t(
                'How automatic context compaction measures usage.\nReal billed usage: calibrates DSH compaction from Gemini’s actual billed tokens so 1M sessions compact near true 80% instead of early heuristic inflation.\nDSH heuristic default: keeps DSH’s built-in character estimate.',
                '自动上下文压缩如何计算占用率。\n按真实账单校准（推荐）：使用 Antigravity 真实计费 token 校准压缩触发，避免 DSH 把历史思考文本按字符重复估算导致 1M 上下文在约 45% 真实占用时就提前压缩。\nDSH 默认字符估算：保持 DSH 原生估算逻辑。',
              ),
              options: compactionOptions(),
              value: status.realUsageCompaction !== false,
              disabled: busy,
              open: openKey === 'compaction',
              onToggle: (next) => setOpenKey(next ? 'compaction' : null),
              onChange: (v) => void applyPatch({ realUsageCompaction: v }),
            }),
            h(ChoiceRow, {
              label: t('Quota query', '额度查询方式'),
              hint: t(
                'How quota and account models are queried.\nPure agy CLI (zero OAuth extract): runs only the official `agy` binary (`agy -p /usage`, `agy models`, and ACP session metadata for Pro/Ultra/Free tier) so the plugin never extracts OAuth tokens or calls Google private APIs directly.\nCloud Code direct: queries `daily-cloudcode-pa` directly for live Pro/Ultra/Free tier detection and downgrade alerts.',
                '如何查询账号额度与可用模型。\n纯 agy 进程（零 OAuth 提取）：仅通过本机官方 `agy` 进程（`agy -p /usage`、`agy models` 及 ACP 会话元数据自动识别 Pro/Ultra/Free 等级）查询，插件不提取 OAuth 令牌、不直连 Google 私有接口。\nCloud Code 直连（含套餐等级）：直连上游接口，可实时刷新 Pro/Ultra/Free 套餐等级与降级提醒。',
              ),
              options: quotaQueryOptions(),
              value: status.cliOnlyQuota === true,
              disabled: busy,
              open: openKey === 'quotaQuery',
              onToggle: (next) => setOpenKey(next ? 'quotaQuery' : null),
              onChange: (v) => void applyPatch({ cliOnlyQuota: v }),
            }),
            h(ChoiceRow, {
              label: t('Quota rotation', '额度切号'),
              hint: t(
                'Proactively switch away from a low-quota account when its active weekly or 5-hour window drops to or below this threshold while another healthier account is available. When all accounts are below the threshold, remaining quota is still used down to 0%.',
                '当某个账号的周额度或 5 小时窗口剩余比例降至该阈值及以下，且账号池内仍有更健康账号时，平滑切换到备用账号，避免硬撞 0% 中断。所有账号都低于阈值时仍会继续用完余量。',
              ),
              options: quotaSwitchOptions(),
              value: typeof status.quotaSwitchThreshold === 'number' ? status.quotaSwitchThreshold : 5,
              disabled: busy,
              open: openKey === 'quotaSwitch',
              onToggle: (next) => setOpenKey(next ? 'quotaSwitch' : null),
              onChange: (v) => void applyPatch({ quotaSwitchThreshold: v }),
            }),
            typeof status.weeklyWarmup === 'boolean' ? h(ChoiceRow, {
              label: t('Weekly warmup', '7天周配额预热'),
              hint: t(
                'Standby accounts at 100% weekly quota do not start their 7-day reset timer until touched by one lightweight request.\nOff (manual only): no background pings; you can still trigger Warmup manually on accounts below.\nAuto background warmup: checks every 5 minutes (with 6-day success cooldown) and is automatically skipped in Pure agy CLI mode.',
                '备用账号停在 100% 周额度时，需发送 1 次轻量请求才会启动 7 天重置倒计时。\n关闭（仅手动）：默认不主动后台探活，可在下方账号列表随时手动预热。\n开启自动预热：每 5 分钟巡检一次未启动的 100% 周桶（成功后 6 天内不重复，纯 agy 进程模式下自动跳过）。',
              ),
              options: weeklyWarmupOptions(),
              value: status.weeklyWarmup === true,
              disabled: busy,
              open: openKey === 'weeklyWarmup',
              onToggle: (next) => setOpenKey(next ? 'weeklyWarmup' : null),
              onChange: (v) => void applyPatch({ weeklyWarmup: v }),
            }) : null)
            : null,
          status ? h(UsageDashboard, {
            client: props.client,
            supported: status.usageStatsSupported === true,
            accounts: Array.isArray(status.accounts) ? status.accounts : [],
            platform: status.platform,
            reloadKey: refreshNonce,
          }) : null,
          status ? h(DisplayAliases, { status, client: props.client, onStatus: adoptStatus }) : null,
          // Provider-level allowlist: the same block the Models page card renders.
          status ? h(MS.ModelSelectionBlock, {
            adapter: antigravityModelAdapter(props.client),
            disabled: busy,
            externalStatus: status,
            onStatus: adoptStatus,
          }) : null,
          status ? h(AccountsPanel, {
            accounts: status.accounts,
            platform: status.platform,
            activeAccountId: status.activeAccountId,
            cliOnlyQuota: status.cliOnlyQuota === true,
            refreshNonce,
            client: props.client,
            onStatus: adoptStatus,
          }) : null),
        error ? h('div', { role: 'alert', style: { color: '#d9534f', fontSize: 12 } }, error) : null)
    }

    /**
     * Provider parameter rows in the composer's model menu: the same two live
     * settings as the Settings section, at the moment a model is being chosen.
     * Everything is applied through `configure`, so the next request reads the
     * new value and the menu stays open.
     */
    function ModelParameterRows(props) {
      const state = useStore(props.directory.store)
      const selection = state && state.current
      const providerId = useProviderId()
      const active = !!selection && selection.provider === providerId
      const [status, setStatus] = React.useState(cachedSettings)
      const [busy, setBusy] = React.useState(false)
      // Accordion: at most one parameter panel is open at a time.
      const [openKey, setOpenKey] = React.useState(null)
      const rootRef = React.useRef(null)
      const contextButtonRef = React.useRef(null)
      const decodeButtonRef = React.useRef(null)
      React.useEffect(() => {
        if (!active && (providerResolvedFromHost || !selection || !selection.provider)) return undefined
        let live = true
        props.client.statusNow().then((s) => { if (live && s) { rememberSettings(s); setStatus({ ...s }) } }).catch(() => { /* keep the last observation */ })
        return () => { live = false }
      }, [active, props.client, selection && selection.provider])
      // Leaving the menu or locking the rows collapses any open panel.
      React.useEffect(() => {
        if (!active || props.locked) setOpenKey(null)
      }, [active, props.locked])
      // Outside pointerdown or document-capture Escape collapses the open
      // sub-list first — even when ModelSelect kept DOM focus on its trigger
      // button via mousedown preventDefault().
      React.useEffect(() => {
        if (openKey === null) return undefined
        const buttonRefsByKey = { context: contextButtonRef, decode: decodeButtonRef }
        const onPointerDown = (e) => {
          const root = rootRef.current
          if (!root) return
          const inside = typeof root.contains === 'function' ? root.contains(e.target) : root === e.target
          if (!inside) setOpenKey(null)
        }
        const onDocKeyDown = (e) => {
          if (e.key === 'Escape') {
            e.preventDefault?.()
            e.stopPropagation?.()
            const root = rootRef.current
            const activeEl = typeof document !== 'undefined' ? document.activeElement : null
            if (root && activeEl && typeof root.contains === 'function' && root.contains(activeEl)) {
              buttonRefsByKey[openKey]?.current?.focus?.()
            }
            setOpenKey(null)
          }
        }
        document.addEventListener('pointerdown', onPointerDown)
        document.addEventListener('keydown', onDocKeyDown, true)
        return () => {
          document.removeEventListener('pointerdown', onPointerDown)
          document.removeEventListener('keydown', onDocKeyDown, true)
        }
      }, [openKey])
      if (!active) return null
      const buttonRefs = { context: contextButtonRef, decode: decodeButtonRef }
      // First Escape collapses the open sub-list (and stops the menu-level
      // handler); a second Escape, with no sub-list open, lets the menu close.
      const onKeyDown = (e) => {
        if (openKey !== null && e.key === 'Escape') {
          e.preventDefault?.()
          e.stopPropagation?.()
          const ref = buttonRefs[openKey]
          ref?.current?.focus?.()
          setOpenKey(null)
        }
      }
      const fail = (message) => { if (typeof props.reportFailure === 'function') props.reportFailure(message) }
      const apply = (patch) => {
        if (props.locked || busy) return
        setBusy(true)
        props.client.configure(patch).then((s) => {
          rememberSettings(s)
          setStatus({ ...cachedSettings, ...s })
        }, (error) => {
          fail(error instanceof Error ? error.message : String(error))
        }).finally(() => setBusy(false))
      }
      return h('div', { className: 'dsh-agy-list', ref: rootRef, onKeyDown },
        h(ChoiceRow, {
          menu: true,
          label: t('Context', '上下文'),
          options: windowOptions(status),
          value: status ? status.configuredContextWindow ?? 0 : 0,
          disabled: props.locked || busy,
          open: openKey === 'context',
          onToggle: (next) => setOpenKey(next ? 'context' : null),
          buttonRef: contextButtonRef,
          onChange: (v) => apply({ contextWindow: v }),
        }),
        h(ChoiceRow, {
          menu: true,
          label: t('Long decode', '超长续写'),
          options: decodeOptions(),
          value: status ? status.longDecodeContinuations ?? 3 : 3,
          disabled: props.locked || busy,
          open: openKey === 'decode',
          onToggle: (next) => setOpenKey(next ? 'decode' : null),
          buttonRef: decodeButtonRef,
          onChange: (v) => apply({ longDecodeContinuations: v }),
        }))
    }

    return {
      name: PACKAGE,
      inject: ['slots', 'remote'],
      apply(ctx) {
        try {
          const mounted = ctx.remote.$mount({ package: PACKAGE, descriptors: DESCRIPTORS })
          ctx.effect(() => mounted, 'antigravity-acp: mount remote')
        } catch (error) {
          console.error('[dsh-llm-antigravity-acp] remote mount failed:', error)
        }
        const client = makeClient(ctx)
        ctx.effect(() => {
          ensureStyles()
          // Warm the live settings once per page load so the menu rows paint
          // from the cached copy instead of waiting on a round-trip.
          let live = true
          client.statusNow().then((s) => { if (live) rememberSettings(s) }).catch(() => { /* the rows fall back to the last stored copy */ })
          return () => { live = false }
        }, 'antigravity-acp: row styles and live settings')
        ctx.effect(() => ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'antigravity-acp',
          order: 41,
          label: () => 'Antigravity',
          inject: () => ({ client }),
        }, SettingsCard)), 'antigravity-acp: settings section')
        // Second entry point: the Models page's Antigravity card. Both write
        // `visibleModels` through one remote.
        ctx.effect(() => ctx.slots.inject('settings.models.provider-card', () => ctx.slots.register({
          name: 'settings.models.provider-card',
          key: 'llm-antigravity-acp',
          inject: () => ({ adapter: antigravityModelAdapter(client) }),
        }, MS.ModelSelectionBlock)), 'antigravity-acp: model catalog card')
        ctx.inject(['slots', 'modelDirectories'], (scope) => {
          const readOptionalSessions = () => {
            try {
              return typeof scope.get === 'function' ? scope.get('sessions') : undefined
            } catch {
              return undefined
            }
          }
          scope.effect(() => scope.slots.inject('conversation.input.right', () => scope.slots.register({
            name: 'conversation.input.right',
            id: 'antigravity-acp-quota',
            order: 1001,
            inject: (sessionId) => ({
              store: scope.modelDirectories.directoryFor(sessionId).store,
              client,
              sessionId,
              sessions: readOptionalSessions(),
            }),
          }, QuotaPill)), 'antigravity-acp: quota pill')
          scope.effect(() => scope.slots.inject('conversation.input.model.parameters', () => scope.slots.register({
            name: 'conversation.input.model.parameters',
            id: 'antigravity-acp-parameters',
            order: 100,
            inject: (sessionId) => ({ directory: scope.modelDirectories.directoryFor(sessionId), client, sessionId }),
          }, ModelParameterRows)), 'antigravity-acp: model parameter rows')
        })
      },
    }
  },
})

})();
