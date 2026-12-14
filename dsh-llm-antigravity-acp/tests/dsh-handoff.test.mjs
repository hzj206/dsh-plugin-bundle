// Exercise the public host boundaries, including the real Cordis waterfall.
// Only the test doubles below can replace a node. The plugin sees a read API.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Context } from '@deepseek-ai/cordis'
import { Config } from '../lib/config.js'
import { DshHandoff, HANDOFF_REQUIRED, installDshHandoff, planHandoff } from '../lib/dsh-handoff.js'
import { replayPromptWithStats } from '../lib/history.js'

const route = { provider: 'my-agy', model: 'neon' }
const target = { ...route, model: 'hydrogen' }
const text = value => [{ type: 'text', text: value }]
const user = (id, value, kind = 'user') => ({ id, role: 'user', content: text(value), source: { kind } })
const checkpoint = (id, value) => user(id, value, 'compact-checkpoint')
const answer = (id, value) => ({ id, role: 'assistant', content: text(value), source: { kind: 'model', ...route } })
const call = (...ids) => ({ ...answer('call-' + ids[0], ''), content: ids.map(id => ({ type: 'tool-call', name: 'read', id, arguments: '{}' })) })
const result = (id, value) => ({ id: `receipt-${id}`, role: 'tool', toolCallId: id, content: text(value), source: { kind: 'tool', callId: id } })
const initial = (n = 24) => [
  { id: 'sys', role: 'system', content: text('system'), source: { kind: 'system-prompt' } },
  user('rules', 'keep-rules', 'agent-instructions'), checkpoint('prior', 'accepted-checkpoint'),
  ...Array.from({ length: n }, (_, i) => answer('answer' + i, `progress-${i}:` + '记录'.repeat(3000))),
  user('task', 'KEEP TASK'), call('x', 'y'), result('y', 'done-y'), user('notice', 'interleaved', 'runtime-context'),
  result('x', 'done-x'), user('selection', 'switch', 'model-selection'),
]

function fixture(messages = initial(), overrides = {}) {
  let seq = 10000
  const events = new Map(), calls = [], current = { ...route }
  const surface = { nodes: [], replaceGeneration: 0 }
  function append(message, index = seq++) {
    events.set(index, { seq: index, type: message?.role === 'system' ? 'system/message' : 'message', message })
    surface.nodes.push(index)
  }
  // Model a replaced surface: the checkpoint seq exceeds that of the tail.
  messages.forEach((m, i) => append(m, m?.id === 'prior' ? 9000 : i))
  const session = {
    id: 'test-id', surface, get seq() { return seq },
    eventAt: i => events.get(i), deriveEventMessage: e => e.message ?? null,
    requestHeader: () => ({ config: current, tools: [] }),
  }
  const agent = { session, status: 'idle' }
  const read = () => surface.nodes.map(i => events.get(i).message).filter(Boolean)
  const service = {
    config: { auto: true, thresholdRatio: .8, headroomTokens: 65536, modelPolicies: [] },
    async compactRegion(first, last, owner, signal) {
      assert.equal(owner, agent)
      assert.equal(signal.aborted, false)
      const a = surface.nodes.indexOf(first), b = surface.nodes.indexOf(last)
      assert.ok(a >= 1 && b >= a)
      const shadowedSeqs = surface.nodes.slice(a, b + 1)
      const segment = shadowedSeqs.map(i => events.get(i).message).filter(Boolean)
      const prompt = await replayPromptWithStats(segment, [user('instruction', 'summarize'.repeat(300))],
        async () => ({ data: 'AA==', mimeType: 'image/png' }), 160000, false,
        { protectTask: true, requireComplete: true, includeHistoryImages: true })
      assert.equal(prompt.droppedMessages + prompt.omittedHistoryImages + prompt.truncatedToolResults, 0)
      calls.push({ segment, shadowedSeqs, bytes: prompt.textBytes })
      signal.throwIfAborted()
      const index = seq++
      const message = checkpoint(`summary-${index}`, `summary-${index} ` + 's'.repeat(4000))
      events.set(index, { seq: index, type: 'user/message', message })
      surface.nodes.splice(a, b - a + 1, index)
      surface.replaceGeneration++
      return { shadowedSeqs }
    },
  }
  const ctrl = new AbortController()
  const policy = {
    provider: route.provider, enabled: () => true, cloak: () => false, limit: 4,
    contextWindow: () => 256000, meter: { measure: () => ({ totalTokens: 300000 }) },
    reduced: () => false, consumeOversize: () => false, ...overrides,
  }
  const handoff = new DshHandoff(service, policy)
  const event = { agent, signal: ctrl.signal, turn: 9, step: 1, modelSelection: target }
  const failed = { ...event, provider: route.provider, failure: { code: HANDOFF_REQUIRED } }
  const decision = Object.freeze({ kind: 'enter', messages: [user('next', 'continue')] })
  const next = async () => decision
  const command = rawInput => handoff.command({ rawInput, agent, signal: ctrl.signal })
  return { session, agent, service, handoff, calls, event, failed, next, decision, read, append, policy, current, ctrl, command }
}

