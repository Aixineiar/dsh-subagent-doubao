/**
 * Turn input and queuing: image blocks for one call, prompt composition, and the turn queue's
 * capacity, retries, and cleanup.
 *
 * Functions take the peer session as a friend handle. The session keeps the wire and its status;
 * this module owns how queued turns are composed, capped, retried after a busy refusal, and
 * released when there is no process left to run them.
 *
 * @module dsh-subagent-doubao/turn-queue
 */

import { readFile } from 'node:fs/promises'
import { extname } from 'node:path'
import {
  bridgePrefixText,
  charterUpdateText,
  withCharter,
} from './charter.mjs'

/** MIME types `doubao_send` can name from a file extension. */
const IMAGE_MIME = new Map([
  ['.png', 'image/png'],
  ['.jpg', 'image/jpeg'],
  ['.jpeg', 'image/jpeg'],
  ['.webp', 'image/webp'],
  ['.gif', 'image/gif'],
  ['.bmp', 'image/bmp'],
])

/** Largest single image accepted by `doubao_send`. */
const IMAGE_MAX_BYTES = 8 * 1024 * 1024
/** Largest total payload of images accepted by one call. */
const IMAGES_TOTAL_MAX_BYTES = 20 * 1024 * 1024

/** How many turns one conversation may hold behind the running one. */
const QUEUE_LIMIT = 20

/** Backoff floor before the first busy retry. */
const BUSY_RETRY_BASE_MS = 250
/** Backoff ceiling after the exponential doubles. */
const BUSY_RETRY_MAX_MS = 4_000
/** How many busy refusals in a row a turn absorbs before it fails. */
const BUSY_RETRY_LIMIT = 5

/**
 * Read the MIME type of one image from its extension.
 * @param {string} path - file path.
 * @returns {string} the MIME type, or `application/octet-stream` for an extension this map lacks.
 */
function mimeTypeOf (path) {
  return IMAGE_MIME.get(extname(path).toLowerCase()) ?? 'application/octet-stream'
}

/**
 * Read the images one call attaches as ACP content blocks.
 * @param {object} peer - the peer session.
 * @param {string[]} paths - absolute file paths.
 * @returns {Promise<object[]>} one `image` block per path.
 * @throws when the agent refuses images, a file is missing, or the payload is over its cap.
 */
export async function readPeerImages (peer, paths) {
  const advertised = peer.capabilities?.promptCapabilities
  if (advertised !== undefined && advertised.image !== true) {
    // Recorded, so `doubao_status` can say `images` is not available in this doubao build instead
    // of letting the next caller discover it by failing again.
    peer.imagesUnavailable = 'doubao did not advertise image prompt support'
    throw new Error('doubao did not advertise image prompt support; describe the picture instead')
  }
  const blocks = []
  let total = 0
  for (const path of paths) {
    if (typeof path !== 'string' || path.trim() === '') {
      throw new Error('doubao_send: every entry of `images` must be a non-empty path')
    }
    const bytes = await readFile(path)
    if (bytes.length > IMAGE_MAX_BYTES) {
      throw new Error(`doubao_send: ${path} is ${bytes.length} bytes, over the ${IMAGE_MAX_BYTES}-byte per-image limit`)
    }
    total += bytes.length
    if (total > IMAGES_TOTAL_MAX_BYTES) {
      throw new Error(`doubao_send: images total ${total} bytes, over the ${IMAGES_TOTAL_MAX_BYTES}-byte limit`)
    }
    blocks.push({ type: 'image', data: bytes.toString('base64'), mimeType: mimeTypeOf(path) })
  }
  return blocks
}

/**
 * Compose the text one turn is sent with.
 *
 * The charter is carried by the item, not by the session: a turn the agent rejected as busy goes
 * back into the queue, and the retry has to send the same text or the conversation is opened
 * without its identity. A reloaded conversation whose charter is out of date gets the short delta
 * instead of the whole text a second time.
 * @param {object} peer - the peer session.
 * @param {object} item - the queued turn.
 * @returns {string} the prompt text.
 */
export function composePrompt (peer, item) {
  if (item.charter === undefined && peer.charterPending === true) item.charter = peer.charterTextNow()
  if (item.charter !== undefined) return withCharter(item.charter, item.text)
  if (item.charterUpdate === undefined && peer.charterUpdatePending === true) item.charterUpdate = charterUpdateText()
  if (item.charterUpdate !== undefined) return withCharter(item.charterUpdate, item.text)
  return item.text
}

