// A turn the agent rejects as busy must not become a retry storm.
//
// `session_busy` means another prompt still owns the wire, so the turn goes back to the head of the
// queue and is retried after a delay that doubles (250 ms, 500, 1000, 2000, capped at 4000). Past a
// fixed number of attempts the turn fails and `lastError` says why, so a caller is released instead
// of waiting out its whole budget. The delays below are the numbers the code asked the timer seam
// for; the fake runtime compresses the wall-clock duration, not the sequence.
//
// The second half is the other retry the plugin owns: a start that failed because the local runtime
// lost the shared service is tried again (500 ms, 1 s, 2 s), and only while no prompt of that
// session is on the wire. Once a prompt has gone out, the death is reported and the turn is not
// replayed. Every session that shares a gate takes its turn to start, so two conversations never
// authenticate at the same moment.

import assert from 'node:assert/strict'
import test from 'node:test'
import { createStartGate } from '../../src/index.mjs'
import { createDoubaoProvider } from '../../src/provider.mjs'
import { executeModels } from '../../src/tools.mjs'
import { FakeAcpAgent } from '../support/fake-acp.mjs'
import { createConfig, createPeer } from '../support/peer-fixture.mjs'
import { createFakeRuntime } from '../support/fake-runtime.mjs'
import { waitFor } from '../support/wait.mjs'

test('session_busy is retried with a capped, doubling backoff and then reported', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.queueBusy(6)

  /** @type {string[]} the session state as each retried attempt reaches doubao. */
  const statesPerAttempt = []
  peer.agent.promptHook = () => statesPerAttempt.push(peer.session.snapshot.state)

  const outcome = await peer.session.submit({ text: 'go', waitSeconds: 300 })

  assert.equal(peer.agent.prompts.length, 6, 'one attempt plus one per retry, and then no more')
  assert.equal(outcome.kind, 'error')
  assert.match(outcome.text, /session_busy 6 times in a row/)
  assert.match(peer.session.snapshot.lastError, /session_busy 6 times in a row/)

  const backoff = peer.runtime.delays.filter(delay => delay >= 250 && delay <= 4000)
  assert.deepEqual(backoff, [250, 500, 1000, 2000, 4000], 'the delay doubles and stops at the ceiling')
  assert.deepEqual(statesPerAttempt, ['running', 'running', 'running', 'running', 'running', 'running'])
  assert.equal(peer.session.snapshot.queued, 0, 'the abandoned turn is not left in the queue')
  assert.notEqual(peer.session.snapshot.state, 'running', 'the session must not stay "running" once it gave up')
})

test('a turn that stops being busy finishes normally', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.queueBusy(2)
  peer.agent.answerText = 'second time lucky'

  const outcome = await peer.session.submit({ text: 'go', waitSeconds: 300 })

  assert.equal(peer.agent.prompts.length, 3, 'two rejections, then the attempt that ran')
  assert.equal(outcome.kind, 'finished')
  assert.equal(outcome.text, 'second time lucky')
  assert.equal(peer.session.snapshot.lastError, null, 'a recovered turn records no error')
  assert.deepEqual(peer.runtime.delays.filter(delay => delay >= 250 && delay <= 4000), [250, 500])
})

test('a start that lost the shared service is retried, and the second attempt carries the turn', async (t) => {
  const agent = new FakeAcpAgent()
  agent.crashOnStart(0, { code: 3 })
  agent.answerText = 'second time lucky'
  const peer = createPeer({ agent, timeScale: 0.01 })
  t.after(() => peer.dispose())

  const outcome = await peer.session.submit({ text: 'go', waitSeconds: 60 })

  assert.equal(outcome.kind, 'finished', 'the caller gets the answer, not the startup failure')
  assert.equal(outcome.text, 'second time lucky')
  assert.equal(outcome.sessionId, 'fake-session-1')
  assert.equal(agent.children.length, 2, 'one child that died and one that opened the session')
  assert.equal(agent.children[0].exited, true, 'the failed candidate was reaped')
  assert.equal(agent.prompts.length, 1, 'the prompt went out once, on the process that survived')
  assert.deepEqual(
    peer.runtime.delays.filter(delay => delay >= 500 && delay <= 2000),
    [500],
    'one failure before the success waits the first backoff step',
  )
  assert.equal(peer.session.snapshot.lastError, null, 'a recovered start records no error')
  assert.equal(peer.session.snapshot.state, 'idle')
})

