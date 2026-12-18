// What `doubao_send` does to the session table when it closes or fails.
//
// The table must stay consistent across these endings:
//
//   - Closing a conversation goes through the plugin's own close path and starts nothing, so the
//     bridge token and stored pointer do not outlive the conversation and a reopened name cannot
//     inherit them.
//   - A session whose very first start failed leaves no row behind, so the name is not kept occupied
//     and `doubao_status` does not report a peer that never existed. A failure on a conversation
//     that is already open keeps its row.

import assert from 'node:assert/strict'
import test from 'node:test'
import { apply } from '../../src/index.mjs'
import { executeSend, sendDefinition } from '../../src/tools.mjs'
import { FakeAcpAgent } from '../support/fake-acp.mjs'
import { createPeer } from '../support/peer-fixture.mjs'
import { createFakeRuntime } from '../support/fake-runtime.mjs'
import { waitFor } from '../support/wait.mjs'

/** The calling agent these tests pretend to be. */
const AGENT = { id: 'fake-parent' }

/**
 * A recording cordis context, the same shape the plugin wiring tests use: enough services for
 * `apply` to register its tools and run a real fake child, and a `recordings` sink that exposes the
 * live session table.
 * @param {FakeAcpAgent} agent - the fake child owner.
 * @returns {object} the context with its recordings.
 */
