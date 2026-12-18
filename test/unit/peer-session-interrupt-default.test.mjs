// What a message does to a turn that is already running.
//
// ACP has no mid-turn input, so a message either waits for the turn to end or cancels it. The
// default is to interrupt: that is what "send it now" means, and the caller asks for the queue when
// the running turn must be preserved.
//
// Two cases are not "redirecting" and must not cancel: a message that answers a question the peer is
// blocked on (unless the caller passes `interrupt: true`), and a session configured queue-first
// through `interruptByDefault: false`.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/**
 * Start one background turn and wait until doubao has it.
 * @param {object} peer - the fixture.
 * @param {string} [text] - the message.
 * @returns {Promise<void>} settles when the prompt is on the wire.
 */
async function startTurn (peer, text = 'long job') {
  await peer.session.submit({ text, mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
}

test('a message sent into a running turn cancels it by default', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  peer.agent.hold = false
  const outcome = await peer.session.submit({ text: '立刻转向', waitSeconds: 60 })

  assert.equal(outcome.interrupted, true)
  assert.equal(peer.agent.cancels.length, 1, 'doubao was told to cancel')
  assert.equal(outcome.kind, 'finished', 'and the new turn ran to completion')
  assert.equal(peer.agent.prompts.at(-1).text, '立刻转向')
})

test('the same default is reported for a background send', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  const accepted = await peer.session.submit({ text: '换个任务', mode: 'send' })

  assert.equal(accepted.kind, 'accepted')
  assert.equal(accepted.interrupted, true, 'the caller learns the turn it started was dropped')
  assert.equal(accepted.queued, false)
  assert.equal(peer.agent.cancels.length, 1)
})

test('interrupt: false queues instead, and the turn keeps running', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  const queued = await peer.session.submit({ text: '顺便跑个测试', mode: 'send', interrupt: false })

  assert.equal(queued.queued, true)
  assert.equal(queued.interrupted, undefined)
  assert.equal(peer.agent.cancels.length, 0, 'nothing was cancelled')
  assert.equal(peer.session.snapshot.pendingSteer, 1, 'and it is waiting for check_messages')
})

test('a message answering a blocked question does not cancel the turn', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  const asked = peer.session.handleToolCall('ask_parent', { question: '用哪个分支', timeout_seconds: 600 })
  await waitFor(() => peer.session.snapshot.pendingAsk === '用哪个分支', { label: 'the question to be pending' })

  const pending = peer.session.submit({ text: '用 main', waitSeconds: 60 })
  await waitFor(() => peer.agent.cancels.length === 0 && peer.session.snapshot.pendingAsk === null, {
    label: 'the answer to be delivered',
  })
  assert.deepEqual(await asked, { answer: '用 main', timed_out: false })

  await peer.agent.resolvePrompt({ text: '按 main 做完了' })
  const outcome = await pending
  assert.equal(outcome.kind, 'finished')
  assert.equal(peer.agent.cancels.length, 0, 'answering is not redirecting')
  assert.equal(outcome.interrupted, undefined)
})

test('interruptByDefault: false restores queue-first behaviour for every call', async (t) => {
  const peer = createPeer({ timeScale: 0.01, config: { interruptByDefault: false } })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  const queued = await peer.session.submit({ text: '之后再说', mode: 'send' })
  assert.equal(queued.queued, true)
  assert.equal(peer.agent.cancels.length, 0)

  await peer.agent.resolvePrompt({ text: '第一轮结束' })
  await waitFor(() => peer.agent.prompts.length === 2, { label: 'the queued turn to start' })
  assert.equal(peer.agent.prompts.at(-1).text, '之后再说')
})

test('an explicit interrupt: true still wins over the question exception', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  peer.agent.hold = false
  const asked = peer.session.handleToolCall('ask_parent', { question: '要删吗', timeout_seconds: 600 })
  await waitFor(() => peer.session.snapshot.state === 'asking', { label: 'the question to be pending' })

  const outcome = await peer.session.submit({ text: '别删，换个做法', interrupt: true, waitSeconds: 60 })

  assert.equal(outcome.interrupted, true)
  assert.equal(peer.agent.cancels.length, 1)
  assert.deepEqual(await asked, { answer: null, timed_out: true }, 'the question is void, not answered')
})
