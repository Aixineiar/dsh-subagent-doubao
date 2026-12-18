/**
 * `doubao_models`: the model catalog one ACP connection accepts, plus the current model of one peer.
 *
 * The catalog is the one doubao published in `session/new`; it is not a list this plugin keeps, so a
 * caller with no live conversation gets one temporary handshake instead of an invented answer. A
 * named conversation reports only its current model, because that is the question a caller asks when
 * it wants to know what that peer is running.
 *
 * @module dsh-subagent-doubao/tools/models
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { modelName, probeModelCatalog } from '../models.mjs'
import { compact, normalizeSessionName, sessionKey, sessionKeyPrefix } from './shared.mjs'

/** Parameters of `doubao_models`. */
const MODELS_PARAMETERS = {
  session: {
    type: 'string',
    description:
      'Optional conversation name; report only that conversation\'s current model. Omit it to list every '
      + 'model the ACP connection accepts.',
  },
}

/** Canonical output of `doubao_models`. */
const MODELS_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session: { type: 'string' },
    source: { type: 'string' },
    current: { type: 'string' },
    currentName: { type: 'string' },
    models: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
        },
      },
    },
    efforts: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          name: { type: 'string' },
          description: { type: 'string' },
        },
      },
    },
    error: { type: 'string' },
  },
}

/**
 * Carry out one `doubao_models` call.
 * @param {object} args - arguments already validated against the tool schema.
 * @param {object} deps - plugin wiring plus the call-scoped facts.
 * @param {object} deps.sessions - live sessions by key.
 * @param {object} deps.config - resolved plugin configuration.
 * @param {object} deps.runtime - process and timer source.
 * @param {<T>(task: () => Promise<T>) => Promise<T>} [deps.startGate] - the plugin's one start gate,
 *   handed to the temporary probe so its handshake does not overlap another conversation's.
 * @param {(agent: object, signal?: AbortSignal) => Promise<string>} deps.parentCwd - caller's directory.
 * @param {object} deps.agent - the calling Agent.
 * @param {AbortSignal} [deps.signal] - caller cancellation.
 * @returns {Promise<object>} the canonical tool value.
 */
export async function executeModels (args, deps) {
  const agent = deps.agent
  if (agent === undefined) throw new Error('doubao_models requires a calling agent')

  const name = args.session === undefined ? undefined : normalizeSessionName(args.session)
  if (name !== undefined) {
    const session = deps.sessions.get(sessionKey(agent, name))
    if (session === undefined) {
      throw new Error(`doubao_models: no conversation named "${name}" here; send it a message first`)
    }
    const facts = session.modelFacts()
    return compact({
      session: name,
      current: facts.current,
      currentName: modelName(facts.models, facts.current),
      source: `ACP session "${name}" · ${facts.basis}`,
    })
  }

  const prefix = sessionKeyPrefix(agent)
  const live = [...deps.sessions.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, session]) => session)
    .filter(session => session.status !== 'dead')
    .map(session => ({ session, facts: session.modelFacts() }))
    .find(({ facts }) => facts.models.length > 0)
  if (live !== undefined) {
    return compact({
      source: `ACP session "${live.session.name}" · ${live.facts.basis}`,
      models: live.facts.models,
      efforts: live.facts.efforts,
    })
  }

  // The probe is a real doubao process for as long as the handshake takes, so it must not push a
  // session that is already at its cap over it. A live conversation with a catalog was used above;
  // one with nothing to report is a shape an older session can have, and the caller is told to close
  // one rather than have this tool silently exceed the limit.
  const liveCount = [...deps.sessions.entries()]
    .filter(([key]) => key.startsWith(prefix))
    .map(([, session]) => session)
    .filter(session => session.status === 'idle' || session.status === 'running' || session.status === 'asking')
    .length
  if (Number.isFinite(deps.config?.maxLiveSessions) && liveCount >= deps.config.maxLiveSessions) {
    return {
      source: 'no live session reports a catalog',
      models: [],
      efforts: [],
      error: `all ${liveCount}/${deps.config.maxLiveSessions} parallel slots are in use; close one with `
        + 'mode "close" before asking for a temporary probe',
    }
  }

  const source = 'ACP session/new (temporary session)'
  try {
    const cwd = await deps.parentCwd(agent, deps.signal)
    const facts = await probeModelCatalog({
      config: deps.config,
      runtime: deps.runtime,
      startGate: deps.startGate,
      cwd,
      signal: deps.signal,
    })
    if (facts.models.length === 0) {
      return {
        source: `${source} · ${facts.basis}`,
        models: [],
        efforts: facts.efforts,
        error: 'doubao answered session/new without a model list',
      }
    }
    return compact({
      source: `${source} · ${facts.basis}`,
      models: facts.models,
      efforts: facts.efforts,
    })
  } catch (error) {
    // The CLI may be missing, the handshake may time out, or the session may be refused. Returning
    // the reason is the honest answer; a made-up list would put ids in `doubao_send` that doubao
    // never offered.
    return {
      source,
      models: [],
      efforts: [],
      error: error instanceof Error ? error.message : String(error),
    }
  }
}

