// A stand-in for the DSH Agent that drives a doubao peer.
//
// `PeerSession.push` reads `parent.status` and calls exactly one of `steer`, `followup`, or
// `inject`, so a test can tell both what was delivered and which inbox boundary carried it. Every
// delivery keeps the message object, because the source kind (`agent-message` vs
// `subagent-settled`) lives there and not in the rendered text.
//
// Cropped against the host Agent (`@deepseek-ai/dsh-agent/src/runtime-types.ts:191`, augmented
// `Agent`):
//
//   - The host Agent exposes `steer` / `followup` / `inject` / `id` / `status`, and additionally
//     carries `session: Session`; its `session.header.id` is the durable session id
//     (`@deepseek-ai/dsh-session/src/types.ts:95-102`). This fake omits `session` entirely, so
//     `src/tools.mjs` `agentIdentity()` falls back to `String(agent.id)`; tests that exercise the
//     `session.header.id` branch pass an agent with an inline `session.header.id` instead.
//   - Host accessors the plugin does not call (`cancel`, `whenIdle`, `send`, `ctx`, `model`,
//     `inbox`, ...) have no counterpart here.

/**
 * Read a frozen user message as plain text.
 * @param {object} message - a message from `createUserMessage`.
 * @returns {string} its text blocks, newline-joined.
 */
function messageText (message) {
  return (message?.content ?? []).map(block => block.text ?? '').join('\n')
}

/**
 * Build a recording parent agent.
 *
 * The returned agent has no `session` object, so `agentIdentity()` falls back to `String(agent.id)`.
 * @param {object} [options] - initial state.
 * @param {string} [options.id] - the agent id.
 * @param {string} [options.status] - `idle`, `running`, or anything else; a test may reassign it.
 * @returns {object} the parent, with its `deliveries` in order and helpers to read them.
 */
export function createFakeParent (options = {}) {
  /** @type {{how: string, text: string, message: object}[]} */
  const deliveries = []
  const record = (how, message) => { deliveries.push({ how, text: messageText(message), message }) }

  return {
    id: options.id ?? 'fake-parent',
    status: options.status ?? 'idle',
    deliveries,
    steer (message) { record('steer', message) },
    followup (message) { record('followup', message) },
    inject (message) { record('inject', message) },
    /**
     * The deliveries carried by one inbox boundary.
     * @param {'steer'|'followup'|'inject'} how - the boundary.
     * @returns {object[]} those deliveries, in order.
     */
    of (how) {
      return deliveries.filter(delivery => delivery.how === how)
    },
    /**
     * How many deliveries used one boundary.
     * @param {'steer'|'followup'|'inject'} how - the boundary.
     * @returns {number} the count.
     */
    count (how) {
      return this.of(how).length
    },
    /** Forget every delivery recorded so far, so an assertion can scope itself to one turn. */
    clear () {
      deliveries.length = 0
    },
  }
}
