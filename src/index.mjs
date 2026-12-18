/**
 * DSH host plugin: doubao CLI as a persistent, conversational peer agent.
 *
 * Five model-facing tools drive it (`doubao_send`, `doubao_status`, `doubao_wait`, `doubao_interrupt`,
 * `doubao_models`),
 * and doubao gets four bridge tools of its own through an MCP server that rides on the ACP session.
 * Messages cross in both directions at any time: a peer contribution is steered into the parent's
 * session, and a parent message reaches doubao either as its next turn, as the answer to a question it
 * is blocked on, or — while a turn is running — through its own `check_messages` call.
 *
 * Three host facilities carry the state this plugin used to keep itself: the conversation pointer
 * lives in a storage domain, permission requests go through the approval service, and the lifecycle
 * events that end a parent session also end its peers. Each is optional at load time, so a profile
 * that lacks one still gets a working plugin.
 *
 * @module dsh-subagent-doubao
 */

import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import Schema from '@deepseek-ai/schemastery'
import { scrubbedParentEnv } from '@deepseek-ai/dsh-subprocess'
import { createApprovalRequester } from './approval.mjs'
import { Bridge, createPipePath } from './bridge.mjs'
import { nativeSource, subagentNative } from './native.mjs'
import { PeerSession } from './peer-session.mjs'
import { doubaoSessionProjection, pointerFor } from './projection.mjs'
import { createDoubaoProvider } from './provider.mjs'
import { createServiceSupervisor } from './service.mjs'
import { SessionStore, doubaoPeerDomain } from './store.mjs'
import {
  agentIdentity,
  interruptDefinition,
  modelsDefinition,
  sendDefinition,
  sessionKey,
  statusDefinition,
  waitDefinition,
} from './tools.mjs'

export const name = 'doubao-peer'

/** Services this plugin cannot work without. */
export const inject = ['tools', 'systemPrompt', 'workingDirectory', 'subprocess', 'timer', 'storageDomain']

/** Default doubao CLI install path, overridable through config or `DOUBAO_EXE`. */
function defaultExe () {
  const local = process.env.LOCALAPPDATA
  return local === undefined
    ? 'doubao.exe'
    : join(local, 'doubao_cli', 'app', 'current', 'doubao.exe')
}

/** This package's MCP server entry. */
const SHIM_PATH = fileURLToPath(new URL('../mcp/doubao-mcp-shim.mjs', import.meta.url))

/**
 * Environment doubao gives the MCP helper. The declaration replaces the helper's whole environment,
 * so it starts from the host's `scrubbedParentEnv()` — the single definition of which parent names
 * may reach a child, proxy routing included — and adds the two entries this launcher needs:
 * `ELECTRON_RUN_AS_NODE`, because the harness itself runs inside Electron, and a `SystemRoot`
 * fallback, because a Windows process launched without it cannot start at all.
 * @returns {{name: string, value: string}[]} the entries to declare.
 */
export function mcpEnv () {
  const env = { ...scrubbedParentEnv(), ELECTRON_RUN_AS_NODE: '1' }
  if (env.SystemRoot === undefined) {
    const fallback = process.env.SystemRoot ?? process.env.windir
    if (fallback !== undefined) env.SystemRoot = fallback
  }
  return Object.entries(env).map(([name, value]) => ({ name, value }))
}

/**
 * Plugin configuration. The loader validates this schema before `apply` runs, so every field is
 * present by then and a bad `config` row fails activation instead of surfacing later.
 */
