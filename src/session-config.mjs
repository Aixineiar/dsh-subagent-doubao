/**
 * Session configuration: model, effort, session mode, and generic config option writes.
 *
 * Every function takes the peer session as a friend handle. The session owns the wire and its
 * snapshot; this module owns the rules for what the agent offers and how a refusal is recorded
 * instead of thrown.
 *
 * @module dsh-subagent-doubao/session-config
 */

import { catalogFromSessionFacts } from './models.mjs'

/**
 * Flatten a select option list, which ACP may send either flat or grouped.
 *
 * A `SessionConfigSelectGroup` carries a nested `options` array and no `value`, so reading `value`
 * off every entry of a grouped list yields nothing but `undefined` and every wanted value looks
 * unavailable.
 * @param {object[]} entries - `SessionConfigSelectOptions` entries.
 * @returns {object[]} plain `SessionConfigSelectOption` entries.
 */
function flattenSelectOptions (entries) {
  const flat = []
  for (const entry of entries) {
    if (Array.isArray(entry?.options)) flat.push(...flattenSelectOptions(entry.options))
    else flat.push(entry)
  }
  return flat
}

/**
 * Resolve a configuration option by category and value.
 * @param {object[]} configOptions - options reported by the agent.
 * @param {'model'|'thought_level'} category - option family.
 * @param {string} wanted - desired value id.
 * @returns {{configId: string, value: string} | {error: string}} the match or a diagnostic.
 */
function matchOption (configOptions, category, wanted) {
  const option = configOptions.find(candidate => candidate.category === category)
  if (option === undefined) return { error: `doubao exposes no ${category} option` }
  const values = flattenSelectOptions(option.options ?? [])
    .map(entry => entry.value)
    .filter(value => value !== undefined)
  if (!values.includes(wanted)) {
    return { error: `${category} "${wanted}" is not available; known values: ${values.join(', ')}` }
  }
  return { configId: option.id, value: wanted }
}

/**
 * Switch one configuration option and record the effect.
 * @param {object} peer - the peer session.
 * @param {'model'|'thought_level'} category - option family.
 * @param {string} wanted - desired value.
 * @param {object} [target] - session to change; defaults to the peer, and is the session being
 *   built when a replacement is prepared.
 * @param {{strict?: boolean}} [options] - whether a mismatch is an error or a recorded fact.
 * @returns {Promise<void>} settles after the agent confirms.
 */
export async function applyOption (peer, category, wanted, target = peer, options = {}) {
  const strict = options.strict !== false
  const matched = matchOption(target.configOptions, category, wanted)
  if (matched.error !== undefined) {
    if (strict) throw new Error(matched.error)
    target.configMismatch = matched.error
    return
  }
  if (target.configOptions.find(option => option.category === category)?.currentValue === wanted) {
    if (category === 'model') target.model = wanted
    else target.effort = wanted
    target.configMismatch = undefined
    return
  }
  const result = await target.client.setConfigOption({
    sessionId: target.sessionId,
    configId: matched.configId,
    value: matched.value,
  })
  target.configOptions = result.configOptions.length > 0 ? result.configOptions : target.configOptions
  if (category === 'model') target.model = wanted
  else target.effort = wanted
  target.configMismatch = undefined
}

/**
 * Switch the ACP session mode, which is a different axis from reasoning effort.
 * @param {object} peer - the peer session.
 * @param {string} modeId - wanted mode.
 * @param {object} [target] - session to change; defaults to the peer.
 * @param {{strict?: boolean}} [options] - whether an unknown mode is an error or a recorded fact.
 * @returns {Promise<void>} settles after the agent confirms.
 */
export async function applyMode (peer, modeId, target = peer, options = {}) {
  const strict = options.strict !== false
  const available = Array.isArray(target.modes?.availableModes)
    ? target.modes.availableModes.map(mode => mode.id).filter(id => typeof id === 'string')
    : []
  if (available.length > 0 && !available.includes(modeId)) {
    const detail = `sessionMode "${modeId}" is not available; known modes: ${available.join(', ')}`
    if (strict) throw new Error(detail)
    target.configMismatch = detail
    return
  }
  if (target.modes?.currentModeId !== modeId) {
    await target.client.setMode({ sessionId: target.sessionId, modeId })
    target.modes = { ...target.modes, currentModeId: modeId }
  }
  target.sessionMode = modeId
  target.configMismatch = undefined
}

