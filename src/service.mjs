/**
 * The doubao shared service, and the check that keeps one closed conversation from disconnecting the rest.
 *
 * doubao runs the local runtime its ACP children authenticate against in one of two shapes. Left to
 * itself, the first `doubao acp serve` child starts a `doubao.exe --type=service` process of its own,
 * so that service belongs to one conversation's process tree. Closing that conversation reaps the
 * tree, the service goes with it, and every other ACP child still connected ends with exit code 3 and
 * `auth_unavailable`. `doubao --service-start` starts the other shape instead: a detached
 * `--service-daemon` that belongs to no ACP process. This module starts that daemon once per plugin
 * run, before the first ACP child, so a close can only end the conversation it belongs to.
 *
 * It never stops anything. `--service-stop` is deliberately absent: a daemon that answers the status
 * query may be the user's own, and stopping it would disconnect every conversation at once.
 *
 * Every command runs through the host's subprocess seam (`runtime.spawn`, `runtime.timeout`), so the
 * plugin owns no child process directly and a test can answer the service commands without doubao.
 *
 * @module dsh-subagent-doubao/service
 */

/** The status query, run before any ACP child. */
const STATUS_ARG = '--service-status'

/** The command that starts the detached service task. */
const START_ARG = '--service-start'

/**
 * Exit code `--service-start` answers with when a service task is already running. doubao treats a
 * second start as a conflict rather than a success, which is why the caller has to read this code
 * together with the message instead of the code alone.
 */
const CONFLICT_EXIT_CODE = 7

/** Bytes of one command's output kept for parsing and for the diagnostic tail. */
const OUTPUT_CAP = 64 * 1024

/** Characters of that output a failure message quotes. */
const QUOTE_CAP = 600

/**
 * Phrases doubao uses when no service task is running. They are checked before the running phrases,
 * because English puts the running word inside the stopped one ("not running" contains "running").
 */
const STOPPED_PHRASES = ['未开启', '未启动', '未运行', 'not running', 'not started', 'not active', 'stopped']

/** Phrases doubao uses when a service task is running. */
const RUNNING_PHRASES = ['已开启', '已运行', '已启动', '运行中', 'running', 'started']

/** Phrases a repeated `--service-start` answers with, meaning another process started it first. */
const CONFLICT_PHRASES = ['conflict', '已在运行', '已经在运行', 'already running', 'already started']

/**
 * Read the state out of a `--service-status` answer.
 *
 * The answer is localised text, so both the Chinese and the English wording are accepted. Anything
 * else is `unknown` rather than a guess: a status this build cannot read has to fail the check with
 * the text quoted, because treating it as success is what let the closing cascade through unnoticed.
 * @param {string} text - stdout and stderr of the status command, joined.
 * @returns {'running'|'stopped'|'unknown'} the state the text reports.
 */
export function parseServiceState (text) {
  const haystack = typeof text === 'string' ? text.toLowerCase() : ''
  if (haystack === '') return 'unknown'
  // The Chinese phrases carry their own negation, so the order only matters for the English ones.
  if (STOPPED_PHRASES.some(phrase => haystack.includes(phrase.toLowerCase()))) return 'stopped'
  if (RUNNING_PHRASES.some(phrase => haystack.includes(phrase.toLowerCase()))) return 'running'
  return 'unknown'
}

/**
 * Whether a rejected `--service-start` says somebody else already started the service.
 * @param {string} text - stdout and stderr of the start command, joined.
 * @returns {boolean} whether the text names the conflict.
 */
export function saysAlreadyRunning (text) {
  const haystack = typeof text === 'string' ? text.toLowerCase() : ''
  return CONFLICT_PHRASES.some(phrase => haystack.includes(phrase.toLowerCase()))
}

/**
 * The spawn spec one service command needs.
 *
 * Both output streams are requested in collect mode: the command is a short batch query, and its text
 * is the only thing that tells a started service from a stopped one. `stdin` stays closed, because
 * neither command reads input and a child that waits on an open pipe would sit out its whole budget.
 * @param {{exe: string, arg: string, cwd: string, graceMs: number}} options - the invocation.
 * @returns {object} the spec handed to the runtime's `spawn`.
 */
export function serviceSpawnSpec (options) {
  return {
    argv: [options.exe, options.arg],
    cwd: options.cwd,
    stdio: {
      stdin: 'ignore',
      stdout: { maxBytes: OUTPUT_CAP },
      stderr: { maxBytes: OUTPUT_CAP },
    },
    graceMs: options.graceMs,
    env: { NO_COLOR: '1' },
  }
}

