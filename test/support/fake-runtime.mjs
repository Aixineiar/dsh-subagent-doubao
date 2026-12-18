// The process and timer seam `PeerSession` expects, backed by the fake ACP agent.
//
// `PeerSession` reaches outside itself through exactly two functions: `runtime.spawn(spec)` for the
// child and `runtime.timeout(callback, delay)` for every delay and deadline it or `AcpClient` arms.
// Inside DSH those are `ctx.subprocess.spawn` and `ctx.timer.timeout`; here they are a fake child and
// node's own timers.
//
// The same seam also carries the shared-service commands (`doubao --service-status` and
// `--service-start`), which the plugin's supervisor runs before any ACP child. Those commands do not
// speak ACP, so this runtime answers them itself and records them apart from the ACP children: a test
// can then assert both what the service answered and where in the spawn order it happened.
//
// `timeScale` compresses every delay by that factor while `delays` keeps the numbers the code
// actually asked for. A backoff assertion can then check 250, 500, 1000, 2000, 4000 without spending
// 7.75 s, and the sequence is still the one the plugin would use in production. Keep it above zero:
// the handshake and session guards go through the same seam, and a zero-delay guard would fire
// before the fake agent had answered.
//
// Cropped against the host seam (`@deepseek-ai/dsh-subprocess/src/types.ts`), for the handle
// `spawn` returns (the concrete fake handle is built in `fake-acp.mjs` and below):
//
//   - The host `SubprocessHandle` (types.ts:169) makes `stdin` / `stdout` / `stderr` optional
//     (`Writable | undefined`, `Readable | undefined`, types.ts:170-175) and may carry `control`
//     and `collected` (types.ts:177,179). The ACP fake always owns three `PassThrough` streams and
//     omits `control` / `collected`; a service command owns `collected` readers and no streams,
//     which is the host shape a batch command with collect-mode stdio produces.
//   - Host `waitForExit(signal?: AbortSignal): Promise<boolean>` (types.ts:195) honours the abort
//     signal; the fakes accept the same optional parameter but ignore it and resolve the existing
//     exit promise, so a test never exercises signal-driven early exit.
//   - `timeout` here is `node:timers`; in DSH the same deadline arms the host `ctx.timer.timeout`.

/** The two commands of the shared-service seam. */
const SERVICE_ARGS = ['--service-status', '--service-start']

/** Which plan row answers each command. */
const PLAN_ROWS = { '--service-status': 'status', '--service-start': 'start' }

/** What a status query answers on a machine where no service task was started. */
const STOPPED_STATUS = '服务任务状态：未开启\n没有通过 --service-start 启动的服务任务。\n'

/** What the same query answers once a detached service task is up. */
const RUNNING_STATUS = '服务任务状态：已开启（运行中）\n服务任务进程号：4321\n'

/** What a first-class start answers when it worked. */
const STARTED = '服务任务已启动。\n服务任务进程号：4321\n'

/**
 * The plan every service command follows until a test replaces it.
 *
 * The default plan is one whole first check on a machine that has no detached service: the first
 * status query reports nothing running, `--service-start` works, and the query after it reports the
 * task up. A test that says nothing about the service therefore exercises the whole sequence,
 * re-check included, which is the shape the plugin has to accept.
 * @returns {{status: object[], start: object}} the plan.
 */
function defaultServicePlan () {
  return {
    status: [
      { code: 0, stdout: STOPPED_STATUS, stderr: '' },
      { code: 0, stdout: RUNNING_STATUS, stderr: '' },
    ],
    start: { code: 0, stdout: STARTED, stderr: '' },
  }
}

/**
 * Which service command a spec asks for.
 * @param {object} spec - a spawn spec.
 * @returns {'--service-status'|'--service-start'|undefined} the command, when the spec is one.
 */
export function serviceCommandOf (spec) {
  const argv = spec?.argv
  if (!Array.isArray(argv)) return undefined
  return SERVICE_ARGS.find(arg => argv.includes(arg))
}

