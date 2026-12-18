// What a shim is allowed to speak for once it has authenticated.
//
// Every conversation now mints its own token, and the token carries the key. Before this, one shared
// token served every conversation and each frame named its own session, so a shim — or any program of
// this user holding the token — could address another conversation's bridge tools and send words to a
// parent as that peer.

import assert from 'node:assert/strict'
import net from 'node:net'
import test from 'node:test'
import { Bridge, createPipePath } from '../../src/bridge.mjs'
import { waitFor } from '../support/wait.mjs'

/**
 * Open one client socket speaking the shim's NDJSON protocol.
 * @param {string} pipePath - the pipe to connect to.
 * @returns {object} the socket, its frames, and helpers to send and read.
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
    /** @param {object} frame - the frame to write. */
    send (frame) {
      socket.write(JSON.stringify(frame) + '\n')
    },
    /**
     * Read the next frame.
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

test('a minted token names its own conversation and cannot be widened', async (t) => {
  const calls = []
  const bridge = new Bridge({
    pipePath: createPipePath(),
    resolveSession: (key) => (key === 's1:default'
      ? {
          handleToolCall: async (name) => {
            calls.push(name)
            return {}
          },
        }
      : undefined),
  })
  await bridge.listen()
  t.after(() => bridge.close())

  const token = bridge.mintSessionToken('s1:default')
  const shim = connectShim(bridge.pipePath)
  t.after(() => shim.socket.destroy())

  shim.send({ t: 'hello', token, session: 's1:default' })
  assert.deepEqual(await shim.next(), { t: 'ready', session: 's1:default' })

  shim.send({ t: 'call', id: 1, name: 'check_messages', args: {} })
  const answered = await shim.next()
  assert.equal(answered.ok, true)
  assert.deepEqual(calls, ['check_messages'])

  shim.send({ t: 'call', id: 2, name: 'check_messages', session: 's2:default', args: {} })
  const refused = await shim.next()
  assert.equal(refused.ok, false)
  assert.match(refused.error, /may not switch sessions/)
  assert.deepEqual(calls, ['check_messages'], 'the second frame reached no conversation')
})

test('an unexpected frame after authentication is recorded as a failure and answered with an error frame', async (t) => {
  const logs = []
  const bridge = new Bridge({
    pipePath: createPipePath(),
    token: 'good-token',
    resolveSession: () => undefined,
    onLog: (line) => logs.push(line),
  })
  await bridge.listen()
  t.after(() => bridge.close())

  const shim = connectShim(bridge.pipePath)
  t.after(() => shim.socket.destroy())
  shim.send({ t: 'hello', token: 'good-token', session: 'default' })
  assert.deepEqual(await shim.next(), { t: 'ready', session: 'default' })

  const failuresBefore = logs.length
  shim.send({ t: 'hello', id: 7, session: 'default' })

  const errorFrame = await shim.next(1000)
  assert.equal(errorFrame.t, 'error')
  assert.equal(errorFrame.id, 7)
  assert.match(errorFrame.error, /unexpected "hello" frame/)
  assert.equal(logs.length, failuresBefore + 1, 'the failure is recorded once')
  assert.match(bridge.lastError, /unexpected "hello" frame/)
  assert.equal(bridge.connections, 1, 'the connection stays up')
})

test('a minted token cannot be used to claim another conversation', async (t) => {
  const logs = []
  const bridge = new Bridge({
    pipePath: createPipePath(),
    resolveSession: () => undefined,
    onLog: (line) => logs.push(line),
  })
  await bridge.listen()
  t.after(() => bridge.close())

  const token = bridge.mintSessionToken('s1:default')
  const shim = connectShim(bridge.pipePath)
  t.after(() => shim.socket.destroy())

  shim.send({ t: 'hello', token, session: 's2:default' })
  await waitFor(() => shim.closed, { label: 'the refused socket to be destroyed' })

  assert.equal(bridge.connections, 0)
  assert.match(logs.join('\n'), /claimed a session its token does not carry/)
})

test('a connection that never says hello is dropped', async (t) => {
  const bridge = new Bridge({
    pipePath: createPipePath(),
    resolveSession: () => undefined,
    authTimeoutMs: 30,
  })
  await bridge.listen()
  t.after(() => bridge.close())

  const shim = connectShim(bridge.pipePath)
  t.after(() => shim.socket.destroy())
  // Connected, silent: the socket holds a descriptor and a slot until the wait expires.
  await waitFor(() => shim.closed, { label: 'the silent socket to be dropped', timeoutMs: 2000 })
  assert.match(bridge.lastError, /sent no hello/)
})
