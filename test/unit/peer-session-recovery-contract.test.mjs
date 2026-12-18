// The P0 recovery contracts, driven entirely through the fake ACP agent: no real doubao process,
// no network, no disk. Each case pins one behaviour from the fix plan's section 6.1, so a failure
// here names a broken recovery promise rather than a rendering detail.
//
// The four injected failures are the ones the incident log recorded: a process that dies during
// startup (W11), a process that dies mid-turn (code 3 shared-service loss / code 4 login expiry),
// a `session/load` that fails because the login expired, and a prompt rejected with
// `stop_unconfirmed` after a stop the agent never confirmed.

import assert from 'node:assert/strict'
import test from 'node:test'
import { executeSend, executeStatus, sendDefinition, statusDefinition } from '../../src/tools.mjs'
import { FakeAcpAgent, STOP_UNCONFIRMED } from '../support/fake-acp.mjs'
import { createPeer, FAKE_CWD } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/** Render one `doubao_send` value the way the model sees it. */
function renderSend (value) {
  return sendDefinition({}).output.render({}, { session: 'default', ...value })[0].text
}

/** Render one `doubao_status` value the way the model sees it. */
function renderStatus (value) {
  return statusDefinition({}).output.render({}, value)[0].text
}

/** Read the status rows of one peer through the real tool body. */
async function statusRows (peer) {
  return executeStatus({}, {
    sessions: new Map([['fake-parent:default', peer.session]]),
    agent: { id: 'fake-parent' },
    config: { maxLiveSessions: 4 },
  })
}

/**
 * Open a conversation and leave it idle.
 * @param {object} [options] - fixture options.
 * @returns {Promise<object>} the fixture, with one session open.
 */
async function openPeer (options = {}) {
  const peer = createPeer(options)
  await peer.session.submit({ text: 'hello', waitSeconds: 60 })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the opening turn' })
  assert.equal(peer.session.sessionId, 'fake-session-1')
  return peer
}

// 6.1 #1 — a dispatch must hand back the id it will later be resumed by.
test('mode "send" accepted carries the session id', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const accepted = await peer.session.submit({ text: 'work', mode: 'send' })

  assert.equal(accepted.kind, 'accepted')
  assert.equal(accepted.sessionId, 'fake-session-1', 'the dispatch result names the conversation')
  assert.match(renderSend(accepted), /id fake-session-1/, 'and the rendered text shows it')
})

// 6.1 #1, the answering branch — a send that answers a pending question is delivery, and it must
// still name the conversation it belongs to.
test('a send that answers a pending question also carries the session id', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const turn = peer.session.submit({ text: 'ask me', waitSeconds: 60 })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
  const asked = peer.session.handleToolCall('ask_parent', { question: 'which one?', timeout_seconds: 900 })
  await waitFor(() => peer.session.snapshot.state === 'asking', { label: 'the question to be pending' })
  assert.equal((await turn).kind, 'asked')

  const answer = await peer.session.submit({ text: 'the second one', mode: 'send' })

  assert.equal(answer.kind, 'accepted')
  assert.equal(answer.sessionId, 'fake-session-1')
  assert.deepEqual(await asked, { answer: 'the second one', timed_out: false })
})

// 6.1 #2 — a caller blocked in `await` when the process dies must be able to resume.
test('a crash hands the blocked await its resume id', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const turn = peer.session.submit({ text: 'work', waitSeconds: 300 })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
  peer.agent.crash()

  const outcome = await turn
  assert.equal(outcome.kind, 'error')
  assert.equal(outcome.sessionId, 'fake-session-1', 'the error result carries the id a resume needs')
  assert.match(renderSend(outcome), /id fake-session-1/)
})