test('Desktop registration before preset activation: resolve per agent, preserve cold task, never cross a missing or replaced realm', async () => {
  const root=new Context(), owner=fixture(initial(52)), peer=fixture(), absent=fixture()
  const agents=new Map([[owner.agent,owner.service],[peer.agent,peer.service]])
  const grants=new Set()
  for(const h of [owner,peer,absent])h.agent.ctx=root.extend({})
  let command
  root.provide('tokenMeter',owner.policy.meter)
  root.provide('commands',{register(d){command=d;return ()=>{command=undefined}}})
  const plugin=root.plugin(ctx=>installDshHandoff(ctx,{...owner.policy,cold:()=>true,
    bindTurn:(id,signal)=>grants.add(signal)}))
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(command?.name,'agy-handoff')
  const run=(h,input='')=>command.handler({agent:h.agent,rawInput:input,signal:h.ctrl.signal})
  assert.match(run(owner).text,/没有可用的区域压缩/)
  root.provide('agentPresets',{serviceFor(agent,name){assert.equal(name,'compaction');return agents.get(agent)},composedPreset:()=> 'standard'})
  const before=(h,turn=9)=>root.waterfall('agent/pre-step',{...h.event,turn,modelSelection:route},h.next)
  await assert.rejects(before(owner),/尚未启动额外/)
  assert.ok(grants.has(owner.ctrl.signal))
  assert.equal(owner.calls.length,0)
  assert.equal(run(owner,'14').kind,'success')
  await Promise.all([before(peer),before(owner,10)])
  assert.ok(peer.calls.length>0 && peer.calls.length<=4)
  assert.ok(owner.calls.length>4)
  assert.equal(owner.read().at(-1).id,'selection')
  assert.equal(owner.read().find(m=>m.id==='task').content[0].text,'KEEP TASK')
  root.provide('compaction',peer.service)
  await new Promise(resolve=>setImmediate(resolve))
  assert.equal(run(absent).kind,'error','a preset without compaction may not borrow Host or sibling')
  await assert.rejects(root.waterfall('agent/request-error',absent.failed,async()=>undefined),/没有可用的区域压缩/)
  const replacement=fixture(initial(55))
  replacement.agent.ctx=root.extend({})
  agents.set(replacement.agent,replacement.service)
  assert.equal(run(replacement,'20').kind,'success')
  agents.set(replacement.agent,peer.service)
  await assert.rejects(before(replacement),/已过期或历史已变化/)
  assert.equal(replacement.calls.length,0)
  await plugin.dispose()
  assert.equal(command,undefined)
  assert.equal(await before(absent),absent.decision)
})

test('admit the current user batch before an over-budget cold pause, never commit a switch to do so',async()=>{
  const paused=[]
  const h=fixture(initial(55),{cold:()=>true,deferPause:(...args)=>{paused.push(args);return true}})
  assert.equal(await h.handoff.before({...h.event,modelSelection:route},h.next),h.decision)
  assert.equal(paused.length,1)
  assert.equal(paused[0][0],h.session.id)
  assert.equal(paused[0][1],h.event.signal)
  assert.match(paused[0][2],/尚未启动额外/)
  await assert.rejects(h.handoff.before({...h.event,turn:10},h.next),/尚未启动额外/)
  assert.equal(paused.length,1)
  assert.equal(h.calls.length,0)
})

