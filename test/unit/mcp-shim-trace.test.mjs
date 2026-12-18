// The shim's trace diagnostics are off unless argv carries `--trace`; when on, it writes one file
// per process and masks the bridge token in the START line. These tests spawn the shim as a real
// child and point its trace root at a fresh temp directory, so assertions never touch the real
// user profile, and the temp tree is removed afterwards.

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { Bridge, createPipePath } from '../../src/bridge.mjs'
import { waitFor } from '../support/wait.mjs'

const SHIM_PATH = fileURLToPath(new URL('../../mcp/doubao-mcp-shim.mjs', import.meta.url))

/**
 * Build a bridge whose fake session records nothing for these trace-focused cases.
 * @returns {{bridge: Bridge}} the bridge to connect the shim to.
 */
function startBridge () {
  return new Bridge({
    pipePath: createPipePath(),
    resolveSession: () => ({
      handleToolCall: async () => ({})
    })
  })
}

/**
 * Escape a string so it can be dropped into a RegExp literally.
 * @param {string} value - the literal text.
 * @returns {string} the escaped pattern.
 */
function escapeRegExp (value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * List trace files under a spawn's isolated trace root.
 * @param {string} traceRoot - the temp directory handed to the child as LOCALAPPDATA.
 * @returns {string[]} file names found in the shim's trace dir.
 */
function traceFiles (traceRoot) {
  const dir = join(traceRoot, 'dsh-doubao', 'mcp')
  if (!existsSync(dir)) return []
  return readdirSync(dir)
}

/**
 * Read the shim's trace text once its first line has landed.
 *
 * The shim records with `appendFileSync`, which creates the file when it opens it and only then
 * writes the line, so a reader that waits for the directory entry alone can catch the file while it
 * is still empty. Waiting for a newline-terminated line closes that gap on the test side; a
 * directory listing plus an empty read is the only state this skips, and the shim's writes are
 * synchronous, so no flush is missing on the product side.
 * @param {string} traceRoot - the temp directory handed to the child as LOCALAPPDATA.
 * @returns {Promise<string>} the trace text, read once it holds at least one complete line.
 */
async function readTraceText (traceRoot) {
  let text = ''
  await waitFor(() => {
    const files = traceFiles(traceRoot)
    if (files.length === 0) return false
    try {
      text = readFileSync(join(traceRoot, 'dsh-doubao', 'mcp', files[0]), 'utf8')
    } catch {
      // The writer may hold the handle for the instant between open and write.
      return false
    }
    return text.includes('\n')
  }, { label: 'the trace file to hold a complete line' })
  return text
}

/**
 * Spawn the shim child wired to one bridge, with its trace root isolated in a temp dir.
 * @param {Bridge} bridge - the listening bridge.
 * @param {object} [options] - spawn options.
 * @param {boolean} [options.trace] - whether to pass `--trace`.
 * @returns {object} child handle, temp root, and a JSON-RPC request helper.
 */
function spawnShim (bridge, { trace = false } = {}) {
  const traceRoot = mkdtempSync(join(tmpdir(), 'dsh-trace-'))
  const child = spawn(
    process.execPath,
    [SHIM_PATH, bridge.pipePath, bridge.token, 'default', ...(trace ? ['--trace'] : [])],
    {
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
      env: { ...process.env, LOCALAPPDATA: traceRoot },
    },
  )
  const pending = []
  let stdout = ''
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    stdout += chunk
    let nl
    while ((nl = stdout.indexOf('\n')) >= 0) {
      const line = stdout.slice(0, nl).trim()
      stdout = stdout.slice(nl + 1)
      if (line === '') continue
      let message
      try { message = JSON.parse(line) } catch { continue }
      const settle = pending.shift()
      settle?.(message)
    }
  })
  child.stderr.setEncoding('utf8')
  child.stderr.on('data', () => { /* diagnostics are inspected via the trace file here */ })

  /**
   * Send one JSON-RPC request and resolve with its reply.
   * @param {string} method - RPC method.
   * @returns {Promise<object>} the reply message.
   */
  function request (method) {
    return new Promise((resolve) => {
      pending.push(resolve)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method }) + '\n')
    })
  }

  return { child, traceRoot, request }
}

test('--trace writes a START line and masks the bridge token in the argv', async (t) => {
  const bridge = startBridge()
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge, { trace: true })
  t.after(() => {
    try { shim.child.kill() } catch { /* already gone */ }
    rmSync(shim.traceRoot, { recursive: true, force: true })
  })

  const text = await readTraceText(shim.traceRoot)

  assert.match(text, /START/, 'the opening START line is recorded')
  // The full token must never reach the trace file; a UUID keeps its first and last four chars.
  assert.doesNotMatch(text, new RegExp(escapeRegExp(bridge.token)))
  assert.match(text, /[A-Za-z0-9]{4}…[A-Za-z0-9]{4}/)

  const pong = await shim.request('ping')
  assert.deepEqual(pong.result, {})
})

test('a token of eight characters or fewer masks to a bare ellipsis', async (t) => {
  const bridge = new Bridge({
    pipePath: createPipePath(),
    token: 'abc',
    resolveSession: () => undefined,
  })
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge, { trace: true })
  t.after(() => {
    try { shim.child.kill() } catch { /* already gone */ }
    rmSync(shim.traceRoot, { recursive: true, force: true })
  })

  const text = await readTraceText(shim.traceRoot)

  assert.doesNotMatch(text, /abc/, 'the short token itself is not written to the trace')
  assert.match(text, /…/)

  await shim.request('ping')
})

test('without --trace the shim writes no trace file by default', async (t) => {
  const bridge = startBridge()
  await bridge.listen()
  t.after(() => bridge.close())
  const shim = spawnShim(bridge, { trace: false })
  t.after(() => {
    try { shim.child.kill() } catch { /* already gone */ }
    rmSync(shim.traceRoot, { recursive: true, force: true })
  })

  await shim.request('ping')
  // Let any deferred write settle, then confirm the isolated root stays empty.
  await new Promise((resolve) => setTimeout(resolve, 20))
  assert.equal(traceFiles(shim.traceRoot).length, 0)
})
