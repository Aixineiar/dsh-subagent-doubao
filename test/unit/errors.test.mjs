// What each doubao failure is taken to mean.
//
// Three paths read a failure and each one acts on the answer: the exit path decides whether the
// stored conversation pointer survives, the load path decides whether the pointer may be forgotten,
// and the prompt path decides whether the turn is retried or the session declared history-only.
// These tables pin the mapping, including the two exit codes doubao's router assigns and the
// fallback to the human-readable strings that the codes are the shorthand for.

import assert from 'node:assert/strict'
import test from 'node:test'
import {
  EXIT_LOGIN_REQUIRED,
  EXIT_SHARED_SERVICE_LOST,
  classifyExit,
  classifyLoadError,
  classifyPromptError,
  exitErrorText,
} from '../../src/errors.mjs'

/**
 * Build the SDK-shaped rejection a router failure arrives as.
 * @param {string} message - the error message.
 * @param {object} [extra] - fields to attach; `reason` goes under `data`.
 * @returns {Error} the rejection.
 */
function routerError (message, extra = {}) {
  const { reason, ...rest } = extra
  const error = Object.assign(new Error(message), rest)
  if (reason !== undefined) error.data = { reason }
  return error
}

test('classifyExit reads the exit code, the signal, and the stderr fallback', () => {
  const cases = [
    // doubao's router maps an expired login to this code, so the code alone decides.
    { name: 'code 4 is a lost login', info: { code: EXIT_LOGIN_REQUIRED, stderr: '' }, want: 'login-required' },
    // The same failure also arrives as plain text on some builds, with no code to read.
    {
      name: 'the login text without a code',
      info: { code: 1, stderr: 'Authentication required: Run doubao login to continue' },
      want: 'login-required',
    },
    {
      name: 'code 3 is the shared service',
      info: { code: EXIT_SHARED_SERVICE_LOST, stderr: '' },
      want: 'shared-service-lost',
    },
    {
      name: 'the shared-service text without a code',
      info: { code: 1, stderr: 'auth_unavailable: could not reach the shared service' },
      want: 'shared-service-lost',
    },
    // Code 0 with no signal is the one exit that is a normal end, so the id stays reloadable.
    { name: 'code 0 is a clean stop', info: { code: 0, signal: null, stderr: '' }, want: 'stopped' },
    // Killed by a signal: the code is null or the signal is set, and neither is a clean stop.
    { name: 'a signal alone is a crash', info: { code: null, signal: 'SIGKILL', stderr: '' }, want: 'crashed' },
    { name: 'a signal next to code 0 is still a crash', info: { code: 0, signal: 'SIGTERM' }, want: 'crashed' },
    { name: 'any other code is a crash', info: { code: 1, stderr: 'boom' }, want: 'crashed' },
    // The login class outranks the shared-service class, so a message naming both keeps the action
    // the caller has to take first.
    {
      name: 'login text wins over shared-service text',
      info: { code: 3, stderr: 'Authentication required: Run doubao login' },
      want: 'login-required',
    },
  ]

  for (const { name, info, want } of cases) {
    assert.equal(classifyExit(info), want, name)
  }
})

test('classifyExit treats a missing argument as a crash, not as a clean stop', () => {
  assert.equal(classifyExit(), 'crashed')
  assert.equal(classifyExit({}), 'crashed')
})

test('classifyLoadError says what a rejected reload means for the stored pointer', () => {
  const cases = [
    {
      name: 'the router reason names the login',
      error: routerError('could not load', { reason: 'login_required' }),
      want: 'login-required',
    },
    {
      name: 'the login text without a reason',
      error: routerError('Authentication required: Run doubao login'),
      want: 'login-required',
    },
    {
      name: 'a conversation the peer no longer has',
      error: routerError('Resource not found: session 1234'),
      want: 'session-missing',
    },
    {
      name: 'the other spellings of a missing conversation',
      error: routerError('no such session: 1234'),
      want: 'session-missing',
    },
    // A history-only conversation still exists, so its pointer must not be forgotten: the failure
    // has its own class precisely so the caller opens a new conversation instead of reloading.
    {
      name: 'the stop-confirmation failure outranks every other class',
      error: routerError('Internal error: could not be confirmed stopped. This session is history-only.', {
        reason: 'stop_unconfirmed',
      }),
      want: 'stop-unconfirmed',
    },
    {
      name: 'the history-only text without a reason',
      error: routerError('This session is history-only.'),
      want: 'stop-unconfirmed',
    },
    // A stop-confirmation failure wins over the missing-session text, because forgetting the pointer
    // would throw away the id of a conversation that is merely unusable right now.
    {
      name: 'stop-unconfirmed wins over a missing-session message',
      error: routerError('Resource not found; stop_unconfirmed'),
      want: 'stop-unconfirmed',
    },
    { name: 'anything else is other', error: routerError('something unexpected'), want: 'other' },
    { name: 'a bare string is other', error: 'something unexpected', want: 'other' },
    { name: 'a plain object is other', error: { message: 'something unexpected' }, want: 'other' },
    { name: 'a rejection with no message is other', error: {}, want: 'other' },
  ]

  for (const { name, error, want } of cases) {
    assert.equal(classifyLoadError(error), want, name)
  }
})

