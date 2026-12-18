// The shared-service check that runs before any ACP child.
//
// The check exists because of one shape of failure: the first ACP child hosts a `--type=service`
// process of its own, so closing that conversation reaps the service and every other ACP child ends
// with exit code 3. The tests below fix three things about the fix itself:
//
//   - It has to run before the spawn, not after it. A child that starts first may already have become
//     the host by the time the answer arrives, so the order is asserted from one recorded call list.
//   - It has to run once. Four conversations opening together may cost one status query and, at most,
//     one start; a second query per conversation would turn every dispatch into two more processes.
//   - It has to fail loudly. A status this build cannot read, a command that exits non-zero, and a
//     command that never answers all stop the start with doubao's own words quoted, because a silent
//     pass is what let the closing cascade through unnoticed.

import assert from 'node:assert/strict'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { apply } from '../../src/index.mjs'
import { probeModelCatalog } from '../../src/models.mjs'
import { createDoubaoProvider } from '../../src/provider.mjs'
import { createServiceSupervisor, parseServiceState, saysAlreadyRunning } from '../../src/service.mjs'
import { FakeAcpAgent } from '../support/fake-acp.mjs'
import { createConfig, createPeer, FAKE_CWD } from '../support/peer-fixture.mjs'
import { createFakeRuntime } from '../support/fake-runtime.mjs'
import { waitFor } from '../support/wait.mjs'

/** The calling agent the plugin-level tests pretend to be. */
const AGENT = { id: 'agent-1', session: { header: { id: 'session-1' } }, status: 'running' }

/** What a status query answers when the detached service is up. */
const RUNNING_TEXT = '服务任务状态：已开启（运行中）\n服务任务进程号：3512\n服务任务运行时长：0 小时 0 分 8 秒\n'

/** What a status query answers when no service task was ever started. */
const STOPPED_TEXT = '服务任务状态：未开启\n没有通过 --service-start 启动的服务任务。\n交互界面仍可能使用共享后台及 dispatch。\n'

/**
 * The config one supervisor is built with: the plugin defaults, overridable per test.
 * @param {object} [overrides] - fields to replace.
 * @returns {object} the config.
 */
function serviceConfig (overrides = {}) {
  return createConfig({
    serviceCheck: true,
    serviceStatusTimeoutMs: 10_000,
    serviceStartTimeoutMs: 30_000,
    ...overrides,
  })
}

/**
 * Build the runtime and the supervisor the way the plugin wires them.
 * @param {object} [options] - wiring.
 * @param {object} [options.service] - the plans the service commands answer with.
 * @param {object} [options.config] - config overrides.
 * @param {number} [options.timeScale] - delay compression; the timeouts are scaled with it.
 * @returns {{agent: FakeAcpAgent, runtime: object, config: object, logs: string[], supervisor: object}}
 *   everything the assertions read.
 */
function createSupervisor (options = {}) {
  const agent = options.agent ?? new FakeAcpAgent()
  const runtime = createFakeRuntime(agent, { timeScale: options.timeScale ?? 0.001, service: options.service })
  const config = serviceConfig(options.config)
  /** @type {string[]} what the supervisor logged. */
  const logs = []
  const supervisor = createServiceSupervisor({ config, runtime, onLog: (message) => logs.push(message) })
  return { agent, runtime, config, logs, supervisor }
}

test('the status text is read in both languages, and anything else is unknown', () => {
  const cases = [
    [STOPPED_TEXT, 'stopped'],
    [RUNNING_TEXT, 'running'],
    ['service task: not running', 'stopped'],
    ['service task: not started', 'stopped'],
    ['Service task stopped.', 'stopped'],
    ['service task: running (pid 3512)', 'running'],
    ['service task started at 10:00', 'running'],
    ['', 'unknown'],
    ['doubao: unrecognised flag --service-status', 'unknown'],
  ]
  for (const [text, expected] of cases) {
    assert.equal(parseServiceState(text), expected, `status ${JSON.stringify(text)}`)
  }
})

test('only a conflict answer counts as "somebody else started it"', () => {
  assert.equal(saysAlreadyRunning('conflict: 服务任务已在运行。请先停止现有进程，再重试。'), true)
  assert.equal(saysAlreadyRunning('conflict: the service task is already running'), true)
  assert.equal(saysAlreadyRunning('service task is already running'), true)
  assert.equal(saysAlreadyRunning('exited with code 7'), false)
  assert.equal(saysAlreadyRunning(''), false)
})

