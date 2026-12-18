// doubao-mcp-shim.mjs — MCP server (stdio) that hands doubao the four DSH bridge tools.
//
// doubao spawns this process itself because `session/new` listed it in `mcpServers`. Its stdio
// belongs to doubao, so tool calls travel out of band over the Windows named pipe named in argv
// `[2]`, authenticated with argv `[3]` and scoped to argv `[4]`. Arguments are used rather than
// environment variables because doubao gives an MCP child only the environment it lists, and a
// Windows process started without SystemRoot cannot run at all.
//
// Pass `--trace` as argv[5] to append every frame to this process's own trace file, described at
// `trace()`.
import net from 'node:net'
import { appendFileSync, mkdirSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { packageVersion } from '../src/version.mjs'
import { MAX_PENDING_FRAME_BYTES } from '../src/bridge.mjs'
import { toContent } from './payload.mjs'

const PIPE = process.argv[2]
const TOKEN = process.argv[3]
const SESSION = process.argv[4] ?? 'default'
const TRACE = process.argv.includes('--trace')

/**
 * Hard ceiling for one trace file. A long turn of doubao traffic logs tens of kilobytes, so 1 MiB
 * covers hours of debugging and still caps what a forgotten `--trace` can leave on disk.
 */
const MAX_TRACE_BYTES = 1024 * 1024

/**
 * Ceiling for the request-id to call-id mapping. A long-lived shim otherwise accumulates one entry
 * per tool call forever; 500 recent requests cover a whole session and evict the oldest first.
 */
const MAX_CALL_ID_ENTRIES = 500

/**
 * Wait budget for a bridge reply when the call carries no `timeout_seconds` of its own. The plugin
 * answers `ask_parent` after its `askTimeoutSeconds`, whose default is 600 s, so this mirrors that
 * number instead of inventing a second one.
 */
const DEFAULT_CALL_TIMEOUT_SECONDS = 600

/**
 * Slack past the ask budget before the shim calls the plugin dead. The plugin answers on its own
 * timer first; this only fires when the bridge accepted a call and then stopped replying.
 */
const REPLY_GRACE_MS = 30 * 1000

/**
 * Directory holding the trace files. Each shim process writes its own, so two doubao sessions no
 * longer interleave into one path. It sits under the per-user profile area instead of the temp tree,
 * where `mkdirSync` can ask for owner-only access (0o700): POSIX honours that mode, Windows only
 * takes the read-only bit from it and relies on the profile ACL, which already excludes other
 * accounts. Narrowing the ACL further would mean spawning `icacls` once per run, so the directory
 * plus a name nobody can guess is the trade taken here.
 */
const TRACE_DIR = join(process.env.LOCALAPPDATA ?? tmpdir(), 'dsh-doubao', 'mcp')

/** One trace file per shim process: pid, start stamp, and a random tail keep paths apart. */
const TRACE_STAMP = new Date().toISOString().replace(/[:.]/g, '').slice(0, 15)
const TRACE_FILE = join(TRACE_DIR, `trace-${process.pid}-${TRACE_STAMP}-${randomUUID().slice(0, 8)}.log`)

let traceBytes = 0
let traceStopped = false

if (TRACE) {
  try {
    mkdirSync(TRACE_DIR, { recursive: true, mode: 0o700 })
    process.stderr.write(`[dsh-doubao-bridge] tracing to ${TRACE_FILE}\n`)
  } catch (error) {
    process.stderr.write(`[dsh-doubao-bridge] cannot create ${TRACE_DIR}: ${error.message}\n`)
  }
}

/**
 * Record one diagnostic line in this process's trace file, where doubao cannot swallow it.
 * Silent unless `--trace` is in argv; the file stops growing at `MAX_TRACE_BYTES`.
 * @param {string} text - line to append.
 * @returns {void}
 */
function trace (text) {
  if (!TRACE || traceStopped) return
  const line = `${new Date().toISOString()} ${text}\n`
  const bytes = Buffer.byteLength(line)
  try {
    if (traceBytes + bytes > MAX_TRACE_BYTES) {
      traceStopped = true
      appendFileSync(TRACE_FILE, `${new Date().toISOString()} TRACE STOPPED at the ${MAX_TRACE_BYTES}-byte cap\n`)
      process.stderr.write(`[dsh-doubao-bridge] trace file ${TRACE_FILE} reached its ${MAX_TRACE_BYTES}-byte cap\n`)
      return
    }
    appendFileSync(TRACE_FILE, line)
    traceBytes += bytes
  } catch { /* diagnostics must never break the protocol */ }
}

/**
 * Abbreviate one secret for the log.
 * @param {string} value - the secret.
 * @returns {string} its first and last four characters, or a bare ellipsis when that would reveal it.
 */
function maskSecret (value) {
  return value.length <= 8 ? '…' : `${value.slice(0, 4)}…${value.slice(-4)}`
}

/**
 * Copy of argv with the bridge token masked, for the START line.
 * @param {string[]} argv - arguments after the script path.
 * @returns {string[]} the same list with the token abbreviated.
 */
function maskedArgv (argv) {
  return argv.map(value => (value === TOKEN ? maskSecret(value) : value))
}

trace(`START pid=${process.pid} argv=${JSON.stringify(maskedArgv(process.argv.slice(2)))}`)
trace(`execPath=${process.execPath} cwd=${process.cwd()}`)
trace(`envKeys=${JSON.stringify(Object.keys(process.env).sort())}`)

const log = (text) => {
  process.stderr.write(`[dsh-doubao-bridge] ${text}\n`)
  trace(text)
}

const TOOLS = [
  {
    name: 'message_parent',
    description:
      'Send a message to the DSH agent that drives you. Returns immediately with {"delivered":true}; '
      + 'the agent reads it at its next step, or wakes up if it was idle. Use it for progress notes, '
      + 'questions that do not block you, and a conclusion you need to deliver before your turn ends.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: { type: 'string', description: 'What the parent agent should read.' },
      },
    },
  },
  {
    name: 'ask_parent',
    description:
      'Ask the DSH agent a question and block until it answers or the timeout elapses. Returns '
      + '{"answer":"…","timed_out":false}, or {"answer":null,"timed_out":true} when nobody answered. '
      + 'Use it only when you cannot continue without information the agent has.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['question'],
      properties: {
        question: { type: 'string', description: 'The question for the parent agent.' },
        timeout_seconds: {
          type: 'integer',
          description: 'How long to wait for the answer. Defaults to the bridge setting.',
        },
      },
    },
  },
  {
    name: 'check_messages',
    description:
      'Collect messages the DSH agent sent while your current turn was already running. Returns '
      + '{"messages":[{"id":"…","text":"…"}],"count":1}. Call it once before you give your final reply: '
      + 'count 0 means no new instructions, a non-zero count means the agent has changed or added to the task.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      properties: {},
    },
  },
  {
    name: 'submit_result',
    description:
      'Submit a JSON object as your machine-readable result, separately from any message. Returns '
      + '{"accepted":true,"deferred":false}. Use it when the agent asked for structured data.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['structured'],
      properties: {
        structured: { type: 'object', description: 'The result, as a JSON object.' },
      },
    },
  },
]

