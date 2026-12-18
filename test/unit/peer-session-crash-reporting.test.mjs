// What a dead process reports, and how many times it says it.
//
// Four contracts that a crash, a refused start, or a question caught mid-flight all touch:
//
//   ① A turn's ending belongs to that turn. `finishTurn` takes the turn it is settling, so a prompt
//      rejection that arrives after the exit cannot settle the turn a `newSession` call has already
//      put on the wire.
//   ② One turn's ending reaches the parent's session at most once. A crashed turn ends twice — once
//      from `onProcessExit`, once from the prompt rejection that follows a tick later — and the turn
//      records that it has been reported. A caller that is blocked meanwhile reads the ending as its
//      own tool result, so the session gets no notice at all.
//   ③ A child that never became this session's process is not this session's death. A refused
//      handshake records the step that failed; it must not report "exited (code 0)" for a process
//      the plugin itself reaped, and must not mark the session `dead`.
//   ④ `dead` is the process's verdict and later bookkeeping may not overwrite it: a crashed session
//      stays dead (so `doubao_status` reports `live: false`) even after its turn unwinds.
//   ⑤ A question pending when the process dies is released at once with `{ answer: null,
//      timed_out: true }` instead of waiting out `askTimeoutSeconds`.

import assert from 'node:assert/strict'
import test from 'node:test'
import { executeStatus } from '../../src/tools.mjs'
import { FakeAcpAgent } from '../support/fake-acp.mjs'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/**
 * Start one turn and wait until doubao has it.
 *
 * The turn's own promise is returned inside an object on purpose: an async function that returned
 * the promise itself would wait for the turn to settle, and a held turn never does.
 * @param {object} peer - the fixture.
 * @param {string} [text] - the message.
 * @returns {Promise<{turn: Promise<object>}>} the turn's own promise, unawaited.
 */
async function startTurn (peer, text = 'work') {
  const turn = peer.session.submit({ text, waitSeconds: 300 })
  await waitFor(() => peer.agent.prompts.length >= 1 && peer.session.snapshot.state === 'running', {
    label: 'the turn to start',
  })
  return { turn }
}

test('a crash does not settle the turn that replaced it', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.hold = true
  const { turn } = await startTurn(peer)
  agent.crash()
  assert.equal((await turn).kind, 'error')
  // Still inside the window: the rejection has not been processed, so the crashed turn still owns
  // `this.active`. Without this precondition the case could pass for the wrong reason.
  assert.notEqual(peer.session.active, undefined)

  agent.hold = false
  agent.answerText = 'fresh start'
  const fresh = await peer.session.submit({ text: 'again', newSession: true, waitSeconds: 300 })

  assert.equal(fresh.kind, 'finished', 'the replacement turn must report its own outcome')
  assert.equal(fresh.text, 'fresh start')
  assert.equal(fresh.sessionId, 'fake-session-2')
})

test('a crash nobody is listening to reports that turn exactly once', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.hold = true
  const { turn } = await startTurn(peer)
  // `ask_parent` hands the question to the waiting caller, which spends the only waiter listening to
  // this turn: from here on nobody is left to read its ending.
  peer.session.handleToolCall('ask_parent', { question: 'anyone?', timeout_seconds: 900 })
  await waitFor(() => peer.session.snapshot.pendingAsk === 'anyone?', { label: 'the question to be pending' })
  assert.equal((await turn).kind, 'asked')

  agent.crash()
  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the first and only notice' })
  // The prompt rejection belonging to the same turn lands one tick later; it is the same ending and
  // must not be reported again.
  await waitFor(() => peer.session.active === undefined, { label: 'the crashed turn to unwind' })

  assert.equal(peer.parent.count('followup'), 1, 'one turn, one notice')
  assert.match(peer.parent.of('followup')[0].text, /doubao exited \(code 1\)/)
})

