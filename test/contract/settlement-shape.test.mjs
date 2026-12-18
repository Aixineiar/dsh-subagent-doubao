// The settlement notice and the charter, checked against the host's own shapes.
//
// A settlement is what the parent reads instead of a tool result, so its source fields have to be the
// ones the runtime's own notices use (`agent-message`/`relay` for a relayed message,
// `subagent-settled`/`notice` for an ending) and its wording has to match. The stop-reason vocabulary
// is shared by three call sites — the notice, the tool result, and `lastError` — and drifting apart is
// what makes one of them describe a turn the others call something else.

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  CHARTER_VERSION,
  charterText,
  charterUpdateText,
  createPeerMessage,
  createSettlementNotice,
  permissionSentence,
  settlementStopReason,
} from '../../src/charter.mjs'

/** The facts one charter is composed from. */
const FACTS = {
  parentName: 'lead',
  cwd: '/work',
  permission: '自动放行豆包发起的权限请求（启动参数 -y）',
  model: 'deep-9',
  reasoningEffort: 'high',
  sessionMode: 'plan',
  wakeParentOnMessage: true,
}

test('a settlement carries the native source fields', () => {
  const notice = createSettlementNotice({
    name: 'doubao',
    text: '做完了',
    senderId: 'sender-1',
    stopReason: 'completed',
  })

  assert.equal(notice.source.kind, 'subagent-settled')
  assert.equal(notice.source.form, 'notice')
  assert.equal(notice.source.stopReason, 'completed')
  assert.equal(notice.source.senderSessionId, 'sender-1')
  assert.notEqual(notice.source.summary, undefined, 'the inbox reads this field, so it has to be there')
  assert.equal(Object.isFrozen(notice), true, 'a delivered message is frozen')
  assert.match(notice.content.map(block => block.text).join('\n'), /finished and will do no further work/)
})

test('a relayed message carries the relay source fields', () => {
  const message = createPeerMessage({ lead: 'Doubao sent a message:', text: '结果在这', senderId: 's1' })

  assert.equal(message.source.kind, 'agent-message')
  assert.equal(message.source.form, 'relay')
  assert.equal(message.source.senderSessionId, 's1')
})

test('every stop reason maps to one word, and stays itself when unknown', () => {
  assert.equal(settlementStopReason('end_turn'), 'completed')
  assert.equal(settlementStopReason('cancelled'), 'aborted')
  assert.equal(settlementStopReason('max_tokens'), 'max-tokens')
  assert.equal(settlementStopReason('refusal'), 'refusal')
  assert.equal(settlementStopReason('completed'), 'completed')
  assert.equal(settlementStopReason('something-new'), 'something-new')
  assert.equal(settlementStopReason(undefined), 'completed')
  assert.equal(settlementStopReason(''), 'completed')
})

test('an omitted closing uses the host wording, and structured data rides alone', () => {
  const omitted = createSettlementNotice({
    name: 'doubao',
    text: '执行完毕，结果已通过 message_parent 发送',
    senderId: 's1',
    stopReason: 'completed',
    omitClosing: true,
    structured: { passed: 3 },
  })
  const body = omitted.content.map(block => block.text).join('\n')

  assert.match(body, /It sent you a message just before finishing, so its closing message is omitted\./)
  assert.doesNotMatch(body, /执行完毕/, 'the receipt is not passed on as the answer')
  assert.match(body, /Structured result: \{"passed":3\}/)
})

test('a settle with no text says so instead of trailing off', () => {
  const empty = createSettlementNotice({ name: 'doubao', text: '   ', senderId: 's1', stopReason: 'refusal' })
  const body = empty.content.map(block => block.text).join('\n')

  assert.match(body, /declined the task/)
  assert.match(body, /It left no closing message/)
})

test('the charter states every fact it was given', () => {
  const charter = charterText(FACTS)

  for (const expected of ['lead', '/work', 'deep-9', 'high', 'plan', FACTS.permission]) {
    assert.match(charter, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `${expected} belongs in the charter`)
  }
  assert.match(charter, /check_messages\(\)/, 'the mid-turn channel is a rule, not an option')
  assert.match(charter, /"timed_out":true/, 'the timeout answer is quoted in the shape doubao actually reads')
  assert.match(charter, /四个工具都不可用时/, 'a missing bridge tool has a stated fallback')
  assert.match(charter, /已中断/, 'an interruption has a stated response')
  assert.match(charter, /最终答复会自动转交/, 'the closing answer is the default delivery channel')
  assert.match(charter, /结算通知会省略你的最终答复/, 'the omitted-closing rule is stated before it happens')
  assert.doesNotMatch(charter, /结果已通过 message_parent 发送/, 'the receipt rule that swallowed conclusions is gone')
  assert.match(charter, /mcp__<服务名>__<工具名>/, 'tool names are matched by suffix, not written as bare names')
  assert.match(charter, /给出最终回复之前调用一次 `check_messages\(\)`/, 'the closing check is the queue\'s basis')
  assert.doesNotMatch(charter, /每完成一个阶段/, 'the periodic check is gone')
  assert.match(charter, /大白话/, 'delivery is plain language')
  assert.doesNotMatch(charter, /structured.*等价|等价.*structured/, 'the two JSON paths are not presented as equivalent')
  assert.match(charter, /明确要求 JSON 时/, 'submit_result is limited to an explicit JSON request')
  assert.match(charter, /git commit --only/, 'subagents are told how to commit when asked')
  assert.match(charter, /分阶段落盘/, 'long tasks are staged to files as they progress')
  assert.match(charter, /按这些文件接着做/, 'an interrupted run resumes from the files, not from scratch')
  assert.match(charter, /git add -A/, 'the forbidden commit paths are named')
  assert.match(charter, /git commit -a/, 'the forbidden commit paths are named')
})

test('the update note carries only what changed', () => {
  const update = charterUpdateText()

  assert.match(update, new RegExp(`第 ${CHARTER_VERSION} 版`))
  assert.doesNotMatch(update, /# 你的身份与协作方式/, 'the whole charter is not sent again')
  assert.match(update, /大白话/, 'the delivery wording change is the point of the delta')
  assert.match(update, /给出最终回复之前调用一次/)
  assert.doesNotMatch(update, /每完成一个阶段/, 'the old periodic check is not carried forward')
  assert.match(update, /分阶段落盘/, 'the staged-progress rule is carried into the delta')
  assert.match(update, /git add -A/, 'the forbidden commit paths are carried into the delta')
})

test('the permission sentence follows the configured policy', () => {
  assert.match(permissionSentence({ permission: 'allow', args: ['-y'] }), /自动放行/)
  assert.match(permissionSentence({ permission: 'reject', args: ['-y'] }), /自动拒绝/)
  assert.match(
    permissionSentence({ permission: 'ask', approvalFallback: 'allow', args: ['-y'] }),
    /审批不可用时按 allow 处理/,
  )
  assert.match(permissionSentence({ permission: 'ask' }), /无额外启动参数/, 'an absent argument list is stated')
})
