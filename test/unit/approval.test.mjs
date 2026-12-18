// The approval adapter between an ACP permission request and the host's approval service.
//
// These cases import the real `approval.mjs` rather than a stand-in, so the wiring that a peer
// session relies on is exercised as shipped. The service itself is faked: the four failure and
// mapping paths matter here are a missing service (reported `unavailable`, never thrown), an
// outcome passed through from the service, a service that rejects (the turn must not hang on a
// rejected promise), and the request signal reaching the service when one was given.

import assert from 'node:assert/strict'
import test from 'node:test'
import { answerFromDecision, createApprovalRequester } from '../../src/approval.mjs'

/** The option list doubao sends with a permission request, narrowest allowance first. */
const OPTIONS = [
  { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
]

/**
 * Build a requester over a fake service captured in `calls`.
 * @param {object} options - service behaviour and the call sink.
 * @returns {{requester: Function, calls: Array<object>}} the requester and captured service calls.
 */
function wireRequester ({ request, onLog }) {
  const calls = []
  const requester = createApprovalRequester({
    service: () => ({
      async request (args) {
        calls.push(args)
        return request(args)
      },
    }),
    onLog,
  })
  return { requester, calls }
}

test('a missing approval service reports unavailable instead of throwing', async () => {
  const requester = createApprovalRequester({ service: () => undefined })

  const answer = await requester({ agent: {}, reason: 'run the tests' })

  assert.deepEqual(answer, { outcome: 'unavailable', detail: 'no approval service is mounted' })
})

test('an allowed-once or rejected outcome passes through to the caller unchanged', async () => {
  let turn = 0
  const { requester } = wireRequester({
    request: () => (turn++ === 0 ? 'allowed-once' : 'rejected'),
  })

  const allowed = await requester({ agent: {}, reason: 'one' })
  assert.equal(allowed.outcome, 'allowed-once')

  const refused = await requester({ agent: {}, reason: 'two' })
  assert.equal(refused.outcome, 'rejected')
})

test('a rejecting service is reported unavailable and does not hang the turn', async () => {
  const logs = []
  const { requester } = wireRequester({
    request: () => { throw new Error('outside an open turn') },
    onLog: (message) => logs.push(message),
  })

  // The await must resolve: a rejected promise here would leave the background turn with nobody
  // collecting its answer, which is the failure this adapter exists to prevent.
  const answer = await requester({ agent: {}, reason: 'x' })

  assert.equal(answer.outcome, 'unavailable')
  assert.match(answer.detail, /outside an open turn/)
  assert.match(logs[0], /approval request failed/)
})

test('the request signal reaches the service when present, and is omitted otherwise', async () => {
  const { requester, calls } = wireRequester({ request: () => 'cancelled' })
  const controller = new AbortController()

  await requester({ agent: {}, reason: 'with signal', signal: controller.signal })
  assert.equal(calls[0].signal, controller.signal)

  await requester({ agent: {}, reason: 'without signal' })
  assert.equal(calls[1].signal, undefined)
})

test('the decision maps to the ACP answer: once selects the narrowest allowance, the rest cancels', () => {
  assert.deepEqual(answerFromDecision('allowed-once', OPTIONS), {
    outcome: { outcome: 'selected', optionId: 'once' },
  })
  assert.deepEqual(answerFromDecision('rejected', OPTIONS), { outcome: { outcome: 'cancelled' } })
  assert.deepEqual(answerFromDecision('cancelled', OPTIONS), { outcome: { outcome: 'cancelled' } })
  assert.deepEqual(answerFromDecision('unavailable', OPTIONS), { outcome: { outcome: 'cancelled' } })
})
