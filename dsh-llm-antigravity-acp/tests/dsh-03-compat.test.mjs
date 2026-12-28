// Regression tests for DSH 0.3.x (0.3.0-rc.5) compatibility upgrades (v0.6.19).
import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { chmodSync, existsSync, mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  buildImageRequestTarget,
  isSubagentSessionHeader,
  REQUEST_IMAGE_MAX_BYTES,
  REQUEST_IMAGE_TARGET_BYTES,
} from '../lib/index.js'
import {
  classifySystemMessage,
  renderTranscript,
  resolveReplaySystemPrompt,
  splitSystem,
  systemBaselineText,
  systemMessageText,
} from '../lib/history.js'
import { FALLBACK_PLUGIN_VERSION } from '../lib/run-fingerprint.js'
import { AntigravityRuntime } from '../lib/runtime.js'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const fake = join(here, 'fake-agy.mjs')
chmodSync(fake, 0o755)
const runtimes = []

function makeRuntime(extra = {}) {
  const home = mkdtempSync(join(tmpdir(), 'agy-acp-dsh03-'))
  const log = join(home, 'prompts.jsonl')
  const initLog = join(home, 'init.jsonl')
  const config = {
    provider: 'antigravity',
    displayName: 'Antigravity',
    command: fake,
    home,
    accounts: [{
      id: 'default',
      displayName: '',
      home: '',
      enabled: true,
      env: {},
      contextWindow: 0,
      system: true,
      visibleModels: [],
      priority: 1,
      weight: 1,
    }],
    contextWindow: 0,
    defaultEffort: 'high',
    autoPatch: false,
    patchScript: join(home, 'missing.py'),
    maxLiveSessions: 16,
    idleSessionTtlMs: 600_000,
    parkSettleMs: 80,
    keepAliveMs: 1_000,
    longDecodeContinuations: 3,
    warmup: false,
    quotaTtlMs: 60_000,
    promptCloak: false,
    ...extra.config,
  }
  const runtime = new AntigravityRuntime({
    config,
    spawnAcp: (argv, cwd) => {
      const child = spawn(process.execPath, [argv[0], ...argv.slice(1)], {
        cwd,
        env: { ...process.env, FAKE_AGY_LOG: log, FAKE_AGY_INIT: initLog, ...extra.env },
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      let stderr = ''
      child.stderr.on('data', d => { stderr += d })
      return {
        stdin: child.stdin,
        stdout: child.stdout,
        exited: new Promise(resolve => child.on('exit', (code, signal) => resolve({ code, signal }))),
        terminate: () => child.kill(),
        stderrTail: () => stderr,
      }
    },
    runCommand: async (argv) => ({ code: 0, stdout: argv.includes('--version') ? 'fake-agy 0.0.1' : '{}', stderr: '' }),
    readImage: async () => ({ data: 'aW1n', mimeType: 'image/png' }),
    canReadImages: () => true,
    log: { info: () => undefined, warn: () => undefined },
    onModelsChanged: () => undefined,
    ...extra.host,
  })
  runtimes.push(runtime)
  const prompts = () => existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  const inits = () => existsSync(initLog) ? readFileSync(initLog, 'utf8').trim().split('\n').filter(Boolean).map(l => JSON.parse(l)) : []
  return { home, runtime, prompts, inits }
}

async function drain(stream) {
  let text = ''
  for await (const chunk of stream) {
    if (chunk.type === 'text-delta') text += chunk.delta
  }
  return text
}

after(async () => {
  for (const r of runtimes) await r.dispose()
})

const user = (id, text) => ({ id, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } })
const assistant = (id, text) => ({
  id,
  role: 'assistant',
  content: [{ type: 'text', text }],
  source: { kind: 'model', provider: 'antigravity', model: 'gemini-4-argon' },
})

test('readImageRequest target carries DSH 0.3.x maxImageBytes/imageTargetBytes and legacy 0.2.x maxBytes within valid bounds', () => {
  const target = buildImageRequestTarget({ width: 1920, height: 1080 })
  assert.equal(target.width, 1920)
  assert.equal(target.height, 1080)
  assert.equal(target.maxImageBytes, REQUEST_IMAGE_MAX_BYTES)
  assert.equal(target.imageTargetBytes, REQUEST_IMAGE_TARGET_BYTES)
  assert.equal(target.maxBytes, REQUEST_IMAGE_MAX_BYTES)

  // Mirror dsh-attachment-local/src/request-image.ts validateTarget() exactly.
  const checkedInteger = (value, name) => {
    assert.ok(Number.isSafeInteger(value) && value > 0, `${name} must be a positive safe integer`)
  }
  checkedInteger(target.width, 'width')
  checkedInteger(target.height, 'height')
  checkedInteger(target.maxImageBytes, 'maxImageBytes')
  checkedInteger(target.imageTargetBytes, 'imageTargetBytes')
  assert.ok(target.imageTargetBytes <= target.maxImageBytes, 'imageTargetBytes must not exceed maxImageBytes')
})

test('isSubagentSessionHeader distinguishes subagent from side/rewind while preserving legacy parentSession compatibility', () => {
  assert.equal(isSubagentSessionHeader({ origin: 'subagent', parentSession: 's-parent' }), true)
  assert.equal(isSubagentSessionHeader({ origin: 'subagent' }), true)
  assert.equal(isSubagentSessionHeader({ origin: 'side', parentSession: 's-parent' }), false)
  assert.equal(isSubagentSessionHeader({ origin: 'rewind', parentSession: 's-parent' }), false)
  // Legacy 0.2.x headers wrote parentSession without origin.
  assert.equal(isSubagentSessionHeader({ parentSession: 's-parent' }), true)
  assert.equal(isSubagentSessionHeader({}), false)
  assert.equal(isSubagentSessionHeader(undefined), false)
})

test('sectioned system/message classification, multi-block joining, and replay folding preserve dynamic sections and retirements', () => {
  const legacySys = {
    id: 'sys-legacy',
    role: 'system',
    content: [{ type: 'text', text: 'Legacy prompt.' }],
    source: { kind: 'system-prompt' },
  }
  const initialSectioned = {
    id: 'sys-0',
    role: 'system',
    content: [
      { type: 'text', text: 'Core agent instructions.' },
      { type: 'text', text: 'Tool guidance v1.' },
    ],
    source: {
      kind: 'system-prompt',
      reset: true,
      sections: [
        { name: 'core', order: 10, state: 'active', contentIndex: 0 },
        { name: 'tools', order: 30, state: 'active', contentIndex: 1 },
      ],
    },
  }
  const planDelta = {
    id: 'sys-plan-on',
    role: 'system',
    content: [
      { type: 'text', text: 'Plan mode is now active.' },
      { type: 'text', text: 'Write a plan before editing files.' },
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'plan', order: 20, state: 'active', contentIndex: 1, noticeIndex: [0] },
      ],
    },
  }
  const planRetired = {
    id: 'sys-plan-off',
    role: 'system',
    content: [{ type: 'text', text: 'Plan mode is now off. Earlier plan instructions no longer apply.' }],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'plan', state: 'retired', noticeIndex: [0] },
      ],
    },
  }
  const completeReset = {
    id: 'sys-complete',
    role: 'system',
    content: [
      { type: 'text', text: 'From this point onward, the following complete system prompt replaces all earlier system-prompt sections.' },
      { type: 'text', text: 'Exclusive review mode prompt.' },
    ],
    source: {
      kind: 'system-prompt',
      reset: true,
      complete: true,
      sections: [
        { name: 'review', order: 1, state: 'active', contentIndex: 1 },
      ],
    },
  }

  assert.equal(classifySystemMessage(legacySys), 'legacy')
  assert.equal(classifySystemMessage(initialSectioned), 'reset')
  assert.equal(classifySystemMessage(planDelta), 'delta')
  assert.equal(classifySystemMessage(planRetired), 'delta')
  assert.equal(classifySystemMessage(completeReset), 'reset')

  // Multi-block trimmed DSH 0.3.x text blocks join cleanly with blank lines.
  assert.equal(systemMessageText(initialSectioned.content), 'Core agent instructions.\n\nTool guidance v1.')
  assert.equal(
    renderTranscript([planDelta]),
    '<system_update>\nPlan mode is now active.\n\nWrite a plan before editing files.\n</system_update>',
  )

  const split = splitSystem({ model: 'gemini-4-hydrogen', messages: [initialSectioned, user('u1', 'hi')] })
  assert.equal(split.system, 'Core agent instructions.\n\nTool guidance v1.')
  assert.equal(split.messages.length, 1)

  // Replay folding orders active sections by (order, name): core(10), plan(20), tools(30).
  const foldedWithPlan = resolveReplaySystemPrompt(
    { model: 'gemini-4-hydrogen', messages: [initialSectioned, user('u1', 'hi'), assistant('a1', 'ok'), planDelta, user('u2', 'go')] },
    [user('u1', 'hi'), assistant('a1', 'ok'), planDelta],
  )
  assert.equal(
    foldedWithPlan,
    'Core agent instructions.\n\nWrite a plan before editing files.\n\nTool guidance v1.',
  )

  // Retiring plan removes it from the folded replay system prompt.
  const foldedAfterRetire = resolveReplaySystemPrompt(
    { model: 'gemini-4-hydrogen', messages: [initialSectioned, user('u1', 'hi'), assistant('a1', 'ok'), planDelta, planRetired, user('u2', 'go')] },
    [user('u1', 'hi'), assistant('a1', 'ok'), planDelta, planRetired],
  )
  assert.equal(foldedAfterRetire, 'Core agent instructions.\n\nTool guidance v1.')

  // Complete/reset supersedes all prior sections cleanly.
  const foldedAfterReset = resolveReplaySystemPrompt(
    { model: 'gemini-4-hydrogen', messages: [initialSectioned, user('u1', 'hi'), assistant('a1', 'ok'), planDelta, completeReset, user('u2', 'go')] },
    [user('u1', 'hi'), assistant('a1', 'ok'), planDelta, completeReset],
  )
  assert.equal(foldedAfterReset, 'Exclusive review mode prompt.')

  // systemBaselineText excludes transient supersession notices from reset baselines.
  assert.equal(systemBaselineText(completeReset), 'Exclusive review mode prompt.')

  // Multiple leading sectioned system messages (e.g., toggled before turn 1) fold cleanly.
  const splitLeadingFold = splitSystem({
    model: 'gemini-4-argon',
    messages: [initialSectioned, planDelta, planRetired, user('u1', 'hi')],
  })
  assert.equal(splitLeadingFold.system, 'Core agent instructions.\n\nTool guidance v1.')
  assert.equal(splitLeadingFold.messages.length, 1)
})

