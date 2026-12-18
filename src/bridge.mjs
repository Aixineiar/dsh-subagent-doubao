/**
 * Loopback-only control channel between the plugin and the MCP server doubao spawns.
 *
 * doubao starts the MCP server as its own child, so the server cannot reach the plugin over its
 * stdio (that pipe belongs to doubao). A Windows named pipe carries the reverse traffic, and its
 * first frame must present the token the plugin minted for this process.
 *
 * One token is minted per conversation, mapped to the key it may speak for, so a shim that rewrites
 * the session field in its frames still reaches only its own conversation. The socket stays
 * unauthenticated — and nameless — until that hello arrives, which is why a connection that sends
 * nothing is dropped after a fixed wait rather than held.
 *
 * That token travels in the shim's argv, which puts the boundary at the user account: a program
 * running as another user cannot connect, while a program running as this user can read the command
 * line and speak the protocol. Neither argv nor the declared environment is private to one process;
 * the pipe treats every program of this user as trusted.
 *
 * @module dsh-subagent-doubao/bridge
 */

import net from 'node:net'
import { randomUUID } from 'node:crypto'

/**
 * Largest unterminated fragment one peer may keep in its read buffer. Every real frame is a single
 * NDJSON line holding one tool call, so it measures a few kilobytes; 1 MiB leaves three orders of
 * magnitude of headroom and still bounds what a peer that never sends a newline can pin. The shim
 * reuses this same ceiling for its own stdin accumulator, so both sides share one byte caliber.
 */
export const MAX_PENDING_FRAME_BYTES = 1024 * 1024

/**
 * How long a connection may stay silent before the first frame. A socket that connects and says
 * nothing holds a descriptor and a place in the accept loop, and nothing legitimate needs that long to
 * send one line.
 */
const AUTH_TIMEOUT_MS = 10_000

/**
 * Build a process-unique named-pipe path.
 * @returns {string} a `\\.\pipe\...` address.
 */
export function createPipePath () {
  return `\\\\.\\pipe\\dsh-doubao-peer-${process.pid}-${randomUUID().slice(0, 8)}`
}

/**
 * Named-pipe server implementing the shim protocol.
 */
export class Bridge {
  /**
   * @param {object} options - wiring.
   * @param {string} options.pipePath - address to listen on.
   * @param {string} [options.token] - shared secret the shim must present.
   * @param {(sessionKey: string) => object|undefined} options.resolveSession - session lookup.
   * @param {(message: string) => void} [options.onLog] - diagnostic sink.
   * @param {number} [options.authTimeoutMs] - how long a connection may stay silent before the hello.
   */
  constructor (options) {
    this.pipePath = options.pipePath
    this.token = options.token ?? randomUUID()
    this.authTimeoutMs = Number.isFinite(options.authTimeoutMs) ? options.authTimeoutMs : AUTH_TIMEOUT_MS
    this.resolveSession = options.resolveSession
    this.onLog = options.onLog
    this.server = undefined
    this.sockets = new Set()
    this.peers = new Set()
    /**
     * One token per conversation, mapped to the key it may speak for. The shared `token` above stays
     * as the fallback that names its own session in the hello frame; a minted token carries the
     * session instead, so a shim cannot reach another conversation even if it rewrites the frame.
     * @type {Map<string, string>}
     */
    this.sessionTokens = new Map()
    /** @type {string|null} the most recent listen or connection failure `doubao_status` renders. */
    this.failure = null
    /** @type {boolean} set when the listener itself failed after it started accepting. */
    this.listenerFailed = false
  }

  /**
   * Mint the token one conversation's shim authenticates with.
   * @param {string} sessionKey - the key that token may speak for.
   * @returns {string} the token, to be passed to the shim in its argv.
   */
  mintSessionToken (sessionKey) {
    const token = randomUUID()
    this.sessionTokens.set(token, sessionKey)
    return token
  }