test('a single cold rebuild near the wire limit does not spend an extra summary merely for headroom',async()=>{
  const h=fixture([initial()[0],answer('big','p'.repeat(155000)),user('last','keep')],{cold:()=>true})
  await h.handoff.before({...h.event,modelSelection:route},h.next)
  assert.equal(h.calls.length,0)
})

test('DSH pre-step follows live surface order; only host checkpoints replace raw progress, never the task, rules or parallel receipts', async () => {
  const h = fixture()
  const before = h.read()
  const root = new Context()
  let invoked = 0
  const off = h.handoff.install(root)
  const outcome = await root.waterfall('agent/pre-step', h.event, async () => { invoked++; return h.decision })
  assert.equal(outcome, h.decision)
  assert.equal(invoked, 1)
  assert.ok(h.calls.length >= 2 && h.calls.length <= 4)
  for (const c of h.calls) assert.ok(c.bytes <= 160000)
  const all = [...h.calls.flatMap(c => c.segment), ...h.read()]
  for (const m of before) assert.equal(all.filter(row => row.id === m.id).length, 1, m.id)
  assert.deepEqual(h.read().slice(0, 3), before.slice(0, 3))
  assert.deepEqual(h.read().slice(-6), before.slice(-6))
  assert.equal(planHandoff(h.session, h.decision.messages, false).range, undefined)
  off()
  const other = fixture()
  assert.equal(await root.waterfall('agent/pre-step', other.event, other.next), other.decision)
  assert.equal(other.calls.length, 0)
})

test('never split interleaved parallel calls; duplicate IDs, missing calls and late results fail before a single transaction', async () => {
  const h = fixture([initial()[0], answer('big', 'a'.repeat(125000)), call('p','q'), result('q','q'.repeat(27000)),
    user('tick','tick','runtime-context'), result('p','p'.repeat(27000)), answer('big2','b'.repeat(80000)),user('task','new')])
  await h.handoff.before(h.event, h.next)
  for (const rows of [...h.calls.map(c => c.segment), h.read()]) {
    const count = rows.filter(m => ['call-p','receipt-q','receipt-p','tick'].includes(m.id)).length
    assert.ok(count === 0 || count === 4)
  }
  for (const row of [call('p'), call('p','p'), result('gone','ok')]) {
    const b = fixture([...initial(), row])
    await assert.rejects(b.handoff.before(b.event, b.next), {code:'CONTEXT_INTEGRITY'})
    assert.equal(b.calls.length,0)
  }
})

test('pins the latest system update, useful raw tail and checkpoint across several independent ranges', async () => {
  const rows=initial(25)
  rows.splice(6,0,{...rows[0],id:'system-update',content:text('keep these new rules')})
  rows.push(answer('tail','last exact progress'),user('tick','status','runtime-context'))
  const h=fixture(rows)
  await h.handoff.before(h.event,h.next)
  assert.ok(h.calls.length>=2)
  const remaining = h.read().map(m=>m.id)
  for (const name of ['sys','prior','rules','system-update','task','tail','tick','call-x','receipt-y','receipt-x']) assert.ok(remaining.includes(name),name)
})

test('wrong provider, external summary route, disabled automation, rejected and aborted steps pass through untouched', async () => {
  for (const change of [
    h => { h.event.modelSelection = {provider:'external', model:'other'} },
    h => { h.current.provider = 'other' },
    h => { h.policy.enabled = () => false },
    h => { h.policy.limit = 0 },
    h => { h.service.config.auto = false },
    h => { h.service.config.summarizationProvider = 'not-local' },
    h => { h.service.config.modelPolicies = [{...route,summarizationProvider:'other'}] },
    h => h.ctrl.abort(),
  ]) {
    const h = fixture()
    change(h)
    assert.equal(await h.handoff.before(h.event, h.next), h.decision)
    assert.equal(h.calls.length,0)
  }
  const h = fixture(), reject = {kind:'reject'}
  assert.equal(await h.handoff.before(h.event, async()=>reject), reject)
  assert.equal(h.calls.length,0)
})