// 6.1 #3 — after the process is gone, `doubao_status` is the only place left to read the id.
test('a dead session still shows its resume id in doubao_status', async (t) => {
  const peer = await openPeer()
  t.after(() => peer.dispose())

  peer.agent.crash()
  await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the crash to register' })

  const status = await statusRows(peer)
  const row = status.sessions[0]
  assert.equal(row.state, 'dead')
  assert.equal(row.sessionId, null, 'the live id is gone with the process')
  assert.equal(row.resumeSessionId, 'fake-session-1', 'but the resume id survives it')
  assert.match(renderStatus(status), /id fake-session-1/, 'the dead row names the id to resume')
  assert.match(renderStatus(status), /resume: available/)
})

// 6.1 #4 — close forgets the stored pointer, so the id has to be handed over before it does.
test('close returns the resume id before forgetting it', async (t) => {
  const peer = await openPeer()
  t.after(() => peer.dispose())
  const sessions = new Map([['fake-parent:default', peer.session]])
  const agent = { id: 'fake-parent' }

  const outcome = await executeSend({ mode: 'close' }, {
    sessions,
    agent,
    config: {},
    sessionFor: () => peer.session,
    parentCwd: async () => FAKE_CWD,
  })

  assert.equal(outcome.kind, 'closed')
  assert.equal(outcome.resumeSessionId, 'fake-session-1', 'the caller keeps the id close just dropped')
  assert.equal(sessions.size, 0)
})

// 6.1 #5 — a code 4 exit means "log in again", and it must not cost the conversation id.
test('a code 4 exit is login required, and the id survives it', async (t) => {
  const peer = await openPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const turn = peer.session.submit({ text: 'work', waitSeconds: 300 })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
  peer.agent.crash(undefined, '', { exitCode: 4 })
  assert.equal((await turn).kind, 'error')

  const snapshot = peer.session.snapshot
  assert.equal(snapshot.loginRequired, true)
  assert.equal(snapshot.lastExit?.classified, 'login-required')
  assert.equal(snapshot.lastExit?.code, 4)
  assert.equal(peer.session.resumeSessionId, 'fake-session-1', 'the id is kept for after the login')
  assert.match(snapshot.lastError, /doubao login/, 'the next step is named')
  assert.doesNotMatch(snapshot.lastError, /:\s*$/, 'an empty stderr leaves no dangling colon')

  const status = await statusRows(peer)
  assert.match(renderStatus(status), /last exit: code 4 \(login required\)/)
  assert.match(renderStatus(status), /resume: login required/)
})

// 6.1 #6 — a code 3 exit mid-turn means the shared service dropped; the id survives and a retry
// is safe.
test('a code 3 exit after tool calls is shared service lost, and the id survives it', async (t) => {
  const peer = await openPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  peer.agent.crashAfterTools(0, { count: 2, code: 3 })

  const turn = peer.session.submit({ text: 'work', waitSeconds: 300 })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
  await peer.agent.emitToolCall({ toolCallId: 't1', title: 'read a file', status: 'completed' })
  assert.equal(peer.agent.lastChild().exited, false, 'the first tool call is still within the budget')
  await peer.agent.emitToolCall({ toolCallId: 't2', title: 'write a file', status: 'completed' })

  const outcome = await turn
  assert.equal(outcome.kind, 'error')
  assert.equal(outcome.sessionId, 'fake-session-1')
  const snapshot = peer.session.snapshot
  assert.equal(snapshot.lastExit?.classified, 'shared-service-lost')
  assert.equal(snapshot.loginRequired, false)
  assert.equal(peer.session.resumeSessionId, 'fake-session-1')
  assert.match(snapshot.lastError, /safe to retry/)
  const status = await statusRows(peer)
  assert.match(renderStatus(status), /last exit: code 3 \(shared service lost\)/)
  assert.match(renderStatus(status), /resume: available/)
})

