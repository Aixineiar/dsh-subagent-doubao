/**
 * Settlement and parent notification: how a finished, failed, or crashed turn reaches the parent.
 *
 * Each function takes the peer session as a friend handle and owns one piece of that delivery; the
 * session keeps the wire, the queue, and its own status. The delivery rule is the host's own: a
 * blocked caller reads the ending as the tool result, everyone else reads it through the parent's
 * session, at the inbox boundary the parent's own state allows.
 *
 * @module dsh-subagent-doubao/settlement
 */

import {
  createPeerMessage,
  createSettlementNotice,
  settlementStopReason,
} from './charter.mjs'

/** How many undelivered settlements are kept for `doubao_status` to report. */
const UNDELIVERED_LIMIT = 10

/**
 * Compare two texts as the words a reader would see: whitespace differences do not make a copy a
 * second conclusion.
 * @param {string} left - one text.
 * @param {string} right - the other.
 * @returns {boolean} whether they say the same thing.
 */
function sameWords (left, right) {
  const normal = (value) => value.replace(/\s+/g, ' ').trim()
  return normal(left) !== '' && normal(left) === normal(right)
}

/**
 * Report the exit of a process that had no turn to carry the news.
 *
 * One notice per exit line: the crash and the queued turn that unwinds after it both reach here, and
 * the parent needs one sentence, not two.
 * @param {object} peer - the peer session.
 * @returns {void}
 */
export function announceIdleExit (peer) {
  if (peer.config.notifyUnexpectedExit === false) return
  if (peer.idleExitNotifiedFor === peer.lastError) return
  peer.idleExitNotifiedFor = peer.lastError
  deliverSettlement(peer, '', 'error', {
    summary: `Background subagent ${peer.displayName} exited unexpectedly while no turn was running: `
      + `${peer.lastError ?? 'no diagnostic was captured'}`,
    // No turn was running, so there is no closing message to be missing.
    omitEmptyClosing: true,
  })
}

/**
 * Settle one turn, then push its ending to the parent unless a live waiter already receives it as
 * the tool result and unless that turn's ending was already reported.
 *
 * Not every waiter on a turn is a reader. `message_parent` and `ask_parent` settle the first
 * unsettled waiter they find, a caller that runs out of budget or is cancelled settles its own
 * waiter and drops it from `item.waiters`, and the wake-up a cancellation registers waits only to
 * be woken, so it carries `listening: false`. Whether anyone will still read this ending is
 * therefore decidable only from the waiters that are unsettled and still listening; a turn nobody
 * carries has to reach the parent's session, or its conclusion is lost.
 *
 * The turn itself is passed in rather than read back: a rejection from a crashed prompt arrives
 * after the exit, by which time a `newSession` call may already have put a different turn on the
 * wire, and that turn's caller must not be handed the old process's error.
 * @param {object} peer - the peer session.
 * @param {{kind: string, text?: string, stopReason?: string, structured?: object}} outcome - how the turn ended.
 * @param {object} [item] - the turn being settled; defaults to the active one.
 * @returns {void}
 */
export function finishTurn (peer, outcome, item = peer.active) {
  if (item !== undefined && peer.active !== item) return
  const text = outcome.text ?? peer.closingText()
  const structured = outcome.structured ?? item?.structured
  const payload = {
    kind: outcome.kind,
    text,
    stopReason: outcome.stopReason,
    ...structured === undefined ? {} : { structured },
  }
  // A refused or truncated turn leaves the process alive with the work unfinished, so the reason
  // has to outlive the notice: `doubao_status` reads it from here once the turn is over. A turn that
  // failed on the wire already wrote its own story where the failure happened (the retry limit, the
  // handshake, the process exit), and a generic line here would replace it.
  const reported = settlementStopReason(outcome.stopReason)
  if (outcome.kind !== 'error' && (reported === 'refusal' || reported === 'max-tokens')) {
    peer.lastError = `doubao ended the turn as ${reported}`
      + (text.trim() === '' ? ' without writing a closing message' : '')
  }
  // A turn whose last act was a message to the parent has already delivered its conclusion; the
  // closing text after it is the receipt, and passing it on would present the receipt as the answer.
  // That is the host's own rule, and the next tool call restores it so an early progress note cannot
  // swallow the conclusion that follows.
  const sentToParent = item?.omitClosingText === true
  // A closing that says exactly what the message said is the same conclusion twice. ACP reports a
  // tool call and its completion as separate notifications, so the flag alone cannot promise the
  // message really was the next-to-last thing done; the words can.
  const repeated = item?.lastParentMessage !== undefined && sameWords(item.lastParentMessage, text)
  const omitClosing = sentToParent || repeated
  peer.closingSource = omitClosing
    ? (sentToParent ? 'omitted' : 'duplicate')
    : peer.transcript.sawMessageId ? 'last-message' : 'whole-turn'
  const waiters = item?.waiters ?? []
  const carried = peer.liveWaiter(item) !== undefined
  for (const waiter of waiters) waiter.settle(payload)
  if (!carried) announceEnding(peer, item, payload, outcome.kind, { omitClosing, structured })
  peer.lastActivityAt = Date.now()
  // A caller blocked in `doubao_wait` learns the turn is over the same way a native `wait_agent`
  // caller does: the wait returns, and the notice arrives on its own.
  peer.pokeActivity()
}

