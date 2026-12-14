import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import {
  countCheckpointSteps, decodeGenMetadata, detectUsageTableSource, readContextProbe, readGenUsageAfter,
  readTurnUsageGap, usageWatermark,
} from '../lib/usage-db.js'

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-context-probe-'))
  const path = join(dir, 'synthetic.db')
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return { path, db, dir }
}

function varint(value) {
  const bytes = []
  let n = BigInt(value)
  while (n >= 128n) {
    bytes.push(Number(n & 127n) | 128)
    n >>= 7n
  }
  return [...bytes, Number(n)]
}

const scalar = (field, n) => n === undefined ? [] : [...varint(field * 8), ...varint(n)]
const message = (field, bytes) => [...varint(field * 8 + 2), ...varint(bytes.length), ...bytes]
const usage = ({ input, output, write, read }) => [
  ...scalar(2, input), ...scalar(3, output), ...scalar(4, write), ...scalar(5, read),
]

function generation({ est, max, extra = [], ...stats }) {
  const cwm = [...scalar(4, max), ...extra, ...scalar(1, est)]
  return Uint8Array.from(message(1, [...message(4, usage(stats)), ...message(9, message(10, cwm))]))
}

// Hand-encoded synthetic agy 1.5.30 layout, independent of the fixture encoder:
// f1.4 usage including cache writes, f1.9.10.{1,2,3,4}, f1.11 and f1.12 durations.
const current = Buffer.from(
  '0a3218890b221508890b10b41b189f0920112880a00148c50450da04' +
  '4a0e520c0880801e100118002080a01f5a02080d62020806', 'hex',
)
const steps = 'CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER, metadata BLOB)'
const generations = 'CREATE TABLE gen_metadata (idx INTEGER PRIMARY KEY, data BLOB)'
const empty = { checkpointMaxIdx: -1, newCheckpoints: 0 }

test('decodeGenMetadata reads both CWM siblings without changing billing or timing', () => {
  assert.deepEqual(decodeGenMetadata(current), {
    modelEnum: 1417, inputTokens: 3508, outputTokens: 1183, cachedWriteTokens: 17,
    cachedReadTokens: 20_480, thoughtTokens: 581, textOutTokens: 602,
    cwmEstTokens: 491_520, cwmMaxTokens: 512_000, ttftSeconds: 13, streamSeconds: 6, wallSeconds: 19,
  })
  const old = decodeGenMetadata(generation({ input: 4, max: 786_432, est: 3, extra: scalar(57, 1) }))
  assert.equal(old.cwmMaxTokens, 786_432)
  assert.equal(old.cwmEstTokens, 3)
  assert.equal('cwmEstTokens' in decodeGenMetadata(generation({ max: 512_000 })), false)
})

test('missing, unknown, wrong-wire and implausible limits are omitted, not defaulted or clamped', () => {
  for (const max of [undefined, 0, 1, 1234, 50_000_000, (1n << 64n) - 1n, (1n << 64n) + 512_000n]) {
    const extra = [...scalar(5, 512_000), ...message(4, varint(512_000)), ...message(27, scalar(4, 786_432))]
    const bill = decodeGenMetadata(generation({ input: 9, est: 123, max, extra }))
    assert.equal('cwmMaxTokens' in bill, false)
    assert.equal(bill.cwmEstTokens, 123)
    assert.equal(bill.inputTokens, 9)
  }
  assert.equal(decodeGenMetadata(current.subarray(0, -1)), undefined)
})

test('missing, uninitialized and busy stores are unknown, while an empty steps table is observable', (t) => {
  const { path, db, dir } = fixture(t)
  const missing = join(dir, 'missing.db')
  assert.equal(readContextProbe(missing), undefined)
  assert.equal(countCheckpointSteps(missing), 0)
  assert.equal(existsSync(missing), false)
  assert.equal(readContextProbe(path), undefined)
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)')
  assert.deepEqual(readContextProbe(path), empty)
  db.exec('BEGIN EXCLUSIVE')
  try {
    assert.equal(readContextProbe(path, 5), undefined)
    assert.equal(readContextProbe(path, 5, false), undefined)
  } finally {
    db.exec('ROLLBACK')
  }
  assert.deepEqual(readContextProbe(path, 5), { checkpointMaxIdx: 5, newCheckpoints: 0 })
})

test('only completed checkpoints advance the cursor; late commits and batches are counted once', (t) => {
  const { path, db } = fixture(t)
  db.exec('CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER)')
  db.exec('INSERT INTO steps VALUES (0, 23, 3), (2, 23, 1), (90, 15, 3), (100, 23, 2)')
  const first = readContextProbe(path)
  assert.deepEqual(first, { checkpointMaxIdx: 0, newCheckpoints: 1 })
  assert.equal(countCheckpointSteps(path), 1)
  db.exec('UPDATE steps SET status = 3 WHERE idx = 2; INSERT INTO steps VALUES (8, 23, 3), (9, 132, 3)')
  const batch = readContextProbe(path, first.checkpointMaxIdx, false)
  assert.deepEqual(batch, { checkpointMaxIdx: 8, newCheckpoints: 2 })
  assert.equal(countCheckpointSteps(path), 3)
  assert.deepEqual(readContextProbe(path, batch.checkpointMaxIdx), { checkpointMaxIdx: 8, newCheckpoints: 0 })
  assert.deepEqual(readContextProbe(path, 150), { checkpointMaxIdx: 150, newCheckpoints: 0 })
})