  /**
   * Drop the tokens of one conversation, so a shim holding one cannot reconnect after a close.
   * @param {string} sessionKey - the key whose tokens go away.
   * @returns {void}
   */
  forgetSessionTokens (sessionKey) {
    for (const [token, key] of this.sessionTokens) {
      if (key === sessionKey) this.sessionTokens.delete(token)
    }
  }

  /**
   * Whether a shim connecting right now would reach a live listener. False means the reverse channel
   * is down no matter what the peer sessions report.
   * @type {boolean}
   */
  get listening () {
    return this.server !== undefined && this.listenerFailed === false
  }

  /**
   * How many shims completed the token handshake and can carry a tool call.
   * @type {number}
   */
  get connections () {
    return this.peers.size
  }

  /**
   * The most recent listen or connection error, or `null` when none has happened since listening.
   * @type {string|null}
   */
  get lastError () {
    return this.failure
  }

  /**
   * Begin accepting shim connections.
   * @returns {Promise<void>} settles once the pipe is listening.
   */
  listen () {
    return new Promise((resolve, reject) => {
      const server = net.createServer((socket) => this.accept(socket))
      const onStartupError = (error) => {
        this.failure = `bridge: cannot listen on ${this.pipePath}: ${error.message}`
        reject(error)
      }
      server.on('error', onStartupError)
      server.listen(this.pipePath, () => {
        server.off('error', onStartupError)
        server.on('error', (error) => {
          this.listenerFailed = true
          this.failure = `bridge: listener error: ${error.message}`
          this.onLog?.(`bridge server error: ${error.message}`)
        })
        this.server = server
        this.listenerFailed = false
        this.failure = null
        resolve()
      })
    })
  }

  /**
   * Handle one inbound shim connection.
   * @param {import('node:net').Socket} socket - the accepted socket.
   * @returns {void}
   */
  accept (socket) {
    this.sockets.add(socket)
    const state = { authed: false, session: undefined, buffer: '' }
    const forget = () => {
      this.sockets.delete(socket)
      this.peers.delete(socket)
      if (state.timer !== undefined) clearTimeout(state.timer)
    }
    state.timer = setTimeout(() => {
      if (state.authed) return
      const detail = `bridge: dropped a connection that sent no hello within ${this.authTimeoutMs} ms`
      this.failure = detail
      this.onLog?.(detail)
      socket.destroy()
    }, this.authTimeoutMs)
    state.timer.unref?.()

    socket.setEncoding('utf8')
    socket.on('data', (chunk) => {
      state.buffer += chunk
      let nl
      while ((nl = state.buffer.indexOf('\n')) >= 0) {
        const line = state.buffer.slice(0, nl).trim()
        state.buffer = state.buffer.slice(nl + 1)
        if (line !== '') this.handleFrame(socket, state, line)
      }
      if (socket.destroyed) return
      const pending = Buffer.byteLength(state.buffer, 'utf8')
      if (pending > MAX_PENDING_FRAME_BYTES) {
        this.failure = `bridge: dropped a shim that buffered ${pending} bytes without a newline (cap ${MAX_PENDING_FRAME_BYTES})`
        this.onLog?.(this.failure)
        socket.destroy()
      }
    })
    socket.on('error', forget)
    socket.on('close', forget)
  }

