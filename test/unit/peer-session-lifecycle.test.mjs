// Lifecycle: what the session does with a child that must not survive, and with the state a dead
// conversation leaves behind.
//
// Every step of `openSession` can fail (handshake, `session/new`, a configured model doubao
// rejects). Each failure must reclaim the child it just started, or every retry leaves a `-y`
// doubao process holding the named pipe until the plugin unloads.
// A replacement conversation is built before the old one is released, so a replacement that
// cannot be built costs the caller nothing.
// The error a dead process left behind belongs to that process, and a fresh conversation must
// not inherit it.
// A stored session the agent can no longer reload must be forgotten instead of retried on every
// later call, or one crash wedges the conversation until a caller passes `newSession` or closes it.

import assert from 'node:assert/strict'
import { join } from 'node:path'
import test from 'node:test'
import { FakeAcpAgent } from '../support/fake-acp.mjs'
import { createPeer, FAKE_CWD } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

test('a refused handshake reaps the child it just started', async (t) => {
  const agent = new FakeAcpAgent()
  agent.failHandshakeOn(0)
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  await assert.rejects(peer.session.submit({ text: 'hi', waitSeconds: 60 }), /handshake refused/)

  const child = agent.children[0]
  assert.equal(agent.children.length, 1)
  assert.ok(child.sawCall('waitForExit'), 'teardown must wait for the child to leave')
  assert.ok(child.sawCall('stdin.end') || child.sawCall('terminate'), 'teardown must close or kill the child')
  assert.ok(child.exited, 'the child must be gone, not merely forgotten')
  assert.equal(peer.session.client, undefined, 'a failed start adopts nothing')
  assert.equal(peer.session.sessionId, undefined)
})

test('a refused session/new reaps the child that opened it', async (t) => {
  const agent = new FakeAcpAgent()
  agent.failNewSessionOn(0)
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  await assert.rejects(peer.session.submit({ text: 'hi', waitSeconds: 60 }), /session\/new refused/)

  const child = agent.children[0]
  assert.ok(child.sawCall('waitForExit'))
  assert.ok(child.sawCall('stdin.end') || child.sawCall('terminate'))
  assert.ok(child.exited)
  assert.equal(peer.session.sessionId, undefined)
})

test('a replacement session that fails leaves the old conversation untouched', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())
  agent.answerText = 'ok'

  const first = await peer.session.submit({ text: 'one', waitSeconds: 60 })
  assert.equal(first.sessionId, 'fake-session-1')
  const firstChild = agent.children[0]
  const firstClient = peer.session.client

  agent.failNewSessionOn(1)
  await assert.rejects(
    peer.session.submit({ text: 'two', newSession: true, waitSeconds: 60 }),
    /session\/new refused/,
  )

  assert.equal(agent.children.length, 2)
  assert.equal(peer.session.client, firstClient, 'the old client must still be the adopted one')
  assert.equal(peer.session.sessionId, 'fake-session-1')
  assert.equal(peer.session.resumeSessionId, 'fake-session-1')
  assert.equal(peer.session.snapshot.state, 'idle')
  // The candidate that failed never owned this session, so its exit is not this session's death; the
  // step that failed is what gets recorded, not "exited (code 0)" from the child the plugin reaped.
  assert.match(peer.session.snapshot.lastError, /session\/new refused/, 'the failing step is the reason')
  assert.doesNotMatch(peer.session.snapshot.lastError, /exited \(code/)
  assert.equal(firstChild.exited, false, 'the old process must keep running')
  assert.ok(agent.children[1].exited, 'the half-built replacement must be reaped')

  const after = await peer.session.submit({ text: 'three', waitSeconds: 60 })
  assert.equal(after.kind, 'finished')
  assert.equal(after.sessionId, 'fake-session-1', 'the old conversation still answers as itself')
  assert.equal(agent.children.length, 2, 'and it needs no third process')
})

test('a replacement session that succeeds disposes the old process and moves the resume id', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  const first = await peer.session.submit({ text: 'one', waitSeconds: 60 })
  assert.equal(first.sessionId, 'fake-session-1')
  const firstChild = agent.children[0]
  assert.equal(peer.session.resumeSessionId, 'fake-session-1')

  const replaced = await peer.session.submit({ text: 'two', newSession: true, waitSeconds: 60 })

  assert.equal(replaced.kind, 'finished')
  assert.equal(agent.children.length, 2)
  assert.equal(replaced.sessionId, 'fake-session-2')
  assert.equal(peer.session.sessionId, 'fake-session-2')
  assert.equal(peer.session.resumeSessionId, 'fake-session-2', 'the resume id follows the new conversation')
  assert.notEqual(peer.session.resumeSessionId, 'fake-session-1')
  assert.ok(firstChild.exited, 'the old process must be gone')
  assert.ok(firstChild.sawCall('stdin.end') || firstChild.sawCall('terminate'))
  assert.equal(peer.session.snapshot.state, 'idle')
  assert.equal(peer.session.snapshot.lastError, null)
  assert.match(agent.prompts.at(-1).text, /two/)
})

