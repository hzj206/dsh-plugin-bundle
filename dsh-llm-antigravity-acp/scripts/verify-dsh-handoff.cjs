// Offline integration with the installed Desktop Session, TokenMeter and
// BasicCompactionEngine. No live Context, real provider, attachments or writes.
// ELECTRON_RUN_AS_NODE=1 "$DSH_NODE_EXECUTABLE" scripts/verify-dsh-handoff.cjs [snapshot.zstd exclusiveEnd]
'use strict'
const assert = require('node:assert/strict')
const fs = require('node:fs')
const p = require('node:path')
const zlib = require('node:zlib')
const { pathToFileURL } = require('node:url')
const { registerHooks } = require('node:module')
assert.ok(process.env.DSH_INSTALL_DIR && process.versions.electron, 'Run with the Desktop runtime')
const anchor = pathToFileURL(p.join(process.env.DSH_INSTALL_DIR, 'package.json')).href
const lib = pathToFileURL(p.resolve(__dirname, '../lib')).href
registerHooks({ resolve(specifier, context, next) {
  return next(specifier, context.parentURL?.startsWith(lib) && specifier.startsWith('@deepseek-ai/')
    ? { ...context, parentURL:anchor } : context)
} })
const fromHost = name => require(p.join(p.dirname(process.env.DSH_INSTALL_DIR), name, 'lib/index.js'))
const { Context } = fromHost('cordis')
const { Session } = fromHost('dsh-session')
const { TokenMeter } = fromHost('dsh-token-meter')
const { Loader } = fromHost('cordis-plugin-loader')
const { createScope } = fromHost('dsh-scope')
const { agentEvents } = fromHost('dsh-agent')
const { AgentPresetRegistry } = fromHost('dsh-agent-preset-registry')
const { createUserMessage, LlmAdapter, LlmRuntime } = fromHost('dsh-llm')
const { CommandRuntime } = fromHost('dsh-commands')
const { installDshHandoff, planHandoff, HANDOFF_REQUIRED } = require('../lib/dsh-handoff.js')
const { planPrompt } = require('../lib/acp-session.js')
const { AntigravityRuntime } = require('../lib/runtime.js')
const { installRealUsageCompactionCalibrator } = require('../lib/compaction-calibration.js')
const { splitSystem, replayPromptWithStats, LOCKED_REPLAY_BUDGET_BYTES } = require('../lib/history.js')
const { imageOffloadProjection } = require(p.join(p.dirname(process.env.DSH_INSTALL_DIR), 'dsh-compaction-image-offload/lib/types/projection.js'))

