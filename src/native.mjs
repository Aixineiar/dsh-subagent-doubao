/**
 * The host seams this plugin borrows, collected in one module.
 *
 * Two of them need a fallback rather than an import. `@deepseek-ai/dsh-subagent` is not declared as a
 * peer dependency, because a plugin loaded from its own directory cannot resolve a package that only
 * the host ships; and the host's own copy is what defines the semantics we want. So the module is
 * loaded at activation time, when the host's loader is in the picture, and every function used here
 * keeps a local mirror that behaves the same way. A host that exports none of them still gets a
 * working plugin, and a host that exports them gets the host's behaviour.
 *
 * The rest is shared vocabulary: the session event type the pointer is written as, the projection key
 * it is folded under, and the schema that guards it. Those names are read by tests and by the
 * projection registry, so they live in one place instead of being spelled out at each site.
 *
 * @module dsh-subagent-doubao/native
 */

import { accessSync, constants, existsSync, statSync } from 'node:fs'
import { isAbsolute } from 'node:path'

/**
 * The session event type an earlier build wrote the pointer as. Nothing writes it now: the type is
 * outside the host's `KNOWN_SESSION_EVENT_TYPES`, and `Session.append` cannot mark an event ignorable,
 * so one such event made the whole session unreadable. The constant survives so the read path can fold
 * logs written before the change.
 */
export const DOUBAO_SESSION_EVENT = 'doubao/session'

/** The projection that folds those legacy events into one state per session. */
export const DOUBAO_PROJECTION_KEY = 'doubaoPeer'

/** Bump when the folded shape changes; the registry invalidates stored checkpoints by it. */
export const DOUBAO_PROJECTION_VERSION = 1

/** Capability advertisement of an out-of-process backend: a child in another process honours none. */
const NO_START_CAPABILITIES = Object.freeze({
  agentOptions: false,
  agentPreset: false,
  outputSchema: false,
  depthLimit: false,
})

/**
 * Upper bound on the diagnostic one run reports, matching the host's
 * `MAX_SUBAGENT_DIAGNOSTIC_BYTES`: a runaway stderr cannot grow the result the seam reads without
 * limit. The cap counts bytes, because a multibyte message can outgrow the byte budget long before
 * its character count looks large.
 */
const MAX_DIAGNOSTIC_BYTES = 4096

/**
 * Trim a diagnostic to the byte cap the host enforces.
 * @param {unknown} value - whatever the attempt or its exit handler reported.
 * @returns {string|undefined} the trimmed text, or `undefined` when there was nothing to report.
 */
function limitDiagnostic (value) {
  if (typeof value !== 'string' || value === '') return undefined
  const buffer = Buffer.from(value, 'utf8')
  if (buffer.length <= MAX_DIAGNOSTIC_BYTES) return value
  // Drop continuation bytes left dangling by the cut, then the leading byte of the incomplete
  // sequence they belonged to, so the decode cannot pad a partial character with a replacement
  // rune that pushes the text back over the byte cap.
  let end = MAX_DIAGNOSTIC_BYTES
  while (end > 0 && (buffer[end - 1] & 0xc0) === 0x80) end--
  if (end > 0 && buffer[end - 1] >= 0xc0) end--
  return buffer.subarray(0, end).toString('utf8')
}

/**
 * Whether a path names a directory this process may enter.
 * @param {string} path - candidate directory.
 * @returns {boolean} true when it exists, is a directory, and can be entered.
 */
function isEnterableDirectory (path) {
  try {
    if (!existsSync(path)) return false
    if (!statSync(path).isDirectory()) return false
    // POSIX separates "exists" from "enterable": a directory with no traverse bit still shows up in
    // a listing but rejects entry. Windows has no equivalent bit, so the host only probes X_OK off
    // win32, and the mirror follows that split.
    if (process.platform !== 'win32') accessSync(path, constants.X_OK)
    return true
  } catch {
    return false
  }
}

/**
 * Local mirror of the host's `assertUsableCwd`.
 * @param {string} prefix - diagnostic prefix, such as `doubao`.
 * @param {string} label - what the path is, in the words of the diagnostic.
 * @param {string} cwd - the path to check.
 * @returns {string} that path, unchanged.
 * @throws when it is relative or not an accessible directory.
 */