test('40% warm model switch remains incremental; a scoped oversize or reduced binding forces handoff even on the same route', async () => {
  const h = fixture(undefined,{meter:{ measure(session, header){
    assert.equal(session, h.session); assert.equal(header.config.model, target.model)
    return {totalTokens:102400}
  } }})
  assert.equal(await h.handoff.before(h.event, h.next), h.decision)
  assert.equal(h.calls.length,0)
  h.service.config.modelPolicies.push({...target, thresholdRatio:.35})
  await h.handoff.before(h.event, h.next)
  assert.ok(h.calls.length)
  for (const key of ['consumeOversize','reduced']) {
    const b = fixture(undefined,{[key]: () => true})
    await b.handoff.before({...b.event,modelSelection:route}, b.next)
    assert.ok(b.calls.length)
  }
})

test('retry is exclusive to an unsent cold handoff after proven commit; live user batch is preserved even after tool notices', async () => {
  const h = fixture()
  const ctx = new Context(), off = h.handoff.install(ctx)
  await ctx.waterfall('agent/pre-step',{...h.event, modelSelection:route}, h.next)
  assert.equal(h.calls.length,0)
  h.append(user('current1','do not replay my actions'))
  h.append(user('current2','unfinished instructions'))
  h.append(user('context','metadata','runtime-context'))
  let downstream = 0
  const failure = e => ctx.waterfall('agent/request-error', e, async()=>{downstream++})
  for (const e of [{...h.failed, provider:'other'},{...h.failed, failure:{code:'CONTEXT_INTEGRITY'}}]) assert.equal(await failure(e), undefined)
  assert.equal(h.calls.length,0)
  assert.deepEqual(await failure(h.failed), {kind:'retry'})
  assert.equal(await failure(h.failed),undefined)
  assert.equal(downstream,3)
  assert.deepEqual(h.read().slice(-3).map(m=>m.id),['current1','current2','context'])
  assert.ok(h.read().some(m=>m.id==='task'),'a newly admitted continue must not displace the prior task')
  off()
  const small = fixture(initial(1))
  assert.equal(await small.handoff.recover(small.failed, async()=>undefined),undefined)
})

test('disposal cancels in-flight handoffs; uncommitted, mismatched or non-shrinking checkpoints cannot authorize a retry', async () => {
  for (const mode of ['none','wrong','larger','cancel','dispose','failure']) {
    const h=fixture(), original=h.service.compactRegion, off=h.handoff.install(new Context())
    h.service.compactRegion=async (...args)=>{
      if(mode==='none') return {shadowedSeqs:[]}
      if(mode==='failure') throw Error('upstream interrupted')
      if(mode==='cancel') h.ctrl.abort()
      if(mode==='dispose') off()
      if(mode==='cancel'||mode==='dispose') { assert.ok(args[3].aborted); args[3].throwIfAborted() }
      const result=await original(...args)
      if(mode==='wrong') return {shadowedSeqs:[...result.shadowedSeqs].reverse()}
      if(mode==='larger') h.read().find(m=>m.id.startsWith('summary-')).content=text('z'.repeat(151000))
      return result
    }
    await assert.rejects(h.handoff.recover(h.failed,async()=>undefined), mode==='failure' ? /interrupted/ : mode==='cancel'||mode==='dispose' ? {name:'AbortError'} : {code:'CONTEXT_INTEGRITY'})
    if(mode!=='dispose')off()
    assert.ok(h.calls.length<=1)
  }
})

test('human-only budget preflight, single-turn permission, partial progress and restart from effective checkpoints', async () => {
  const h=fixture(initial(60))
  assert.equal(Config({}).maxHandoffSegments,4)
  let def
  const off=h.handoff.registerCommand({register(d){def=d;return ()=>{def=undefined}}})
  assert.equal(def.name,'agy-handoff')
  const run=rawInput=>def.handler({agent:h.agent,rawInput,signal:h.ctrl.signal})
  assert.match(run('').text,/至少 \d+ 段/)
  for (const bad of ['-1','0','65','0x10','1.1','10 later']) assert.equal(run(bad).kind,'error')
  assert.equal(h.calls.length,0)
  assert.equal(run('64').kind,'success')
  assert.match(run('').text,/下一轮上限 64 段，剩余 \d+ 分钟/)
  assert.match(run('cancel').text,/恢复默认上限 4 段/)
  await assert.rejects(h.handoff.before(h.event,h.next),/尚未启动额外/)
  assert.equal(h.calls.length,0)
  assert.equal(run('2').kind,'success')
  const turn={...h.event,turn:10}
  await assert.rejects(h.handoff.before(turn,h.next),/达到 2 段/)
  assert.equal(h.calls.length,2)
  await assert.rejects(h.handoff.before({...turn, step:2},h.next),/达到 2 段/)
  assert.equal(h.calls.length,2)
  const committed=new Set(h.calls.flatMap(c=>c.shadowedSeqs))
  assert.equal(run('64').kind,'success')
  await h.handoff.before({...turn,turn:11},h.next)
  assert.ok(h.calls.length>4)
  assert.ok(h.calls.slice(2).every(c=>c.shadowedSeqs.every(n=>!committed.has(n))))
  assert.match(run('').text,/暂不需要/)
  off();assert.equal(def,undefined)
})