export const Config = Schema.object({
  doubaoExe: Schema.string().default(process.env.DOUBAO_EXE ?? defaultExe())
    .description('doubao CLI executable. Also read from DOUBAO_EXE.'),
  nodeExe: Schema.string().default(process.execPath)
    .description('Interpreter that runs the MCP bridge server.'),
  args: Schema.array(Schema.string()).default(['-y'])
    .description('Arguments after `doubao acp serve`. -y is the highest permission doubao offers.'),
  permission: Schema.union([Schema.const('ask'), Schema.const('allow'), Schema.const('reject')]).default('ask')
    .description('How to answer an ACP permission request: ask the host approval service, allow, or reject.'),
  approvalFallback: Schema.union([Schema.const('allow'), Schema.const('reject')]).default('reject')
    .description('Answer used when permission is "ask" but the approval service cannot be reached.'),
  model: Schema.string().description('Model for new sessions; a call may override it.'),
  effort: Schema.string().description('Reasoning effort for new sessions.'),
  sessionMode: Schema.string().description('ACP session mode for new sessions; a call may override it.'),
  config: Schema.dict(Schema.union([Schema.string(), Schema.boolean()]))
    .description('Additional ACP configuration options for new sessions, by option id.'),
  cwd: Schema.string().description('Working directory for new sessions.'),
  waitSeconds: Schema.number().default(900).description('Budget for mode "await".'),
  askTimeoutSeconds: Schema.number().default(600).description('Fallback timeout for ask_parent.'),
  wakeParentOnMessage: Schema.boolean().default(true)
    .description('Whether a contribution may wake an idle parent.'),
  interruptByDefault: Schema.boolean().default(true)
    .description('Whether a message sent while doubao is running a turn cancels that turn. A call overrides it with `interrupt`.'),
  steerOnBusy: Schema.boolean().default(true)
    .description('Whether a message sent during a running turn is also handed to check_messages.'),
  steerQueueLimit: Schema.number().default(20)
    .description('How many mid-turn messages one conversation may hold for check_messages.'),
  queueLimit: Schema.number().default(20)
    .description('How many turns one conversation may hold behind the running one; past it the oldest is released with an error.'),
  bridgeDedupeSeconds: Schema.number().default(30)
    .description('How long an identical bridge call counts as a retry of the same message instead of a new one.'),
  progress: Schema.union([Schema.const('off'), Schema.const('status'), Schema.const('relay')]).default('status')
    .description('Whether tool activity is only reported in doubao_status ("status") or relayed to you ("relay").'),
  notifyUnexpectedExit: Schema.boolean().default(true)
    .description('Whether a process that dies with no turn running reports it as a settlement.'),
  cancelOnAbort: Schema.boolean().default(true)
    .description('Whether cancelling a doubao_send call also cancels the turn it started.'),
  disposeWithParent: Schema.boolean().default(true)
    .description('Whether a peer process is stopped when the parent session ends.'),
  maxLiveSessions: Schema.number().default(4)
    .description('Parallel doubao processes one DSH session may keep. Sessions with no process do not count.'),
  startupRetries: Schema.number().default(3)
    .description('How many times a start that lost the shared service is tried again, waiting 500 ms, 1 s, then 2 s between attempts. 0 disables the retry.'),
  serviceCheck: Schema.boolean().default(true)
    .description('Whether the doubao shared service is verified running before any ACP child starts (--service-status, --service-start when it is not, then a second --service-status that has to report it running). Turning it off restores the old behaviour, where closing the one session that hosts the service disconnects every other session with code 3.'),
  serviceStatusTimeoutMs: Schema.number().default(10_000)
    .description('Budget for each --service-status query: the one before an ACP child, and the one that confirms a start.'),
  serviceStartTimeoutMs: Schema.number().default(30_000)
    .description('Budget for --service-start when the status query reports no running service.'),
  exposeProvider: Schema.boolean().default(false)
    .description('Also register doubao as a native one-shot subagent provider.'),
  disposeGraceMs: Schema.number().default(3000).description('Teardown grace before escalation.'),
  mcpShimPath: Schema.string().default(SHIM_PATH)
    .description('Entry module of the MCP bridge server.'),
  trace: Schema.boolean().default(false)
    .description('Append MCP bridge frames to a per-run trace log under %LOCALAPPDATA%\\dsh-doubao\\mcp.'),
})

/**
 * The smallest value each numeric setting can take and still mean what its name says.
 *
 * A zero or negative budget turns a wait into an instant timeout, a grace period into an immediate
 * kill, and a queue cap into "drop everything". `bridgeDedupeSeconds` may be zero because that says
 * "never treat a repeated call as a retry", which is a decision rather than a mistake.
 */
const NUMERIC_BOUNDS = {
  waitSeconds: 1,
  askTimeoutSeconds: 1,
  steerQueueLimit: 1,
  queueLimit: 1,
  maxLiveSessions: 1,
  startupRetries: 0,
  serviceStatusTimeoutMs: 1,
  serviceStartTimeoutMs: 1,
  disposeGraceMs: 1,
  bridgeDedupeSeconds: 0,
}