let socket
let connected
let nextCallId = 1
let nextCallSeq = 1
/**
 * JSON-RPC request id → bridge call id. The id identifies one logical call: a retried request
 * keeps its id and must keep its call id so the bridge's dedupe window recognises the retry,
 * while two independent calls — even with byte-identical arguments — get distinct ids.
 * @type {Map<unknown, string>}
 */
const callIdByRequest = new Map()
const waiting = new Map()
let incoming = ''

/**
 * Connect to the plugin's pipe and authenticate.
 * @returns {Promise<net.Socket>} the authenticated socket.
 */
function ensureConnection () {
  if (connected !== undefined) return connected
  connected = new Promise((resolve, reject) => {
    if (PIPE === undefined || TOKEN === undefined) {
      reject(new Error('the pipe path and token must be passed as argv[2] and argv[3]'))
      return
    }
    const opened = net.connect(PIPE)
    let settled = false
    const fail = (error) => {
      if (settled) return
      settled = true
      connected = undefined
      reject(error)
    }
    opened.setEncoding('utf8')
    opened.on('connect', () => {
      opened.write(JSON.stringify({ t: 'hello', token: TOKEN, session: SESSION }) + '\n')
    })
    opened.on('data', (chunk) => {
      incoming += chunk
      let nl
      while ((nl = incoming.indexOf('\n')) >= 0) {
        const line = incoming.slice(0, nl).trim()
        incoming = incoming.slice(nl + 1)
        if (line === '') continue
        if (TRACE) log(`<- ${line}`)
        let frame
        try {
          frame = JSON.parse(line)
        } catch {
          continue
        }
        if (frame.t === 'ready' && !settled) {
          settled = true
          socket = opened
          resolve(opened)
          continue
        }
        if (frame.t === 'reply') {
          const pending = waiting.get(frame.id)
          if (pending === undefined) continue
          waiting.delete(frame.id)
          if (frame.ok === true) pending.resolve(frame.result ?? {})
          else pending.reject(new Error(frame.error ?? 'bridge call failed'))
        }
      }
      if (opened.destroyed) return
      const pendingBytes = Buffer.byteLength(incoming, 'utf8')
      if (pendingBytes > MAX_PENDING_FRAME_BYTES) {
        const detail = `the bridge pipe buffered ${pendingBytes} bytes without a newline (cap ${MAX_PENDING_FRAME_BYTES})`
        log(detail)
        connected = undefined
        incoming = ''
        for (const pending of waiting.values()) pending.reject(new Error(detail))
        waiting.clear()
        opened.destroy()
      }
    })
    opened.on('error', (error) => {
      connected = undefined
      fail(error)
      for (const pending of waiting.values()) pending.reject(error)
      waiting.clear()
    })
    opened.on('close', () => {
      connected = undefined
      const error = new Error('bridge pipe closed')
      for (const pending of waiting.values()) pending.reject(error)
      waiting.clear()
    })
  })
  return connected
}

