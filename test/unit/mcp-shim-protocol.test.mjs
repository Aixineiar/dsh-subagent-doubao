// The stdio MCP shim speaks JSON-RPC on stdin/stdout and the real NDJSON bridge protocol over a
// named pipe. The test spawns the shim as a real child process and backs it with a real `Bridge`
// whose session records every call; no protocol code is mocked.
//
// Covered here: the advertised server info and tool list, the JSON-RPC error codes for unknown
// methods/tools, recovery from a malformed stdin line, the call-id contract (independent calls
// differ, retries of the same request keep one id), schema validation that never reaches the
// bridge, and the incoming-buffer ceiling on the pipe.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Bridge, createPipePath } from '../../src/bridge.mjs'
import { waitFor } from '../support/wait.mjs'

const SHIM_PATH = fileURLToPath(new URL('../../mcp/doubao-mcp-shim.mjs', import.meta.url))

const REQUEST_TIMEOUT_MS = 3000

/**
 * Build a bridge whose fake session records every call and answers the charter shapes.
 * @returns {{bridge: Bridge, calls: object[]}} the bridge and the recorded calls.
 */
function startBridge () {
  const calls = []
  const bridge = new Bridge({
    pipePath: createPipePath(),
    resolveSession: () => ({
      handleToolCall: async (name, args) => {
        calls.push({ name, callId: args.callId, args })
        if (name === 'ask_parent') return { answer: 'ok', timed_out: false }
        if (name === 'check_messages') return { messages: [], count: 0 }
        if (name === 'submit_result') return { accepted: true, deferred: false }
        return { delivered: true }
      },
    }),
  })
  return { bridge, calls }
}

/**
 * Spawn the shim child wired to one bridge.
 * @param {Bridge} bridge - the listening bridge.
 * @returns {object} a handle with the child, stderr chunks, and JSON-RPC helpers.
 */
function spawnShim (bridge) {
  const child = spawn(
    process.execPath,
    [SHIM_PATH, bridge.pipePath, bridge.token, 'default'],
    { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true },
  )
  let stdoutBuffer = ''
  const stderrChunks = []
  /** @type {Map<unknown, Array<(message: object) => void>>} */
  const pending = new Map()
  let nextId = 1

  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdoutBuffer += chunk
    let nl
    while ((nl = stdoutBuffer.indexOf('\n')) >= 0) {
      const line = stdoutBuffer.slice(0, nl).trim()
      stdoutBuffer = stdoutBuffer.slice(nl + 1)
      if (line === '') continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      const list = pending.get(message.id)
      if (list === undefined || list.length === 0) continue
      const settle = list.shift()
      if (list.length === 0) pending.delete(message.id)
      settle(message)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', (chunk) => { stderrChunks.push(chunk) })

  /**
   * Send one JSON-RPC request, resolving with its reply.
   * @param {string} method - RPC method.
   * @param {object} [params] - RPC params.
   * @param {unknown} [id] - explicit request id, to exercise a retried request.
   * @returns {Promise<object>} the reply message.
   */
  function request (method, params, id) {
    const requestId = id ?? nextId++
    const frame = { jsonrpc: '2.0', id: requestId, method, params }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const list = pending.get(requestId)
        if (list !== undefined) pending.delete(requestId)
        reject(new Error(`no reply to ${method} within ${REQUEST_TIMEOUT_MS} ms`))
      }, REQUEST_TIMEOUT_MS)
      timer.unref()
      const list = pending.get(requestId)
      if (list === undefined) pending.set(requestId, [(message) => { clearTimeout(timer); resolve(message) }])
      else list.push((message) => { clearTimeout(timer); resolve(message) })
      child.stdin.write(JSON.stringify(frame) + '\n')
    })
  }

  return {
    child,
    stderr: stderrChunks,
    request,
    /**
     * Write a raw stdin line, bypassing JSON-RPC framing.
     * @param {string} text - the raw line.
     * @returns {void}
     */
    raw (text) {
      child.stdin.write(text + '\n')
    },
    /**
     * Stop the child.
     * @returns {void}
     */
    close () {
      try { child.kill() } catch { /* already gone */ }
    },
  }
}

test('initialize names the bridge and tools/list exposes exactly the four bridge tools', async (t) => {
  const { bridge } = startBridge()
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge)
  t.after(() => shim.close())

  const init = await shim.request('initialize')
  assert.equal(init.result.serverInfo.name, 'dsh-doubao-bridge')

  const list = await shim.request('tools/list')
  assert.deepEqual(
    list.result.tools.map((tool) => tool.name),
    ['message_parent', 'ask_parent', 'check_messages', 'submit_result'],
  )

  const checkMessages = list.result.tools.find((tool) => tool.name === 'check_messages')
  assert.doesNotMatch(checkMessages.description, /after each finished step/)
  assert.match(checkMessages.description, /once before you give your final reply/)
})

