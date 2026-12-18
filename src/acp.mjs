/**
 * ACP v1 client for one doubao child process.
 *
 * JSON-RPC framing, request correlation, and the ACP method surface come from
 * `@agentclientprotocol/sdk` — the package `dsh-acp` uses for the server half. What stays here is
 * doubao's own business: the `acp serve` invocation, the permission policy, per-request budgets, and
 * the session-option helpers the peer session calls.
 *
 * The process itself comes from the runtime handed in by the plugin (`ctx.subprocess` in the host,
 * node's `child_process` in tests), so teardown follows the host's managed-process ladder.
 *
 * @module dsh-subagent-doubao/acp
 */

import { Readable, Writable } from 'node:stream'
import { ClientSideConnection, PROTOCOL_VERSION, ndJsonStream } from '@agentclientprotocol/sdk'
import { packageVersion } from './version.mjs'

/** Subcommand doubao needs before any of its own options. */
const ACP_SERVE_ARGS = ['acp', 'serve']

/** Identity doubao requires in `initialize` (it rejects a client that omits a product name). */
const CLIENT_INFO = { name: 'dsh-doubao-peer', version: packageVersion() }

/** Budget for the handshake, measured from spawn to the `initialize` result. */
const HANDSHAKE_TIMEOUT_MS = 60_000

/** Budget for opening or reloading a remote session. */
const SESSION_TIMEOUT_MS = 120_000

/** Budget for the small session calls (config option). */
const CALL_TIMEOUT_MS = 30_000

/**
 * Budget for waiting out a stop confirmation after `session/cancel`. Doubao's router gives up on
 * confirming a stop after 5 s and turns the session history-only, so the client waits a little
 * longer than that before reporting the stop as unconfirmed.
 */
const CANCEL_CONFIRM_MS = 6_000

/**
 * Cap on one stderr line that has not been terminated by a newline yet. A real diagnostic line is
 * tens to hundreds of bytes, so 64 KiB leaves two orders of magnitude of headroom before a write
 * that never sends a newline is treated as runaway rather than as text to keep.
 */
const MAX_STDERR_LINE_BYTES = 64 * 1024

/** How much of a runaway stderr line survives as the tail reported to `onStderr`. */
const STDERR_TAIL_BYTES = 4 * 1024

/**
 * Translate the peer's launch settings into one `ctx.subprocess` spawn spec.
 * @param {object} options - launch settings.
 * @param {string} options.exe - doubao executable.
 * @param {string[]} options.args - arguments after `acp serve`.
 * @param {string} options.cwd - child working directory.
 * @param {number} options.graceMs - teardown grace the spec requires.
 * @returns {object} the spec handed to the runtime's `spawn`.
 */
export function acpSpawnSpec (options) {
  return {
    argv: [options.exe, ...ACP_SERVE_ARGS, ...options.args],
    cwd: options.cwd,
    stdio: { stdin: 'pipe', stdout: 'pipe', stderr: 'pipe' },
    graceMs: options.graceMs,
    env: { NO_COLOR: '1' },
  }
}

/**
 * True when a prompt rejection means another prompt still owns this session's wire.
 *
 * Matching is by shape rather than `instanceof`: the SDK builds request errors in its own module
 * and a future copy would break identity checks.
 * @param {unknown} error - rejection from a prompt call.
 * @returns {boolean} whether this was the busy rejection.
 */
export function isSessionBusy (error) {
  if (error === null || typeof error !== 'object') return false
  if (error.data?.reason === 'session_busy') return true
  return error.code === -32901
}

/**
 * Pick the narrowest allowance from a permission request's options.
 * @param {object[]} options - the `options` array of `session/request_permission`.
 * @returns {object|undefined} the option to select; `undefined` when no allowance was offered.
 */
export function pickAllowance (options) {
  const once = options.find(option => option.kind === 'allow_once')
  return once !== undefined ? once : options.find(option => option.kind === 'allow_always')
}

/**
 * One long-lived ACP connection over a child's stdio.
 */
