// Interrupting, refusing empty messages, and refusing to share one remote conversation.
//
// Three boundaries this file keeps closed:
//
//   - `interrupt` must be honoured in every state, including `asking`: a peer blocked in
//     `ask_parent` can still be redirected, and a redirecting message is not read as the answer to
//     that question.
//   - An empty message is refused in both modes, so no turn carrying nothing gets queued.
//   - A remote conversation another peer is driving cannot be loaded twice; two peers must not read
//     each other's replies through one shared session.

import assert from 'node:assert/strict'
import test from 'node:test'
import { FakeAcpAgent } from '../support/fake-acp.mjs'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('interrupt reaches a peer that is blocked on a question', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const turn = peer.session.submit({ text: 'long job', waitSeconds: 60 })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
  const asked = peer.session.handleToolCall('ask_parent', { question: 'which one?', timeout_seconds: 900 })
  await waitFor(() => peer.session.snapshot.state === 'asking', { label: 'the question to be pending' })
  assert.equal((await turn).kind, 'asked', 'the blocked caller reads the question')

  const accepted = await peer.session.submit({ mode: 'send', interrupt: true, text: 'stop that, do this instead' })

  assert.equal(accepted.kind, 'accepted')
  // The question is released rather than answered: doubao must not read "stop that" as its answer.
  assert.equal((await asked).answer, null)
  assert.ok(peer.agent.cancels.length >= 1, 'doubao was told to cancel the turn')
  await waitFor(() => peer.agent.prompts.length === 2, { label: 'the new turn to start' })
  assert.match(peer.agent.prompts.at(-1).text, /stop that, do this instead/)
})

test('interrupt is not needed, and not used, when nothing is running', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.answerText = 'ok'

  await peer.session.submit({ text: 'first', interrupt: true, waitSeconds: 60 })

  assert.equal(peer.agent.cancels.length, 0, 'an idle session has nothing to cancel')
})

test('an empty message is refused in both modes', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())

  await assert.rejects(peer.session.submit({ text: '   ', waitSeconds: 10 }), /non-empty/)
  await assert.rejects(peer.session.submit({ text: '', mode: 'send' }), /non-empty/)
  assert.equal(peer.agent.prompts.length, 0, 'nothing was queued')
})

test('a remote conversation another peer is driving cannot be loaded twice', async (t) => {
  const agent = new FakeAcpAgent()
  const first = createPeer({ agent })
  t.after(() => first.dispose())

  agent.answerText = 'first answer'
  const opened = await first.session.submit({ text: 'one', waitSeconds: 60 })
  assert.equal(opened.sessionId, 'fake-session-1')

  const second = createPeer({ agent })
  t.after(() => second.dispose())

  await assert.rejects(
    second.session.submit({ text: 'two', resumeSessionId: 'fake-session-1', waitSeconds: 60 }),
    (error) => {
      assert.match(error.message, /already loaded by session "default"/, 'the holder is named')
      assert.match(error.message, /fake-session-1/, 'and so is the conversation')
      return true
    },
  )
  assert.equal(agent.children.length, 1, 'the refusal happens before a second process is started')

  // Closing the holder releases the id, so a later call is not blocked by history.
  await first.session.dispose()
  agent.answerText = 'reloaded'
  const reloaded = await second.session.submit({ text: 'three', resumeSessionId: 'fake-session-1', waitSeconds: 60 })
  assert.equal(reloaded.kind, 'finished')
  assert.equal(reloaded.sessionId, 'fake-session-1')
})

test('a cancel the agent confirms is reported as confirmed, and one it ignores is not', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  const confirmed = await peer.session.interruptTurn()
  assert.equal(confirmed.interrupted, true)
  assert.equal(confirmed.confirmed, true, 'the cancelled turn settled inside the budget')

  // A second turn, against an agent that never answers the cancel notification.
  await waitFor(() => peer.agent.held.length === 0, { label: 'the cancelled turn to unwind' })
  await peer.session.submit({ text: 'more work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the second turn to start' })
  peer.agent.holdCancels = true

  const unconfirmed = await peer.session.interruptTurn()
  assert.equal(unconfirmed.interrupted, true)
  assert.equal(unconfirmed.confirmed, false, 'nothing settled, so nothing was confirmed')

  // A message that would interrupt must not be sent into that session.
  const before = peer.agent.prompts.length
  await assert.rejects(
    peer.session.submit({ text: 'redirect', mode: 'send', interrupt: true }),
    /did not confirm the stop/,
  )
  assert.equal(peer.agent.prompts.length, before)
})

test('a stop_unconfirmed answer to the cancel counts as unconfirmed', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  // The interrupt is in flight: the cancel notification is out, but the agent holds its answer.
  peer.agent.holdCancels = true
  const interrupting = peer.session.interruptTurn()
  await waitFor(() => peer.agent.cancels.length === 1, { label: 'the cancel to be sent' })
  // The agent ends the held turn with the stop-confirmation failure instead of a normal cancel.
  peer.agent.held[0].answered = true
  peer.agent.held[0].child.fail(peer.agent.held[0].frame, {
    code: -32603,
    message: 'Internal error: Execution could not be confirmed stopped. This session is history-only.',
    data: { reason: 'stop_unconfirmed' },
  })
  peer.agent.held.shift()

  const outcome = await interrupting
  assert.equal(outcome.interrupted, true)
  assert.equal(outcome.confirmed, false, 'a history-only ending is not a confirmed stop')
  assert.equal(peer.session.snapshot.state, 'dead', 'and the session is not left looking usable')
})

test('an interrupt inside the busy backoff window is confirmed, and the next send is accepted', async (t) => {
  // Real-time backoff: the 250 ms window is wide enough to observe without racing the clock.
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.answerText = 'done'
  peer.agent.queueBusy(1)

  await peer.session.submit({ text: 'work', mode: 'send' })
  // The agent refused the first prompt as busy: the turn is back in the queue, nothing is active,
  // and the session is still running. Cancelling in this window has no active turn to wait for, so
  // it is trivially confirmed.
  await waitFor(
    () => peer.session.active === undefined && peer.session.snapshot.state === 'running',
    { label: 'the busy backoff window' },
  )

  const outcome = await peer.session.interruptTurn()
  assert.equal(outcome.interrupted, true)
  assert.equal(outcome.confirmed, true, 'no active turn means there is nothing left unconfirmed')

  const accepted = await peer.session.submit({ text: 'next message', mode: 'send', interrupt: true })
  assert.equal(accepted.kind, 'accepted', 'a healthy session must not refuse the redirect')
})
