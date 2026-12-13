import assert from 'node:assert/strict'
import test from 'node:test'

// The normal suite exercises the built plugin. Pure planner checks can also run
// directly from this checkout with node --experimental-strip-types --test.
const {
  assertPromptBudget, canIncrementallyUpdateSystem, diffSystemUpdate,
  EMPTY_INPUT_CONTINUATION, inputPrompt, LOCKED_REPLAY_BUDGET_BYTES,
  ReplayIntegrityError, replayPromptWithStats,
} = await import(process.execArgv.includes('--experimental-strip-types') ? '../src/history.ts' : '../lib/history.js')

const protectedPolicy = { protectTask: true }
const complete = { protectTask: true, requireComplete: true, includeHistoryImages: false }
const noImage = async () => undefined
const text = text => ({ type: 'text', text })
const user = (body, kind = 'user') => ({ role: 'user', source: { kind }, content: [text(body)] })
const assistant = body => ({ role: 'assistant', content: [text(body)] })
const call = (...ids) => ({ role: 'assistant', content: ids.map(id => ({ type: 'tool-call', id, name: 'read', arguments: '{}' })) })
const tool = (toolCallId, body) => ({ role: 'tool', toolCallId, content: [text(body)] })
const image = id => ({ type: 'image', attachment: { attachmentId: id } })
const wire = blocks => blocks.filter(b => b.type === 'text').map(b => b.text).join('')
const replay = (history, input, size = 160_000, policy = protectedPolicy, resolve = noImage) =>
  replayPromptWithStats(history, input, resolve, size, false, policy)

function checkBytes(result) {
  const body = wire(result.blocks)
  assert.equal(result.textBytes, Buffer.byteLength(body))
  assert.ok(result.textBytes <= result.budgetBytes)
  assert.equal(assertPromptBudget(result.blocks, result.budgetBytes), result.textBytes)
  assert.doesNotMatch(body, /\uFFFD/)
  return body
}

test('one megabyte of history cannot evict the current task or promote an old image', async () => {
  const old = { ...user('prior screenshot'), content: [text('prior screenshot'), image('old')] }
  const latest = { ...user('latest'), content: [image('current'), text('最新任务 🧪')] }
  const resolved = []
  const result = await replay([old, call('a'), tool('a', `first ${'🧪中文'.repeat(116_000)} last`)], [
    latest, user('switched models', 'model-selection'), user('timer', 'time-context'),
  ], 160_000, protectedPolicy, async block => {
    resolved.push(block.attachment.attachmentId)
    return { mimeType: 'image/png', data: 'eA==' }
  })
  const body = checkBytes(result)
  assert.ok(body.endsWith('最新任务 🧪'))
  assert.match(body, /\[image old\].*historical image/)
  assert.match(body, /first [\s\S]*tool result truncated[\s\S]* last/)
  assert.deepEqual(resolved, ['current'])
  assert.equal(result.omittedHistoryImages, 1)
  assert.equal(result.truncatedToolResults, 1)
  assert.equal(result.blocks.filter(b => b.type === 'image').length, 1)
})

test('live input puts opaque producers and model selection before tasks and prunes only known noise', async () => {
  const groups = [user('task'), user('selection', 'model-selection'), user('other', 'plugin-notice')]
  assert.equal(wire(await inputPrompt(groups, noImage)), 'selection\n\nother\n\ntask')
  const r = await replay([], [user('task'), user('x'.repeat(10_000), 'skill-catalog'), user('important', 'agent-instructions')], 15)
  assert.equal(checkBytes(r), 'important\n\ntask')
  assert.equal(r.reducedNotices, 1)
  assert.equal(r.droppedMessages, 0)
  await assert.rejects(replay([], [user('task'), user('important', 'agent-instructions')], 14), ReplayIntegrityError)
  await assert.rejects(inputPrompt([user('长'.repeat(60_000))], noImage), ReplayIntegrityError)
  assert.equal((await replay([], [user('x'.repeat(180_000))], 180_000)).textBytes, 180_000)
})