export class AcpClient {
  /**
   * @param {object} options - launch and wiring settings.
   * @param {(spec: object) => object} options.spawn - starts the child; returns its handle.
   * @param {{timeout: (callback: () => void, delay: number) => (() => void)}} options.timer - delay source.
   * @param {string} options.command - doubao executable.
   * @param {string[]} [options.args] - arguments after `acp serve`.
   * @param {string} options.cwd - child working directory.
   * @param {number} [options.graceMs] - teardown grace.
   * @param {'ask'|'allow'|'reject'} [options.permission] - policy for `session/request_permission`
   *   when no `onPermission` delegate answers it.
   * @param {(params: object) => Promise<object|undefined>|object|undefined} [options.onPermission] -
   *   delegate that answers a permission request, or returns `undefined` to leave it to the policy.
   * @param {(line: string) => void} [options.onStderr] - stderr line sink (diagnostics).
   * @param {(event: object) => void} [options.onSessionUpdate] - every `session/update` payload.
   * @param {(info: {code: number|null, signal: string|null, stderr: string}) => void} [options.onExit] - child exit.
   * @param {AbortSignal} [options.signal] - caller cancellation; aborting it reaps the child through
   *   the same ladder `dispose` uses, instead of waiting out the handshake or session guards.
   */
  constructor (options) {
    this.spawn = options.spawn
    this.timer = options.timer
    this.command = options.command
    this.args = options.args ?? []
    this.cwd = options.cwd
    this.graceMs = options.graceMs ?? 3000
    this.permission = options.permission ?? 'allow'
    this.onPermission = options.onPermission
    this.onStderr = options.onStderr
    this.onSessionUpdate = options.onSessionUpdate
    this.onExit = options.onExit
    this.signal = options.signal

    this.handle = undefined
    this.connection = undefined
    this.capabilities = {}
    this.closed = false
    this.sawExit = false
    // How the child ended, kept for whoever started it. `onExit` reports an exit to the owner of
    // this client, but a candidate process that never became a session's own process has no owner
    // to ask, and its exit class is what tells a retryable start failure from a refusal.
    this.lastExit = undefined
    this.stderrTail = ''
    this.stderrBuffer = ''
    this.onSignalAbort = undefined

    if (this.signal !== undefined) {
      this.onSignalAbort = () => {
        // The caller walked away: close stdin and escalate exactly like a dispose, so the child does
        // not linger until the 60s handshake or 120s session guard runs out.
        void this.dispose().catch(() => {})
      }
      if (this.signal.aborted) this.onSignalAbort()
      else this.signal.addEventListener('abort', this.onSignalAbort, { once: true })
    }
  }

  /**
   * Spawn the child and complete the ACP handshake.
   *
   * Every failure after the spawn reaps the child before it is rethrown: a handshake that times out
   * or a pipe the runtime withheld would otherwise leave a running doubao holding the named pipe.
   * @param {{timeoutMs?: number}} [options] - handshake budget.
   * @returns {Promise<{protocolVersion: unknown, capabilities: object}>} negotiated facts.
   */
  async start (options = {}) {
    const handle = this.spawn(acpSpawnSpec({
      exe: this.command,
      args: this.args,
      cwd: this.cwd,
      graceMs: this.graceMs,
    }))
    this.handle = handle
    this.listenStderr(handle)
    handle.done.then(
      (outcome) => this.settleExit({ code: outcome?.exitCode ?? null, signal: outcome?.signal ?? null }),
      (error) => this.settleExit({ code: null, signal: null, detail: error?.message }),
    )

    try {
      if (handle.stdin === undefined || handle.stdout === undefined) {
        throw new Error('doubao was started without the stdin/stdout pipes ACP needs')
      }
      const stream = ndJsonStream(Writable.toWeb(handle.stdin), Readable.toWeb(handle.stdout))
      this.connection = new ClientSideConnection(() => ({
        requestPermission: (params) => this.answerPermission(params),
        sessionUpdate: (params) => { this.onSessionUpdate?.(params ?? {}) },
      }), stream)

      const result = await this.guard(this.connection.initialize({
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: CLIENT_INFO,
      }), options.timeoutMs ?? HANDSHAKE_TIMEOUT_MS, 'initialize')
      this.capabilities = result?.agentCapabilities ?? {}
      return { protocolVersion: result?.protocolVersion, capabilities: this.capabilities }
    } catch (error) {
      await this.dispose()
      throw error
    }
  }

