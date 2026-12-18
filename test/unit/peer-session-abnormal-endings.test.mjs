// How a turn that ended badly reaches the parent.
//
// `prompt` resolves for every ending doubao chooses — a refusal, a token limit, a cancellation — and
// only rejects when the wire itself fails. A turn that stopped early usually wrote nothing, so the
// notice and the tool result have to report the ending without any text to quote. Reporting them was
// gated on non-empty text once, which left a background refusal with no delivery at all.

import assert from 'node:assert/strict'
import test from 'node:test'
import { sendDefinition } from '../../src/tools.mjs'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/** Render one `doubao_send` value the way the model sees it. */
function render (value) {
  return sendDefinition({}).output.render({}, { session: 'default', ...value })[0].text
}

/**
 * Run one background turn to the given ending.
 * @param {string} stopReason - how doubao ends the turn.
 * @returns {Promise<{peer: object, notice: object}>} the peer and the delivered notice.
 */
async function backgroundEnding (stopReason) {
  const peer = createPeer()
  peer.agent.hold = true
  await peer.session.submit({ text: 'do it', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the prompt to be held' })
  await peer.agent.resolvePrompt({ stopReason })
  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  return { peer, notice: peer.parent.of('followup')[0] }
}

test('a refused background turn reaches the parent with the reason and no text', async (t) => {
  const { peer, notice } = await backgroundEnding('refusal')
  t.after(() => peer.dispose())

  assert.match(notice.text, /declined the task/)
  assert.match(notice.text, /It left no closing message/)
  assert.equal(notice.message.source.stopReason, 'refusal')
})

test('a token-limited background turn is reported instead of dropped', async (t) => {
  const { peer, notice } = await backgroundEnding('max_tokens')
  t.after(() => peer.dispose())

  assert.match(notice.text, /ran out of room/)
  assert.equal(notice.message.source.stopReason, 'max-tokens')
})

test('a silent successful turn still owes the parent a notice', async (t) => {
  const { peer, notice } = await backgroundEnding('end_turn')
  t.after(() => peer.dispose())

  assert.match(notice.text, /finished and will do no further work/)
  assert.match(notice.text, /It left no closing message/)
})

test('an awaited turn with no text names the stop reason', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const turn = peer.session.submit({ text: 'do it', waitSeconds: 30 })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the prompt to be held' })
  await peer.agent.resolvePrompt({ stopReason: 'refusal' })

  const outcome = await turn
  assert.equal(outcome.text, '')
  assert.match(render(outcome), /as "refusal"/)
  assert.match(render({ ...outcome, stopReason: 'end_turn', text: '' }), /finished without writing a closing message/)
})

test('an abnormal ending is recorded where status can report it', async (t) => {
  const { peer } = await backgroundEnding('max_tokens')
  t.after(() => peer.dispose())

  assert.match(peer.session.snapshot.lastError, /max-tokens/)
  assert.equal(peer.session.snapshot.state, 'idle')
})
