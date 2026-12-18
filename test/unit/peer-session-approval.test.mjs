// Who answers an ACP permission request.
//
// doubao asks; the host can ask a person. `ask` is the policy that joins the two, and its two failure
// modes are both visible here: an approval service that cannot be reached (it needs an open parent
// turn, which a background `send` does not have) falls back to the configured answer and records why,
// while a definite refusal is a refusal and does not borrow the fallback.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/** The option list doubao sends with a permission request. */
const OPTIONS = [
  { optionId: 'once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'always', name: 'Always allow', kind: 'allow_always' },
]

/**
 * Start one turn and wait for doubao to hold it.
 * @param {object} peer - the fixture.
 * @returns {Promise<void>} settles once the prompt is on the wire.
 */
async function startTurn (peer) {
  peer.agent.hold = true
  void peer.session.submit({ text: 'run the tests', waitSeconds: 60 })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
}

test('permission "ask" turns a request into an approval and selects the narrow allowance', async (t) => {
  const asked = []
  const peer = createPeer({
    config: { permission: 'ask' },
    requestApproval: async (request) => {
      asked.push(request)
      return { outcome: 'allowed-once' }
    },
  })
  t.after(() => peer.dispose())
  await startTurn(peer)

  const answer = await peer.agent.requestPermission({
    toolCall: { toolCallId: 'c1', title: 'run npm test', kind: 'execute' },
    options: OPTIONS,
  })

  assert.equal(asked.length, 1)
  assert.match(asked[0].reason, /run npm test/, 'the person is told what the request is for')
  assert.equal(answer.result.outcome.outcome, 'selected')
  assert.equal(answer.result.outcome.optionId, 'once', 'the narrowest allowance is chosen, not the first')
  assert.equal(peer.session.snapshot.approvalUnavailable, null)
})

test('an approval that cannot be reached falls back and says why', async (t) => {
  const peer = createPeer({
    config: { permission: 'ask', approvalFallback: 'reject' },
    requestApproval: async () => ({ outcome: 'unavailable', detail: 'approval.request() outside an open turn' }),
  })
  t.after(() => peer.dispose())
  await startTurn(peer)

  const answer = await peer.agent.requestPermission({
    toolCall: { toolCallId: 'c1', title: 'run npm test' },
    options: OPTIONS,
  })

  assert.equal(answer.result.outcome.outcome, 'cancelled', 'the fallback is reject')
  assert.match(peer.session.snapshot.approvalUnavailable, /outside an open turn/)
})

test('a definite refusal is not softened by the fallback', async (t) => {
  const peer = createPeer({
    config: { permission: 'ask', approvalFallback: 'allow' },
    requestApproval: async () => ({ outcome: 'rejected' }),
  })
  t.after(() => peer.dispose())
  await startTurn(peer)

  const answer = await peer.agent.requestPermission({
    toolCall: { toolCallId: 'c1', title: 'delete the branch' },
    options: OPTIONS,
  })

  assert.equal(answer.result.outcome.outcome, 'cancelled', 'a rejection stays a rejection')
})

test('permission "allow" answers without asking anyone', async (t) => {
  const peer = createPeer({
    config: { permission: 'allow' },
    requestApproval: async () => { throw new Error('the approver must not be called') },
  })
  t.after(() => peer.dispose())
  await startTurn(peer)

  const answer = await peer.agent.requestPermission({
    toolCall: { toolCallId: 'c1', title: 'run npm test' },
    options: OPTIONS,
  })

  assert.equal(answer.result.outcome.outcome, 'selected')
  assert.equal(answer.result.outcome.optionId, 'once')
})

test('permission "reject" cancels the request', async (t) => {
  const peer = createPeer({ config: { permission: 'reject' } })
  t.after(() => peer.dispose())
  await startTurn(peer)

  const answer = await peer.agent.requestPermission({
    toolCall: { toolCallId: 'c1', title: 'run npm test' },
    options: OPTIONS,
  })

  assert.equal(answer.result.outcome.outcome, 'cancelled')
})

test('the charter quotes the policy the plugin applies, not just the launch arguments', async (t) => {
  const ask = createPeer({ config: { permission: 'ask', approvalFallback: 'reject' } })
  t.after(() => ask.dispose())
  const allow = createPeer({ config: { permission: 'allow' } })
  t.after(() => allow.dispose())

  assert.match(ask.session.charterTextNow(), /审批服务裁决/)
  assert.match(ask.session.charterTextNow(), /审批不可用时按 reject 处理/)
  assert.match(allow.session.charterTextNow(), /自动放行/)
  assert.doesNotMatch(allow.session.charterTextNow(), /审批服务/)
})