test('a new conversation does not inherit the crash reason of the one it replaced', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.hold = true
  const turn = peer.session.submit({ text: 'work', waitSeconds: 300 })
  await waitFor(() => agent.prompts.length === 1 && peer.session.snapshot.state === 'running', {
    label: 'the turn to start',
  })
  agent.crash()
  const crashed = await turn
  assert.equal(crashed.kind, 'error')
  assert.match(peer.session.snapshot.lastError, /doubao exited \(code 1\)/)
  // Let the crashed turn finish unwinding before the replacement starts. This case is about what
  // `reset` forgets, so it keeps the late rejection out of the picture; the window itself, and that a
  // stale rejection cannot settle the next turn, is covered by peer-session-crash-reporting.test.mjs.
  await waitFor(() => peer.session.active === undefined, { label: 'the crashed turn to unwind' })

  agent.hold = false
  agent.answerText = 'fresh start'
  const fresh = await peer.session.submit({ text: 'again', newSession: true, waitSeconds: 300 })

  assert.equal(fresh.kind, 'finished')
  assert.equal(fresh.text, 'fresh start')
  assert.equal(fresh.sessionId, 'fake-session-2')
  assert.equal(peer.session.snapshot.lastError, null, 'reset must forget the crash reason')
  assert.equal(peer.session.snapshot.state, 'idle')
})

test('a stored session the agent cannot reload is forgotten, so the next call recovers', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.answerText = 'first answer'
  const first = await peer.session.submit({ text: 'hello', waitSeconds: 60 })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the first turn' })
  assert.equal(first.sessionId, 'fake-session-1')

  // The process dies, and the replacement process has never heard of that conversation.
  agent.crash()
  await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the crash to register' })
  agent.failLoadSessionOn()

  await assert.rejects(
    peer.session.submit({ text: 'again', waitSeconds: 60 }),
    /could not reload session fake-session-1.*forgotten/,
  )
  assert.equal(peer.session.resumeSessionId, undefined, 'a dead id must not be retried forever')

  agent.answerText = 'fresh answer'
  const second = await peer.session.submit({ text: 'once more', waitSeconds: 60 })
  assert.equal(second.kind, 'finished')
  assert.equal(second.text, 'fresh answer')
  assert.equal(second.sessionId, 'fake-session-2', 'the next call opens a new conversation')
  assert.equal(peer.session.snapshot.lastError, null, 'a recovered session reports no error')
})

test('an id the caller supplied is not the one the peer forgets', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.answerText = 'first answer'
  await peer.session.submit({ text: 'hello', waitSeconds: 60 })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the first turn' })
  assert.equal(peer.session.resumeSessionId, 'fake-session-1')

  agent.crash()
  await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the crash to register' })
  agent.failLoadSessionOn()

  await assert.rejects(
    peer.session.submit({ text: 'again', waitSeconds: 60, resumeSessionId: 'an-id-from-the-caller' }),
    /could not reload session an-id-from-the-caller.*stored conversation is unchanged/,
  )
  assert.equal(
    peer.session.resumeSessionId,
    'fake-session-1',
    'a caller-supplied id must not cost the peer the conversation it was keeping',
  )
})

test('a failed start that claimed a remembered conversation releases that claim', async (t) => {
  const agent = new FakeAcpAgent()
  const first = createPeer({
    agent,
    recall: async () => ({ sessionId: 'stored-recall-x', cwd: FAKE_CWD }),
  })
  t.after(() => first.dispose())

  // The remembered id is claimed before the child starts, so a refusal here leaks the claim unless
  // the failure path releases it like a close or a crash does.
  agent.failHandshakeOn(0)
  await assert.rejects(first.session.submit({ text: 'hi', waitSeconds: 60 }), /handshake refused/)
  assert.equal(first.session.sessionId, undefined)

  // The failed peer never became a live holder: a second peer must be able to take the remembered
  // conversation over, and the orphaned claim must not still name the failed session.
  const second = createPeer({ agent })
  t.after(() => second.dispose())
  agent.answerText = 'fresh start'
  const reopened = await second.session.submit({
    text: 'again',
    resumeSessionId: 'stored-recall-x',
    waitSeconds: 60,
  })

  assert.equal(reopened.kind, 'finished')
  assert.equal(reopened.sessionId, 'stored-recall-x')
  assert.equal(agent.children.length, 2, 'the second start actually spawned its own child')
})