test('a service that is already running is used without starting a second one', async () => {
  const { runtime, supervisor, agent } = createSupervisor({ service: { status: { code: 0, stdout: RUNNING_TEXT } } })

  assert.deepEqual(await supervisor.ensure(), { checked: true, started: false, cached: false })
  assert.deepEqual(runtime.serviceCommands.runs.map(run => run.arg), ['--service-status'])
  assert.equal(agent.children.length, 0, 'the check itself starts no ACP child')
})

test('a stopped service is started once, and later callers reuse that answer', async () => {
  const { runtime, supervisor, logs } = createSupervisor()
  const runs = () => runtime.serviceCommands.runs.map(run => run.arg)

  assert.deepEqual(await supervisor.ensure(), { checked: true, started: true, cached: false })
  assert.deepEqual(
    runs(),
    ['--service-status', '--service-start', '--service-status'],
    'the start is followed by a second query, because only that one proves a detached service',
  )
  assert.ok(logs.some(line => /started the detached doubao shared service/.test(line)))

  assert.deepEqual(await supervisor.ensure(), { checked: true, started: false, cached: true })
  assert.deepEqual(runs(), ['--service-status', '--service-start', '--service-status'], 'the cached answer costs no process')
})

test('concurrent callers share one check', async () => {
  const { runtime, supervisor } = createSupervisor()
  const results = await Promise.all([supervisor.ensure(), supervisor.ensure(), supervisor.ensure()])

  assert.deepEqual(
    runtime.serviceCommands.runs.map(run => run.arg),
    ['--service-status', '--service-start', '--service-status'],
    'three simultaneous starts cost one status query and one start',
  )
  // All three receive the one attempt's answer: they shared it, so none of them reports a cached one.
  for (const result of results) assert.deepEqual(result, { checked: true, started: true, cached: false })
})

test('a status answer this build cannot read stops the start and quotes doubao', async () => {
  const { runtime, supervisor } = createSupervisor({
    service: { status: { code: 0, stdout: 'doubao: something nobody wrote down\n' } },
  })

  await assert.rejects(supervisor.ensure(), (error) => {
    assert.match(error.message, /doubao shared service check failed/)
    assert.match(error.message, /printed no service state this build recognises: doubao: something nobody wrote down/)
    assert.match(error.message, /serviceCheck: false/)
    return true
  })
  assert.deepEqual(runtime.serviceCommands.runs.map(run => run.arg), ['--service-status'], 'nothing is started on a guess')
})

test('a status command that exits non-zero names its code and output', async () => {
  const { supervisor } = createSupervisor({
    service: { status: { code: 2, stderr: 'doubao: unknown option --service-status\n' } },
  })

  await assert.rejects(supervisor.ensure(), /--service-status exited with code 2: doubao: unknown option --service-status/)
})

test('a status command that never answers times out with its budget, and is reaped', async () => {
  const { runtime, supervisor } = createSupervisor({ service: { status: { hang: true } } })

  await assert.rejects(supervisor.ensure(), /--service-status timed out after 10000 ms/)
  assert.equal(runtime.serviceCommands.runs[0].handle.terminated, true, 'the wedged command is terminated')
  assert.deepEqual(runtime.serviceCommands.runs.map(run => run.arg), ['--service-status'])
})

test('exit 7 with a conflict counts only when the second query reports a running service', async () => {
  const { supervisor, logs } = createSupervisor({
    service: {
      status: [
        { code: 0, stdout: STOPPED_TEXT },
        { code: 0, stdout: RUNNING_TEXT },
      ],
      start: { code: 7, stderr: 'conflict: 服务任务已在运行。请先停止现有进程，再重试。\n' },
    },
  })

  assert.deepEqual(await supervisor.ensure(), { checked: true, started: false, cached: false })
  assert.ok(logs.some(line => /was already running when it was started/.test(line)))
})

