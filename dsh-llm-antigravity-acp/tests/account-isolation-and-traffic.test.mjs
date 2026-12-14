// Local deterministic regressions: no provider, login, browser or real account.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { AccountPool, buildLayouts, parseResetTime } from '../lib/accounts.js'
import { AntigravityRuntime } from '../lib/runtime.js'
import { QuotaReader, parseUsage } from '../lib/quota.js'
import { Config } from '../lib/config.js'
import { Semaphore, redactSecrets } from '../lib/util.js'
import { SessionStore } from '../lib/session-store.js'
import { AccountHealthStore } from '../lib/account-health.js'

function temp(t) {
  const root = mkdtempSync(join(tmpdir(), 'agy-account-qa-'))
  t.after(() => rmSync(root, { recursive: true, maxRetries: 5, force: true }))
  return root
}
const row = (id, extra = {}) => ({ id, displayName:'', home:'', env:{}, enabled:true, contextWindow:0, visibleModels:[], ...extra })
const ok = (fraction=.7, time='') => ({ code:0, stderr:'', stdout: JSON.stringify({ command:{data:{groups:[{
  name:'Gemini', buckets:[{ id:'weekly', window:'weekly', remaining_fraction:fraction, reset_time:time }],
}]}}}) })
const error = stderr => ({code:1, stdout:'', stderr})
const defer = () => Promise.withResolvers()
const fake = () => 'fake'
function fixture(t, accounts = [row('a'),row('b')], base = temp(t)) {
  const events=[]
  const rt = new AntigravityRuntime({
    platform:'linux', config:Config({home:base,accounts,command:process.execPath,autoPatch:false,cliOnlyQuota:true,warmup:false,quotaTtlMs:300000}),
    spawnAcp(){events.push('acp');throw new Error('forbidden test spawn')},
    runCommand:async argv=>{events.push(argv[1]);return argv.includes('/usage')?ok():error('no models')},
    readImage:async()=>undefined,canReadImages:()=>false,onModelsChanged(){},log:{info(){},warn(){}},
  })
  t.after(async()=>rt.dispose())
  return {rt,events,base}
}

test('reserved semaphore permit cannot be stolen before a queued waiter resumes',async()=>{
  const sem = new Semaphore(1), release = await sem.acquire(), next=sem.acquire()
  release();release()
  let admitted=false
  const later=sem.acquire().then(r=>{admitted=true;return r})
  const releaseNext=await next
  await Promise.resolve();assert.equal(admitted,false)
  releaseNext();(await later)()
  assert.equal(sem.active,0)
})

test('epoch seconds and milliseconds agree; overlapping short cooldown never overrides a longer rejection',()=>{
  const stamp=1893456000000
  for(const raw of ['1893456000','1893456000000']) {
    assert.equal(parseResetTime(raw),stamp)
    assert.equal(parseUsage(ok(0,raw).stdout)[0].buckets[0].resetTime,new Date(stamp).toISOString())
  }
  assert.equal(parseResetTime('0'),undefined)
  const p = new AccountPool([row('a')]), now = Date.now()
  p.exhaust('a','gemini',now+300000,'long');p.exhaust('a','gemini',now+3000,'short')
  assert.equal(p.cooldownMs('a','gemini',now),300000)
  assert.equal(p.cooldownReason('a','gemini',now),'long')
  p.setReportedWindows('a',new Map([['gemini',now+500000]]))
  assert.equal(p.cooldownMs('a','gemini',now),500000)
  p.setReportedWindows('a',new Map())
  assert.equal(p.cooldownMs('a','gemini',now),300000)
})

test('slow force refresh stays single flight beyond 3s; forced error trumps fresh success, automatic strikes double and reset',async t=>{
  t.mock.timers.enable({apis:['Date'],now:1800000000000})
  const gate=defer();let count=0
  const q=new QuotaReader(fake,async()=>{count++;return count===1 ? gate.promise : count<4 ? error('network unavailable') : ok(.3)},300000)
  const first=q.readFor('a',{},true)
  await Promise.resolve();t.mock.timers.tick(4500)
  const later=Array.from({length:100},()=>q.readFor('a',{},true))
  gate.resolve(ok());await Promise.all([first,...later]);assert.equal(count,1)
  assert.equal((await q.readFor('a',{},true)).status,'error')
  assert.equal((await q.readFor('a',{})).status,'error');assert.equal(count,2)
  t.mock.timers.tick(60001);await q.readFor('a',{});assert.equal(count,3)
  t.mock.timers.tick(60001);await q.readFor('a',{});assert.equal(count,3,'second backoff must be longer')
  t.mock.timers.tick(60001);assert.equal((await q.readFor('a',{})).status,'ok');assert.equal(count,4)
  assert.equal(q.errorBackoff.size,0)
})