// 6.1 #7 — an expired login on reload keeps both the in-memory id and the stored pointer, so the
// same conversation is reachable again after `doubao login`.
test('an Authentication required load failure keeps the id and the stored pointer', async (t) => {
  let forgotten = 0
  const peer = createPeer({
    recall: async () => ({ sessionId: 'stored-abc', cwd: FAKE_CWD }),
    forget: async () => { forgotten += 1 },
  })
  t.after(() => peer.dispose())
  peer.agent.failLoadSessionAuthOn(0)

  await assert.rejects(
    peer.session.submit({ text: 'hello', waitSeconds: 30 }),
    /doubao login/,
    'the error tells the caller to log in again',
  )

  assert.equal(peer.session.resumeSessionId, 'stored-abc', 'the id is not thrown away')
  assert.equal(forgotten, 0, 'the stored pointer survives a temporary auth failure')
  assert.equal(peer.session.snapshot.loginRequired, true)

  // After the user logs in, the very same call reloads the very same conversation.
  peer.agent.answerText = 'back again'
  const retried = await peer.session.submit({ text: 'hello', waitSeconds: 30 })
  assert.equal(retried.sessionId, 'stored-abc')
  assert.equal(retried.kind, 'finished')
  assert.equal(peer.session.snapshot.loginRequired, false, 'a successful reload clears the flag')
})

// 6.1 #8 — only a conversation doubao no longer has is forgotten; the next call starts fresh.
test('a Resource not found load failure forgets the id, and the next call starts a new conversation', async (t) => {
  let forgotten = 0
  // The fake store behaves like the real one: `forget` drops the record `recall` would return.
  let stored = { sessionId: 'gone-1', cwd: FAKE_CWD }
  const peer = createPeer({
    recall: async () => stored,
    forget: async () => { forgotten += 1; stored = undefined },
  })
  t.after(() => peer.dispose())
  peer.agent.failLoadSessionOn(0)

  await assert.rejects(
    peer.session.submit({ text: 'hello', waitSeconds: 30 }),
    /could not reload session gone-1.*forgotten/,
  )
  assert.equal(peer.session.resumeSessionId, undefined)
  await waitFor(() => forgotten === 1, { label: 'the stale pointer to be dropped' })

  peer.agent.answerText = 'fresh'
  const fresh = await peer.session.submit({ text: 'hello', waitSeconds: 30 })
  assert.equal(fresh.sessionId, 'fake-session-1', 'a new conversation, not another reload attempt')
})

// 6.1 #9 — stop_unconfirmed is not an ordinary turn error: the session is history-only, the state
// must not fall back to idle, and everything queued ends with the newSession instruction.
test('stop_unconfirmed marks the session dead and fails the queue with newSession guidance', async (t) => {
  const peer = await openPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.rejectStopUnconfirmed()

  const second = peer.session.submit({ text: 'second turn', waitSeconds: 60 })
  const third = peer.session.submit({ text: 'third turn', mode: 'send', interrupt: false })
  assert.equal((await third).kind, 'accepted')

  const failed = await second
  assert.equal(failed.kind, 'error')
  assert.match(failed.text, /newSession/, 'the failed turn says how to recover')

  await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the session to be marked dead' })
  assert.equal(peer.session.snapshot.state, 'dead', 'no fake idle after stop_unconfirmed')
  assert.match(peer.session.snapshot.lastError, /stop_unconfirmed/)
  await waitFor(
    () => peer.parent.of('followup').some(delivery => /newSession/.test(delivery.text)),
    { label: 'the queued turn to be failed with the same guidance' },
  )

  await assert.rejects(
    peer.session.submit({ text: 'one more', waitSeconds: 30 }),
    /newSession: true/,
    'the next call must not silently reload the history-only session',
  )

  peer.agent.answerText = 'new conversation'
  const fresh = await peer.session.submit({ text: 'start over', newSession: true, waitSeconds: 30 })
  assert.equal(fresh.kind, 'finished')
  assert.equal(fresh.sessionId, 'fake-session-2')
  assert.equal(peer.session.snapshot.state, 'idle', 'a fresh session is usable again')
})

// 6.1 #10 — a cancel the agent honours is reported as confirmed.
test('a confirmed interrupt reports confirmed: true', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  const outcome = await peer.session.interruptTurn()

  assert.equal(outcome.interrupted, true)
  assert.equal(outcome.confirmed, true)
  assert.ok(peer.agent.cancels.length >= 1)
})