test('a start that keeps losing the shared service is retried three times and then reported', async (t) => {
  const agent = new FakeAcpAgent()
  agent.crashOnStart(0, { code: 3 }).crashOnStart(1, { code: 3 }).crashOnStart(2, { code: 3 }).crashOnStart(3, { code: 3 })
  const peer = createPeer({ agent, timeScale: 0.01 })
  t.after(() => peer.dispose())

  await assert.rejects(peer.session.submit({ text: 'go', waitSeconds: 60 }), /after 4 attempts/)

  assert.equal(agent.children.length, 4, 'the first attempt plus three retries')
  assert.equal(agent.prompts.length, 0, 'nothing was ever sent')
  assert.deepEqual(
    peer.runtime.delays.filter(delay => delay >= 500 && delay <= 2000),
    [500, 1000, 2000],
    'the backoff doubles and stops after the third retry',
  )
  assert.match(peer.session.snapshot.lastError, /shared service/)
})

test('a start refused for another reason is not retried', async (t) => {
  const agent = new FakeAcpAgent()
  agent.failHandshakeOn(0)
  const peer = createPeer({ agent, timeScale: 0.01 })
  t.after(() => peer.dispose())

  await assert.rejects(peer.session.submit({ text: 'go', waitSeconds: 60 }), /handshake refused/)

  assert.equal(agent.children.length, 1, 'a refusal is an answer, not a dropped connection')
  assert.deepEqual(peer.runtime.delays.filter(delay => delay >= 500 && delay <= 2000), [])
})

test('a prompt already sent is not replayed when the process dies, and the error names the id', async (t) => {
  const agent = new FakeAcpAgent()
  agent.crashOnPrompt(0, { code: 3 })
  const peer = createPeer({ agent, timeScale: 0.01 })
  t.after(() => peer.dispose())

  const outcome = await peer.session.submit({ text: 'go', waitSeconds: 60 })

  assert.equal(outcome.kind, 'error')
  assert.equal(outcome.sessionId, 'fake-session-1', 'the id a resume needs is on the failed result')
  assert.match(outcome.text, /not replayed/)
  assert.match(outcome.text, /fake-session-1/)
  assert.equal(agent.children.length, 1, 'no second process was started for a prompt that went out')
  assert.equal(agent.prompts.length, 1, 'the words were sent exactly once')
  assert.deepEqual(peer.runtime.delays.filter(delay => delay >= 500 && delay <= 2000), [], 'and nothing retried')
  await waitFor(() => peer.session.active === undefined, { label: 'the dead turn to unwind' })
  assert.equal(peer.session.snapshot.state, 'dead')
  assert.equal(peer.session.resumeSessionId, 'fake-session-1', 'the conversation pointer survives')
  assert.equal(peer.session.snapshot.lastExit?.classified, 'shared-service-lost')

  // The next call is a fresh message, and it reloads the conversation the dead process left behind
  // rather than repeating the turn that already went out.
  agent.answerText = 'a new turn'
  const next = await peer.session.submit({ text: 'again', waitSeconds: 60 })
  assert.equal(next.kind, 'finished')
  assert.equal(next.text, 'a new turn')
  assert.equal(agent.prompts.length, 2, 'only the new message was sent')
  assert.match(agent.prompts.at(-1).text, /again/)
})

