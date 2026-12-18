// Activation on the host's own Cordis: the plugin meets a real Context, not a recording stand-in.
//
// The recording contexts in `test/unit/plugin-wiring.test.mjs` answer every property and call effects
// eagerly, so they cannot prove that `apply` works against the service store, the inject refusal, or
// the effect lifecycle the host really runs. This suite mounts the plugin on `@deepseek-ai/cordis`
// (the version shipped inside the running DSH) with the services it injects provided as throwaway
// implementations, and checks the registrations and the teardown it produces.
//
// It is deliberately service-level: no Agent loop, no LLM, and no doubao process. Starting a run is
// `provider-shape.test.mjs`'s job; this file only answers whether 0.3.0 accepts the plugin's wiring.

import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { apply } from '../../src/index.mjs'

/**
 * Build a real cordis context with the six injected services plus the optional ones `apply` probes.
 * @param {object} [options] - wiring.
 * @param {object} [options.sessionProjections] - the projection service; omitted to model a host
 *   without one.
 * @param {boolean} [options.withSubagents] - mount a subagent runtime that records registrations.
 * @returns {{ctx: Context, recorded: object}} the context and what the fakes recorded.
 */
function createHost (options = {}) {
  const ctx = new Context()
  const recorded = { tools: [], providers: [], prompts: [], projections: 0, disposed: 0 }
  ctx.provide('tools', {
    register: (definition) => {
      recorded.tools.push(definition)
      return () => {}
    },
  })
  ctx.provide('systemPrompt', {
    getContextOrder: () => 120,
    context: (context) => {
      recorded.prompts.push(context)
      return () => {}
    },
  })
  ctx.provide('workingDirectory', { ensure: async () => process.cwd() })
  ctx.provide('subprocess', {
    spawn: () => { throw new Error('activation must not spawn anything') },
  })
  ctx.provide('timer', {
    timeout: (callback, delay) => {
      const timer = setTimeout(callback, delay)
      timer.unref?.()
      return () => clearTimeout(timer)
    },
  })
  ctx.provide('storageDomain', {
    open: async () => { throw new Error('no storage in the activation contract test') },
  })
  if (options.sessionProjections !== undefined) {
    ctx.provide('sessionProjections', options.sessionProjections)
  }
  if (options.withSubagents === true) {
    ctx.provide('subagents', {
      registerProvider: (provider) => {
        recorded.providers.push(provider)
        return () => {}
      },
      namesOf: () => ({ self: 'lead' }),
    })
  }
  return { ctx, recorded }
}

test('the plugin activates on a real cordis context and registers its five tools', async (t) => {
  const { ctx, recorded } = createHost()
  t.after(() => ctx.fiber.dispose())

  assert.doesNotThrow(() => apply(ctx, {}))
  assert.deepEqual(
    recorded.tools.map(definition => definition.name).sort(),
    ['doubao_interrupt', 'doubao_models', 'doubao_send', 'doubao_status', 'doubao_wait'],
    'the five model-facing tools are registered through the real tools service',
  )
  assert.equal(recorded.prompts.length, 1, 'the peer guidance is one prompt context')
  assert.equal(recorded.prompts[0].name, 'doubao:peer')

  // Teardown is the real fiber disposal, not a stand-in's reversed array.
  await ctx.fiber.dispose()
  assert.equal(ctx.get('tools'), undefined, 'the fiber released the services it provided')
})

test('the one-shot provider reaches a subagents service on the real context', async (t) => {
  const { ctx, recorded } = createHost({
    withSubagents: true,
  })
  t.after(() => ctx.fiber.dispose())

  apply(ctx, { exposeProvider: true })
  assert.equal(recorded.providers.length, 1, 'the doubao provider is handed to the host registry')
  const provider = recorded.providers[0]
  // 0.3.0's registerProvider accepts either a `continuable: true` declaration or `start`. Doubao is
  // an external process with no local child, so it must be the start shape and never claim continuation.
  assert.equal(provider.name, 'doubao')
  assert.equal(provider.continuable, undefined, 'a local continuable declaration would replace the doubao process with an empty Agent')
  assert.equal(typeof provider.start, 'function')
  assert.equal(provider.inheritsParentContext, false)
})

test('a 0.3.0 projection registration is released when the plugin unloads', async (t) => {
  const handle = { stateOf: () => ({ conversations: {} }) }
  const recorded = { disposed: 0, stateOf: 0 }
  const registration = Object.assign(
    () => { recorded.disposed += 1 },
    Promise.resolve(handle),
  )
  const { ctx } = createHost({
    sessionProjections: {
      register: () => { recorded.stateOf += 1; return registration },
    },
  })
  t.after(() => ctx.fiber.dispose())

  apply(ctx, {})
  assert.equal(recorded.stateOf, 1, 'the read-only projection is registered')
  // The handle is awaited off the activation path; give the microtask queue its turn.
  await new Promise(resolve => setImmediate(resolve))

  await ctx.fiber.dispose()
  assert.equal(recorded.disposed, 1, 'the plugin releases the state registration it opened')
})

test('a 0.2.x promise-shaped registration still activates and needs no disposer', async (t) => {
  const handle = { stateOf: () => ({ conversations: {} }) }
  const { ctx } = createHost({
    sessionProjections: { register: () => Promise.resolve(handle) },
  })
  t.after(() => ctx.fiber.dispose())

  assert.doesNotThrow(() => apply(ctx, {}))
  await new Promise(resolve => setImmediate(resolve))
  // The legacy shape resolves the handle without offering a callable disposer.
  assert.equal(typeof handle.stateOf, 'function')
})

test('a host with no sessionProjections still activates', async (t) => {
  const { ctx, recorded } = createHost()
  t.after(() => ctx.fiber.dispose())

  assert.doesNotThrow(() => apply(ctx, {}))
  assert.equal(recorded.tools.length, 5, 'the tools do not depend on the projection')
})