/**
 * Fill in every configuration default and refuse a numeric setting that cannot mean anything.
 * @param {object} [raw] - loader-provided config.
 * @returns {object} resolved config.
 * @throws when a numeric setting is not a finite number at or above its bound.
 */
function resolveConfig (raw) {
  const config = Config(raw ?? {})
  for (const [field, min] of Object.entries(NUMERIC_BOUNDS)) {
    const value = config[field]
    if (!Number.isFinite(value) || value < min) {
      throw new Error(`doubao-peer: config.${field} must be a number >= ${min}, got ${JSON.stringify(value)}`)
    }
  }
  return config
}

/**
 * Build the log sink the rest of the registration uses. A refused provider registration has to be
 * visible without debug logging, so its error level falls back to warn on a host with no error sink.
 * @param {object} ctx - cordis context.
 * @returns {{info: Function, warn: Function, error: Function}}
 */
function makeLog (ctx) {
  return {
    info: (message) => ctx.logger?.info?.(message),
    warn: (message) => ctx.logger?.warn?.(message),
    error: (message) => {
      const sink = ctx.logger?.error ?? ctx.logger?.warn
      if (typeof sink === 'function') sink.call(ctx.logger, message)
    },
  }
}

/**
 * Build the gate every session of one plugin run starts through.
 *
 * Each `doubao acp serve` child authenticates against the same account through the same local
 * runtime, and several conversations opening at once is the shape that lost the shared service in
 * the incident log. So starts take turns: a second one waits for the first to finish its handshake,
 * whatever that handshake's ending was. Only the start is serialized — once a conversation is open
 * its turns run in parallel with every other conversation's, as before.
 * @returns {<T>(task: () => Promise<T>) => Promise<T>} runs one start at a time, in call order.
 */
export function createStartGate () {
  /** The end of the last start handed out; the next one is chained behind it. */
  let tail = Promise.resolve()
  return (task) => {
    const started = tail.then(() => task(), () => task())
    // A failed start must not poison the ones queued behind it, so the chain keeps only the fact
    // that the previous start is over.
    tail = started.then(() => undefined, () => undefined)
    return started
  }
}

/**
 * Assemble the shared state one apply run keeps: session and token tables, the bridge, the persisted
 * pointer store, the approval requester, and the session factory. Tool and lifecycle registrations
 * read it through the returned handle instead of each closing over the maps themselves.
 * @param {object} ctx - cordis context.
 * @param {object} config - resolved plugin config.
 * @param {object} log - log sinks.
 * @returns {object} the shared handle.
 */