// Read only this caller-selected snapshot. Never persist or print its contents.
function snapshot(file, limit) {
  assert.ok(Number.isSafeInteger(limit) && limit > 0 && limit <= 200000)
  assert.ok(fs.statSync(file).size < 128*1024*1024)
  const data = fs.readFileSync(file), magic = Buffer.from('28b52ffd', 'hex'), events = []
  let size = 0
  for (let i=0; i<data.length && events.length < limit;) {
    assert.ok(data.subarray(i,i+4).equals(magic))
    const decoded = zlib.zstdDecompressSync(data.subarray(i), { info:true, maxOutputLength: 32*1024*1024 })
    const consumed = decoded.engine.bytesWritten
    assert.ok(consumed>0)
    i += consumed
    size += decoded.buffer.length
    assert.ok(size < 320*1024*1024)
    for (const line of decoded.buffer.toString().trim().split('\n')) {
      const row = JSON.parse(line)
      if (row.seq !== undefined && row.seq < limit) events.push(row)
    }
  }
  assert.equal(events.length,limit)
  return Session.create('offline-copy', events, undefined, undefined, [imageOffloadProjection])
}
const user = text => createUserMessage({content:[{type:'text',text}],source:{kind:'user'}})
function synthetic() {
  const session = Session.create('offline-example')
  session.append('request/header',{header:{config:{provider:'antigravity',model:'gemini-4-neon'}},reason:'initial'})
  const turns=process.argv.includes('--switch') ? 136 : 24
  for(let i=0;i<turns;i++)session.append('user/message',user(`historical-${i}:`+'提问'.repeat(3134)),{surfaceOp:'append'})
  return session
}
async function main() {
  const args = process.argv.slice(2).filter(v=>!v.startsWith('--'))
  const session = args[0] ? snapshot(args[0], Number(args[1])) : synthetic()
  const mode = process.argv.includes('--switch') ? 'switch' : process.argv.includes('--late') ? 'late' : 'restart'
  const partial = process.argv.includes('--partial')
  const ctx = new Context()
  const route = session.requestHeader().config
  const incoming = [user('offline test of an unadmitted user message')]
  const cloak = !process.argv.includes('--plain')
  const before = planHandoff(session,incoming,cloak)
  const start = session.seq
  const seen = new Set(session.surface.nodes)
  const firstCheckpoint = session.surface.nodes.find(seq => session.deriveEventMessage(session.eventAt(seq))?.source?.kind === 'compact-checkpoint')
  let peak=0, calls=0, summaryImages=0, rejected=0, preflightFailures=0
  const meter = new TokenMeter(ctx)
  const commands = new CommandRuntime(ctx)
  const checked = {host: {config:{},readImage:async()=>undefined},engineMode:()=> 'bridge',promptCloak:()=>cloak,
    promptBudget:()=>LOCKED_REPLAY_BUDGET_BYTES,oversizedSummaries:new WeakMap(),notice(){},
    turnSessions:new WeakMap(),handoffPauses:new WeakMap(),windows:{empty:true}}
  function renderMain(options) {
    const {system,messages}=splitSystem(options,cloak)
    const conv={purpose:'main',engineMode:'bridge',health:{noteReplayTruncation(skipped){assert.equal(skipped,0)}}}
    const plan=planPrompt(conv,system,messages,route.provider)
    return AntigravityRuntime.prototype.renderBounded.call(checked,conv,{},{},plan.history,plan.input,cloak)
  }
  const llm = new LlmRuntime(ctx)
  const offAdapter=llm.registerAdapter([route.provider],new class extends LlmAdapter {
    async resolveModel(provider,id){return {provider,id,name:id,inputModalities:['text','image'],toolUpdate:'in-history',context:{contextWindow:256000}}}
    async *stream(options) {
      if (!options.purpose && checked.handoffPauses.has(options.signal)) {
        yield* AntigravityRuntime.prototype.stream.call(checked,options)
        assert.fail('budget stop should not enter ACP')
      }
      if (!options.purpose && mode === 'late') {
        await renderMain(options)
        assert.fail('a real cold input guard should have stopped this oversized request')
      }
      assert.equal(options.purpose,'compaction')
      assert.equal(options.provider,route.provider)
      // No runtime constructor: test just the real, side effect-free size gate.
      try { AntigravityRuntime.prototype.precheckSummary.call(checked, options) }
      catch(error) { preflightFailures++; throw error }
      const {messages} = splitSystem(options,cloak)
      const result = await replayPromptWithStats(messages.slice(0,-1),messages.slice(-1),async()=>{
        summaryImages++
        return {data:'AA==',mimeType:'image/png'} // Never open actual attachments.
      },LOCKED_REPLAY_BUDGET_BYTES,cloak,{protectTask:true,includeHistoryImages:true,requireComplete:true})
      assert.equal(result.droppedMessages + result.omittedHistoryImages + result.truncatedToolResults,0)
      peak=Math.max(peak,result.textBytes)
      calls++
      const text=`SIMULATED CHECKPOINT ${calls}\n`+'model placeholder; '.repeat(700)
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    }
  }())
  // Desktop registers the provider on Host, but compaction is owned by a
  // retained preset group. Neither the Host nor agent.ctx can resolve it.
  const loader = new Loader(ctx, {baseUrl:anchor})
  loader.builtins.group = fromHost('cordis-plugin-group').default
  // Resolve the packaged ESM exports from the ASAR, not a workspace installer.
  loader.builtins.basic = fromHost('dsh-compaction-basic').default
  loader.builtins.compact = fromHost('dsh-command-compact')
  loader.builtins.pruner = fromHost('dsh-compaction-tool-result-pruner').default
  ctx.provide('sessions', {})
  const presets = new AgentPresetRegistry(ctx, {default:'standard'})
  const removePreset = await presets.register({id:'standard',plugins:[{
    id:'compaction',name:'cordis:group',group:true,isolate:{compaction:true,toolResultPruner:true},
    config:[{id:'compaction-basic',name:'cordis:basic'},
      {id:'command-compact',name:'cordis:compact'},
      {id:'tool-result-pruner',name:'cordis:pruner',config:{thresholdChars:8192,headChars:4096,tailChars:1024}}],
  }]})
  const agent={session,options:route,status:'idle',id:'detached'}
  const scope = createScope(ctx,agent)
  agent.ctx=scope.ctx
  await presets.mount(agent.ctx,'standard')
  const dispatch = agentEvents(ctx,agent)
  const service = presets.serviceFor(agent,'compaction')
  assert.equal(ctx.get('compaction'),undefined)
  assert.equal(agent.ctx.get('compaction'),undefined)
  assert.equal(typeof service?.compactRegion,'function')
  assert.ok(commands.find(agent,'compact'))
  assert.ok(presets.serviceFor(agent,'toolResultPruner'))
  const policy={provider:route.provider,limit:4,enabled:()=>true,cloak:()=>cloak,contextWindow:()=>256000,
    reduced:()=>false,cold:()=>mode==='restart',consumeOversize:(id,signal)=>AntigravityRuntime.prototype.consumeOversizedSummary.call(checked,id,signal),
    bindTurn:(id,signal)=>AntigravityRuntime.prototype.bindContextTurn.call(checked,id,signal),
    deferPause:(...args)=>AntigravityRuntime.prototype.deferHandoffPause.call(checked,...args)}
  const plugin = ctx.plugin(world => installDshHandoff(world,policy))
  const uncalibrate = installRealUsageCompactionCalibrator(meter,policy)
  await new Promise(resolve=>setImmediate(resolve))
  const run = async line => (await commands.execute(agent,line,[],new AbortController().signal))?.result
  assert.equal((await run('/agy-handoff'))?.kind,'success')
  assert.equal(calls,0)
  const selection = {provider:route.provider,model:mode==='switch'?'gemini-4-hydrogen':route.model}
  const reserved = new Set()
  let lateRetries=0, pauses=0
  const pressureBefore=meter.measure(session,{...session.requestHeader(),config:selection}).totalTokens
  let turn=10000
  for(;;) {
    if (rejected || partial) {
      const grant = await run(partial && !pauses ? '/agy-handoff 1' : '/agy-handoff 48')
      assert.equal(grant?.kind,'success')
    }
    agent.status='running'
    session.append('turn/start',{turn})
    const messages=reserved.size ? [user('continue offline')] : incoming
    const event={turn,step:1,signal:new AbortController().signal,modelSelection:selection,messages}
    const decision={kind:'enter',messages}
    try {
      assert.equal(await dispatch.waterfall('agent/pre-step',event,async()=>decision),decision)
      assert.equal(await dispatch.waterfall('agent/request',{turn,step:1,signal:event.signal},async()=>selection),selection)
      const prepared=await llm.prepareCall(selection,event.signal)
      assert.equal(prepared.context.contextWindow,256000)
      for(const message of messages)reserved.add(session.append('user/message',message,{surfaceOp:'append'}).seq)
      const paused=checked.handoffPauses.has(event.signal)
      if(paused || mode==='late') {
        const stream=await Array.fromAsync(llm.stream({...selection,signal:event.signal,sessionId:session.id,messages:session.deriveMessages(),toolHistory:session.toolHistory()}))
        const failure=stream.at(-1)?.reason?.failure
        if(paused){
          assert.equal(failure?.code,'CONTEXT_INTEGRITY')
          assert.match(failure.message,/本次输入已留在 DSH/)
          throw new Error(failure.message)
        }
        assert.equal(failure?.code,HANDOFF_REQUIRED)
        const failed={...event,provider:selection.provider,failure}
        const recover=()=>dispatch.waterfall('agent/request-error',failed,async()=>undefined)
        assert.deepEqual(await recover(),{kind:'retry'})
        lateRetries++
        assert.equal(await recover(),undefined)
        assert.ok([...reserved].every(seq=>session.surface.nodes.includes(seq)))
      }
      break
    } catch(error) {
      if (partial && error.message.includes('达到 1 段') && !pauses) { assert.equal(calls,1); pauses++ }
      else if (error.message.includes('尚未启动额外') && !rejected) {assert.equal(calls,0);rejected++}
      else throw error
      session.append('turn/end',{turn,reason:{kind:'error',error:{code:'CONTEXT_INTEGRITY',message:'offline budget reached'}}})
      agent.status='idle'
      turn++
    }
  }
  const pressureAfter=meter.measure(session,{...session.requestHeader(),config:selection}).totalTokens
  assert.ok(pressureAfter<256000-65536)
  if (firstCheckpoint !== undefined) assert.ok(session.surface.nodes.includes(firstCheckpoint),'prior checkpoint was not retained verbatim')
  uncalibrate()
  await plugin.dispose()
  assert.equal(commands.find(agent,'agy-handoff'),undefined)
  assert.ok(commands.find(agent,'compact'))
  await scope.dispose()
  await removePreset()
  offAdapter()
  assert.ok(calls>0 && calls<=64)
  if (partial) assert.equal(pauses,1)
  const live = reserved.size ? [] : incoming
  const after = planHandoff(session,live,cloak)
  assert.equal(after.range,undefined)
  // Walk the committed surface backwards through every DSH replacement.
  // A host prune is not a summary and only counts with the same tool id and
  // a traceable original. Any silent drop, overlap or missing edge fails.
  const covered=new Set(session.surface.nodes)
  let hostPrunes=0
  for(let i=session.seq-1;i>=start;--i){
    const replacement=session.eventAt(i)
    if(replacement.surfaceOp?.op!=='replace')continue
    assert.ok(covered.delete(i))
    const owner=session.eventAt(i-1)
    const sources=owner.data.shadowedSeqs
    assert.equal(sources[0],replacement.surfaceOp.startSeq)
    assert.equal(sources.at(-1),replacement.surfaceOp.endSeq)
    if(owner.type==='compaction/prune') {
      hostPrunes++
      assert.equal(replacement.type,'tool/result')
      assert.equal(sources.length,1)
      const prior=session.deriveEventMessage(session.eventAt(sources[0]))
      const next=session.deriveEventMessage(replacement)
      assert.ok(prior.toolCallId && prior.toolCallId===next.toolCallId && prior.id===next.id)
    } else {
      assert.equal(owner.type,'compaction/summary')
      assert.equal(replacement.data.source.kind,'compact-checkpoint')
    }
    for(const seq of sources){assert.ok(!covered.has(seq));covered.add(seq)}
  }
  for(const seq of seen)assert.ok(covered.has(seq))
  const blocks=await renderMain({messages:[...session.deriveMessages(),...live]})
  const wire=blocks.filter(b=>b.type==='text').map(b=>b.text).join('')
  const finalTextBytes=Buffer.byteLength(wire)
  assert.ok(finalTextBytes<=LOCKED_REPLAY_BUDGET_BYTES)
  assert.equal(wire.replace(/[\u200B-\u200D\uFEFF]/g,'').split(incoming[0].content[0].text).length,2)
  const counts={}
  for(let i=start;i<session.seq;i++){
    const {type}=session.eventAt(i);counts[type]=(counts[type]??0)+1
  }
  assert.equal(counts['compaction/summary'],calls)
  assert.equal(counts['compaction/end'],calls + preflightFailures)
  assert.equal(counts['compaction/start'],counts['compaction/end'])
  assert.equal(counts['tool/call'],undefined)
  const uncoveredNodes=[...seen].filter(seq=>!covered.has(seq)).length
  console.log(JSON.stringify({detached:true,isolatedPreset:true,mode,pauses,lateRetries,hostPrunes,initialNodes:before.nodes.length,initialBytes:before.bytes,pressureBefore,pressureAfter,
    summaryCallsSimulated:calls,capPauses:rejected,stockOversizeBlockedLocally:preflightFailures,peakSummaryInputBytes:peak,simulatedImages:summaryImages,
    priorCheckpointRetained:firstCheckpoint!==undefined,remainingNodes:after.nodes.length,finalTextBytes,cloak,
    uncoveredNodes,executedTools:counts['tool/call']??0,network:false}))
}
main().catch(error=>{
  // Keep any malformed/private source data out of the failure output.
  console.error(error.name,error.code??'',process.argv.slice(2).some(v=>!v.startsWith('--'))?'':error.message.slice(0,450),error.stack?.split('\n').filter(s=>s.startsWith('    at ')).slice(0,5))
  process.exitCode=1
})
