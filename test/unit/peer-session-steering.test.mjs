// Reaching a running turn, and reading what the agent reports while it runs.
//
// ACP has no mid-turn input channel, so the only way a message reaches a turn already on the wire is
// the peer asking for it: `check_messages` drains what the parent queued, once per message, and the
// same call delivered twice is remembered once. `steerOnBusy: false` keeps mid-turn messages out of
// that queue. The same notifications carry context usage, which tool is running, and the agent's
// plan into the snapshot; `progress: "relay"` forwards tool activity at most once per window.
//
// The structured result is the odd one out: it seems like text but is meant to be read by a program, so
// it travels beside the closing text rather than inside it, and must be an object. A message the
// parent cannot hear fails the question instead of blocking it.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('a message sent during a running turn is handed over by check_messages once', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  const queued = await peer.session.submit({ text: '顺便跑一下测试', mode: 'send', interrupt: false })
  assert.equal(queued.queued, true, 'the turn is still running, so the message is queued')
  assert.equal(peer.session.snapshot.pendingSteer, 1)

  const first = await peer.session.handleToolCall('check_messages', {})
  assert.deepEqual(first.messages.map(message => message.text), ['顺便跑一下测试'])
  assert.equal(peer.session.snapshot.pendingSteer, 0, 'reading them clears them')

  const second = await peer.session.handleToolCall('check_messages', {})
  assert.deepEqual(second, { messages: [], count: 0 }, 'a message is handed over once')
})

test('the same call delivered twice is remembered once', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  await peer.session.submit({ text: '只做一次', mode: 'send', callId: 'call-1', interrupt: false })
  await peer.session.submit({ text: '只做一次', mode: 'send', callId: 'call-1', interrupt: false })

  assert.equal(peer.session.snapshot.pendingSteer, 1, 'a retried call is not a second message')
})

test('steerOnBusy: false keeps mid-turn messages out of the queue', async (t) => {
  const peer = createPeer({ config: { steerOnBusy: false } })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  await peer.session.submit({ text: '顺便跑一下测试', mode: 'send', interrupt: false })

  assert.equal(peer.session.snapshot.pendingSteer, 0)
  assert.deepEqual((await peer.session.handleToolCall('check_messages', {})).count, 0)
})

test('usage, tool activity and the plan are reported in the snapshot', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  await peer.agent.emitUsage({ used: 1200, size: 8000 })
  await peer.agent.emitToolCall({ toolCallId: 't1', title: 'read peer-session.mjs', kind: 'read', status: 'running' })
  await peer.agent.emitPlan([
    { content: '读代码', priority: 'high', status: 'completed' },
    { content: '写测试', priority: 'medium', status: 'in_progress' },
  ])

  await waitFor(() => peer.session.snapshot.usage?.used === 1200, { label: 'the usage update' })
  const snapshot = peer.session.snapshot
  assert.deepEqual(snapshot.usage, { used: 1200, size: 8000 })
  assert.equal(snapshot.lastTool, 'read peer-session.mjs')
  assert.equal(snapshot.toolCalls, 1)
  assert.deepEqual(snapshot.planTail, [
    { content: '读代码', status: 'completed' },
    { content: '写测试', status: 'in_progress' },
  ])
})

test('progress: "relay" forwards tool activity at most once per window', async (t) => {
  const peer = createPeer({ config: { progress: 'relay' } })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  await peer.agent.emitToolCall({ toolCallId: 't1', title: 'grep TODO', kind: 'search', status: 'running' })
  await waitFor(() => peer.parent.count('steer') === 1, { label: 'the progress relay' })
  assert.match(peer.parent.of('steer')[0].text, /grep TODO/)

  await peer.agent.emitToolCall({ toolCallId: 't1', title: 'grep TODO', status: 'completed' }, 'tool_call_update')
  await waitFor(() => peer.parent.count('steer') === 1, { label: 'the relay stays inside the window' })
  assert.equal(peer.parent.count('steer'), 1, 'the second report lands inside the same window')
})

test('a structured result rides beside the closing text', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  await peer.session.handleToolCall('submit_result', { structured: { passed: 3 } })
  await peer.agent.resolvePrompt({ text: '结论：都通过' })

  await waitFor(() => peer.parent.count('followup') === 1, { label: 'the settlement notice' })
  const [notice] = peer.parent.of('followup')
  assert.match(notice.text, /Structured result: \{"passed":3\}/)
  assert.match(notice.text, /结论：都通过/, 'the words are still there beside it')
})

test('a structured result must be an object', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())

  await assert.rejects(
    peer.session.handleToolCall('submit_result', { structured: [1, 2, 3] }),
    /must be a JSON object/,
  )
})

test('message_parent refuses a structured payload outright', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())

  await assert.rejects(
    peer.session.handleToolCall('message_parent', { text: 'x', structured: { k: 1 } }),
    /message_parent does not accept `structured`; use submit_result for machine-readable results/,
  )
})

test('a message the parent cannot hear fails the question instead of blocking it', async (t) => {
  const peer = createPeer({ config: { askTimeoutSeconds: 600 } })
  t.after(() => peer.dispose())
  peer.parent.steer = () => { throw new Error('the parent session is closed') }

  await assert.rejects(
    peer.session.handleToolCall('ask_parent', { question: '哪一个?', timeout_seconds: 600 }),
    /could not be reached/,
  )
  assert.equal(peer.session.snapshot.pendingAsk, null, 'nothing is left waiting on an answer')
})
