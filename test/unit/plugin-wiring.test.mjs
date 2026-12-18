// The plugin's wiring against the host: what it registers, what it refuses, and what it answers.
//
// `apply` is the only place the plugin meets a cordis context, so this drives it with a context that
// records instead of mounting: the tools it registers, the lifecycle listeners it installs, and the
// archive-admission answer it gives. The subprocess and timer seams are the same fakes the session
// tests use, so a turn really runs and the admission answer is the one the host would receive.

import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { apply, mcpEnv } from '../../src/index.mjs'
import { sessionKey } from '../../src/tools.mjs'
import { FakeAcpAgent } from '../support/fake-acp.mjs'
import { createFakeRuntime, fakeServiceChild, serviceCommandOf } from '../support/fake-runtime.mjs'
import { waitFor } from '../support/wait.mjs'

/** The agent every call in this file speaks for; its session id is what the session table keys on. */
const AGENT = { id: 'agent-1', session: { header: { id: 'session-1' } }, status: 'running' }

/**
 * Build a recording context with the services `apply` injects.
 * @param {FakeAcpAgent} agent - the fake child process owner.
 * @returns {object} the context, with its recordings and a `dispose`.
 */
function createContext (agent) {
  const runtime = createFakeRuntime(agent)
  const listeners = new Map()
  const tools = []
  const disposers = []
  const logs = []
  const errors = []
  const context = {
    logger: {
      info: (message) => logs.push(message),
      warn: (message) => logs.push(message),
      error: (message) => { logs.push(message); errors.push(message) },
      debug: () => {},
    },
    subprocess: { spawn: (spec) => runtime.spawn(spec) },
    timer: { timeout: (callback, delay) => runtime.timeout(callback, delay) },
    storageDomain: { open: async () => { throw new Error('no storage domain in this test') } },
    workingDirectory: { ensure: async () => process.cwd() },
    tools: { register: (definition) => { tools.push(definition); return () => {} } },
    systemPrompt: { getContextOrder: () => 0, context: () => () => {} },
    get: () => undefined,
    on: (event, listener) => {
      listeners.set(event, listener)
      return () => listeners.delete(event)
    },
    effect: (factory) => {
      disposers.push(factory())
      return () => {}
    },
    recordings: { listeners, tools, logs, errors },
    async dispose () {
      for (const dispose of disposers.reverse()) await dispose?.()
      runtime.clear()
    },
  }
  return context
}

/**
 * Build a recording context that carries a `subagents` service the way the host does.
 *
 * `via: 'get'` reproduces the real shape: the service sits in the store, and reading it as a property
 * throws because the plugin does not inject it. `via: 'property'` is the plain-object shape, where only
 * the property read can find it.
 * @param {FakeAcpAgent} agent - the fake child process owner.
 * @param {object} [options] - how the service is reachable and what registration does.
 * @param {'get'|'property'} [options.via] - which read finds the service.
 * @param {(provider: object) => (() => void)} [options.register] - `registerProvider` behaviour.
 * @returns {object} the context, with its recordings and a `dispose`.
 */
function createProviderContext (agent, options = {}) {
  const { via = 'get', register = () => () => {} } = options
  const context = createContext(agent)
  const subagents = { registerProvider: register }
  if (via === 'property') {
    context.subagents = subagents
    return context
  }
  context.get = (name) => (name === 'subagents' ? subagents : undefined)
  Object.defineProperty(context, 'subagents', {
    configurable: true,
    get () { throw new Error('cannot get property "subagents" without inject') },
  })
  return context
}

/**
 * Look one registered tool up by name.
 * @param {object} context - the recording context.
 * @param {string} name - the tool name.
 * @returns {object} the definition.
 */
function tool (context, name) {
  const found = context.recordings.tools.find(definition => definition.name === name)
  assert.ok(found !== undefined, `${name} is registered`)
  return found
}

/**
 * Call one registered tool the way the pipeline does.
 * @param {object} context - the recording context.
 * @param {string} name - the tool name.
 * @param {object} args - tool arguments.
 * @returns {Promise<object>} the canonical value.
 */
function call (context, name, args) {
  return tool(context, name).execute(args, { agent: AGENT, signal: new AbortController().signal })
}

