// The repair for logs written by an earlier build, exercised on a real artifact.
//
// A `doubao/session` event without `ignorable: true` makes the whole session unreadable. Marking it is
// the repair, and the rewrite has a shape to honour: the artifact is a frame sequence whose first frame
// is exactly the header line. A repair that decompresses correctly but loses that boundary would trade
// one unreadable log for another, so this test checks the bytes rather than the text.

import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zstdDecompressSync } from 'node:zlib'
import test from 'node:test'
import { encodeLog, handleLog, markEvents, readLog, scanFrames } from '../../tools/session-log.mjs'

/** One stored session, as an earlier build left it: two pointers with no marker. */
const HEADER = JSON.stringify({ type: 'session', version: 4, id: 'session-test', createdAt: 1, cwd: 'D:\\work' })
const EVENTS = [
  JSON.stringify({ type: 'user/message', seq: 0, time: 2, data: { message: { role: 'user', content: [] } } }),
  JSON.stringify({
    type: 'doubao/session',
    seq: 1,
    time: 3,
    data: { key: 'session-test:default', sessionId: 'conversation-1', owner: 'session-test', savedAt: 3 },
  }),
  JSON.stringify({ type: 'turn/start', seq: 2, time: 4, data: {} }),
]

/**
 * Write one broken log into a fresh directory.
 * @returns {{dir: string, path: string}} where it landed.
 */
function brokenLog () {
  const dir = mkdtempSync(join(tmpdir(), 'doubao-log-'))
  const path = join(dir, 'session.v4.jsonl.zstd')
  writeFileSync(path, encodeLog(HEADER, EVENTS))
  return { dir, path }
}

test('a marked pointer keeps the frame shape the reader requires', async (t) => {
  const { dir, path } = brokenLog()
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  const outcome = handleLog(path, { fix: true, backup: true, types: ['doubao/session'] })
  assert.deepEqual(outcome, { changed: 1, repaired: true })

  const bytes = readFileSync(path)
  const frames = scanFrames(bytes)
  assert.ok(frames.length >= 2, 'the header keeps a frame of its own')
  const headerText = zstdDecompressSync(bytes.subarray(frames[0].start, frames[0].end)).toString('utf8')
  assert.equal(headerText, `${HEADER}\n`, 'the first frame is exactly one header line')

  const rest = Buffer.concat(frames.slice(1).map(frame => bytes.subarray(frame.start, frame.end)))
  const body = zstdDecompressSync(rest).toString('utf8')
  const lines = body.split('\n').filter(line => line !== '')
  assert.equal(lines.length, EVENTS.length, 'no event was dropped or added')
  assert.equal(lines[0], EVENTS[0], 'an event outside the plugin is left byte-identical')
  assert.equal(lines[2], EVENTS[2], 'and so is a later one')
  const patched = JSON.parse(lines[1])
  assert.equal(patched.ignorable, true)
  assert.equal(patched.seq, 1, 'the sequence number is what the store checks, so it does not move')
  assert.deepEqual(patched.data, JSON.parse(EVENTS[1]).data, 'the payload is untouched')
})

test('a repaired log reads back as the same conversation, and a second run changes nothing', async (t) => {
  const { dir, path } = brokenLog()
  t.after(() => rmSync(dir, { recursive: true, force: true }))

  handleLog(path, { fix: true, backup: true, types: ['doubao/session'] })
  const read = readLog(path)
  assert.equal(read.header, HEADER)
  assert.equal(read.events.length, EVENTS.length)

  assert.deepEqual(handleLog(path, { fix: true, backup: true, types: ['doubao/session'] }), { changed: 0, repaired: false })
  assert.deepEqual(handleLog(path, { fix: false, types: ['doubao/session'] }), { changed: 0, repaired: false })
})

test('a check reports the log and leaves it alone', async (t) => {
  const { dir, path } = brokenLog()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const before = readFileSync(path)

  const outcome = handleLog(path, { fix: false, backup: true, types: ['doubao/session'] })
  assert.deepEqual(outcome, { changed: 1, repaired: false })
  assert.deepEqual(readFileSync(path), before, 'a check never rewrites the artifact')
})

test('the original is kept beside the repaired file', async (t) => {
  const { dir, path } = brokenLog()
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const before = readFileSync(path)

  handleLog(path, { fix: true, backup: true, types: ['doubao/session'] })
  assert.deepEqual(readFileSync(`${path}.pre-repair.bak`), before)
})

test('a second identical pointer line is marked too, and an unrelated type is not', () => {
  const twice = [
    JSON.stringify({ type: 'doubao/session', seq: 1, time: 1, data: { key: 'k', sessionId: 'a', owner: 'o', savedAt: 1 } }),
    JSON.stringify({ type: 'doubao/session', seq: 2, time: 2, data: { key: 'k', sessionId: 'b', owner: 'o', savedAt: 2 } }),
  ]
  const marked = markEvents(twice, new Set(['doubao/session']))
  assert.equal(marked.changed, 2)
  assert.equal(marked.events.filter(line => JSON.parse(line).ignorable === true).length, 2)

  const untouched = markEvents([EVENTS[0]], new Set(['doubao/session']))
  assert.equal(untouched.changed, 0)
  assert.equal(untouched.events[0], EVENTS[0])
})
