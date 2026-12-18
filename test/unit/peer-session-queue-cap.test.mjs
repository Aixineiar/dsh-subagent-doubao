// The cap on turns queued behind the running one.
//
// The mid-turn steer queue has always been bounded; the turn queue was not, so a caller that kept
// sending to a busy peer grew it without bound and the overflow vanished with no trace. Past the cap
// the oldest turn is released with an error instead: a caller waiting on it is told now, and a
// waiter-less one still owes the parent an account of itself.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('the queue releases its oldest turn once the cap is reached', async (t) => {
  const peer = createPeer({ config: { queueLimit: 2 } })
  t.after(() => peer.dispose())
  peer.agent.hold = true

  await peer.session.submit({ text: 'running', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  const oldest = peer.session.submit({ text: 'queued one', mode: 'await', interrupt: false, waitSeconds: 5 })
  await peer.session.submit({ text: 'queued two', mode: 'send', interrupt: false })
  assert.equal(peer.session.snapshot.queued, 2)
  assert.equal(peer.session.snapshot.queueDropped, 0)

  await peer.session.submit({ text: 'queued three', mode: 'send', interrupt: false })

  const outcome = await oldest
  assert.equal(outcome.kind, 'error', 'the caller waiting on the dropped turn is told now')
  assert.match(outcome.text, /queue is full/)
  assert.equal(peer.session.snapshot.queued, 2, 'the cap holds')
  assert.equal(peer.session.snapshot.queueDropped, 1)
})

test('the default cap is applied when the config names none', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  await peer.session.submit({ text: 'running', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  for (let index = 0; index < 25; index += 1) {
    await peer.session.submit({ text: `queued ${index}`, mode: 'send', interrupt: false })
  }

  assert.equal(peer.session.snapshot.queued, 20, 'twenty turns is the documented default')
  assert.equal(peer.session.snapshot.queueDropped, 5)
})
