// What the parent model reads back from one `doubao_send` value.
//
// The rendered text must carry the facts the parent cannot recover from anything else: how a turn
// that wrote something ended (next to its text, in the settlement vocabulary), whether a message was
// actually read or only queued, and the structured result that lives in the canonical value. A turn
// with no text names its ending instead of saying nothing. The session name is normalized or refused
// here too, because a name is what a caller types and what a table key is built from.

import assert from 'node:assert/strict'
import test from 'node:test'
import { normalizeSessionName, sendDefinition } from '../../src/tools.mjs'
import { settlementStopReason } from '../../src/charter.mjs'

/**
 * Render one `doubao_send` value the way the model sees it.
 * @param {object} value - canonical tool value.
 * @returns {string} the rendered text.
 */
function render (value) {
  return sendDefinition({}).output.render({}, { session: 'default', ...value })[0].text
}

test('a turn that ended early still reports how it ended, next to its text', () => {
  const text = render({ kind: 'finished', text: '半截结论', stopReason: 'cancelled' })

  assert.match(text, /半截结论/, 'the words doubao wrote are kept')
  assert.match(text, /ended this turn as "aborted"/, 'and the ending is named in the settlement vocabulary')
  assert.equal(settlementStopReason('cancelled'), 'aborted', 'both places quote the same word')
})

test('a turn that ended normally reports only its text', () => {
  assert.equal(render({ kind: 'finished', text: '完整结论', stopReason: 'end_turn' }), '完整结论')
  assert.equal(render({ kind: 'finished', text: '完整结论', stopReason: 'completed' }), '完整结论')
})

test('a turn with no text names its ending instead of saying nothing', () => {
  assert.match(render({ kind: 'finished', text: '', stopReason: 'max_tokens' }), /as "max-tokens"/)
  assert.match(render({ kind: 'finished', text: '', stopReason: 'end_turn' }), /finished without writing/)
})

test('an accepted message says whether doubao has it, has it queued, or lost a turn for it', () => {
  assert.match(render({ kind: 'accepted', session: 'default', queued: true }), /queued for doubao/)
  assert.match(render({ kind: 'accepted', session: 'default', queued: false }), /delivered to doubao/)
  // A value from an older build carries no flag; "delivered" is the weaker claim of the two, so the
  // sentence must not promise more than the flag would have.
  assert.match(render({ kind: 'accepted', session: 'default' }), /delivered to doubao/)
  // Interrupting is the default, so the sentence has to name the cost: the parent's message ended a turn.
  assert.match(
    render({ kind: 'accepted', session: 'default', queued: false, interrupted: true }),
    /dropped the turn it was running/,
  )
})

test('a timeout says which kind of timeout it was', () => {
  const budget = render({ kind: 'timeout', session: 'default' })
  assert.match(budget, /Doubao has not finished/)
  assert.doesNotMatch(budget, /caller cancelled/, 'a budget that ran out is not a cancelled call')

  // The two facts wore one sentence before, so a caller could not tell "it is still working" from
  // "my own call was cancelled" — and the second one also cancels the turn it was waiting on.
  const cancelled = render({ kind: 'timeout', session: 'default', text: 'caller cancelled' })
  assert.match(cancelled, /Doubao has not finished/)
  assert.match(cancelled, /caller cancelled/)
})

test('a structured result reaches the model-facing text', () => {
  const text = render({
    kind: 'finished',
    text: '验收通过',
    stopReason: 'end_turn',
    structured: { passed: 3, failed: 0 },
  })

  assert.match(text, /验收通过/)
  assert.match(text, /Structured result: \{"passed":3,"failed":0\}/)
})

test('a conversation name is normalized or refused', () => {
  assert.equal(normalizeSessionName(undefined), 'default', 'omitted means default')
  assert.equal(normalizeSessionName(''), 'default', 'an empty string is the caller saying nothing')
  assert.equal(normalizeSessionName('   '), 'default')
  assert.equal(normalizeSessionName('work-2'), 'work-2')
  assert.equal(normalizeSessionName(' work_2 '), 'work_2', 'surrounding space is not part of the name')

  for (const bad of ['Work', 'has space', 'trailing:', '-leading', 'x'.repeat(33)]) {
    assert.throws(() => normalizeSessionName(bad), /invalid session name/, `${bad} must be refused`)
  }
})
