// How an answer reaches a blocked question, and how a grouped option list is read.
//
// A question doubao is blocked on must not turn `mode: "send"` into a wait: the answer is delivery,
// so the call returns as soon as the answer is handed over. A question whose turn or process died
// while it was pending has no reader, so the next message must clear it and take the normal restart
// path instead of vanishing into it. And an option list that ACP sends grouped — groups holding
// options, no `value` at the group level — must still resolve to its real values.

import assert from 'node:assert/strict'
import test from 'node:test'
import { FakeAcpAgent, flatSelect, groupedSelect } from '../support/fake-acp.mjs'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('mode "send" answers a pending question without waiting for the turn', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true

  const turn = peer.session.submit({ text: 'ask me something', waitSeconds: 60 })
  await waitFor(() => peer.agent.prompts.length === 1 && peer.session.snapshot.state === 'running', {
    label: 'the turn to start',
  })
  const asked = peer.session.handleToolCall('ask_parent', { question: 'which number?', timeout_seconds: 900 })
  await waitFor(() => peer.session.snapshot.pendingAsk === 'which number?', { label: 'the question to be pending' })
  assert.equal((await turn).kind, 'asked', 'the caller waiting on the turn reads the question')

  const answer = await peer.session.submit({ text: '88', mode: 'send' })

  assert.equal(answer.kind, 'accepted')
  // A send that answers a pending question is delivery: it must not attach a waiter to the active
  // turn the way an awaited call would, so no caller hangs off the running turn waiting on it.
  assert.equal(peer.session.liveWaiter(), undefined, 'no waiter hangs off the active turn')
  assert.deepEqual(await asked, { answer: '88', timed_out: false })
  assert.equal(peer.session.snapshot.pendingAsk, null, 'the question is answered, not still pending')
  assert.equal(peer.agent.prompts.length, 1, 'the answer is not sent as an extra turn')
  assert.equal(peer.session.snapshot.state, 'running', 'the turn doubao was in carries on')
})

test('a pending question with no live client restarts the process instead of swallowing the message', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())

  peer.agent.answerText = 'first answer'
  const first = await peer.session.submit({ text: 'first', waitSeconds: 60 })
  assert.equal(first.kind, 'finished')

  peer.agent.answerText = ''
  peer.agent.hold = true
  const running = peer.session.submit({ text: 'working', waitSeconds: 60 })
  await waitFor(() => peer.agent.prompts.length === 2 && peer.session.snapshot.state === 'running', {
    label: 'the second turn to start',
  })
  const asked = peer.session.handleToolCall('ask_parent', { question: 'still there?', timeout_seconds: 900 })
  await waitFor(() => peer.session.snapshot.pendingAsk === 'still there?', { label: 'the question to be pending' })
  assert.equal((await running).kind, 'asked', 'the blocked caller reads the question as the turn result')

  peer.agent.crash()
  await waitFor(() => peer.session.client === undefined, { label: 'the crashed process to be forgotten' })
  assert.equal(peer.agent.children.length, 1)
  // 提问随进程一起释放：没有进程还会回答它，留在 `pendingAsk` 里的只是一条会一直显示为
  // "waiting for" 的僵尸问题，而 `ask_parent` 的等待方要等自己的预算耗尽才放手。
  assert.equal(peer.session.snapshot.pendingAsk, null, 'the question is released with the process that asked it')
  // The caller spent its waiter on the question, so nobody is listening when the process dies and the
  // ending reaches the session exactly once (the crash-reporting cases pin that count).
  const crashNotices = peer.parent.of('followup').filter(delivery => /doubao exited \(code 1\)/.test(delivery.text))
  assert.equal(crashNotices.length, 1, 'the parent is told the process died, once')

  peer.agent.hold = false
  peer.agent.answerText = 'restarted and answered'
  const restarted = await peer.session.submit({ text: 'after the crash', waitSeconds: 60 })

  assert.equal(peer.agent.children.length, 2, 'the message must start a new process, not be dropped')
  assert.equal(restarted.kind, 'finished')
  assert.equal(restarted.text, 'restarted and answered')
  assert.match(peer.agent.prompts.at(-1).text, /after the crash/)
  assert.deepEqual(await asked, { answer: null, timed_out: true }, 'the stale question is released, not left hanging')
})

test('a question whose turn already ended is released instead of swallowing the answer', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.answerText = 'done'

  await peer.session.submit({ text: 'go', waitSeconds: 60 })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the turn to settle' })
  // The question is raised with no turn to carry it: `ask_parent` sets `pendingAsk` and, because no
  // waiter is listening, delivers the question as a steer instead of blocking a caller on it.
  const asked = peer.session.handleToolCall('ask_parent', { question: 'late question', timeout_seconds: 900 })
  await waitFor(() => peer.session.snapshot.pendingAsk === 'late question', { label: 'the question to be pending' })
  assert.equal(peer.parent.count('steer'), 1, 'the parent reads the question as a message')

  const next = await peer.session.submit({ text: 'an answer nobody asked for', waitSeconds: 60 })

  assert.deepEqual(await asked, { answer: null, timed_out: true }, 'no turn was left to read that answer')
  assert.equal(peer.session.snapshot.pendingAsk, null)
  assert.equal(next.kind, 'finished', 'the message becomes a turn of its own')
  assert.equal(next.text, 'done')
  assert.equal(peer.agent.prompts.length, 2, 'the answer is not sent as a reply to the dead question')
})

test('a grouped option list resolves a real value and names the known ones when it cannot', async (t) => {
  const agent = new FakeAcpAgent({
    configOptions: [
      groupedSelect('model', 'model', [
        { group: 'fast', values: ['speed-1', 'speed-2'] },
        { group: 'deep', values: ['deep-9'] },
      ], 'speed-1'),
      flatSelect('effort', 'thought_level', ['low', 'high'], 'low'),
    ],
  })
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  const switched = await peer.session.submit({ text: 'think hard', model: 'deep-9', waitSeconds: 60 })

  assert.equal(switched.kind, 'finished')
  assert.equal(peer.session.snapshot.model, 'deep-9')
  assert.deepEqual(agent.setConfigCalls.at(-1), {
    sessionId: 'fake-session-1',
    configId: 'model',
    value: 'deep-9',
  })

  await assert.rejects(
    peer.session.submit({ text: 'think harder', model: 'nope-1', waitSeconds: 60 }),
    (error) => {
      assert.match(error.message, /model "nope-1" is not available/)
      for (const value of ['speed-1', 'speed-2', 'deep-9']) {
        assert.match(error.message, new RegExp(value), `the message must list ${value}, which sits inside a group`)
      }
      return true
    },
  )
  assert.equal(peer.agent.prompts.length, 1, 'a rejected option must not start a turn')
  assert.equal(peer.session.snapshot.model, 'deep-9', 'the rejected value must not be recorded')
})
