// What happens to a turn whose caller ran out of budget.
//
// A caller that gives up must (a) be told it timed out, and (b) not take the turn's conclusion with
// it. `awaitWaiter` therefore settles the waiter and drops it from the turn, so `finishTurn` no
// longer counts it as a reader and delivers the closing text to the parent's session instead.
// The third case is the counter-guard: when the caller stays, the text must arrive through the tool
// result only, or the parent reads the same words twice. The fourth case pins the boundary: an idle
// parent gets a queued turn, a working parent gets the notice at its next step boundary.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('a caller whose budget runs out is told it timed out', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const outcome = await peer.session.submit({ text: 'long job', waitSeconds: 1 })

  assert.equal(outcome.kind, 'timeout')
  assert.equal(outcome.sessionId, 'fake-session-1')
  // The budget really was `waitSeconds`, and the turn really is still running: nothing but the
  // deadline could have produced that outcome.
  assert.ok(peer.runtime.delays.includes(1000), `delays: ${peer.runtime.delays.join(', ')}`)
  assert.equal(peer.agent.prompts.length, 1)
  assert.equal(peer.agent.held.length, 1, 'the turn must still be with doubao')
  assert.equal(peer.session.snapshot.state, 'running')
})

test('the turn that outlived its caller still reports its closing text exactly once', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const outcome = await peer.session.submit({ text: 'long job', waitSeconds: 1 })
  assert.equal(outcome.kind, 'timeout')

  await peer.agent.resolvePrompt({ text: 'the answer is 42' })
  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })

  const [notice] = peer.parent.of('followup')
  assert.match(notice.text, /the answer is 42/)
  assert.match(notice.text, /Background subagent doubao finished/)
  assert.equal(notice.message.source.kind, 'subagent-settled')
  assert.equal(notice.message.source.stopReason, 'completed')

  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the turn to settle' })
  assert.equal(peer.parent.deliveries.length, 1, 'exactly one delivery, not one per retry')
  assert.equal(peer.parent.count('steer'), 0)
  assert.equal(peer.parent.count('inject'), 0)
})

test('a caller that stays for the whole turn gets the text instead of a notice', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.answerText = 'finished in time'

  const outcome = await peer.session.submit({ text: 'quick job', waitSeconds: 60 })

  assert.equal(outcome.kind, 'finished')
  assert.equal(outcome.text, 'finished in time')
  assert.equal(outcome.stopReason, 'end_turn')
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the turn to settle' })
  assert.equal(peer.parent.count('followup'), 0, 'a carried turn must not also be delivered')
  assert.equal(peer.parent.deliveries.length, 0)
})

test('a settlement reaches a working parent at its step boundary instead of queueing a turn', async (t) => {
  const peer = createPeer({ timeScale: 0.01, parentOptions: { status: 'running' } })
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const outcome = await peer.session.submit({ text: 'long job', waitSeconds: 1 })
  assert.equal(outcome.kind, 'timeout')

  await peer.agent.resolvePrompt({ text: 'the answer is 42' })
  await waitFor(() => peer.parent.count('steer') === 1, { label: 'the settlement notice' })

  const [notice] = peer.parent.of('steer')
  assert.match(notice.text, /the answer is 42/)
  assert.equal(notice.message.source.kind, 'subagent-settled')
  assert.equal(
    peer.parent.count('followup'),
    0,
    'a working parent reads the notice in place; a queued turn would surface as a queued user message',
  )
})
