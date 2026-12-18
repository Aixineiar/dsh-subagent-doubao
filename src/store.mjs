/**
 * Which doubao conversation belongs to which DSH session, kept across restarts.
 *
 * A doubao conversation lives on doubao's side under its own id, and `session/load` brings the whole
 * history back — measured: a fresh process reloaded a session it never opened and answered from it.
 * What was missing here is our side of that pointer: the id used to exist only in the plugin's memory,
 * so a DSH restart opened a brand-new conversation and the old one looked forgotten.
 *
 * Records go through the host's storage-domain facility instead of a hand-rolled file. That facility
 * is what the host itself uses for durable, schema-checked host state; its `json` backend is rooted at
 * `<DSH home>/storages`, so this plugin's records land in the same tree as the host's own
 * (`storages/doubao_peer/`) and follow whatever layout and validation the host applies there.
 *
 * Every operation is fail-soft. A domain that cannot open, a rejected record, a read after close —
 * each of those costs one conversation's memory after a restart, never a working turn.
 *
 * @module dsh-subagent-doubao/store
 */

import { defineDomain, domainTable } from '@deepseek-ai/dsh-storage-domain'
import { z } from 'zod'

/**
 * The record kept per conversation. `savedAt` is the epoch millisecond a write happened, which is
 * what a future pruning pass would sort on; nothing reads it today.
 */
const conversationRecord = z.object({
  sessionId: z.string().min(1),
  cwd: z.string().optional(),
  charterVersion: z.number().int().nonnegative().optional(),
  savedAt: z.number().int().nonnegative(),
})

/** The plugin's own domain: one table of conversations keyed by DSH session and peer name. */
export const doubaoPeerDomain = defineDomain({
  name: 'doubao_peer',
  version: 1,
  tables: { conversations: domainTable(conversationRecord) },
})

/**
 * The store the rest of the plugin talks to. It opens the domain once, on first use, and never
 * blocks a turn on that opening: a caller that arrives before the handle exists simply starts a new
 * conversation, exactly as it did before this module existed.
 */
export class SessionStore {
  /**
   * @param {object} options - wiring.
   * @param {() => Promise<object>} options.open - opens the domain and returns its handle.
   * @param {(message: string) => void} [options.onLog] - diagnostic sink.
   */
  constructor (options) {
    this.openDomain = options.open
    this.onLog = options.onLog
    this.handle = undefined
    this.opening = undefined
    // One tail per key: writes to the same row run in call order, while different keys proceed
    // independently. `remember` and `forget` are fire-and-forget at their call sites, so without
    // this a slow delete could land after a later put and erase the pointer that put recorded.
    this.pending = new Map()
    this.closed = false
  }

  /**
   * Open the domain, once.
   * @returns {Promise<object|undefined>} the handle, or undefined when the domain is unavailable.
   */
  whenReady () {
    if (this.opening === undefined) {
      this.opening = Promise.resolve()
        .then(() => this.openDomain())
        .then((handle) => {
          if (this.closed) {
            try { handle?.close?.() } catch { /* a domain opened after close is released at once */ }
            return undefined
          }
          this.handle = handle
          return handle
        })
        .catch((error) => {
          this.onLog?.(`doubao-peer: session ids will not persist: ${error instanceof Error ? error.message : String(error)}`)
          return undefined
        })
    }
    return this.opening
  }

  /** The conversations table, or undefined while the domain is unavailable. */
  get table () {
    return this.handle?.table('conversations')
  }

  /**
   * Run one storage operation after every earlier operation for the same key has settled.
   *
   * `remember` and `forget` are called without awaiting them at their call sites, and both touch the
   * same row. A delete issued before a put may finish after it and remove the pointer the put just
   * wrote, while a remember issued before a forget may leave a row the forget never saw. Chaining
   * every operation per key makes execution follow call order; `recall` uses the same chain, so a
   * read cannot observe a row before the write that preceded it has settled. Different keys keep
   * separate chains. A failed operation is logged and swallowed so it cannot poison the ones queued
   * behind it.
   * @param {string} key - DSH session and peer name.
   * @param {() => Promise<*>|*} operation - the operation to run.
   * @returns {Promise<*>} settles with the operation's value after every earlier one on the key.
   */
  #enqueue (key, operation) {
    if (this.closed) return Promise.resolve(undefined)
    const previous = this.pending.get(key) ?? Promise.resolve()
    const result = previous
      .then(() => operation(), () => operation())
      .catch((error) => {
        this.onLog?.(`doubao-peer: cannot access the stored session for ${key}: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      })
    const tail = result.then(() => undefined, () => undefined)
    this.pending.set(key, tail)
    void tail.then(() => {
      if (this.pending.get(key) === tail) this.pending.delete(key)
    })
    return result
  }

  /**
   * The stored conversation for one key, after every earlier operation on that key has settled.
   * @param {string} key - DSH session and peer name.
   * @returns {Promise<{sessionId: string, cwd?: string, savedAt: number}|undefined>} the record.
   */
  async recall (key) {
    return this.#enqueue(key, () => {
      try {
        const record = this.table?.get(key)
        return record === undefined
          ? undefined
          : {
              sessionId: record.sessionId,
              cwd: record.cwd,
              charterVersion: record.charterVersion,
              savedAt: record.savedAt,
            }
      } catch (error) {
        this.onLog?.(`doubao-peer: cannot read the stored session for ${key}: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    })
  }

  /**
   * Record the conversation a key now points at.
   * @param {string} key - DSH session and peer name.
   * @param {{sessionId: string, cwd?: string, charterVersion?: number}} facts - what to remember.
   * @returns {Promise<void>} settles after the write is durable, or after it failed.
   */
  async remember (key, facts) {
    return this.#enqueue(key, async () => {
      if (this.closed) return
      try {
        const table = this.table
        if (table === undefined) return
        await table.put(key, {
          sessionId: facts.sessionId,
          ...facts.cwd === undefined ? {} : { cwd: facts.cwd },
          ...facts.charterVersion === undefined ? {} : { charterVersion: facts.charterVersion },
          savedAt: Date.now(),
        })
      } catch (error) {
        this.onLog?.(`doubao-peer: cannot store the session for ${key}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  /**
   * Drop one key's record, so the next call opens a fresh conversation.
   * @param {string} key - DSH session and peer name.
   * @returns {Promise<void>} settles after the delete is durable, or after it failed.
   */
  async forget (key) {
    return this.#enqueue(key, async () => {
      if (this.closed) return
      try {
        const table = this.table
        if (table === undefined) return
        if (table.get(key) !== undefined) await table.delete(key)
      } catch (error) {
        this.onLog?.(`doubao-peer: cannot drop the stored session for ${key}: ${error instanceof Error ? error.message : String(error)}`)
      }
    })
  }

  /** Release the domain handle. Pending writes still settle; later writes are ignored. */
  close () {
    this.closed = true
    try {
      this.handle?.close()
    } catch { /* the facility closes what is left when the plugin unloads */ }
    this.handle = undefined
  }
}