function buildState (ctx, config, log) {
  /** Processes and delays come from the host, so teardown follows DSH's managed-process ladder. */
  const processSeam = {
    spawn: (spec) => ctx.subprocess.spawn(spec),
    timeout: (callback, delay) => ctx.timer.timeout(callback, delay),
  }
  // The shared service the ACP children authenticate against. Left to itself, the first ACP child
  // hosts it, so closing that conversation reaps the service and disconnects the rest with code 3.
  // The supervisor starts the detached daemon before any child, and every start path awaits it.
  const sharedService = createServiceSupervisor({
    config,
    runtime: processSeam,
    onLog: (message) => log.info(message),
  })
  const runtime = {
    ...processSeam,
    sharedService,
  }
  /** One handshake at a time for every conversation this plugin run owns. */
  const startGate = createStartGate()
  /** @type {Map<string, PeerSession>} */
  const sessions = new Map()
  /** @type {Map<string, string>} one bridge token per conversation, reused across restarts of it. */
  const tokens = new Map()
  const pipePath = createPipePath()
  const bridge = new Bridge({
    pipePath,
    resolveSession: (key) => sessions.get(key),
    onLog: (message) => log.info(`doubao-peer: ${message}`),
  })
  // Test seam: hand the live tables to a recording context so wiring tests can assert token and
  // process teardown directly instead of inferring it through tool output. It is asked for through
  // `service()`, never read off the context: an un-injected service property throws on a real cordis
  // context (`cannot get property "recordings" without inject`), and this seam must be invisible on
  // a host that has no recording sink at all.
  const recordings = service(ctx, 'recordings')
  if (recordings !== null && typeof recordings === 'object') {
    recordings.bridge = bridge
    recordings.sessions = sessions
    recordings.tokens = tokens
  }
  // Session ids live in the host's own storage tree, so a restart can reload the conversation a call
  // was talking to instead of opening a new one. The domain opens on first use and never blocks a turn.
  const store = new SessionStore({
    open: () => ctx.storageDomain.open(doubaoPeerDomain),
    onLog: (message) => log.info(message),
  })
  // The projection is read-only for this build: it folds the events an earlier build wrote, so a
  // pointer recorded then is still replayable. Every pointer this build writes goes to the storage
  // domain below, which is why the projection is registered but never written to.
  //
  // 0.3.0 changed what `register` returns. It used to be a promise for the handle; now it is the
  // registration's own effect disposer, which is also a thenable that yields that handle. Both shapes
  // are accepted here, because the plugin still declares compatibility with 0.2.3-alpha.4. Releasing
  // the registration is not optional on 0.3.0: a projection's state is a counted registration on
  // `ctx.sessionData`, so one this plugin never disposes would keep folding for a plugin that is gone.
  const projections = service(ctx, 'sessionProjections')
  let pointerHandle
  if (projections !== undefined) {
    const registration = projections.register(doubaoSessionProjection)
    // A 0.2.x promise is not callable; the 0.3.0 disposer is.
    if (typeof registration === 'function') ctx.effect(() => registration)
    void Promise.resolve(registration)
      .then((handle) => {
        pointerHandle = handle
        log.info('doubao-peer: pointers written by an earlier build are still read from the session projection')
      })
      .catch((error) => {
        log.warn(`doubao-peer: projection not registered, falling back to the storage table: ${error.message}`)
      })
  }
  const approvalRequester = createApprovalRequester({
    service: () => service(ctx, 'approval'),
    onLog: (message) => log.warn(message),
  })
  // Loading the host's subagent package happens off the critical path: a host that does not ship it
  // is supported, and the local mirrors answer until the load settles.
  void subagentNative().then(() => log.info(`doubao-peer: native subagent helpers from ${nativeSource()}`))

  // Teardown has to await this: a plugin unloaded while the listener is still binding would otherwise
  // close nothing and leave the pipe open, holding the process.
  const listening = bridge.listen().catch((error) => {
    log.warn(`doubao-peer: bridge listen failed: ${error.message}`)
  })

  /**
   * Read one conversation pointer from the projection of a session.
   * @param {object} agentSession - the DSH Session.
   * @param {string} key - conversation key.
   * @returns {object|undefined} the pointer this session wrote.
   */
  const readPointer = (agentSession, key) => {
    if (pointerHandle === undefined || agentSession === undefined) return undefined
    try {
      return pointerFor(pointerHandle.stateOf(agentSession), key, agentSession.id)
    } catch (error) {
      log.warn(`doubao-peer: cannot read the pointer for ${key}: ${error.message}`)
      return undefined
    }
  }

  /**
   * Look up or create the session behind one agent and one conversation name.
   * @param {object} agent - the calling Agent.
   * @param {string} [requested] - conversation name.
   * @returns {PeerSession} the session.
   */
  const sessionFor = (agent, requested) => {
    const name = requested ?? 'default'
    const key = sessionKey(agent, name)
    let session = sessions.get(key)
    if (session !== undefined) return session
    // A crashed session keeps its table entry so a later call can resume it by id, but it owns no
    // process, so it must not hold one of the slots that cap parallel doubao processes. The cap is
    // per DSH session: one session's fan-out is not another's to spend.
    const identity = agentIdentity(agent)
    const live = [...sessions.values()]
      .filter(candidate => candidate.key?.startsWith(`${identity}:`) === true)
      .filter(candidate => candidate.status === 'idle' || candidate.status === 'running' || candidate.status === 'asking')
      .length
    if (live >= config.maxLiveSessions) {
      throw new Error(
        `doubao-peer: ${live} live sessions already (maxLiveSessions=${config.maxLiveSessions}); `
        + 'close one with mode "close" before opening another',
      )
    }
    const agentSession = agent?.session
    let token = tokens.get(key)
    if (token === undefined) {
      token = bridge.mintSessionToken(key)
      tokens.set(key, token)
    }
    session = new PeerSession({
      key,
      name,
      parent: agent,
      parentName: parentNameOf(ctx, agent),
      config,
      runtime,
      startGate,
      mcpServers: () => [{
        name: 'dsh-doubao-bridge',
        command: config.nodeExe,
        args: [
          config.mcpShimPath,
          pipePath,
          token,
          key,
          ...(config.trace ? ['--trace'] : []),
        ],
        env: mcpEnv(),
      }],
      onStderr: (line) => ctx.logger?.debug?.(`doubao-peer[${name}] stderr: ${line}`),
      requestApproval: (request) => approvalRequester(request),
      // The DSH session id is the key, not the agent id: the agent object is rebuilt on every boot,
      // while the session it belongs to is the same one across restarts.
      recall: async () => {
        // A pointer written into the log by an earlier build is still readable; this build writes no
        // session events at all, so every pointer recorded after it lives in the storage table.
        const projection = readPointer(agentSession, key)
        if (projection !== undefined) return projection
        await store.whenReady()
        return await store.recall(key)
      },
      remember: async (facts) => store.remember(key, facts),
      forget: async () => store.forget(key),
    })
    sessions.set(key, session)
    return session
  }

  /**
   * Drop one conversation from the table, with the bridge token that named it.
   *
   * Every ending that takes a conversation out of service goes through here: otherwise a name reopened
   * later reuses a token the bridge still knows, and the token table grows with each close.
   * @param {string} key - conversation key.
   * @returns {object|undefined} the session that was dropped, if any.
   */
  const dropSession = (key) => {
    const session = sessions.get(key)
    if (session === undefined) return undefined
    sessions.delete(key)
    bridge.forgetSessionTokens(key)
    tokens.delete(key)
    return session
  }

  /**
   * Stop one conversation and drop it from the table.
   * @param {string} key - conversation key.
   * @returns {Promise<string|undefined>} the conversation id the close is about to forget, so the
   *   caller can still reload it with `resumeSessionId`; undefined when there was no session, or
   *   when the conversation is history-only and no reload can succeed.
   */
  const closeSession = async (key) => {
    const session = dropSession(key)
    if (session === undefined) return undefined
    // Read the id before the pointer is forgotten: the conversation still exists on doubao's side,
    // and the caller may want it back even though this close ends our claim on it. A history-only
    // conversation is the exception: handing its id back as reloadable would send the caller into
    // the same stop_unconfirmed failure this session already recorded.
    const resumeSessionId = session.unusable === undefined ? session.resumeSessionId : undefined
    // A close is the one ending that says the conversation is over, so the stored pointer goes too;
    // a crash keeps it, which is how the next call reloads what the dead process was working on.
    session.forgetStored()
    try {
      await session.dispose()
    } catch (error) {
      log.warn(`doubao-peer: closing ${key} failed: ${error.message}`)
    }
    // The last close leaves nothing connected to the service, so the next conversation decides the
    // question again: a daemon that stopped while this one ran would otherwise be trusted from the
    // cached answer, and that conversation would become the new service host.
    const stillLive = [...sessions.values()].some(candidate =>
      candidate.status === 'idle' || candidate.status === 'running' || candidate.status === 'asking')
    if (!stillLive) runtime.sharedService.invalidate()
    return resumeSessionId
  }

  /**
   * Stop every conversation one DSH session owns.
   * @param {string} identity - the DSH session id.
   * @returns {void}
   */
  const closeOwnedBy = (identity) => {
    const prefix = `${identity}:`
    for (const key of sessions.keys()) {
      if (key.startsWith(prefix)) void closeSession(key)
    }
  }

  return {
    runtime,
    startGate,
    sessions,
    tokens,
    bridge,
    store,
    listening,
    sessionFor,
    dropSession,
    closeSession,
    closeOwnedBy,
  }
}