test('the five tools are registered, and only the three that touch nothing shared may overlap', async (t) => {
  const context = createContext(new FakeAcpAgent())
  t.after(() => context.dispose())
  apply(context, {})

  assert.deepEqual(
    context.recordings.tools.map(definition => definition.name).sort(),
    ['doubao_interrupt', 'doubao_models', 'doubao_send', 'doubao_status', 'doubao_wait'],
  )
  // The host treats anything but an exact `true` as exclusive, and an opted-in call must not change
  // what the parent owns. `doubao_wait` stays exclusive on purpose: results commit in call order, so
  // a long wait would hold back every sibling's result even when their bodies already finished.
  assert.equal(tool(context, 'doubao_status').isConcurrencySafe({}), true)
  assert.equal(tool(context, 'doubao_interrupt').isConcurrencySafe({}), true)
  assert.equal(tool(context, 'doubao_models').isConcurrencySafe({}), true)
  assert.equal(tool(context, 'doubao_send').isConcurrencySafe, undefined)
  assert.equal(tool(context, 'doubao_wait').isConcurrencySafe, undefined)
})

test('status reports the live process count against the configured cap', async (t) => {
  const context = createContext(new FakeAcpAgent())
  t.after(() => context.dispose())
  apply(context, {})

  const empty = await call(context, 'doubao_status', {})
  assert.equal(empty.live, 0)
  assert.equal(empty.maxLiveSessions, 4)
  assert.match(tool(context, 'doubao_status').output.render({}, empty)[0].text, /live 0\/4/)

  await call(context, 'doubao_send', { message: 'hello', mode: 'send' })
  const running = await call(context, 'doubao_status', {})
  assert.equal(running.live, 1, 'an idle process still holds a slot')
  assert.match(tool(context, 'doubao_status').output.render({}, running)[0].text, /live 1\/4/)
})

test('a numeric setting that cannot mean anything fails activation', async (t) => {
  const context = createContext(new FakeAcpAgent())
  t.after(() => context.dispose())

  assert.throws(() => apply(context, { waitSeconds: 0 }), /config\.waitSeconds must be a number >= 1/)
  assert.throws(() => apply(context, { queueLimit: -1 }), /config\.queueLimit must be a number >= 1/)
  assert.throws(() => apply(context, { maxLiveSessions: Number.NaN }), /config\.maxLiveSessions/)
  // Zero says "never treat a repeated bridge call as a retry", which is a decision rather than a mistake.
  assert.doesNotThrow(() => apply(context, { bridgeDedupeSeconds: 0 }))
})

test('archiving a session that owns a running peer is refused', async (t) => {
  const agent = new FakeAcpAgent()
  agent.hold = true
  const context = createContext(agent)
  t.after(() => context.dispose())
  apply(context, {})

  await call(context, 'doubao_send', { message: 'hello', mode: 'send' })
  await waitFor(() => agent.held.length === 1, { label: 'the turn to start' })

  const admission = context.recordings.listeners.get('workspace/session-activity')
  assert.equal(typeof admission, 'function', 'the plugin answers the archive admission waterfall')
  let delegated = 0
  const answered = await admission({ sessionId: 'session-1' }, async () => {
    delegated += 1
    return [{ kind: 'turn' }]
  })

  assert.equal(delegated, 1, 'the waterfall is delegated exactly once')
  assert.equal(answered.length, 2)
  assert.deepEqual(answered[0], {
    kind: 'subagent',
    items: [{ id: 'session-1:default', label: 'doubao default' }],
  })
  assert.deepEqual(answered[1], { kind: 'turn' }, 'the other providers keep their place')
})

test('a session with nothing running is no reason to refuse an archive', async (t) => {
  const context = createContext(new FakeAcpAgent())
  t.after(() => context.dispose())
  apply(context, {})

  const admission = context.recordings.listeners.get('workspace/session-activity')
  const rest = [{ kind: 'turn' }]
  assert.deepEqual(await admission({ sessionId: 'session-1' }, async () => rest), rest)
  assert.deepEqual(await admission({ sessionId: 'nobody' }, async () => rest), rest)
})

