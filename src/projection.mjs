/**
 * Where a doubao conversation pointer is kept, and what is left of the projection that used to keep it.
 *
 * A pointer used to be written into the session log as a `doubao/session` event. That channel is a
 * trap for an out-of-tree plugin: `Session.append` accepts any type name, while the reader refuses any
 * type outside `KNOWN_SESSION_EVENT_TYPES` unless the event carries `ignorable: true`
 * (`dsh-session-persistence`, `validateStoredEvents`), and `append` has no way to set that flag. One
 * such event made the whole session unreadable — history, resume and fork all failed — so this module
 * no longer writes anything. The pointer lives in the plugin's storage domain (`store.mjs`), which is
 * the host's own facility for host-external state.
 *
 * What remains here is the read half. A session whose log was written by an earlier build still folds
 * its pointers through this projection, and the plugin reads them from there before the storage record
 * replaces them. Reading is free of the write-side hazard: an event that cannot be marked ignorable is
 * also an event a new build never produces.
 *
 * @module dsh-subagent-doubao/projection
 */

import { z } from 'zod'
import {
  DOUBAO_PROJECTION_KEY,
  DOUBAO_PROJECTION_VERSION,
  DOUBAO_SESSION_EVENT,
} from './native.mjs'

/** One conversation pointer. */
const pointerSchema = z.object({
  key: z.string().min(1),
  sessionId: z.string().min(1),
  cwd: z.string().min(1).optional(),
  charterVersion: z.number().int().nonnegative().optional(),
  owner: z.string().min(1),
  savedAt: z.number().int().nonnegative(),
})

/** The folded state: one pointer per conversation key. */
export const pointerStateSchema = z.object({
  conversations: z.record(z.string(), pointerSchema),
})

/**
 * Copy one event payload into a pointer, dropping fields the event left out.
 * @param {object} data - the `doubao/session` payload.
 * @returns {object} the pointer.
 */
function pointerOf (data) {
  return {
    key: data.key,
    sessionId: data.sessionId,
    ...data.cwd === undefined ? {} : { cwd: data.cwd },
    ...data.charterVersion === undefined ? {} : { charterVersion: data.charterVersion },
    owner: data.owner,
    savedAt: data.savedAt,
  }
}

/**
 * Fold one session event into the pointer state.
 *
 * Unrelated events return the same state reference, which is what the registry's `Object.is` gate
 * reads to skip downstream work.
 * @param {{conversations: Record<string, object>}} state - preceding state.
 * @param {{type: string, data: object}} event - the next committed event.
 * @returns {object} the next state.
 */
function applyPointerEvent (state, event) {
  if (event?.type !== DOUBAO_SESSION_EVENT) return state
  const data = event.data
  if (typeof data?.key !== 'string' || data.key === '') return state
  if (data.cleared === true) {
    if (!Object.hasOwn(state.conversations, data.key)) return state
    const conversations = { ...state.conversations }
    delete conversations[data.key]
    return { conversations }
  }
  if (typeof data.sessionId !== 'string' || data.sessionId === '') return state
  if (typeof data.owner !== 'string' || data.owner === '') return state
  return { conversations: { ...state.conversations, [data.key]: pointerOf(data) } }
}

/** The projection definition the plugin registers on `ctx.sessionProjections`, for reading only. */
export const doubaoSessionProjection = {
  key: DOUBAO_PROJECTION_KEY,
  stateVersion: DOUBAO_PROJECTION_VERSION,
  stateSchema: pointerStateSchema,
  init: () => ({ conversations: {} }),
  apply: applyPointerEvent,
}

/**
 * Read one conversation pointer out of a folded state.
 *
 * A pointer written by another session — a fork's inherited log, or a conversation another DSH session
 * owns — is not this session's to reuse.
 * @param {object|undefined} state - folded projection state.
 * @param {string} key - conversation key.
 * @param {string} owner - the DSH session id doing the reading.
 * @returns {object|undefined} the pointer.
 */
export function pointerFor (state, key, owner) {
  const pointer = state?.conversations?.[key]
  if (pointer === undefined) return undefined
  if (pointer.owner !== owner) return undefined
  return pointer
}

/**
 * Fold a list of events by hand, which is what a replayed log or a test does with the definition.
 * @param {object[]} events - committed events, in sequence order.
 * @returns {object} the folded state.
 */
export function foldPointerEvents (events) {
  let state = doubaoSessionProjection.init()
  for (const event of events) state = doubaoSessionProjection.apply(state, event)
  return state
}