test('exit 7 with a conflict is refused when the second query still reports nothing running', async () => {
  // The shape measured on a real machine: an ACP child brought the service up, so the start answers
  // conflict while the status query keeps saying no service task exists. Accepting that would start a
  // conversation whose close disconnects every other one.
  const { runtime, supervisor } = createSupervisor({
    service: {
      status: [
        { code: 0, stdout: STOPPED_TEXT },
        { code: 0, stdout: STOPPED_TEXT },
      ],
      start: { code: 7, stderr: 'conflict: 服务任务已在运行。请先停止现有进程，再重试。\n' },
    },
  })

  await assert.rejects(supervisor.ensure(), (error) => {
    assert.match(error.message, /--service-start reported success \(exit 7 conflict\)/)
    assert.match(error.message, /hosted by an ACP child process rather than the detached daemon/)
    assert.match(error.message, /closing that session disconnects every other conversation/)
    assert.match(error.message, /No ACP child was started/)
    return true
  })
  assert.deepEqual(
    runtime.serviceCommands.runs.map(run => run.arg),
    ['--service-status', '--service-start', '--service-status'],
    'the re-check ran, and nothing was started after it refused',
  )
})

test('a start that exits 0 is refused when the second query still reports nothing running', async () => {
  const { supervisor } = createSupervisor({
    service: {
      status: [
        { code: 0, stdout: STOPPED_TEXT },
        { code: 0, stdout: STOPPED_TEXT },
      ],
      start: { code: 0, stdout: '服务任务已启动。\n' },
    },
  })

  await assert.rejects(supervisor.ensure(), (error) => {
    assert.match(error.message, /--service-start reported success, but doubao --service-status after it/)
    assert.match(error.message, /hosted by an ACP child process/)
    return true
  })
})

test('a second query that cannot be read is a failure, not a pass', async () => {
  const { supervisor } = createSupervisor({
    service: {
      status: [
        { code: 0, stdout: STOPPED_TEXT },
        { code: 0, stdout: 'doubao: something nobody wrote down\n' },
      ],
    },
  })

  await assert.rejects(supervisor.ensure(), /--service-status after --service-start printed no service state this build recognises/)

  const failed = createSupervisor({
    service: {
      status: [
        { code: 0, stdout: STOPPED_TEXT },
        { code: 2, stderr: 'doubao: the runtime is going away\n' },
      ],
    },
  })
  await assert.rejects(failed.supervisor.ensure(), /--service-status after --service-start exited with code 2/)
})

test('exit 7 without a conflict is a failure, and so is any other non-zero start', async () => {
  const notAConflict = createSupervisor({
    service: { status: { code: 0, stdout: STOPPED_TEXT }, start: { code: 7, stderr: 'the launcher is busy\n' } },
  })
  await assert.rejects(notAConflict.supervisor.ensure(), /--service-start exited with code 7: the launcher is busy/)

  const refused = createSupervisor({
    service: { status: { code: 0, stdout: STOPPED_TEXT }, start: { code: 3, stderr: 'Error: cannot start the service\n' } },
  })
  await assert.rejects(refused.supervisor.ensure(), /--service-start exited with code 3: Error: cannot start the service/)
})

test('a start that never answers times out with the start budget', async () => {
  const { runtime, supervisor } = createSupervisor({
    service: { status: { code: 0, stdout: STOPPED_TEXT }, start: { hang: true } },
  })

  await assert.rejects(supervisor.ensure(), /--service-start timed out after 30000 ms/)
  assert.equal(runtime.serviceCommands.runs[1].handle.terminated, true)
})

test('a failed check is not remembered, so the next caller tries again', async () => {
  const { runtime, supervisor } = createSupervisor({
    service: {
      status: [
        { code: 2, stderr: 'doubao: the runtime is starting\n' },
        { code: 0, stdout: STOPPED_TEXT },
        { code: 0, stdout: RUNNING_TEXT },
      ],
    },
  })

  await assert.rejects(supervisor.ensure(), /--service-status exited with code 2/)
  assert.deepEqual(await supervisor.ensure(), { checked: true, started: true, cached: false })
  assert.deepEqual(
    runtime.serviceCommands.runs.map(run => run.arg),
    ['--service-status', '--service-status', '--service-start', '--service-status'],
  )
})

test('turning the check off starts nothing and says it checked nothing', async () => {
  const { runtime, supervisor } = createSupervisor({ config: { serviceCheck: false } })

  assert.deepEqual(await supervisor.ensure(), { checked: false, started: false, cached: false })
  assert.equal(runtime.serviceCommands.runs.length, 0)
})