test('the admission answer is always an array, whatever a downstream provider returned', async (t) => {
  const context = createContext(new FakeAcpAgent())
  t.after(() => context.dispose())
  apply(context, {})

  const admission = context.recordings.listeners.get('workspace/session-activity')
  // The registry reads `.length` on the collected answer, so a provider that returned nothing must not
  // turn an archive into a TypeError.
  assert.deepEqual(await admission({ sessionId: 'session-1' }, async () => undefined), [])
  assert.deepEqual(await admission({ sessionId: 'session-1' }), [])
})

test('a plugin told not to dispose with its parent does not block archiving', async (t) => {
  const agent = new FakeAcpAgent()
  agent.hold = true
  const context = createContext(agent)
  t.after(() => context.dispose())
  apply(context, { disposeWithParent: false })

  await call(context, 'doubao_send', { message: 'hello', mode: 'send' })
  await waitFor(() => agent.held.length === 1, { label: 'the turn to start' })

  const admission = context.recordings.listeners.get('workspace/session-activity')
  const rest = [{ kind: 'turn' }]
  // Nothing would stop the peer on archive, so reporting it would refuse an archive that can never
  // be cleared.
  assert.deepEqual(await admission({ sessionId: 'session-1' }, async () => rest), rest)
})

test('a message that cancelled a running turn says so', async (t) => {
  const agent = new FakeAcpAgent()
  agent.hold = true
  const context = createContext(agent)
  t.after(() => context.dispose())
  apply(context, {})

  await call(context, 'doubao_send', { message: 'first', mode: 'send' })
  await waitFor(() => agent.held.length === 1, { label: 'the turn to start' })

  const value = await call(context, 'doubao_send', { message: 'second', mode: 'send' })
  assert.equal(value.kind, 'accepted')
  assert.equal(value.interrupted, true, 'the caller is told the running turn was dropped')
  const rendered = tool(context, 'doubao_send').output.render({}, value)
  assert.match(rendered[0].text, /dropped the turn it was running/)
})

test('a message doubao already read mid-turn renders as nothing further to wait for', async (t) => {
  const context = createContext(new FakeAcpAgent())
  t.after(() => context.dispose())
  apply(context, {})

  const rendered = tool(context, 'doubao_send').output.render({}, {
    kind: 'delivered',
    session: 'default',
    sessionId: 'conversation-1',
  })
  assert.match(rendered[0].text, /already read this message mid-turn/)
  assert.match(rendered[0].text, /Session default · id conversation-1/)
})

test('the one-shot provider registers through the store when its property read would throw', async (t) => {
  const context = createProviderContext(new FakeAcpAgent())
  t.after(() => context.dispose())
  apply(context, { exposeProvider: true })

  const value = await call(context, 'doubao_status', {})
  assert.deepEqual(value.provider, { exposed: true, registered: true, reason: null })
  assert.equal(context.recordings.errors.length, 0, 'a registration that worked is not an error')
})

test('a subagents service reachable only as a property is still used', async (t) => {
  const context = createProviderContext(new FakeAcpAgent(), { via: 'property' })
  t.after(() => context.dispose())
  apply(context, { exposeProvider: true })

  const value = await call(context, 'doubao_status', {})
  assert.equal(value.provider.registered, true)
})

test('a refused registration is reported and logged, not swallowed', async (t) => {
  const context = createProviderContext(new FakeAcpAgent(), {
    register: () => { throw new Error('provider name is already taken') },
  })
  t.after(() => context.dispose())

  // Refusing to activate would take the four peer tools down with it, so the failure is reported instead.
  assert.doesNotThrow(() => apply(context, { exposeProvider: true }))

  const value = await call(context, 'doubao_status', {})
  assert.equal(value.provider.registered, false)
  assert.match(value.provider.reason, /already taken/)
  assert.ok(
    context.recordings.errors.some(line => /exposeProvider is on but the provider was not registered/.test(line)),
    'the reason reaches the error log, not only debug',
  )
  const text = tool(context, 'doubao_status').output.render({}, value)[0].text
  assert.match(text, /One-shot provider: NOT registered — provider name is already taken/)
})

test('a host without the subagents service still activates and says why the provider is missing', async (t) => {
  const context = createContext(new FakeAcpAgent())
  t.after(() => context.dispose())

  assert.doesNotThrow(() => apply(context, { exposeProvider: true }))

  const value = await call(context, 'doubao_status', {})
  assert.equal(value.provider.registered, false)
  assert.match(value.provider.reason, /no `subagents` service/)
})

