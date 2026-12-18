// Waiting on a peer, and stopping it, without sending it anything.
//
// Both are what the native tree offers its parents and this plugin did not: `wait_agent` blocks until
// something happens instead of making the parent poll `list_agents`, and `interrupt_agent` stops the
// current turn while leaving the queue alone. The wording and the scope are copied from those two,
// including the part that matters most: a wait consumes nothing, so the words still arrive on their
// own and a parent cannot lose a result by waiting for it.

import assert from 'node:assert/strict'
import test from 'node:test'
import { executeInterrupt, executeWait } from '../../src/tools.mjs'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/**
 * Start one background turn and wait until doubao has it.
 * @param {object} peer - the fixture.
 * @returns {Promise<void>} settles when the prompt is on the wire.
 */
async function startTurn (peer) {
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
}

test('a wait ends when the peer messages the parent', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  const waiting = peer.session.waitForActivity({ seconds: 60 })
  await peer.session.handleToolCall('message_parent', { text: '进度：读完了' })

  const outcome = await waiting
  assert.equal(outcome.timedOut, false)
  assert.equal(outcome.state, 'running')
})

test('a wait ends when the turn settles, and the notice still arrives separately', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  const waiting = peer.session.waitForActivity({ seconds: 60 })
  await peer.agent.resolvePrompt({ text: '结论：完成' })

  assert.equal((await waiting).timedOut, false)
  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  assert.match(peer.parent.of('followup')[0].text, /结论：完成/, 'the wait did not consume the result')
})

test('a wait that runs out says nothing happened', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  const outcome = await peer.session.waitForActivity({ seconds: 1 })
  assert.equal(outcome.timedOut, true)
  assert.equal(peer.parent.deliveries.length, 0, 'a wait does not put anything into the parent session')
})

test('an interrupt stops the running turn and leaves the queue in place', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)
  await peer.session.submit({ text: 'queued behind it', mode: 'send', interrupt: false })

  const outcome = await peer.session.interruptTurn()
  assert.equal(outcome.interrupted, true)
  assert.ok(peer.agent.cancels.length >= 1, 'doubao was told to cancel')

  // The queued turn still runs: an interrupt stops work, it does not throw work away.
  await waitFor(() => peer.agent.held.length === 1, { label: 'the queued turn to start' })
  assert.equal(peer.agent.prompts.at(-1).text, 'queued behind it')
})

test('an interrupt on an idle peer is a no-op', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.answerText = 'ok'
  await peer.session.submit({ text: 'first', waitSeconds: 60 })

  const outcome = await peer.session.interruptTurn()
  assert.equal(outcome.interrupted, false)
  assert.equal(peer.agent.cancels.length, 0)
})

test('the tools report both outcomes in the words a caller can act on', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)
  const sessions = new Map([['fake-parent:default', peer.session]])
  const agent = { id: 'fake-parent' }

  const waited = await executeWait({ waitSeconds: 1 }, { sessions, agent })
  assert.deepEqual(
    { session: waited.session, timedOut: waited.timedOut },
    { session: 'default', timedOut: true },
    'a budget that runs out is reported, not hidden',
  )

  const stopped = await executeInterrupt({}, { sessions, agent })
  assert.equal(stopped.interrupted, true)
  assert.equal(stopped.session, 'default')

  const absent = await executeInterrupt({ session: 'other' }, { sessions, agent })
  assert.equal(absent.state, 'absent', 'a missing conversation is named as missing, not as success')
})
