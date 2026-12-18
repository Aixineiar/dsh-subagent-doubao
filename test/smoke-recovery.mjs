// Recovery smoke for the three failures that need different operator actions.
//
// The default run uses the real ACP client and PeerSession with the fake ACP child, so it needs no
// doubao login and cannot turn an unavailable real account into a fake PASS. Set
// DOUBAO_RECOVERY_REAL=1 to add a real-channel availability probe. Fault injection stays on the fake
// channel because expiring an account or breaking the local shared service is not a smoke-test step.

import assert from 'node:assert/strict'
import { FakeAcpAgent } from './support/fake-acp.mjs'
import { createPeer, FAKE_CWD } from './support/peer-fixture.mjs'
import { waitFor } from './support/wait.mjs'

// This is a standalone smoke command. A broad `node --test` must not start its optional real probe.
if (process.env.NODE_TEST_CONTEXT !== undefined) {
  console.error('test/smoke-recovery.mjs is a standalone smoke; run `npm run smoke:recovery`')
  process.exit(0)
}

const results = []

/** Record one completed check. */
function record (status, name, detail) {
  results.push({ status, name })
  console.log(`${status}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/** Run one isolated fake scenario and keep a failure from hiding the other scenarios. */
async function scenario (name, check) {
  try {
    const detail = await check()
    record('PASS', name, detail)
  } catch (error) {
    record('FAIL', name, error instanceof Error ? error.stack : String(error))
  }
}

/** Open a fake conversation and wait until its first turn has completely left the pump. */
async function openPeer (options = {}) {
  const peer = createPeer({ timeScale: 0.01, ...options })
  await peer.session.submit({ text: 'open recovery smoke', waitSeconds: 30 })
  await waitFor(() => peer.session.snapshot.state === 'idle', { label: 'the opening turn' })
  assert.equal(peer.session.sessionId, 'fake-session-1')
  return peer
}

await scenario('startup disconnect retries before the prompt is sent', async () => {
  const agent = new FakeAcpAgent()
  agent.crashOnStart(0, { code: 3 })
  const peer = createPeer({ agent, timeScale: 0.01 })
  try {
    const outcome = await peer.session.submit({ text: 'survive one startup disconnect', waitSeconds: 30 })

    assert.equal(outcome.kind, 'finished')
    assert.equal(outcome.sessionId, 'fake-session-1')
    assert.equal(agent.children.length, 2, 'the failed child is replaced once')
    assert.equal(agent.children[0].exited, true)
    assert.equal(agent.children[1].exited, false)
    assert.equal(agent.prompts.length, 1, 'the prompt is sent only after a session opens')
    assert.equal(peer.session.snapshot.lastError, null)
    return `children ${agent.children.length}, prompts ${agent.prompts.length}, id ${outcome.sessionId}`
  } finally {
    await peer.dispose()
  }
})

await scenario('login failure keeps the id and the stored pointer', async () => {
  let stored = { sessionId: 'stored-recovery-id', cwd: FAKE_CWD }
  let forgotten = 0
  const peer = createPeer({
    timeScale: 0.01,
    recall: async () => stored,
    forget: async () => { forgotten += 1; stored = undefined },
  })
  try {
    peer.agent.failLoadSessionAuthOn(0)
    await assert.rejects(
      peer.session.submit({ text: 'reload while logged out', waitSeconds: 30 }),
      /doubao login/,
    )

    assert.equal(peer.session.resumeSessionId, 'stored-recovery-id')
    assert.equal(stored?.sessionId, 'stored-recovery-id')
    assert.equal(forgotten, 0)
    assert.equal(peer.session.snapshot.loginRequired, true)

    // The fake's next child answers session/load normally, which models a completed doubao login.
    peer.agent.answerText = 'reloaded after login'
    const retried = await peer.session.submit({ text: 'retry after login', waitSeconds: 30 })
    assert.equal(retried.kind, 'finished')
    assert.equal(retried.sessionId, 'stored-recovery-id')
    assert.equal(peer.session.snapshot.loginRequired, false)
    assert.equal(forgotten, 0)
    assert.equal(peer.agent.frames.filter(frame => frame.method === 'session/new').length, 0)
    assert.equal(peer.agent.frames.filter(frame => frame.method === 'session/load').length, 2)
    return `id ${retried.sessionId}, forget calls ${forgotten}`
  } finally {
    await peer.dispose()
  }
})

await scenario('stop_unconfirmed requires and accepts a fresh session', async () => {
  const peer = await openPeer()
  try {
    const oldId = peer.session.sessionId
    peer.agent.rejectStopUnconfirmed()
    const failed = await peer.session.submit({ text: 'hit stop_unconfirmed', waitSeconds: 30 })
    assert.equal(failed.kind, 'error')
    assert.match(failed.text, /newSession: true/)
    await waitFor(() => peer.session.snapshot.state === 'dead', { label: 'the history-only state' })
    assert.equal(peer.session.resumeSessionId, oldId)

    await assert.rejects(
      peer.session.submit({ text: 'retry the unusable id', waitSeconds: 30 }),
      /newSession: true/,
    )

    peer.agent.answerText = 'fresh session works'
    const fresh = await peer.session.submit({ text: 'start fresh', newSession: true, waitSeconds: 30 })
    assert.equal(fresh.kind, 'finished')
    assert.equal(fresh.sessionId, 'fake-session-2')
    assert.notEqual(fresh.sessionId, oldId)
    assert.equal(peer.session.snapshot.state, 'idle')
    return `old id ${oldId}, new id ${fresh.sessionId}`
  } finally {
    await peer.dispose()
  }
})

/** Check a real CLI only when the operator explicitly opts in. */
async function realChannelProbe () {
  const [{ Config }, { PeerSession }, { createFakeParent }, { nodeRuntime }] = await Promise.all([
    import('../src/index.mjs'),
    import('../src/peer-session.mjs'),
    import('./support/fake-parent.mjs'),
    import('./runtime.mjs'),
  ])
  const defaults = Config({})
  const session = new PeerSession({
    name: 'recovery-real',
    parent: createFakeParent(),
    parentName: 'lead',
    config: {
      ...defaults,
      doubaoExe: process.env.DOUBAO_EXE ?? defaults.doubaoExe,
      args: ['-y'],
      cwd: process.cwd(),
      waitSeconds: 45,
      notifyUnexpectedExit: false,
    },
    runtime: nodeRuntime(),
    mcpServers: () => [],
    onStderr: () => {},
  })
  try {
    const outcome = await session.submit({ text: '只回复 ok', waitSeconds: 45 })
    assert.equal(outcome.kind, 'finished')
    assert.equal(typeof outcome.sessionId, 'string')
    assert.notEqual(outcome.sessionId, '')
    return `id ${outcome.sessionId}`
  } finally {
    await session.dispose()
  }
}

if (process.env.DOUBAO_RECOVERY_REAL !== '1') {
  record('SKIPPED', 'real doubao channel availability', 'set DOUBAO_RECOVERY_REAL=1 to enable')
} else {
  try {
    record('PASS', 'real doubao channel availability', await realChannelProbe())
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error)
    if (/Authentication required|Run doubao login|login_required|ENOENT|auth_unavailable|shared service|local runtime|共享服务|断开连接/i.test(detail)) {
      record('SKIPPED', 'real doubao channel availability', detail)
    } else {
      record('FAIL', 'real doubao channel availability', detail)
    }
  }
}

const passed = results.filter(result => result.status === 'PASS').length
const failed = results.filter(result => result.status === 'FAIL').length
const skipped = results.filter(result => result.status === 'SKIPPED').length
console.log(`\nSummary: PASS ${passed}, FAIL ${failed}, SKIPPED ${skipped}`)
process.exitCode = failed === 0 ? 0 : 1