// 6.1 #11 — an agent that never confirms the stop must not be reported as stopped, and the message
// that triggered the cancel must not be sent into the unconfirmed session.
test('an unconfirmed interrupt reports confirmed: false and the next message is not sent', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  peer.agent.holdCancels = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  const outcome = await peer.session.interruptTurn()
  assert.equal(outcome.interrupted, true)
  assert.equal(outcome.confirmed, false, 'the stop was never confirmed')

  const before = peer.agent.prompts.length
  await assert.rejects(
    peer.session.submit({ text: 'redirect', mode: 'send', interrupt: true }),
    /did not confirm the stop/,
  )
  assert.equal(peer.agent.prompts.length, before, 'the message was not sent into a broken session')
  assert.equal(peer.session.queue.length, 0, 'and it was not queued either')
})

// 6.1 #11, the idle branch — nothing to stop is not an unconfirmed stop.
test('an interrupt on an idle peer reports interrupted: false and confirmed: true', async (t) => {
  const peer = await openPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())

  const outcome = await peer.session.interruptTurn()

  assert.equal(outcome.interrupted, false)
  assert.equal(outcome.confirmed, true)
})

// 6.1 #12 — the two options disagree about which conversation to open; the call must say so.
test('newSession together with resumeSessionId is refused', async (t) => {
  const peer = await openPeer()
  t.after(() => peer.dispose())

  await assert.rejects(
    peer.session.submit({ text: 'again', newSession: true, resumeSessionId: 'fake-session-1', waitSeconds: 30 }),
    /newSession/,
  )
  assert.equal(peer.session.sessionId, 'fake-session-1', 'the live conversation is untouched')
  assert.equal(peer.agent.children.length, 1, 'and no replacement process was started')
})

// WP0 — the W11 startup crash reproduces without a real process: the handshake completes, the
// child exits, and no half-open session is adopted. WP4 retries such a start, so the contract is
// now "retried, then reported": the retries stop at the configured count, no prompt is ever sent,
// and the remembered conversation id is still in the caller's hands.
test('a crash on start is retried and then reported, without adopting a session', async (t) => {
  const agent = new FakeAcpAgent()
  for (const index of [0, 1, 2, 3]) agent.crashOnStart(index, { code: 3 })
  const peer = createPeer({
    agent,
    timeScale: 0.01,
    recall: async () => ({ sessionId: 'stored-start-x', cwd: FAKE_CWD }),
  })
  t.after(() => peer.dispose())

  await assert.rejects(
    peer.session.submit({ text: 'hi', waitSeconds: 30 }),
    /after 4 attempts[\s\S]*stored-start-x/,
    'the failure says how often it was tried and which conversation is still preserved',
  )

  assert.equal(agent.children.length, 4, 'the first attempt plus three retries')
  assert.equal(agent.children.every(child => child.exited), true, 'every failed child really died')
  assert.equal(agent.prompts.length, 0, 'nothing was ever sent, so nothing could be replayed')
  assert.equal(peer.session.sessionId, undefined, 'nothing was adopted')
  assert.equal(peer.session.resumeSessionId, 'stored-start-x', 'the remembered id is kept')
  assert.notEqual(peer.session.snapshot.state, 'idle', 'no fake idle after a startup crash')
  assert.equal(peer.session.snapshot.state === 'dead', false, 'a never-adopted child is not a crash of this session')
})

// P-09 — an exit with no stderr must not end its message with a bare colon.
test('an exit with empty stderr leaves no dangling colon', async (t) => {
  const peer = await openPeer()
  t.after(() => peer.dispose())

  peer.agent.crash(undefined, '', { exitCode: 1 })
  await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the crash to register' })

  assert.equal(peer.session.snapshot.lastError, 'doubao exited (code 1)')
})

