/**
 * `doubao_status`: the snapshot of every conversation this agent owns, plus the bridge and provider health.
 *
 * Reading the session table and the bridge summary touches nothing a sibling call owns, so the tool
 * is concurrency safe. The renderer turns one canonical value into one block per conversation plus a
 * trailing bridge line.
 *
 * @module dsh-subagent-doubao/tools/status
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { normalizeSessionName, sessionKeyPrefix } from './shared.mjs'

/** Parameters of `doubao_status`. */
const STATUS_PARAMETERS = {
  session: {
    type: 'string',
    description: 'Optional conversation name to report alone.',
  },
}

/** Canonical output of `doubao_status`. */
const STATUS_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessions: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
    },
    live: { type: 'number' },
    maxLiveSessions: { oneOf: [{ type: 'number' }, { type: 'null' }] },
    bridge: {
      type: 'object',
      additionalProperties: false,
      properties: {
        listening: { oneOf: [{ type: 'boolean' }, { type: 'null' }] },
        connections: { oneOf: [{ type: 'number' }, { type: 'null' }] },
        lastError: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
    provider: {
      type: 'object',
      additionalProperties: false,
      properties: {
        exposed: { type: 'boolean' },
        registered: { type: 'boolean' },
        reason: { oneOf: [{ type: 'string' }, { type: 'null' }] },
      },
    },
  },
}

/**
 * Read the bridge's health without assuming the fields exist; a bridge from an older or newer
 * checkout may expose none of them.
 * @param {object} [bridge] - the plugin's bridge instance.
 * @returns {{listening: boolean|null, connections: number|null, lastError: string|null}} the summary,
 *   with `null` standing for a value this bridge build does not publish.
 */
function bridgeHealth (bridge) {
  return {
    listening: typeof bridge?.listening === 'boolean' ? bridge.listening : null,
    connections: Number.isFinite(bridge?.connections) ? bridge.connections : null,
    lastError: typeof bridge?.lastError === 'string' ? bridge.lastError : null,
  }
}

/**
 * Report the state of the optional one-shot `doubao` subagent provider.
 *
 * `exposeProvider: true` is an explicit opt-in, so the outcome has to be readable: a tool instance bound
 * to a provider name that never registered looks exactly like a tool that was never mounted.
 * @param {object} [provider] - `{ exposed, registered, reason }` from the plugin, when it tracks it.
 * @returns {{exposed: boolean, registered: boolean, reason: string|null}} the health summary.
 */
function providerHealth (provider) {
  return {
    exposed: provider?.exposed === true,
    registered: provider?.registered === true,
    reason: provider?.reason ?? null,
  }
}

/**
 * Carry out one `doubao_status` call.
 * @param {object} args - arguments already validated against the tool schema.
 * @param {object} deps - plugin wiring plus the calling Agent.
 * @param {object} deps.sessions - live sessions by key.
 * @param {object} deps.config - resolved plugin configuration.
 * @param {object} [deps.bridge] - the plugin's bridge instance.
 * @param {object} deps.agent - the calling Agent.
 * @returns {Promise<object>} the canonical tool value: this agent's rows, the live count and cap,
 *   and the bridge summary.
 */
export async function executeStatus (args, deps) {
  const agent = deps.agent
  if (agent === undefined) throw new Error('doubao_status requires a calling agent')
  const prefix = sessionKeyPrefix(agent)
  const wanted = args.session === undefined ? undefined : normalizeSessionName(args.session)
  const rows = [...deps.sessions.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, session]) => {
      const row = session.snapshot
      // A dead session keeps its name and its resume id but owns no process; flagging it keeps the
      // row from reading like a live conversation that simply stopped answering.
      return { ...row, live: row.state !== 'dead' }
    })
  const visible = wanted === undefined ? rows : rows.filter(row => row.name === wanted)
  // Only the states that hold a process take one of the configured slots; `new` has not started and
  // `dead` has already released its process, so neither belongs in the count.
  const live = rows.filter(row => row.state === 'idle' || row.state === 'running' || row.state === 'asking').length
  return {
    sessions: visible,
    live,
    maxLiveSessions: Number.isFinite(deps.config?.maxLiveSessions) ? deps.config.maxLiveSessions : null,
    bridge: bridgeHealth(deps.bridge),
    provider: providerHealth(deps.provider),
  }
}

/**
 * Turn one `doubao_status` value into one block per conversation plus a trailing bridge line.
 *
 * The first line of a block is what the peer is doing right now; the indented second line is what it
 * is configured with and what has gone wrong. Both are rendered rather than trimmed: a caller that
 * cannot see the session id cannot resume a crashed conversation, and one that cannot see the effort
 * or the closing source has no way to tell a rule that worked from one that was bypassed.
 * @param {object} value - canonical tool value.
 * @returns {string} the rendered text.
 */