/**
 * Compose a turn's prompt, with the learned bridge-tool prefix in front when doubao has not been
 * told it yet.
 *
 * The note is composed once per session, on the turn after the first tool call that reveals the
 * prefix: sending it every turn would spend the peer's context on a fact that does not change.
 * @param {object} peer - the peer session.
 * @param {object} item - the queued turn.
 * @returns {string} the prompt text.
 */
export function composePromptWithPrefix (peer, item) {
  const body = composePrompt(peer, item)
  if (peer.bridgePrefixPending !== true || peer.bridgePrefix === undefined) return body
  item.bridgeNote = true
  return withCharter(bridgePrefixText(peer.bridgePrefix), body)
}

/**
 * Add one turn to the queue, keeping the queue inside its configured cap.
 *
 * The mid-turn steer queue has always been capped; the turn queue was not, so a caller that keeps
 * sending while the peer is busy grew it without bound and the overflow was lost with no trace. Past
 * the cap the oldest turn is released with an error instead: a caller waiting on it is told now, and
 * a waiter-less one still owes the parent an account of itself.
 * @param {object} peer - the peer session.
 * @param {object} item - the turn to queue.
 * @returns {void}
 */
export function enqueue (peer, item) {
  const limit = Number.isFinite(peer.config.queueLimit)
    ? Math.max(1, Math.floor(peer.config.queueLimit))
    : QUEUE_LIMIT
  while (peer.queue.length >= limit) {
    const dropped = peer.queue.shift()
    peer.queueDropped += 1
    const payload = {
      kind: 'error',
      text: `doubao's turn queue is full (queueLimit ${limit}); the oldest queued message was dropped`,
      stopReason: 'error',
    }
    for (const waiter of dropped.waiters) waiter.settle(payload)
    if (dropped.waiters.length === 0) peer.announceEnding(dropped, payload, 'error')
  }
  peer.queue.push(item)
}

/**
 * Drop queued turns whose words doubao already read through `check_messages`.
 *
 * `steerOnBusy` hands a message to a running turn and also queues it as the next turn, so that one
 * of the two paths delivers it. When the peer reads it mid-turn, the queued copy would run the same
 * instruction a second time — and a second run of "delete this" or "overwrite that" is not harmless.
 * @param {object} peer - the peer session.
 * @returns {void}
 */
export function dropDeliveredQueue (peer) {
  while (peer.queue.length > 0 && peer.queue[0].deliveredAsSteer === true) {
    const item = peer.queue.shift()
    for (const waiter of item.waiters) {
      waiter.settle({ kind: 'delivered', text: item.text })
    }
  }
}

/**
 * Release every turn still queued because there is no process left to run it.
 * @param {object} peer - the peer session.
 * @param {string} text - why they are being released.
 * @returns {number} how many turns were released.
 */
export function failQueued (peer, text) {
  const dropped = peer.queue.splice(0)
  for (const item of dropped) {
    const payload = { kind: 'error', text, stopReason: 'error' }
    for (const waiter of item.waiters) waiter.settle(payload)
    // A queued turn with no caller (mode "send") still owes the parent an account of itself.
    if (item.waiters.length === 0) peer.announceEnding(item, payload, 'error')
  }
  if (dropped.length > 0 && peer.status !== 'dead') {
    peer.status = peer.pendingAsks.length === 0 ? 'idle' : 'asking'
  }
  return dropped.length
}

/**
 * Put a turn the agent rejected as busy back at the head of the queue and retry it after a delay
 * that doubles on every attempt, up to a fixed ceiling. Past the retry limit the turn fails and its
 * reason is recorded, so a long `session_busy` spell ends in a report instead of a retry storm.
 * @param {object} peer - the peer session.
 * @param {object} item - the turn that was rejected.
 * @returns {void}
 */
export function retryBusy (peer, item) {
  const attempts = item.busyRetries ?? 0
  if (attempts >= BUSY_RETRY_LIMIT) {
    peer.lastError = `doubao reported session_busy ${attempts + 1} times in a row; the turn was abandoned`
    peer.finishTurn({ kind: 'error', text: peer.lastError }, item)
    return
  }
  item.busyRetries = attempts + 1
  peer.queue.unshift(item)
  peer.active = undefined
  // The message is back in the queue rather than sent, so the session is not idle: a caller is
  // still waiting and `snapshot.queued` says why.
  peer.status = 'running'
  peer.schedule(() => peer.pump(), Math.min(BUSY_RETRY_BASE_MS * 2 ** attempts, BUSY_RETRY_MAX_MS))
}