test('a host handle without collected readers is read off its pipes', async () => {
  // A host that ignores the collect-mode stdio answers with plain pipes instead. The check has to
  // read the text the same way, or a real host upgrade would turn every dispatch into a failure.
  /** @type {object[]} one entry per command run. */
  const runs = []
  const runtime = {
    spawn (spec) {
      const arg = spec.argv.find(candidate => candidate.startsWith('--service-'))
      const answer = arg === '--service-status' ? { code: 0, stdout: RUNNING_TEXT } : { code: 0, stdout: '服务任务已启动。\n' }
      const stdout = new PassThrough()
      const stderr = new PassThrough()
      stdout.on('error', () => {})
      stderr.on('error', () => {})
      let resolveDone
      const done = new Promise((resolve) => { resolveDone = resolve })
      setTimeout(() => {
        stdout.end(answer.stdout)
        stderr.end('')
        resolveDone({ exitCode: answer.code, signal: null })
      }, 0)
      const handle = {
        stdin: undefined,
        stdout,
        stderr,
        collected: {},
        done,
        terminated: false,
        terminate () {
          handle.terminated = true
        },
        waitForExit: () => done.then(() => true, () => true),
      }
      runs.push({ arg, handle })
      return handle
    },
    timeout (callback, delay) {
      const timer = setTimeout(callback, delay)
      return () => clearTimeout(timer)
    },
  }
  const supervisor = createServiceSupervisor({ config: serviceConfig(), runtime })

  assert.deepEqual(await supervisor.ensure(), { checked: true, started: false, cached: false })
  assert.deepEqual(runs.map(run => run.arg), ['--service-status'], 'the pipe text was parsed, not guessed')
})

test('a conversation starts its ACP child only after the service answered', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.runtime.serviceCommands.plan.status = [
    { code: 0, stdout: STOPPED_TEXT, delayMs: 30 },
    { code: 0, stdout: RUNNING_TEXT },
  ]
  peer.runtime.sharedService = createServiceSupervisor({ config: peer.config, runtime: peer.runtime })

  const sent = peer.session.submit({ text: 'hello', mode: 'send' })
  await waitFor(() => peer.runtime.calls.length === 1, { label: 'the status query to reach the runtime' })
  assert.equal(peer.agent.children.length, 0, 'no ACP child starts while the status query is still running')

  await sent
  assert.deepEqual(peer.runtime.calls.map(call => call.kind), ['service', 'service', 'service', 'acp'])
  assert.deepEqual(
    peer.runtime.serviceCommands.runs.map(run => run.arg),
    ['--service-status', '--service-start', '--service-status'],
    'a stopped service is started, then the second query confirms it before the conversation opens',
  )
})

test('a failed service check stops the conversation instead of spawning a child', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.runtime.serviceCommands.plan.status = { code: 2, stderr: 'doubao: the runtime is not ready\n' }
  peer.runtime.sharedService = createServiceSupervisor({ config: peer.config, runtime: peer.runtime })

  await assert.rejects(
    peer.session.submit({ text: 'hello', mode: 'send' }),
    /doubao shared service check failed: doubao --service-status exited with code 2/,
  )
  assert.equal(peer.agent.children.length, 0, 'no child was spawned for a service nobody could see')
})

test('a teardown while the service answers spawns no child at all', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.runtime.serviceCommands.plan.status = [
    { code: 0, stdout: STOPPED_TEXT, delayMs: 40 },
    { code: 0, stdout: RUNNING_TEXT },
  ]
  peer.runtime.sharedService = createServiceSupervisor({ config: peer.config, runtime: peer.runtime })

  const sent = peer.session.submit({ text: 'hello', mode: 'send' })
  await waitFor(() => peer.runtime.calls.length === 1, { label: 'the status query to reach the runtime' })
  await peer.session.dispose()

  await assert.rejects(sent, /stopped before its start completed/)
  assert.equal(peer.agent.children.length, 0, 'a child nobody could adopt is never started')
})

