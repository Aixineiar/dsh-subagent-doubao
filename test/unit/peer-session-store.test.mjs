// What survives a restart: the conversation id, and an honest answer when delivery fails.
//
// A doubao conversation keeps living on doubao's side under its id — a fresh process reloaded one it
// had never opened and answered from it. Three things make that id useful here: it is written when a
// session is adopted, read before the first start of a later run, and dropped when the conversation
// is over. None of that may cost a turn when the storage domain is unavailable.

import assert from 'node:assert/strict'
import test from 'node:test'
import { SessionStore } from '../../src/store.mjs'
import { FAKE_CWD, createPeer } from '../support/peer-fixture.mjs'
import { waitFor } from '../support/wait.mjs'

/** A stand-in for the storage-domain handle, holding its rows in memory. */
function createFakeDomain () {
  const rows = new Map()
  return {
    rows,
    table () {
      return {
        get: (key) => rows.get(key),
        put: async (key, value) => { rows.set(key, value) },
        delete: async (key) => { rows.delete(key) },
      }
    },
    close () {},
  }
}

/** A promise the test settles by hand, so an operation can be held mid-flight. */
function createGate () {
  let resolve
  const promise = new Promise((settle) => { resolve = settle })
  return { promise, resolve }
}

/**
 * A fake domain whose writes wait for the test to release them, in the order they were started.
 * `calls` records each started write; a queued store starts at most one per key at a time.
 */
function createControlledDomain () {
  const rows = new Map()
  const calls = []
  const start = (type, key, value) => {
    const gate = createGate()
    const call = { type, key, value, gate }
    calls.push(call)
    return call
  }
  return {
    rows,
    calls,
    table () {
      return {
        get: (key) => rows.get(key),
        put: async (key, value) => {
          const call = start('put', key, value)
          await call.gate.promise
          rows.set(key, value)
        },
        delete: async (key) => {
          const call = start('delete', key)
          await call.gate.promise
          rows.delete(key)
        },
      }
    },
    close () {},
  }
}

/**
 * Wait until write `index` has started, check that no later write overtook it, then let it finish.
 * An unqueued store starts the next write before this one settles, so `calls.length` would already
 * be greater than `index + 1` and the assertion fails.
 */
async function releaseWrite (domain, index, type) {
  await waitFor(() => domain.calls.length >= index + 1, { label: `${type} ${index + 1} to start` })
  assert.equal(domain.calls.length, index + 1, `write ${index + 1} (${type}) should run alone`)
  assert.equal(domain.calls[index].type, type)
  domain.calls[index].gate.resolve()
}

test('the store keeps one record per key and drops it on forget', async () => {
  const domain = createFakeDomain()
  const store = new SessionStore({ open: async () => domain })
  await store.whenReady()

  assert.equal(await store.recall('s1:default'), undefined)
  await store.remember('s1:default', { sessionId: 'doubao-1', cwd: 'C:/work' })
  assert.equal((await store.recall('s1:default')).sessionId, 'doubao-1')
  assert.equal((await store.recall('s1:default')).cwd, 'C:/work')

  await store.forget('s1:default')
  assert.equal(await store.recall('s1:default'), undefined)
  store.close()
})

test('an unavailable domain costs the memory, not the call', async () => {
  const logs = []
  const store = new SessionStore({
    open: async () => { throw new Error('backend-not-found') },
    onLog: (line) => logs.push(line),
  })
  await store.whenReady()

  assert.equal(await store.recall('s1:default'), undefined)
  await store.remember('s1:default', { sessionId: 'doubao-1' })
  await store.forget('s1:default')
  assert.match(logs.join('\n'), /session ids will not persist/)
})

test('a recall queued behind a pending forget does not see the old pointer', async () => {
  const key = 's1:default'
  const domain = createControlledDomain()
  domain.rows.set(key, { sessionId: 'doubao-old', savedAt: 1 })
  const store = new SessionStore({ open: async () => domain })
  await store.whenReady()

  // The close path issues a forget and the reopened session recalls immediately, without awaiting
  // the delete. The read must wait for that delete or it would reload the conversation just closed.
  const forgetting = store.forget(key)
  const recalling = store.recall(key)
  await releaseWrite(domain, 0, 'delete')

  assert.equal(await recalling, undefined)
  await forgetting
  store.close()
})

test('a recall queued behind a pending remember sees the new pointer', async () => {
  const key = 's1:default'
  const domain = createControlledDomain()
  const store = new SessionStore({ open: async () => domain })
  await store.whenReady()

  const remembering = store.remember(key, { sessionId: 'doubao-new' })
  const recalling = store.recall(key)
  await releaseWrite(domain, 0, 'put')

  assert.equal((await recalling).sessionId, 'doubao-new')
  await remembering
  store.close()
})

test('a read on one key does not wait for a write on another key', async () => {
  const domain = createControlledDomain()
  const store = new SessionStore({ open: async () => domain })
  await store.whenReady()

  const pending = store.remember('s1:default', { sessionId: 'doubao-a' })
  await waitFor(() => domain.calls.length === 1, { label: 'the write on the first key' })
  const other = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('a read on another key was blocked')), 500)
    store.recall('s2:default').then(
      (value) => { clearTimeout(timer); resolve(value) },
      (error) => { clearTimeout(timer); reject(error) },
    )
  })
  assert.equal(other, undefined)

  domain.calls[0].gate.resolve()
  await pending
  store.close()
})