/**
 * Read one stream the host collected, or leave it out when this handle does not carry that stream.
 * @param {object} collected - `handle.collected`.
 * @param {'stdout'|'stderr'} name - stream name.
 * @returns {string} its text, which is the retained tail when the stream was truncated.
 */
function readCollected (collected, name) {
  const reader = collected?.[name]
  if (reader === undefined || typeof reader.readFrom !== 'function') return ''
  try {
    const read = reader.readFrom(0)
    return typeof read?.text === 'string' ? read.text : ''
  } catch {
    // A reader that cannot answer leaves the diagnostic shorter, not the command failed.
    return ''
  }
}

/**
 * Make one handle's output readable as text, whether the host collected it or piped it.
 *
 * Collect mode is the host's documented batch shape and is read after settlement. A handle without
 * collected readers — a host that ignored the collect request, or a plain test adapter — is read off
 * its pipes instead, which then have to end before the text is complete.
 * @param {object} handle - the runtime's process handle.
 * @returns {{text: () => string, drained: Promise<void>, drains: boolean}} the reader.
 */
function captureOutput (handle) {
  const collected = handle.collected
  const hasCollected = collected?.stdout !== undefined || collected?.stderr !== undefined
  if (hasCollected) {
    return {
      drains: false,
      drained: Promise.resolve(),
      text: () => joinStreams(readCollected(collected, 'stdout'), readCollected(collected, 'stderr')),
    }
  }
  /** @type {{stdout: string, stderr: string}} the retained tail of each piped stream. */
  const buffers = { stdout: '', stderr: '' }
  /** @type {Promise<void>[]} one settlement per piped stream. */
  const ends = []
  for (const name of ['stdout', 'stderr']) {
    const stream = handle[name]
    if (stream === undefined || stream === null || typeof stream.on !== 'function') continue
    try {
      stream.setEncoding?.('utf8')
    } catch { /* a stream that refuses an encoding still delivers strings */ }
    stream.on('data', (chunk) => {
      buffers[name] = (buffers[name] + String(chunk)).slice(-OUTPUT_CAP)
    })
    stream.on('error', () => {})
    ends.push(new Promise((resolve) => {
      stream.once('end', resolve)
      stream.once('close', resolve)
      stream.once('error', resolve)
    }))
  }
  return {
    drains: ends.length > 0,
    drained: Promise.all(ends).then(() => undefined),
    text: () => joinStreams(buffers.stdout, buffers.stderr),
  }
}

/**
 * Join the two streams of one command into the text a diagnostic quotes.
 * @param {string} stdout - stdout text.
 * @param {string} stderr - stderr text.
 * @returns {string} both, trimmed.
 */
function joinStreams (stdout, stderr) {
  return [stdout, stderr].filter(part => typeof part === 'string' && part !== '').join('\n').trim()
}

/**
 * Flatten output for a one-line diagnostic.
 * @param {string} text - command output.
 * @returns {string} the quoted tail, or an empty string when there is nothing to quote.
 */
function quote (text) {
  // The surrounding sentence supplies its own terminator, so the quoted tail loses its own: the two
  // together would read as "…。."
  const flat = text.replace(/\s+/g, ' ').trim().replace(/[。.!！?？]+$/u, '')
  if (flat === '') return ''
  const tail = flat.length > QUOTE_CAP ? `…${flat.slice(-QUOTE_CAP)}` : flat
  return `: ${tail}`
}

/**
 * The message of anything that was thrown.
 * @param {unknown} error - the failure.
 * @returns {string} its message.
 */