/**
 * Wire the lifecycle events that end a parent session to its peers, report live peers to archive
 * admission, and schedule teardown for plugin unload.
 * @param {object} ctx - cordis context.
 * @param {object} deps - shared state from `buildState`.
 * @param {object} config - resolved plugin config.
 * @param {object} log - log sinks.
 * @returns {void}
 */
function registerLifecycle (ctx, deps, config, log) {
  const { sessions, tokens, bridge, store, listening, closeOwnedBy } = deps

  // A peer process outlives neither the agent that drives it nor the session it belongs to. Without
  // this, an archived session leaves a doubao running with no parent, still holding the pipe.
  ctx.on('agent/disposed', ({ agent }) => {
    if (config.disposeWithParent !== true) return
    try {
      closeOwnedBy(agentIdentity(agent))
    } catch (error) {
      log.warn(`doubao-peer: cleanup after agent disposal failed: ${error.message}`)
    }
  })
  ctx.on('workspace/session-stop', ({ sessionId }) => {
    if (config.disposeWithParent !== true) return
    if (typeof sessionId === 'string') closeOwnedBy(sessionId)
  })
  // Archiving a session asks every provider what still runs for it, and refuses the archive while any
  // answer is non-empty. Without this answer a session archived mid-turn took its doubao peer with it:
  // the stop below killed the process while the parent still had an open call waiting on it. The
  // waterfall must delegate exactly once and return an array — the registry reads `.length` on the
  // result — so the delegation happens first and anything this plugin gets wrong falls back to it.
  ctx.on('workspace/session-activity', async ({ sessionId }, next) => {
    const rest = typeof next === 'function' ? await next() : []
    const base = Array.isArray(rest) ? rest : []
    try {
      if (config.disposeWithParent !== true) return base
      if (typeof sessionId !== 'string') return base
      const prefix = `${sessionId}:`
      const running = [...sessions.entries()]
        .filter(([key]) => key.startsWith(prefix))
        .filter(([, session]) => session.status === 'running' || session.status === 'asking')
      if (running.length === 0) return base
      // The `subagent` family is the one whose wording fits: a delegated child of this session that is
      // inside a turn. Inventing a family of our own would leave the refusal unreadable in the UI.
      return [
        {
          kind: 'subagent',
          items: running.map(([key, session]) => ({ id: key, label: `doubao ${session.name}` })),
        },
        ...base,
      ]
    } catch (error) {
      log.warn(`doubao-peer: archive admission could not report live peers: ${error.message}`)
      return base
    }
  })

  ctx.effect(() => async () => {
    await listening
    bridge.close()
    await Promise.all([...sessions.values()].map(session => session.dispose().catch(() => {})))
    sessions.clear()
    tokens.clear()
    store.close()
  }, 'doubao-peer: bridge and children')
}

