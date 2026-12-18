/**
 * Session-table keys, name normalization, and the small value helpers every tool body shares.
 *
 * The table, the close branch, the ownership filter, and the wait-budget check all go through this
 * one place, so a rule about who a conversation belongs to or what a name may contain does not drift
 * between the five tool definitions.
 *
 * @module dsh-subagent-doubao/tools/shared
 */

/** What a conversation name may contain: a key that is safe in one line of a tool result. */
const SESSION_NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/

/**
 * The stable name of the DSH session an agent speaks for. The agent object is rebuilt on every boot;
 * the session id it belongs to is the same one across restarts, so it is what ties a stored doubao
 * conversation to the conversation that opened it.
 * @param {object} agent - the calling Agent.
 * @returns {string} the session id, or the agent id when the agent exposes none.
 */
export function agentIdentity (agent) {
  const sessionId = agent?.session?.header?.id
  return typeof sessionId === 'string' && sessionId !== '' ? sessionId : String(agent?.id)
}

/**
 * Build the session-table key for one agent and one conversation name. The table, the close branch,
 * and the ownership filter all go through this one formula.
 * @param {object} agent - the calling Agent.
 * @param {string} [name] - conversation name; omitted means `default`.
 * @returns {string} the key.
 */
export function sessionKey (agent, name) {
  return `${agentIdentity(agent)}:${name ?? 'default'}`
}

/**
 * Derive the prefix shared by every conversation key of one agent. The empty name yields the bare
 * separator, so the prefix is by construction the start of `sessionKey` output.
 * @param {object} agent - the calling Agent.
 * @returns {string} the prefix, separator included.
 */
export function sessionKeyPrefix (agent) {
  return sessionKey(agent, '')
}

/**
 * Normalize one conversation name.
 *
 * A name becomes part of a table key and travels as an MCP argument, so an unconstrained string turns
 * into two conversations for one name — `work` and `work ` — and a trailing separator in the key
 * produces a display name with a trailing slash. An empty string is the caller saying nothing, which
 * is `default`; anything else has to be a name.
 * @param {string} [name] - what the caller passed.
 * @returns {string} the name to use.
 * @throws when the name contains anything outside the allowed set.
 */
export function normalizeSessionName (name) {
  if (name === undefined || name === null) return 'default'
  if (typeof name !== 'string') throw new Error('`session` must be a string')
  const trimmed = name.trim()
  if (trimmed === '') return 'default'
  if (!SESSION_NAME.test(trimmed)) {
    throw new Error(
      `invalid session name ${JSON.stringify(name)}: use 1-32 characters from a-z, 0-9, "_" and "-", `
      + 'starting with a letter or digit',
    )
  }
  return trimmed
}

/**
 * Drop undefined members so the tool's canonical value stays lossless JSON.
 * @param {Record<string, unknown>} source - candidate fields.
 * @returns {Record<string, unknown>} only the defined ones.
 */
export function compact (source) {
  return Object.fromEntries(Object.entries(source).filter(([, value]) => value !== undefined))
}

/**
 * Reject a wait budget that cannot mean anything.
 * @param {unknown} seconds - what the caller passed.
 * @param {string} tool - tool name, for the message.
 * @returns {void}
 * @throws when the value is present but not a positive number.
 */
export function assertWaitSeconds (seconds, tool) {
  if (seconds !== undefined && (!Number.isFinite(seconds) || seconds <= 0)) {
    throw new Error(`${tool}: waitSeconds must be a positive number of seconds, got ${JSON.stringify(seconds)}`)
  }
}