/**
 * Write one or more ACP configuration options by their own ids.
 *
 * This is the generic door beside `model` and `effort`: whatever else the agent exposes as a
 * `session/set_config_option` row can be set without the plugin learning its name first. An unknown
 * id is reported with the ids that do exist, because the alternative is a silent no-op.
 * @param {object} peer - the peer session.
 * @param {Record<string, string|boolean>} entries - option id to value.
 * @param {object} [target] - session to change; defaults to the peer.
 * @param {{strict?: boolean}} [options] - whether an unknown id is an error or a recorded fact.
 * @returns {Promise<void>} settles after every option is confirmed.
 */
export async function applyConfigEntries (peer, entries, target = peer, options = {}) {
  const strict = options.strict !== false
  for (const [configId, value] of Object.entries(entries ?? {})) {
    const option = target.configOptions.find(candidate => candidate.id === configId)
    if (option === undefined) {
      const known = target.configOptions.map(candidate => candidate.id).filter(id => typeof id === 'string')
      const detail = `config "${configId}" is not available; known ids: ${known.length > 0 ? known.join(', ') : '(none)'}`
      if (strict) throw new Error(detail)
      target.configMismatch = detail
      continue
    }
    const result = await target.client.setConfigOption({
      sessionId: target.sessionId,
      configId,
      value,
    })
    target.configOptions = result.configOptions.length > 0 ? result.configOptions : target.configOptions
    target.configMismatch = undefined
  }
  refreshFromOptions(peer, target)
}

/**
 * Apply every configured option to a session being built, recording a refusal rather than throwing.
 *
 * A configuration value this doubao does not offer is an operator's typo. Making it fatal would
 * leave the conversation unusable until someone edits the profile, so the session opens with what
 * the agent does offer and `doubao_status` carries the mismatch for whoever fixes it.
 * @param {object} peer - the peer session.
 * @param {object} target - the session being built.
 * @returns {Promise<void>} settles after every attempt.
 */
export async function applyConfigured (peer, target) {
  const steps = []
  if (peer.config.model !== undefined) {
    steps.push(['model', () => applyOption(peer, 'model', peer.config.model, target, { strict: false })])
  }
  if (peer.config.effort !== undefined) {
    steps.push(['effort', () => applyOption(peer, 'thought_level', peer.config.effort, target, { strict: false })])
  }
  if (peer.config.sessionMode !== undefined) {
    steps.push(['sessionMode', () => applyMode(peer, peer.config.sessionMode, target, { strict: false })])
  }
  if (peer.config.config !== undefined) {
    steps.push(['config', () => applyConfigEntries(peer, peer.config.config, target, { strict: false })])
  }
  for (const [label, run] of steps) {
    try {
      await run()
    } catch (error) {
      target.configMismatch = `${label}: ${error instanceof Error ? error.message : String(error)}`
    }
  }
}

/**
 * Re-read model, effort and mode off the option list, so a generic config write that touched one of
 * them leaves the snapshot and the charter quoting the new value.
 * @param {object} peer - the peer session.
 * @param {object} [target] - session to refresh; defaults to the peer.
 * @returns {void}
 */
export function refreshFromOptions (peer, target = peer) {
  const model = target.configOptions.find(option => option.category === 'model')?.currentValue
  const effort = target.configOptions.find(option => option.category === 'thought_level')?.currentValue
  if (model !== undefined) target.model = model
  if (effort !== undefined) target.effort = effort
}

/**
 * Read the model catalog this session's ACP connection reported, with the live current value.
 *
 * The catalog itself is fixed for the life of the session; the current model can move when a later
 * call passes `model` or when doubao reports `config_option_update`. `peer.model` therefore wins
 * over the value the session opened with.
 * @param {object} peer - the peer session.
 * @returns {{models: object[], efforts: object[], current: string|undefined, basis: string}} the catalog.
 */
export function modelFacts (peer) {
  const facts = catalogFromSessionFacts({ models: peer.models, configOptions: peer.configOptions })
  return {
    ...facts,
    current: peer.model ?? facts.current ?? peer.config.model,
  }
}
