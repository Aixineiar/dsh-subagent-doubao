// The optional one-shot provider: its shape, and one run.
//
// The provider is what lets a parent address doubao like any other subagent. Its contract is the host's
// `SubagentProvider`: a name, the capabilities it can honour, and a `start` that returns a run handle
// whose result never rejects. The last part is the one worth pinning: a failed attempt has to arrive as
// `stopReason: "error"` with a diagnostic, because the seam reads the promise as the outcome and has no
// second error channel.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createDoubaoProvider } from '../../src/provider.mjs'
import { FakeAcpAgent } from '../support/fake-acp.mjs'
import { createFakeRuntime } from '../support/fake-runtime.mjs'
import { FAKE_CWD, createConfig } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/**
 * Build a provider over the fake agent.
 * @param {FakeAcpAgent} agent - the fake agent.
 * @returns {{provider: object, runtime: object}} the provider and its runtime.
 */
function createProvider (agent) {
  const runtime = createFakeRuntime(agent)
  return { provider: createDoubaoProvider({ config: createConfig(), runtime }), runtime }
}

test('the provider advertises the out-of-process shape', () => {
  const { provider } = createProvider(new FakeAcpAgent())

  assert.equal(provider.name, 'doubao')
  assert.deepEqual(provider.capabilities, {
    agentOptions: false,
    agentPreset: false,
    outputSchema: false,
    depthLimit: false,
  }, 'another process cannot honour parent-enforced start features')
  // 0.3.0 lets a provider declare `continuable: true` instead of `prepareContinuable()`, and then the
  // subagent manager creates the child itself and never calls `start`. Doubao has no local Agent to
  // create, so this provider must stay on the external start path.
  assert.equal(provider.continuable, undefined, 'an external provider must not claim a local child')
  assert.equal(provider.inheritsParentContext, false)
  assert.equal(typeof provider.start, 'function')
})

test('one run returns the closing message and a completed stop reason', async (t) => {
  const agent = new FakeAcpAgent()
  agent.answerText = '摘要：三处改动'
  const { provider } = createProvider(agent)

  const controller = new AbortController()
  const run = await provider.start({
    prompt: [{ type: 'text', text: '总结这次改动' }],
    cwd: FAKE_CWD,
    signal: controller.signal,
    parent: { name: 'lead' },
  })
  t.after(() => run.dispose())

  assert.match(run.id, /^doubao-/)
  const result = await run.result
  assert.equal(result.stopReason, 'completed')
  // The seam reads `output` as content blocks and the settlement notice keeps the text blocks it finds,
  // so a string here would reach the parent as nothing at all.
  assert.deepEqual(result.output, [{ type: 'text', text: result.output[0].text }])
  assert.match(result.output[0].text, /摘要：三处改动/)
  // The charter travels with the run: it is the only place doubao learns who is driving it.
  assert.match(agent.prompts[0].text, /你的身份与协作方式/)
  // The prompt blocks are flattened into the one text turn ACP accepts.
  assert.match(agent.prompts[0].text, /总结这次改动/)
})

test('a prompt block that is not text is named rather than dropped silently', async (t) => {
  const agent = new FakeAcpAgent()
  const { provider } = createProvider(agent)

  const run = await provider.start({
    prompt: [{ type: 'text', text: '看这张图' }, { type: 'image', attachment: {} }],
    cwd: FAKE_CWD,
    signal: new AbortController().signal,
  })
  t.after(() => run.dispose())
  await run.result

  assert.match(agent.prompts[0].text, /看这张图/)
  assert.match(agent.prompts[0].text, /\[image content omitted\]/)
})

test('a cancelled run reports aborted, not a failure', async (t) => {
  const agent = new FakeAcpAgent()
  agent.hold = true
  const { provider } = createProvider(agent)

  const controller = new AbortController()
  const run = await provider.start({ prompt: '长任务', cwd: FAKE_CWD, signal: controller.signal })
  t.after(() => run.dispose())
  await waitFor(() => agent.held.length === 1, { label: 'the run to start' })

  controller.abort()
  const result = await run.result

  assert.equal(result.stopReason, 'aborted')
  assert.ok(agent.cancels.length >= 1, 'the child was asked to stop')
})

test('a run that cannot start reports error with its diagnostic', async (t) => {
  const agent = new FakeAcpAgent()
  agent.failHandshakeOn(0)
  const { provider } = createProvider(agent)

  const run = await provider.start({ prompt: 'x', cwd: FAKE_CWD, signal: new AbortController().signal })
  t.after(() => run.dispose())

  const result = await run.result
  assert.equal(result.stopReason, 'error')
  assert.match(result.diagnostic, /handshake refused/)
  assert.deepEqual(result.output, [], 'a run that produced no text reports no blocks')
})
