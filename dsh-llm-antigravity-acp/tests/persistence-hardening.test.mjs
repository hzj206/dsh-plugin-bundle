// Unit 6 behavioral regression tests (Bugs #11 & #13):
// 1. Bug #11a: UsageLedgerStore rejects corrupt file/bucket/enum entries on disk instead of crashing with TypeError / NaN.
// 2. Bug #11b: SessionStore validates every advertisedTools item on load so malformed/null items cannot crash MCP bridge.
// 3. Bug #11c: ModelCatalog.save() creates missing parent directories and writes atomically; load() rejects array maps.
// 4. Related同类隐患: QuotaReader.loadDiskCache() sanitizes null/malformed groups & buckets on disk.
// 5. Bug #13: UsageLedgerStore discovers standalone CLI conversations even when no `system: true` account is configured.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { ModelCatalog } from '../lib/catalog.js'
import { QuotaReader, resolveModelQuota } from '../lib/quota.js'
import { SessionStore } from '../lib/session-store.js'
import { UsageLedgerStore } from '../lib/usage-stats.js'

function varint(n) {
  let v = BigInt(n)
  const out = []
  do {
    let b = Number(v & 0x7fn)
    v >>= 7n
    if (v > 0n) b |= 0x80
    out.push(b)
  } while (v > 0n)
  return out
}
const tag = (field, wire) => varint((field << 3) | wire)
const intField = (field, value) => [...tag(field, 0), ...varint(value)]
const bytesField = (field, payload) => [...tag(field, 2), ...varint(payload.length), ...payload]
const strField = (field, s) => bytesField(field, [...Buffer.from(s, 'utf8')])
const timestamp = (sec) => [...intField(1, sec), ...intField(2, 0)]

function writeStandaloneCliDb(dir, name, startSec, inputTokens, outputTokens) {
  mkdirSync(dir, { recursive: true })
  const db = new DatabaseSync(join(dir, name))
  try {
    db.exec('CREATE TABLE `steps` (`idx` integer PRIMARY KEY, `step_type` integer NOT NULL DEFAULT 0, `status` integer NOT NULL DEFAULT 0, `metadata` blob)')
    const usage = [
      ...intField(1, 1532),
      ...intField(2, inputTokens),
      ...intField(3, outputTokens),
      ...intField(4, 0),
      ...intField(5, 0),
      ...strField(7, randomUUID()),
      ...intField(9, 0),
      ...intField(10, outputTokens),
    ]
    const meta = [
      ...bytesField(1, timestamp(startSec)),
      ...intField(3, 2),
      ...bytesField(6, timestamp(startSec + 1)),
      ...bytesField(7, timestamp(startSec + 5)),
      ...bytesField(9, usage),
      ...intField(11, 1532),
      ...strField(12, randomUUID()),
    ]
    db.prepare('INSERT INTO steps (idx, step_type, status, metadata) VALUES (?, ?, ?, ?)').run(1, 15, 3, Buffer.from(meta))
  } finally {
    db.close()
  }
}