test('a subagents service that mounts after the plugin is picked up', async (t) => {
  const context = createContext(new FakeAcpAgent())
  t.after(() => context.dispose())
  apply(context, { exposeProvider: true })

  assert.equal((await call(context, 'doubao_status', {})).provider.registered, false, 'nothing to register against yet')

  const subagents = { registerProvider: () => () => {} }
  context.get = (name) => (name === 'subagents' ? subagents : undefined)
  context.recordings.listeners.get('internal/service')('subagents')

  const value = await call(context, 'doubao_status', {})
  assert.equal(value.provider.registered, true, 'the late service is registered against')
  assert.equal(value.provider.reason, null, 'a successful registration clears the earlier reason')
})

test('the provider is off by default, and the status says so rather than staying silent', async (t) => {
  const context = createProviderContext(new FakeAcpAgent())
  t.after(() => context.dispose())
  apply(context, {})

  const value = await call(context, 'doubao_status', {})
  assert.deepEqual(value.provider, { exposed: false, registered: false, reason: null })
  assert.match(
    tool(context, 'doubao_status').output.render({}, value)[0].text,
    /One-shot provider: off/,
  )
})

test('closing a session drops its bridge token, and reopening mints a new one', async (t) => {
  const agent = new FakeAcpAgent()
  const context = createContext(agent)
  t.after(() => context.dispose())
  apply(context, {})

  await call(context, 'doubao_send', { message: 'hello', mode: 'send' })
  const key = sessionKey(AGENT, 'default')
  const bridge = context.recordings.bridge
  const tokens = context.recordings.tokens
  const sessions = context.recordings.sessions

  const before = [...bridge.sessionTokens.entries()].find(([, candidate]) => candidate === key)
  assert.ok(before !== undefined, 'the open session minted a token')
  const oldToken = before[0]

  await call(context, 'doubao_send', { message: 'bye', mode: 'close' })

  assert.equal(sessions.has(key), false, 'the closed session leaves the table')
  assert.equal(tokens.has(key), false, 'the plugin token row is gone')
  for (const [token, candidate] of bridge.sessionTokens) {
    assert.notEqual(candidate, key, `the bridge forgot the closed session token ${token}`)
  }

  await call(context, 'doubao_send', { message: 'again', mode: 'send' })
  assert.equal(sessions.has(key), true, 'reopening creates a fresh row')
  const after = [...bridge.sessionTokens.entries()].find(([, candidate]) => candidate === key)
  assert.ok(after !== undefined, 'the reopened session mints a token')
  assert.notEqual(after[0], oldToken, 'the reopened session does not reuse the old token')
})

test('agent disposal and session-stop both stop the peer process', async (t) => {
  const cases = [
    ['agent/disposed', { agent: AGENT }],
    ['workspace/session-stop', { sessionId: 'session-1' }],
  ]
  for (const [event, payload] of cases) {
    const agent = new FakeAcpAgent()
    agent.hold = true
    const context = createContext(agent)
    t.after(() => context.dispose())
    apply(context, {})

    await call(context, 'doubao_send', { message: 'hello', mode: 'send' })
    await waitFor(() => agent.held.length === 1, { label: 'the turn to start' })

    const listener = context.recordings.listeners.get(event)
    assert.equal(typeof listener, 'function', `${event} is subscribed`)
    listener(payload)

    await waitFor(() => agent.children[0].exited === true, { label: `the peer process after ${event}` })
    assert.equal(context.recordings.sessions.size, 0, 'the table is emptied')
  }
})

/**
 * Wrap a recording context in the guard a real cordis context applies to property reads.
 *
 * `ReflectService.handler.get` answers an own or inherited property, then a service it can reach, and
 * otherwise throws `cannot get property "<name>" without inject`. The plain-object contexts above
 * answer *every* property, which is exactly how a context that no host provides slipped past this
 * suite: `apply` read a `recordings` property that a real cordis context refuses. So the guard also
 * takes `recordings` off the object — leaving it only where a host could really put it, in the store
 * behind `ctx.get(name)` — while the recorder itself stays reachable to the test as `sink`.
 * @param {object} context - the recording context to guard.
 * @param {Map<string, unknown>} [store] - what `ctx.get(name)` answers, standing in for the service store.
 * @returns {{ctx: object, sink: object}} the guarded context and its recording sink.
 */
