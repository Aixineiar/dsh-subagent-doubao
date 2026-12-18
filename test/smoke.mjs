// End-to-end smoke test for doubao-peer, without DSH in the loop.
//
// Drives the real doubao CLI through the same modules the plugin uses, with a stand-in parent
// agent, and checks the behaviour the design depends on. Run it after changing anything in src/ or
// mcp/:
//
//   node test/smoke.mjs
//
// It needs the doubao CLI installed and takes about two minutes.
//
// Two groups of checks, deliberately kept apart:
//
//   - Protocol facts are decidable from the code — the spec handed to the subprocess service, the
//     shape and delivery of a settlement, whether a session id survives a call, what `message_parent`
//     returns early, whether `newSession` moves the id, whether the bridge is healthy. A miss fails
//     the run.
//   - Model wording depends on which model answered and how it phrased things — whether the reply
//     contains "51", whether it calls itself a DSH subagent. A miss prints WARN and is counted on its
//     own, so a chatty model cannot disguise a broken plugin and a terse one cannot fake a working
//     one.
//
// The environment is not baked in: the executable comes from DOUBAO_EXE or from the plugin's own
// configuration default, the model from DOUBAO_TEST_MODEL, and the working directory is a fresh
// directory under the system temp tree that is removed again however the run ends.

import { mkdirSync, rmSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Config, mcpEnv } from '../src/index.mjs'
import { acpSpawnSpec } from '../src/acp.mjs'
import { Bridge, createPipePath } from '../src/bridge.mjs'
import { CHARTER_VERSION } from '../src/charter.mjs'
import { PeerSession } from '../src/peer-session.mjs'
import { foldPointerEvents, pointerFor } from '../src/projection.mjs'
import { DOUBAO_SESSION_EVENT } from '../src/native.mjs'
import { createDoubaoProvider } from '../src/provider.mjs'
import { sessionKey } from '../src/tools.mjs'
import { nodeRuntime } from './runtime.mjs'

// This file is an end-to-end run, not a unit test: it starts the real doubao CLI at full permission.
// Node's test runner picks up everything under `test/`, so a bare `node --test` would run it by
// accident; refuse instead, and keep the cost of that mistake at zero.
if (process.env.NODE_TEST_CONTEXT !== undefined) {
  console.error('test/smoke.mjs starts the real doubao CLI; run it directly with `node test/smoke.mjs`')
  process.exit(0)
}

// doubao writes whatever it writes into its working directory, so it gets a throwaway one outside
// the repository instead of a `test/workdir` that ships with the package.
const WORKDIR = join(tmpdir(), `dsh-doubao-smoke-${randomUUID()}`)
mkdirSync(WORKDIR, { recursive: true })

// `Config({})` fills in every default the plugin would use, `doubaoExe` and `mcpShimPath` included,
// so this run follows the shipped configuration instead of a path that only exists on one machine.
const DEFAULTS = Config({})
const DOUBAO_EXE = process.env.DOUBAO_EXE ?? DEFAULTS.doubaoExe
const TEST_MODEL = process.env.DOUBAO_TEST_MODEL ?? 'person-glm-5-4'

const config = {
  ...DEFAULTS,
  doubaoExe: DOUBAO_EXE,
  args: ['-y'],
  cwd: WORKDIR,
  waitSeconds: 180,
  askTimeoutSeconds: 120,
  disposeGraceMs: 3000,
}

const results = []
const observations = []
const deliveries = []

/**
 * Record a protocol fact. A miss fails the run.
 * @param {string} name - what was checked.
 * @param {boolean} ok - whether it held.
 * @param {string} [detail] - what was seen instead.
 * @returns {void}
 */
