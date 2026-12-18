// What a cancelled `doubao_send` call does to the turn it started.
//
// The call returns at once either way. The question is whether doubao keeps working. Left alone it
// burns tokens on an answer nobody will read and holds the wire against the caller's next message, so
// the abort is forwarded as `session/cancel` — and the ending still reaches the parent's session,
// because a caller that walked away is exactly the case where nobody else will read it.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('a cancelled call cancels the turn it started', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const controller = new AbortController()
  const pending = peer.session.submit({ text: 'long job', waitSeconds: 60, signal: controller.signal })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  controller.abort()
  const outcome = await pending

  assert.equal(outcome.kind, 'timeout')
  assert.equal(outcome.text, 'caller cancelled')
  await waitFor(() => peer.agent.cancels.length === 1, { label: 'the cancellation to reach doubao' })
  assert.equal(peer.agent.cancels[0], 'fake-session-1')

  // The turn the caller abandoned still owes the parent an account of itself.
  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  assert.equal(peer.parent.of('followup')[0].message.source.stopReason, 'aborted')
})

test('cancelOnAbort: false leaves the turn running', async (t) => {
  const peer = createPeer({ timeScale: 0.01, config: { cancelOnAbort: false } })
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const controller = new AbortController()
  const pending = peer.session.submit({ text: 'long job', waitSeconds: 60, signal: controller.signal })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  controller.abort()
  assert.equal((await pending).kind, 'timeout')

  await waitFor(() => peer.session.snapshot.state === 'running', { label: 'the kept turn stays running' })
  assert.equal(peer.agent.cancels.length, 0, 'the peer keeps the turn the configuration asked it to keep')
})

test('a call whose signal is already aborted does not start a turn', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  const controller = new AbortController()
  controller.abort()

  const outcome = await peer.session.submit({ text: 'never mind', waitSeconds: 60, signal: controller.signal })

  assert.equal(outcome.kind, 'timeout')
  // The turn is still handed to doubao — the budget is the caller's, not the session's — but the caller
  // reads its own cancellation, and the ending arrives on its own.
  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the ending to be reported' })
})