function cordisGuard (context, store = new Map()) {
  const sink = context.recordings
  delete context.recordings
  context.get = (name) => store.get(name)
  const ctx = new Proxy(context, {
    get (target, prop) {
      if (typeof prop === 'symbol' || String(prop).startsWith('_')) return Reflect.get(target, prop)
      if (Reflect.has(target, prop)) return Reflect.get(target, prop)
      if (store.has(prop)) return store.get(prop)
      throw new Error(`cannot get property "${prop}" without inject`)
    },
  })
  return { ctx, sink }
}

test('apply survives a context that refuses un-injected property reads', async (t) => {
  const { ctx, sink } = cordisGuard(createContext(new FakeAcpAgent()))
  t.after(() => ctx.dispose())

  assert.doesNotThrow(() => apply(ctx, {}), 'an un-injected service read must not fail activation')
  assert.deepEqual(
    sink.tools.map(definition => definition.name).sort(),
    ['doubao_interrupt', 'doubao_models', 'doubao_send', 'doubao_status', 'doubao_wait'],
    'activation got far enough to register every tool',
  )
  assert.equal(typeof sink.listeners.get('agent/disposed'), 'function')

  // The guard is real: `recordings` is not on this context, so the property read throws the very
  // error the plugin manager reported, and activation above only survived because the seam asks the
  // store first.
  assert.throws(() => ctx.recordings, /cannot get property "recordings" without inject/)
})

test('the recording seam is reached through the store when the property read is refused', async (t) => {
  const store = new Map()
  const sink = {}
  store.set('recordings', sink)
  const { ctx } = cordisGuard(createContext(new FakeAcpAgent()), store)
  t.after(() => ctx.dispose())

  assert.doesNotThrow(() => apply(ctx, {}))

  assert.ok(sink.bridge !== undefined, 'the bridge is handed to the recording sink')
  assert.ok(sink.sessions instanceof Map, 'the session table is handed to the recording sink')
  assert.ok(sink.tokens instanceof Map, 'the token table is handed to the recording sink')
  assert.equal(sink.sessions.size, 0, 'a context that has not run a turn has no sessions yet')
})

/**
 * A child that answers the handshake and then never answers `session/new`, so a start stays inside
 * the gate for as long as the test wants it to. Leaving closes the pipes, which is what rejects the
 * pending call and lets the gate release.
 * @returns {{handle: object, leave: () => void}} the handle and a way to let it go.
 */
function hangingChild () {
  const stdin = new PassThrough()
  const stdout = new PassThrough()
  const stderr = new PassThrough()
  for (const stream of [stdin, stdout, stderr]) stream.on('error', () => {})
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const leave = () => {
    stdout.end()
    stderr.end()
    resolveDone({ exitCode: 0, signal: null })
  }
  stdin.setEncoding('utf8')
  let buffer = ''
  stdin.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line === '') continue
      let frame
      try { frame = JSON.parse(line) } catch { continue }
      if (frame.method === 'initialize') {
        stdout.write(JSON.stringify({
          jsonrpc: '2.0',
          id: frame.id,
          result: { protocolVersion: 1, agentCapabilities: {} },
        }) + '\n')
      }
    }
  })
  return {
    leave,
    handle: {
      stdin,
      stdout,
      stderr,
      done,
      waitForExit: () => done.then(() => true, () => true),
      terminate: () => leave(),
    },
  }
}