  /**
   * Split the child's stderr into lines and keep the tail for exit reporting.
   *
   * Complete lines leave the buffer as they are found, so a single write carrying many lines never
   * accumulates across them; only the unterminated remainder is measured against the cap. Both
   * `end` and `close` flush a remainder, so a last line without a newline still reaches the sink.
   * @param {object} handle - the runtime's process handle.
   * @returns {void}
   */
  listenStderr (handle) {
    const stderr = handle.stderr
    if (stderr === undefined) return
    stderr.setEncoding('utf8')
    stderr.on('data', (chunk) => {
      this.stderrTail = (this.stderrTail + chunk).slice(-8192)
      this.stderrBuffer += chunk
      let newline
      while ((newline = this.stderrBuffer.indexOf('\n')) >= 0) {
        const line = this.stderrBuffer.slice(0, newline)
        this.stderrBuffer = this.stderrBuffer.slice(newline + 1)
        this.onStderr?.(line)
      }
      this.trimStderrBuffer()
    })
    stderr.on('end', () => this.flushStderrBuffer())
    stderr.on('close', () => this.flushStderrBuffer())
  }

  /**
   * Keep the unterminated remainder bounded. A write that never sends a newline is reported as one
   * truncation marker carrying the dropped byte count and the retained tail, then the buffer starts
   * over empty so the next line is measured on its own.
   * @returns {void}
   */
  trimStderrBuffer () {
    const bytes = Buffer.byteLength(this.stderrBuffer, 'utf8')
    if (bytes <= MAX_STDERR_LINE_BYTES) return
    const tail = this.stderrBuffer.slice(-STDERR_TAIL_BYTES)
    const dropped = bytes - Buffer.byteLength(tail, 'utf8')
    this.stderrBuffer = ''
    this.onStderr?.(`[doubao stderr: dropped ${dropped} bytes of a line longer than ${MAX_STDERR_LINE_BYTES} bytes] ${tail}`)
  }

  /**
   * Deliver a last line that ended without a newline.
   * @returns {void}
   */
  flushStderrBuffer () {
    if (this.stderrBuffer === '') return
    const line = this.stderrBuffer
    this.stderrBuffer = ''
    this.onStderr?.(line)
  }

  /**
   * Record the child's exit and report it once.
   * @param {{code: number|null, signal: string|null, detail?: string}} info - how it ended.
   * @returns {void}
   */
  settleExit (info) {
    if (this.sawExit) return
    this.sawExit = true
    this.closed = true
    const detail = info.detail === undefined ? '' : `${this.stderrTail === '' ? '' : '\n'}${info.detail}`
    const facts = { code: info.code, signal: info.signal, stderr: this.stderrTail + detail }
    this.lastExit = facts
    this.onExit?.(facts)
  }

  /**
   * Answer an agent's permission request.
   *
   * A delegate gets the first say, because the answer may need a person: the peer session turns the
   * request into a host approval when its policy is `ask`. Whatever the delegate leaves unanswered
   * falls back to the launch policy, where `allow` means "agree to every request" — true only of
   * `allow_once`; `allow_always` would widen one request into a standing approval, so it is chosen only
   * when the agent offers nothing narrower. Picking by array position would let doubao's own ordering
   * decide that.
   * @param {object} params - `session/request_permission` parameters.
   * @returns {Promise<object>} the ACP response.
   */
  async answerPermission (params) {
    const options = params?.options ?? []
    if (this.onPermission !== undefined) {
      const delegated = await this.onPermission(params)
      if (delegated !== undefined) return delegated
    }
    const allow = this.permission === 'allow' ? pickAllowance(options) : undefined
    return allow === undefined
      ? { outcome: { outcome: 'cancelled' } }
      : { outcome: { outcome: 'selected', optionId: allow.optionId } }
  }