test('an expired login on reload keeps the id, and the same call works after the login', async (t) => {
  const agent = new FakeAcpAgent()
  let forgotten = 0
  const peer = createPeer({ agent, forget: async () => { forgotten += 1 } })
  t.after(() => peer.dispose())

  agent.answerText = 'first answer'
  await peer.session.submit({ text: 'hello', waitSeconds: 60 })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the first turn' })

  // The C-class incident: the process dies with code 4, and the reload is refused because the
  // login has expired. Neither step may cost the conversation id.
  agent.crash(undefined, '', { exitCode: 4 })
  await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the crash to register' })
  assert.equal(peer.session.snapshot.loginRequired, true)
  agent.failLoadSessionAuthOn()

  await assert.rejects(
    peer.session.submit({ text: 'again', waitSeconds: 60 }),
    /doubao login/,
  )
  assert.equal(peer.session.resumeSessionId, 'fake-session-1', 'the id survives the auth failure')
  assert.equal(forgotten, 0, 'and the stored pointer is not dropped')

  // After `doubao login`, the next call reloads the same conversation on a fresh process.
  agent.answerText = 'welcome back'
  const resumed = await peer.session.submit({ text: 'again', waitSeconds: 60 })
  assert.equal(resumed.kind, 'finished')
  assert.equal(resumed.sessionId, 'fake-session-1')
  assert.equal(peer.session.snapshot.loginRequired, false, 'a healthy reload clears the login flag')
  assert.equal(peer.session.snapshot.lastExit, null, 'and the old exit is history')
})

test('a dispose while a start waits in the gate starts no child and stays dead', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let enteredGate
  const gateEntered = new Promise((resolve) => { enteredGate = resolve })
  let releaseGate
  const gateReleased = new Promise((resolve) => { releaseGate = resolve })
  peer.session.startGate = async (task) => {
    enteredGate()
    await gateReleased
    return task()
  }

  const pending = peer.session.submit({ text: 'stale', mode: 'send', waitSeconds: 60 })
  await gateEntered
  await peer.session.dispose()
  releaseGate()

  await assert.rejects(pending, /doubao session stopped before its start completed/)
  assert.equal(peer.session.snapshot.state, 'dead')
  assert.equal(agent.children.length, 0, 'a start that never left the gate must not spawn')
})

test('a reset while a start waits in the gate starts no child and stays new', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let enteredGate
  const gateEntered = new Promise((resolve) => { enteredGate = resolve })
  let releaseGate
  const gateReleased = new Promise((resolve) => { releaseGate = resolve })
  peer.session.startGate = async (task) => {
    enteredGate()
    await gateReleased
    return task()
  }

  const pending = peer.session.submit({ text: 'stale', mode: 'send', waitSeconds: 60 })
  await gateEntered
  await peer.session.reset()
  releaseGate()

  await assert.rejects(pending, /doubao session stopped before its start completed/)
  assert.equal(peer.session.snapshot.state, 'new')
  assert.equal(agent.children.length, 0, 'a start invalidated by reset must not spawn')
})

test('a dispose after openSession started but before adopt discards the prepared child', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let enteredGate
  const gateEntered = new Promise((resolve) => { enteredGate = resolve })
  let releaseGate
  const gateReleased = new Promise((resolve) => { releaseGate = resolve })
  peer.session.startGate = async (task) => {
    const opened = task()
    enteredGate()
    await gateReleased
    return opened
  }

  const pending = peer.session.submit({ text: 'stale', mode: 'send', waitSeconds: 60 })
  await gateEntered
  await waitFor(
    () => agent.children.length === 1 && agent.children[0].sessionId !== undefined,
    { label: 'the gated start to open its session' },
  )
  const child = agent.children[0]
  await peer.session.dispose()
  assert.ok(child.exited, 'dispose itself must reap the prepared child, not wait for the gate to release')
  releaseGate()

  await assert.rejects(pending, /doubao session stopped before its start completed/)
  assert.equal(peer.session.snapshot.state, 'dead')
  assert.ok(child.sawCall('stdin.end') || child.sawCall('terminate'), 'the prepared child must be reaped')
  assert.ok(child.exited, 'the prepared child must be gone')
})

