// What the parent model reads back from `doubao_status`, `doubao_wait`, and `doubao_interrupt`.
//
// A status line that hides the session id, the effort, or the closing source leaves the parent unable
// to resume a crashed conversation, unable to confirm a setting took effect, and unable to tell a
// rule that worked from one that was bypassed. The wait and interrupt renderers are here for the same
// reason as the values behind them: a caller reads the sentence, not the object.

import assert from 'node:assert/strict'
import test from 'node:test'
import { executeStatus, interruptDefinition, sendDefinition, statusDefinition, waitDefinition } from '../../src/tools.mjs'

/**
 * Render one `doubao_status` value the way the model sees it.
 * @param {object} value - canonical tool value.
 * @returns {string} the rendered text.
 */
function status (value) {
  return statusDefinition({}).output.render({}, value)[0].text
}

/**
 * Render one `doubao_wait` value.
 * @param {object} value - canonical tool value.
 * @returns {string} the rendered text.
 */
function waitText (value) {
  return waitDefinition({}).output.render({}, value)[0].text
}

/**
 * Render one `doubao_interrupt` value.
 * @param {object} value - canonical tool value.
 * @returns {string} the rendered text.
 */
function interruptText (value) {
  return interruptDefinition({}).output.render({}, value)[0].text
}

/** One session row as `snapshot` publishes it, with every field the renderer reads. */
const ROW = {
  name: 'default',
  sessionId: '3e3bdff2-1111-4222-8333-444455556666',
  cwd: 'D:\\work',
  model: 'person-deepseek-v4-1-flash-261017',
  effort: 'high',
  sessionMode: 'plan',
  state: 'running',
  pendingAsk: null,
  queued: 2,
  pendingSteer: 1,
  steerDropped: 0,
  charterVersion: 5,
  closingSource: 'duplicate',
  configMismatch: null,
  approvalUnavailable: null,
  undelivered: 0,
  usage: { used: 1200, size: 8000 },
  lastTool: 'read peer-session.mjs',
  toolCalls: 7,
  planTail: [{ content: '读代码', status: 'completed' }, { content: '写测试', status: 'in_progress' }],
  bridgePrefix: 'mcp__acp_3e3bdff2f562407c__',
  imagesUnavailable: 'doubao did not advertise image prompt support',
  lastActivityAt: 1,
  lastError: null,
  live: true,
}

test('a status row carries the id, the settings, and the closing source', () => {
  const text = status({
    sessions: [ROW],
    live: 1,
    maxLiveSessions: 4,
    bridge: { listening: true, connections: 1, lastError: null },
  })

  assert.match(text, /live 1\/4/, 'the parallel-process cap is on the first line')
  assert.match(text, /default: running/)
  assert.match(text, /id 3e3bdff2-1111-4222-8333-444455556666/, 'the id is what a resume call needs')
  assert.match(text, /effort high/, 'the effort in force, not the one configured')
  assert.match(text, /session mode plan/, 'the ACP session mode, on its own axis from effort')
  assert.match(text, /charter v5/)
  assert.match(text, /closing duplicate/, 'how the last closing was chosen')
  assert.match(text, /tools 7/)
  assert.match(text, /unread mid-turn 1/)
  assert.match(text, /context 1200\/8000/)
  assert.match(text, /bridge mcp__acp_3e3bdff2f562407c__/)
  assert.match(text, /images unavailable/)
  assert.match(text, /plan: completed 读代码 → in_progress 写测试/)
  assert.match(text, /Bridge: listening · connections 1/)
})

test('a dead row says what to do about it, and omits nothing that is known', () => {
  const text = status({
    sessions: [{ ...ROW, state: 'dead', live: false, lastError: 'doubao exited (code 3)' }],
    bridge: { listening: true, connections: 0, lastError: null },
  })

  assert.match(text, /dead: no process, close it to free the name/)
  assert.match(text, /last error: doubao exited \(code 3\)/)
})

test('a dead row shows the resume id, the exit class, and the next step', () => {
  const text = status({
    sessions: [{
      ...ROW,
      state: 'dead',
      live: false,
      sessionId: null,
      resumeSessionId: 'resume-me-1',
      loginRequired: true,
      lastExit: { code: 4, signal: null, classified: 'login-required', at: 1 },
      lastError: 'doubao exited (code 4): the login has expired',
    }],
    bridge: { listening: true, connections: 0, lastError: null },
  })

  assert.match(text, /id resume-me-1/, 'the id a resume call needs is on the dead row')
  assert.match(text, /last exit: code 4 \(login required\)/, 'the exit is classified, not just numbered')
  assert.match(text, /run doubao login/, 'and the next step is named')
  assert.match(text, /resume: login required/)
  assert.equal(text.match(/id resume-me-1/g).length, 1, 'the id is rendered once, not twice')
})

test('a shared-service exit says a retry is safe and the id is preserved', () => {
  const text = status({
    sessions: [{
      ...ROW,
      state: 'dead',
      live: false,
      sessionId: null,
      resumeSessionId: 'resume-me-2',
      loginRequired: false,
      lastExit: { code: 3, signal: null, classified: 'shared-service-lost', at: 1 },
    }],
    bridge: { listening: true, connections: 0, lastError: null },
  })

  assert.match(text, /last exit: code 3 \(shared service lost\)/)
  assert.match(text, /safe to retry/)
  assert.match(text, /resume: available/)
})