test('rebind serializes the new probe, drops old responses before models and disk, and does not share the old failure',async t=>{
  const file=join(temp(t),'quota.json'), gate=defer(), calls=[]
  const q=new QuotaReader(fake,async (argv,ms,env)=>{
    calls.push([env.PROBE,argv[1]])
    return env.PROBE==='old' ? gate.promise : ok(.25)
  },300000,undefined,60000,300000,{cacheFile:file})
  const old=q.readFor('a',{PROBE:'old'},true,undefined,{cliOnlyQuota:true})
  await Promise.resolve();q.clearAccount('a')
  const newer=q.readFor('a',{PROBE:'new'},true)
  await Promise.resolve();assert.equal(calls.length,1)
  gate.resolve(ok(.95));const [stale,fresh]=await Promise.all([old,newer])
  assert.equal(stale.status,'error');assert.deepEqual(stale.groups,[])
  assert.equal(fresh.groups[0].buckets[0].remainingFraction,.25)
  assert.deepEqual(calls,[['old','-p'],['new','-p']]);assert.doesNotMatch(readFileSync(file,'utf8'),/0\.95/)
  const cold = new QuotaReader(fake,async()=>assert.fail('disk cache missed'),300000,undefined,60000,300000,{cacheFile:file})
  assert.equal((await cold.readFor('a',{})).groups[0].buckets[0].remainingFraction,.25)
})

test('clearing or disposing queued work prevents stale spawns, stale errors and cache resurrection',async()=>{
  for(const stop of ['dispose','clear']) {
    const gate=defer();let count=0
    const q=new QuotaReader(fake,async()=>{count++;return gate.promise},3000,undefined,60000,300000,{maxCliConcurrency:1})
    const first=q.readFor('a',{}),pending=q.readFor('b',{})
    await Promise.resolve();q[stop]();gate.reject(new Error('HTTP 401 stale'))
    await Promise.all([first,pending]);assert.equal(count,1);assert.equal(q.errorBackoff.size,0)
    assert.equal(q.peekFor('a'),undefined);assert.equal(q.peekFor('b'),undefined)
  }
})

test('account layout collisions and malformed pools never opt into a machine account',async t=>{
  const home=temp(t)
  assert.throws(()=>buildLayouts({home,accounts:[row('one',{home}),row('two',{home:join(home,'.')})]}),/distinct/)
  const {rt,events}=fixture(t,[row('bad'),row('bad')],home)
  assert.equal(rt.accounts().length,0);assert.match(rt.status().error,/Invalid account settings/)
  assert.equal((await rt.quotaForModel('gemini-4-neon')).status,'error')
  assert.equal((await rt.quotaFor('gone',true)).status,'error');await rt.warmup();assert.deepEqual(events,[])
})

test('routine metadata edits leave unrelated accounts warm; disabled, missing and held accounts never auto-probe',async t=>{
  const {rt,events}=fixture(t)
  await rt.quotaFor('a',true);await rt.quotaFor('b',true)
  const snap = rt.quota.peekFor('a')
  rt.configure({accounts:[row('a',{displayName:'A',priority:3}),row('b',{enabled:false})]})
  assert.equal(rt.quota.peekFor('a'),snap);assert.equal(rt.quota.peekFor('b'),undefined)
  events.length=0
  await rt.quotaFor('a');await rt.quotaFor('b');await rt.quotaFor('missing',true)
  rt.health.recordTosSuspended('a',{error:'test hold'})
  await rt.warmup();await rt.warmup('a')
  assert.equal((await rt.quotaFor('a')).tosSuspended,true)
  assert.deepEqual(events,[])
})

test('persisted verification blocks automatic reads after restart, no link stored, explicit rechecks merge', async t=>{
  const {rt,events,base}=fixture(t)
  const slot=rt.slots.get('a')
  rt.observeRuntimeFailure(slot,new Error('VALIDATION_REQUIRED verify your account https://accounts.google.com/verify/example-private'))
  assert.equal(rt.accounts()[0].verificationRequired,true)
  assert.deepEqual(events,[])
  assert.doesNotMatch(readFileSync(join(slot.layout.geminiDir,'account-health.json'),'utf8'),/example-private/)
  await rt.dispose()
  const {rt:cold,events:again}=fixture(t,[row('a'),row('b')],base)
  assert.equal((await cold.quotaFor('a',true)).verificationRequired,true);assert.deepEqual(again,[])
  cold.slots.get('a').subscriptionTier='PRO'
  const results=await Promise.all(Array.from({length:12},()=>cold.recheckAccount('a')))
  assert.equal(results.every(r=>r.quota.status==='ok'&&!r.quota.verificationRequired),true)
  assert.equal(again.filter(x=>x==='-p').length,1);assert.equal(cold.health.get('a').verificationRequired,undefined)
})