test('a dispose that races a new start does not mark the new session dead', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.answerText = 'one'
  await peer.session.submit({ text: 'one', waitSeconds: 60 })
  const oldClient = peer.session.client

  // Hold the old process's teardown so a new submit can adopt a replacement while dispose is still
  // waiting. That is the window in which the old dispose used to write `dead` over the new state.
  let releaseDispose
  const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
  let enteredDispose
  const disposeEntered = new Promise((resolve) => { enteredDispose = resolve })
  const originalDispose = oldClient.dispose.bind(oldClient)
  oldClient.dispose = async (options) => {
    enteredDispose()
    await disposeGate
    return originalDispose(options)
  }

  const disposing = peer.session.dispose()
  await disposeEntered

  agent.answerText = 'two'
  const second = await peer.session.submit({ text: 'two', waitSeconds: 60 })
  assert.equal(second.kind, 'finished')
  assert.notEqual(peer.session.client, oldClient, 'the new submit adopted a new process')
  assert.equal(peer.session.sessionId, 'fake-session-1', 'the replacement reloads the same conversation')

  releaseDispose()
  await disposing

  assert.equal(peer.session.snapshot.state, 'idle', 'the old dispose must not overwrite the new state')
  assert.equal(peer.session.sessionId, 'fake-session-1')
  const third = await peer.session.submit({ text: 'three', waitSeconds: 60 })
  assert.equal(third.kind, 'finished')
  assert.equal(third.sessionId, 'fake-session-1', 'the new conversation keeps answering')
  assert.equal(agent.children.length, 2)
})

test('a reset that races a new start leaves the new session alone', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.answerText = 'one'
  await peer.session.submit({ text: 'one', waitSeconds: 60 })
  const oldClient = peer.session.client

  let releaseDispose
  const disposeGate = new Promise((resolve) => { releaseDispose = resolve })
  let enteredDispose
  const disposeEntered = new Promise((resolve) => { enteredDispose = resolve })
  const originalDispose = oldClient.dispose.bind(oldClient)
  oldClient.dispose = async (options) => {
    enteredDispose()
    await disposeGate
    return originalDispose(options)
  }

  const resetting = peer.session.reset()
  await disposeEntered

  agent.answerText = 'two'
  const second = await peer.session.submit({ text: 'two', waitSeconds: 60 })
  assert.equal(second.kind, 'finished')
  assert.notEqual(peer.session.client, oldClient, 'the new submit adopted a new process')
  assert.equal(peer.session.sessionId, 'fake-session-1')

  releaseDispose()
  await assert.rejects(resetting, /doubao session stopped before its start completed/)

  assert.equal(peer.session.snapshot.state, 'idle', 'the reset must not write `new` over the new session')
  assert.equal(peer.session.sessionId, 'fake-session-1')
  assert.equal(peer.session.resumeSessionId, 'fake-session-1', 'the new pointer must survive the reset')
  const third = await peer.session.submit({ text: 'three', waitSeconds: 60 })
  assert.equal(third.kind, 'finished')
  assert.equal(third.sessionId, 'fake-session-1')
})

test('a dispose reaps a child still being prepared by openSessionNow', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  // Hold the last step of `openSessionNow` open. The child has spawned and opened its session, but
  // the prepared facts have not returned, so `dispose` has no adopted client to work from.
  let releaseApply
  const applyGate = new Promise((resolve) => { releaseApply = resolve })
  let enteredApply
  const applyEntered = new Promise((resolve) => { enteredApply = resolve })
  const originalApplyConfigured = peer.session.applyConfigured.bind(peer.session)
  peer.session.applyConfigured = async (target) => {
    enteredApply()
    await applyGate
    return originalApplyConfigured(target)
  }

  const pending = peer.session.submit({ text: 'stale', mode: 'send', waitSeconds: 60 })
  await applyEntered
  assert.equal(agent.children.length, 1)
  const child = agent.children[0]
  assert.equal(child.exited, false)

  await peer.session.dispose()
  assert.ok(child.exited, 'dispose must reap the in-flight child before it returns')
  assert.ok(child.sawCall('stdin.end') || child.sawCall('terminate'), 'the child must be torn down')
  assert.equal(peer.session.snapshot.state, 'dead')

  releaseApply()
  await assert.rejects(pending, /doubao session stopped before its start completed/)
})