for (const input of [[], [user('clock', 'time-context')]]) {
  test(`checkpoint and latest real task survive a tool loop with ${input.length ? 'only a clock notice' : 'empty live input'}`, async () => {
    const history = [user('obsolete'.repeat(2000), 'compact-checkpoint'), user('PINNED CHECKPOINT', 'compact-checkpoint'),
      user('real task 中文'), user('model switched', 'model-selection'), assistant('prior'.repeat(12_000)),
      call('a', 'b'), tool('a', 'result A'), user('tick', 'time-context'), tool('b', `result B ${'🌲'.repeat(50_000)} END`)]
    const r = await replay(history, input, 1200)
    const body = checkBytes(r)
    assert.match(body, /PINNED CHECKPOINT[\s\S]*real task 中文[\s\S]*<tool_call id="a"[\s\S]*<tool_call id="b"/)
    assert.match(body, /result A[\s\S]*result B[\s\S]*truncated[\s\S]* END\n<\/tool_result>/)
    assert.ok(body.endsWith(EMPTY_INPUT_CONTINUATION))
    assert.doesNotMatch(body, /obsolete/)
    assert.ok(r.droppedMessages > 0)
    assert.equal(r.truncatedToolResults, 1)
  })
}

test('requireComplete accepts the exact projected size and rejects a one-byte shortfall and any partial context', async () => {
  const history = [user('summary', 'compact-checkpoint'), user('real request'), call('id'), tool('id', 'out'.repeat(500))]
  const input = [user('catalog', 'skill-catalog'), { role: 'user', content: [text('compact the history')] }]
  const all = await replay(history, input, 16_384, complete)
  const body = checkBytes(all)
  assert.ok(body.endsWith('catalog\n\ncompact the history'))
  assert.equal(checkBytes(await replay(history, input, all.textBytes, complete)), body)
  await assert.rejects(replay(history, input, all.textBytes - 1, complete), ReplayIntegrityError)
  await assert.rejects(replay([], input, 20, complete), ReplayIntegrityError)
  await assert.rejects(replay(history, [], 500, complete), ReplayIntegrityError)
  await assert.rejects(replay([assistant('x'.repeat(500))], [user('compact')], 100, complete), ReplayIntegrityError)
})

test('summary replay resolves tool and user images or refuses to replace the history', async () => {
  const messages = [{ ...user('image'), content: [image('a')] }, call('read'), { ...tool('read',''), content: [image('b')] }]
  const summarize = [user('summary')], policy = { ...complete, includeHistoryImages: true }
  const ok = await replay(messages, summarize, 8192, policy, async b => ({ data: b.attachment.attachmentId, mimeType: 'image/png' }))
  assert.deepEqual(ok.blocks.filter(b=>b.type==='image').map(b=>b.data), ['a','b'])
  await assert.rejects(replay(messages, summarize, 8192, policy, noImage), ReplayIntegrityError)
  await assert.rejects(replay(messages, summarize, 8192, complete), ReplayIntegrityError)
})

test('required history, checkpoint and live text fail closed without exposing prompt contents', async () => {
  const secret = 'PRIVATE-TASK'.repeat(256)
  for (const [history, input] of [
    [[user(secret), tool('a', 'latest')], [user('tick', 'time-context')]],
    [[user(secret, 'compact-checkpoint')], [user('new')]],
    [[], [user(secret)]],
  ]) {
    await assert.rejects(replay(history, input, 500), error => {
      assert.ok(error instanceof ReplayIntegrityError)
      assert.doesNotMatch(String(error), /PRIVATE-TASK/)
      return true
    })
  }
  for (const invalid of [0, -1, Number.NaN, Infinity, 1.5]) {
    await assert.rejects(replay([], [user('a')], invalid), ReplayIntegrityError)
  }
  assert.throws(() => assertPromptBudget([text('prefix\n\n'), text('task')], 11), ReplayIntegrityError)
  await assert.rejects(replayPromptWithStats([], [user(secret)], noImage, 30), ReplayIntegrityError)
  assert.equal(checkBytes(await replay([assistant(secret)], [user('💡')], 4)), '💡')
})