/**
 * Wait budget for one bridge call, taken from the same `timeout_seconds` the plugin counts down.
 * @param {object} args - tool arguments.
 * @returns {number} milliseconds to wait for the reply.
 */
function replyBudgetMs (args) {
  const asked = Number.isFinite(args?.timeout_seconds)
    ? Number(args.timeout_seconds)
    : DEFAULT_CALL_TIMEOUT_SECONDS
  return Math.max(1, asked) * 1000 + REPLY_GRACE_MS
}

/**
 * Stable id for one logical call, so a retried frame is recognised as the same call.
 *
 * The MCP client re-sends a call whose reply it never saw, keeping the same JSON-RPC request id;
 * that retry must carry the same call id so the bridge's dedupe window recognises it. A second,
 * independent call — even with byte-identical arguments — is a new message and needs its own id,
 * otherwise the bridge swallows it inside the window. The request id is therefore the identity,
 * with a process-local sequence allocating one id per first sighting; the argument hash stays on
 * the id as a human-readable hint. A Map key distinguishes a numeric id from a string one by
 * identity, so `1` and `"1"` never collapse.
 * @param {unknown} requestId - the JSON-RPC request id.
 * @param {string} name - tool name.
 * @param {object} args - tool arguments.
 * @returns {string} the call id.
 */
function callIdOf (requestId, name, args) {
  const hash = createHash('sha1').update(JSON.stringify(args ?? {})).digest('hex').slice(0, 8)
  if (requestId === undefined) return `${name}:${nextCallSeq++}:${hash}`
  const existing = callIdByRequest.get(requestId)
  if (existing !== undefined) return existing
  const callId = `${name}:${nextCallSeq++}:${hash}`
  callIdByRequest.set(requestId, callId)
  if (callIdByRequest.size > MAX_CALL_ID_ENTRIES) {
    const [oldest] = callIdByRequest.keys()
    callIdByRequest.delete(oldest)
  }
  return callId
}

/**
 * Send one tool call to the plugin.
 * @param {unknown} requestId - the JSON-RPC request id this call answers.
 * @param {string} name - tool name.
 * @param {object} args - validated tool arguments.
 * @returns {Promise<object>} the plugin's result payload.
 */
async function callPlugin (requestId, name, args) {
  const open = await ensureConnection()
  const id = nextCallId++
  const frame = { t: 'call', id, session: SESSION, name, args, callId: callIdOf(requestId, name, args) }
  if (TRACE) log(`-> ${JSON.stringify(frame)}`)
  const budgetMs = replyBudgetMs(args)
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id)
      const detail = `the DSH bridge did not answer ${name} within ${Math.round(budgetMs / 1000)} s`
      log(`timeout: ${detail}`)
      if (name === 'ask_parent') resolve({ answer: null, timed_out: true })
      else reject(new Error(detail))
    }, budgetMs)
    timer.unref()
    waiting.set(id, {
      resolve: (value) => { clearTimeout(timer); resolve(value) },
      reject: (error) => { clearTimeout(timer); reject(error) },
    })
    try {
      open.write(JSON.stringify(frame) + '\n')
    } catch (error) {
      clearTimeout(timer)
      waiting.delete(id)
      reject(error)
    }
  })
}

/**
 * Name the JSON value's broad kind for an error message.
 * @param {unknown} value - the inbound value.
 * @returns {string} a kind label.
 */
function valueKind (value) {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

/**
 * Check one value against a declared primitive type.
 * @param {unknown} value - the inbound value.
 * @param {string} type - the schema's `type`.
 * @returns {boolean} whether the value conforms.
 */
function matchesType (value, type) {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'integer': return Number.isInteger(value)
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value)
    case 'array': return Array.isArray(value)
    case 'boolean': return typeof value === 'boolean'
    default: return true
  }
}

/**
 * Validate one tool's arguments against its declared inputSchema.
 *
 * The host model tools go through dsh-tools' schema validation; this bridge path does not, so the
 * shim checks the shape itself before a call leaves the process. A bad call answers with a
 * JSON-RPC error and never reaches the bridge or any internal state.
 * @param {object} tool - the tool definition.
 * @param {object} args - the inbound arguments.
 * @returns {string|null} an error message carrying a field path, or null when the arguments conform.
 */
