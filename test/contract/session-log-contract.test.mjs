// The one rule this plugin must never break: it does not write into the session log.
//
// `Session.append(type, data)` accepts any type name and cannot mark the event `ignorable`, while the
// reader (`dsh-session-persistence`, `validateStoredEvents`) refuses any type outside the host's
// build-time list unless it carries that marker. One out-of-tree event therefore made a whole session
// unreadable — history, resume and fork all failed on open — so the pointer moved into the plugin's
// storage domain and the log became read-only from this side.
//
// A source-level guard is the cheap way to keep that property: a future feature that wants to record
// something in the log has to change this file too, which is where the reason and the alternative are
// written down.

import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import test from 'node:test'
import * as projection from '../../src/projection.mjs'

/**
 * Read every module of one directory, as text.
 * @param {string} prefix - path prefix to report, e.g. `src/`.
 * @returns {[string, string][]} file name and contents, in name order.
 */
function sources (prefix) {
  const dir = new URL(`../../${prefix}`, import.meta.url)
  return readdirSync(dir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.mjs'))
    .sort((left, right) => left.name.localeCompare(right.name))
    .map(entry => [`${prefix}${entry.name}`, readFileSync(new URL(entry.name, dir), 'utf8')])
}

const ALL = [...sources('src/'), ...sources('mcp/')]

test('no module appends to a session log', () => {
  for (const [path, text] of ALL) {
    assert.doesNotMatch(
      text,
      /Session\.append\s*\(|\bsession\.append\s*\(/,
      `${path} writes a session event; use the storage domain instead`,
    )
  }
})

test('no module reaches for the plugin-record API', () => {
  // `appendPluginRecord` is the only way to get `ignorable: true` into a log, and its contract reserves
  // it for in-repo experimental packages. The pointer does not need the log, so neither does this.
  for (const [path, text] of ALL) {
    assert.doesNotMatch(text, /appendPluginRecord/, `${path} imports an API reserved for in-repo code`)
  }
})

test('the projection exposes no write path', () => {
  assert.equal(projection.writePointer, undefined)
  assert.equal(projection.clearPointer, undefined)
  assert.equal(typeof projection.doubaoSessionProjection.apply, 'function', 'the read half stays')
})
