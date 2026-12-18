// More than one question open at a time.
//
// A model can call `ask_parent` twice in one step — two tool calls, one thought. The session keeps
// every open question, answered in the order they were asked, one message each: no question is
// replaced by a later one, and the parent's next message goes to the right question. Cancelling the
// turn releases every question it left open.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('two questions asked in one step are answered in order, one message each', async (t) => {
  const peer = createPeer({ timeScale: 0.01, config: { askTimeoutSeconds: 600 } })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  const first = peer.session.handleToolCall('ask_parent', { question: '先问哪一个', timeout_seconds: 600 })
  const second = peer.session.handleToolCall('ask_parent', { question: '再问哪一个', timeout_seconds: 600 })
  await waitFor(() => peer.session.snapshot.pendingAsk === '先问哪一个', { label: 'the first question' })

  const answeredFirst = await peer.session.submit({ text: '第一个答案', mode: 'send' })
  assert.equal(answeredFirst.kind, 'accepted')
  assert.deepEqual(await first, { answer: '第一个答案', timed_out: false })
  assert.equal(peer.session.snapshot.pendingAsk, '再问哪一个', 'the second question is still open')
  assert.equal(peer.session.snapshot.state, 'asking', 'and the peer is still waiting on the parent')

  await peer.session.submit({ text: '第二个答案', mode: 'send' })
  assert.deepEqual(await second, { answer: '第二个答案', timed_out: false })
  assert.equal(peer.session.snapshot.pendingAsk, null)
  assert.equal(peer.session.snapshot.state, 'running', 'the turn it belongs to is running again')

  // Both questions reached the parent, as two separate messages rather than one overwriting the other.
  const questions = peer.parent.deliveries.filter(delivery => delivery.text.includes('哪一个'))
  assert.equal(questions.length, 2)
  assert.match(questions[0].text, /先问哪一个/)
  assert.match(questions[1].text, /再问哪一个/)
})

test('cancelling the turn releases every question it left open', async (t) => {
  const peer = createPeer({ timeScale: 0.01, config: { askTimeoutSeconds: 600 } })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  const first = peer.session.handleToolCall('ask_parent', { question: '问一', timeout_seconds: 600 })
  const second = peer.session.handleToolCall('ask_parent', { question: '问二', timeout_seconds: 600 })
  await waitFor(() => peer.session.snapshot.pendingAsk === '问一', { label: 'the first question' })

  await peer.session.interruptTurn()

  // No answer arrived, and that is the only fact the caller can act on: whether the question lapsed or
  // the turn was cancelled, doubao must not sit waiting for a reply that will never come.
  assert.deepEqual(await first, { answer: null, timed_out: true })
  assert.deepEqual(await second, { answer: null, timed_out: true })
  assert.equal(peer.session.snapshot.pendingAsk, null)
})