/**
 * Register the five model-facing peer tools against the shared state.
 * @param {object} ctx - cordis context.
 * @param {object} deps - shared state from `buildState`.
 * @param {object} config - resolved plugin config.
 * @param {{exposed: boolean, registered: boolean, reason: string|null}} providerStatus - one-shot
 *   provider registration record, shown back by `doubao_status`.
 * @returns {void}
 */
function registerTools (ctx, deps, config, providerStatus) {
  const { sessions, bridge, runtime, startGate, sessionFor, dropSession, closeSession } = deps
  ctx.tools.register(sendDefinition({
    sessions,
    config,
    sessionFor,
    closeSession,
    dropSession,
    parentCwd: (agent, signal) => parentCwd(ctx, agent, signal),
  }))
  ctx.tools.register(statusDefinition({ sessions, config, bridge, provider: providerStatus }))
  ctx.tools.register(waitDefinition({ sessions, config }))
  ctx.tools.register(interruptDefinition({ sessions }))
  ctx.tools.register(modelsDefinition({
    sessions,
    config,
    runtime,
    startGate,
    parentCwd: (agent, signal) => parentCwd(ctx, agent, signal),
  }))
}

/**
 * Optionally register doubao as a one-shot native subagent provider.
 *
 * `exposeProvider: true` is an explicit opt-in, so a registration that quietly does not happen leaves
 * a tool instance bound to a provider name that resolves to nothing — with no way to tell from the
 * outside whether the tool is missing, the provider is missing, or the mount was refused. `doubao_status`
 * reports this, and the failure is logged at error level rather than as a warning.
 * @param {object} ctx - cordis context.
 * @param {object} config - resolved plugin config.
 * @param {object} runtime - host process and timer handle.
 * @param {object} log - log sinks.
 * @param {<T>(task: () => Promise<T>) => Promise<T>} startGate - the plugin's one start gate, so a
 *   one-shot run's handshake takes its turn behind the conversations' own starts.
 * @param {{exposed: boolean, registered: boolean, reason: string|null}} providerStatus - registration
 *   record updated here.
 * @returns {void}
 */