test('Bug #11a: UsageLedgerStore drops corrupt file/bucket entries on disk without throwing TypeError or producing NaN', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-u6-ledger-'))
  try {
    const ledgerPath = join(root, 'usage-ledger.json')
    const nowMs = new Date(2026, 10, 26, 12, 0, 0).getTime()
    writeFileSync(ledgerPath, JSON.stringify({
      version: 1,
      updatedAt: '2026-11-26T00:00:00.000Z',
      knownEnums: {
        bad: null,
        '1532': { modelId: 'gemini-4-neon-high', displayName: 'Gemini 4 Neon (High)' },
      },
      files: {
        'acc-1::null-entry': null,
        'acc-1::null-buckets': { sourceKey: 'acc-1', path: '/x/a.db', mtimeMs: 1, size: 1, buckets: null },
        'acc-1::bad-bucket': {
          sourceKey: 'acc-1',
          path: '/x/b.db',
          mtimeMs: 1,
          size: 1,
          buckets: [
            null,
            { day: '2026-11-25', modelId: 'gemini-4-neon-high', familyId: 'gemini-4-neon', familyName: 'Gemini 4 Neon', variantName: 'High', calls: 'bad', inputTokens: 100, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 20, thoughtTokens: 0, textOutTokens: 20 },
            { day: '2026-11-25', modelId: 'gemini-4-neon-high', familyId: 'gemini-4-neon', familyName: 'Gemini 4 Neon', variantName: 'High', calls: 2, inputTokens: 500, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 100, thoughtTokens: 0, textOutTokens: 100 },
          ],
        },
      },
    }))
    const accounts = [{ accountId: 'acc-1', label: 'A1', system: true, appDir: join(root, 'app'), geminiDir: root, homeDir: root }]
    const store = new UsageLedgerStore(ledgerPath, { now: () => nowMs })
    const snap = store.query(accounts, { range: 'week', force: true })
    assert.equal(snap.status, 'ok')
    assert.equal(Number.isFinite(snap.totals.totalTokens), true)
    assert.equal(snap.totals.calls, 2)
    assert.equal(snap.totals.totalTokens, 600)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Bug #11b: SessionStore validates advertisedTools elements on load and discards null/malformed entries', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-u6-session-'))
  try {
    const indexPath = join(root, 'session-index.json')
    writeFileSync(indexPath, JSON.stringify({
      'dsh-1': {
        acpSessionId: 'acp-1',
        accountId: 'acc-1',
        systemHash: 'abc',
        knownIds: ['u1'],
        advertisedTools: [
          null,
          42,
          { name: '', description: 'empty name', inputSchema: {} },
          { name: 'broken_schema', description: 'missing schema', inputSchema: null },
          { name: 'broken_array_schema', description: 'array schema', inputSchema: [] },
          { name: 'read', description: 'Read file', inputSchema: { type: 'object', properties: {} } },
        ],
        knownTools: [['read', 'hash']],
        issuedIds: [],
        updatedAt: Date.now(),
      },
    }))
    const store = new SessionStore(indexPath)
    const entry = store.get('dsh-1')
    assert.ok(entry !== undefined)
    assert.equal(entry.advertisedTools.length, 1)
    assert.equal(entry.advertisedTools[0].name, 'read')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Bug #11c: ModelCatalog.save() creates missing parent directories and writes catalog.json cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-u6-catalog-'))
  try {
    const cachePath = join(root, 'nested', 'missing-dir', 'catalog.json')
    const catalog = new ModelCatalog(cachePath)
    catalog.observe([
      {
        category: 'model',
        id: 'model',
        options: [{ value: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      },
      {
        category: 'thought_level',
        id: 'thought_level',
        options: [{ value: 'high', name: 'High' }],
      },
    ])
    assert.equal(existsSync(cachePath), true, 'catalog.json must be created even when parent directory did not exist')
    const raw = JSON.parse(readFileSync(cachePath, 'utf8'))
    assert.ok(Array.isArray(raw.models) && raw.models.some(m => m.id === 'gemini-4-neon'))

    // Also verify load() rejects array-shaped maps instead of treating array indices as model ids.
    writeFileSync(cachePath, JSON.stringify({
      models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }],
      efforts: ['high'],
      byModel: [['low']],
      maxTokens: [128000],
    }))
    const reloaded = new ModelCatalog(cachePath)
    assert.deepEqual(reloaded.effortsFor('0'), ['high'], 'array index "0" must not be loaded as a model entry in byModel')
    assert.equal(reloaded.maxTokensFor('0'), undefined, 'array index "0" must not be loaded as a model entry in maxTokens')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Related同类隐患: QuotaReader.loadDiskCache() drops null/malformed groups and buckets cleanly', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-u6-quota-'))
  try {
    const cacheFile = join(root, 'quota-cache.json')
    writeFileSync(cacheFile, JSON.stringify({
      'acc-1': {
        at: Date.now(),
        snapshot: {
          status: 'ok',
          fetchedAt: new Date().toISOString(),
          groups: [
            null,
            { name: 'Broken', description: '', buckets: null },
            {
              kind: 'gemini',
              name: 'Gemini',
              description: '',
              buckets: [
                null,
                { id: 'bad', name: 'bad', window: '5h', remainingFraction: 'NaN', resetTime: '' },
                { id: 'g-5h', name: '5h', window: '5h', remainingFraction: 0.75, resetTime: '2026-12-10T05:00:00Z' },
              ],
            },
          ],
        },
      },
    }))
    const reader = new QuotaReader(() => undefined, async () => ({ code: 0, stdout: '', stderr: '' }), 60_000, undefined, undefined, undefined, { cacheFile })
    const snap = reader.peekFor('acc-1')
    assert.ok(snap !== undefined && snap.status === 'ok')
    assert.equal(snap.groups.length, 1)
    assert.equal(snap.groups[0].buckets.length, 1)
    assert.equal(resolveModelQuota(snap, 'gemini-4-neon').group?.buckets[0]?.remainingFraction, 0.75)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('Bug #13: UsageLedgerStore still scans standalone CLI history when no system account exists', () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-u6-standalone-'))
  try {
    const userHome = join(root, 'user-home')
    const workHome = join(root, 'work-home')
    const cliDir = join(userHome, '.gemini', 'antigravity-cli', 'conversations')
    const nowMs = new Date(2026, 10, 26, 12, 0, 0).getTime()
    const wedSec = Math.floor(new Date(2026, 10, 25, 10, 0, 0).getTime() / 1000)
    writeStandaloneCliDb(cliDir, 'cli-session.db', wedSec, 800, 200)

    // No `system: true` account — only a custom isolated work account.
    const accounts = [
      { accountId: 'acc-work', label: 'Work', system: false, appDir: join(workHome, 'app'), geminiDir: join(workHome, 'gemini'), homeDir: workHome },
    ]
    const store = new UsageLedgerStore(join(root, 'ledger.json'), {
      now: () => nowMs,
      standaloneHomeDir: userHome,
    })
    const withoutCli = store.query(accounts, { range: 'week', includeStandaloneCli: false, force: true })
    assert.equal(withoutCli.hasStandaloneCli, true, 'standalone CLI history must be detected even without a system account')
    assert.equal(withoutCli.totals.totalTokens, 0)

    const withCli = store.query(accounts, { range: 'week', includeStandaloneCli: true })
    assert.equal(withCli.totals.totalTokens, 1000)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