/**
 * Build the handle one service command answers with.
 *
 * The answer is a collected batch result rather than a live stream: the host service documents
 * `handle.collected` as readable after settlement, which is the shape the supervisor reads. A plan
 * with `hang: true` never settles by itself, so a test can hold a command until its budget expires;
 * `terminate` then releases it the way a reaped child would.
 * @param {object} plan - `code`, `stdout`, `stderr`, `delayMs`, `hang`.
 * @returns {object} the process handle.
 */
export function fakeServiceChild (plan) {
  const buffers = { stdout: plan.stdout ?? '', stderr: plan.stderr ?? '' }
  let settle
  let settled = false
  const done = new Promise((resolve) => { settle = resolve })
  const finish = (outcome) => {
    if (settled) return
    settled = true
    settle(outcome)
  }
  const reader = (name) => ({
    readFrom: (fromByte = 0) => ({
      text: fromByte === 0 ? buffers[name] : '',
      nextOffset: buffers[name].length,
      lossy: false,
    }),
  })
  const handle = {
    stdin: undefined,
    stdout: undefined,
    stderr: undefined,
    collected: { stdout: reader('stdout'), stderr: reader('stderr') },
    done,
    /** Whether the plugin reaped this command instead of waiting it out. */
    terminated: false,
    terminate () {
      handle.terminated = true
      finish({ exitCode: null, signal: 'SIGTERM' })
    },
    waitForExit: () => done.then(() => true, () => true),
  }
  if (plan.hang !== true) {
    setTimeout(() => finish({ exitCode: plan.code ?? 0, signal: null }), plan.delayMs ?? 0)
  }
  return handle
}

/**
 * Build the runtime.
 * @param {import('./fake-acp.mjs').FakeAcpAgent} agent - the fake agent that owns the ACP children.
 * @param {{timeScale?: number, service?: {status?: object|object[], start?: object|object[]}}} [options]
 *   acceleration factor for delays, and the plans the service commands answer with. A plan list is
 *   consumed in order, one entry per run, and its last entry answers every later run.
 * @returns {{spawn: (spec: object) => object, timeout: (callback: () => void, delay: number) => (() => void),
 *   delays: number[], calls: object[], serviceCommands: {runs: object[], plan: object},
 *   clear: () => void}} the runtime, plus what it recorded.
 */
export function createFakeRuntime (agent, options = {}) {
  const timeScale = options.timeScale ?? 1
  /** @type {number[]} every delay handed to `timeout`, in the order it was asked for. */
  const delays = []
  const timers = new Set()
  /** @type {object[]} every spawn in order: `{kind: 'service'|'acp', arg}`. */
  const calls = []
  /** @type {object[]} one entry per service command run, in order. */
  const runs = []
  const plan = { ...defaultServicePlan(), ...options.service }
  /** @type {{status: number, start: number}} how many entries of each plan list were used. */
  const planCursor = { status: 0, start: 0 }

  /**
   * Take the next plan entry for one command.
   * @param {'--service-status'|'--service-start'} command - the command about to run.
   * @returns {object} the plan entry to answer with.
   */
  const nextPlan = (command) => {
    const row = PLAN_ROWS[command]
    const entry = plan[row]
    if (!Array.isArray(entry)) return entry
    const index = Math.min(planCursor[row], entry.length - 1)
    planCursor[row] += 1
    return entry[index]
  }

  return {
    delays,
    calls,
    serviceCommands: { runs, plan },
    spawn (spec) {
      const command = serviceCommandOf(spec)
      if (command !== undefined) {
        calls.push({ kind: 'service', arg: command, spec })
        const handle = fakeServiceChild(nextPlan(command))
        runs.push({ arg: command, spec, handle })
        return handle
      }
      calls.push({ kind: 'acp', argv: spec?.argv })
      return agent.spawn(spec)
    },
    timeout (callback, delay) {
      delays.push(delay)
      const timer = setTimeout(() => {
        timers.delete(timer)
        callback()
      }, Math.max(0, delay * timeScale))
      timers.add(timer)
      return () => {
        timers.delete(timer)
        clearTimeout(timer)
      }
    },
    /** Cancel every timer still armed, so a failed assertion cannot leave one holding the runner. */
    clear () {
      for (const timer of timers) clearTimeout(timer)
      timers.clear()
    },
  }
}