test('a crash while a caller is blocked comes back as the tool result, with no notice', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.hold = true
  const { turn } = await startTurn(peer)
  agent.crash()

  const outcome = await turn
  assert.equal(outcome.kind, 'error')
  assert.match(outcome.text, /doubao exited \(code 1\)/)
  await waitFor(() => peer.session.active === undefined, { label: 'the crashed turn to unwind' })

  assert.equal(peer.parent.count('followup'), 0, 'the tool result already carried the ending')
  assert.equal(peer.parent.deliveries.length, 0)
})

test('a start that fails reports its own reason instead of a dead process', async (t) => {
  const agent = new FakeAcpAgent()
  agent.failHandshakeOn(0)
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  await assert.rejects(peer.session.submit({ text: 'hi', waitSeconds: 60 }), /handshake refused/)

  const { state, lastError } = peer.session.snapshot
  assert.equal(typeof lastError, 'string', 'the failing step is recorded for doubao_status')
  assert.notEqual(state, 'dead', 'nothing was ever adopted, so nothing died')
  assert.match(lastError, /handshake refused/, 'the reason is the step that failed')
  assert.doesNotMatch(lastError, /exited \(code/, 'the reaped candidate is not reported as a crash')
})

test('a crashed session stays dead and is not counted as live', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.hold = true
  const { turn } = await startTurn(peer)
  agent.crash()
  await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the session to report dead' })
  await turn
  // The prompt rejection settles the turn after the exit; that ending must not reopen the session.
  await waitFor(() => peer.session.active === undefined, { label: 'the crashed turn to unwind' })

  assert.equal(peer.session.snapshot.state, 'dead', 'the turn unwinding must not write idle over dead')
  const status = await executeStatus({}, {
    sessions: new Map([['fake-parent:default', peer.session]]),
    agent: { id: 'fake-parent' },
  })
  assert.equal(status.sessions.length, 1)
  assert.equal(status.sessions[0].state, 'dead')
  assert.equal(status.sessions[0].live, false, 'a session with no process must not count as live')
})

test('a question pending when the process dies is released at once', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.hold = true
  const { turn } = await startTurn(peer)
  const asked = peer.session.handleToolCall('ask_parent', { question: 'are you there?', timeout_seconds: 100000 })
  await waitFor(() => peer.session.snapshot.pendingAsk === 'are you there?', { label: 'the question to be pending' })
  assert.equal((await turn).kind, 'asked')

  agent.crash()
  // A budget of 100000 s cannot be what releases it, so the only way to read a result here is the
  // exit releasing it. Poll the observable pending-ask slot instead of racing a fixed clock.
  await waitFor(() => peer.session.snapshot.pendingAsk === null, { label: 'the stranded question to release' })
  const released = await asked

  assert.deepEqual(released, { answer: null, timed_out: true }, 'the exit releases the question')
  assert.equal(peer.session.snapshot.pendingAsk, null, 'and nothing is left showing as pending')
  assert.equal(peer.session.snapshot.state, 'dead', 'releasing a blocked caller is not a return to work')
})

test('steer messages queued before a crash are dropped, not replayed after exit', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => agent.held.length === 1, { label: 'the turn to start' })

  await peer.session.submit({ text: 'steer one', mode: 'send', interrupt: false })
  await peer.session.submit({ text: 'steer two', mode: 'send', interrupt: false })
  assert.equal(peer.session.snapshot.pendingSteer, 2)
  const droppedBefore = peer.session.snapshot.steerDropped

  agent.crash()
  await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the crash to register' })

  // A fresh message after the exit restarts the session; the two pre-crash steer messages must not
  // come back through `check_messages` as if they were new instructions.
  agent.hold = false
  agent.answerText = 'fresh'
  await peer.session.submit({ text: 'after restart', mode: 'send' })

  const mailbox = await peer.session.handleToolCall('check_messages', {})
  assert.equal(mailbox.count, 0, 'no pre-crash steer message survives the exit')
  assert.deepEqual(mailbox.messages, [])
  assert.equal(
    peer.session.snapshot.steerDropped,
    droppedBefore + 2,
    'the two dropped steer messages are counted',
  )
})
