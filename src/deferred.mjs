/**
 * A one-shot value many callers may settle and await.
 *
 * Shared between the peer session's waiter queue and the bridge tool handlers so a handler can own
 * one deferred answer without reaching back into the session class.
 *
 * @module dsh-subagent-doubao/deferred
 */

/**
 * Settle once; later calls are ignored, so a double settle cannot overwrite the first outcome.
 */
export class Deferred {
  constructor () {
    this.settled = false
    this.promise = new Promise((resolve) => { this.resolve = resolve })
  }

  /**
   * Settle once; later calls are ignored.
   * @param {unknown} value - resolution value.
   * @returns {void}
   */
  settle (value) {
    if (this.settled) return
    this.settled = true
    this.resolve(value)
  }
}