  /**
   * Race one request against its budget.
   * @param {Promise<unknown>} promise - the in-flight request.
   * @param {number} ms - budget.
   * @param {string} label - method name for the failure.
   * @returns {Promise<unknown>} the request's result.
   */
  guard (promise, ms, label) {
    let cancelTimer
    let removeAbort
    const expired = new Promise((_resolve, reject) => {
      cancelTimer = this.timer.timeout(() => reject(new Error(`doubao ${label} timed out after ${ms} ms`)), ms)
    })
    const races = [promise, expired]
    if (this.signal !== undefined) {
      const aborted = new Promise((_resolve, reject) => {
        const fail = () => {
          const error = new Error(`doubao ${label} aborted by the caller`)
          error.name = 'AbortError'
          reject(error)
        }
        if (this.signal.aborted) {
          fail()
          return
        }
        this.signal.addEventListener('abort', fail, { once: true })
        removeAbort = () => this.signal?.removeEventListener('abort', fail)
      })
      races.push(aborted)
    }
    return Promise.race(races).finally(() => {
      cancelTimer?.()
      removeAbort?.()
    })
  }

  /**
   * Resolve after `promise` settles or the budget expires.
   * @param {Promise<boolean>} gone - a promise that resolves once the child is gone.
   * @param {number} ms - budget.
   * @returns {Promise<boolean>} whether the child was gone in time.
   */
  settleWithin (gone, ms) {
    let cancel
    const expired = new Promise((resolve) => {
      cancel = this.timer.timeout(() => resolve(false), ms)
    })
    return Promise.race([gone, expired]).finally(() => { cancel?.() })
  }

  /**
   * Open a remote session.
   * @param {{cwd: string, mcpServers?: object[], timeoutMs?: number}} options - session settings.
   * @returns {Promise<{sessionId: string, configOptions: object[], modes: object|null, models: object|null}>}
   *   session facts.
   */
  async newSession (options) {
    const result = await this.guard(this.connection.newSession({
      cwd: options.cwd,
      mcpServers: options.mcpServers ?? [],
    }), options.timeoutMs ?? SESSION_TIMEOUT_MS, 'session/new')
    const sessionId = result?.sessionId
    if (typeof sessionId !== 'string') throw new Error('doubao returned no session id')
    return {
      sessionId,
      configOptions: result?.configOptions ?? [],
      modes: result?.modes ?? null,
      // doubao publishes the model list beside the session's config options; it is optional in the
      // protocol this client was built against, so a build that omits it reads as no catalog.
      models: result?.models ?? null,
    }
  }

  /**
   * Reload a previously persisted remote session.
   * @param {{sessionId: string, cwd: string, mcpServers?: object[], timeoutMs?: number}} options - load settings.
   * @returns {Promise<{sessionId: string, configOptions: object[], modes: object|null, models: object|null}>}
   *   session facts.
   */
  async loadSession (options) {
    const result = await this.guard(this.connection.loadSession({
      sessionId: options.sessionId,
      cwd: options.cwd,
      mcpServers: options.mcpServers ?? [],
    }), options.timeoutMs ?? SESSION_TIMEOUT_MS, 'session/load')
    return {
      sessionId: options.sessionId,
      configOptions: result?.configOptions ?? [],
      modes: result?.modes ?? null,
      models: result?.models ?? null,
    }
  }

  /**
   * Run one prompt turn. Settlement waits for the whole turn, so no budget is applied here; the
   * caller owns the turn's own deadline.
   *
   * Image blocks follow the text block, which is the order ACP content is read in: the words say what
   * the pictures are for, so they have to come first.
   * @param {{sessionId: string, text: string, images?: object[]}} options - turn input.
   * @returns {Promise<{stopReason: string}>} the agent's stop reason.
   */
  prompt (options) {
    return this.connection.prompt({
      sessionId: options.sessionId,
      prompt: [
        ...options.text === '' ? [] : [{ type: 'text', text: options.text }],
        ...(options.images ?? []),
      ],
    })
  }