test('a start retried after a service disconnect asks the service again', async (t) => {
  const peer = createPeer({ timeScale: 0.001, config: { startupRetries: 1 } })
  t.after(() => peer.dispose())
  peer.runtime.serviceCommands.plan.status = [
    { code: 0, stdout: STOPPED_TEXT },
    { code: 0, stdout: RUNNING_TEXT },
    { code: 0, stdout: STOPPED_TEXT },
    { code: 0, stdout: RUNNING_TEXT },
  ]
  peer.runtime.sharedService = createServiceSupervisor({ config: peer.config, runtime: peer.runtime })
  // The first child dies the way a dropped service kills one: handshake done, then code 3.
  peer.agent.crashOnStart(0)

  await peer.session.submit({ text: 'hello', mode: 'send' })

  assert.deepEqual(
    peer.runtime.serviceCommands.runs.map(run => run.arg),
    ['--service-status', '--service-start', '--service-status', '--service-status', '--service-start', '--service-status'],
    'the retry asks again, so a daemon that stopped meanwhile can be restarted',
  )
  assert.equal(peer.agent.children.length, 2, 'the retry is a new child, not the dead one reused')
})

test('a code 3 process exit makes the next start ask the service again', async (t) => {
  // The exit says the connection to the shared service dropped, so the cached "service is up" answer
  // predates that drop. The next conversation has to ask again instead of trusting it.
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.runtime.sharedService = createServiceSupervisor({ config: peer.config, runtime: peer.runtime })
  peer.agent.crashOnPrompt(0)

  await peer.session.submit({ text: 'hello', mode: 'send' })
  await waitFor(() => peer.session.snapshot.lastExit !== null, { label: 'the process exit to be recorded' })
  assert.equal(peer.session.snapshot.lastExit.classified, 'shared-service-lost')

  const before = peer.runtime.serviceCommands.runs.length
  assert.equal(before, 3, 'the first conversation cost one whole check')
  await peer.session.submit({ text: 'second', mode: 'send' })
  assert.equal(peer.runtime.serviceCommands.runs.length, before + 1, 'the next start asks the status again')
  assert.equal(peer.runtime.serviceCommands.runs.at(-1).arg, '--service-status')
})

/**
 * A recording cordis context, the shape the plugin wiring tests use: enough services for `apply` to
 * register its tools and run a real fake child, and a sink that exposes what was registered.
 * @param {object} runtime - the fake runtime whose spawn serves both the service commands and the ACP
 *   children.
 * @returns {object} the context.
 */
function pluginContext (runtime) {
  /** @type {object[]} every tool registered. */
  const tools = []
  /** @type {(() => Promise<void>|void)[]} every teardown the plugin scheduled. */
  const disposers = []
  return {
    logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
    subprocess: { spawn: (spec) => runtime.spawn(spec) },
    timer: { timeout: (callback, delay) => runtime.timeout(callback, delay) },
    storageDomain: { open: async () => { throw new Error('no storage domain in this test') } },
    workingDirectory: { ensure: async () => process.cwd() },
    tools: { register: (definition) => { tools.push(definition); return () => {} } },
    systemPrompt: { getContextOrder: () => 0, context: () => () => {} },
    get: () => undefined,
    on: () => () => {},
    effect: (factory) => { disposers.push(factory()); return () => {} },
    recordings: { tools },
    async dispose () {
      for (const dispose of disposers.reverse()) await dispose?.()
      runtime.clear()
    },
  }
}

test('the plugin checks the service before the first child, once for every conversation', async (t) => {
  const agent = new FakeAcpAgent()
  const runtime = createFakeRuntime(agent)
  const context = pluginContext(runtime)
  t.after(() => context.dispose())
  apply(context, {})

  const send = context.recordings.tools.find(definition => definition.name === 'doubao_send')
  const exec = (args) => send.execute(args, { agent: AGENT, signal: new AbortController().signal })

  await exec({ message: 'hello', mode: 'send' })
  assert.deepEqual(
    runtime.calls.map(call => call.kind),
    ['service', 'service', 'service', 'acp'],
    'status, start, the confirming status, and only then the child',
  )
  assert.deepEqual(
    runtime.serviceCommands.runs.map(run => run.arg),
    ['--service-status', '--service-start', '--service-status'],
  )

  await exec({ session: 'other', message: 'hello again', mode: 'send' })
  assert.equal(runtime.serviceCommands.runs.length, 3, 'the second conversation reuses the answer')
  assert.equal(agent.children.length, 2, 'one ACP child per conversation')
  assert.deepEqual(runtime.calls.slice(3).map(call => call.kind), ['acp', 'acp'])
})

