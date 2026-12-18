#!/usr/bin/env node
/**
 * Findings and repairs for session logs this plugin must not have written.
 *
 * A `doubao/session` event went into the session log through `Session.append`, and the reader refuses
 * any type outside the host's build-time list unless the event carries `ignorable: true`
 * (`@deepseek-ai/dsh-session-persistence`, `validateStoredEvents`). One such event therefore made the
 * whole session unreadable. The plugin no longer writes anything, and this tool marks what an earlier
 * build left behind, which is what makes those logs readable again.
 *
 * Marking beats deleting: removing one line leaves every later `seq` one short, and the store's
 * contiguity check refuses that too, so a deletion would need a full renumbering of the rest.
 *
 * The artifact is a sequence of independently decodable Zstandard frames whose first frame is exactly
 * the header line (`assertZstdHeaderFrame`). A repaired file keeps that shape: one header frame, then
 * one frame holding every event line.
 *
 * Usage:
 *   node tools/session-log.mjs --check [--home <dsh home>] [--types doubao/session]
 *   node tools/session-log.mjs --fix   [--home <dsh home>] [--types doubao/session] [--no-backup]
 *   node tools/session-log.mjs --fix --file <one log>
 */

import { constants as zlib, zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { copyFileSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Event types this plugin ever wrote into a session log. */
const DEFAULT_TYPES = ['doubao/session']

/** First four bytes of every Zstandard frame, read little-endian (`ZSTD_MAGIC` in the backend). */
const ZSTD_MAGIC = 0xfd2fb528

/**
 * Read the command line.
 * @param {string[]} argv - arguments after the script path.
 * @returns {object} the resolved options.
 * @throws when the invocation cannot mean anything.
 */
function parseArgs (argv) {
  const options = { check: false, fix: false, home: process.env.DSH_HOME, file: undefined, backup: true, types: [...DEFAULT_TYPES] }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    const value = () => {
      const next = argv[index + 1]
      if (next === undefined || next.startsWith('--')) throw new Error(`${arg} needs a value`)
      index += 1
      return next
    }
    if (arg === '--check') options.check = true
    else if (arg === '--fix') options.fix = true
    else if (arg === '--no-backup') options.backup = false
    else if (arg === '--home') options.home = value()
    else if (arg === '--file') options.file = value()
    else if (arg === '--types') options.types = value().split(',').map(type => type.trim()).filter(Boolean)
    else if (arg === '--help' || arg === '-h') options.help = true
    else throw new Error(`unknown argument ${arg}`)
  }
  if (options.help !== true && options.check === false && options.fix === false) {
    throw new Error('pass --check to report, or --fix to repair')
  }
  if (options.help !== true && options.home === undefined && options.file === undefined) {
    throw new Error('set DSH_HOME, or pass --home <dsh home> (the directory holding sessions/)')
  }
  return options
}

/**
 * Every session log under one root.
 * @param {string} root - the sessions directory.
 * @returns {string[]} absolute log paths, sorted.
 */
function findLogs (root) {
  const found = []
  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (/^session\.v\d+\.jsonl\.zstd$/.test(entry.name)) found.push(path)
    }
  }
  walk(root)
  return found.sort()
}

/**
 * Locate the complete Zstandard frames in one artifact, without decompressing them.
 *
 * Copied from the backend's own scanner so a repaired file can be checked against the shape its
 * reader requires: a frame list whose first entry is exactly the header line.
 * @param {Buffer} buffer - the artifact bytes.
 * @returns {{start: number, end: number}[]} frame ranges, in order.
 * @throws when a frame header or block header is malformed.
 */
export function scanFrames (buffer) {
  const frames = []
  let offset = 0
  while (offset < buffer.length) {
    const start = offset
    if (buffer.length - offset < 4) throw new Error(`torn frame header at byte ${offset}`)
    if (buffer.readUInt32LE(offset) !== ZSTD_MAGIC) throw new Error(`invalid frame magic at byte ${offset}`)
    offset += 4
    const descriptor = buffer.readUInt8(offset)
    offset += 1
    if ((descriptor & 24) !== 0) throw new Error(`reserved frame-header bit at byte ${offset - 1}`)
    const contentSizeFlag = descriptor >>> 6
    const singleSegment = (descriptor & 32) !== 0
    const checksum = (descriptor & 4) !== 0
    const dictionaryFlag = descriptor & 3
    const dictionaryBytes = dictionaryFlag === 3 ? 4 : dictionaryFlag
    const contentSizeBytes = contentSizeFlag === 0 ? (singleSegment ? 1 : 0) : (1 << contentSizeFlag)
    offset += (singleSegment ? 0 : 1) + dictionaryBytes + contentSizeBytes
    for (;;) {
      if (buffer.length - offset < 3) throw new Error(`torn block header at byte ${offset}`)
      const blockHeader = buffer.readUIntLE(offset, 3)
      offset += 3
      const lastBlock = (blockHeader & 1) !== 0
      const blockType = (blockHeader >>> 1) & 3
      const blockSize = blockHeader >>> 3
      if (blockType === 3) throw new Error(`reserved block type at byte ${offset - 3}`)
      offset += blockType === 1 ? 1 : blockSize
      if (lastBlock) break
    }
    if (checksum) offset += 4
    if (offset > buffer.length) throw new Error(`torn frame at byte ${start}`)
    frames.push({ start, end: offset })
  }
  return frames
}

/**
 * Decompress every frame of one artifact and join the text.
 *
 * Each frame is decompressed on its own. Handing the whole concatenated sequence to the decoder
 * relies on it draining every frame, and a build that stops after the first one returns the header
 * alone — which reads as "this log has no events", so the repair tool would report a broken log as
 * already clean.
 * @param {Buffer} bytes - the artifact bytes.
 * @returns {string} the decoded text.
 * @throws when a frame header is malformed or a frame cannot be decompressed.
 */
