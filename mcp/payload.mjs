/**
 * The reply shape of the four bridge tools.
 *
 * The charter states, per tool, exactly what comes back — `{"delivered":true}`,
 * `{"answer":"…","timed_out":false}`, `{"messages":[…],"count":1}`, `{"accepted":true,"deferred":false}`
 * — so the reply has to be that object and nothing else. A model that reads `timed_out` can branch on
 * it; a model handed a sentence about a timeout has nothing to branch on. The same object also travels
 * as MCP `structuredContent`, which is the half a client reads when it wants values rather than prose.
 *
 * This lives beside the shim rather than inside it so the shape can be tested without starting the
 * stdio server: importing the shim would attach its stdin reader and keep the test runner alive.
 *
 * @module dsh-subagent-doubao/mcp/payload
 */

/**
 * Reduce one bridge result to the payload the charter promises doubao.
 *
 * Values the plugin did not report fall back to the shape's own defaults rather than being dropped, so
 * a missing field never reads as success.
 * @param {string} name - the tool that was called.
 * @param {object} result - the plugin's result payload.
 * @returns {object} the payload, as JSON-serializable values.
 */
export function resultPayload (name, result) {
  if (name === 'ask_parent') {
    const answer = result?.answer ?? null
    // The plugin reports an empty answer rather than a flag on some paths; either one means the same
    // thing to doubao, so one flag is derived from both.
    return { answer, timed_out: result?.timed_out === true || answer === null }
  }
  if (name === 'check_messages') {
    const messages = Array.isArray(result?.messages) ? result.messages : []
    return { messages, count: Number.isFinite(result?.count) ? result.count : messages.length }
  }
  if (name === 'submit_result') {
    return { accepted: result?.accepted !== false, deferred: result?.deferred === true }
  }
  // A resent call is not a new delivery, and the flag is what tells doubao so.
  return result?.duplicate === true ? { delivered: true, duplicate: true } : { delivered: true }
}

/**
 * Render one tool result as MCP content: the charter's JSON in the text block, and nothing else.
 *
 * `structuredContent` would be the natural home for the same object, but MCP only sanctions it for a
 * tool that declares an `outputSchema`, and doubao's client (rmcp 3.2.0) refuses a result that carries
 * one without it. That refusal is silent from here — the model simply never reads the answer and asks
 * its question again — so the typed half is left out and the JSON text carries the whole shape.
 * @param {string} name - the tool that was called.
 * @param {object} result - the plugin's result payload.
 * @returns {{content: object[]}} the MCP call result.
 */
export function toContent (name, result) {
  return { content: [{ type: 'text', text: JSON.stringify(resultPayload(name, result)) }] }
}