function registerOptionalProvider (ctx, config, runtime, log, startGate, providerStatus) {
  if (config.exposeProvider !== true) return
  // A one-shot native delegation path beside the tool-driven peer. Off by default: an external run
  // cannot be continued (`send_message` rejects it), so it is a convenience, not a replacement.
  // `subagents` is deliberately not injected: a profile without the subagent runtime must still get
  // the five peer tools, so the service is looked up, and one that mounts later is picked up below.
  let registeredOn
  const registerProvider = () => {
    const subagents = service(ctx, 'subagents')
    if (subagents === undefined || typeof subagents.registerProvider !== 'function') return false
    if (subagents === registeredOn) return true
    try {
      const dispose = subagents.registerProvider(createDoubaoProvider({ config, runtime, startGate, onLog: log.info }))
      registeredOn = subagents
      providerStatus.registered = true
      providerStatus.reason = null
      log.info('doubao-peer: registered the one-shot "doubao" subagent provider')
      // The registration lives on the service's own fiber, so unloading this plugin would leave a
      // provider that starts runs against a plugin that is gone.
      if (typeof dispose === 'function') ctx.effect?.(() => dispose)
    } catch (error) {
      providerStatus.registered = false
      providerStatus.reason = error instanceof Error ? error.message : String(error)
      log.error(`doubao-peer: exposeProvider is on but the provider was not registered: ${providerStatus.reason}`)
    }
    return true
  }

  if (!registerProvider()) {
    providerStatus.reason =
      'the host context provides no `subagents` service, so the one-shot "doubao" provider cannot be registered'
    log.error(`doubao-peer: exposeProvider is on but the provider was not registered: ${providerStatus.reason}`)
    // The subagent runtime may mount after this plugin, and the host's own tool instance waits for
    // `subagent/provider-added` the same way. Retry when the service appears rather than never.
    ctx.on?.('internal/service', (name) => {
      if (name === 'subagents' && providerStatus.registered === false) registerProvider()
    })
  }
}

/**
 * Add the system-prompt guidance that tells the parent model how to treat the doubao peer.
 * @param {object} ctx - cordis context.
 * @param {object} config - resolved plugin config.
 * @param {object} log - log sinks.
 * @returns {void}
 */