/**
 * Push one turn's ending into the parent's session, at most once for that turn.
 *
 * A crashed turn reaches the end of its life twice: `onProcessExit` reports the exit, and the
 * prompt rejection that belongs to the same turn arrives one tick later. The notice is owed once,
 * so the turn records that it has been served and the second attempt stops here.
 * @param {object} peer - the peer session.
 * @param {object} item - the turn that ended; nothing is reported when no turn was running.
 * @param {{kind: string, text: string, stopReason?: string}} payload - the turn's ending.
 * @param {string} kind - `finished` or `error`, which decides whether a notice is owed at all.
 * @param {{omitClosing?: boolean, structured?: object}} [extras] - how the notice reads.
 * @returns {void}
 */
export function announceEnding (peer, item, payload, kind, extras = {}) {
  if (item === undefined || item.reported === true) return
  item.reported = true
  // Every settled turn owes the parent an account of itself, including the ones that ended without
  // a word. A refusal, a cancellation and a token stop are exactly the endings where the text is
  // missing, and the notice's own empty branch reports that instead of leaving the parent uninformed.
  deliverSettlement(
    peer,
    payload.text ?? '',
    kind === 'error' ? 'error' : settlementStopReason(payload.stopReason),
    extras,
  )
}

/**
 * Put a contribution doubao chose to send into the parent's conversation. A working parent reads it
 * at its next step boundary.
 * @param {object} peer - the peer session.
 * @param {string} lead - attribution sentence ending in a colon.
 * @param {string} text - the peer's words.
 * @returns {boolean} whether the parent's session took it.
 */
export function deliver (peer, lead, text) {
  const took = push(peer, createPeerMessage({ lead, text, senderId: peer.senderId }), 'steer')
  if (took) peer.pokeActivity()
  return took
}

/**
 * Report how a turn ended. The notice prefers a turn of its own, which is what an idle parent gets;
 * a parent that is already working reads it at its next step boundary instead, so a settlement
 * never piles up as a queued user message behind the turn that is running.
 *
 * A notice the parent refused is retried once through `inject`, which needs no inbox boundary; when
 * that fails too the ending is kept in `undelivered` so `doubao_status` can say one was lost. Silence
 * here would mean a turn whose whole result is that notice disappeared without a trace.
 * @param {object} peer - the peer session.
 * @param {string} text - doubao's closing text.
 * @param {string} stopReason - how the turn ended.
 * @param {{omitClosing?: boolean, structured?: object, summary?: string}} [options] - how the notice reads.
 * @returns {boolean} whether the parent's session took it.
 */
export function deliverSettlement (peer, text, stopReason, options = {}) {
  const message = createSettlementNotice({
    name: peer.displayName,
    text,
    senderId: peer.senderId,
    stopReason,
    ...options.summary === undefined ? {} : { summary: options.summary },
    ...options.omitClosing === true ? { omitClosing: true } : {},
    ...options.omitEmptyClosing === true ? { omitEmptyClosing: true } : {},
    ...options.structured === undefined ? {} : { structured: options.structured },
  })
  if (push(peer, message, 'followup') === true) {
    peer.pokeActivity()
    return true
  }
  if (push(peer, message, 'inject') === true) {
    peer.pokeActivity()
    return true
  }
  peer.undelivered.push({ stopReason, text: text.slice(0, 500), at: Date.now() })
  if (peer.undelivered.length > UNDELIVERED_LIMIT) peer.undelivered.shift()
  peer.undeliveredCount += 1
  return false
}

/**
 * Hand one message to the parent at the inbox boundary the runtime also picks for a native child.
 * @param {object} peer - the peer session.
 * @param {object} message - frozen user message.
 * @param {'steer'|'followup'|'inject'} how - the boundary a settlement prefers: a turn of its own.
 * @returns {boolean} whether the parent's session took it.
 */
export function push (peer, message, how) {
  try {
    const idle = peer.parent.status === 'idle'
    if (how === 'inject') {
      peer.parent.inject(message)
      return true
    }
    if (idle && peer.config.wakeParentOnMessage === false) {
      peer.parent.inject(message)
      return true
    }
    // A settlement prefers a turn of its own, and an idle parent is the only one that can take it
    // that way. The runtime settles a native child with `parent.status === "idle" ? "queue" :
    // "steer"`, so a working parent reads the notice at its next step boundary; holding to
    // `followup` regardless of state turned every notice from a running turn into a queued user
    // message behind it.
    if (how === 'followup' && idle === false) {
      peer.parent.steer(message)
      return true
    }
    if (how === 'followup') peer.parent.followup(message)
    else peer.parent.steer(message)
    return true
  } catch (error) {
    peer.lastError = `delivery failed: ${error instanceof Error ? error.message : String(error)}`
    return false
  }
}