function renderStatus (value) {
  const rows = value.sessions ?? []
  /** Drop the parts a row does not publish, so a missing value leaves no empty separator. */
  const join = (parts) => parts.filter(part => part !== undefined && part !== null && part !== '').join(' · ')
  const live = value.live ?? '?'
  const cap = value.maxLiveSessions ?? '?'
  const lines = [`live ${live}/${cap} (idle/running/asking hold a slot; a dead process frees it)`]
  lines.push(...(rows.length === 0
    ? ['No doubao conversations are live.']
    : rows.flatMap((row) => {
        // The live id and the resume id are the same conversation: show whichever one exists, once.
        // After a crash the live id is gone and the resume id is what a recovery call needs.
        const visibleId = row.sessionId ?? row.resumeSessionId ?? null
        const lastExit = row.lastExit === null || row.lastExit === undefined ? undefined : row.lastExit
        const exitLabel = lastExit?.classified?.replaceAll('-', ' ')
        const activity = join([
          `${row.name}: ${row.state}`,
          row.live === false ? 'dead: no process, close it to free the name' : undefined,
          visibleId === null ? undefined : `id ${visibleId}`,
          lastExit === undefined
            ? undefined
            : `last exit: code ${lastExit.code ?? '?'} (${exitLabel ?? 'unknown'})`
              + (lastExit.classified === 'login-required'
                  ? '; run doubao login in a terminal, then retry with the same id'
                  : lastExit.classified === 'shared-service-lost'
                    ? '; safe to retry, the session id is preserved'
                    : ''),
          `queued ${row.queued}`,
          row.queueDropped > 0 ? `${row.queueDropped} dropped by the queue cap` : undefined,
          row.pendingSteer > 0
            ? `unread mid-turn ${row.pendingSteer} (read on its next check_messages)`
            : undefined,
          row.steerDropped > 0 ? `${row.steerDropped} dropped from that queue` : undefined,
          row.pendingAsk === null || row.pendingAsk === undefined ? undefined : `waiting for: ${row.pendingAsk}`,
          row.lastTool === null || row.lastTool === undefined ? undefined : `last tool: ${row.lastTool}`,
          Number.isFinite(row.toolCalls) && row.toolCalls > 0 ? `tools ${row.toolCalls}` : undefined,
          row.usage === null || row.usage === undefined
            ? undefined
            : `context ${row.usage.used ?? '?'}/${row.usage.size ?? '?'}`,
        ])
        const facts = join([
          `cwd ${row.cwd ?? '(unset)'}`,
          `model ${row.model ?? '(default)'}`,
          `effort ${row.effort ?? '(default)'}`,
          `session mode ${row.sessionMode ?? '(unset)'}`,
          `charter v${row.charterVersion ?? '?'}`,
          `closing ${row.closingSource ?? 'n/a'}`,
          row.bridgePrefix === null || row.bridgePrefix === undefined ? undefined : `bridge ${row.bridgePrefix}`,
          row.imagesUnavailable === null || row.imagesUnavailable === undefined
            ? undefined
            : `images unavailable: ${row.imagesUnavailable}`,
          row.configMismatch === null || row.configMismatch === undefined ? undefined : `config: ${row.configMismatch}`,
          row.approvalUnavailable === null || row.approvalUnavailable === undefined
            ? undefined
            : `approval unavailable: ${row.approvalUnavailable}`,
          (row.resumeSessionId === null || row.resumeSessionId === undefined) && row.state !== 'dead'
            ? undefined
            : `resume: ${row.unusable !== null && row.unusable !== undefined
                ? 'unusable'
                : row.loginRequired === true
                  ? 'login required'
                  : row.resumeSessionId === null || row.resumeSessionId === undefined ? 'unavailable' : 'available'}`,
          row.undelivered > 0 ? `${row.undelivered} undelivered settlement(s)` : undefined,
          row.lastError === null || row.lastError === undefined ? undefined : `last error: ${row.lastError}`,
        ])
        const out = [activity, `  ${facts}`]
        if (Array.isArray(row.planTail) && row.planTail.length > 0) {
          out.push(`  plan: ${row.planTail.map(entry => `${entry.status ?? '?'} ${entry.content ?? ''}`.trim()).join(' → ')}`)
        }
        return out
      })))
  const bridge = value.bridge ?? {}
  const listening = bridge.listening === true
    ? 'listening'
    : bridge.listening === false ? 'not listening' : 'unknown'
  lines.push(
    `Bridge: ${listening} · connections ${bridge.connections ?? 'unknown'}`
    + (bridge.lastError === null || bridge.lastError === undefined ? '' : ` · last error: ${bridge.lastError}`),
  )
  const provider = value.provider
  if (provider !== undefined && provider !== null) {
    lines.push(
      provider.exposed !== true
        ? 'One-shot provider: off'
        : provider.registered === true
          ? 'One-shot provider: registered as "doubao"'
          : `One-shot provider: NOT registered — ${provider.reason ?? 'no reason recorded'}`,
    )
  }
  return lines.join('\n')
}

/**
 * Bind `doubao_status` to the plugin's runtime dependencies.
 * @param {object} deps - `sessions`, the bridge instance, and the optional provider state.
 * @returns {object} a registry-ready tool definition.
 */
export function statusDefinition (deps) {
  return defineTool({
    name: 'doubao_status',
    description:
      'Report every doubao conversation this agent owns: working directory, model, whether it is idle, '
      + 'running, or blocked on a question, and how many messages are queued. Also report whether the '
      + 'optional one-shot "doubao" subagent provider is registered, and why not when it is not. The '
      + 'first line is `live N/max`: how many of this DSH session\'s parallel doubao processes are '
      + 'running against the configured cap.',
    parameters: STATUS_PARAMETERS,
    // Reading the session table and the bridge summary touches nothing a sibling call owns.
    isConcurrencySafe: () => true,
    output: {
      schema: STATUS_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: renderStatus(value),
      }],
    },
    execute: (args, exec) => executeStatus(args, { ...deps, agent: exec.agent }),
  })
}
