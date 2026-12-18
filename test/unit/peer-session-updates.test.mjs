// doubao may change its own model or session mode mid-conversation.
//
// ACP reports both as `session/update` notifications. Without a branch for them the peer keeps
// reporting the values the session opened with, so `doubao_status` and the charter's "current model"
// line drift from what the agent is actually running.

import assert from 'node:assert/strict'
import test from 'node:test'
import { flatSelect } from '../support/fake-acp.mjs'
import { createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('a config_option_update notification moves snapshot.model and snapshot.effort', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  await peer.session.submit({ text: 'hello', waitSeconds: 60 })
  assert.equal(peer.session.snapshot.model, 'speed-1')
  assert.equal(peer.session.snapshot.effort, 'low')

  await peer.agent.emitConfigUpdate([
    flatSelect('model', 'model', ['speed-1', 'deep-9'], 'deep-9'),
    flatSelect('effort', 'thought_level', ['low', 'high'], 'high'),
  ])
  await waitFor(() => peer.session.snapshot.model === 'deep-9', { label: 'the model to follow the notification' })

  assert.equal(peer.session.snapshot.model, 'deep-9')
  assert.equal(peer.session.snapshot.effort, 'high')
  assert.match(peer.session.charterTextNow(), /deep-9/, 'the charter quotes the live model')
  assert.match(peer.session.charterTextNow(), /high/, 'the charter quotes the live effort')
})

test('a current_mode_update notification moves snapshot.sessionMode', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  await peer.session.submit({ text: 'hello', waitSeconds: 60 })
  assert.equal(peer.session.snapshot.sessionMode, 'default')

  await peer.agent.emitModeUpdate('plan')
  await waitFor(() => peer.session.snapshot.sessionMode === 'plan', { label: 'the mode to follow the notification' })

  assert.equal(peer.session.snapshot.sessionMode, 'plan')
  assert.match(peer.session.charterTextNow(), /会话模式：plan/)
})
