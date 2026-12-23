// The local mirror that stands in for the host subagent package when it cannot be resolved.
//
// The plugin can report three load states: `host` (the package resolved and its exports were adopted),
// `mirror` (the package was absent or drifted, so the local fallbacks answer), and `pending` (the
// first load has not settled yet). The resolver seam lets these tests drive each state without
// depending on whether the real package happens to be resolvable here. Below that, the mirror's own
// rules are pinned directly: the two cwd checks, the settlement outcomes (reject, cancel after
// resolve, cancel after reject), the diagnostic byte cap, and the run handle's memoized teardown.

import assert from 'node:assert/strict'
import test from 'node:test'
import { chmodSync, mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  assertUsableCwd,
  nativeSource,
  noStartCapabilities,
  resetNativeCache,
  subagentNative,
} from '../../src/native.mjs'

const PACKAGE_JSON = fileURLToPath(new URL('../../package.json', import.meta.url))

/** A resolver stub that always resolves to the given host module. */
function resolvingTo (module) {
  return async () => module
}

/** A resolver stub that always rejects, like a package that cannot be resolved. */
function rejecting (error = new Error('host package is not installed')) {
  return async () => { throw error }
}

/** Reset the cache and settle into the mirror state for the rule-level cases below. */
async function loadMirror () {
  resetNativeCache()
  return subagentNative({ resolve: rejecting() })
}

/** Run a function and return the error it threw, or `undefined` when it did not throw. */
function catchError (fn) {
  try {
    fn()
  } catch (error) {
    return error
  }
  return undefined
}

test('before the first load settles the source is pending', () => {
  resetNativeCache()
  assert.equal(nativeSource(), 'pending')
})

test('a resolved host module is adopted as the host source', async () => {
  resetNativeCache()
  const hostModule = {
    assertUsableCwd: (...args) => args[2],
    NO_START_CAPABILITIES: { agentOptions: true, agentPreset: false, depthLimit: false },
    settleRunResult: async () => ({ output: [], stopReason: 'completed' }),
    subprocessRunHandle: () => ({ id: 'host-handle', dispose: async () => {} }),
  }

  const native = await subagentNative({ resolve: resolvingTo(hostModule) })

  assert.equal(nativeSource(), 'host')
  assert.equal(native.assertUsableCwd, hostModule.assertUsableCwd)
  assert.equal(native.settleRunResult, hostModule.settleRunResult)
  assert.equal(native.subprocessRunHandle, hostModule.subprocessRunHandle)
  assert.deepEqual(noStartCapabilities(), hostModule.NO_START_CAPABILITIES)
})

test('a resolver rejection falls back to the mirror source', async () => {
  resetNativeCache()
  const native = await subagentNative({ resolve: rejecting() })

  assert.equal(nativeSource(), 'mirror')
  assert.equal(typeof native.assertUsableCwd, 'function')
  assert.equal(typeof native.settleRunResult, 'function')
  assert.equal(typeof native.subprocessRunHandle, 'function')
})

test('a host module that drifted on one export keeps the mirror fallback only there', async () => {
  resetNativeCache()
  const native = await subagentNative({
    resolve: resolvingTo({ assertUsableCwd: (...args) => args[2] }),
  })

  assert.equal(nativeSource(), 'host')
  // The adopted export is the host's; the missing ones still resolve to the mirror fallbacks.
  assert.equal(typeof native.settleRunResult, 'function')
  assert.equal(typeof native.subprocessRunHandle, 'function')
})

test('the mirror accepts an existing absolute directory and rejects the other cwd shapes', async () => {
  await loadMirror()

  assert.equal(assertUsableCwd('doubao', 'cwd', process.cwd()), process.cwd())

  const relative = catchError(() => assertUsableCwd('doubao', 'cwd', 'relative/path'))
  assert.ok(relative, 'a relative path is refused')
  assert.equal(relative.code, 'INVALID_CWD')
  assert.match(relative.message, /INVALID_CWD/)

  const missing = join(tmpdir(), `dsh-mirror-missing-${process.pid}`)
  const missingDir = catchError(() => assertUsableCwd('doubao', 'cwd', missing))
  assert.ok(missingDir, 'a missing directory is refused')
  assert.equal(missingDir.code, 'INVALID_CWD')

  const file = catchError(() => assertUsableCwd('doubao', 'cwd', PACKAGE_JSON))
  assert.ok(file, 'a file is not an enterable directory')
  assert.match(file.message, /INVALID_CWD/)
})

test('a directory without a traverse bit is rejected on POSIX', async () => {
  // Windows has no execute/traverse bit, so the X_OK probe only exists off win32; skipping here
  // keeps the suite green on the host where the bit cannot be stripped.
  if (process.platform === 'win32') return
  await loadMirror()

  const dir = mkdtempSync(join(tmpdir(), 'dsh-mirror-xok-'))
  chmodSync(dir, 0o000)
  try {
    const denied = catchError(() => assertUsableCwd('doubao', 'cwd', dir))
    assert.ok(denied, 'a directory without a traverse bit is refused')
    assert.match(denied.message, /INVALID_CWD/)
  } finally {
    chmodSync(dir, 0o755)
  }
})