// F-2 — a stop_unconfirmed rejection belonging to a turn the session already replaced must not kill
// the conversation that replaced it.
test('a late stop_unconfirmed from a replaced turn leaves the new conversation untouched', async (t) => {
  const peer = await openPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'old work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the old turn to start' })
  const oldItem = peer.session.active

  peer.agent.hold = false
  peer.agent.answerText = 'fresh'
  const fresh = await peer.session.submit({ text: 'fresh start', newSession: true, waitSeconds: 30 })
  assert.equal(fresh.kind, 'finished')
  assert.equal(fresh.sessionId, 'fake-session-2')

  // The old turn's rejection arrives after the replacement was adopted. This is the call the pump's
  // catch makes; the turn no longer owns the session, so it must be ignored.
  peer.session.failStopUnconfirmed(oldItem)

  assert.equal(peer.session.snapshot.state, 'idle', 'the new conversation is not marked dead')
  assert.equal(peer.session.sessionId, 'fake-session-2')
  assert.notEqual(peer.session.client, undefined, 'the new process is still adopted')
  assert.equal(peer.session.unusable, undefined, 'and it is not marked history-only')
  assert.equal(peer.session.snapshot.lastError, null, 'no error is recorded against the new session')

  peer.agent.answerText = 'still here'
  const next = await peer.session.submit({ text: 'next', waitSeconds: 30 })
  assert.equal(next.kind, 'finished', 'the new conversation still answers')
  assert.equal(next.sessionId, 'fake-session-2')
})

// P2-A — a history-only session must not leave a stored pointer behind for a later run to reload.
test('stop_unconfirmed discards the stored pointer and refuses a retry', async (t) => {
  let forgotten = 0
  const peer = await openPeer({ timeScale: 0.01, forget: async () => { forgotten += 1 } })
  t.after(() => peer.dispose())
  peer.agent.rejectStopUnconfirmed()

  const failed = await peer.session.submit({ text: 'second turn', waitSeconds: 60 })
  assert.equal(failed.kind, 'error')
  await waitFor(() => forgotten === 1, { label: 'the stored pointer to be dropped' })

  assert.equal(peer.session.resumeSessionId, 'fake-session-1', 'the id stays only as an in-memory record')
  assert.equal(peer.session.snapshot.unusable, 'stop-unconfirmed')
  assert.equal(
    peer.session.startRetryable({ startExit: { code: 3, signal: null, stderr: 'auth_unavailable' } }),
    false,
    'an unusable conversation must never be started again by a retry',
  )
})

// P2-A, reload branch — a history-only answer to `session/load` is just as final as a prompt
// rejection, so the stored pointer goes and no retry loop starts.
test('a stop-unconfirmed reload discards the stored pointer, and newSession recovers', async (t) => {
  let forgotten = 0
  const peer = createPeer({
    recall: async () => ({ sessionId: 'stored-history', cwd: FAKE_CWD }),
    forget: async () => { forgotten += 1 },
  })
  t.after(() => peer.dispose())
  peer.agent.failLoadSessionOn(0, STOP_UNCONFIRMED)

  await assert.rejects(
    peer.session.submit({ text: 'hello', waitSeconds: 30 }),
    /history-only/,
    'the failure names the history-only state',
  )
  assert.equal(peer.session.unusable, 'stop-unconfirmed')
  assert.equal(peer.session.snapshot.state, 'dead', 'a failed history-only load is not a fresh session')
  assert.equal(peer.session.resumeSessionId, 'stored-history', 'the id survives as a record')
  await waitFor(() => forgotten === 1, { label: 'the stored pointer to be dropped' })
  assert.equal(
    peer.session.startRetryable({ startExit: { code: 3, signal: null, stderr: 'auth_unavailable' } }),
    false,
  )

  await assert.rejects(
    peer.session.submit({ text: 'again', waitSeconds: 30 }),
    /newSession: true/,
    'the same unusable conversation must not be reloaded implicitly',
  )
  peer.agent.answerText = 'fresh'
  const fresh = await peer.session.submit({ text: 'start over', newSession: true, waitSeconds: 30 })
  assert.equal(fresh.kind, 'finished')
  assert.equal(fresh.sessionId, 'fake-session-1')
  assert.equal(peer.session.snapshot.state, 'idle')
})