const record = (name, ok, detail) => {
  results.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

/**
 * Record a wording-dependent observation. A miss is printed and counted, never failed.
 * @param {string} name - what was checked.
 * @param {boolean} ok - whether it held.
 * @param {string} [detail] - what was seen instead.
 * @returns {void}
 */
const observe = (name, ok, detail) => {
  observations.push({ name, ok })
  console.log(`${ok ? 'PASS' : 'WARN'}  ${name}${detail === undefined ? '' : ` — ${detail}`}`)
}

const textOf = (message) => message.content.map(block => block.text ?? '').join('\n')

const parent = {
  id: 'smoke-parent',
  status: 'idle',
  steer (message) { deliveries.push({ how: 'steer', text: textOf(message), message }) },
  followup (message) { deliveries.push({ how: 'followup', text: textOf(message), message }) },
  inject (message) { deliveries.push({ how: 'inject', text: textOf(message), message }) },
}

console.log(`doubao: ${config.doubaoExe}`)
console.log(`model: ${TEST_MODEL}`)
console.log(`workdir: ${WORKDIR}`)

/** @type {PeerSession|undefined} */
let session
/** @type {Bridge|undefined} */
let bridge
/** @type {Promise<boolean>|undefined} the peer process, once the crash check has killed it. */
let peerExit

try {
  // 0. The spec handed to the host's subprocess service carries the whole invocation.
  const spec = acpSpawnSpec({ exe: config.doubaoExe, args: config.args, cwd: WORKDIR, graceMs: 3000 })
  record('spawn spec names the doubao binary', spec.argv[0] === config.doubaoExe, spec.argv[0])
  record('spawn spec keeps the acp subcommand', spec.argv.slice(1).join(' ') === 'acp serve -y', spec.argv.slice(1).join(' '))
  record(
    'spawn spec pipes all three streams',
    ['stdin', 'stdout', 'stderr'].every(stream => spec.stdio?.[stream] === 'pipe'),
    JSON.stringify(spec.stdio),
  )
  record('spawn spec carries a positive teardown grace', Number.isFinite(spec.graceMs) && spec.graceMs > 0, String(spec.graceMs))

  const key = sessionKey(parent, 'default')
  const pipePath = createPipePath()
  bridge = new Bridge({
    pipePath,
    resolveSession: (candidate) => (candidate === key ? session : undefined),
    onLog: (text) => console.log(`[bridge] ${text}`),
  })
  await bridge.listen()

  const token = bridge.token
  session = new PeerSession({
    key,
    name: 'default',
    parent,
    parentName: 'lead',
    config,
    runtime: nodeRuntime(),
    mcpServers: () => [{
      name: 'dsh-doubao-bridge',
      command: process.env.DOUBAO_MCP_NODE ?? process.execPath,
      args: [config.mcpShimPath, pipePath, token, key],
      env: mcpEnv(),
    }],
    onStderr: (line) => { if (process.env.DOUBAO_DEBUG === '1') console.log(`[doubao] ${line}`) },
  })

  const ask = async (request) => session.submit({ cwd: WORKDIR, ...request })

  // Wait until the peer stops working, so deliveries that land after a turn are observable.
  const waitIdle = async (budgetMs = 90000) => {
    const startedAt = Date.now()
    while (Date.now() - startedAt < budgetMs) {
      const { state } = session.snapshot
      if (state !== 'running' && state !== 'asking' && state !== 'new') return true
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
    return false
  }

  // 1. The first turn carries the charter: the spec says doubao must be told it is a DSH subagent.
  const first = await ask({ text: '用一句话说明你是谁、受谁驱动、工作目录在哪。' })
  record('first turn returns text', first.kind === 'finished' && (first.text ?? '').length > 0, first.kind)
  const firstSessionId = first.sessionId
  observe('charter reached doubao', /DSH|子代理|subagent/i.test(first.text ?? ''), (first.text ?? '').slice(0, 60))

  // 2. Session memory survives across calls, and the call reports the same remote session.
  await ask({ text: '记住数字 51，只回复"好"。' })
  const recall = await ask({ text: '刚才让你记住的数字是几？只回答数字。' })
  record('session id is stable', recall.sessionId === firstSessionId, recall.sessionId)
  observe('same session keeps context', (recall.text ?? '').includes('51'), recall.text)

  // 3. message_parent returns through the blocked call instead of a steered message.
  const before = deliveries.length
  const pinged = await ask({ text: '调用 message_parent，text 填 "smoke-ping"，然后结束本轮，最后一句写 smoke-closing。' })
  record('message_parent returns early', pinged.kind === 'message' && pinged.text === 'smoke-ping', `${pinged.kind}:${pinged.text}`)
  record('no duplicate steer while waiting', deliveries.length === before, `${deliveries.length - before} steers`)

  // 3b. The reverse channel doubao's MCP helper uses is up, and exactly one shim authenticated.
  record('bridge is listening', bridge.listening === true, String(bridge.listening))
  record('one shim completed the token handshake', bridge.connections === 1, String(bridge.connections))
  record('bridge recorded no failure', bridge.lastError === null, String(bridge.lastError))

  // 3c. That same turn still owes the parent its ending, even though the waiter is spent.
  record('peer reaches idle after an early return', await waitIdle(), session.snapshot.state)
  const closing = deliveries.slice(before)
  record('a settlement still arrives after an early return', closing.length === 1, `${closing.length} deliveries`)
  record(
    'the settlement is a completion notice',
    /Background subagent doubao finished/.test(closing[0]?.text ?? ''),
    (closing[0]?.text ?? '').slice(0, 80),
  )
  // The last thing that turn did was message the parent, so its closing line is the receipt for that
  // message. Passing the receipt on would present it as the conclusion.
  observe(
    'a receipt written after message_parent is not passed on as the answer',
    /closing message is omitted/.test(closing[0]?.text ?? ''),
    (closing[0]?.text ?? '').slice(-80),
  )
  record(
    'settlement notice carries the native source kind',
    closing[0]?.message?.source?.kind === 'subagent-settled',
    String(closing[0]?.message?.source?.kind),
  )
  record(
    'settlement notice reports how the turn ended',
    closing[0]?.message?.source?.stopReason === 'completed',
    String(closing[0]?.message?.source?.stopReason),
  )
  record('settlement notice is queued as its own turn', closing[0]?.how === 'followup', String(closing[0]?.how))
  record('delivered message arrives frozen', Object.isFrozen(closing[0]?.message ?? {}), String(Object.isFrozen(closing[0]?.message)))

  // 4. ask_parent blocks doubao, and the next call answers it inside the same turn.
  const asked = await ask({ text: '调用 ask_parent，question 填 "请给一个数字"，然后复述我给的数字。' })
  record('ask_parent surfaces a question', asked.kind === 'asked', asked.kind)
  const answered = await ask({ text: '88' })
  record('answer resumes the turn', answered.kind === 'finished', `${answered.kind}:${(answered.text ?? '').slice(0, 40)}`)
  observe('the answer is repeated back', (answered.text ?? '').includes('88'), answered.text)

  // 5. newSession drops the conversation.
  const fresh = await ask({ text: '刚才让你记住的数字是多少？不知道就回答"不知道"。', newSession: true })
  record('newSession gets a new id', fresh.sessionId !== firstSessionId, fresh.sessionId)
  record('newSession is not reported as a crash', session.snapshot.lastError === null, String(session.snapshot.lastError))
  observe('newSession forgets', !(fresh.text ?? '').includes('51'), fresh.text)

  // 6. A model can be chosen per call and is reported afterwards. A model id this doubao does not
  // offer is an environment fact, not a plugin failure, so it is reported rather than thrown.
  try {
    const switched = await ask({ text: '只回答"ok"。', model: TEST_MODEL })
    record('model switch accepted', switched.kind === 'finished', switched.kind)
    record('status reports the model', session.snapshot.model === TEST_MODEL, String(session.snapshot.model))
  } catch (error) {
    record('model switch accepted', false, error.message)
  }

  // 7. A message sent while a turn is running is queued, and doubao can read it itself.
  const slowTurn = session.submit({
    cwd: WORKDIR,
    text: '从 1 数到 40，每数 10 个调用一次 check_messages。收到新消息就把消息内容原样写进你的结语。',
    waitSeconds: 240,
  })
  const runningDeadline = Date.now() + 20000
  while (session.snapshot.state !== 'running' && Date.now() < runningDeadline) {
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  observe('a turn is on the wire before the second message', session.snapshot.state === 'running', session.snapshot.state)
  const midTurn = await session.submit({ cwd: WORKDIR, text: '暗号是 PINEAPPLE。', mode: 'send', interrupt: false })
  record('a message sent mid-turn is accepted', midTurn.kind === 'accepted', `${midTurn.kind}`)
  observe('and reported as queued rather than delivered', midTurn.queued === true, String(midTurn.queued))
  const slowOutcome = await slowTurn
  observe(
    'doubao read the mid-turn message through check_messages',
    /PINEAPPLE/i.test(slowOutcome.text ?? ''),
    (slowOutcome.text ?? '').slice(0, 80),
  )

  // 8. What doubao reports about itself while working.
  observe('doubao reports context usage', session.snapshot.usage !== null, JSON.stringify(session.snapshot.usage))
  observe('doubao reports tool activity', session.snapshot.toolCalls > 0, String(session.snapshot.toolCalls))

  // 9. A permission request that cannot be asked falls back to the configured policy.
  const policyPeer = new PeerSession({
    name: 'policy',
    parent,
    parentName: 'lead',
    config: { ...config, permission: 'ask', approvalFallback: 'reject' },
    runtime: nodeRuntime(),
    mcpServers: () => [],
    onStderr: () => {},
  })
  try {
    const permissionAnswer = await policyPeer.handlePermissionRequest({
      toolCall: { toolCallId: 'c1', title: 'run npm test' },
      options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }],
    })
    record(
      'an unanswerable permission request falls back to the policy',
      permissionAnswer.outcome?.outcome === 'cancelled',
      JSON.stringify(permissionAnswer),
    )
    record(
      'and records why it could not be asked',
      /no approval service/.test(policyPeer.snapshot.approvalUnavailable ?? ''),
      String(policyPeer.snapshot.approvalUnavailable),
    )
  } finally {
    await policyPeer.dispose()
  }

  // 10. A pointer an earlier build wrote into the log still folds back out of it. This build writes
  // no session events at all: `Session.append` cannot mark an out-of-tree type ignorable, and the
  // reader refuses an unmarked one, which made the whole session unreadable.
  const pointedAt = session.snapshot.sessionId ?? 'smoke-conversation'
  const folded = foldPointerEvents([{
    type: DOUBAO_SESSION_EVENT,
    seq: 0,
    time: Date.now(),
    data: {
      key,
      sessionId: pointedAt,
      cwd: WORKDIR,
      charterVersion: CHARTER_VERSION,
      owner: 'smoke-session',
      savedAt: Date.now(),
    },
  }])
  record('a pointer an earlier build wrote is still readable', pointerFor(folded, key, 'smoke-session')?.sessionId === pointedAt)
  record('a fork reading the same log gets no pointer', pointerFor(folded, key, 'fork-of-smoke') === undefined)

  // 11. The optional provider: one delegation, one closing message.
  const provider = createDoubaoProvider({ config, runtime: nodeRuntime() })
  const run = await provider.start({
    prompt: '只回答一个词：ok',
    cwd: WORKDIR,
    signal: new AbortController().signal,
    parent: { name: 'lead' },
  })
  let providerResult
  try {
    providerResult = await run.result
  } finally {
    await run.dispose()
  }
  record('the one-shot provider returns a completed run', providerResult.stopReason === 'completed', providerResult.stopReason)
  // `output` is content blocks, not a string: join the text blocks before measuring or slicing,
  // otherwise an array reports an empty length and a slice of `undefined` reads as a missed check.
  const providerOutputText = (providerResult.output ?? [])
    .map(block => block.text ?? '')
    .join('')
  observe(
    'the one-shot provider returns its closing message',
    providerOutputText.length > 0,
    providerOutputText.slice(0, 60),
  )

  // 12. A process that dies while no turn is running says so. Last, because it kills the peer above.
  await waitIdle(20000)
  const beforeCrash = deliveries.length
  const dyingHandle = session.client?.handle
  dyingHandle?.terminate?.()
  // The temp tree cannot be removed while the child still holds its working directory.
  peerExit = dyingHandle?.waitForExit?.()
  let crashNotice
  const crashDeadline = Date.now() + 20000
  while (Date.now() < crashDeadline) {
    crashNotice = deliveries.slice(beforeCrash).find(delivery => /exited unexpectedly/.test(delivery.text))
    if (crashNotice !== undefined) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  record(
    'a process that dies while idle reports it',
    crashNotice !== undefined,
    (crashNotice?.text ?? 'no notice').slice(0, 90),
  )
} finally {
  try {
    await peerExit?.catch(() => {})
    await session?.dispose()
  } catch (error) {
    console.log(`WARN  dispose failed: ${error.message}`)
  }
  bridge?.close()
  // A doubao process that was just killed releases its working directory a moment later, and its
  // helper processes may hold it a little longer. Retrying is cheaper than reporting a cleanup miss.
  let removed = false
  for (let attempt = 0; attempt < 5 && !removed; attempt += 1) {
    try {
      rmSync(WORKDIR, { recursive: true, force: true, maxRetries: 2, retryDelay: 100 })
      removed = true
    } catch (error) {
      if (attempt === 4) console.log(`WARN  could not remove ${WORKDIR}: ${error.message}`)
      else await new Promise((resolve) => setTimeout(resolve, 500))
    }
  }
}

const failed = results.filter(result => !result.ok)
const missed = observations.filter(observation => !observation.ok)
console.log(`\nprotocol: ${results.length - failed.length}/${results.length} passed`)
console.log(`model wording: ${observations.length - missed.length}/${observations.length} matched`)
if (missed.length > 0) {
  console.log(`WARN  ${missed.length} wording check(s) missed: ${missed.map(observation => observation.name).join(', ')}`)
}
process.exit(failed.length === 0 ? 0 : 1)
