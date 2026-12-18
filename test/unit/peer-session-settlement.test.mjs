// How a settlement reaches the parent, and what it says.
//
// The settlement must not vanish or mislead in these endings:
//
//   - A notice the parent's session refuses is retried through `inject`; if that fails too, it is
//     recorded as undelivered so `doubao_status` keeps reporting the lost turn instead of dropping
//     it silently.
//   - A process that dies while no turn is running still reports the exit; `notifyUnexpectedExit:
//     false` is the only way to keep that idle exit quiet.
//   - A turn whose last act was `message_parent` has already delivered its conclusion; the receipt
//     that follows must not be passed on as the closing answer. A turn that ends without messaging
//     the parent still reports its closing text.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('a notice the parent refuses is retried through inject', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.answerText = 'the answer'
  peer.parent.followup = () => { throw new Error('the parent session is closed') }

  await peer.session.submit({ text: 'do it', mode: 'send' })

  await waitFor(() => peer.parent.count('inject') === 1, { label: 'the retried notice' })
  const [retried] = peer.parent.of('inject')
  assert.match(retried.text, /the answer/)
  assert.equal(peer.session.snapshot.undelivered, 0, 'the retry landed, so nothing was lost')
})

test('a notice nobody accepts is recorded instead of vanishing', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.answerText = 'the answer'
  peer.parent.followup = () => { throw new Error('the parent session is closed') }
  peer.parent.inject = () => { throw new Error('the parent is gone') }

  await peer.session.submit({ text: 'do it', mode: 'send' })

  await waitFor(() => peer.session.snapshot.undelivered === 1, { label: 'the undelivered notice to be counted' })
  assert.equal(peer.session.undelivered.length, 1)
  assert.match(peer.session.undelivered[0].text, /the answer/)
  assert.match(peer.session.snapshot.lastError, /delivery failed/)
})

test('a process that dies with no turn running reports it', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.answerText = 'done'
  await peer.session.submit({ text: 'go', waitSeconds: 60 })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the turn to settle' })

  peer.agent.crash()
  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the crash notice' })

  const [notice] = peer.parent.of('followup')
  assert.match(notice.text, /exited unexpectedly while no turn was running/)
  assert.match(notice.text, /doubao exited \(code 1\)/, 'the exit line is quoted, not summarised away')
  // No turn was running, so no turn ended without words; that sentence would answer a question this
  // notice never raised.
  assert.doesNotMatch(notice.text, /It left no closing message/)
  assert.equal(notice.message.source.stopReason, 'error')
  assert.equal(peer.session.snapshot.state, 'dead')
})

test('notifyUnexpectedExit: false keeps an idle exit quiet', async (t) => {
  const peer = createPeer({ config: { notifyUnexpectedExit: false } })
  t.after(() => peer.dispose())
  peer.agent.answerText = 'done'
  await peer.session.submit({ text: 'go', waitSeconds: 60 })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the turn to settle' })

  peer.agent.crash()
  await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the crash to register' })
  await waitFor(() => peer.parent.deliveries.length === 0, { label: 'no late delivery after a quiet exit' })

  assert.equal(peer.parent.deliveries.length, 0, 'the configuration asked for silence')
})

test('a turn whose last act was message_parent does not pass the receipt on as the answer', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  await peer.session.submit({ text: 'do it', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
  await peer.session.handleToolCall('message_parent', { text: '验收结果：3 项通过' })
  await peer.agent.resolvePrompt({ text: '执行完毕，结果已通过 message_parent 发送' })

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  const [notice] = peer.parent.of('followup')
  assert.match(notice.text, /It sent you a message just before finishing, so its closing message is omitted\./)
  assert.doesNotMatch(notice.text, /执行完毕/, 'the receipt is not a conclusion')
  assert.equal(peer.session.snapshot.closingSource, 'omitted')
})

test('a turn that ends without messaging the parent still reports its closing text', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  await peer.session.submit({ text: 'do it', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
  await peer.agent.resolvePrompt({ text: '结论：没问题' })

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  const [notice] = peer.parent.of('followup')
  assert.match(notice.text, /Its closing message:/)
  assert.match(notice.text, /结论：没问题/)
  assert.equal(peer.session.snapshot.closingSource, 'whole-turn', 'this transport named no message boundary')
})
