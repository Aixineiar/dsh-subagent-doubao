/**
 * The model catalog one ACP session reports, and how to read it without a live conversation.
 *
 * doubao answers `session/new` with two views of the same list: a top-level `models` object
 * (`currentModelId` plus `availableModels` of `{ modelId, name }`) and a `configOptions` entry whose
 * `category` is `model` (`currentValue` plus select options of `{ value, name }`). The top-level object
 * is the dedicated model surface; the config option is the fallback, because the plugin already reads
 * it for `session/set_config_option`. Neither `initialize` nor the plugin configuration carries the
 * list, so a caller with no live conversation needs one temporary `session/new` to read it.
 *
 * @module dsh-subagent-doubao/models
 */

import { AcpClient } from './acp.mjs'

/**
 * Flatten a select option list, which ACP may send either flat or grouped.
 *
 * A group entry carries a nested `options` array and no `value`, so reading `value` off every entry
 * of a grouped list yields nothing but `undefined`.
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
 * Turn one option family into the `{ id, name, description }` rows the tool reports.
 * @param {object[]} entries - flat select options.
 * @returns {{id: string, name?: string, description?: string}[]} the rows.
 */
function optionRows (entries) {
  const rows = []
  const seen = new Set()
  for (const entry of entries) {
    const id = entry?.value
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    seen.add(id)
    rows.push({
      id,
      ...typeof entry.name === 'string' && entry.name !== '' ? { name: entry.name } : {},
      ...typeof entry.description === 'string' && entry.description !== ''
        ? { description: entry.description }
        : {},
    })
  }
  return rows
}

/**
 * Read the model catalog out of one session's ACP facts.
 *
 * `models.availableModels` wins when present because it is the model surface proper; the
 * `configOptions` model entry is used when a session reports only the older shape. The reasoning
 * tiers have no equivalent outside the `thought_level` option, so they are absent when it is.
 * @param {{models?: object|null, configOptions?: object[]|null}} facts - what `session/new` or
 *   `session/load` answered, or the live state of one session.
 * @returns {{models: object[], efforts: object[], current: string|undefined, basis: string}} the
 *   catalog and where it came from.
 */
export function catalogFromSessionFacts (facts) {
  const configOptions = Array.isArray(facts?.configOptions) ? facts.configOptions : []
  const modelOption = configOptions.find(option => option?.category === 'model')
  const effortOption = configOptions.find(option => option?.category === 'thought_level')

  const available = Array.isArray(facts?.models?.availableModels)
    ? facts.models.availableModels
    : []
  const fromModels = []
  const seen = new Set()
  for (const entry of available) {
    const id = entry?.modelId
    if (typeof id !== 'string' || id === '' || seen.has(id)) continue
    seen.add(id)
    fromModels.push({
      id,
      ...typeof entry.name === 'string' && entry.name !== '' ? { name: entry.name } : {},
      ...typeof entry.description === 'string' && entry.description !== ''
        ? { description: entry.description }
        : {},
    })
  }

  const models = fromModels.length > 0
    ? fromModels
    : optionRows(flattenSelectOptions(modelOption?.options ?? []))
  const efforts = optionRows(flattenSelectOptions(effortOption?.options ?? []))
  const current = typeof facts?.models?.currentModelId === 'string'
    ? facts.models.currentModelId
    : typeof modelOption?.currentValue === 'string' ? modelOption.currentValue : undefined

  const basis = fromModels.length > 0
    ? 'models.availableModels'
    : models.length > 0 ? 'configOptions.model' : 'none'
  return { models, efforts, current, basis }
}

/**
 * Find the display name of one model id in a catalog.
 * @param {object[]} models - catalog rows.
 * @param {string} [id] - the model id.
 * @returns {string|undefined} its display name, when the catalog carries one.
 */
export function modelName (models, id) {
  if (id === undefined) return undefined
  return models.find(model => model.id === id)?.name
}

/**
 * Read the catalog from a temporary ACP session, for a caller that has no live conversation.
 *
 * `session/new` is the only place doubao publishes the list, so this starts one child, opens one
 * session, reads the answer, and stops the child again. The temporary session is never entered in the
 * plugin's table, held open, or counted against `maxLiveSessions`.
 * @param {object} options - launch settings.
 * @param {object} options.config - resolved plugin configuration.
 * @param {{spawn: (spec: object) => object, timeout: (callback: () => void, delay: number) => (() => void),
 *   sharedService?: {ensure: () => Promise<unknown>}}} options.runtime
 *   process and timer source. `sharedService` is the plugin's service supervisor; the probe awaits it
 *   before spawning, so a temporary session never becomes the host the other conversations depend on.
 * @param {string} options.cwd - working directory for the temporary session.
 * @param {(line: string) => void} [options.onStderr] - stderr sink.
 * @param {AbortSignal} [options.signal] - caller cancellation; aborting it reaps the temporary child
 *   through the client's dispose ladder instead of waiting out the guards.
 * @param {<T>(task: () => Promise<T>) => Promise<T>} [options.startGate] - the plugin's one start
 *   gate; the handshake and `session/new` take their turn behind every other start of that run.
 * @returns {Promise<{models: object[], efforts: object[], current: string|undefined, basis: string}>}
 *   the catalog.
 */
export async function probeModelCatalog (options) {
  const client = new AcpClient({
    spawn: options.runtime.spawn,
    timer: options.runtime,
    command: options.config.doubaoExe,
    args: options.config.args,
    cwd: options.cwd,
    graceMs: options.config.disposeGraceMs,
    permission: options.config.permission,
    onStderr: options.onStderr,
    onSessionUpdate: () => {},
    signal: options.signal,
  })
  // Only the start is gated. The handshake and `session/new` authenticate against the same local
  // runtime as every other child this plugin starts, so they take turns; reading the answer and
  // reaping the child are this probe's own business and must not hold the gate. The gate releases
  // on a throw, so the `finally` below always runs outside it.
  const open = async () => {
    // The temporary session is a real ACP child and authenticates against the same shared service as
    // every conversation, so it passes the same check before it spawns.
    await options.runtime?.sharedService?.ensure?.()
    await client.start()
    return client.newSession({ cwd: options.cwd, mcpServers: [] })
  }
  try {
    const opened = options.startGate === undefined ? await open() : await options.startGate(open)
    return catalogFromSessionFacts(opened)
  } finally {
    try {
      await client.dispose({ graceMs: options.config.disposeGraceMs })
    } catch { /* the temporary child is gone or is being reaped */ }
  }
}