test('a turn the agent sent back as busy is not replayed when the process dies', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())
  // The prompt goes out, doubao answers `session_busy`, and the turn goes back to the head of the
  // queue for its retry. That turn is on record as sent, so a process that dies before the retry
  // must not hand it to a new one.
  agent.queueBusy(1)

  const blocked = peer.session.submit({ text: 'go', waitSeconds: 60 })
  await waitFor(
    () => peer.session.queue.some(item => item.promptSent === true),
    { label: 'the sent turn to be queued again' },
  )
  agent.crash(undefined, 'auth_unavailable: 运行时与共享服务断开连接，任务已停止。请重试', { exitCode: 3 })

  const outcome = await blocked

  assert.equal(outcome.kind, 'error')
  assert.equal(outcome.sessionId, 'fake-session-1')
  assert.match(outcome.text, /not replayed/)
  assert.match(outcome.text, /fake-session-1/)
  assert.equal(peer.session.queue.length, 0, 'the sent turn is not left for a later process')
  assert.equal(agent.prompts.length, 1, 'and it was not sent a second time')
  assert.equal(agent.children.length, 1, 'no second process was started for it')
})

/**
 * Wrap one gate so a test can see what is inside it: how many starts overlapped, and in which
 * order they entered. The counter sits in the task the gate runs, which is exactly the code the
 * plugin gates — nothing here replaces the gate itself.
 * @returns {{gate: Function, peak: () => number, trace: string[]}} the gate and its record.
 */
function watchGate () {
  const inner = createStartGate()
  let inside = 0
  let peak = 0
  let entered = 0
  /** Every entry and exit in order, so a test can read whether they ever interleaved. */
  const trace = []
  return {
    trace,
    peak: () => peak,
    gate: (task) => inner(async () => {
      const id = entered += 1
      inside += 1
      peak = Math.max(peak, inside)
      trace.push(`in ${id}`)
      try {
        return await task()
      } finally {
        inside -= 1
        trace.push(`out ${id}`)
      }
    }),
  }
}

test('two conversations sharing a gate take turns to start, and then run in parallel', async (t) => {
  const agent = new FakeAcpAgent()
  agent.hold = true
  const first = createPeer({ agent, timeScale: 0.01 })
  const second = createPeer({ agent, timeScale: 0.01 })
  t.after(() => { first.dispose(); second.dispose() })

  // The plugin builds one gate per run and hands it to every session, so two conversations that
  // start together queue their handshakes. Without the gate both would be inside it at once.
  const watched = watchGate()
  first.session.startGate = watched.gate
  second.session.startGate = watched.gate

  // Both calls are issued before either is awaited, so the two starts really do overlap.
  const firstTurn = first.session.submit({ text: 'one', mode: 'send', waitSeconds: 60 })
  const secondTurn = second.session.submit({ text: 'two', mode: 'send', waitSeconds: 60 })
  await waitFor(() => agent.held.length === 2, { label: 'both turns to reach the wire' })
  await Promise.all([firstTurn, secondTurn])

  assert.equal(watched.peak(), 1, 'never two handshakes at once')
  assert.deepEqual(
    watched.trace,
    ['in 1', 'out 1', 'in 2', 'out 2'],
    'each start finished before the next one began',
  )
  assert.equal(agent.children.length, 2, 'each conversation owns its own process')
  assert.equal(agent.prompts.length, 2, 'a start takes turns; a turn does not')
  assert.equal(agent.children[0].frames.filter(frame => frame.method === 'initialize').length, 1)
  assert.equal(agent.children[1].frames.filter(frame => frame.method === 'initialize').length, 1)
  assert.equal(first.session.snapshot.state, 'running')
  assert.equal(second.session.snapshot.state, 'running')
})

test('the model probe takes its turn behind a conversation that is starting', async (t) => {
  const agent = new FakeAcpAgent()
  agent.hold = true
  const peer = createPeer({ agent, timeScale: 0.01 })
  t.after(() => peer.dispose())
  const watched = watchGate()
  peer.session.startGate = watched.gate
  const runtime = createFakeRuntime(agent, { timeScale: 0.01 })

  const turn = peer.session.submit({ text: 'one', mode: 'send', waitSeconds: 60 })
  const probe = executeModels({}, {
    sessions: new Map(),
    config: createConfig(),
    runtime,
    startGate: watched.gate,
    parentCwd: async () => process.cwd(),
    agent: peer.parent,
  })

  await waitFor(() => agent.children.length === 2, { label: 'the probe child to spawn' })
  // The conversation's turn is parked on the wire while the probe is inside its own start, so a
  // probe that released the gate before its `session/new` would be caught here.
  assert.equal(watched.peak(), 1, 'the probe handshake never overlapped the conversation start')
  assert.equal(agent.prompts.length, 1, 'only the conversation has a prompt on the wire')
  assert.equal(agent.children.length, 2, 'the probe used its own temporary child')
  const value = await probe
  assert.deepEqual(value.models.map(model => model.id), ['speed-1', 'deep-9'], 'the probe read its catalog')
  assert.equal(agent.children[1].exited, true, 'and stopped its temporary child again')
  await turn
})

