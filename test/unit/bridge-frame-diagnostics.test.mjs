// Frames the bridge cannot parse used to vanish silently: a bad JSON line or a non-object frame
// was dropped with no log and no `lastError`, so a misbehaving shim left no trail in `doubao_status`.
// This test drives a real `Bridge` over a real named pipe and checks the dropped frames are
// diagnosed, recorded on `bridge.lastError`, and that the connection stays up for a later legal frame.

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
     * Write one raw line without JSON encoding it.
     * @param {string} line - the raw line.
     * @returns {void}
     */
    raw (line) {
      socket.write(line + '\n')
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

test('unparsable and non-object frames are diagnosed but leave the connection alive', async (t) => {
  const logs = []
  const bridge = new Bridge({
    pipePath: createPipePath(),
    token: 'good-token',
    resolveSession: () => ({
      handleToolCall: async () => ({ messages: [], count: 0 }),
    }),
    onLog: (line) => logs.push(line),
  })
  await bridge.listen()
  t.after(() => bridge.close())

  const shim = connectShim(bridge.pipePath)
  t.after(() => shim.socket.destroy())

  // Bad frames arrive before the hello: they are dropped and logged, but the socket is not destroyed.
  shim.raw('{this is not json')
  shim.raw('"42"')
  await waitFor(() => logs.length >= 2, { label: 'the two dropped frames to be logged' })

  assert.match(logs[0], /unparsable frame \(\d+ bytes\)/)
  assert.match(logs[1], /non-object frame \(\d+ bytes\)/)
  assert.match(bridge.lastError, /frame/)
  assert.equal(shim.closed, false, 'a dropped frame does not tear down the connection')

  // A legal hello and call still work on the same connection.
  shim.send({ t: 'hello', token: 'good-token', session: 'default' })
  assert.deepEqual(await shim.next(), { t: 'ready', session: 'default' })
  shim.send({ t: 'call', id: 1, name: 'check_messages', args: {} })
  const reply = await shim.next()
  assert.equal(reply.ok, true)
})