test('two concurrent first submits share one start', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let releaseGate
  const gateReleased = new Promise((resolve) => { releaseGate = resolve })
  let enteredGate
  const gateEntered = new Promise((resolve) => { enteredGate = resolve })
  let gateCalls = 0
  peer.session.startGate = async (task) => {
    gateCalls += 1
    enteredGate()
    await gateReleased
    return task()
  }

  agent.answerText = 'ok'
  const first = peer.session.submit({ text: 'first', mode: 'send', waitSeconds: 60 })
  const second = peer.session.submit({ text: 'second', mode: 'send', waitSeconds: 60 })
  await gateEntered
  releaseGate()

  const [a, b] = await Promise.all([first, second])
  assert.equal(a.kind, 'accepted')
  assert.equal(b.kind, 'accepted')
  assert.equal(gateCalls, 1, 'only one start may enter the gate')
  assert.equal(agent.children.length, 1, 'one child must serve both submissions')
  await waitFor(() => agent.prompts.length === 2, { label: 'both messages to reach the single child' })
  assert.equal(agent.prompts.every(prompt => prompt.child === agent.children[0]), true)
})

test('a newSession replacement and an ordinary start take turns instead of overwriting each other', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let gateCalls = 0
  let releaseFirst
  const firstEntered = new Promise((resolve) => {
    peer.session.startGate = async (task) => {
      gateCalls += 1
      if (gateCalls === 1) {
        releaseFirst = resolve
        await new Promise((release) => { releaseFirst = release })
      }
      return task()
    }
  })
  void firstEntered

  agent.answerText = 'replacement'
  const replacing = peer.session.submit({ text: 'fresh', newSession: true, mode: 'send', waitSeconds: 60 })
  await waitFor(() => gateCalls === 1 && releaseFirst !== undefined, { label: 'the replacement to enter the gate' })

  // The ordinary call arrives while the replacement is still being built. It must wait for that
  // replacement instead of starting a second child and adopting it over the first one.
  const ordinary = peer.session.submit({ text: 'plain', mode: 'send', waitSeconds: 60 })
  await new Promise((resolve) => setTimeout(resolve, 10))
  assert.equal(gateCalls, 1, 'the ordinary call does not start while a replacement is in flight')
  assert.equal(agent.children.length, 0, 'nothing has spawned yet: the replacement is still inside the gate')

  releaseFirst()
  const [fresh, plain] = await Promise.all([replacing, ordinary])
  assert.equal(fresh.kind, 'accepted')
  assert.equal(plain.kind, 'accepted')
  assert.equal(agent.children.length, 1, 'one process serves both calls')
  assert.equal(peer.session.sessionId, 'fake-session-1')
  await waitFor(() => agent.prompts.length === 2, { label: 'both messages to reach the surviving child' })
  assert.equal(agent.prompts.every(prompt => prompt.child === agent.children[0]), true)
  assert.equal(agent.children.every(child => !child.exited || child === agent.children[0]), true)
})

test('adopting a prepared session releases the process it replaces', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.answerText = 'first'
  await peer.session.submit({ text: 'one', waitSeconds: 60 })
  const firstChild = agent.children[0]
  assert.equal(peer.session.sessionId, 'fake-session-1')

  // A caller that prepares a session and adopts it without going through `reset` must not leave the
  // process it replaced running with nobody holding it.
  const prepared = await peer.session.openSession({ cwd: FAKE_CWD })
  await peer.session.adopt(prepared)

  assert.equal(peer.session.sessionId, 'fake-session-2', 'the prepared conversation is the live one')
  assert.equal(peer.session.snapshot.state, 'idle')
  assert.ok(firstChild.exited, 'the replaced process must be reaped')
  assert.ok(firstChild.sawCall('stdin.end') || firstChild.sawCall('terminate'))
  assert.equal(agent.children.length, 2)

  agent.answerText = 'second'
  const next = await peer.session.submit({ text: 'two', waitSeconds: 60 })
  assert.equal(next.kind, 'finished')
  assert.equal(next.sessionId, 'fake-session-2')
  assert.equal(agent.children.length, 2, 'the live session is reused, not restarted')
})

