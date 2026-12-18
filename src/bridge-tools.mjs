/**
 * Bridge tool handlers: the ACP tools doubao's MCP helper calls back into the parent through.
 *
 * Each handler is a plain function taking the peer session as a friend handle. The session keeps
 * the protocol and its own state; this module owns only what one bridge tool does with that state.
 *
 * @module dsh-subagent-doubao/bridge-tools
 */

import { LEAD_MESSAGE, LEAD_QUESTION } from './charter.mjs'
import { Deferred } from './deferred.mjs'

/** How long a repeated `callId` is still recognized as the same call, after which a repeat counts again. */
const BRIDGE_DEDUPE_MS = 30_000
/** How many recent `callId`s the dedupe guard remembers before it forgets the oldest. */
const CALL_ID_MEMORY = 200

/**
 * Check that a structured result is a JSON object.
 * @param {unknown} value - what doubao sent.
 * @returns {object} that object.
 * @throws when it is not an object.
 */
function requireStructured (value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('`structured` must be a JSON object')
  }
  return value
}

/**
 * `message_parent`: prose result doubao chose to send the parent directly.
 * @param {object} peer - the peer session.
 * @param {Record<string, unknown>} args - tool arguments.
 * @returns {{delivered: boolean, duplicate?: boolean}} tool result.
 */
export function handleMessageParent (peer, args) {
  // `message_parent` carries prose only. Machine-readable results go through `submit_result`,
  // the single structured channel the charter and README describe; accepting `structured` here
  // would reopen a channel the documentation already says is closed.
  if (args?.structured !== undefined) {
    throw new Error(
      'message_parent does not accept `structured`; use submit_result for machine-readable results',
    )
  }
  const text = typeof args?.text === 'string' ? args.text : String(args?.text ?? '')
  if (text.trim() === '') {
    throw new Error('message_parent requires non-empty `text`')
  }
  const callId = typeof args?.callId === 'string' && args.callId !== '' ? args.callId : undefined
  if (callId !== undefined) {
    // A shim whose reply timed out re-sends the same call. Serving it twice would put the same
    // words into the parent's conversation twice. The window is what keeps the guard from
    // swallowing a deliberate repeat: a retry follows the lost reply within seconds, while two
    // identical messages are usually separated by real work.
    const windowMs = Number.isFinite(peer.config.bridgeDedupeSeconds)
      ? peer.config.bridgeDedupeSeconds * 1000
      : BRIDGE_DEDUPE_MS
    const now = Date.now()
    const seenAt = peer.seenCallIds.get(callId)
    if (seenAt !== undefined && now - seenAt < windowMs) return { delivered: true, duplicate: true }
    peer.seenCallIds.set(callId, now)
    if (peer.seenCallIds.size > CALL_ID_MEMORY) {
      const [oldest] = peer.seenCallIds.keys()
      peer.seenCallIds.delete(oldest)
    }
  }
  const waiting = peer.liveWaiter()
  if (waiting !== undefined) {
    waiting.settle({ kind: 'message', text })
  } else if (peer.deliver(LEAD_MESSAGE, text) === false) {
    // The parent's session refused the message. Reporting success here would be the one lie the
    // protocol cannot survive: doubao would go on to write "the result was sent" while nothing
    // arrived. A tool error is visible to doubao, and the charter tells it what to do next.
    throw new Error('the parent agent could not be reached; write the result into your closing message instead')
  }
  if (peer.active !== undefined) {
    peer.active.omitClosingText = true
    // The notification for this very call may still be on its way; until it arrives, a
    // `message_parent` notification is read as that late notice rather than as a later call.
    peer.active.messageNoticeOwed = true
    peer.active.lastParentMessage = text
  }
  peer.lastActivityAt = Date.now()
  return { delivered: true }
}

/**
 * `ask_parent`: block the turn on one question to the parent.
 * @param {object} peer - the peer session.
 * @param {Record<string, unknown>} args - tool arguments.
 * @returns {Promise<{answer: string|null, timed_out: boolean}>} the answer or a timeout.
 */
export async function handleAskParent (peer, args) {
  const question = typeof args?.question === 'string' ? args.question : String(args?.question ?? '')
  if (question.trim() === '') throw new Error('ask_parent requires non-empty `question`')
  const seconds = Number.isFinite(args?.timeout_seconds)
    ? Number(args.timeout_seconds)
    : peer.config.askTimeoutSeconds
  const deferred = new Deferred()
  const ask = { question, deferred }
  peer.pendingAsks.push(ask)
  peer.status = 'asking'
  const waiting = peer.liveWaiter()
  if (waiting !== undefined) {
    waiting.settle({ kind: 'asked', text: question })
  } else if (peer.deliver(LEAD_QUESTION, question) === false) {
    // A question nobody can hear would block the peer until its own timeout. Failing the call is
    // what lets doubao decide with what it already has.
    peer.forgetAsk(ask)
    peer.status = peer.pendingAsks.length > 0 ? 'asking' : (peer.active === undefined ? 'idle' : 'running')
    throw new Error('the parent agent could not be reached; decide with what you already have and say what is uncertain')
  }
  const cancelTimeout = peer.schedule(() => {
    peer.forgetAsk(ask)
    deferred.settle({ answer: null, timed_out: true })
  }, Math.max(1, seconds) * 1000)
  const outcome = await deferred.promise
  cancelTimeout()
  peer.forgetAsk(ask)
  // A question released because the process died must not put the state back to work: `dead` is
  // the process's verdict and this continuation has nothing to add to it. A second question still
  // open keeps the peer `asking`, because it is still waiting on the parent.
  if (peer.status !== 'dead') {
    peer.status = peer.pendingAsks.length > 0 ? 'asking' : (peer.active === undefined ? 'idle' : 'running')
  }
  return outcome.answer === null
    ? { answer: null, timed_out: true }
    : { answer: outcome.answer, timed_out: false }
}

/**
 * `check_messages`: hand over the mid-turn messages doubao has not read yet.
 * @param {object} peer - the peer session.
 * @returns {{count: number, messages: object[]}} the pending messages.
 */
export function handleCheckMessages (peer) {
  const outcome = peer.takeSteerMessages()
  peer.lastActivityAt = Date.now()
  return outcome
}

/**
 * `submit_result`: attach a machine-readable result to the open turn, or carry it to the next one.
 * @param {object} peer - the peer session.
 * @param {Record<string, unknown>} args - tool arguments.
 * @returns {{accepted: boolean, deferred: boolean}} whether the result was accepted.
 */
export function handleSubmitResult (peer, args) {
  const structured = requireStructured(args?.structured)
  if (peer.active === undefined) {
    // No turn is open to attach it to, so it waits for the next one instead of being dropped.
    peer.structuredCarry = structured
    return { accepted: true, deferred: true }
  }
  peer.active.structured = structured
  return { accepted: true, deferred: false }
}