test('authorization cannot spill across sessions, unrelated turns, busy agents or changed surfaces', async () => {
  for (const mode of ['other','reject','changed','busy','elsewhere']) {
    const h=fixture(initial(31),{limit:1})
    h.handoff.registerCommand({register(){return ()=>{}}})
    if(mode==='busy')h.agent.status='running'
    assert.equal(h.command('10').kind,mode==='busy'?'error':'success')
    if(mode==='other')await h.handoff.before({...h.event,modelSelection:{provider:'elsewhere'}},h.next)
    if(mode==='reject')await h.handoff.before(h.event,async()=>({kind:'reject'}))
    if(mode==='changed')h.append(user('changed','new input'))
    if(mode==='elsewhere') {
      const other=fixture(initial(31))
      await assert.rejects(h.handoff.before({...other.event,turn:10},other.next),/尚未启动额外/)
    } else await assert.rejects(h.handoff.before({...h.event,turn:10},h.next),/尚未启动额外/)
    assert.equal(h.calls.length,0)
  }
})

test('no command service: do not spend on a handoff known to exceed the cap; runtime-disabled reasons are actionable', async () => {
  const h = fixture(initial(60))
  await assert.rejects(h.handoff.before(h.event, h.next), /不提供交接命令.*maxHandoffSegments/)
  assert.equal(h.calls.length,0)
  h.policy.limit=0
  assert.match(h.command('').text,/maxHandoffSegments 为 0/)
  h.policy.enabled=()=>false
  assert.match(h.command('').text,/Bridge/)
})

test('one indivisible oversized receipt is never shortened or admitted to a partial checkpoint', async () => {
  const h=fixture([initial()[0],call('p'),result('p','x'.repeat(180000)),user('task','continue')])
  await assert.rejects(h.handoff.before(h.event,h.next),/没有可完整压缩/)
  assert.equal(h.calls.length,0)
  const big = fixture(initial(1))
  await assert.rejects(big.handoff.before(big.event,async()=>({kind:'enter', messages:[user('live','x'.repeat(200000))]})),/当前指令/)
  assert.equal(big.calls.length,0)
})

test('estimateSegments accounts for checkpoint overhead and guides direct continuation when remaining work fits the default cap', async () => {
  // Large session where raw minimumSegments undercounts checkpoint rollup overhead
  const large = fixture(initial(90))
  large.handoff.registerCommand({ register() { return () => {} } })
  const plan = planHandoff(large.session, [], false)
  const rawMin = Math.ceil((plan.bytes - (160000 - 8192)) / (160000 - 12288))
  assert.ok(plan.estimatedSegments > rawMin, `expected simulated estimate (${plan.estimatedSegments}) to exceed naive lower bound (${rawMin})`)
  const preview = large.command('')
  assert.equal(preview.kind, 'success')
  assert.match(preview.text, new RegExp(`至少 ${rawMin} 段.*预计约 ${plan.estimatedSegments} 段`))
  await assert.rejects(large.handoff.before(large.event, large.next), new RegExp(`预计至少需 ${rawMin} 段（计入摘要合并预计约 ${plan.estimatedSegments} 段）`))

  // Small session within default limit tells user they can continue directly without extra approval
  const small = fixture(initial(24))
  small.handoff.registerCommand({ register() { return () => {} } })
  const smallPreview = small.command('')
  assert.equal(smallPreview.kind, 'success')
  assert.match(smallPreview.text, /当前预计未超默认上限（4 段），可直接继续原任务/)
})