test('a concurrent first submit that asks for a different start is refused, not merged', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let release
  const entered = new Promise((resolve) => {
    peer.session.startGate = async (task) => {
      resolve()
      await new Promise((done) => { release = done })
      return task()
    }
  })

  agent.answerText = 'ok'
  const first = peer.session.submit({ text: 'one', mode: 'send', waitSeconds: 60 })
  await entered

  // The running start opens a fresh conversation in FAKE_CWD. This caller asks to reload a named
  // conversation instead, so the running start's result would be the wrong session for it.
  await assert.rejects(
    peer.session.submit({ text: 'two', mode: 'send', resumeSessionId: 'some-other-conversation' }),
    /already starting for cwd[\s\S]*some-other-conversation/,
  )
  assert.equal(agent.children.length, 0, 'the refused call started nothing')

  release()
  assert.equal((await first).kind, 'accepted')
  assert.equal(agent.children.length, 1)
})

test('a concurrent first submit that asks for another working directory is refused', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let release
  const entered = new Promise((resolve) => {
    peer.session.startGate = async (task) => {
      resolve()
      await new Promise((done) => { release = done })
      return task()
    }
  })

  agent.answerText = 'ok'
  const first = peer.session.submit({ text: 'one', mode: 'send', waitSeconds: 60 })
  await entered

  // A real, different directory: the refusal happens before any directory check, but a test that
  // used a path that could never be started would not show that the difference is what refused it.
  const otherCwd = join(FAKE_CWD, 'src')
  await assert.rejects(
    peer.session.submit({ text: 'two', mode: 'send', cwd: otherCwd, waitSeconds: 60 }),
    /already starting for cwd/,
  )
  assert.equal(agent.children.length, 0, 'the refused call started nothing')

  release()
  assert.equal((await first).kind, 'accepted')
  assert.equal(agent.children.length, 1)
})

test('two concurrent replacements run one after the other and leave exactly one process', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  agent.answerText = 'first'
  await peer.session.submit({ text: 'one', waitSeconds: 60 })
  const original = agent.children[0]

  agent.answerText = 'ok'
  const [a, b] = await Promise.all([
    peer.session.submit({ text: 'fresh a', newSession: true, mode: 'send', waitSeconds: 60 }),
    peer.session.submit({ text: 'fresh b', newSession: true, mode: 'send', waitSeconds: 60 }),
  ])

  assert.equal(a.kind, 'accepted')
  assert.equal(b.kind, 'accepted')
  assert.equal(agent.children.length, 3, 'each replacement built its own process, one at a time')
  assert.equal(original.exited, true, 'the original conversation was retired')
  assert.equal(agent.children[1].exited, true, 'the replacement the later one superseded was retired too')
  assert.equal(agent.children[2].exited, false, 'exactly one process is left running')
  assert.equal(peer.session.sessionId, 'fake-session-3')
  assert.notEqual(peer.session.snapshot.state, 'dead', 'the surviving conversation is live')
  assert.equal(agent.children.filter(child => !child.exited).length, 1, 'no process is left unowned')
})

test('a concurrent first submit with no directory of its own reuses the running start', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let release
  const entered = new Promise((resolve) => {
    peer.session.startGate = async (task) => {
      resolve()
      await new Promise((done) => { release = done })
      return task()
    }
  })

  agent.answerText = 'ok'
  // The first caller names the directory; the second says nothing about it. Saying nothing means
  // "whatever this session uses", so the second is served by the start already running instead of
  // being refused for a difference it never asked for.
  const first = peer.session.submit({ text: 'one', mode: 'send', cwd: FAKE_CWD, waitSeconds: 60 })
  await entered
  const second = peer.session.submit({ text: 'two', mode: 'send', waitSeconds: 60 })
  release()

  const [a, b] = await Promise.all([first, second])
  assert.equal(a.kind, 'accepted')
  assert.equal(b.kind, 'accepted')
  assert.equal(agent.children.length, 1, 'both calls share the one child')
  await waitFor(() => agent.prompts.length === 2, { label: 'both messages to reach that child' })
})

