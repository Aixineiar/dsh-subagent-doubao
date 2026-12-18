// The session's own configuration: model, mode, arbitrary options, and images.
//
// A configured model the agent does not expose is recorded as a config mismatch instead of wedging
// the session: the session opens with what the agent does offer, and the configured name stays
// reported. The session mode is both readable and settable through `session/set_mode`. Generic
// configuration options are written by their own id, and images travel as their own content block;
// an agent that refuses images is told so before the turn starts.

import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { FakeAcpAgent } from '../support/fake-acp.mjs'
import { createPeer } from '../support/peer-fixture.mjs'

test('a configured model the agent does not expose is recorded, not fatal', async (t) => {
  const agent = new FakeAcpAgent({ configOptions: [], modes: null })
  const peer = createPeer({ agent, config: { model: 'deep-9' } })
  t.after(() => peer.dispose())

  const outcome = await peer.session.submit({ text: 'hi', waitSeconds: 60 })

  assert.equal(outcome.kind, 'finished', 'the session opens with what the agent does offer')
  assert.match(peer.session.snapshot.configMismatch, /exposes no model option/)
  assert.equal(peer.session.snapshot.model, 'deep-9', 'the configured name is still reported')

  // An explicit request is the caller's own doing, so it still fails loudly.
  await assert.rejects(
    peer.session.submit({ text: 'again', model: 'deep-9', waitSeconds: 60 }),
    /exposes no model option/,
  )
})

test('a session mode is chosen through session/set_mode', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  await peer.session.submit({ text: 'plan it', sessionMode: 'plan', waitSeconds: 60 })

  assert.deepEqual(agent.setModeCalls.at(-1), { sessionId: 'fake-session-1', modeId: 'plan' })
  assert.equal(peer.session.snapshot.sessionMode, 'plan')
  assert.match(peer.session.charterTextNow(), /会话模式：plan/)

  await assert.rejects(
    peer.session.submit({ text: 'again', sessionMode: 'nope', waitSeconds: 60 }),
    /sessionMode "nope" is not available; known modes: default, plan/,
  )
})

test('a generic configuration option is written by its own id', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  await peer.session.submit({ text: 'think harder', config: { effort: 'high' }, waitSeconds: 60 })

  assert.equal(agent.setConfigCalls.at(-1).configId, 'effort')
  assert.equal(agent.setConfigCalls.at(-1).value, 'high')
  assert.equal(peer.session.snapshot.effort, 'high', 'the snapshot follows the option it changed')

  await assert.rejects(
    peer.session.submit({ text: 'again', config: { nope: '1' }, waitSeconds: 60 }),
    /config "nope" is not available; known ids: model, effort/,
  )
})

test('an image is attached as its own content block', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-images-'))
  const image = join(dir, 'shot.png')
  writeFileSync(image, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  const peer = createPeer()
  t.after(async () => {
    await peer.dispose()
    rmSync(dir, { recursive: true, force: true })
  })

  await peer.session.submit({ text: '这张图说明了什么', images: [image], waitSeconds: 60 })

  const prompt = peer.agent.prompts.at(-1)
  assert.equal(prompt.images.length, 1, 'the image travels as an image block, not as text')
  assert.equal(prompt.images[0].mimeType, 'image/png')
  assert.ok(prompt.images[0].data.length > 0)
  assert.match(prompt.text, /这张图说明了什么/)
})

test('an agent that refuses images is told so before the turn starts', async (t) => {
  const agent = new FakeAcpAgent({ agentCapabilities: { promptCapabilities: { image: false } } })
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())
  const file = join(tmpdir(), `doubao-${randomUUID()}.png`)
  writeFileSync(file, Buffer.from([0x89]))
  t.after(() => rmSync(file, { force: true }))

  await assert.rejects(
    peer.session.submit({ text: 'look', images: [file], waitSeconds: 60 }),
    /did not advertise image prompt support/,
  )
  assert.equal(peer.agent.prompts.length, 0, 'no turn is started for a payload that cannot be sent')
  // Recorded, so `doubao_status` answers "why did images fail" before the next caller asks the hard way.
  assert.match(peer.session.snapshot.imagesUnavailable, /did not advertise image prompt support/)
})
