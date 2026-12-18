/**
 * `doubao_wait`: block until one peer does something readable or the wait runs out.
 *
 * The native `wait_agent` blocks on the caller's own inbox and reports only whether it timed out, so
 * this reports the same two facts about one peer: the wait ended, and what state the peer is in now.
 * The words themselves keep their own delivery path, which is why nothing is consumed here.
 *
 * @module dsh-subagent-doubao/tools/wait
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { assertWaitSeconds, compact, normalizeSessionName, sessionKey } from './shared.mjs'

/** Parameters of `doubao_wait`. */
const WAIT_PARAMETERS = {
  session: {
    type: 'string',
    description: 'Conversation to wait on; defaults to "default". The conversation must already exist.',
  },
  waitSeconds: {
    type: 'integer',
    description: 'How long to wait before reporting that nothing happened. Defaults to the plugin setting.',
  },
}

/** Canonical output of `doubao_wait`. */
const WAIT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session: { type: 'string' },
    timedOut: { type: 'boolean' },
    state: { type: 'string' },
    sessionId: { type: 'string' },
  },
}

/**
 * Carry out one `doubao_wait` call.
 * @param {object} args - arguments already validated against the tool schema.
 * @param {object} deps - plugin wiring plus the calling agent.
 * @param {object} deps.sessions - live sessions by key.
 * @param {object} deps.config - resolved plugin configuration.
 * @param {object} deps.agent - the calling Agent.
 * @param {AbortSignal} [deps.signal] - caller cancellation.
 * @returns {Promise<object>} the canonical tool value.
 */
export async function executeWait (args, deps) {
  const agent = deps.agent
  if (agent === undefined) throw new Error('doubao_wait requires a calling agent')
  assertWaitSeconds(args.waitSeconds, 'doubao_wait')
  const name = normalizeSessionName(args.session)
  const session = deps.sessions.get(sessionKey(agent, name))
  if (session === undefined) {
    throw new Error(`doubao_wait: no conversation named "${name}" here; send it a message first`)
  }
  const outcome = await session.waitForActivity({ seconds: args.waitSeconds, signal: deps.signal })
  return compact({
    session: name,
    timedOut: outcome.timedOut,
    state: outcome.state,
    sessionId: outcome.sessionId,
  })
}

/**
 * Turn one `doubao_wait` value into text.
 * @param {object} value - canonical tool value.
 * @returns {string} the rendered text.
 */
function renderWait (value) {
  if (value.timedOut === true) {
    return `Nothing arrived from doubao (session ${value.session}) during the wait; it is still ${value.state}.`
  }
  return `Doubao moved (session ${value.session}, now ${value.state}). Its message or settlement keeps its own `
    + 'delivery path, so read it there rather than here.'
}

/**
 * Bind `doubao_wait` to the plugin's runtime dependencies.
 * @param {object} deps - `sessions` and `config`.
 * @returns {object} a registry-ready tool definition.
 */
export function waitDefinition (deps) {
  return defineTool({
    name: 'doubao_wait',
    description:
      'Wait until doubao does something you can read — a message, a question, or the end of its turn — or '
      + 'until the wait runs out. Nothing is consumed: the words still arrive on their own, so use this '
      + 'instead of polling doubao_status. Returns whether the wait timed out and the state doubao is in now.',
    parameters: WAIT_PARAMETERS,
    output: {
      schema: WAIT_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: renderWait(value),
      }],
    },
    execute: (args, exec) => executeWait(args, { ...deps, agent: exec.agent, signal: exec.signal }),
  })
}