test('a message that arrives during a replacement is not read as the retired conversation answer', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent, timeScale: 0.01 })
  t.after(() => peer.dispose())
  agent.hold = true

  // The old conversation is blocked on a question from doubao.
  const oldTurn = peer.session.submit({ text: 'old work', waitSeconds: 60 })
  await waitFor(() => agent.held.length === 1, { label: 'the old turn to start' })
  const asked = peer.session.handleToolCall('ask_parent', { question: 'which one?', timeout_seconds: 900 })
  await waitFor(() => peer.session.snapshot.state === 'asking', { label: 'the question to be pending' })

  // The replacement is held inside the start gate, which is the window this case is about.
  let releaseGate
  const gateHeld = new Promise((resolve) => { releaseGate = resolve })
  let enteredGate
  const gateEntered = new Promise((resolve) => { enteredGate = resolve })
  const innerGate = peer.session.startGate
  peer.session.startGate = async (task) => {
    enteredGate()
    await gateHeld
    return innerGate === undefined ? task() : innerGate(task)
  }

  const replacing = peer.session.submit({ text: 'start over', newSession: true, waitSeconds: 60 })
  await gateEntered

  // A message arriving here belongs to neither conversation: answering the old question would send
  // it into the history the replacement is discarding.
  // `interrupt: false` keeps this case about delivery: the question is which conversation the words
  // reach, not whether a cancel is confirmed.
  const arriving = peer.session.submit({ text: 'the second one', mode: 'send', interrupt: false, waitSeconds: 60 })
  const raced = await Promise.race([
    arriving.then(value => ({ value })),
    new Promise((resolve) => setTimeout(() => resolve({ pending: true }), 30)),
  ])
  assert.equal(raced.pending, true, 'the message waits for the replacement instead of answering the old question')

  releaseGate()
  // The replacement's own turn is held by the fake agent, so the call itself is awaited only far
  // enough to know the new conversation is the live one.
  void replacing
  await waitFor(() => peer.session.sessionId === 'fake-session-2', { label: 'the replacement to be adopted' })
  const delivered = await arriving
  assert.equal(delivered.kind, 'accepted')
  assert.equal(delivered.sessionId, 'fake-session-2', 'it is delivered to the conversation that replaced the old one')

  // The old question is released unanswered by the replacement, never answered with this message.
  const answer = await asked
  assert.notEqual(answer.answer, 'the second one', 'the arriving message must not become the old question answer')
  assert.equal(answer.timed_out, true, 'the retired conversation question is released as unanswered')

  await waitFor(() => agent.prompts.length === 2, { label: 'the message to reach the new conversation' })
  assert.equal(agent.prompts[1].child, agent.children[1], 'the message went to the new process')
  assert.equal(agent.children[0].exited, true, 'the old process is gone')
  void oldTurn
})

test('a replacement queued behind a start is refused after the session is disposed', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let releaseGate
  const gateHeld = new Promise((resolve) => { releaseGate = resolve })
  let enteredGate
  const gateEntered = new Promise((resolve) => { enteredGate = resolve })
  peer.session.startGate = async (task) => {
    enteredGate()
    await gateHeld
    return task()
  }

  const firstStart = peer.session.submit({ text: 'first', mode: 'send', waitSeconds: 60 })
  await gateEntered

  // This replacement is queued behind the start that is holding the turn.
  const queued = peer.session.submit({ text: 'fresh', newSession: true, mode: 'send', waitSeconds: 60 })
  await peer.session.dispose()
  releaseGate()

  await assert.rejects(queued, /doubao session stopped before its start completed/)
  await assert.rejects(firstStart, /doubao session stopped before its start completed/)
  assert.equal(peer.session.snapshot.state, 'dead')
  assert.equal(agent.children.length, 0, 'a start queued for a disposed session spawns nothing')
  assert.equal(peer.session.client, undefined)
})

test('a start queued behind another start is refused after the session is disposed', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())

  let releaseGate
  const gateHeld = new Promise((resolve) => { releaseGate = resolve })
  let enteredGate
  const gateEntered = new Promise((resolve) => { enteredGate = resolve })
  let gateCalls = 0
  peer.session.startGate = async (task) => {
    gateCalls += 1
    if (gateCalls === 1) {
      enteredGate()
      await gateHeld
    }
    return task()
  }

  const firstStart = peer.session.submit({ text: 'first', mode: 'send', waitSeconds: 60 })
  await gateEntered
  // A second start is queued behind the first one by the start turn, not by the gate.
  const secondStart = peer.session.submit({ text: 'second', mode: 'send', waitSeconds: 60 })
  await new Promise((resolve) => setTimeout(resolve, 5))
  await peer.session.dispose()
  releaseGate()

  await assert.rejects(secondStart, /doubao session stopped before its start completed/)
  await assert.rejects(firstStart, /doubao session stopped before its start completed/)
  assert.equal(agent.children.length, 0, 'nothing was started for a disposed session')
  assert.equal(peer.session.snapshot.state, 'dead')
})

