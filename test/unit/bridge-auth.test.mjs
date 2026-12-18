// The named pipe is a token gate: a shim that cannot show the token gets nothing.
//
// doubao starts the MCP shim as its own child, so the reverse channel back to the plugin is a
// Windows named pipe. The first frame on it must present the token the plugin minted for that run.
// A connection that presents the wrong one — a frame from any other program running as this user —
// must be dropped before it can call `message_parent`, which the peer would pass to the parent as
// doubao's own words.
//
// The test uses a real named pipe in the same process and no doubao: `Bridge` and `net.connect` are
// both driving the protocol the shim uses.

import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { Bridge, createPipePath } from '../../src/bridge.mjs'
import { waitFor } from '../support/wait.mjs'

/**
 * Open one client socket speaking the shim's NDJSON protocol.
 * @param {string} pipePath - the pipe to connect to.
 * @returns {object} the socket, its frames, and helpers to send and to read the next frame.
 */
function connectShim (pipePath) {
  const socket = net.connect(pipePath)
  const frames = []
  let buffer = ''
  let closed = false
  let consumed = 0

  socket.setEncoding('utf8')
  socket.on('data', (chunk) => {
    buffer += chunk
    let newline
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).trim()
      buffer = buffer.slice(newline + 1)
      if (line === '') continue
      frames.push(JSON.parse(line))
    }
  })
  socket.on('error', () => {})
  socket.on('close', () => { closed = true })

  return {
    socket,
    frames,
    get closed () {
      return closed
    },
    /**
     * Write one frame.
     * @param {object} frame - the frame.
     * @returns {void}
     */
    send (frame) {
      socket.write(JSON.stringify(frame) + '\n')
    },
    /**
     * Read the next frame, waiting for it if the pipe is slower than the assertion.
     * @param {number} [timeoutMs] - budget.
     * @returns {Promise<object>} the frame.
     */
    async next (timeoutMs = 3000) {
      const deadline = Date.now() + timeoutMs
      while (frames.length <= consumed) {
        if (closed) throw new Error('the shim socket closed before a frame arrived')
        if (Date.now() > deadline) throw new Error(`no frame arrived within ${timeoutMs} ms`)
        await new Promise((resolve) => setTimeout(resolve, 2))
      }
      const frame = frames[consumed]
      consumed += 1
      return frame
    },
  }
}

test('a hello without the right token is refused, and one with it becomes a connection', async (t) => {
  const logs = []
  const bridge = new Bridge({
    pipePath: createPipePath(),
    token: 'good-token',
    resolveSession: () => undefined,
    onLog: (line) => logs.push(line),
  })
  await bridge.listen()
  t.after(() => bridge.close())

  assert.equal(bridge.listening, true)
  assert.equal(bridge.connections, 0)
  assert.equal(bridge.lastError, null)

  const refused = connectShim(bridge.pipePath)
  t.after(() => refused.socket.destroy())
  refused.send({ t: 'hello', token: 'bad-token', session: 'default' })
  await waitFor(() => refused.closed, { label: 'the refused socket to be destroyed' })

  assert.equal(bridge.connections, 0, 'a refused shim is never counted as a connection')
  assert.equal(logs.length, 1, 'the refusal is logged exactly once')
  assert.match(logs[0], /rejected a connection with a bad or missing token/)
  assert.match(bridge.lastError, /rejected a connection with a bad or missing token/)

  const accepted = connectShim(bridge.pipePath)
  t.after(() => accepted.socket.destroy())
  accepted.send({ t: 'hello', token: 'good-token', session: 'default' })

  assert.deepEqual(await accepted.next(), { t: 'ready', session: 'default' })
  assert.equal(bridge.connections, 1)

  bridge.close()
  assert.equal(bridge.listening, false)
  assert.equal(bridge.connections, 0)
})

test('a hello that omits the token is refused as well', async (t) => {
  const logs = []
  const bridge = new Bridge({
    pipePath: createPipePath(),
    token: 'good-token',
    resolveSession: () => undefined,
    onLog: (line) => logs.push(line),
  })
  await bridge.listen()
  t.after(() => bridge.close())

  const refused = connectShim(bridge.pipePath)
  t.after(() => refused.socket.destroy())
  refused.send({ t: 'hello', session: 'default' })
  await waitFor(() => refused.closed, { label: 'the unauthenticated socket to be destroyed' })

  assert.equal(bridge.connections, 0)
  assert.equal(logs.length, 1)
  assert.match(bridge.lastError, /bad or missing token/)
})
