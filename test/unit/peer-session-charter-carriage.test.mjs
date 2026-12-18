// Which turn carries the charter, and when it stops being sent.
//
// ACP has no system-prompt channel, so the charter is the first text block of the first prompt. Two
// things about that are load-bearing: a turn the agent rejected as `session_busy` was never seen, so
// its retry has to carry the same text; and once a turn has been accepted, later turns must not repeat
// the charter, or the conversation reads it as a fresh instruction every time.
//
// The two cases are one behavioural pair, so a fix that keeps the charter on retries cannot pass by
// sending it on every turn.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/** The heading the charter opens with. */
const CHARTER_HEADING = '# 你的身份与协作方式'

test('a turn rejected as busy is retried with the charter still attached', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.queueBusy(2)
  peer.agent.answerText = 'done'

  const outcome = await peer.session.submit({ text: '第一轮任务', waitSeconds: 60 })

  assert.equal(outcome.kind, 'finished')
  assert.equal(peer.agent.prompts.length, 3, 'two rejections, then the attempt that ran')
  for (const [index, prompt] of peer.agent.prompts.entries()) {
    assert.match(
      prompt.text,
      new RegExp(CHARTER_HEADING),
      `attempt ${index + 1} must carry the charter: a busy rejection means doubao never read it`,
    )
    assert.match(prompt.text, /第一轮任务/, `attempt ${index + 1} must still carry the message`)
  }
  assert.equal(peer.session.charterPending, false, 'the charter is spent once a turn was accepted')
})

test('the turn after the first carries no charter', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.answerText = 'ok'

  await peer.session.submit({ text: '第一轮任务', waitSeconds: 60 })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the first turn' })
  await peer.session.submit({ text: '第二轮任务', waitSeconds: 60 })

  const second = peer.agent.prompts.at(-1).text
  assert.doesNotMatch(second, new RegExp(CHARTER_HEADING), 'the charter belongs to the first turn only')
  assert.equal(second, '第二轮任务', 'a later turn is sent as written')
})

test('a charter that never reached doubao is still sent on the next message', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  // Every attempt is rejected, so the turn gives up without doubao ever reading the charter.
  peer.agent.queueBusy(6)

  const failed = await peer.session.submit({ text: '第一轮任务', waitSeconds: 60 })
  assert.equal(failed.kind, 'error')

  peer.agent.answerText = 'now it works'
  const second = await peer.session.submit({ text: '第二轮任务', waitSeconds: 60 })

  assert.equal(second.kind, 'finished')
  assert.match(peer.agent.prompts.at(-1).text, new RegExp(CHARTER_HEADING), 'the next turn opens the conversation')
})