function createContext (agent) {
  const runtime = createFakeRuntime(agent)
  const tools = []
  const disposers = []
  const context = {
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
  return context
}

test('closing a conversation goes through the plugin close path and starts nothing', async () => {
  const closed = []
  const created = []
  const outcome = await executeSend({ mode: 'close', session: 'work' }, {
    sessions: new Map(),
    agent: AGENT,
    config: {},
    sessionFor: (_agent, name) => {
      created.push(name)
      throw new Error('close must not create a session')
    },
    closeSession: async (key) => { closed.push(key) },
    parentCwd: async () => 'D:\\work',
  })

  assert.deepEqual(closed, ['fake-parent:work'], 'the key is the one the table uses')
  assert.deepEqual(created, [], 'a close on a name that does not exist is still a close')
  assert.deepEqual(outcome, { session: 'work', kind: 'closed' })
})

test('a first start that fails leaves no row behind', async () => {
  const dropped = []
  const sessions = new Map()
  const session = {
    name: 'default',
    status: 'new',
    cwd: undefined,
    submit: async () => { throw new Error('the handshake was refused') },
  }

  await assert.rejects(
    executeSend({ message: 'hi' }, {
      sessions,
      agent: AGENT,
      config: {},
      sessionFor: () => {
        sessions.set('fake-parent:default', session)
        return session
      },
      dropSession: (key) => {
        dropped.push(key)
        sessions.delete(key)
      },
      parentCwd: async () => 'D:\\work',
    }),
    /the handshake was refused/,
  )

  assert.deepEqual(dropped, ['fake-parent:default'])
  assert.equal(sessions.size, 0, 'the name is free for the next call')
})

test('a failure on a conversation that is already open keeps its row', async () => {
  const dropped = []
  const sessions = new Map()
  const session = {
    name: 'default',
    status: 'idle',
    cwd: 'D:\\work',
    submit: async () => { throw new Error('doubao reported session_busy') },
  }
  sessions.set('fake-parent:default', session)

  await assert.rejects(
    executeSend({ message: 'hi' }, {
      sessions,
      agent: AGENT,
      config: {},
      sessionFor: () => session,
      dropSession: (key) => {
        dropped.push(key)
        sessions.delete(key)
      },
      parentCwd: async () => 'D:\\work',
    }),
    /session_busy/,
  )

  assert.deepEqual(dropped, [], 'an open conversation is still the one the parent will talk to')
  assert.equal(sessions.size, 1)
})

test('close returns the resume id the plugin close path hands back', async () => {
  const outcome = await executeSend({ mode: 'close', session: 'work' }, {
    sessions: new Map(),
    agent: AGENT,
    config: {},
    sessionFor: () => { throw new Error('close must not create a session') },
    closeSession: async () => 'doubao-conversation-1',
    parentCwd: async () => 'D:\\work',
  })

  assert.deepEqual(outcome, {
    session: 'work',
    kind: 'closed',
    resumeSessionId: 'doubao-conversation-1',
  })
})

test('newSession and resumeSessionId together are refused before any session is touched', async () => {
  let touched = 0
  await assert.rejects(
    executeSend({ message: 'hi', newSession: true, resumeSessionId: 'doubao-conversation-1' }, {
      sessions: new Map(),
      agent: AGENT,
      config: {},
      sessionFor: () => { touched += 1; throw new Error('must not be reached') },
      parentCwd: async () => 'D:\\work',
    }),
    /newSession: true and resumeSessionId disagree/,
  )
  assert.equal(touched, 0, 'the refusal happens before a session is created')
})

test('an interrupted submit carries the confirmed stop in await and send modes', async (t) => {
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  await peer.session.submit({ text: 'first', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the first turn to start' })

  peer.agent.hold = false
  const finished = await peer.session.submit({ text: 'redirect', waitSeconds: 60 })
  assert.equal(finished.interrupted, true)
  assert.equal(finished.confirmed, true)

  peer.agent.hold = true
  await peer.session.submit({ text: 'second', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the second turn to start' })
  const accepted = await peer.session.submit({ text: 'redirect again', mode: 'send' })
  assert.equal(accepted.interrupted, true)
  assert.equal(accepted.confirmed, true)

  const queued = await peer.session.submit({ text: 'queued', mode: 'send', interrupt: false })
  assert.equal(queued.interrupted, undefined)
  assert.equal(queued.confirmed, undefined, 'a call that did not interrupt has no stop confirmation')
})

test('executeSend exposes confirmed only with an interrupted outcome', async () => {
  const makeSession = (outcome) => ({
    name: 'default',
    status: 'idle',
    cwd: 'D:\\work',
    submit: async () => outcome,
  })
  const base = { kind: 'accepted', queued: false, confirmed: true }
  const sessions = new Map()
  const deps = {
    sessions,
    agent: AGENT,
    config: {},
    parentCwd: async () => 'D:\\work',
  }

  const interrupted = await executeSend({ message: 'hi', mode: 'send' }, {
    ...deps,
    sessionFor: () => makeSession({ ...base, interrupted: true }),
  })
  assert.equal(interrupted.confirmed, true)

  const delivered = await executeSend({ message: 'hi', mode: 'send' }, {
    ...deps,
    sessionFor: () => makeSession(base),
  })
  assert.equal(delivered.confirmed, undefined)
})

test('a close of a history-only conversation returns no reload id and says why', async (t) => {
  const context = createContext(new FakeAcpAgent())
  t.after(() => context.dispose())
  apply(context, {})
  const send = context.recordings.tools.find(definition => definition.name === 'doubao_send')
  const agent = { id: 'plugin-parent', session: { header: { id: 'plugin-session' } } }
  const exec = (args) => send.execute(args, { agent, signal: new AbortController().signal })

  await exec({ message: 'hello' })
  const session = [...context.recordings.sessions.values()][0]
  assert.equal(session.resumeSessionId, 'fake-session-1')
  session.unusable = 'stop-unconfirmed'

  const outcome = await exec({ mode: 'close' })
  assert.equal(outcome.kind, 'closed')
  assert.equal(outcome.resumeSessionId, undefined, 'a history-only id is not offered as reloadable')
  assert.equal(outcome.unusable, 'stop-unconfirmed')
  const text = send.output.render({}, { session: 'default', ...outcome })[0].text
  assert.match(text, /history-only/)
  assert.doesNotMatch(text, /can still be reloaded with resumeSessionId/)
})

test('a close result that carries unusable renders the history-only warning', () => {
  const text = sendDefinition({}).output.render({}, {
    session: 'default',
    kind: 'closed',
    unusable: 'stop-unconfirmed',
  })[0].text
  assert.match(text, /history-only/)
  assert.match(text, /cannot be reloaded/)
  assert.match(text, /newSession: true/)
})

test('the declared resumeSessionId field is the close path\'s, and every other ending uses sessionId', async () => {
  // The schema offers `resumeSessionId`, so the implementation has to fill it somewhere. A close is
  // that place: the process is gone, so the id the caller needs to reload the conversation can only
  // travel in the tool value. Every other ending leaves the peer running and reports the same id as
  // `sessionId`, which is what the renderer already reads.
  const declared = Object.keys(sendDefinition({}).output.schema.properties)
  assert.ok(declared.includes('resumeSessionId'), 'the field is part of the contract')

  const closed = await executeSend({ mode: 'close', session: 'work' }, {
    sessions: new Map(),
    agent: AGENT,
    config: {},
    sessionFor: () => { throw new Error('close must not create a session') },
    closeSession: async () => 'doubao-conversation-1',
    parentCwd: async () => 'D:\\work',
  })
  assert.equal(closed.resumeSessionId, 'doubao-conversation-1', 'the close path fills the field')

  for (const kind of ['finished', 'message', 'asked', 'timeout', 'accepted', 'error']) {
    const outcome = await executeSend({ message: 'hi' }, {
      sessions: new Map(),
      agent: AGENT,
      config: {},
      sessionFor: () => ({
        name: 'default',
        status: 'idle',
        cwd: 'D:\\work',
        submit: async () => ({ kind, sessionId: 'doubao-conversation-1', text: 'ok' }),
      }),
      parentCwd: async () => 'D:\\work',
    })
    assert.equal(outcome.kind, kind)
    assert.equal(outcome.sessionId, 'doubao-conversation-1', `${kind} reports the id as sessionId`)
    assert.equal(outcome.resumeSessionId, undefined, `${kind} has no second copy of the same id`)
  }
})

test('an unconfirmed stop refuses the message, so no accepted value can carry it', async () => {
  // `renderSendOutcome` used to have an accepted branch for `confirmed === false`. It could never run:
  // a stop the agent never confirmed is refused inside `submit`, before anything is queued or sent, so
  // the caller reads an error instead of an accepted value. This pins both halves of that contract.
  const sessions = new Map()
  const refusal = new Error(
    'doubao did not confirm the stop; the message was not sent. '
    + 'Retry with interrupt: false to queue it, or start a new conversation with newSession: true.',
  )
  const session = {
    name: 'default',
    status: 'idle',
    cwd: 'D:\\work',
    submit: async () => { throw refusal },
  }
  sessions.set('fake-parent:default', session)

  await assert.rejects(
    executeSend({ message: 'hi', mode: 'send' }, {
      sessions,
      agent: AGENT,
      config: {},
      sessionFor: () => session,
      parentCwd: async () => 'D:\\work',
    }),
    /did not confirm the stop/,
  )
  assert.equal(sessions.size, 1, 'the open conversation keeps its row for the retry the error names')
})

test('an interrupted accepted value renders the dropped turn whatever confirmed says', () => {
  const render = (value) => sendDefinition({}).output.render({}, { session: 'default', ...value })[0].text
  const base = { kind: 'accepted', queued: false, interrupted: true }
  const text = render({ ...base, confirmed: true })

  assert.match(text, /dropped the turn it was running/)
  assert.equal(render({ ...base, confirmed: false }), text, 'the flag no longer picks a different sentence')
  assert.doesNotMatch(text, /did not confirm the stop/, 'that sentence belongs to the refusal, not to a value')
})

test('an unconfirmed stop really is unreachable through submit, not just through the renderer', async (t) => {
  // The unit-level refusal above is stubbed. This runs the real `PeerSession.submit` against an agent
  // that ignores `session/cancel`, which is the only way to reach an unconfirmed stop.
  const peer = createPeer({ timeScale: 0.01 })
  t.after(() => peer.dispose())
  peer.agent.hold = true
  peer.agent.holdCancels = true
  await peer.session.submit({ text: 'first', mode: 'send' })
  await waitFor(() => peer.agent.held.length === 1, { label: 'the first turn to start' })

  const before = peer.agent.prompts.length
  await assert.rejects(
    peer.session.submit({ text: 'redirect', mode: 'send', interrupt: true }),
    /did not confirm the stop/,
  )
  assert.equal(peer.agent.prompts.length, before, 'nothing reached the wire')
  assert.equal(peer.session.queue.length, 0, 'and nothing was queued behind the refusal')
})