test('the latest nonzero bill supplies input + cache reads + writes, not an aggregate or a failed estimate', (t) => {
  const { path, db } = fixture(t)
  db.exec(`${steps}; ${generations}`)
  const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
  insert.run(1, generation({ input: 121, est: 122, max: 786_432 }))
  insert.run(3, current)
  insert.run(4, generation({ input: 0, est: 999, max: 900_000 }))
  const batch = readGenUsageAfter(path, -1)
  assert.deepEqual([batch.rows, batch.calls, batch.maxIdx], [3, 2, 4])
  assert.deepEqual(batch.steps.map(step => step.cwmMaxTokens), [786_432, 512_000])
  assert.equal(readGenUsageAfter(path, batch.maxIdx), undefined)
  assert.deepEqual(readContextProbe(path), {
    ...empty, lastContextTokens: 3508 + 20_480 + 17, cwmEstTokens: 491_520, cwmMaxTokens: 512_000,
  })
  assert.deepEqual(readContextProbe(path, -1, false), empty)
  insert.run(6, generation({ output: 1 }))
  assert.deepEqual(readContextProbe(path), { ...empty, cwmMaxTokens: 512_000 })
})

test('turn reconciliation excludes gaps before resume and unrelated index spaces; refuses ambiguous or corrupt samples', t => {
  const { db, path } = fixture(t)
  db.exec(`${steps}; ${generations}`)
  const step = db.prepare('INSERT INTO steps VALUES(?,15,3,?)')
  const gen = db.prepare('INSERT INTO gen_metadata VALUES(?,?)')
  const meta = input => Uint8Array.from(message(9, usage({ input })))
  step.run(7000, meta(9900)) // historical gap must not be billed on reopen
  gen.run(0, generation({ input:0 }))
  const start = usageWatermark(path)
  step.run(8001, meta(19)); gen.run(5, generation({input:19}))
  assert.equal(readTurnUsageGap(path,start,1), undefined)
  step.run(8150, meta(21)); gen.run(6,generation({input:0}))
  const gap = readTurnUsageGap(path,start,1)
  assert.deepEqual([gap.calls, gap.usage.inputTokens, gap.maxIdx], [1,21,8150])
  step.run(8199, meta(33)); gen.run(8,generation({input:33}))
  assert.equal(readTurnUsageGap(path,start,2),undefined, 'a missing middle is not a missing end')
  gen.run(9,Buffer.from([0x0a,0xff]));step.run(8200,meta(55))
  assert.equal(readTurnUsageGap(path,start,2),undefined)
  const fresh = usageWatermark(path)
  step.run(8201,meta(0));step.run(8202,meta(44))
  assert.equal(readTurnUsageGap(path,fresh,0)?.usage.inputTokens,44)
  db.exec('BEGIN EXCLUSIVE')
  try { assert.equal(readTurnUsageGap(path,fresh,0),undefined) } finally { db.exec('ROLLBACK') }
})

test('bounded tail looks back to startup for a window only, never an old context or estimate', (t) => {
  const { path, db } = fixture(t)
  db.exec(`${steps}; ${generations}`)
  const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
  db.exec('BEGIN')
  insert.run(0, generation({ est: 1, max: 900_000 }))
  insert.run(1, generation({ input: 2, est: 90_000, max: 786_432 }))
  for (let i = 2; i <= 40; i++) insert.run(i, generation({ input: 0, est: 99 }))
  db.exec('COMMIT')
  assert.deepEqual(readContextProbe(path), { ...empty, cwmMaxTokens: 786_432 })
  insert.run(42, generation({ input: 33, write: 4 }))
  assert.deepEqual(readContextProbe(path), { ...empty, lastContextTokens: 37, cwmMaxTokens: 786_432 })
})

test('old stores use only completed model steps; a gen table with zero bills does not revive legacy context', (t) => {
  const { path, db } = fixture(t)
  db.exec(steps)
  const insert = db.prepare('INSERT INTO steps VALUES (?, ?, ?, ?)')
  const legacy = Uint8Array.from(message(9, usage({ input: 44, output: 31, write: 5, read: 6 })))
  insert.run(1, 15, 3, legacy)
  insert.run(2, 15, 1, Uint8Array.from(message(9, usage({ input: 999 }))))
  insert.run(3, 23, 3, null)
  assert.equal(detectUsageTableSource(path), 'steps')
  assert.deepEqual(readContextProbe(path), { checkpointMaxIdx: 3, newCheckpoints: 1, lastContextTokens: 55 })
  db.exec(generations)
  db.prepare('INSERT INTO gen_metadata VALUES (0, ?)').run(generation({ est: 999, max: 512_000 }))
  assert.equal(detectUsageTableSource(path), 'gen')
  assert.deepEqual(readContextProbe(path), { checkpointMaxIdx: 3, newCheckpoints: 1 })
})

test('probe skips oversized blobs without changing the normal decoder or checkpoint observations', (t) => {
  const { path, db } = fixture(t)
  db.exec(`${steps}; ${generations}; INSERT INTO steps VALUES (12, 23, 3, NULL)`)
  const padding = Buffer.alloc(1_048_576)
  const oversized = Buffer.concat([current, Buffer.from([0x12, ...varint(padding.length)]), padding])
  assert.equal(decodeGenMetadata(oversized).cwmMaxTokens, 512_000)
  const insert = db.prepare('INSERT INTO gen_metadata VALUES (?, ?)')
  insert.run(0, generation({ input: 123, est: 456 }))
  const probe = { checkpointMaxIdx: 12, newCheckpoints: 1 }
  assert.deepEqual(readContextProbe(path), { ...probe, lastContextTokens: 123, cwmEstTokens: 456 })
  insert.run(1, oversized)
  assert.deepEqual(readContextProbe(path), probe, 'unknown billing must not resurrect a stale context')
  insert.run(2, Buffer.from([0x0a,0xff,0x03]))
  assert.deepEqual(readContextProbe(path), probe, 'malformed tail must also invalidate a previous bill')
})