test('unknown methods and tools answer JSON-RPC errors without reaching the bridge', async (t) => {
  const { bridge, calls } = startBridge()
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge)
  t.after(() => shim.close())

  const discover = await shim.request('server/discover')
  assert.equal(discover.error.code, -32601)

  const unknown = await shim.request('no/such-method')
  assert.equal(unknown.error.code, -32601)

  const unknownTool = await shim.request('tools/call', { name: 'does_not_exist', arguments: {} })
  assert.equal(unknownTool.error.code, -32602)
  assert.equal(calls.length, 0)
})

test('a malformed stdin line is skipped and the next legal request still answers', async (t) => {
  const { bridge } = startBridge()
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge)
  t.after(() => shim.close())

  shim.raw('{this is not json')
  const ping = await shim.request('ping')
  assert.deepEqual(ping.result, {})
})

test('two identical independent calls get distinct call ids; a retried request keeps its call id', async (t) => {
  const { bridge, calls } = startBridge()
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge)
  t.after(() => shim.close())

  const args = { text: 'same words twice' }
  await shim.request('tools/call', { name: 'message_parent', arguments: args })
  await shim.request('tools/call', { name: 'message_parent', arguments: args })
  assert.equal(calls.length, 2)
  assert.notEqual(calls[0].callId, calls[1].callId, 'independent calls do not share a call id')

  // Re-send the same logical request: it keeps one JSON-RPC id, so the bridge must see one call id.
  const retryA = shim.request('tools/call', { name: 'message_parent', arguments: args }, 9001)
  const retryB = shim.request('tools/call', { name: 'message_parent', arguments: args }, 9001)
  await retryA
  await retryB
  assert.equal(calls.length, 4)
  assert.equal(calls[2].callId, calls[3].callId, 'a retried request keeps its call id')
})

test('arguments that fail the schema are rejected with -32602 and never reach the bridge', async (t) => {
  const { bridge, calls } = startBridge()
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge)
  t.after(() => shim.close())

  const missing = await shim.request('tools/call', { name: 'ask_parent', arguments: {} })
  assert.equal(missing.error.code, -32602)
  assert.match(missing.error.message, /ask_parent\.question/)

  const wrongType = await shim.request('tools/call', { name: 'message_parent', arguments: { text: 42 } })
  assert.equal(wrongType.error.code, -32602)
  assert.match(wrongType.error.message, /message_parent\.text: expected string, got number/)

  const extra = await shim.request('tools/call', { name: 'message_parent', arguments: { text: 'hi', rogue: true } })
  assert.equal(extra.error.code, -32602)
  assert.match(extra.error.message, /message_parent\.rogue: unexpected property/)

  const missingText = await shim.request('tools/call', { name: 'message_parent', arguments: {} })
  assert.equal(missingText.error.code, -32602)
  assert.match(missingText.error.message, /message_parent\.text: required but missing/)

  // `structured` rides only on `submit_result`; a message to the parent carries text alone, so the
  // shim rejects the extra field before it reaches the bridge.
  const structuredOnMessage = await shim.request(
    'tools/call',
    { name: 'message_parent', arguments: { text: 'hi', structured: { k: 1 } } },
  )
  assert.equal(structuredOnMessage.error.code, -32602)
  assert.match(structuredOnMessage.error.message, /message_parent\.structured: unexpected property/)

  assert.equal(calls.length, 0)

  // The legal shapes still pass through to the bridge.
  await shim.request('tools/call', { name: 'message_parent', arguments: { text: 'hi' } })
  await shim.request('tools/call', { name: 'ask_parent', arguments: { question: 'q', timeout_seconds: 5 } })
  await shim.request('tools/call', { name: 'check_messages', arguments: {} })
  await shim.request('tools/call', { name: 'submit_result', arguments: { structured: { a: 1 } } })
  assert.equal(calls.length, 4)
})

test('an oversized unterminated bridge frame closes the shim pipe instead of accumulating', async (t) => {
  const { bridge } = startBridge()
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge)
  t.after(() => shim.close())

  const ready = await shim.request('tools/call', { name: 'check_messages', arguments: {} })
  assert.equal(ready.error, undefined)
  await waitFor(() => bridge.connections === 1, { label: 'the shim pipe to be authenticated' })

  const socket = [...bridge.sockets][0]
  socket.write('x'.repeat(1024 * 1024 + 1024))

  await waitFor(() => bridge.sockets.size === 0, { label: 'the oversize peer socket to be dropped' })
  assert.match(shim.stderr.join(''), /without a newline \(cap \d+\)/)
  assert.equal(shim.child.exitCode, null, 'the shim process has not crashed')
})

test('an oversized unterminated stdin line terminates the shim instead of accumulating', async (t) => {
  const { bridge } = startBridge()
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge)
  t.after(() => shim.close())

  // Four MiB with no newline: the stdin accumulator crosses the 1 MiB cap and the process exits
  // rather than holding the whole flood in memory.
  shim.child.stdin.on('error', () => { /* the dying child may reject pending writes */ })
  shim.child.stdin.write('x'.repeat(4 * 1024 * 1024))
  await waitFor(() => shim.child.exitCode !== null, {
    label: 'the shim to exit after the stdin cap',
    timeoutMs: 3000,
  })
  assert.equal(shim.child.exitCode, 1)
  assert.match(shim.stderr.join(''), /without a newline \(cap \d+\)/)
})