function invalidCwdError (prefix, label, detail, cwd) {
  const error = new Error(`${prefix}: INVALID_CWD: ${label} ${detail}: ${String(cwd)}`)
  // The host throws a typed `SubagentError` carrying this code; the mirror keeps the same identifier
  // on a plain Error so a consumer that branches on `code` cannot tell the deployment apart.
  error.code = 'INVALID_CWD'
  return error
}

function assertUsableCwdMirror (prefix, label, cwd) {
  if (typeof cwd !== 'string' || cwd === '' || !isAbsolute(cwd)) {
    throw invalidCwdError(prefix, label, 'must be an absolute path', cwd)
  }
  if (!isEnterableDirectory(cwd)) {
    throw invalidCwdError(prefix, label, 'is not an accessible directory', cwd)
  }
  return cwd
}

/**
 * Coerce an attempt's output to the content-block array the seam reads.
 *
 * `SubagentResult.output` is `readonly ContentBlock[]`; a string is accepted only so a hand-written
 * caller cannot make the mirror disagree with the host it stands in for.
 * @param {unknown} value - whatever the attempt reported.
 * @returns {Array<object>|undefined} the blocks, or `undefined` when the attempt reported none.
 */
function asBlocks (value) {
  if (Array.isArray(value)) return value
  if (typeof value === 'string') return value === '' ? [] : [{ type: 'text', text: value }]
  return undefined
}

/**
 * Mirror of the host's `settleRunResult`: an attempt that rejects becomes a terminal result rather
 * than a second rejection, and a cancelled attempt reports `aborted` whatever the attempt did.
 * @param {object} parts - the attempt and its cancellation wiring.
 * @param {() => Promise<object>} parts.attempt - runs the work and returns a result.
 * @param {() => boolean} parts.cancelled - whether cancellation already happened.
 * @param {() => Array<object>} parts.collectOutput - output blocks produced so far.
 * @param {() => string|undefined} [parts.collectDiagnostic] - failure text produced so far.
 * @param {(error: Error, stopReason: string) => void} [parts.onError] - diagnostic sink.
 * @param {AbortSignal} parts.signal - the run's signal.
 * @param {() => void} parts.onAbort - the listener that records cancellation.
 * @returns {Promise<{output: Array<object>, stopReason: string, diagnostic?: string}>} the terminal result.
 */
async function settleRunResultMirror (parts) {
  try {
    const result = await parts.attempt()
    if (parts.cancelled()) return { output: parts.collectOutput(), stopReason: 'aborted' }
    const diagnostic = limitDiagnostic(result?.diagnostic)
    return {
      output: asBlocks(result?.output) ?? parts.collectOutput(),
      ...result?.structured === undefined ? {} : { structured: result.structured },
      ...diagnostic === undefined ? {} : { diagnostic },
      stopReason: typeof result?.stopReason === 'string' ? result.stopReason : 'completed',
    }
  } catch (error) {
    if (parts.cancelled()) return { output: parts.collectOutput(), stopReason: 'aborted' }
    try {
      parts.onError?.(error instanceof Error ? error : new Error(String(error)), 'error')
    } catch { /* the sink is best effort */ }
    const diagnostic = limitDiagnostic(parts.collectDiagnostic?.())
    return {
      output: parts.collectOutput(),
      ...diagnostic === undefined ? {} : { diagnostic },
      stopReason: 'error',
    }
  } finally {
    parts.signal.removeEventListener('abort', parts.onAbort)
  }
}

/**
 * Mirror of the host's `subprocessRunHandle`: one memoized teardown that also settles local
 * cancellation, so a child that ignores `cancel` cannot pin the run.
 * @param {object} parts - run identity and teardown.
 * @param {string} parts.id - the run id.
 * @param {Promise<object>} parts.result - the settled result.
 * @param {AbortSignal} parts.signal - the run's signal.
 * @param {() => void} parts.onAbort - listener removed on disposal.
 * @param {() => void} parts.requestCancel - asks the child to stop.
 * @param {() => Promise<void>} parts.teardown - waits for the child to be gone.
 * @returns {{id: string, result: Promise<object>, dispose: () => Promise<void>}} the run handle.
 */
