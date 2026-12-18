// The pointer projection, folded by hand.
//
// A projection is only worth its name if folding the log from the beginning produces the same answer
// the live registry holds. The registry does that with `apply`; so a contract test drives `apply` over
// a synthetic log and checks the three properties the read path relies on: a pointer belongs to the
// session that wrote it, a cleared key stays cleared, and an unrelated event leaves the state
// reference alone so the registry's `Object.is` gate can skip its work.
//
// The projection reads and never writes: an out-of-tree event type in the log cannot be marked
// ignorable through `Session.append`, and an unmarked one makes the whole session unreadable. The
// pointer now lives in the storage domain, and these events are the shape an earlier build left behind.

import assert from 'node:assert/strict'
import test from 'node:test'
import { DOUBAO_PROJECTION_KEY, DOUBAO_PROJECTION_VERSION, DOUBAO_SESSION_EVENT } from '../../src/native.mjs'
import {
  doubaoSessionProjection,
  foldPointerEvents,
  pointerFor,
  pointerStateSchema,
} from '../../src/projection.mjs'

/**
 * Build one `doubao/session` event.
 * @param {object} data - the payload.
 * @returns {object} the event.
 */
function pointerEvent (data) {
  return { type: DOUBAO_SESSION_EVENT, seq: 0, data }
}

test('the definition is host-only and versioned', () => {
  assert.equal(doubaoSessionProjection.key, DOUBAO_PROJECTION_KEY)
  assert.equal(doubaoSessionProjection.stateVersion, DOUBAO_PROJECTION_VERSION)
  assert.equal(doubaoSessionProjection.wire, undefined, 'the pointer is host state, not a client view')
  assert.deepEqual(doubaoSessionProjection.init(), { conversations: {} })
})

test('a folded log yields the pointer its own session wrote', () => {
  const state = foldPointerEvents([
    { type: 'user/message', seq: 0, data: {} },
    pointerEvent({ key: 's1:default', sessionId: 'doubao-1', owner: 's1', cwd: '/work', charterVersion: 2, savedAt: 5 }),
    pointerEvent({ key: 's1:work', sessionId: 'doubao-2', owner: 's1', savedAt: 6 }),
  ])

  assert.doesNotThrow(() => pointerStateSchema.parse(state), 'the state satisfies its own schema')
  assert.deepEqual(pointerFor(state, 's1:default', 's1'), {
    key: 's1:default',
    sessionId: 'doubao-1',
    cwd: '/work',
    charterVersion: 2,
    owner: 's1',
    savedAt: 5,
  })
  assert.equal(pointerFor(state, 's1:work', 's1').sessionId, 'doubao-2')
})

test('a fork inherits the log but not the conversations', () => {
  const parent = foldPointerEvents([
    pointerEvent({ key: 's1:default', sessionId: 'doubao-1', owner: 's1', savedAt: 5 }),
  ])

  assert.equal(pointerFor(parent, 's1:default', 's1').sessionId, 'doubao-1')
  assert.equal(
    pointerFor(parent, 's1:default', 'fork-of-s1'),
    undefined,
    'the fork holds the same log and must not drive the same conversation',
  )
})

test('a clear removes the key and a second clear changes nothing', () => {
  const wrote = foldPointerEvents([
    pointerEvent({ key: 's1:default', sessionId: 'doubao-1', owner: 's1', savedAt: 5 }),
  ])
  const cleared = doubaoSessionProjection.apply(wrote, pointerEvent({ key: 's1:default', owner: 's1', cleared: true }))

  assert.deepEqual(cleared, { conversations: {} })
  const again = doubaoSessionProjection.apply(cleared, pointerEvent({ key: 's1:default', owner: 's1', cleared: true }))
  assert.equal(again, cleared, 'an event that changes nothing returns the same reference')
})

test('unrelated events and malformed payloads keep the state reference', () => {
  const state = doubaoSessionProjection.init()

  assert.equal(doubaoSessionProjection.apply(state, { type: 'turn/end', data: {} }), state)
  assert.equal(doubaoSessionProjection.apply(state, pointerEvent({ key: '' })), state)
  assert.equal(doubaoSessionProjection.apply(state, pointerEvent({ key: 'k', sessionId: '' })), state)
  assert.equal(doubaoSessionProjection.apply(state, pointerEvent({ key: 'k', sessionId: 'd', owner: '' })), state)
})

test('a pointer an earlier build wrote into a log still reads back', () => {
  // The shape an earlier build left behind, verbatim: `owner` is the DSH session that wrote it.
  const state = foldPointerEvents([
    pointerEvent({ key: 's1:default', sessionId: 'doubao-9', cwd: '/work', charterVersion: 1, owner: 's1', savedAt: 7 }),
  ])
  const pointer = pointerFor(state, 's1:default', 's1')

  assert.equal(pointer.sessionId, 'doubao-9')
  assert.equal(pointer.cwd, '/work')
  assert.equal(pointer.charterVersion, 1, 'the charter version travels with the pointer')
  assert.equal(pointerFor(state, 's1:default', 's1-child'), undefined, 'a fork cannot take the conversation')
})