test('the sessions, the model probe and the one-shot provider all start through one gate', async (t) => {
  /** @type {object[]} every child the plugin spawned, in order. */
  const children = []
  const listeners = new Map()
  const tools = []
  const disposers = []
  let registered
  const subagents = { registerProvider: (provider) => { registered = provider; return () => {} } }
  const context = {
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    subprocess: {
      spawn: (spec) => {
        // The shared-service query runs before the first child and is not part of the gate this test
        // measures, so it answers at once with a running service and never starts anything.
        if (serviceCommandOf(spec) !== undefined) {
          return fakeServiceChild({ code: 0, stdout: '服务任务状态：已开启（运行中）' })
        }
        const child = hangingChild()
        children.push(child)
        return child.handle
      },
    },
    // The handshake guard is left out on purpose: a child that never answers must keep the gate for
    // as long as this test needs it, and no timer may hold the runner afterwards.
    timer: {
      timeout: (callback, delay) => {
        if (delay >= 10_000) return () => {}
        const timer = setTimeout(callback, delay)
        return () => clearTimeout(timer)
      },
    },
    storageDomain: { open: async () => { throw new Error('no storage domain in this test') } },
    workingDirectory: { ensure: async () => process.cwd() },
    tools: { register: (definition) => { tools.push(definition); return () => {} } },
    systemPrompt: { getContextOrder: () => 0, context: () => () => {} },
    get: (name) => (name === 'subagents' ? subagents : undefined),
    on: (event, listener) => { listeners.set(event, listener); return () => listeners.delete(event) },
    effect: (factory) => { disposers.push(factory()); return () => {} },
  }
  const sink = { listeners, tools }
  const ctx = new Proxy(context, {
    get (target, prop) {
      if (typeof prop === 'symbol' || String(prop).startsWith('_')) return Reflect.get(target, prop)
      if (Reflect.has(target, prop)) return Reflect.get(target, prop)
      if (prop === 'recordings') return sink
      throw new Error(`cannot get property "${prop}" without inject`)
    },
  })
  t.after(async () => {
    for (const child of children) child.leave()
    for (const dispose of disposers.reverse()) await dispose?.()
  })
  apply(ctx, { exposeProvider: true })

  const tool = (name) => {
    const found = sink.tools.find(definition => definition.name === name)
    assert.ok(found !== undefined, `${name} is registered`)
    return found
  }
  // Nothing below replaces a gate: these are the plugin's own tool calls and the provider the host
  // was handed, started against children that never finish a handshake.
  const sent = tool('doubao_send').execute(
    { message: 'hello', mode: 'send' },
    { agent: AGENT, signal: new AbortController().signal },
  ).catch(() => {})
  await waitFor(() => children.length === 1, { label: 'the conversation start to spawn its child' })

  const probed = tool('doubao_models').execute(
    {},
    { agent: AGENT, signal: new AbortController().signal },
  ).catch(() => {})
  const run = await registered.start({
    prompt: 'one-shot',
    cwd: process.cwd(),
    signal: new AbortController().signal,
    parent: { name: 'lead' },
  })
  t.after(() => run.dispose().catch(() => {}))
  run.result.catch(() => {})
  // A start that ignores the gate would have spawned by now; both of these are waiting for the
  // conversation's start, which is still open.
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(children.length, 1, 'the probe and the one-shot run wait behind the conversation start')

  // The gate is released when the start in front of it fails, and exactly one queued start takes
  // the next turn: the other is still waiting behind it. Which of the two is next is not the point.
  children[0].leave()
  await waitFor(() => children.length === 2, { label: 'one queued start to take its turn' })
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.equal(children.length, 2, 'the last start is still waiting for the one in front of it')
  children[1].leave()
  await waitFor(() => children.length === 3, { label: 'the last queued start to take its turn' })
  assert.equal(children.length, 3, 'one child per start, and no start was dropped')
  // Each child has already left once by now; `leave` is idempotent, so the list is walked in place.
  for (const child of children) child.leave()
  await Promise.all([sent, probed])
})

test('mcpEnv forwards the scrubbed base plus the launcher entries only', () => {
  const entries = mcpEnv()
  assert.ok(Array.isArray(entries))
  for (const entry of entries) {
    assert.equal(typeof entry.name, 'string')
    assert.equal(typeof entry.value, 'string')
  }
  const byName = Object.fromEntries(entries.map(({ name, value }) => [name, value]))
  assert.equal(byName.ELECTRON_RUN_AS_NODE, '1')
  // No credential-shaped name and no DSH_* fact rides along implicitly.
  for (const name of Object.keys(byName)) {
    assert.doesNotMatch(name, /KEY|PASSWORD|SECRET|TOKEN/i)
    assert.equal(name.toUpperCase().startsWith('DSH_'), false)
  }
  // The Windows fallback survives when the parent has one.
  const fallback = process.env.SystemRoot ?? process.env.windir
  if (fallback !== undefined) assert.equal(byName.SystemRoot, fallback)
})