  /**
   * Handle one NDJSON frame from a shim.
   * @param {import('node:net').Socket} socket - originating socket.
   * @param {{authed: boolean, session: string|undefined}} state - per-connection state.
   * @param {string} line - one JSON document.
   * @returns {void}
   */
  handleFrame (socket, state, line) {
    let frame
    try {
      frame = JSON.parse(line)
    } catch {
      // The frame is dropped and the connection stays up; only a short prefix and the byte length
      // go to the log, because the line may carry a token or message body.
      const detail = `bridge: dropped an unparsable frame (${Buffer.byteLength(line, 'utf8')} bytes): ${line.slice(0, 80)}`
      this.failure = detail
      this.onLog?.(detail)
      return
    }
    if (typeof frame !== 'object' || frame === null) {
      const detail = `bridge: dropped a non-object frame (${Buffer.byteLength(line, 'utf8')} bytes): ${line.slice(0, 80)}`
      this.failure = detail
      this.onLog?.(detail)
      return
    }

    if (state.authed === false) {
      const presented = typeof frame.token === 'string' ? frame.token : ''
      // A minted token names its own conversation, so a shim that rewrites the session field cannot
      // reach another one. The shared token is the fallback that has to say which session it speaks
      // for, which is what a test or a single-session deployment uses.
      const minted = this.sessionTokens.get(presented)
      const claimed = typeof frame.session === 'string' ? frame.session : undefined
      const badToken = frame.t !== 'hello' || (minted === undefined && presented !== this.token)
      const badSession = minted !== undefined && claimed !== undefined && claimed !== minted
      if (badToken || badSession) {
        const detail = badSession
          ? 'bridge: rejected a connection that claimed a session its token does not carry'
          : 'bridge: rejected a connection with a bad or missing token'
        this.failure = detail
        this.onLog?.(detail)
        socket.destroy()
        return
      }
      state.authed = true
      state.session = minted ?? claimed ?? 'default'
      if (state.timer !== undefined) clearTimeout(state.timer)
      this.peers.add(socket)
      this.reply(socket, { t: 'ready', session: state.session })
      return
    }

    if (frame.t !== 'call') {
      // An authenticated peer speaking anything other than a call used to vanish silently: the
      // failure left no trace in `lastError`, and the peer kept waiting on a reply that never comes.
      // Record the unexpected frame type and answer with an error frame instead of dropping it.
      const detail = `bridge: unexpected "${String(frame.t)}" frame after authentication`
      this.failure = detail
      this.onLog?.(detail)
      this.reply(socket, { t: 'error', id: frame.id, error: detail })
      return
    }
    const id = frame.id
    const name = typeof frame.name === 'string' ? frame.name : ''
    const requested = typeof frame.session === 'string' ? frame.session : undefined
    if (requested !== undefined && requested !== state.session) {
      // The session is a property of the connection, not of each frame: a shim that could name another
      // one would let one doubao process speak with another conversation's authority.
      this.reply(socket, {
        t: 'reply',
        id,
        ok: false,
        error: `a shim may not switch sessions: it authenticated as "${state.session}" and asked for "${requested}"`,
      })
      return
    }
    const session = this.resolveSession(state.session)

    if (session === undefined) {
      this.reply(socket, { t: 'reply', id, ok: false, error: `no live doubao session "${String(state.session)}"` })
      return
    }

    Promise.resolve()
      .then(() => session.handleToolCall(name, {
        ...frame.args,
        // The shim's stable call id rides along so a retried call is recognised as the same one.
        ...typeof frame.callId === 'string' && frame.callId !== '' ? { callId: frame.callId } : {},
      }))
      .then((result) => this.reply(socket, { t: 'reply', id, ok: true, result }))
      .catch((error) => this.reply(socket, {
        t: 'reply',
        id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }))
  }

  /**
   * Write one frame back to a shim.
   * @param {import('node:net').Socket} socket - destination.
   * @param {object} frame - payload.
   * @returns {void}
   */
  reply (socket, frame) {
    if (socket.destroyed) return
    socket.write(JSON.stringify(frame) + '\n')
  }

  /**
   * Stop listening and drop every live shim.
   * @returns {void}
   */
  close () {
    for (const socket of this.sockets) {
      try {
        socket.destroy()
      } catch { /* already closed */ }
    }
    this.sockets.clear()
    this.peers.clear()
    this.sessionTokens.clear()
    try {
      this.server?.close()
    } catch { /* already closed */ }
    this.server = undefined
  }
}