function subprocessRunHandleMirror (parts) {
  let disposal
  return {
    id: parts.id,
    result: parts.result,
    dispose () {
      if (disposal !== undefined) return disposal
      parts.signal.removeEventListener('abort', parts.onAbort)
      try {
        parts.requestCancel()
      } catch { /* the child may already be gone */ }
      disposal = parts.teardown()
      return disposal
    },
  }
}

/** @type {object|undefined} the host module's functions, once loaded. */
let loaded

/** @type {Promise<object>|undefined} the in-flight load. */
let loading

/**
 * Default resolver: load the host package the way activation time does, when the host's own loader
 * can satisfy the bare specifier.
 * @returns {Promise<object>} the resolved host module.
 */
async function defaultResolve () {
  return import('@deepseek-ai/dsh-subagent')
}

/**
 * Load the host's subagent package, once, and keep whatever it exports that this plugin uses.
 *
 * Called at activation and awaited by nothing that a turn waits on: a host without the package is a
 * supported deployment, and the mirrors above are the contract either way. The resolver is an
 * injectable seam: tests hand in a stub that resolves or rejects on demand, so the host / mirror
 * states do not depend on whether the real package happens to be resolvable in the test process.
 * @param {object} [options] - wiring.
 * @param {() => Promise<object>} [options.resolve] - module loader; production leaves this unset.
 * @returns {Promise<object>} the functions to use.
 */
export function subagentNative (options = {}) {
  const resolve = options.resolve ?? defaultResolve
  if (loading === undefined) {
    loading = Promise.resolve()
      .then(() => resolve())
      .then((module) => {
        loaded = {
          source: 'host',
          assertUsableCwd: typeof module.assertUsableCwd === 'function' ? module.assertUsableCwd : assertUsableCwdMirror,
          noStartCapabilities: module.NO_START_CAPABILITIES ?? NO_START_CAPABILITIES,
          settleRunResult: typeof module.settleRunResult === 'function' ? module.settleRunResult : settleRunResultMirror,
          subprocessRunHandle: typeof module.subprocessRunHandle === 'function'
            ? module.subprocessRunHandle
            : subprocessRunHandleMirror,
        }
        return loaded
      })
      .catch(() => {
        loaded = {
          source: 'mirror',
          assertUsableCwd: assertUsableCwdMirror,
          noStartCapabilities: NO_START_CAPABILITIES,
          settleRunResult: settleRunResultMirror,
          subprocessRunHandle: subprocessRunHandleMirror,
        }
        return loaded
      })
  }
  return loading
}

/**
 * Drop the cached load.
 *
 * Activation never calls this: the cache exists so repeated `subagentNative()` calls share one
 * resolved module. Tests call it to re-run the pending → settled lifecycle against another resolver.
 */
export function resetNativeCache () {
  loaded = undefined
  loading = undefined
}

/**
 * Which implementation is in force: `host`, `mirror`, or `pending` before the first load settles.
 * @returns {'host'|'mirror'|'pending'} the state, for `doubao_status` and for tests.
 */
export function nativeSource () {
  if (loaded !== undefined) return loaded.source
  return 'pending'
}

/**
 * Check a working directory before a child is started in it.
 *
 * The host's function is preferred when the package resolved; the mirror follows the same cwd rules
 * (absolute path, enterable directory) and the same diagnostic byte cap. The one residual gap is the
 * host's typed `SubagentError`: the mirror throws a plain Error carrying the same `INVALID_CWD` code.
 * @param {string} prefix - diagnostic prefix, such as `doubao`.
 * @param {string} label - what the path is, in the words of the diagnostic.
 * @param {string} cwd - the path to check.
 * @returns {string} that path, unchanged.
 * @throws when it is relative or not an accessible directory.
 */
export function assertUsableCwd (prefix, label, cwd) {
  const impl = loaded?.assertUsableCwd ?? assertUsableCwdMirror
  return impl(prefix, label, cwd)
}

/**
 * The capability advertisement an out-of-process provider must publish.
 * @returns {object} the frozen capability record.
 */
export function noStartCapabilities () {
  return loaded?.noStartCapabilities ?? NO_START_CAPABILITIES
}