test('a one-shot run takes its turn behind a conversation that is starting, and its prompt does not wait', async (t) => {
  const agent = new FakeAcpAgent()
  agent.hold = true
  const peer = createPeer({ agent, timeScale: 0.01 })
  t.after(() => peer.dispose())
  const watched = watchGate()
  peer.session.startGate = watched.gate
  const runtime = createFakeRuntime(agent, { timeScale: 0.01 })
  const provider = createDoubaoProvider({ config: createConfig(), runtime, startGate: watched.gate })

  const turn = peer.session.submit({ text: 'one', mode: 'send', waitSeconds: 60 })
  const run = await provider.start({
    prompt: 'one-shot',
    cwd: process.cwd(),
    signal: new AbortController().signal,
    parent: { name: 'lead' },
  })
  t.after(() => run.dispose())

  await waitFor(() => agent.held.length === 2, { label: 'the run prompt to reach the wire' })
  assert.equal(watched.peak(), 1, 'the run handshake never overlapped the conversation start')
  assert.equal(agent.children.length, 2, 'the run owns its own child')
  // The conversation's turn is still parked while the run's prompt is on the wire, so the gate did
  // not cover the prompt.
  assert.equal(agent.prompts.length, 2)
  await agent.resolvePrompt({ text: 'run answer' })
  await agent.resolvePrompt({ text: 'conversation answer' })
  const result = await run.result
  assert.equal(result.stopReason, 'completed')
  await turn
})

test('a replacement and a start of the same session never overlap their handshakes', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent, timeScale: 0.01 })
  t.after(() => peer.dispose())
  const watched = watchGate()
  peer.session.startGate = watched.gate

  agent.answerText = 'first'
  await peer.session.submit({ text: 'one', waitSeconds: 60 })
  const firstChild = agent.children[0]

  // A replacement and an ordinary message arrive together. They both end by adopting a process, so
  // they must take turns: the replacement's handshake finishes before the other one may start, and
  // neither child is left behind.
  agent.answerText = 'replacement'
  const replacing = peer.session.submit({ text: 'fresh', newSession: true, mode: 'send', waitSeconds: 60 })
  const plain = peer.session.submit({ text: 'plain', mode: 'send', waitSeconds: 60 })
  await Promise.all([replacing, plain])

  assert.equal(watched.peak(), 1, 'never two starts at once for one session')
  assert.equal(agent.children.length, 2, 'one replacement child, and no extra one for the plain message')
  assert.equal(firstChild.exited, true, 'the replaced process is reaped')
  assert.equal(peer.session.sessionId, 'fake-session-2')
  // The plain message waits for the replacement rather than being put on the wire of the process
  // that replacement is about to retire, so it lands on the new conversation with it.
  await waitFor(() => agent.prompts.length === 3, { label: 'all three turns to reach a process' })
  const perChild = agent.children.map(child => agent.prompts.filter(prompt => prompt.child === child).length)
  assert.deepEqual(
    perChild,
    [1, 2],
    'only the first turn used the retired process; the replacement and the message that waited for it share the new one',
  )
  assert.equal(
    agent.prompts.filter(prompt => prompt.child === agent.children[1]).some(prompt => prompt.text.includes('fresh')),
    true,
    'the new process carries the replacement turn',
  )
  assert.equal(
    agent.prompts.filter(prompt => prompt.child === agent.children[1]).some(prompt => prompt.text.includes('plain')),
    true,
    'and the message that arrived during the replacement',
  )
})