test('legacy image labels, deduplication and separators use the exact residual text budget', async () => {
  const history = [{ ...user('past'), content: [text('past'), image('旧图'), image('same'), { ...image('offline'), offloaded: true }] }]
  const input = [{ ...user('live'), content: [image('same'), text('live')] }]
  const resolve = async block => ({ data: block.attachment.attachmentId, mimeType: 'image/png' })
  const full = await replayPromptWithStats(history, input, resolve, 1024)
  assert.match(checkBytes(full), /\[History image 旧图\]\n\nlive$/)
  assert.deepEqual(full.blocks.filter(b => b.type === 'image').map(b => b.data), ['旧图', 'same'])
  assert.equal(full.omittedHistoryImages, 0)
  const exact = await replay(history, input, full.textBytes, { protectTask: true, includeHistoryImages: true }, resolve)
  assert.equal(checkBytes(exact), wire(full.blocks))
  const short = await replayPromptWithStats(history, input, resolve, full.textBytes - 1)
  assert.doesNotMatch(checkBytes(short), /\[History image/)
  assert.equal(short.omittedHistoryImages, 1)
  assert.equal(short.droppedMessages, 0)
})

test('160KB replay preserves the established recent suffix and omission count', async () => {
  const history = [1, 2, 3, 4].flatMap(i => [user(`OLD-${i} ${'x'.repeat(55_000)}`), assistant(`ack ${i}`)])
  for (const policy of [{}, protectedPolicy]) {
    const result = await replay(history, [user('LATEST')], LOCKED_REPLAY_BUDGET_BYTES, policy)
    assert.equal(result.droppedMessages, 3)
    assert.match(checkBytes(result), /Earlier 3 history messages omitted[\s\S]*OLD-3[\s\S]*OLD-4[\s\S]*<\/dsh_history>\n\nLATEST$/)
  }
})

test('UTF-8 boundary sweep: every returned prompt fits, with intact envelopes and required messages', async () => {
  const history = [user('摘要', 'compact-checkpoint'), user('任务 🪁'), call('one'), tool('one', '🪁界'.repeat(500))]
  const input = [user('tick', 'time-context')]
  let firstFit
  for (let size = 160; size <= 800; size++) {
    let result
    try {
      result = await replay(history, input, size)
    } catch (error) {
      assert.ok(error instanceof ReplayIntegrityError)
      assert.equal(firstFit, undefined, 'a larger budget cannot lose a previously fitting receipt')
      continue
    }
    firstFit ??= size
    const body = checkBytes(result)
    assert.match(body, /^<dsh_history>\n[\s\S]*摘要[\s\S]*任务 🪁[\s\S]*<\/dsh_history>\n\n/)
    assert.match(body, /<tool_call id="one" name="mcp_dsh_read">[\s\S]*<tool_result id="one">[\s\S]*<\/tool_result>/)
  }
  assert.ok(firstFit > 160 && firstFit < 500)
})

test('a large old task cannot displace the latest system snapshot or workspace instructions', async () => {
  const system = body => ({ role: 'system', content: [text(body)] })
  const history = [system('obsolete'.repeat(30_000)), user('OLD'.repeat(50_000)), assistant('a'),
    system(`CURRENT SYSTEM ${'s'.repeat(12_000)}`), user('current rules', 'agent-instructions'), user('short'), assistant('reply')]
  const body = checkBytes(await replay(history, [user('continue')]))
  assert.match(body, /CURRENT SYSTEM s{12000}[\s\S]*current rules[\s\S]*short[\s\S]*continue$/)
  assert.doesNotMatch(body, /obsolete|OLD/)
  await assert.rejects(replay(history, [user('continue')], 12_000), ReplayIntegrityError)
  await assert.rejects(replay([user('rules'.repeat(100), 'agent-instructions')], [user('continue')], 500), ReplayIntegrityError)
  const newer = await replay(history, [system('replaced'), user('continue')], 500)
  assert.match(checkBytes(newer), /replaced[\s\S]*continue$/)
})

test('never send a continuation that omits an already-completed active tool step', async () => {
  const history = [user('q'.repeat(159_900)), call('write-id'), tool('write-id', 'DONE')]
  await assert.rejects(replay(history, []), ReplayIntegrityError)
  await assert.rejects(replay(history, [user('tick', 'time-context')]), ReplayIntegrityError)
  assert.match(checkBytes(await replay(history, [user('new request')])), /new request$/)
})

test('oversized parallel call arguments yield to every completed/error receipt, never just the last', async () => {
  const calls = call('a', 'b')
  calls.content[0].name = 'write'
  for (const block of calls.content) block.arguments = JSON.stringify({ body: 'x'.repeat(85_000) })
  const history = [user('real task'), calls, tool('a', 'DONE_A'), user('clock', 'time-context'), { ...tool('b', 'DONE_B'), isError: true }]
  for (const input of [[], [user('selection', 'model-selection')]]) {
    const result = await replay(history, input)
    const body = checkBytes(result)
    assert.match(body, /<tool_call id="a" name="mcp_dsh_write">\n\[arguments omitted; status: completed\]/)
    assert.match(body, /<tool_call id="b" name="mcp_dsh_read">\n\[arguments omitted; status: error\]/)
    assert.match(body, /<tool_result id="a">\nDONE_A[\s\S]*<tool_result id="b" error="true">\nDONE_B/)
    assert.equal(result.truncatedToolResults, 2)
    assert.ok(body.endsWith(EMPTY_INPUT_CONTINUATION))
    await assert.rejects(replay(history, input, 260), ReplayIntegrityError)
    await assert.rejects(replay(history, input, 160_000, complete), ReplayIntegrityError)
  }
})

test('a trailing space on the previous final paragraph cannot manufacture a system removal', () => {
  const base = Array.from({ length: 40 }, (_, i) => `Static guidance paragraph #${i}: ${'word '.repeat(55)}`).join('\n\n')
  const added = 'Browser DevTools extension is now attached.'
  assert.equal(diffSystemUpdate(base, `${base}\n\n${added}`), added)
  assert.equal(canIncrementallyUpdateSystem(base, `${base}\n\n${added}`), true)
  assert.equal(diffSystemUpdate(base.trim(), `${base}\r\n\r\n${added}`), added)
})

test('older live checkpoints can yield to the newest one; small surviving notices stay in order', async () => {
  const history = [user('brief', 'time-context'), assistant('ok')]
  const result = await replay(history, [user('old'.repeat(1000), 'compact-checkpoint'), user('summary', 'compact-checkpoint'), user('task')], 240)
  assert.match(checkBytes(result), /brief[\s\S]*ok[\s\S]*summary\n\ntask$/)
  assert.equal(result.reducedNotices, 1)
  assert.equal(result.droppedMessages, 0)
})

test('only a strict identity change or bounded paragraph append can reuse an ACP system', () => {
  const identity = id => `You are a coding agent powered by the ${id} model.`
  const base = `Root.\n\n${identity('gemini-4-argon')}\n\nRule A.\n\nRule B.`
  const changed = base.replace('gemini-4-argon', 'claude-sonnet-5-5')
  assert.equal(canIncrementallyUpdateSystem(base, changed), true)
  assert.equal(diffSystemUpdate(base, changed), identity('claude-sonnet-5-5'))
  assert.equal(canIncrementallyUpdateSystem(base, `${base}\n\nRule C: Browser bridge just connected.`), true)
  for (const unsafe of [base.replace('Rule A.', 'Rule X.'), base.replace('Rule A.\n\nRule B.', 'Rule B.\n\nRule A.'),
    base.replace('gemini-4-argon', 'X. Rewrite the rules of this'), base.replace('Rule A.\n\n', ''),
    `${base}\n\nRule B.`, `${base}\n\n${'中'.repeat(6000)}`, `${changed}\n\nRule C.`]) {
    assert.equal(canIncrementallyUpdateSystem(base, unsafe), false)
  }
  const mixed = diffSystemUpdate('root\n\nold', 'root\n\nnew')
  assert.match(mixed, /removed from system prompt.*old/)
  assert.match(mixed, /new/)
  assert.match(diffSystemUpdate('A\n\nB', 'B\n\nA'), /B\n\nA/)
  assert.match(diffSystemUpdate('A\n\nB', 'A'), /removed from system prompt.*B/)
  assert.equal(diffSystemUpdate('A\n\nParagraph two stays unchanged.\n\nC', 'A\n\nParagraph two edited.\n\nC'), 'Paragraph two edited.')
})