function decodeFrames (bytes) {
  return scanFrames(bytes)
    .map(frame => zstdDecompressSync(bytes.subarray(frame.start, frame.end)).toString('utf8'))
    .join('')
}

/**
 * Split one stored artifact into its header line and its event lines.
 * @param {string} path - the log path.
 * @returns {{header: string, events: string[]}} the parts.
 * @throws when the artifact cannot be decompressed.
 */
export function readLog (path) {
  const bytes = readFileSync(path)
  if (bytes.length < 4 || bytes.readUInt32LE(0) !== ZSTD_MAGIC) throw new Error('not a Zstandard frame sequence')
  const lines = decodeFrames(bytes).split('\n').filter(line => line !== '')
  const [header, ...events] = lines
  if (header === undefined) throw new Error('empty log')
  return { header, events }
}

/**
 * Mark the events that need it.
 * @param {string[]} events - stored event lines.
 * @param {Set<string>} types - event types to mark.
 * @returns {{events: string[], changed: number}} the repaired lines and how many changed.
 * @throws when a line is not a JSON object.
 */
export function markEvents (events, types) {
  let changed = 0
  const repaired = events.map((line) => {
    const event = JSON.parse(line)
    if (!types.has(event.type) || event.ignorable === true) return line
    changed += 1
    return JSON.stringify({ ...event, ignorable: true })
  })
  return { events: repaired, changed }
}

/**
 * Re-encode one log the way the backend reads it: a header frame, then one frame of event lines.
 * @param {string} header - the header line, without its newline.
 * @param {string[]} events - event lines.
 * @returns {Buffer} the artifact.
 */
export function encodeLog (header, events) {
  const frame = (text) => zstdCompressSync(Buffer.from(text, 'utf8'), {
    params: { [zlib.ZSTD_c_checksumFlag]: 1 },
  })
  const headerFrame = frame(`${header}\n`)
  if (events.length === 0) return headerFrame
  return Buffer.concat([headerFrame, frame(`${events.join('\n')}\n`)])
}

/**
 * Replace one file atomically, keeping a copy of the original beside it.
 * @param {string} path - the log.
 * @param {Buffer} bytes - the new contents.
 * @param {boolean} keepBackup - whether to write `<path>.pre-repair.bak` first.
 * @returns {void}
 */
function replaceLog (path, bytes, keepBackup) {
  if (keepBackup) {
    const backup = `${path}.pre-repair.bak`
    try {
      statSync(backup)
    } catch {
      copyFileSync(path, backup)
    }
  }
  const staging = `${path}.${process.pid}.tmp`
  writeFileSync(staging, bytes, { mode: 0o600 })
  renameSync(staging, path)
}

/**
 * Check one log, and repair it when asked.
 * @param {string} path - the log.
 * @param {object} options - resolved command line.
 * @returns {{changed: number, repaired: boolean, error?: string}} what happened.
 */
export function handleLog (path, options) {
  const types = new Set(options.types)
  let parsed
  try {
    parsed = readLog(path)
  } catch (error) {
    return { changed: 0, repaired: false, error: error.message }
  }
  let marked
  try {
    marked = markEvents(parsed.events, types)
  } catch (error) {
    return { changed: 0, repaired: false, error: `unparsable event line: ${error.message}` }
  }
  if (marked.changed === 0) return { changed: 0, repaired: false }
  if (options.fix === false) return { changed: marked.changed, repaired: false }
  const bytes = encodeLog(parsed.header, marked.events)
  // Read the new artifact back before it replaces anything: a frame the reader cannot split, or text
  // that no longer decompresses, would turn a repairable log into a lost one.
  const check = decodeFrames(bytes)
  const expected = [parsed.header, ...marked.events, ''].join('\n')
  if (check !== expected) throw new Error('the re-encoded log does not decompress to the repaired text')
  replaceLog(path, bytes, options.backup)
  return { changed: marked.changed, repaired: true }
}

/**
 * Run the command line.
 * @param {string[]} argv - arguments after the script path.
 * @returns {number} the exit code.
 */
function main (argv) {
  const options = parseArgs(argv)
  if (options.help === true) {
    console.log('usage: node tools/session-log.mjs --check|--fix [--home <dsh home>] [--types a,b] [--file <log>] [--no-backup]')
    return 0
  }

  const logs = options.file === undefined
    ? findLogs(join(options.home, 'sessions'))
    : [options.file]
  const total = { logs: logs.length, marked: 0, repaired: 0, failed: 0 }
  for (const path of logs) {
    const label = options.file === undefined ? relative(options.home, path) : path
    let outcome
    try {
      outcome = handleLog(path, options)
    } catch (error) {
      outcome = { changed: 0, repaired: false, error: error.message }
    }
    if (outcome.error !== undefined) {
      total.failed += 1
      console.log(`ERROR  ${label}  ${outcome.error}`)
      continue
    }
    if (outcome.changed === 0) continue
    total.marked += outcome.changed
    if (outcome.repaired) total.repaired += 1
    console.log(`${outcome.repaired ? 'FIXED' : 'FOUND'}  ${label}  ${outcome.changed} event(s)`)
  }

  console.log(options.fix
    ? `\n${total.logs} log(s) scanned, ${total.marked} event(s) marked, ${total.repaired} file(s) rewritten, ${total.failed} unreadable`
    : `\n${total.logs} log(s) scanned, ${total.marked} event(s) need the marker, ${total.failed} unreadable`)
  if (options.fix) return total.failed === 0 ? 0 : 1
  return total.marked === 0 && total.failed === 0 ? 0 : 1
}

if (process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)))
}