test('runtime forwards sectioned system deltas without clobbering baseline, updates baseline on reset, and preserves active sections across ACP rebuild', async () => {
  const { runtime, prompts, inits } = makeRuntime()
  const initialSys = {
    id: 'sys-0',
    role: 'system',
    content: [
      { type: 'text', text: 'Core rules paragraph.' },
      { type: 'text', text: 'Tools paragraph.' },
    ],
    source: {
      kind: 'system-prompt',
      reset: true,
      sections: [
        { name: 'core', order: 10, state: 'active', contentIndex: 0 },
        { name: 'tools', order: 30, state: 'active', contentIndex: 1 },
      ],
    },
  }
  const planOn = {
    id: 'sys-plan-on',
    role: 'system',
    content: [
      { type: 'text', text: 'The following replaces the earlier instructions from plan.' },
      { type: 'text', text: 'PLAN MODE: inspect only, do not edit files.' },
    ],
    source: {
      kind: 'system-prompt',
      sections: [
        { name: 'plan', order: 20, state: 'active', contentIndex: 1, noticeIndex: [0] },
      ],
    },
  }
  const legacySameAsCore = {
    id: 'sys-legacy-check',
    role: 'system',
    content: [{ type: 'text', text: 'Core rules paragraph.\n\nTools paragraph.\n\nExtra legacy line.' }],
    source: { kind: 'system-prompt' },
  }

  // Turn 1: initial session open.
  await drain(runtime.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-sec-1',
    purpose: 'main',
    messages: [initialSys, user('u1', 'hello')],
  }))
  const p1 = prompts()[0]
  assert.match(p1.system, /Core rules paragraph\.\n\nTools paragraph\./)

  // Turn 2: incremental sectioned delta (Plan Mode ON) delivered verbatim without rebuilding.
  await drain(runtime.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-sec-1',
    purpose: 'main',
    messages: [initialSys, user('u1', 'hello'), assistant('a1', 'reply 1'), planOn, user('u2', 'make a plan')],
  }))
  const p2 = prompts()[1]
  assert.equal(p2.session, p1.session, 'sectioned delta should not rebuild the live ACP session')
  assert.match(p2.text, /<system_update>[\s\S]*PLAN MODE: inspect only, do not edit files\.[\s\S]*<\/system_update>/)

  // Turn 3: a legacy whole-prompt update diffs cleanly against the preserved full baseline
  // (only emits "Extra legacy line.", NOT repeating "Core rules paragraph." as if delta overwrote baseline).
  await drain(runtime.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-sec-1',
    purpose: 'main',
    messages: [
      initialSys,
      user('u1', 'hello'),
      assistant('a1', 'reply 1'),
      planOn,
      user('u2', 'make a plan'),
      assistant('a2', 'reply 2'),
      legacySameAsCore,
      user('u3', 'next'),
    ],
  }))
  const p3 = prompts()[2]
  assert.equal(p3.session, p1.session)
  assert.match(p3.text, /Extra legacy line\./)
  assert.doesNotMatch(p3.text, /Core rules paragraph\./)

  // Turn 4: sectioned reset/complete refreshes baseline and forwards replacement cleanly.
  const completeReset = {
    id: 'sys-reset-1',
    role: 'system',
    content: [
      { type: 'text', text: 'From this point onward, the following complete system prompt replaces all earlier system-prompt sections.' },
      { type: 'text', text: 'Fresh reset baseline paragraph.' },
    ],
    source: {
      kind: 'system-prompt',
      reset: true,
      complete: true,
      sections: [{ name: 'fresh', order: 1, state: 'active', contentIndex: 1 }],
    },
  }
  await drain(runtime.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-sec-1',
    purpose: 'main',
    messages: [
      initialSys,
      user('u1', 'hello'),
      assistant('a1', 'reply 1'),
      planOn,
      user('u2', 'make a plan'),
      assistant('a2', 'reply 2'),
      legacySameAsCore,
      user('u3', 'next'),
      assistant('a3', 'reply 3'),
      completeReset,
      user('u4', 'after reset'),
    ],
  }))
  const p4 = prompts()[3]
  assert.equal(p4.session, p1.session)
  assert.match(p4.text, /Fresh reset baseline paragraph\./)

  // Turn 4b: a follow-up legacy prompt matching the reset's active section (without the transient
  // supersession notice) produces NO spurious "[removed from system prompt]" notice.
  const legacyMatchingReset = {
    id: 'sys-legacy-after-reset',
    role: 'system',
    content: [{ type: 'text', text: 'Fresh reset baseline paragraph.' }],
    source: { kind: 'system-prompt' },
  }
  await drain(runtime.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-sec-1',
    purpose: 'main',
    messages: [
      initialSys,
      user('u1', 'hello'),
      assistant('a1', 'reply 1'),
      planOn,
      user('u2', 'make a plan'),
      assistant('a2', 'reply 2'),
      legacySameAsCore,
      user('u3', 'next'),
      assistant('a3', 'reply 3'),
      completeReset,
      user('u4', 'after reset'),
      assistant('a4', 'reply 4'),
      legacyMatchingReset,
      user('u4b', 'verify no spurious removal'),
    ],
  }))
  const p4b = prompts()[4]
  assert.equal(p4b.session, p1.session)
  assert.doesNotMatch(p4b.text, /removed from system prompt/)
  assert.doesNotMatch(p4b.text, /system_update/)

  // Turn 5: force an ACP rebuild (simulating reconnect / history replay on a fresh session where
  // old turns overflow the 160 KB locked replay budget) with sectioned messages only — verify the
  // new session's systemPrompt.append carries the folded active Plan Mode section!
  const bigFiller = 'x'.repeat(200_000)
  await drain(runtime.stream({
    model: 'gemini-4-argon',
    sessionId: 'sess-sec-2',
    purpose: 'main',
    messages: [
      initialSys,
      user('u1', 'start'),
      assistant('a1', 'ok'),
      planOn,
      user('u2', bigFiller),
      assistant('a2', 'done big'),
      user('u3', 'continue after rebuild'),
    ],
  }))
  const p5 = prompts()[5]
  assert.notEqual(p5.session, p1.session)
  assert.match(p5.system, /Core rules paragraph\.\n\nPLAN MODE: inspect only, do not edit files\.\n\nTools paragraph\./)
})

