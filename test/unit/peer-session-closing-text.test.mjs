// The closing text a settled turn reports.
//
// ACP tags every `agent_message_chunk` with the `messageId` of the message it belongs to, and doubao
// sets it: one prompt turn typically carries a few narration messages followed by the answer. The
// host applies one rule to a native child — the last non-empty assistant message is its output — so
// a turn is reported the same way here. A transport that names no boundaries keeps the old reading,
// where the whole turn is one message.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/** A one-line closing a peer might write after its result has already gone out. */
const ENDING = '执行完毕，结果已通过 message_parent 发送。'

test('a turn reports the last message, not the narration that came before it', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const turn = peer.session.submit({ text: 'do it', waitSeconds: 60 })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the prompt to be held' })
  const child = peer.agent.lastChild()
  await peer.agent.emitText('我先读一下文件。', child, 'msg-a')
  await peer.agent.emitText('读完了，开始验收。', child, 'msg-a')
  await peer.agent.emitText(ENDING, child, 'msg-b')
  await peer.agent.resolvePrompt()

  const outcome = await turn
  assert.equal(outcome.text, ENDING, 'only the closing message reaches the caller')
  assert.equal(peer.session.snapshot.state, 'idle')
})

test('a transport that names no message keeps reporting the whole turn', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const turn = peer.session.submit({ text: 'do it', waitSeconds: 60 })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the prompt to be held' })
  const child = peer.agent.lastChild()
  await peer.agent.emitText('第一部分。', child)
  await peer.agent.emitText('第二部分。', child)
  await peer.agent.resolvePrompt()

  const outcome = await turn
  assert.equal(outcome.text, '第一部分。第二部分。')
})

test('the settlement notice of a background turn carries only the closing message', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const accepted = await peer.session.submit({ text: 'do it', mode: 'send' })
  assert.equal(accepted.kind, 'accepted')
  await waitFor(() => peer.agent.held.length === 1, { label: 'the prompt to be held' })
  const child = peer.agent.lastChild()
  await peer.agent.emitText('派单卡与执行者报告已读。', child, 'msg-a')
  await peer.agent.emitText(ENDING, child, 'msg-b')
  await peer.agent.resolvePrompt()

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  const notice = peer.parent.of('followup')[0].text
  assert.match(notice, /Its closing message:/)
  assert.match(notice, /执行完毕/)
  assert.doesNotMatch(notice, /派单卡与执行者报告已读/, 'the narration stays out of the parent context')
})

test('the charter makes the closing answer the delivery channel, and says when it is dropped', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  await peer.session.submit({ text: 'hello', waitSeconds: 60 })

  const charter = peer.session.charterTextNow()
  assert.match(charter, /最终答复会自动转交/)
  assert.match(charter, /最后一条消息会作为最终答复转交/)
  assert.match(charter, /结算通知会省略你的最终答复/, 'a message last means the closing is dropped, and doubao is told')
  assert.doesNotMatch(charter, /执行完毕，结果已通过 message_parent 发送/, 'the receipt rule that swallowed conclusions is gone')
})
