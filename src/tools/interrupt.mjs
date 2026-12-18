/**
 * `doubao_interrupt`: stop the turn a peer is running without sending anything.
 *
 * Scope matches the native `interrupt_agent`: the turn that is running ends, anything queued behind it
 * stays queued, and the peer is usable afterwards. Sending a message is a different call.
 *
 * @module dsh-subagent-doubao/tools/interrupt
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { normalizeSessionName, sessionKey } from './shared.mjs'

/** Parameters of `doubao_interrupt`. */
const INTERRUPT_PARAMETERS = {
  session: {
    type: 'string',
    description: 'Conversation whose running turn should stop; defaults to "default".',
  },
}

/** Canonical output of `doubao_interrupt`. */
const INTERRUPT_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session: { type: 'string' },
    interrupted: { type: 'boolean' },
    confirmed: { type: 'boolean' },
    state: { type: 'string' },
  },
}

/**
 * Carry out one `doubao_interrupt` call.
 * @param {object} args - arguments already validated against the tool schema.
 * @param {object} deps - plugin wiring plus the calling agent.
 * @param {object} deps.sessions - live sessions by key.
 * @param {object} deps.agent - the calling Agent.
 * @returns {Promise<object>} the canonical tool value.
 */
export async function executeInterrupt (args, deps) {
  const agent = deps.agent
  if (agent === undefined) throw new Error('doubao_interrupt requires a calling agent')
  const name = normalizeSessionName(args.session)
  const session = deps.sessions.get(sessionKey(agent, name))
  if (session === undefined) return { session: name, interrupted: false, confirmed: true, state: 'absent' }
  const outcome = await session.interruptTurn()
  return { session: name, interrupted: outcome.interrupted, confirmed: outcome.confirmed, state: outcome.state }
}

/**
 * Turn one `doubao_interrupt` value into text.
 * @param {object} value - canonical tool value.
 * @returns {string} the rendered text.
 */
function renderInterrupt (value) {
  if (value.state === 'absent') {
    return `No doubao conversation named ${value.session} is running here; nothing was interrupted.`
  }
  if (value.interrupted === true) {
    if (value.confirmed === false) {
      return `Doubao did not confirm the stop; the turn may still be running (session ${value.session}). `
        + 'Wait for its next message, or start a new conversation with newSession: true if it is stuck.'
    }
    return `Doubao stopped the turn it was running (session ${value.session}); anything queued behind it still runs.`
  }
  return `Doubao was not running a turn (session ${value.session}, ${value.state}); nothing to stop.`
}

/**
 * Bind `doubao_interrupt` to the plugin's runtime dependencies.
 * @param {object} deps - `sessions`.
 * @returns {object} a registry-ready tool definition.
 */
export function interruptDefinition (deps) {
  return defineTool({
    name: 'doubao_interrupt',
    description:
      'Stop the turn doubao is running, without sending anything. Messages already queued behind it still '
      + 'run, and the conversation stays usable. Use doubao_send with `interrupt` when a message should '
      + 'cancel the running turn and be read by it.',
    parameters: INTERRUPT_PARAMETERS,
    // Cancelling a turn touches only this conversation's own session; a second interrupt finds nothing
    // running and reports it. It never changes what the parent agent owns.
    isConcurrencySafe: () => true,
    output: {
      schema: INTERRUPT_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: renderInterrupt(value),
      }],
    },
    execute: (args, exec) => executeInterrupt(args, { ...deps, agent: exec.agent }),
  })
}