function registerGuidance (ctx, config, log) {
  const guidance = [
    'A doubao agent (an external ACP process) is available through `doubao_send`.',
    'It keeps one conversation across calls, so treat it as a persistent peer rather than a one-shot task runner.',
    'ACP has no mid-turn input, so a message reaches doubao one of two ways. By default it interrupts: the turn doubao',
    'is running is cancelled, that turn\'s remaining work is discarded, and your message starts a new turn. Pass',
    '`interrupt: false` to queue it instead — it runs after the current turn ends. With `mode: "send"` the message is',
    'also copied into the mid-turn queue, so doubao can read it earlier through its own `check_messages` call and the',
    'queued copy is then dropped; with `mode: "await"` it is not copied, and the call waits for that message\'s own',
    'turn to end. Messages already queued still run before yours. The one exception is a',
    'question doubao is blocked on: your next message answers it rather than cancelling anything, unless you pass',
    '`interrupt: true`.',
    config.wakeParentOnMessage
      ? 'It can message you at any time, including while you are idle; such messages arrive as a new turn saying'
      : 'It can message you at any time; while you are idle those messages wait in the queue and reach you with your next call, as a new turn saying',
    '"Doubao (external ACP subagent) ...".',
    'When a turn ends, the result arrives on its own: as that turn\'s closing message, or as a message doubao sent',
    'before finishing — in which case the closing message is omitted, so you never read the same conclusion twice.',
    'The settlement notice that follows says which of the two happened, so read the result from the notice body,',
    'not from its first line.',
    '`doubao_wait` blocks until doubao does something readable and consumes nothing, which is cheaper than polling',
    '`doubao_status`. `doubao_interrupt` stops the turn it is running without sending a message; anything you queued',
    'behind that turn still runs.',
    '`doubao_models` lists the model ids this ACP connection accepts; pass one unchanged as `doubao_send.model`,',
    'because a short name is rejected with the known values. A named conversation reports only its current model.',
    'One DSH session may hold at most `maxLiveSessions` (default 4) live doubao processes. `doubao_status` starts',
    'with `live N/max`; idle, running and asking hold a slot, while a dead process frees it. Close or reuse before',
    'opening another. A non-urgent message can simply be queued with `interrupt: false` and `mode: "send"`: doubao',
    'calls `check_messages` once before its final reply, so it reads the message when it finishes the previous task',
    'and is about to answer. There is no need to poll or to call `check_messages` repeatedly mid-turn.',
  ].join(' ')
  try {
    const order = ctx.systemPrompt.getContextOrder('SUBAGENT_DELEGATION')
    ctx.effect(() => ctx.systemPrompt.context({
      name: 'doubao:peer',
      order,
      required: true,
      text: guidance,
    }), 'doubao-peer: prompt guidance')
  } catch (error) {
    log.warn(`doubao-peer: prompt guidance not registered: ${error.message}`)
  }
}

/**
 * Register the peer tools, the bridge, and the system-prompt guidance.
 * @param {object} ctx - cordis context with tools, systemPrompt, and workingDirectory.
 * @param {object} rawConfig - loader configuration.
 * @returns {void}
 */
export function apply (ctx, rawConfig) {
  const config = resolveConfig(rawConfig)
  const log = makeLog(ctx)
  const deps = buildState(ctx, config, log)
  /** Whether the one-shot provider is registered, and why not when it is not. */
  const providerStatus = { exposed: config.exposeProvider === true, registered: false, reason: null }
  registerLifecycle(ctx, deps, config, log)
  registerTools(ctx, deps, config, providerStatus)
  registerOptionalProvider(ctx, config, deps.runtime, log, deps.startGate, providerStatus)
  registerGuidance(ctx, config, log)
}

/**
 * Read one optional service off the context.
 *
 * A service this plugin can live without is looked up rather than injected: injecting it would make
 * the whole plugin fail to activate in a profile that does not mount it. `ctx.get` is the store read
 * that needs no inject declaration; the guarded property read covers a context whose service is
 * reachable through the fiber chain but not through the store, and a plain object standing in for a
 * context in a test. Both are guarded because an un-injected property read on a cordis context throws
 * rather than returning `undefined`.
 * @param {object} ctx - the plugin context.
 * @param {string} name - service name.
 * @returns {object|undefined} the service, or undefined when absent.
 */
function service (ctx, name) {
  try {
    const fromStore = ctx.get?.(name)
    if (fromStore !== undefined) return fromStore
  } catch { /* the store read is not available here; try the property read */ }
  try {
    return ctx[name]
  } catch {
    return undefined
  }
}

/**
 * Resolve the calling agent's working directory.
 * @param {object} ctx - context carrying `workingDirectory`.
 * @param {object} agent - the calling Agent.
 * @param {AbortSignal} signal - caller cancellation.
 * @returns {Promise<string>} an absolute directory.
 */
async function parentCwd (ctx, agent, signal) {
  try {
    return await ctx.workingDirectory.ensure(agent, signal)
  } catch {
    return process.cwd()
  }
}

/**
 * Read the calling agent's model-facing name.
 * @param {object} ctx - context carrying subagent bookkeeping.
 * @param {object} agent - the calling Agent.
 * @returns {string} its name, or `lead` when the tree is unavailable.
 */
function parentNameOf (ctx, agent) {
  try {
    // `subagents` is optional and not injected, so a property read on a context that does not provide
    // it throws instead of yielding `undefined`.
    return service(ctx, 'subagents')?.namesOf?.(agent)?.self ?? 'lead'
  } catch {
    return 'lead'
  }
}
