/** Compare turn-end reconciliation and isolated session-index writes separately.
 * Identical synthetic warm SQLite files and account-free records. No network.
 * Usage: node scripts/bench-turn-usage.mjs [--baseline]
 */
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { performance } from 'node:perf_hooks'
import * as usage from '../lib/usage-db.js'
import { SessionStore } from '../lib/session-store.js'

const dir = mkdtempSync(join(tmpdir(), 'agy-turn-bench-'))
const baselineOnly = process.argv.includes('--baseline')
const old = file => {
  const n = (usage.readModelStepsAfter(file, -1)?.calls ?? 0) - (usage.readGenUsageAfter(file, -1)?.calls ?? 0)
  return n > 0 ? usage.readModelStepTail(file, n) : undefined
}
function stats(times) {
  const ordered = [...times].sort((a,b) => a - b)
  return { p50: +ordered[Math.floor(times.length / 2)].toFixed(4), p95: +ordered[Math.floor(times.length * .95)].toFixed(4) }
}

function measure(n) {
  const file = join(dir, `${n}.db`)
  const db = new DatabaseSync(file)
  // f9 step and f1.4 generation share the same synthetic f2/f3/f5 buckets.
  const counters = [16, 130, 1, 24, 42, 40, 232, 7]
  const step = Buffer.from([74, 8, ...counters]), gen = Buffer.from([10, 10, 34, 8, ...counters])
  try {
    db.exec('CREATE TABLE steps(idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB); CREATE TABLE gen_metadata(idx INTEGER PRIMARY KEY,data BLOB); BEGIN')
    const addS = db.prepare('INSERT INTO steps VALUES (?,15,3,?)'), addG = db.prepare('INSERT INTO gen_metadata VALUES (?,?)')
    for (let i=0;i<n;i++) { addS.run(i*3, step); addG.run(i,gen) }
    db.exec('COMMIT')
    const start = usage.usageWatermark(file)
    addS.run(n*3,step); addG.run(n,gen)
    const before = [], after = []
    for (let i=-3; i<25; i++) {
      for (const fast of i%2 ? [true,false] : [false,true]) {
        if (fast && baselineOnly) continue
        const t = performance.now()
        const result = fast ? usage.readTurnUsageGap(file, start, 1) : old(file)
        const dt = performance.now()-t
        assert.equal(result, undefined)
        if (i>=0) (fast ? after : before).push(dt)
      }
    }
    addS.run(n*3+1,step)
    assert.equal(old(file).calls, 1)
    if (!baselineOnly) assert.deepEqual(usage.readTurnUsageGap(file,start), old(file))
    const from = stats(before), to = baselineOnly ? undefined : stats(after)
    console.log(JSON.stringify({ priorPairs:n, samples:before.length, oldMs:from, newMs:to, p50Factor:to ? +(from.p50/to.p50).toFixed(1) : undefined }))
  } finally { db.close() }
}
// A second workload exercises the actual synchronous sweep/shutdown index.
// Both sides persist the same records, then reopen and verify every id.
// 16 = default live capacity, 64 = max live, 128 = index-only stress case.
function shutdown(n) {
  const records = Array.from({length:n},(_,i)=>({accountId:'A',acpSessionId:`s${i}`,systemHash:'abc',
    knownIds:Array.from({length:80},(_,k)=>`synthetic-message-${k}`),advertisedTools:[],knownTools:[],issuedIds:[]}))
  const before=[], after=[]
  for (let i=-1;i<9;i++) for(const fast of i%2 ? [true,false] : [false,true]) {
    if (baselineOnly && fast) continue
    const file=join(dir,`sessions-${n}-${i}-${fast}.json`),store=new SessionStore(file)
    const save=()=>records.forEach((entry,k)=>store.save(`dsh${k}`,entry))
    const t=performance.now()
    if(fast) store.batch(save)
    else save()
    const ms=performance.now()-t
    const cold=new SessionStore(file)
    for (const [k,entry] of records.entries()) assert.deepEqual(cold.get(`dsh${k}`).knownIds,entry.knownIds)
    if(i>=0)(fast?after:before).push(ms)
  }
  const from=stats(before), to=baselineOnly?undefined:stats(after)
  console.log(JSON.stringify({shutdownSessions:n,samples:before.length,oldMs:from,newMs:to,p50Factor:to?+(from.p50/to.p50).toFixed(1):undefined}))
}
try {
  for (const rows of [0,100,1000,5000]) measure(rows)
  for (const count of [1,16,64,128]) shutdown(count)
}
finally { rmSync(dir, { recursive:true, maxRetries:4 }) }