test('package.json engines.dsh accepts 0.2.2-rc.5 and 0.3.x while rejecting 0.4.0-alpha.*', () => {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
  assert.equal(pkg.version, FALLBACK_PLUGIN_VERSION)
  assert.equal(pkg.engines?.dsh, '>=0.2.0-rc.1 <0.4.0-0')

  // Minimal semver comparator matching npm/node-semver prerelease rules for ">=0.2.0-rc.1 <0.4.0-0".
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(v)
    assert.ok(m, `invalid semver ${v}`)
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4]?.split('.') }
  }
  const cmp = (a, b) => {
    if (a.major !== b.major) return a.major - b.major
    if (a.minor !== b.minor) return a.minor - b.minor
    if (a.patch !== b.patch) return a.patch - b.patch
    if (!a.pre && !b.pre) return 0
    if (!a.pre) return 1
    if (!b.pre) return -1
    const len = Math.max(a.pre.length, b.pre.length)
    for (let i = 0; i < len; i++) {
      const pa = a.pre[i]
      const pb = b.pre[i]
      if (pa === undefined) return -1
      if (pb === undefined) return 1
      const na = /^\d+$/.test(pa) ? Number(pa) : pa
      const nb = /^\d+$/.test(pb) ? Number(pb) : pb
      if (na !== nb) return typeof na === 'number' && typeof nb === 'number' ? na - nb : String(na) < String(nb) ? -1 : 1
    }
    return 0
  }
  const satisfies = (v) => {
    const pv = parse(v)
    return cmp(pv, parse('0.2.0-rc.1')) >= 0 && cmp(pv, parse('0.4.0-0')) < 0
  }

  for (const ok of ['0.2.0-rc.1', '0.2.2-rc.5', '0.3.0-rc.5', '0.3.0', '0.3.99']) {
    assert.equal(satisfies(ok), true, `expected ${ok} to satisfy engines.dsh`)
  }
  for (const bad of ['0.1.9', '0.2.0-rc.0', '0.4.0-alpha.0', '0.4.0-alpha.1', '0.4.0-rc.1', '0.4.0']) {
    assert.equal(satisfies(bad), false, `expected ${bad} to be rejected by engines.dsh`)
  }
})

test('client.js passes closeLabel to the closed AccountEditorModal', () => {
  const src = readFileSync(join(root, 'lib', 'client.js'), 'utf8')
  assert.match(src, /h\(Modal,\s*\{\s*open:\s*false,\s*onClose:\s*props\.onClose,\s*title:\s*'',\s*closeLabel:\s*t\('Close',\s*'关闭'\)\s*\}\)/)
})
