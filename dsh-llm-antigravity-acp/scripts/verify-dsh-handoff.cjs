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
const { BasicCompactionEngine } = fromHost('dsh-compaction-basic')
const { createUserMessage } = fromHost('dsh-llm')
const { CommandRuntime } = fromHost('dsh-commands')
const { installDshHandoff, planHandoff } = require('../lib/dsh-handoff.js')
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
  for(let i=0;i<24;i++)session.append('user/message',user(`historical-${i}:`+'提问'.repeat(3134)),{surfaceOp:'append'})
  return session
}
async function main() {
  const session = process.argv[2] ? snapshot(process.argv[2],Number(process.argv[3])) : synthetic()
  const ctx = new Context()
  const route = session.requestHeader().config
  const incoming = [user('offline test of an unadmitted user message')]
  const before = planHandoff(session,incoming,false)
  const start = session.seq
  const seen = new Set(session.surface.nodes)
  const firstCheckpoint = session.surface.nodes.find(seq => session.deriveEventMessage(session.eventAt(seq))?.source?.kind === 'compact-checkpoint')
  let peak=0, calls=0, summaryImages=0, rejected=0, preflightFailures=0
  const meter = new TokenMeter(ctx)
  const commands = new CommandRuntime(ctx)
  const checked = {host: {config:{}}, engineMode:()=> 'bridge', promptCloak:()=>false, oversizedSummaries: new WeakMap()}
  ctx.provide('llm',{
    async resolveModelInfo(){return {context:{contextWindow:256000}}},
    imageRequestPricing(){}, fileRequestText(){return undefined},
    async *stream(options) {
      assert.equal(options.purpose,'compaction')
      assert.equal(options.provider,route.provider)
      // No runtime constructor: test just the real, side effect-free size gate.
      try { AntigravityRuntime.prototype.precheckSummary.call(checked, options) }
      catch(error) { preflightFailures++; throw error }
      const {messages} = splitSystem(options)
      const result = await replayPromptWithStats(messages.slice(0,-1),messages.slice(-1),async()=>{
        summaryImages++
        return {data:'AA==',mimeType:'image/png'} // Never open actual attachments.
      },LOCKED_REPLAY_BUDGET_BYTES,false,{protectTask:true,includeHistoryImages:true,requireComplete:true})
      assert.equal(result.droppedMessages + result.omittedHistoryImages + result.truncatedToolResults,0)
      peak=Math.max(peak,result.textBytes)
      calls++
      const text=`SIMULATED CHECKPOINT ${calls}\n`+'model placeholder; '.repeat(700)
      yield {type:'block-start',index:0,blockType:'text'}
      yield {type:'text-delta',index:0,text}
      yield {type:'block-end',index:0,block:{type:'text',text}}
      yield {type:'finish',reason:{kind:'stop'}}
    },
  })
  const service = new BasicCompactionEngine(ctx)
  const {compactRegion} = service
  service.compactRegion = async function(...args) {
    const result = await compactRegion.call(this,...args)
    for (const seq of result.shadowedSeqs) seen.delete(seq)
    return result
  }
  const agent={session,options:route,status:'idle',ctx,id:'detached'}
  const policy={provider:route.provider,limit:4,enabled:()=>true,cloak:()=>false,contextWindow:()=>256000,
    reduced:()=>!process.argv[2],consumeOversize:(id,signal)=>AntigravityRuntime.prototype.consumeOversizedSummary.call(checked,id,signal)}
  const plugin = ctx.plugin(world => installDshHandoff(world,policy))
  const uncalibrate = installRealUsageCompactionCalibrator(meter,policy)
  await new Promise(resolve=>setImmediate(resolve))
  const run = async line => (await commands.execute(agent,line,[],new AbortController().signal))?.result
  assert.equal((await run('/agy-handoff'))?.kind,'success')
  assert.equal(calls,0)
  const selection = {provider:route.provider,model:'gemini-4-hydrogen'}
  const pressureBefore=meter.measure(session,{...session.requestHeader(),config:selection}).totalTokens
  let turn=10000
  for(;;) {
    if (rejected) {
      const grant = await run('/agy-handoff 48')
      assert.equal(grant?.kind,'success')
    }
    agent.status='running'
    session.append('turn/start',{turn})
    const event={agent,turn,step:1,signal:new AbortController().signal,modelSelection:selection,messages:incoming}
    const decision={kind:'enter',messages:incoming}
    try {
      assert.equal(await ctx.waterfall('agent/pre-step',event,async()=>decision),decision)
      assert.equal(await ctx.waterfall('agent/request',event,async()=>selection),selection)
      break
    } catch(error) {
      if(!error.message.includes('尚未启动额外') || ++rejected>1)throw error
      assert.equal(calls,0)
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
  assert.ok(calls>0 && calls<=64)
  const after = planHandoff(session,incoming,false)
  assert.equal(after.range,undefined)
  for(const seq of seen)assert.ok(session.surface.nodes.includes(seq))
  const {messages}=splitSystem({messages:session.deriveMessages()})
  const result=await replayPromptWithStats(messages,incoming,async()=>undefined,LOCKED_REPLAY_BUDGET_BYTES,false,{protectTask:true,requireText:true,includeHistoryImages:false})
  assert.equal(result.droppedMessages + result.truncatedToolResults,0)
  const counts={}
  for(let i=start;i<session.seq;i++){
    const {type}=session.eventAt(i);counts[type]=(counts[type]??0)+1
  }
  assert.equal(counts['compaction/summary'],calls)
  assert.equal(counts['compaction/end'],calls + preflightFailures)
  assert.equal(counts['compaction/start'],counts['compaction/end'])
  assert.equal(counts['tool/call'],undefined)
  const uncoveredNodes=[...seen].filter(seq=>!session.surface.nodes.includes(seq)).length
  console.log(JSON.stringify({detached:true,initialNodes:before.nodes.length,initialBytes:before.bytes,pressureBefore,pressureAfter,
    summaryCallsSimulated:calls,capPauses:rejected,stockOversizeBlockedLocally:preflightFailures,peakSummaryInputBytes:peak,simulatedImages:summaryImages,
    priorCheckpointRetained:firstCheckpoint!==undefined,remainingNodes:after.nodes.length,finalTextBytes:result.textBytes,
    uncoveredNodes,executedTools:counts['tool/call']??0,network:false}))
}
main().catch(error=>{
  // Keep any malformed/private source data out of the failure output.
  console.error(error.name,error.code??'',error.stack?.split('\n').filter(s=>s.startsWith('    at ')).slice(0,5))
  process.exitCode=1
})