test('classifyPromptError says whether a rejected turn may be retried', () => {
  const cases = [
    {
      name: 'the stop-confirmation failure',
      error: routerError('This session is history-only.', { reason: 'stop_unconfirmed' }),
      want: 'stop-unconfirmed',
    },
    {
      name: 'the busy rejection by its reason',
      error: routerError('session is busy', { reason: 'session_busy' }),
      want: 'session-busy',
    },
    // The SDK attaches this code to the same busy rejection; matching by shape survives a second
    // copy of the SDK, which an `instanceof` check would not.
    {
      name: 'the busy rejection by its code',
      error: Object.assign(new Error('another prompt is running'), { code: -32901 }),
      want: 'session-busy',
    },
    {
      name: 'stop-unconfirmed wins over the busy reason',
      error: routerError('busy and history-only', { reason: 'stop_unconfirmed' }),
      want: 'stop-unconfirmed',
    },
    { name: 'anything else is other', error: routerError('something unexpected'), want: 'other' },
    { name: 'a bare string is other', error: 'something unexpected', want: 'other' },
    { name: 'a rejection with no message is other', error: {}, want: 'other' },
  ]

  for (const { name, error, want } of cases) {
    assert.equal(classifyPromptError(error), want, name)
  }
})

test('exitErrorText never leaves a dangling colon', () => {
  const clean = exitErrorText({ code: 0 }, 'stopped')
  assert.equal(clean, 'doubao exited (code 0)', 'no stderr means no separator and no tail')
  assert.doesNotMatch(clean, /:$/, 'the text does not end on a colon')
  assert.doesNotMatch(clean, /:\s*$/)

  for (const classified of ['login-required', 'shared-service-lost']) {
    const text = exitErrorText({ code: 1, stderr: '' }, classified)
    assert.doesNotMatch(text, /\(\s*\)/, `${classified}: no empty parenthetical`)
    assert.doesNotMatch(text, /:\s*\(/, `${classified}: no colon before an empty tail`)
    assert.doesNotMatch(text, /:\s*$/, `${classified}: no trailing colon`)
    assert.match(text, /^doubao exited \(code 1\): /, `${classified}: the prefix and its sentence are intact`)
  }
})

test('exitErrorText keeps the last three non-empty stderr lines and says what to do', () => {
  const stderr = 'line one\n\nline two\n   \nline three\nline four\n'
  const crashed = exitErrorText({ code: 9, stderr }, 'crashed')
  assert.equal(crashed, 'doubao exited (code 9): line two | line three | line four', 'blank lines are dropped')

  const login = exitErrorText({ code: 4, stderr: 'boom' }, 'login-required')
  assert.match(login, /run doubao login/, 'the login text names the step that fixes it')
  assert.match(login, /\(boom\)$/, 'and the tail is parenthesized, not colon-suffixed')

  const shared = exitErrorText({ code: 3, stderr: 'auth_unavailable' }, 'shared-service-lost')
  assert.match(shared, /safe to retry/)
  assert.match(shared, /session id is preserved/, 'the caller is told the id survived')
})

test('exitErrorText reports a null exit code as null rather than inventing one', () => {
  // A signal-killed child has no code. The text has to keep saying so, because "code null" is what
  // tells the reader the exit was a signal and not a status doubao chose.
  assert.equal(exitErrorText({ code: null, signal: 'SIGKILL' }, 'crashed'), 'doubao exited (code null)')
  assert.equal(exitErrorText({ signal: 'SIGKILL' }, 'crashed'), 'doubao exited (code null)')
})