test('closing the last conversation makes the next one ask the service again', async (t) => {
  // The cached answer was recorded while a conversation stood between the plugin and the service.
  // With nothing left connected, the next start has to look again: a daemon that stopped meanwhile
  // would otherwise leave that conversation as the new host, which is the shape this check keeps out.
  const agent = new FakeAcpAgent()
  const runtime = createFakeRuntime(agent)
  const context = pluginContext(runtime)
  t.after(() => context.dispose())
  apply(context, {})

  const send = context.recordings.tools.find(definition => definition.name === 'doubao_send')
  const exec = (args) => send.execute(args, { agent: AGENT, signal: new AbortController().signal })

  await exec({ message: 'hello', mode: 'send' })
  assert.equal(runtime.serviceCommands.runs.length, 3, 'the first conversation cost one whole check')

  await exec({ mode: 'close' })
  await exec({ session: 'other', message: 'hello again', mode: 'send' })
  assert.equal(runtime.serviceCommands.runs.length, 4, 'the next conversation asks again after the last close')
  assert.equal(runtime.serviceCommands.runs[3].arg, '--service-status')
})

test('with the check turned off the plugin spawns children without asking', async (t) => {
  const agent = new FakeAcpAgent()
  const runtime = createFakeRuntime(agent)
  const context = pluginContext(runtime)
  t.after(() => context.dispose())
  apply(context, { serviceCheck: false })

  const send = context.recordings.tools.find(definition => definition.name === 'doubao_send')
  await send.execute({ message: 'hello', mode: 'send' }, { agent: AGENT, signal: new AbortController().signal })

  assert.equal(runtime.serviceCommands.runs.length, 0, 'the opt-out costs no service process')
  assert.deepEqual(runtime.calls.map(call => call.kind), ['acp'])
})

test('the temporary model probe passes the check without an earlier caller warming it', async () => {
  // The probe is the one start path with no conversation behind it, so a warm cache would hide a
  // missing await. The next test proves reuse; this one proves the probe asks by itself.
  const agent = new FakeAcpAgent()
  const runtime = createFakeRuntime(agent)
  const config = serviceConfig()
  runtime.sharedService = createServiceSupervisor({ config, runtime })

  const facts = await probeModelCatalog({ config, runtime, cwd: FAKE_CWD })

  assert.ok(facts.models.length > 0, 'the probe read a catalog')
  assert.deepEqual(
    runtime.calls.map(call => call.kind),
    ['service', 'service', 'service', 'acp'],
    'status, start, the confirming status, and only then the temporary session',
  )
  assert.deepEqual(
    runtime.serviceCommands.runs.map(run => run.arg),
    ['--service-status', '--service-start', '--service-status'],
    'a cold probe runs the whole check exactly once',
  )
})

test('a one-shot run and the temporary model probe pass the same check', async (t) => {
  const agent = new FakeAcpAgent()
  const runtime = createFakeRuntime(agent)
  const config = serviceConfig()
  runtime.sharedService = createServiceSupervisor({ config, runtime })
  const controller = new AbortController()
  const provider = createDoubaoProvider({ config, runtime })

  const run = await provider.start({
    prompt: 'one-shot',
    cwd: FAKE_CWD,
    signal: controller.signal,
    parent: { name: 'lead' },
  })
  t.after(() => run.dispose().catch(() => {}))
  await run.result
  assert.deepEqual(
    runtime.calls.map(call => call.kind),
    ['service', 'service', 'service', 'acp'],
    'the one-shot start waited through the whole check',
  )
  assert.deepEqual(
    runtime.serviceCommands.runs.map(run => run.arg),
    ['--service-status', '--service-start', '--service-status'],
  )

  const facts = await probeModelCatalog({ config, runtime, cwd: FAKE_CWD })
  assert.ok(facts.models.length > 0, 'the probe read a catalog')
  assert.deepEqual(runtime.serviceCommands.runs.length, 3, 'the probe reused the verified answer')
  assert.deepEqual(runtime.calls.slice(4).map(call => call.kind), ['acp'], 'exactly one more child, the probe')
})