  /**
   * Ask the agent to stop its current turn.
   * @param {string} sessionId - remote session.
   * @returns {void}
   */
  cancel (sessionId) {
    if (this.closed) return
    try {
      Promise.resolve(this.connection.cancel({ sessionId })).catch(() => {})
    } catch { /* the transport is already gone */ }
  }

  /**
   * Send `session/cancel` and wait for the turn it stops to settle.
   *
   * ACP's cancel is a notification: writing it says nothing about whether the agent honoured it.
   * The confirmation this client can observe is the active prompt settling, so the caller hands in
   * the promise that settles with that turn's outcome. The wait runs on the injected timer, which
   * keeps the budget under the caller's clock in tests and on the host's timer service in DSH.
   * @param {{sessionId: string, until?: Promise<object>, budgetMs?: number}} options - the session,
   *   the active turn's settlement, and how long to wait for it.
   * @returns {Promise<{confirmed: boolean, outcome?: object}>} whether the turn settled within the
   *   budget; `outcome` is how it ended when it did.
   */
  async cancelAndWait (options) {
    const { sessionId, until, budgetMs = CANCEL_CONFIRM_MS } = options ?? {}
    this.cancel(sessionId)
    if (until === undefined) return { confirmed: true }
    let cancelTimer
    const expired = new Promise((resolve) => {
      cancelTimer = this.timer.timeout(() => resolve(undefined), budgetMs)
    })
    try {
      const outcome = await Promise.race([Promise.resolve(until), expired])
      return outcome === undefined ? { confirmed: false } : { confirmed: true, outcome }
    } finally {
      cancelTimer?.()
    }
  }

  /**
   * Switch one session configuration option (model, reasoning effort).
   * @param {{sessionId: string, configId: string, value: unknown}} options - option change.
   * @returns {Promise<{configOptions: object[]}>} the refreshed option list.
   */
  async setConfigOption (options) {
    const params = typeof options.value === 'boolean'
      ? { sessionId: options.sessionId, configId: options.configId, type: 'boolean', value: options.value }
      : { sessionId: options.sessionId, configId: options.configId, value: options.value }
    const result = await this.guard(
      this.connection.setSessionConfigOption(params),
      CALL_TIMEOUT_MS,
      'session/set_config_option',
    )
    return { configOptions: result?.configOptions ?? [] }
  }

  /**
   * Switch the session mode (ACP's own axis: default, plan, and whatever else the agent offers).
   * @param {{sessionId: string, modeId: string}} options - the mode change.
   * @returns {Promise<void>} settles after the agent confirms.
   */
  async setMode (options) {
    await this.guard(
      this.connection.setSessionMode({ sessionId: options.sessionId, modeId: options.modeId }),
      CALL_TIMEOUT_MS,
      'session/set_mode',
    )
  }

  /**
   * Close stdin, then escalate through the runtime's teardown ladder if the child outlives its grace.
   * @param {{graceMs?: number}} [options] - shutdown budget.
   * @returns {Promise<void>} settles after exit or escalation.
   */
  async dispose (options = {}) {
    // The teardown ladder owns the child from here on, so the abort listener has nothing left to do;
    // leaving it attached would fire a second dispose after the probe's finally block.
    if (this.onSignalAbort !== undefined && this.signal !== undefined) {
      this.signal.removeEventListener('abort', this.onSignalAbort)
      this.onSignalAbort = undefined
    }
    const handle = this.handle
    if (handle === undefined || this.sawExit) {
      this.closed = true
      return
    }
    const gone = handle.waitForExit().then(() => true, () => true)
    try {
      handle.stdin?.end()
    } catch { /* the pipe may already be closed */ }
    if (await this.settleWithin(gone, options.graceMs ?? this.graceMs)) {
      this.closed = true
      return
    }
    try {
      handle.terminate()
    } catch { /* already gone */ }
    await this.settleWithin(gone, 2000)
    this.closed = true
  }
}