function validateToolArgs (tool, args) {
  const schema = tool.inputSchema ?? {}
  const properties = schema.properties ?? {}
  const required = Array.isArray(schema.required) ? schema.required : []
  for (const key of required) {
    if (!Object.prototype.hasOwnProperty.call(args, key)) {
      return `${tool.name}.${key}: required but missing`
    }
  }
  if (schema.additionalProperties === false) {
    for (const key of Object.keys(args)) {
      if (!Object.prototype.hasOwnProperty.call(properties, key)) {
        return `${tool.name}.${key}: unexpected property`
      }
    }
  }
  for (const [key, property] of Object.entries(properties)) {
    const value = args[key]
    if (value === undefined) continue
    if (!matchesType(value, property.type)) {
      return `${tool.name}.${key}: expected ${property.type}, got ${valueKind(value)}`
    }
  }
  return null
}

/**
 * Answer one JSON-RPC request from doubao.
 * @param {object} message - the inbound request.
 * @returns {Promise<void>} settles after the reply is written.
 */
async function handle (message) {
  const { id, method, params } = message

  if (method === 'initialize') {
    respond(id, {
      protocolVersion: '2025-06-18',
      capabilities: { tools: {} },
      serverInfo: { name: 'dsh-doubao-bridge', version: packageVersion() },
    })
    return
  }
  if (method === 'server/discover') {
    // doubao's MCP client (rmcp 3.2.0) opens with this non-standard probe and gives up on the whole
    // server unless the reply is an error, which makes it fall back to classic `initialize`.
    respondError(id, -32601, 'Method not found')
    return
  }
  if (method === 'ping') {
    respond(id, {})
    return
  }
  if (method === 'tools/list') {
    respond(id, { tools: TOOLS })
    return
  }
  if (method === 'tools/call') {
    const name = params?.name
    const tool = TOOLS.find(candidate => candidate.name === name)
    if (tool === undefined) {
      respondError(id, -32602, `unknown tool: ${String(name)}`)
      return
    }
    const rawArgs = params?.arguments
    if (rawArgs !== undefined && (typeof rawArgs !== 'object' || rawArgs === null || Array.isArray(rawArgs))) {
      respondError(id, -32602, `arguments: expected object, got ${valueKind(rawArgs)}`)
      return
    }
    const args = rawArgs ?? {}
    const problem = validateToolArgs(tool, args)
    if (problem !== null) {
      respondError(id, -32602, problem)
      return
    }
    try {
      const result = await callPlugin(id, tool.name, args)
      respond(id, toContent(tool.name, result))
    } catch (error) {
      respondError(id, -32000, error instanceof Error ? error.message : String(error))
    }
    return
  }
  if (method === 'notifications/initialized' || method.startsWith('notifications/')) return
  respondError(id, -32601, `unsupported method: ${String(method)}`)
}

/**
 * Write a JSON-RPC result to stdout.
 * @param {unknown} id - request id.
 * @param {object} result - result payload.
 * @returns {void}
 */
function respond (id, result) {
  const frame = { jsonrpc: '2.0', id, result }
  if (TRACE) log(`-> ${JSON.stringify(frame)}`)
  process.stdout.write(JSON.stringify(frame) + '\n')
}

/**
 * Write a JSON-RPC error to stdout.
 * @param {unknown} id - request id.
 * @param {number} code - error code.
 * @param {string} message - error text.
 * @returns {void}
 */
function respondError (id, code, message) {
  const frame = { jsonrpc: '2.0', id, error: { code, message } }
  if (TRACE) log(`-> ${JSON.stringify(frame)}`)
  process.stdout.write(JSON.stringify(frame) + '\n')
}

let buffer = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  buffer += chunk
  let nl
  while ((nl = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, nl).trim()
    buffer = buffer.slice(nl + 1)
    if (line === '') continue
    if (TRACE) log(`<- ${line}`)
    let message
    try {
      message = JSON.parse(line)
    } catch {
      continue
    }
    if (typeof message?.method !== 'string') continue
    Promise.resolve()
      .then(() => handle(message))
      .catch((error) => {
        if (message.id !== undefined) respondError(message.id, -32603, String(error))
      })
  }
  // A peer that emits one never-terminated line would otherwise grow this accumulator without bound;
  // the same 1 MiB ceiling the bridge applies to its pipe buffer stops it here and takes the process
  // down rather than letting memory climb.
  const pendingBytes = Buffer.byteLength(buffer, 'utf8')
  if (pendingBytes > MAX_PENDING_FRAME_BYTES) {
    const detail = `the stdin buffer held ${pendingBytes} bytes without a newline (cap ${MAX_PENDING_FRAME_BYTES})`
    log(detail)
    process.exit(1)
  }
})

process.stdin.on('end', () => {
  try {
    socket?.end()
  } catch { /* already closed */ }
  process.exit(0)
})