test('duplicate and cancelled sign-in completions do not publish success or overwrite another ticket',async t=>{
  const {rt,events}=fixture(t)
  const exit=defer();let writes=0
  rt.logins.set('a',{child:{stdin:{write:()=>writes++},exited:exit.promise,terminate:()=>exit.resolve({code:0})}})
  const first=rt.completeLogin('a','simulated-input')
  assert.equal((await rt.completeLogin('a','second-input')).ok,false)
  rt.cancelLogin('a')
  const replacement={child:{terminate(){},exited:Promise.resolve()}}
  rt.logins.set('a',replacement)
  assert.equal((await first).ok,false);assert.equal(writes,1);assert.equal(rt.logins.get('a'),replacement)
  assert.deepEqual(events,[])
})

test('identity change clears only its own old model inventory, session, health and usage; same owner does not',async t=>{
  const {rt}=fixture(t)
  await rt.refreshAccountEmails(false)
  const a=rt.slots.get('a')
  a.email='a@example.invalid';a.subscriptionTier='PRO';a.availableModels=[{id:'a',name:'A'}];a.usage.inputTokens=123
  rt.health.recordAuthError('a',{error:'test'})
  rt.pool.exhaust('a','gemini',Date.now()+900000)
  rt.pool.exhaust('b','gemini',Date.now()+900000)
  rt.refreshIdentityBoundary(a,'A@example.invalid')
  assert.equal(a.usage.inputTokens,123);assert.ok(rt.pool.cooldownMs('a','gemini')>0)
  rt.refreshIdentityBoundary(a,'second@example.invalid')
  assert.equal(a.usage.inputTokens,0);assert.equal(a.subscriptionTier,undefined);assert.equal(a.availableModels,undefined)
  assert.equal(rt.health.get('a'),undefined);assert.equal(rt.pool.cooldownMs('a','gemini'),0)
  assert.ok(rt.pool.cooldownMs('b','gemini')>0)
})

test('refresh cannot commit entitlements from a former CLI directory; unrelated session binding survives',async t=>{
  const {rt,base}=fixture(t)
  const gate=defer();rt.quota.run=async()=>gate.promise
  const pending=rt.quotaFor('a',true);await Promise.resolve()
  const entry={acpSessionId:'test',systemHash:'h',knownIds:['id'],knownTools:[],issuedIds:[],advertisedTools:[]}
  for (const accountId of ['a','b']) rt.sessions.save('s'+accountId,{accountId,...entry})
  rt.configure({accounts:[row('a',{home:join(base,'new-home')}),row('b')]})
  gate.resolve(ok(.8));assert.equal((await pending).status,'error');assert.equal(rt.quota.peekFor('a'),undefined)
  const saved=new SessionStore(join(rt.primaryHome,'session-index.json'))
  assert.equal(saved.get('sa'),undefined);assert.equal(saved.get('sb').accountId,'b')
})

test('manual recheck cannot clear a suspension on CLI banners, errors or ambiguous zero exit; concurrent rechecks share the one confirmation', async t=>{
  const {rt}=fixture(t)
  rt.health.recordTosSuspended('a',{error:'restricted'})
  let probes=0, answer='An error occurred'
  rt.host.runCommand=async argv=>{
    if(argv.includes('/usage')) return ok()
    if(argv.includes('Reply with OK')){probes++;return {code:0,stdout:answer,stderr:''}}
    return error('unavailable')
  }
  const blocked=await Promise.all(Array.from({length:12},()=>rt.recheckAccount('a')))
  assert.ok(blocked.every(r=>r.quota.tosSuspended));assert.equal(probes,1)
  assert.equal((await rt.quotaFor('a',true)).tosSuspended,true);assert.equal(probes,1)
  answer='OK\n';assert.equal((await rt.recheckAccount('a')).quota.tosSuspended,undefined)
  assert.equal(probes,2)
})