test('a message sent while two replacements run lands on the conversation that survives them', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent })
  t.after(() => peer.dispose())
  agent.answerText = 'ok'

  // Hold the first replacement inside its start, so the message arrives while that one is in flight
  // and the second replacement is issued before the first can finish. That is the window in which a
  // single wait on `this.replacing` wakes up on the conversation the second one is about to retire.
  let releaseFirst
  const firstHeld = new Promise((resolve) => { releaseFirst = resolve })
  let enteredFirst
  const firstEntered = new Promise((resolve) => { enteredFirst = resolve })
  let gateCalls = 0
  peer.session.startGate = async (task) => {
    gateCalls += 1
    if (gateCalls === 1) {
      enteredFirst()
      await firstHeld
    }
    return task()
  }

  const first = peer.session.submit({ text: 'first fresh', newSession: true, mode: 'send', waitSeconds: 60 })
  await firstEntered
  // The message arrives while only the first replacement is in flight, so a single wait would settle
  // on that one. The second replacement is issued before the first can finish, which is what makes
  // that single wait insufficient.
  const message = peer.session.submit({ text: 'hello after both', mode: 'send', waitSeconds: 60 })
  const second = peer.session.submit({ text: 'second fresh', newSession: true, mode: 'send', waitSeconds: 60 })
  await new Promise((resolve) => setTimeout(resolve, 10))

  releaseFirst()
  const [a, b, sent] = await Promise.all([first, second, message])
  assert.equal(a.kind, 'accepted')
  assert.equal(b.kind, 'accepted')
  assert.equal(sent.kind, 'accepted')

  // Whichever conversation the replacements left behind is the one the message names and the one it
  // is actually sent on.
  const live = peer.session.sessionId
  assert.notEqual(live, undefined, 'a conversation is live once both replacements finished')
  assert.equal(sent.sessionId, live, 'the message names the surviving conversation')
  await waitFor(
    () => agent.prompts.some(prompt => prompt.text.includes('hello after both')),
    { label: 'the message to reach a process' },
  )
  const delivered = agent.prompts.find(prompt => prompt.text.includes('hello after both'))
  assert.equal(agent.children.indexOf(delivered.child), agent.children.length - 1, 'it went to the surviving process')
  assert.equal(delivered.child.exited, false)
})

test('a message that arrives during two replacements still answers no retired question', async (t) => {
  const agent = new FakeAcpAgent()
  const peer = createPeer({ agent, timeScale: 0.01 })
  t.after(() => peer.dispose())
  agent.hold = true

  const oldTurn = peer.session.submit({ text: 'old work', waitSeconds: 60 })
  await waitFor(() => agent.held.length === 1, { label: 'the old turn to start' })
  const asked = peer.session.handleToolCall('ask_parent', { question: 'which one?', timeout_seconds: 900 })
  await waitFor(() => peer.session.snapshot.state === 'asking', { label: 'the question to be pending' })
  // Only the old turn stays on the wire. The replacements' own turns answer normally, so their
  // `replacing` slots clear and the message has something to wait for.
  agent.hold = false

  let releaseSecond
  const secondHeld = new Promise((resolve) => { releaseSecond = resolve })
  let enteredSecond
  const secondEntered = new Promise((resolve) => { enteredSecond = resolve })
  let gateCalls = 0
  peer.session.startGate = async (task) => {
    gateCalls += 1
    if (gateCalls === 2) {
      enteredSecond()
      await secondHeld
    }
    return task()
  }

  const first = peer.session.submit({ text: 'fresh one', newSession: true, waitSeconds: 60 })
  const second = peer.session.submit({ text: 'fresh two', newSession: true, waitSeconds: 60 })
  await secondEntered

  const message = peer.session.submit({ text: 'the second one', mode: 'send', interrupt: false, waitSeconds: 60 })
  const early = await Promise.race([
    message.then(value => ({ value })),
    new Promise((resolve) => setTimeout(() => resolve({ pending: true }), 30)),
  ])
  assert.equal(early.pending, true, 'the message waits for both replacements, not just the first')

  releaseSecond()
  void first
  void second
  const sent = await message
  assert.equal(sent.kind, 'accepted')
  assert.equal(sent.sessionId, peer.session.sessionId, 'it names the conversation that survived both')

  const answer = await asked
  assert.notEqual(answer.answer, 'the second one', 'the retired question must not read this message as its answer')
  assert.equal(answer.timed_out, true)
  await waitFor(
    () => agent.prompts.some(prompt => prompt.text.includes('the second one')),
    { label: 'the message to reach the surviving conversation' },
  )
  void oldTurn
})
