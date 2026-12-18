// What `mode: "await"` does while a turn is already on the wire.
//
// `await` means "do not interrupt, wait for this message's own turn". Two consequences follow from the
// implementation, and both are pinned here because documentation once claimed otherwise:
//
//   - The message is queued behind the running turn and is NOT copied into the mid-turn
//     `check_messages` queue, so the peer cannot read it early. Only `mode: "send"` gets that copy.
//   - The call blocks until the turn that carries the message ends; it does not return early.
//
// The last test pins why no call can ever return `delivered`: the mid-turn copy is minted only for a
// `send` item, and a `send` item never carries a waiter, so reading it mid-turn settles nobody.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('an await message is not readable mid-turn, runs as its own turn, and the call waits for it', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  let settled = false
  const pending = peer.session.submit({ text: '补充指令', mode: 'await', interrupt: false })
    .then((outcome) => { settled = true; return outcome })

  await waitFor(() => peer.session.snapshot.queued === 1, { label: 'the message to be queued' })
  assert.equal(peer.session.snapshot.pendingSteer, 0, 'await does not copy the message into the mid-turn queue')
  assert.deepEqual(
    await peer.session.handleToolCall('check_messages', {}),
    { messages: [], count: 0 },
    'the peer sees nothing until the message becomes its own turn',
  )
  assert.equal(settled, false, 'the call is still waiting')

  await peer.agent.resolvePrompt({ text: '第一轮结束' })
  await waitFor(() => peer.agent.prompts.length === 2, { label: 'the queued message to become its own turn' })
  assert.equal(settled, false, 'the call waits for the turn that carries it, not for the one before it')

  await peer.agent.resolvePrompt({ text: '第二轮结论' })
  const outcome = await pending
  assert.equal(outcome.kind, 'finished', 'an await item is never settled as already delivered')
  assert.match(outcome.text, /第二轮结论/)
  assert.equal(peer.agent.prompts.length, 2, 'the message ran exactly once')
})

test('a mid-turn read settles nobody: only a send item carries the copy, and it carries no waiter', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.agent.hold = true

  await peer.session.submit({ text: 'work', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the turn to start' })

  const accepted = await peer.session.submit({ text: '顺便跑一下测试', mode: 'send', interrupt: false })
  assert.equal(accepted.kind, 'accepted')
  assert.equal(accepted.queued, true)

  const item = peer.session.queue[0]
  assert.notEqual(item.steerId, undefined, 'a send item is the only kind that carries a mid-turn copy')
  assert.equal(item.waiters.length, 0, 'and it carries no waiter, so a mid-turn read has nobody to settle')

  const read = await peer.session.handleToolCall('check_messages', {})
  assert.equal(read.count, 1)
  assert.equal(item.deliveredAsSteer, true, 'the queued copy is marked so it cannot run a second time')

  await peer.agent.resolvePrompt({ text: 'done' })
  await waitFor(() => peer.session.queue.length === 0, { label: 'the delivered copy to be dropped' })
  assert.equal(peer.agent.prompts.length, 1, 'the message ran once, not twice')
})