test('a rejected attempt settles as error with its collected output and diagnostic', async () => {
  const native = await loadMirror()
  const errors = []

  const result = await native.settleRunResult({
    attempt: async () => { throw new Error('handshake refused') },
    cancelled: () => false,
    collectOutput: () => [{ type: 'text', text: 'partial' }],
    collectDiagnostic: () => 'stderr tail',
    onError: (error) => errors.push(error),
    signal: new AbortController().signal,
    onAbort: () => {},
  })

  assert.equal(result.stopReason, 'error')
  assert.deepEqual(result.output, [{ type: 'text', text: 'partial' }])
  assert.equal(result.diagnostic, 'stderr tail')
  assert.equal(errors.length, 1)
  assert.match(errors[0].message, /handshake refused/)
})

test('a cancelled attempt that resolved reports aborted with the collected output', async () => {
  const native = await loadMirror()

  const result = await native.settleRunResult({
    attempt: async () => ({ output: ['kept'] }),
    cancelled: () => true,
    collectOutput: () => [{ type: 'text', text: 'kept' }],
    signal: new AbortController().signal,
    onAbort: () => {},
  })

  assert.equal(result.stopReason, 'aborted')
  assert.deepEqual(result.output, [{ type: 'text', text: 'kept' }])
})

test('a cancelled attempt that rejected also reports aborted', async () => {
  const native = await loadMirror()

  const result = await native.settleRunResult({
    attempt: async () => { throw new Error('boom') },
    cancelled: () => true,
    collectOutput: () => [],
    signal: new AbortController().signal,
    onAbort: () => {},
  })

  assert.equal(result.stopReason, 'aborted')
})

test('a successful attempt coerces a string output to blocks and defaults the reason to completed', async () => {
  const native = await loadMirror()

  const result = await native.settleRunResult({
    attempt: async () => ({ output: 'a string answer' }),
    cancelled: () => false,
    collectOutput: () => [],
    signal: new AbortController().signal,
    onAbort: () => {},
  })

  assert.equal(result.stopReason, 'completed')
  assert.deepEqual(result.output, [{ type: 'text', text: 'a string answer' }])
})

test('the mirror drops the structured field the 0.4.0 subagent contract no longer has', async () => {
  const native = await loadMirror()

  const result = await native.settleRunResult({
    attempt: async () => ({ output: [], stopReason: 'completed', structured: { passed: 3 } }),
    cancelled: () => false,
    collectOutput: () => [],
    signal: new AbortController().signal,
    onAbort: () => {},
  })

  assert.equal(result.stopReason, 'completed')
  assert.equal('structured' in result, false, 'the removed field must not leak through the fallback result')
})

test('the mirror trims a long failure diagnostic to the 4096 byte cap', async () => {
  const native = await loadMirror()
  // Three UTF-8 bytes each, so 3000 characters outgrow the byte budget well before the char count does.
  const long = '字'.repeat(3000)

  const result = await native.settleRunResult({
    attempt: async () => { throw new Error('boom') },
    cancelled: () => false,
    collectOutput: () => [],
    collectDiagnostic: () => long,
    onError: () => {},
    signal: new AbortController().signal,
    onAbort: () => {},
  })

  assert.equal(result.stopReason, 'error')
  assert.ok(Buffer.byteLength(result.diagnostic) <= 4096)
  assert.equal(result.output.length, 0)
})

test('the mirror also caps a diagnostic the attempt reports on success', async () => {
  const native = await loadMirror()
  const long = 'x'.repeat(5000)

  const result = await native.settleRunResult({
    attempt: async () => ({ output: [], diagnostic: long }),
    cancelled: () => false,
    collectOutput: () => [],
    signal: new AbortController().signal,
    onAbort: () => {},
  })

  assert.equal(result.stopReason, 'completed')
  assert.ok(Buffer.byteLength(result.diagnostic) <= 4096)
})

test('the run handle tears down once, even when dispose is called twice', async () => {
  const native = await loadMirror()
  let teardowns = 0
  let cancels = 0
  let aborts = 0
  const controller = new AbortController()
  const onAbort = () => { aborts++ }

  const handle = native.subprocessRunHandle({
    id: 'doubao-test',
    result: Promise.resolve({ stopReason: 'completed' }),
    signal: controller.signal,
    onAbort,
    requestCancel: () => { cancels++ },
    teardown: async () => { teardowns++ },
  })

  assert.equal(handle.id, 'doubao-test')
  await handle.dispose()
  await handle.dispose()

  assert.equal(cancels, 1, 'the child is asked to stop once')
  assert.equal(teardowns, 1, 'the teardown runs once')
  controller.abort()
  assert.equal(aborts, 0, 'the abort listener was removed on dispose')
})