function messageOf (error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Run one service command and report how it ended, with its output.
 *
 * A command that cannot be started, or that outlives its budget, throws: both leave the service in a
 * state nobody has observed, and the caller's next step is a diagnosis rather than a start. A command
 * that ran but exited non-zero is reported, because `--service-start` uses code 7 to say the service
 * was already running — a failure only the caller can tell apart from a real one.
 * @param {object} options - the invocation.
 * @param {{spawn: (spec: object) => object, timeout: (callback: () => void, delay: number) => (() => void)}} options.runtime
 *   process and timer source.
 * @param {string} options.exe - doubao executable.
 * @param {string} options.cwd - working directory for the command.
 * @param {string} options.arg - which service command to run.
 * @param {number} options.timeoutMs - how long the command may take.
 * @param {number} options.graceMs - teardown grace once it has to be stopped.
 * @returns {Promise<{code: number|null, signal: string|null, text: string}>} exit facts and output.
 */
async function runServiceCommand (options) {
  const label = `doubao ${options.arg}`
  const spec = serviceSpawnSpec({
    exe: options.exe,
    arg: options.arg,
    cwd: options.cwd,
    graceMs: options.graceMs,
  })
  let handle
  try {
    handle = options.runtime.spawn(spec)
  } catch (error) {
    throw new Error(`${label} could not be run: ${messageOf(error)}`)
  }
  if (handle === undefined || handle === null || typeof handle !== 'object') {
    throw new Error(`${label} could not be run: the subprocess service returned no process handle`)
  }
  // Attached before the first await: a piped stream delivers its data whether or not anybody is
  // waiting on the exit, and the listener has to be in place when the first chunk arrives.
  const output = captureOutput(handle)
  const exited = (async () => {
    const outcome = await handle.done
    // A piped stream can still be delivering after the process exited, so its text is only complete
    // once the stream ends. A collected stream is readable as soon as the handle settles.
    if (output.drains) await output.drained
    return outcome
  })().then(
    (outcome) => ({ outcome }),
    (error) => ({ error }),
  )
  let cancelTimer
  const expired = new Promise((resolve) => {
    cancelTimer = options.runtime.timeout(() => resolve('timeout'), options.timeoutMs)
  })
  const settled = await Promise.race([exited, expired])
  cancelTimer?.()
  if (settled === 'timeout') {
    // The budget is the only thing keeping a wedged CLI from holding every start of this run, so the
    // command is reaped here rather than left for the next one.
    try {
      handle.terminate()
    } catch { /* already gone */ }
    throw new Error(`${label} timed out after ${options.timeoutMs} ms`)
  }
  const text = output.text()
  if (settled.error !== undefined) throw new Error(`${label} could not be run: ${messageOf(settled.error)}`)
  return {
    code: settled.outcome?.exitCode ?? null,
    signal: settled.outcome?.signal ?? null,
    text,
  }
}

/**
 * Build the shared-service supervisor one plugin run uses.
 *
 * The first caller runs the check. Callers that arrive while it is running await that same attempt,
 * and a run that has already seen the service up is not asked again — so opening four conversations
 * at once costs one status query plus, at most, one start. A failed check is never remembered as a
 * success: the next caller tries again, which is what makes a retried start recover a service that
 * was stopped while the plugin was loaded.
 * @param {object} options - wiring.
 * @param {object} options.config - resolved plugin configuration: `serviceCheck`,
 *   `serviceStatusTimeoutMs`, `serviceStartTimeoutMs`, `doubaoExe`, `cwd`, `disposeGraceMs`.
 * @param {{spawn: (spec: object) => object, timeout: (callback: () => void, delay: number) => (() => void)}} options.runtime
 *   host subprocess and timer seam.
 * @param {(message: string) => void} [options.onLog] - diagnostic sink.
 * @returns {{ensure: () => Promise<{checked: boolean, started: boolean, cached: boolean}>,
 *   invalidate: () => void}} the supervisor. `started` says the check that produced the answer
 *   started the service, and `cached` says the answer came from an earlier completed check. Callers
 *   that share an in-flight check all receive that check's own answer, so `cached` is false for them.
 */
export function createServiceSupervisor (options) {
  const { config, runtime } = options
  const onLog = options.onLog
  /** The check every concurrent caller shares while it runs. */
  let inFlight
  /** Whether this plugin run has already seen the service up. */
  let verified = false

  const timeoutFor = (value, fallback) => (Number.isFinite(value) && value > 0 ? value : fallback)
  const cwd = config.cwd ?? process.cwd()
  const exe = config.doubaoExe
  const graceMs = Number.isFinite(config.disposeGraceMs) ? config.disposeGraceMs : 3000

  /**
   * Fail the check with the command's own words and the two ways forward.
   * @param {string} detail - what the command did.
   * @returns {Error} the error to hand the start.
   */
  const checkError = (detail) => new Error(
    `doubao shared service check failed: ${detail}. `
    + 'No ACP child was started, because a child that becomes the service host takes the other '
    + 'conversations down when it is closed. '
    + 'Run `doubao --service-status` in a terminal to see doubao\'s own answer, '
    + 'or set serviceCheck: false to start ACP children without this check',
  )

  /**
   * Run the status query and read the state out of it.
   *
   * A query that exited non-zero, or that answered something this build cannot read, fails the check
   * rather than becoming a guess: the question is whether the detached daemon is up, and only the CLI
   * can answer it.
   * @param {string} suffix - where in the sequence this query ran, for the failure text.
   * @returns {Promise<{state: 'running'|'stopped', text: string}>} the state and the answer it came from.
   */
  const readState = async (suffix) => {
    const status = await runServiceCommand({
      runtime,
      exe,
      cwd,
      arg: STATUS_ARG,
      timeoutMs: timeoutFor(config.serviceStatusTimeoutMs, 10_000),
      graceMs,
    })
    if (status.code !== 0) {
      throw new Error(`doubao ${STATUS_ARG}${suffix} exited with code ${status.code}${quote(status.text)}`)
    }
    const state = parseServiceState(status.text)
    if (state === 'unknown') {
      throw new Error(`doubao ${STATUS_ARG}${suffix} printed no service state this build recognises${quote(status.text)}`)
    }
    return { state, text: status.text }
  }

  /**
   * Ask the CLI for the service state, start the detached service when it is not up, then ask again.
   *
   * The second query is what makes the answer trustworthy. `--service-start` answers exit 0 or exit 7
   * with `conflict` for two different shapes: the detached daemon came up, or the service is up but
   * hosted by an ACP child process. In the second shape `--service-status` keeps answering "no service
   * task", because what runs is not the task that query reads. Only the re-check tells the two apart,
   * and only the first shape survives a session close.
   * @returns {Promise<boolean>} whether this attempt started the service.
   */
  const probe = async () => {
    const first = await readState('')
    if (first.state === 'running') {
      onLog?.('doubao-peer: the doubao shared service is running')
      return false
    }
    const start = await runServiceCommand({
      runtime,
      exe,
      cwd,
      arg: START_ARG,
      timeoutMs: timeoutFor(config.serviceStartTimeoutMs, 30_000),
      graceMs,
    })
    const startedByUs = start.code === 0
    const conflict = start.code === CONFLICT_EXIT_CODE && saysAlreadyRunning(start.text)
    if (!startedByUs && !conflict) {
      throw new Error(`doubao ${START_ARG} exited with code ${start.code}${quote(start.text)}`)
    }
    const again = await readState(` after ${START_ARG}`)
    if (again.state === 'running') {
      onLog?.(startedByUs
        ? 'doubao-peer: started the detached doubao shared service'
        : 'doubao-peer: the doubao shared service was already running when it was started')
      return startedByUs
    }
    // Exit 0 with a still-stopped status says the same thing as the conflict: the only service that
    // is up belongs to an ACP child process. That is the shape this check exists to keep out of, so it
    // fails here instead of starting a child that would keep the shape in place.
    throw new Error(
      `doubao ${START_ARG} reported success${startedByUs ? '' : ` (exit ${CONFLICT_EXIT_CODE} conflict)`}, `
      + `but doubao ${STATUS_ARG} after it still reports no running service${quote(again.text)}; `
      + 'the service in use is hosted by an ACP child process rather than the detached daemon, '
      + 'and closing that session disconnects every other conversation',
    )
  }

  /**
   * Run the check once, converting whatever went wrong into one diagnosable error.
   * @returns {Promise<boolean>} whether this check started the service.
   */
  const runCheck = async () => {
    try {
      return await probe()
    } catch (error) {
      throw checkError(messageOf(error))
    }
  }

  /**
   * Ensure the shared service is running before an ACP child starts.
   * @returns {Promise<{checked: boolean, started: boolean, cached: boolean}>} the answer.
   */
  const ensure = () => {
    if (config.serviceCheck === false) return Promise.resolve({ checked: false, started: false, cached: false })
    if (verified) return Promise.resolve({ checked: true, started: false, cached: true })
    if (inFlight !== undefined) return inFlight
    const attempt = runCheck().then((started) => {
      verified = true
      return { checked: true, started, cached: false }
    })
    inFlight = attempt
    // Cleared on both endings, never cached as a success: a service that could not be reached once
    // may answer the next call, and a start retried after a disconnect needs the chance to start it.
    const settle = () => {
      if (inFlight === attempt) inFlight = undefined
    }
    attempt.then(settle, settle)
    return attempt
  }

  /**
   * Forget that the service was seen up, so the next check asks the CLI again.
   *
   * The plugin calls this while retrying a start that lost the service: the cached answer came from
   * before that disconnect, and a daemon that has since stopped can only be restarted by asking.
   * @returns {void}
   */
  const invalidate = () => {
    verified = false
  }

  return { ensure, invalidate }
}