test('stale success cannot erase a newer stored auth error or leak rejection diagnostics', async t=>{
  const {rt,base}=fixture(t)
  await rt.quotaFor('a',true)
  const diag='HTTP 401 https://sample:EXAMPLE_SECRET@proxy.invalid:8080 access_token=EXAMPLE_BAD&other=ok Basic aHVudGVyMg=='
  rt.health.recordAuthError('a',{error:diag})
  assert.doesNotMatch(redactSecrets(diag),/EXAMPLE|aHVud/)
  const file=join(rt.primaryHome,'account-health.json')
  assert.doesNotMatch(readFileSync(file,'utf8'),/EXAMPLE|aHVud/)
  await rt.dispose()
  const {rt:cold,events}=fixture(t,[row('a'),row('b')],base)
  assert.match(cold.accounts()[0].authError,/401/)
  assert.equal((await cold.quotaFor('a')).status,'error');assert.deepEqual(events,[])
  assert.ok(new AccountHealthStore(file).get('a').authError)
})

test('spent short windows stop requests, disabled/expired windows do not, and other families are not borrowed',t=>{
  const {rt}=fixture(t),slot=rt.slots.get('a'), now=Date.now()
  const snapshot = (buckets)=>({status:'ok',updatedAt:new Date().toISOString(),groups:[{kind:'gemini',name:'Gemini',buckets}]})
  const b={id:'5h',window:'5h',remainingFraction:0,resetTime:new Date(now+90000).toISOString()}
  const apply=buckets=>{const s=snapshot(buckets);rt.quota.cached.set('a',{snapshot:s,at:now});rt.applyQuotaToSlot(slot,s)}
  apply([b]);assert.equal(rt.slotCanServeModel('a','gemini-4-neon',now),false)
  assert.equal(rt.slotCanServeModel('a','claude-opus-5-5',now),true)
  apply([{...b,disabled:true}]);assert.equal(rt.slotCanServeModel('a','gemini-4-neon',now),true)
  apply([{...b,resetTime:new Date(now-100).toISOString()}]);assert.equal(rt.pool.cooldownMs('a','gemini'),0)
  rt.pool.exhaust('a','gemini',now+180000,'server rejection');apply([{...b,remainingFraction:1}])
  assert.equal(rt.pool.cooldownMs('a','gemini',now),180000)
})

test('scheduling respects independent Argon windows and common plans, and shares one decision with the account pill', t => {
  const {rt}=fixture(t,[row('a'),row('b',{priority:2})])
  const resetTime = new Date(Date.now()+600000).toISOString()
  const group = (kind,fraction) => ({kind,name:kind,buckets:[{id:'5h',window:'5h',remainingFraction:fraction,resetTime}]})
  const set = groups => {
    const s={status:'ok',groups,updatedAt:new Date().toISOString()}
    rt.quota.cached.set('a',{snapshot:s,at:Date.now()});rt.applyQuotaToSlot(rt.slots.get('a'),s)
  }
  set([group('gemini',0),group('argon',1)])
  assert.equal(rt.accountForModel('gemini-4-neon').id,'b')
  assert.equal(rt.accountForModel('gemini-4-argon').id,'a')
  set([group('gemini',0)])
  assert.equal(rt.accountForModel('gemini-4-argon').id,'b')
  set([group('gemini',1),group('argon',0)])
  assert.equal(rt.accountForModel('gemini-4-neon').id,'a')
  assert.equal(rt.accountForModel('gemini-4-argon').id,'b')
})

test('batch session index preserves limits, nested mutations and synchronous persistence after partial failure',t=>{
  const file=join(temp(t),'session-index.json'),store=new SessionStore(file)
  const record={acpSessionId:'id',accountId:'a',systemHash:'s',knownIds:['k'],knownTools:[],issuedIds:[],advertisedTools:[]}
  store.batch(()=>{
    for(let i=0;i<129;i++)store.save('s'+i,record)
    store.batch(()=>store.save('last',record))
    assert.throws(()=>readFileSync(file),{code:'ENOENT'})
  })
  assert.equal(Object.keys(JSON.parse(readFileSync(file,'utf8'))).length,128)
  assert.ok(new SessionStore(file).get('last'))
  assert.throws(()=>store.batch(()=>{store.forget('last');throw new Error('cancelled')}),/cancelled/)
  assert.equal(new SessionStore(file).get('last'),undefined)
})

test('malformed optional entitlement fields in one cache row cannot break provider boot',t=>{
  const file=join(temp(t),'bad.json'), at=Date.now()
  writeFileSync(file,JSON.stringify({ a:{at,snapshot:{status:'ok',groups:[],availableModels:[null,{id:'ok',name:1}],disabledModels:5,effortsByModel:{x:null},maxTokensByModel:{y:-1}}}, b:{at,snapshot:{status:'ok',groups:[]}} }))
  const reader=new QuotaReader(fake,async()=>assert.fail(),1000,undefined,60000,300000,{cacheFile:file})
  assert.deepEqual(reader.peekFor('a').availableModels,[{id:'ok',name:'ok'}]);assert.equal(reader.peekFor('b').status,'ok')
})