test('a forget followed by a remember leaves the new pointer in place', async () => {
  const key = 's1:default'
  const domain = createControlledDomain()
  domain.rows.set(key, { sessionId: 'doubao-old', savedAt: 1 })
  const store = new SessionStore({ open: async () => domain })
  await store.whenReady()

  // Both calls are fire-and-forget in production; the slow delete must finish before the put starts.
  const operations = [
    store.forget(key),
    store.remember(key, { sessionId: 'doubao-new', cwd: 'C:/work' }),
  ]
  await releaseWrite(domain, 0, 'delete')
  await releaseWrite(domain, 1, 'put')
  await Promise.all(operations)

  assert.equal((await store.recall(key)).sessionId, 'doubao-new')
  store.close()
})

test('a remember followed by a forget removes the pointer even when the put is slow', async () => {
  const key = 's1:default'
  const domain = createControlledDomain()
  const store = new SessionStore({ open: async () => domain })
  await store.whenReady()

  const operations = [
    store.remember(key, { sessionId: 'doubao-new' }),
    store.forget(key),
  ]
  await releaseWrite(domain, 0, 'put')
  // The forget has to see the row the put just wrote; an unqueued forget checks before the put lands
  // and skips the delete, leaving the pointer behind.
  await releaseWrite(domain, 1, 'delete')
  await Promise.all(operations)

  assert.equal(await store.recall(key), undefined)
  store.close()
})

test('many queued writes on one key run in call order and end on the last value', async () => {
  const key = 's1:default'
  const domain = createControlledDomain()
  domain.rows.set(key, { sessionId: 'doubao-old', savedAt: 1 })
  const store = new SessionStore({ open: async () => domain })
  await store.whenReady()

  const operations = [
    store.remember(key, { sessionId: 'doubao-first' }),
    store.forget(key),
    store.remember(key, { sessionId: 'doubao-middle' }),
    store.forget(key),
    store.remember(key, { sessionId: 'doubao-final' }),
  ]
  await releaseWrite(domain, 0, 'put')
  await releaseWrite(domain, 1, 'delete')
  await releaseWrite(domain, 2, 'put')
  await releaseWrite(domain, 3, 'delete')
  await releaseWrite(domain, 4, 'put')
  await Promise.all(operations)

  assert.equal((await store.recall(key)).sessionId, 'doubao-final')
  store.close()
})

test('a close lets queued writes settle without starting new ones', async () => {
  const key = 's1:default'
  const domain = createControlledDomain()
  const store = new SessionStore({ open: async () => domain })
  await store.whenReady()

  const pending = store.remember(key, { sessionId: 'doubao-before-close' })
  await waitFor(() => domain.calls.length === 1, { label: 'the first write to start' })
  store.close()
  domain.calls[0].gate.resolve()
  await pending

  // Calls made after close resolve without touching the table and without rejecting.
  await store.remember(key, { sessionId: 'doubao-after-close' })
  await store.forget(key)
  assert.equal(await store.recall(key), undefined)
  assert.equal(domain.calls.length, 1)
})

test('a later run reloads the stored conversation instead of starting a new one', async (t) => {
  const peer = createPeer({ recall: async () => ({ sessionId: 'stored-abc', cwd: FAKE_CWD }) })
  t.after(() => peer.dispose())

  await peer.session.submit({ text: 'hello', waitSeconds: 30 })

  assert.equal(peer.session.snapshot.sessionId, 'stored-abc')
  assert.equal(peer.agent.children.length, 1)
  // A reloaded conversation already carries the charter in its history, so the turn is sent bare.
  assert.equal(peer.agent.prompts[0].text, 'hello')
})

test('a new conversation is written down when it is adopted', async (t) => {
  const writes = []
  const peer = createPeer({ remember: async (facts) => { writes.push(facts) } })
  t.after(() => peer.dispose())

  await peer.session.submit({ text: 'hello', waitSeconds: 30 })
  await waitFor(() => writes.length === 1, { label: 'the remembered id' })

  assert.equal(writes[0].sessionId, peer.session.snapshot.sessionId)
  assert.equal(writes[0].cwd, FAKE_CWD)
})

test('an id doubao no longer has is dropped from the store', async (t) => {
  let forgotten = 0
  const peer = createPeer({
    recall: async () => ({ sessionId: 'gone-1', cwd: FAKE_CWD }),
    forget: async () => { forgotten += 1 },
  })
  t.after(() => peer.dispose())
  peer.agent.failLoadSessionOn(0)

  await assert.rejects(
    () => peer.session.submit({ text: 'hello', waitSeconds: 10 }),
    /could not reload session gone-1/,
  )
  await waitFor(() => forgotten === 1, { label: 'the stale record to be dropped' })
})

test('a message the parent refuses is reported instead of claimed as delivered', async (t) => {
  const peer = createPeer()
  t.after(() => peer.dispose())
  peer.parent.steer = () => { throw new Error('the parent session is closed') }

  await assert.rejects(
    () => peer.session.handleToolCall('message_parent', { text: '结果在这' }),
    /could not be reached/,
  )
  assert.match(peer.session.snapshot.lastError, /delivery failed/)
})
