// What `doubao_models` reports, and where the list actually comes from.
//
// The catalog is not a plugin setting: doubao publishes it in the `session/new` answer (a top-level
// `models` object, with the model `configOptions` entry as the older shape). A caller with no live
// conversation therefore costs one temporary handshake, and a named conversation reports only the
// model that conversation is on.

import assert from 'node:assert/strict'
import test from 'node:test'
import { PassThrough } from 'node:stream'
import { catalogFromSessionFacts } from '../../src/models.mjs'
import { executeModels, modelsDefinition, sessionKey } from '../../src/tools.mjs'
import { FakeAcpAgent, flatSelect, groupedSelect } from '../support/fake-acp.mjs'
import { createConfig, createPeer } from '../support/peer-fixture.mjs'
import { createFakeRuntime } from '../support/fake-runtime.mjs'
import { waitFor } from '../support/wait.mjs'

/** The agent every call in this file speaks for. */
const AGENT = { id: 'agent-models', session: { header: { id: 'session-models' } }, status: 'running' }

/** One catalog exactly as the real ACP session answered it. */
const FACTS = {
  models: {
    currentModelId: 'person-qwen4-max',
    availableModels: [
      { modelId: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash' },
      { modelId: 'person-qwen4-max', name: 'Qwen 4 Max' },
    ],
  },
  configOptions: [
    {
      ...groupedSelect('model', 'model', [{ group: '主力', values: ['person-qwen4-max'] }], 'person-qwen4-max'),
      options: [
        {
          group: 'DeepSeek',
          name: 'DeepSeek',
          options: [{ value: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash' }],
        },
        { group: 'Qwen', name: 'Qwen', options: [{ value: 'person-qwen4-max', name: 'Qwen 4 Max' }] },
      ],
    },
    flatSelect('effort', 'thought_level', ['low', 'high', 'xhigh'], 'high'),
  ],
}

test('the catalog comes from models.availableModels, with the effort tiers from configOptions', () => {
  const catalog = catalogFromSessionFacts(FACTS)

  assert.equal(catalog.basis, 'models.availableModels')
  assert.equal(catalog.current, 'person-qwen4-max')
  assert.deepEqual(catalog.models.map(model => model.id), [
    'person-deepseek-v4-1-flash-261017',
    'person-qwen4-max',
  ])
  assert.deepEqual(catalog.models.map(model => model.name), ['DeepSeek V4.1 Flash', 'Qwen 4 Max'])
  assert.deepEqual(catalog.efforts.map(effort => effort.id), ['low', 'high', 'xhigh'])
})

test('a session that reports only configOptions still yields a usable list, grouped or flat', () => {
  const catalog = catalogFromSessionFacts({ configOptions: FACTS.configOptions })

  assert.equal(catalog.basis, 'configOptions.model')
  assert.equal(catalog.current, 'person-qwen4-max')
  assert.deepEqual(catalog.models.map(model => model.id), [
    'person-deepseek-v4-1-flash-261017',
    'person-qwen4-max',
  ])
})

test('a live conversation supplies the full list without starting a second process', async (t) => {
  const peer = createPeer({
    agent: new FakeAcpAgent({
      configOptions: [
        flatSelect('model', 'model', ['speed-1', 'deep-9'], 'deep-9'),
        flatSelect('effort', 'thought_level', ['low', 'high'], 'high'),
      ],
    }),
  })
  t.after(() => peer.dispose())
  await peer.session.submit({ text: 'hello', waitSeconds: 60 })

  const value = await executeModels({}, {
    sessions: new Map([[sessionKey(peer.parent, 'default'), peer.session]]),
    config: peer.config,
    runtime: peer.runtime,
    parentCwd: async () => process.cwd(),
    agent: peer.parent,
  })

  assert.equal(peer.agent.children.length, 1, 'the live session is reused')
  assert.match(value.source, /ACP session "default" · models\.availableModels/)
  assert.deepEqual(value.models.map(model => model.id), ['speed-1', 'deep-9'])
  assert.deepEqual(value.efforts.map(effort => effort.id), ['low', 'high'])
})

test('a named conversation reports only its current model', async (t) => {
  const peer = createPeer({
    agent: new FakeAcpAgent({
      configOptions: [flatSelect('model', 'model', ['speed-1', 'deep-9'], 'deep-9')],
    }),
  })
  t.after(() => peer.dispose())
  await peer.session.submit({ text: 'hello', waitSeconds: 60 })

  const value = await executeModels({ session: 'default' }, {
    sessions: new Map([[sessionKey(peer.parent, 'default'), peer.session]]),
    config: peer.config,
    runtime: peer.runtime,
    parentCwd: async () => process.cwd(),
    agent: peer.parent,
  })

  assert.deepEqual(value, {
    session: 'default',
    current: 'deep-9',
    currentName: 'deep-9',
    source: 'ACP session "default" · models.availableModels',
  })
  assert.equal(value.models, undefined, 'a named conversation does not dump the whole catalog')
})

/**
 * A stand-in table row for the slot-count branches. The models tool reads only `status` and
 * `modelFacts()` off a session there, so a real `PeerSession` is not needed to exercise the cap.
 * @param {'new'|'idle'|'running'|'asking'|'dead'} status - the row's state.
 * @param {object} facts - what `modelFacts()` reports.
 * @returns {object} the stand-in session.
 */
function fakeSession (status, facts) {
  return { name: 'default', status, modelFacts: () => ({ ...facts }) }
}

/**
 * A fake child that never answers `initialize`, so the probe stays parked in the handshake guard
 * until the test aborts it. The handle mirrors the runtime seam `AcpClient` drives teardown through,
 * and records which ladder steps were taken.
 * @returns {{handle: object, exited: () => boolean, calls: string[]}} the child and what happened to it.
 */
function hangingChild () {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  const calls = []
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  let exited = false

  stdin.on('finish', () => {
    calls.push('stdin.end')
    exited = true
    resolveDone({ exitCode: 0, signal: null })
  })

  return {
    calls,
    exited: () => exited,
    handle: {
      stdin,
      stdout,
      stderr,
      done,
      waitForExit: () => {
        calls.push('waitForExit')
        return done.then(() => true, () => true)
      },
      terminate: () => {
        calls.push('terminate')
        exited = true
        resolveDone({ exitCode: 1, signal: 'SIGTERM' })
      },
    },
  }
}

test('at the slot cap, the probe is refused without starting a temporary process', async () => {
  const agent = new FakeAcpAgent()
  const runtime = createFakeRuntime(agent)
  const busy = fakeSession('idle', { models: [], efforts: [], basis: 'none' })

  const value = await executeModels({}, {
    sessions: new Map([[sessionKey(AGENT, 'default'), busy]]),
    config: createConfig({ maxLiveSessions: 1 }),
    runtime,
    parentCwd: async () => process.cwd(),
    agent: AGENT,
  })

  assert.deepEqual(value.models, [])
  assert.match(value.error, /all 1\/1 parallel slots are in use/)
  assert.equal(agent.children.length, 0, 'no temporary probe process was started')
})

test('a dead session frees its slot, so it does not count against the cap', async () => {
  const agent = new FakeAcpAgent()
  const runtime = createFakeRuntime(agent)
  const dead = fakeSession('dead', { models: [], efforts: [], basis: 'none' })

  const value = await executeModels({}, {
    sessions: new Map([[sessionKey(AGENT, 'default'), dead]]),
    config: createConfig({ maxLiveSessions: 1 }),
    runtime,
    parentCwd: async () => process.cwd(),
    agent: AGENT,
  })

  assert.equal(agent.children.length, 1, 'one temporary probe process was started')
  assert.equal(agent.children[0].exited, true, 'the temporary probe was stopped')
  assert.doesNotMatch(value.error ?? '', /slots are in use/)
  assert.deepEqual(value.models.map(model => model.id), ['speed-1', 'deep-9'])
})

test('with no live conversation, one temporary session reads the catalog and is stopped', async () => {
  const agent = new FakeAcpAgent()
  const runtime = createFakeRuntime(agent)
  const value = await executeModels({}, {
    sessions: new Map(),
    config: createConfig(),
    runtime,
    parentCwd: async () => process.cwd(),
    agent: AGENT,
  })

  assert.equal(agent.children.length, 1, 'one temporary child')
  assert.equal(agent.children[0].exited, true, 'the temporary child was stopped')
  assert.match(value.source, /ACP session\/new \(temporary session\) · models\.availableModels/)
  assert.deepEqual(value.models.map(model => model.id), ['speed-1', 'deep-9'])
  assert.deepEqual(value.efforts.map(effort => effort.id), ['low', 'high'])
})

test('a temporary probe that fails reports the reason instead of inventing ids', async () => {
  const agent = new FakeAcpAgent().failHandshakeOn(0)
  const runtime = createFakeRuntime(agent)
  const value = await executeModels({}, {
    sessions: new Map(),
    config: createConfig(),
    runtime,
    parentCwd: async () => process.cwd(),
    agent: AGENT,
  })

  assert.deepEqual(value.models, [])
  assert.match(value.error, /handshake refused/)
  assert.match(value.source, /temporary session/)
})

test('an aborted temporary probe reaps its child instead of waiting out the guards', async () => {
  const child = hangingChild()
  let spawned = false
  const runtime = {
    spawn: () => {
      spawned = true
      return child.handle
    },
    timeout: (callback, delay) => {
      const timer = setTimeout(callback, delay)
      return () => clearTimeout(timer)
    },
  }
  const controller = new AbortController()

  const pending = executeModels({}, {
    sessions: new Map(),
    config: createConfig(),
    runtime,
    parentCwd: async () => process.cwd(),
    agent: AGENT,
    signal: controller.signal,
  })
  await waitFor(() => spawned, { label: 'the probe child to spawn' })

  controller.abort()
  const value = await pending

  // The abort runs the same ladder as dispose: close stdin, then wait on the exit. The child has to
  // be gone within seconds, not after the 60s handshake guard or the 120s session guard.
  await waitFor(() => child.exited(), { label: 'the probe child to exit after abort' })
  assert.ok(
    child.calls.includes('stdin.end') || child.calls.includes('terminate'),
    'the abort tore the child down through the dispose ladder',
  )
  assert.deepEqual(value.models, [])
  assert.match(value.error, /aborted/i)
})

test('a session that reports no model list is explained, not rendered as an empty catalog', async () => {
  const agent = new FakeAcpAgent({ configOptions: [], models: null })
  const runtime = createFakeRuntime(agent)
  const value = await executeModels({}, {
    sessions: new Map(),
    config: createConfig(),
    runtime,
    parentCwd: async () => process.cwd(),
    agent: AGENT,
  })

  assert.deepEqual(value.models, [])
  assert.match(value.error, /without a model list/)
})

test('a named conversation that does not exist is refused, not created', async () => {
  await assert.rejects(
    executeModels({ session: 'ghost' }, {
      sessions: new Map(),
      config: createConfig(),
      runtime: createFakeRuntime(new FakeAcpAgent()),
      parentCwd: async () => process.cwd(),
      agent: AGENT,
    }),
    /no conversation named "ghost"/,
  )
})

test('the rendered list leads with the id a call has to pass unchanged', () => {
  const text = modelsDefinition({}).output.render({}, {
    source: 'ACP session/new (temporary session) · models.availableModels',
    models: [{ id: 'person-deepseek-v4-1-flash-261017', name: 'DeepSeek V4.1 Flash' }],
    efforts: [{ id: 'high', name: 'High' }],
  })[0].text

  assert.match(text, /person-deepseek-v4-1-flash-261017 — DeepSeek V4\.1 Flash/)
  assert.match(text, /Reasoning efforts: high \(High\)/)
  assert.match(text, /pass an id unchanged/)
})