/**
 * Turn one `doubao_models` value into text.
 * @param {object} value - canonical tool value.
 * @returns {string} the rendered text.
 */
function renderModels (value) {
  if (value.session !== undefined) {
    if (value.current === undefined) {
      return `doubao (session ${value.session}) has not reported a current model yet.`
    }
    const name = value.currentName === undefined ? '' : ` (${value.currentName})`
    return `doubao (session ${value.session}) is on ${value.current}${name}.\nSource: ${value.source}`
  }
  const lines = ['Models doubao accepts (pass an id unchanged as `doubao_send.model`):']
  if (value.error !== undefined) {
    lines.push(`Could not read the catalog: ${value.error}`)
    lines.push(`Source: ${value.source}`)
    return lines.join('\n')
  }
  lines.push(`Source: ${value.source}`)
  const models = value.models ?? []
  if (models.length === 0) {
    lines.push('- (none reported)')
  } else {
    for (const model of models) {
      lines.push(`- ${model.id}${model.name === undefined ? '' : ` — ${model.name}`}`
        + `${model.description === undefined ? '' : ` (${model.description})`}`)
    }
  }
  const efforts = value.efforts ?? []
  lines.push(efforts.length === 0
    ? 'Reasoning efforts: not reported by this ACP session.'
    : `Reasoning efforts: ${efforts.map(effort => `${effort.id}${effort.name === undefined ? '' : ` (${effort.name})`}`).join(', ')}`)
  return lines.join('\n')
}

/**
 * Bind `doubao_models` to the plugin's runtime dependencies.
 * @param {object} deps - `sessions`, `config`, `runtime`, and `parentCwd`.
 * @returns {object} a registry-ready tool definition.
 */
export function modelsDefinition (deps) {
  return defineTool({
    name: 'doubao_models',
    description:
      'List the model ids this doubao ACP connection accepts, with display names and reasoning tiers '
      + 'when the session reports them. Pass an id unchanged as `doubao_send.model`; a short name is '
      + 'rejected with the known values. With `session`, report only that conversation\'s current '
      + 'model. The list comes from ACP `session/new` (top-level `models.availableModels`, falling '
      + 'back to the model `configOptions` entry); with no live conversation, one temporary session is '
      + 'opened to read it and is then stopped.',
    parameters: MODELS_PARAMETERS,
    // Reading a live session's already-recorded catalog touches nothing; a temporary probe owns its
    // own child and never enters the session table.
    isConcurrencySafe: () => true,
    output: {
      schema: MODELS_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: renderModels(value),
      }],
    },
    execute: (args, exec) => executeModels(args, { ...deps, agent: exec.agent, signal: exec.signal }),
  })
}