test('a dead row with no id left says resume is unavailable', () => {
  const text = status({
    sessions: [{ ...ROW, state: 'dead', live: false, sessionId: null, resumeSessionId: null, loginRequired: false }],
    bridge: { listening: true, connections: 0, lastError: null },
  })

  assert.match(text, /resume: unavailable/)
  assert.doesNotMatch(text, /id null/, 'no id is rendered as a literal null')
})

test('a history-only row says its retained id is unusable', () => {
  const text = status({
    sessions: [{
      ...ROW,
      state: 'dead',
      live: false,
      sessionId: null,
      resumeSessionId: 'history-only-1',
      loginRequired: true,
      unusable: 'stop-unconfirmed',
      lastError: 'doubao reported stop_unconfirmed; start a new conversation with newSession: true',
    }],
    bridge: { listening: true, connections: 0, lastError: null },
  })

  assert.match(text, /id history-only-1/, 'the retained id remains visible for the record')
  assert.match(text, /resume: unusable/)
  assert.doesNotMatch(text, /resume: available/)
  assert.doesNotMatch(text, /resume: login required/, 'history-only takes precedence over a stale login error')
  assert.match(text, /newSession: true/, 'the error and recovery state give the same next step')
})

test('an empty table says so instead of rendering nothing', () => {
  const text = status({
    sessions: [],
    live: 0,
    maxLiveSessions: 4,
    bridge: { listening: false, connections: null, lastError: null },
  })
  assert.match(text, /live 0\/4/)
  assert.match(text, /No doubao conversations are live/)
  assert.match(text, /Bridge: not listening · connections unknown/)
})

test('a wait reports whether anything happened, and where the words go', () => {
  assert.match(waitText({ session: 'default', timedOut: true, state: 'running' }), /Nothing arrived.*still running/s)
  assert.match(waitText({ session: 'default', timedOut: false, state: 'idle' }), /read it there/)
})

test('an interrupt distinguishes "stopped it" from "nothing to stop"', () => {
  assert.match(interruptText({ session: 'default', interrupted: true, state: 'idle' }), /stopped the turn/)
  assert.match(interruptText({ session: 'default', interrupted: false, state: 'idle' }), /nothing to stop/)
  assert.match(interruptText({ session: 'other', interrupted: false, state: 'absent' }), /No doubao conversation named other/)
})

test('an interrupt distinguishes a confirmed stop from one the agent never confirmed', () => {
  assert.match(
    interruptText({ session: 'default', interrupted: true, confirmed: true, state: 'idle' }),
    /stopped the turn/,
  )
  assert.match(
    interruptText({ session: 'default', interrupted: true, confirmed: false, state: 'running' }),
    /did not confirm the stop; the turn may still be running/,
  )
  // A value from an older build carries no flag; the stop was reported as done then, so the sentence
  // stays the one that build would have produced.
  assert.match(interruptText({ session: 'default', interrupted: true, state: 'idle' }), /stopped the turn/)
})

test('an accepted send and a close both render the conversation id when they have one', () => {
  assert.match(
    sendDefinition({}).output.render({}, {
      session: 'default', kind: 'accepted', queued: false, sessionId: 'abc-123',
    })[0].text,
    /id abc-123/,
  )
  const closed = sendDefinition({}).output.render({}, {
    session: 'default', kind: 'closed', resumeSessionId: 'abc-123',
  })[0].text
  assert.match(closed, /stopped/)
  assert.match(closed, /abc-123/)
})

test('a failed send names the session id a resume call needs', () => {
  const text = sendDefinition({}).output.render({}, {
    session: 'default',
    kind: 'error',
    text: 'doubao exited (code 3)',
    sessionId: '3e3bdff2-1111-4222-8333-444455556666',
  })[0].text

  assert.match(text, /doubao exited \(code 3\)/)
  assert.match(text, /id 3e3bdff2-1111-4222-8333-444455556666/)
})

test('a filtered status still reports the whole session live count', async () => {
  const snapshot = (name, state) => ({
    name,
    state,
    sessionId: null,
    cwd: null,
    model: null,
    effort: null,
    sessionMode: null,
    pendingAsk: null,
    queued: 0,
    queueDropped: 0,
    pendingSteer: 0,
    steerDropped: 0,
    charterVersion: 5,
    closingSource: null,
    configMismatch: null,
    approvalUnavailable: null,
    undelivered: 0,
    usage: null,
    lastTool: null,
    toolCalls: 0,
    planTail: [],
    bridgePrefix: null,
    imagesUnavailable: null,
    lastActivityAt: 0,
    lastError: null,
  })
  const agent = { id: 'agent-status', session: { header: { id: 'session-status' } } }
  const sessions = new Map([
    ['session-status:a', { name: 'a', snapshot: snapshot('a', 'idle') }],
    ['session-status:b', { name: 'b', snapshot: snapshot('b', 'running') }],
  ])

  const value = await executeStatus({ session: 'a' }, { sessions, config: { maxLiveSessions: 4 }, agent })

  assert.equal(value.sessions.length, 1, 'the filter still limits the listed rows')
  assert.equal(value.live, 2, 'the cap display counts every live process of the DSH session')
})
