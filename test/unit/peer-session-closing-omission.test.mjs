// Which tool calls restore a turn's closing text, and which must not.
//
// The host clears its closing-omission flag on the child's next tool call, so a progress note early in
// a turn must not swallow the conclusion written later. Two things make that rule non-trivial over
// ACP: a bridge tool is a tool call like any other, and the notification for the call that carried the
// message can arrive after the message was delivered. The first means `check_messages` after a
// message has to restore delivery; the second means the message call's own notification must not.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/** The title doubao uses for a bridge tool, with the per-session server name in the middle. */
const BRIDGE_TITLE = '已使用mcp__acp_3e3bdff2f562407c__message_parent'
const CHECK_TITLE = '已使用mcp__acp_3e3bdff2f562407c__check_messages'

/**
 * Start one background turn and wait until doubao has it.
 * @param {object} peer - the fixture.
 * @returns {Promise<void>} settles when the prompt is on the wire.
 */
async function startTurn (peer) {
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
}

test('a bridge tool call after the message restores the closing text', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  await peer.agent.emitToolCall({ toolCallId: 't1', title: BRIDGE_TITLE, kind: 'other', status: 'pending' })
  await peer.session.handleToolCall('message_parent', { text: '进度：已改完 A' })
  // The peer reads its mail before finishing. That is a tool call, and the closing text now reports
  // work the message did not, so it has to be delivered.
  await peer.agent.emitToolCall({ toolCallId: 't2', title: CHECK_TITLE, kind: 'other', status: 'pending' })
  await peer.agent.resolvePrompt({ text: '结论：B 也改完了' })

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  const notice = peer.parent.of('followup')[0].text
  assert.match(notice, /Its closing message:/, 'the conclusion is delivered')
  assert.match(notice, /结论：B 也改完了/)
  assert.doesNotMatch(notice, /closing message is omitted/)
})

test('the notification for the message call itself does not erase the flag it wrote', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  // The delivery lands first and its own notification arrives afterwards: resetting on it would
  // swallow a conclusion the parent has not read yet.
  await peer.session.handleToolCall('message_parent', { text: '结论：全部通过' })
  await peer.agent.emitToolCall({ toolCallId: 't1', title: BRIDGE_TITLE, kind: 'other', status: 'pending' })
  await peer.agent.resolvePrompt({ text: '收工。' })

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  const notice = peer.parent.of('followup')[0].text
  assert.match(notice, /closing message is omitted/)
  assert.equal(peer.session.snapshot.closingSource, 'omitted')
})

test('a second message is still the last thing done, so the closing stays omitted', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  await peer.session.handleToolCall('message_parent', { text: '进度：先说一半' })
  await peer.agent.emitToolCall({ toolCallId: 't1', title: BRIDGE_TITLE, kind: 'other', status: 'pending' })
  await peer.session.handleToolCall('message_parent', { text: '结论：全部通过' })
  await peer.agent.resolvePrompt({ text: '收工。' })

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  assert.match(peer.parent.of('followup')[0].text, /closing message is omitted/)
  assert.equal(peer.parent.count('steer'), 2, 'both messages reached the parent')
})
