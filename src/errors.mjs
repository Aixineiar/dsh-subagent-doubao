/**
 * One vocabulary for the ways a doubao peer fails, so the exit path, the reload path and the
 * prompt path all tell the same story and `doubao_status` can say what to do next.
 *
 * The doubao CLI owns the failures themselves; this module only reads them. Matching is by exit
 * code and by the structured `data.reason` the router attaches, with the human-readable strings as
 * the fallback, because the strings are the part most likely to change between doubao builds.
 *
 * Observed on doubao CLI 2.39.1:
 *   - exit code 3 with `auth_unavailable: ...` — the local runtime lost the shared service.
 *   - exit code 4 with `Authentication required: Run doubao login ...` — the login expired.
 *   - `session/prompt` rejected with `data.reason === "stop_unconfirmed"` and the message
 *     `Internal error: Execution could not be confirmed stopped. This session is history-only.`
 *     after a stop that the agent never confirmed.
 *
 * @module dsh-subagent-doubao/errors
 */

import { isSessionBusy } from './acp.mjs'

/** Exit code doubao's router maps to `login_required`. */
export const EXIT_LOGIN_REQUIRED = 4

/** Exit code the local runtime reports when the shared service connection drops. */
export const EXIT_SHARED_SERVICE_LOST = 3

/**
 * Read an error's message without assuming its shape: SDK request errors are Error instances with
 * `code`/`data` attached, while a test stub may reject with a plain object or a string.
 * @param {unknown} error - the rejection.
 * @returns {string} its message, or '' when there is none.
 */
function errorMessage (error) {
  if (error instanceof Error) return error.message
  if (error !== null && typeof error === 'object' && typeof error.message === 'string') return error.message
  return typeof error === 'string' ? error : ''
}

/**
 * Whether a `session/load` or `session/prompt` rejection is doubao's stop-confirmation failure.
 * @param {unknown} error - the rejection.
 * @returns {boolean} whether the session was declared history-only.
 */
function isStopUnconfirmed (error) {
  if (error !== null && typeof error === 'object' && error.data?.reason === 'stop_unconfirmed') return true
  const message = errorMessage(error)
  return message.includes('history-only') || message.includes('stop_unconfirmed')
}

/**
 * Classify a child process exit.
 * @param {{code?: number|null, signal?: string|null, stderr?: string}} info - exit facts.
 * @returns {'login-required'|'shared-service-lost'|'stopped'|'crashed'} what the exit means for recovery.
 */
export function classifyExit (info = {}) {
  const code = info.code ?? null
  const stderr = typeof info.stderr === 'string' ? info.stderr : ''
  if (code === EXIT_LOGIN_REQUIRED || /Authentication required|Run doubao login/i.test(stderr)) {
    return 'login-required'
  }
  if (code === EXIT_SHARED_SERVICE_LOST || stderr.includes('auth_unavailable') || stderr.includes('共享服务断开')) {
    return 'shared-service-lost'
  }
  if (code === 0 && (info.signal === null || info.signal === undefined)) return 'stopped'
  return 'crashed'
}

/**
 * Classify a `session/load` rejection.
 * @param {unknown} error - the rejection.
 * @returns {'login-required'|'session-missing'|'stop-unconfirmed'|'other'} what the failure means
 *   for the stored conversation pointer. Only `session-missing` may forget it.
 */
export function classifyLoadError (error) {
  if (isStopUnconfirmed(error)) return 'stop-unconfirmed'
  const message = errorMessage(error)
  const reason = error !== null && typeof error === 'object' ? error.data?.reason : undefined
  if (reason === 'login_required' || /Authentication required|Run doubao login|login_required/i.test(message)) {
    return 'login-required'
  }
  if (/Resource not found|session not found|no such session|unknown session/i.test(message)) {
    return 'session-missing'
  }
  return 'other'
}

/**
 * Classify a `session/prompt` rejection.
 * @param {unknown} error - the rejection.
 * @returns {'stop-unconfirmed'|'session-busy'|'other'} what the failure means for the turn queue.
 */
export function classifyPromptError (error) {
  if (isStopUnconfirmed(error)) return 'stop-unconfirmed'
  if (isSessionBusy(error)) return 'session-busy'
  return 'other'
}

/**
 * The one-line text an unexpected exit records, and the next step a caller can take.
 * @param {{code?: number|null, signal?: string|null, stderr?: string}} info - exit facts.
 * @param {'login-required'|'shared-service-lost'|'stopped'|'crashed'} classified - the exit class.
 * @returns {string} the `lastError` text; no dangling colon when stderr was empty.
 */
export function exitErrorText (info, classified) {
  const tail = typeof info.stderr === 'string'
    ? info.stderr.trim().split('\n').filter(line => line.trim() !== '').slice(-3).join(' | ')
    : ''
  const prefix = `doubao exited (code ${String(info.code ?? null)})`
  if (classified === 'login-required') {
    return `${prefix}: the login has expired; run doubao login in a terminal and reconnect, `
      + 'then retry with the same session id'
      + (tail === '' ? '' : ` (${tail})`)
  }
  if (classified === 'shared-service-lost') {
    return `${prefix}: the local runtime or shared service disconnected; it is safe to retry, `
      + 'and the session id is preserved'
      + (tail === '' ? '' : ` (${tail})`)
  }
  return tail === '' ? prefix : `${prefix}: ${tail}`
}
