// When a turn's closing text reaches the parent, and when it is swallowed.
//
// The host's rule is positional and self-correcting: a message to the parent suppresses the closing
// text (`index.js:1707`), and the next tool call restores it (`index.js:2012`), so a progress note
// early in a turn must not swallow the conclusion written later in the same turn.
//
// ACP reports a tool call and its completion as separate notifications, so the plugin keeps two
// own guards on top: a closing that repeats the delivered message verbatim is the same conclusion
// twice and must not be sent again; a message read through `check_messages` must not run again as its
// own turn, and the peer's own instruction must not be handed back to it as news from the parent.
// The bridge prefix doubao reveals is carried into the next prompt so it does not have to be guessed
// again.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/** The title doubao uses for a bridge tool, with the per-session server name in the middle. */
const BRIDGE_TITLE = '已使用mcp__acp_3e3bdff2f562407c__message_parent'

/**
 * Start one background turn and wait until doubao has it.
 * @param {object} peer - the fixture.
 * @param {string} [text] - the message.
 * @returns {Promise<void>} settles when the prompt is on the wire.
 */
async function startTurn (peer, text = 'work') {
  await peer.session.submit({ text, mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })
}

test('a progress note does not swallow the conclusion that follows it', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  // What doubao does: announce the bridge call, send a progress note, then go back to work.
  await peer.agent.emitToolCall({ toolCallId: 't1', title: BRIDGE_TITLE, kind: 'other', status: 'pending' })
  await peer.session.handleToolCall('message_parent', { text: '进度：读完一半文件' })
  await peer.agent.emitToolCall({ toolCallId: 't2', title: 'read peer-session.mjs', kind: 'read', status: 'pending' })
  await peer.agent.resolvePrompt({ text: '结论：三处需要改，改完即通过' })

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  const notice = peer.parent.of('followup')[0].text
  assert.match(notice, /Its closing message:/, 'the conclusion is delivered')
  assert.match(notice, /结论：三处需要改/, 'and it is the conclusion, not the progress note')
  assert.doesNotMatch(notice, /closing message is omitted/, 'the note was not the last thing doubao did')
})

test('a message that is the last thing doubao does still omits the closing', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  await peer.agent.emitToolCall({ toolCallId: 't1', title: BRIDGE_TITLE, kind: 'other', status: 'pending' })
  await peer.session.handleToolCall('message_parent', { text: '结论：全部通过' })
  await peer.agent.resolvePrompt({ text: '收工。' })

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  const notice = peer.parent.of('followup')[0].text
  assert.match(notice, /closing message is omitted/)
  assert.equal(peer.session.snapshot.closingSource, 'omitted')
})

test('a closing that repeats the delivered message is not sent twice', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  await peer.session.handleToolCall('message_parent', { text: '结论：两项失败\n细节见 out/report.md' })
  // ACP reports a tool call and its completion as separate notifications, so a turn that does real
  // work after messaging the parent ends with the flag cleared. Identical words still say the same
  // thing twice, whatever the flag says.
  await peer.agent.emitToolCall({ toolCallId: 't2', title: 'write out/report.md', kind: 'edit', status: 'pending' })
  await peer.agent.resolvePrompt({ text: '结论：两项失败\n细节见 out/report.md' })

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  const notice = peer.parent.of('followup')[0].text
  assert.match(notice, /closing message is omitted/)
  assert.equal(peer.session.snapshot.closingSource, 'duplicate')
  assert.equal(peer.parent.count('steer'), 1, 'the conclusion was delivered exactly once')
})

test('a message read mid-turn does not run again as its own turn', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer)

  const queued = await peer.session.submit({ text: '顺便把测试也跑了', mode: 'send', interrupt: false })
  assert.equal(queued.queued, true)
  assert.equal(peer.session.snapshot.pendingSteer, 1)

  const read = await peer.session.handleToolCall('check_messages', {})
  assert.deepEqual(read.messages.map(message => message.text), ['顺便把测试也跑了'])

  await peer.agent.resolvePrompt({ text: '按补充指令收尾' })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the turn to settle' })

  assert.equal(peer.agent.prompts.length, 1, 'the instruction doubao already acted on is not re-queued')
  assert.equal(peer.session.snapshot.queued, 0)
})

test('a turn reads its own instruction as its own, not as news from the parent', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer, 'first')

  await peer.session.submit({ text: 'second', mode: 'send', interrupt: false })
  assert.equal(peer.session.snapshot.pendingSteer, 1, 'queued as a mid-turn copy while the first turn ran')

  await peer.agent.resolvePrompt({ text: 'first done' })
  await waitFor(() => peer.agent.held.length === 1 && peer.agent.prompts.length === 2, { label: 'the second turn to start' })

  assert.equal(peer.agent.prompts.at(-1).text, 'second')
  assert.equal(peer.session.snapshot.pendingSteer, 0, 'the copy retired with the turn that carries it')
  const read = await peer.session.handleToolCall('check_messages', {})
  assert.equal(read.count, 0, 'doubao is not handed its own instruction back')
})

test('the bridge prefix doubao reveals is passed on with the next prompt', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await startTurn(peer, 'first')

  await peer.agent.emitToolCall({ toolCallId: 't1', title: BRIDGE_TITLE, kind: 'other', status: 'pending' })
  assert.equal(peer.session.snapshot.bridgePrefix, 'mcp__acp_3e3bdff2f562407c__')
  assert.equal(peer.session.bridgePrefixPending, true, 'doubao has not been told yet')

  await peer.agent.resolvePrompt({ text: 'first done' })
  await peer.session.submit({ text: 'second', mode: 'send', interrupt: false })
  await waitFor(() => peer.agent.prompts.length === 2, { label: 'the second prompt' })

  const second = peer.agent.prompts.at(-1).text
  assert.match(second, /mcp__acp_3e3bdff2f562407c__message_parent/, 'the prefix is stated once, as a fact')
  assert.match(second, /second$/, 'and the message follows it')

  await peer.agent.resolvePrompt({ text: 'second done' })
  await waitFor(() => peer.session.bridgePrefixPending === false, { label: 'the note to be spent' })

  await peer.session.submit({ text: 'third', mode: 'send' })
  await waitFor(() => peer.agent.prompts.length === 3, { label: 'the third prompt' })
  assert.equal(peer.agent.prompts.at(-1).text, 'third', 'later turns carry nothing but the message')
})
