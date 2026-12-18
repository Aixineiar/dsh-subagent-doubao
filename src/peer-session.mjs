/**
 * One live doubao peer: the process, its ACP session, its turn queue, and the two directions of
 * messaging.
 *
 * Delivery rule, applied in both directions: a contribution returns through the tool result when a
 * parent call is blocked waiting for this turn, and reaches the parent's session when nobody is
 * waiting. That keeps a blocked caller from receiving the same words twice. Once it does reach the
 * session, the boundary follows the parent's own state, as the runtime does for a native child: an
 * idle parent gets a turn of its own, and a parent that is already working reads the words at its
 * next step boundary.
 *
 * @module dsh-subagent-doubao/session
 */

import { randomUUID } from 'node:crypto'
import { AcpClient, isSessionBusy } from './acp.mjs'
import { classifyExit, classifyLoadError, classifyPromptError, exitErrorText } from './errors.mjs'
import { handlePermissionRequest, fallbackPermission } from './permission.mjs'
import {
  applyConfigEntries,
  applyConfigured,
  applyMode,
  applyOption,
  modelFacts,
  refreshFromOptions,
} from './session-config.mjs'
import { assertUsableCwd } from './native.mjs'
import {
  CHARTER_VERSION,
  charterText,
  permissionSentence,
} from './charter.mjs'
import {
  handleAskParent,
  handleCheckMessages,
  handleMessageParent,
  handleSubmitResult,
} from './bridge-tools.mjs'
import {
  announceEnding,
  announceIdleExit,
  deliver,
  deliverSettlement,
  finishTurn,
  push,
} from './settlement.mjs'
import {
  composePrompt,
  composePromptWithPrefix,
  dropDeliveredQueue,
  enqueue,
  failQueued,
  readPeerImages,
  retryBusy,
} from './turn-queue.mjs'
import {
  handleSessionUpdate,
  noteBridgePrefix,
  noteChunk,
  pokeActivity,
  relayProgress,
} from './session-updates.mjs'
import { Deferred } from './deferred.mjs'
import { createTranscriptCollector } from './transcript.mjs'

/** How many bridge call ids are remembered for de-duplication. */
const CALL_ID_MEMORY = 200

/** How many times a start that lost the shared service is tried again. */
const STARTUP_RETRIES = 3

/**
 * The wait before each start retry, in order. A shared service that just dropped its connection
 * needs a moment before it accepts a new one, and the doubling keeps a long outage from turning
 * four dispatches into a burst of processes.
 */
const STARTUP_BACKOFF_MS = [500, 1000, 2000]

/**
 * The error a start throws when the session was torn down while that start was still in progress.
 * @returns {Error} the error to hand the caller.
 */
function startStoppedError () {
  return new Error('doubao session stopped before its start completed')
}

/**
 * Which live peer holds which remote conversation id, across the whole plugin.
 *
 * Two peers that `session/load` one conversation drive the same history on doubao's side and read
 * each other's replies. The check is process-wide because the collision is across sessions, and the
 * holder is recorded before the load so the second attempt fails with the name of the first.
 * @type {Map<string, object>}
 */
const resumeHolders = new Map()

/**
 * Record that a peer is about to use one remote conversation id.
 * @param {string} sessionId - the remote conversation id.
 * @param {object} peer - the peer that will drive it.
 * @returns {void}
 * @throws when another live peer already holds it.
 */
function claimResume (sessionId, peer) {
  const holder = resumeHolders.get(sessionId)
  if (holder !== undefined && holder !== peer) {
    throw new Error(
      `doubao session ${sessionId} is already loaded by session "${holder.name}"; `
      + 'close that one, or pass a session id doubao is not using',
    )
  }
  resumeHolders.set(sessionId, peer)
}

/**
 * Drop every claim a peer holds, which is what a close, a reset, and a crash all owe the registry.
 * @param {object} peer - the peer releasing them.
 * @returns {void}
 */
function releaseResume (peer) {
  for (const [sessionId, holder] of resumeHolders) {
    if (holder === peer) resumeHolders.delete(sessionId)
  }
}

/**
 * One peer session and its process.
 */
export class PeerSession {
  /**
   * @param {object} options - wiring supplied by the plugin.
   * @param {string} [options.key] - the plugin's table key for this conversation.
   * @param {string} options.name - logical session name used by the tool.
   * @param {object} options.parent - the Agent that drives this peer.
   * @param {string} options.parentName - that agent's model-facing name.
   * @param {object} options.config - resolved plugin configuration.
   * @param {() => object[]} options.mcpServers - MCP server declarations for `session/new`.
   * @param {{spawn: (spec: object) => object, timeout: (callback: () => void, delay: number) => (() => void),
   *   sharedService?: {ensure: () => Promise<unknown>, invalidate: () => void}}} options.runtime
   *   process and timer source: the host's services in DSH, node's own in tests. `sharedService` is the
   *   plugin's service supervisor, awaited before any child starts; a runtime that has none starts
   *   children without the check, which is what a test runtime without the service seam does.
   * @param {(line: string) => void} [options.onStderr] - stderr sink.
   * @param {(request: {agent: object, reason: string}) => Promise<{outcome: string, detail?: string}>} [options.requestApproval]
   *   turns one permission request into a host approval; absent means approval is unavailable.
   * @param {() => Promise<{sessionId: string, cwd?: string, charterVersion?: number}|undefined>} [options.recall]
   *   the conversation a previous run left behind.
   * @param {(facts: object) => Promise<void>} [options.remember] - records the current pointer.
   * @param {() => Promise<void>} [options.forget] - drops the pointer.
   * @param {<T>(task: () => Promise<T>) => Promise<T>} [options.startGate] - runs one start at a
   *   time across every session that shares it; absent means starts run as they come.
   */
  constructor (options) {
    this.key = options.key
    this.name = options.name
    this.displayName = options.name === 'default' ? 'doubao' : `doubao/${options.name}`
    this.parent = options.parent
    this.parentName = options.parentName
    this.config = options.config
    this.mcpServers = options.mcpServers
    this.runtime = options.runtime
    this.onStderr = options.onStderr
    this.requestApproval = options.requestApproval
    // Where the conversation id outlives this process: `recall` reads it before the first start,
    // `remember` writes it once a session is open, `forget` drops it when the pointer is no longer
    // valid. Each is optional, and the plugin leaves them out when it has nowhere to keep them.
    this.recall = options.recall
    this.remember = options.remember
    this.forget = options.forget
    this.startGate = options.startGate

    this.senderId = randomUUID()
    this.client = undefined
    this.sessionId = undefined
    this.resumeSessionId = undefined
    this.cwd = undefined
    this.configOptions = []
    this.modes = null
    this.models = null
    this.capabilities = {}
    this.model = undefined
    this.effort = undefined
    this.sessionMode = undefined
    this.charterVersion = undefined
    this.configMismatch = undefined
    this.approvalUnavailable = undefined

    this.status = 'new'
    // Every teardown that must invalidate a start still waiting in `openSession` moves this on.
    // A start captures it before its first await and may not adopt a client from an older epoch.
    this.startEpoch = 0
    // The one start this session is currently running. Concurrent `ensureStarted` callers share
    // this attempt, so two first submits cannot spawn two children and let the later adoption
    // overwrite the earlier client.
    this.starting = undefined
    // Every start and every `newSession` replacement takes this turn. Both end by adopting a process,
    // so overlapping them would let the later one overwrite the earlier client and leave that child
    // running with nobody holding it. The turn is held by a flag rather than a promise chain: a
    // caller that finds it free starts immediately, so a start keeps its place ahead of anything that
    // merely asked a microtask later.
    this.startLockHeld = false
    /** @type {{task: () => Promise<unknown>, resolve: Function, reject: Function}[]} */
    this.startWaiters = []
    // How many times this session has been torn down by its owner. A start or a replacement that
    // was queued behind another one captures this, so a teardown while it waits is noticed. It is
    // separate from `startEpoch` on purpose: a replacement's own `reset` moves the epoch, and a
    // sibling queued behind it must not read that as its own cancellation.
    this.stopEpoch = 0
    // The `newSession` replacement being built right now, if any. A message that arrives meanwhile
    // waits for it: the process it would otherwise talk to is the one that replacement is about to
    // retire, so sending now would put the turn on a wire that is about to be closed.
    this.replacing = undefined
    // How many `newSession` replacements are in flight or queued behind the start turn. A message has
    // to wait for all of them, not just the one it happens to see: two replacements arriving in a row
    // mean the conversation the first one installs is already about to be retired by the second.
    this.replacements = 0
    // Callers parked until the replacement count reaches zero.
    this.replacementWaiters = []
    // Clients that belong to an `openSessionNow` call which has not returned yet. `dispose` owns
    // these even before a caller can adopt them, so a teardown reaps a freshly spawned child
    // instead of leaving it for a later epoch check.
    this.pendingClients = new Set()
    this.intentionalStop = false
    // The last process's exit, kept after `sessionId` is cleared so `doubao_status` can still say
    // how the conversation ended and whether logging in again is the way back.
    this.lastExit = undefined
    this.lastSessionId = undefined
    this.loginRequired = false
    // Set when doubao declared the conversation history-only after an unconfirmed stop. Such a
    // session cannot start turns again, and only an explicit `newSession` may replace it.
    this.unusable = undefined
    this.charterPending = false
    this.charterUpdatePending = false
    this.queue = []
    // Turns released because the queue was already at its cap. A caller that keeps sending to a busy
    // peer would otherwise grow the queue without bound and lose the overflow silently.
    this.queueDropped = 0
    this.active = undefined
    // Questions waiting for an answer, oldest first. A model can call `ask_parent` more than once in
    // one step, and a single slot would silently strand every question but the last until its budget
    // ran out; the parent's next messages answer them in the order they were asked.
    this.pendingAsks = []
    // The turn's streamed text, split into views by message id; the boundary rule lives in the
    // shared transcript collector so the provider's one-shot run reports the same closing text.
    this.transcript = createTranscriptCollector()
    this.lastActivityAt = Date.now()
    this.lastError = undefined
    this.activeTimers = new Set()
    // Callers parked on a start retry's backoff. A teardown wakes them, or a caller would wait for
    // a delay that no longer has a session to retry for.
    this.retryWaits = new Set()
    // State reported by ACP that used to be dropped: usage, tool activity, the agent's plan.
    this.usage = undefined
    this.lastTool = undefined
    this.toolCalls = 0
    this.planTail = []
    this.lastProgressAt = 0
    // Messages the parent sent while a turn was running, for `check_messages` to hand over.
    this.steerQueue = []
    this.steerSeen = new Set()
    this.steerDropped = 0
    // Bridge call ids already served, so a shim that retries a timed-out call cannot deliver twice.
    this.seenCallIds = new Map()
    this.structuredCarry = undefined
    this.closingSource = undefined
    this.undelivered = []
    this.undeliveredCount = 0
    this.idleExitNotifiedFor = undefined
    // The `mcp__<server>__` prefix doubao's tool list uses, learned from the first tool call that
    // names a bridge tool; the note telling doubao about it is owed once.
    this.bridgePrefix = undefined
    this.bridgePrefixPending = false
    // Why `images` cannot be attached, once a call has learned it the hard way.
    this.imagesUnavailable = undefined
    // Callers blocked in `doubao_wait`: they are woken by anything this peer delivers.
    this.activityWaiters = []
  }

  /**
   * Remove one question from the waiting list.
   * @param {{question: string, deferred: object}} ask - the entry to drop.
   * @returns {boolean} whether it was still waiting.
   */
  forgetAsk (ask) {
    const index = this.pendingAsks.indexOf(ask)
    if (index < 0) return false
    this.pendingAsks.splice(index, 1)
    return true
  }

  /**
   * Start one tracked delay. Clearing it is the caller's job; `dispose` clears the rest.
   * @param {() => void} callback - what to run when it fires.
   * @param {number} delayMs - how long to wait.
   * @returns {() => void} cancels the delay.
   */
  schedule (callback, delayMs) {
    const cancel = this.runtime.timeout(() => {
      this.activeTimers.delete(cancel)
      callback()
    }, delayMs)
    this.activeTimers.add(cancel)
    return () => {
      this.activeTimers.delete(cancel)
      cancel()
    }
  }

  /**
   * Wait for one delay, tracked like every other timer in this session.
   * @param {number} delayMs - how long to wait.
   * @returns {Promise<void>} settles when it fires.
   */
  sleep (delayMs) {
    return new Promise((resolve) => { this.schedule(resolve, delayMs) })
  }

  /** Cancel every outstanding delay. */
  clearTimers () {
    for (const cancel of this.activeTimers) cancel()
    this.activeTimers.clear()
    // Each wake removes itself, which a Set iteration tolerates: an entry deleted before it is
    // visited is simply not visited.
    for (const wake of this.retryWaits) wake()
  }

  /** Snapshot for `doubao_status`. */
  get snapshot () {
    return {
      name: this.name,
      sessionId: this.sessionId ?? null,
      resumeSessionId: this.resumeSessionId ?? null,
      lastExit: this.lastExit ?? null,
      loginRequired: this.loginRequired === true,
      unusable: this.unusable ?? null,
      cwd: this.cwd ?? null,
      model: this.model ?? this.config.model ?? null,
      effort: this.effort ?? this.config.effort ?? null,
      sessionMode: this.sessionMode ?? null,
      state: this.status,
      pendingAsk: this.pendingAsks.length === 0 ? null : this.pendingAsks[0].question,
      queued: this.queue.length,
      queueDropped: this.queueDropped,
      pendingSteer: this.steerQueue.length,
      steerDropped: this.steerDropped,
      charterVersion: this.charterVersion ?? null,
      closingSource: this.closingSource ?? null,
      configMismatch: this.configMismatch ?? null,
      approvalUnavailable: this.approvalUnavailable ?? null,
      undelivered: this.undeliveredCount,
      usage: this.usage ?? null,
      lastTool: this.lastTool === undefined ? null : this.lastTool.title ?? this.lastTool.kind ?? null,
      toolCalls: this.toolCalls,
      planTail: this.planTail,
      bridgePrefix: this.bridgePrefix ?? null,
      imagesUnavailable: this.imagesUnavailable ?? null,
      lastActivityAt: this.lastActivityAt,
      lastError: this.lastError ?? null,
    }
  }

  /**
   * Start the child process and open (or reload) the remote session.
   *
   * A start that fails because the local runtime lost the shared service is tried again after a
   * delay that doubles (500 ms, 1 s, 2 s), up to `config.startupRetries` times. Nothing else is
   * retried: a refused handshake, a rejected model, an expired login and a conversation doubao no
   * longer has are answers, and asking again only produces the same answer. A start is only retried
   * while no prompt of this session is on the wire, so a retry can never run work doubao has
   * already been asked to do.
   * @param {{cwd?: string, resumeSessionId?: string, model?: string, effort?: string}} request - session facts.
   * @returns {Promise<void>} settles once the session can accept prompts.
   */
  async ensureStarted (request = {}) {
    // A replacement being built is about to retire whatever this check would call live, so the
    // question "is there already a session" cannot be answered before that replacement settles.
    // This is the same wait `submit` does, repeated here because a caller may reach this method
    // from anywhere. It is guarded rather than unconditional: an await here would hand the first
    // turn to whoever asked a microtask later, and a start that was already under way must keep it.
    if (this.replacements > 0) await this.waitForReplacement()
    if (this.isLive()) return
    const stopEpoch = this.stopEpoch
    const inFlight = this.starting
    if (inFlight !== undefined) {
      // One start per peer: the second caller waits for the attempt already in progress and reuses
      // its result. Without this, both would pass the check above, queue two starts behind the gate,
      // and the second adoption would leak the first child. Reuse is only honest while both callers
      // asked for the same thing, so a different directory or conversation is refused here instead
      // of being quietly answered with the wrong session.
      if (!this.sameStartRequest(inFlight, request)) throw this.startConflictError(inFlight, request)
      await inFlight.promise
      if (this.isLive()) return
      // The start this caller waited for was cancelled by a teardown: its request belongs to a
      // session that no longer exists, so this call is refused rather than starting a fresh one.
      this.assertNotStopped(stopEpoch)
    }
    if (this.isLive()) return
    const record = this.describeStartRequest(request)
    // Captured before the task is queued. A dispose that happens while this start waits for its
    // turn moves the epoch, and a start from the old epoch must not spawn a child afterwards — the
    // check cannot live inside the callback alone, because that is where the stale epoch would be
    // read.
    const attempt = this.withStartLock(async () => {
      // Queued behind a start or a replacement that has since been torn down: this call's request
      // belongs to a session that no longer exists, so it is refused instead of building one.
      this.assertNotStopped(stopEpoch)
      // The turn may have been spent on a start or a replacement that has since opened a session;
      // asking again would spawn a child for a session that is already live.
      if (this.isLive()) return
      // Read under the lock, not before queueing: a sibling replacement's own `reset` moves the
      // epoch on purpose, and this start still belongs to the session that replacement installed.
      const epoch = this.startEpoch
      await this.startOnce(request, epoch)
    })
    record.promise = attempt
    this.starting = record
    try {
      await attempt
    } finally {
      if (this.starting === record) this.starting = undefined
    }
  }

  /**
   * Whether this session currently holds a process that can take a turn.
   * @returns {boolean} true when a start would be redundant.
   */
  isLive () {
    return this.client !== undefined && this.sessionId !== undefined && !this.client.sawExit
  }

  /**
   * Wait until no `newSession` replacement is being built.
   *
   * A message that arrives in that window belongs to neither conversation: the one it would be
   * delivered to is being retired, and the one replacing it is not open yet. Waiting is what keeps
   * the words from being answered as the old conversation's pending question or queued onto a wire
   * that is about to close.
   *
   * The wait repeats until the slot is empty. One replacement finishing is not the end of the
   * story: a second one queued behind it publishes its own promise, and a caller that stopped at the
   * first would be handed the conversation that second replacement is about to retire.
   * @returns {Promise<void>} settles when no replacement is in flight.
   */
  async waitForReplacement () {
    // Counted, not just awaited: a replacement that has not started yet is already going to retire
    // whatever conversation the one ahead of it installs. Waiting for the promise in `replacing` only
    // covers the one that happens to be running.
    while (this.replacements > 0) {
      await new Promise((resolve) => { this.replacementWaiters.push(resolve) })
    }
  }

  /**
   * Record that one more `newSession` replacement is owed.
   *
   * Counted before the replacement is queued, so a message that arrives between two replacements
   * waits for the second one too. Returns the matching release, which settles the parked callers
   * once the count is back to zero.
   * @returns {() => void} the release for this replacement.
   */
  beginReplacement () {
    this.replacements += 1
    let released = false
    return () => {
      if (released) return
      released = true
      this.replacements -= 1
      if (this.replacements > 0) return
      const waiting = this.replacementWaiters.splice(0)
      for (const wake of waiting) wake()
    }
  }

  /**
   * Run one task with every other start of this session held back.
   *
   * A start and a `newSession` replacement both end by adopting a process. Run at the same time, the
   * later adoption overwrites the earlier client and that earlier child keeps running with nobody
   * holding it, so the two paths take turns here. A task that throws still hands the turn on, so a
   * failed start releases the next one instead of wedging every later call.
   * @param {() => Promise<unknown>} task - the start or replacement to run.
   * @returns {Promise<unknown>} whatever the task returned.
   */
  withStartLock (task) {
    if (this.startLockHeld === false) {
      this.startLockHeld = true
      return this.runLocked(task)
    }
    return new Promise((resolve, reject) => {
      this.startWaiters.push({ task, resolve, reject })
    })
  }

  /**
   * Run one task while holding the start turn, then hand it to whoever is waiting.
   * @param {() => Promise<unknown>} task - the work to run.
   * @returns {Promise<unknown>} whatever the task returned.
   */
  async runLocked (task) {
    try {
      return await task()
    } finally {
      const next = this.startWaiters.shift()
      if (next === undefined) {
        this.startLockHeld = false
      } else {
        // The turn passes straight on: the flag stays held, so a caller arriving now queues behind
        // the work that was already waiting instead of jumping ahead of it.
        this.runLocked(next.task).then(next.resolve, next.reject)
      }
    }
  }

  /**
   * The facts one start was asked for, resolved the way the start itself resolves them.
   * @param {{cwd?: string, resumeSessionId?: string}} request - session facts.
   * @returns {{cwd: string, resumeSessionId: string|undefined}} the effective request.
   */
  describeStartRequest (request = {}) {
    return {
      cwd: request.cwd ?? this.cwd ?? this.config.cwd ?? process.cwd(),
      resumeSessionId: request.resumeSessionId,
    }
  }

  /**
   * Whether a waiting caller can be served by the start already in progress.
   *
   * A field the caller left out means "whatever this session would use", which is exactly what the
   * running start is resolving, so it never conflicts. A field the caller named has to agree with
   * what that start was asked for: reusing a start built for another directory or another
   * conversation would answer this call with the wrong session.
   * @param {{cwd: string, resumeSessionId: string|undefined}} record - the start in progress.
   * @param {{cwd?: string, resumeSessionId?: string}} request - the waiting caller's request.
   * @returns {boolean} true when the running start answers this caller's request too.
   */
  sameStartRequest (record, request) {
    if (request.cwd !== undefined && request.cwd !== record.cwd) return false
    if (request.resumeSessionId !== undefined && request.resumeSessionId !== record.resumeSessionId) return false
    return true
  }

  /**
   * The error a caller gets when it asks for a different start while one is running.
   * @param {{cwd: string, resumeSessionId: string|undefined}} record - the start in progress.
   * @param {{cwd?: string, resumeSessionId?: string}} request - the waiting caller's request.
   * @returns {Error} the error to throw.
   */
  startConflictError (record, request) {
    const wanted = this.describeStartRequest(request)
    return new Error(
      `doubao session is already starting for cwd ${record.cwd}, `
      + `resumeSessionId ${record.resumeSessionId ?? '(new conversation)'}; this call asked for `
      + `cwd ${wanted.cwd}, resumeSessionId ${wanted.resumeSessionId ?? '(new conversation)'}. `
      + 'Wait for that start to settle, then retry',
    )
  }

  /**
   * The body of one start, shared by every `ensureStarted` caller while it is in progress.
   * @param {{cwd?: string, resumeSessionId?: string, model?: string, effort?: string}} request - session facts.
   * @param {number} [epoch] - the lifecycle epoch the caller captured before queueing; defaults to
   *   the current one, which is right for a caller that is not waiting behind anything.
   * @returns {Promise<void>} settles once the session can accept prompts.
   */
  async startOnce (request = {}, epoch = this.startEpoch) {
    this.intentionalStop = false

    // A conversation this plugin opened in an earlier run is still on doubao's side under its id, so
    // a restart reloads it instead of starting over. An id the caller passed wins, and so does one
    // this session is already holding.
    if (request.resumeSessionId === undefined && this.resumeSessionId === undefined && this.recall !== undefined) {
      const remembered = await this.recall()
      this.assertStartCurrent(epoch)
      if (remembered !== undefined) {
        this.resumeSessionId = remembered.sessionId
        this.cwd = remembered.cwd ?? this.cwd
        this.charterVersion = remembered.charterVersion
      }
    }

    const cwd = request.cwd ?? this.cwd ?? this.config.cwd ?? process.cwd()
    // The directory is checked here rather than inside doubao, whose own failure names neither the
    // path nor the caller that supplied it.
    assertUsableCwd('doubao', 'cwd', cwd)
    const resume = request.resumeSessionId ?? this.resumeSessionId
    const retries = Number.isFinite(this.config.startupRetries)
      ? Math.max(0, Math.floor(this.config.startupRetries))
      : STARTUP_RETRIES
    for (let attempt = 1; ; attempt += 1) {
      try {
        // Claimed before the load: a second peer loading the same conversation would read this
        // one's replies, and the failure has to name the holder while it is still visible. A failed
        // attempt releases the claim again, so every attempt has to take it.
        if (resume !== undefined) claimResume(resume, this)
        const prepared = await this.openSession({ cwd, resumeSessionId: resume }, undefined, epoch)
        // A teardown after `openSession` returned but before this adoption would otherwise write the
        // old session back to idle and leak the process that had just opened it.
        if (epoch !== this.startEpoch) {
          await this.disposePrepared(prepared)
          throw startStoppedError()
        }
        await this.adopt(prepared)
        return
      } catch (error) {
        if (!this.startRetryable(error)) throw error
        if (attempt > retries) {
          // The exit's own words say what kept happening; the transport error that carried them
          // ("connection closed") says nothing a caller can act on.
          const exit = error !== null && typeof error === 'object' ? error.startExit : undefined
          const detail = exit === undefined
            ? (error instanceof Error ? error.message : String(error))
            : exitErrorText(exit, classifyExit(exit))
          const id = this.resumeSessionId
          throw new Error(
            `doubao could not be started after ${attempt} attempt${attempt === 1 ? '' : 's'} (${detail}); `
            + 'the local runtime or shared service kept dropping the connection, so retry once it recovers'
            + (id === undefined ? '' : `; the conversation id ${id} is preserved`),
          )
        }
        // The cached "service is up" answer is older than the disconnect that just happened. Asking
        // again is the only way a daemon that stopped meanwhile gets started before the retry, and
        // the retry is exactly the attempt that would otherwise become the service host itself.
        this.runtime?.sharedService?.invalidate?.()
        // The wait runs on the session's own timer seam, which the host owns in DSH and a test
        // compresses; nothing here arms a timer of its own.
        await this.waitForRetry(STARTUP_BACKOFF_MS[Math.min(attempt - 1, STARTUP_BACKOFF_MS.length - 1)])
        if (this.intentionalStop) {
          throw new Error('doubao session stopped while a failed start was waiting to be retried')
        }
      }
    }
  }

  /**
   * Wait out one start retry on the session's own timer, and stop waiting at once when the session
   * is torn down.
   * @param {number} delayMs - how long to wait.
   * @returns {Promise<void>} settles when the delay fires or the session is disposed.
   */
  waitForRetry (delayMs) {
    return new Promise((resolve) => {
      const wake = () => {
        this.retryWaits.delete(wake)
        cancel()
        resolve()
      }
      const cancel = this.schedule(wake, delayMs)
      this.retryWaits.add(wake)
    })
  }

  /**
   * Reject a start whose session has been torn down since the start began.
   * @param {number} epoch - the epoch captured before the start's first await.
   * @returns {void}
   * @throws {Error} when a `dispose` or `reset` has moved the session past that epoch.
   */
  assertStartCurrent (epoch) {
    if (epoch === this.startEpoch) return
    throw startStoppedError()
  }

  /**
   * Reject work queued before the session's owner tore it down.
   *
   * A start waiting behind another one, or a replacement waiting behind another one, is queued for a
   * session that may no longer exist by the time its turn comes. `stopEpoch` counts only the
   * teardowns the owner asked for, so a sibling's own `reset` — which moves `startEpoch` — does not
   * read as that cancellation.
   * @param {number} stopEpoch - the value captured before the work was queued.
   * @returns {void}
   * @throws {Error} when the session was stopped or reset since then.
   */
  assertNotStopped (stopEpoch) {
    if (stopEpoch === this.stopEpoch) return
    throw startStoppedError()
  }

  /**
   * Release a process that was prepared for a session that has since been stopped.
   * @param {{client: object}} prepared - the facts `openSession` returned.
   * @returns {Promise<void>} settles after the process has been reaped.
   */
  async disposePrepared (prepared) {
    this.pendingClients.delete(prepared.client)
    try {
      await prepared.client.dispose({ graceMs: this.config.disposeGraceMs })
    } catch { /* teardown is best effort */ }
  }

  /**
   * Whether a start that just failed may be tried again.
   * @param {unknown} error - the failure `openSession` threw.
   * @returns {boolean} whether another child may be started for the same request.
   */
  startRetryable (error) {
    // Anything of this session that is already on the wire ends the question: a second process
    // would be given a prompt doubao may already have acted on.
    if (this.active !== undefined) return false
    if (this.queue.some(item => item.promptSent === true)) return false
    // A history-only conversation cannot be reloaded by any later attempt; retrying would only
    // spawn processes that hit the same stop_unconfirmed answer.
    if (this.unusable !== undefined) return false
    const exit = error !== null && typeof error === 'object' ? error.startExit : undefined
    return exit !== undefined && classifyExit(exit) === 'shared-service-lost'
  }

  /**
   * Start a child and open or reload one session on it, one start at a time.
   *
   * Every step can fail — handshake timeout, `session/new`, a configured model the agent rejects — so
   * the child is released again on any throw. Otherwise each retry would leave a live doubao process
   * holding a pipe until the plugin unloads. The caller owns the returned client and must either
   * `adopt` it or dispose it.
   *
   * The gate is what keeps several conversations from authenticating against the same account at
   * once: every child this plugin starts shares one local runtime, and concurrent handshakes were
   * the shape that lost the shared service. Only the start is serialized; the turns that follow run
   * in parallel as before.
   * @param {{cwd: string, resumeSessionId?: string}} request - where to start and what to reload.
   * @param {<T>(task: () => Promise<T>) => Promise<T>} [gate] - the gate to start through;
   *   defaults to the one the plugin handed this session.
   * @param {number} [epoch] - the lifecycle epoch this start belongs to; defaults to the current one.
   * @returns {Promise<object>} the opened session's facts.
   */
  async openSession (request, gate = this.startGate, epoch = this.startEpoch) {
    const open = async () => {
      // The gate may hold this task for a long time. A dispose while it was queued has to stop it
      // here, before it starts a child nobody is left to adopt.
      this.assertStartCurrent(epoch)
      const prepared = await this.openSessionNow(request)
      if (epoch !== this.startEpoch) {
        await this.disposePrepared(prepared)
        throw startStoppedError()
      }
      return prepared
    }
    return gate === undefined ? open() : gate(open)
  }

  /**
   * The start itself, with no gate around it.
   * @param {{cwd: string, resumeSessionId?: string}} request - where to start and what to reload.
   * @returns {Promise<object>} the opened session's facts.
   */
  async openSessionNow (request) {
    const epoch = this.startEpoch
    // The shared service is what every ACP child authenticates against, and whichever child hosts it
    // takes the other conversations down when that child is reaped. So this is awaited before the
    // spawn, and a service that cannot be reached fails this start instead of starting a child that
    // would become the host.
    await this.runtime?.sharedService?.ensure?.()
    // A teardown during that wait leaves nobody to adopt the child. The caller checks its own epoch
    // after this returns; this check runs before the spawn, so no child is started for it either.
    this.assertStartCurrent(epoch)
    const client = new AcpClient({
      spawn: this.runtime.spawn,
      timer: this.runtime,
      command: this.config.doubaoExe,
      args: this.config.args,
      cwd: request.cwd,
      graceMs: this.config.disposeGraceMs,
      permission: this.config.permission,
      onPermission: (params) => this.handlePermissionRequest(params),
      onStderr: this.onStderr,
      onSessionUpdate: (params) => this.onUpdate(params),
      onExit: (info) => this.onProcessExit(info, client),
    })
    // From this point until the caller adopts it, the candidate belongs to this session's teardown.
    // A dispose can therefore close the child while `start`, the handshake, or `session/new` is still
    // running, instead of waiting for the start to finish and notice the epoch change.
    this.pendingClients.add(client)
    try {
      // `dispose` may have emptied the set between the caller entering `openSessionNow` and this
      // line; a candidate it already reaped must not spawn a child afterwards.
      if (!this.pendingClients.has(client)) throw startStoppedError()
      await client.start()
      const servers = this.mcpServers()
      const opened = request.resumeSessionId === undefined
        ? await client.newSession({ cwd: request.cwd, mcpServers: servers })
        : await this.reloadOrForget(client, request, servers)
      const prepared = {
        client,
        cwd: request.cwd,
        sessionId: opened.sessionId,
        configOptions: opened.configOptions,
        modes: opened.modes,
        models: opened.models ?? null,
        capabilities: client.capabilities ?? {},
        charterPending: request.resumeSessionId === undefined,
        // A reloaded conversation carries the charter it was opened with. When that text is older
        // than this build's, the short delta goes out with the next turn instead of the whole text.
        charterUpdate: request.resumeSessionId === undefined
          ? false
          : this.charterVersion !== undefined && this.charterVersion !== CHARTER_VERSION,
        charterVersion: CHARTER_VERSION,
        model: opened.configOptions.find(option => option.category === 'model')?.currentValue,
        effort: opened.configOptions.find(option => option.category === 'thought_level')?.currentValue,
        sessionMode: opened.modes?.currentModeId ?? null,
      }
      // The configured model and effort are applied on this new process, so a name doubao does not
      // accept fails while the conversation it is meant to replace is still intact. A doubao that
      // exposes no such option at all is a mismatch worth reporting, not a reason to wedge every
      // later call: the session opens with whatever the agent offers and the fact is recorded.
      await this.applyConfigured(prepared)
      // A dispose during the handshake emptied the pending set and already reaped this child. Do not
      // hand a dead candidate back as if it were usable.
      if (!this.pendingClients.has(client)) throw startStoppedError()
      return prepared
    } catch (error) {
      this.pendingClients.delete(client)
      // The child never became this session's process, so its own exit is not this failure's story:
      // the step that failed is. Record it where `doubao_status` can read it, then reap the child.
      this.lastError = error instanceof Error ? error.message : String(error)
      // The resume id was claimed before the child started. Leaving that claim behind would lock
      // the conversation against every later re-entry until the plugin unloads, so release every
      // claim this peer holds here, same as a close or a crash does.
      releaseResume(this)
      try {
        await client.dispose({ graceMs: this.config.disposeGraceMs })
      } catch { /* the child may already be gone */ }
      // Read after the reap: a child that died on its own keeps the facts that killed it, while one
      // the plugin had to reap reports the teardown instead. Only the first can say the shared
      // service dropped, which is the one start failure worth trying again, so the facts travel
      // with the error and the status line names the exit rather than "connection closed".
      const exit = client.lastExit
      if (exit !== undefined && error !== null && typeof error === 'object') {
        error.startExit = exit
        const classified = classifyExit(exit)
        if (classified === 'shared-service-lost') this.lastError = exitErrorText(exit, classified)
      }
      throw error
    }
  }

  /**
   * Reload the stored conversation, forgetting the id when the agent no longer has that session.
   *
   * A process that dies mid-session leaves `resumeSessionId` naming a conversation the agent cannot
   * reload. Keeping that id makes every later call fail the same way, so the session stays unusable
   * until someone passes `newSession` or closes it. Clearing it here costs one failed call and lets
   * the next one start a fresh conversation; the id stays in the error text, so it can still be
   * supplied explicitly as `resumeSessionId` when it turns out to be recoverable after all. An id the
   * caller supplied is left alone: it is theirs, and our stored conversation may still be loadable.
   * @param {object} client - the client that just started, not yet adopted.
   * @param {{cwd: string, resumeSessionId: string}} request - where to reload and which session.
   * @param {object[]} servers - MCP declarations for the reload.
   * @returns {Promise<object>} the opened session's facts.
   */
  async reloadOrForget (client, request, servers) {
    try {
      return await client.loadSession({
        sessionId: request.resumeSessionId,
        cwd: request.cwd,
        mcpServers: servers,
      })
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      const kind = classifyLoadError(error)
      if (kind === 'login-required') {
        // An expired login says nothing about the conversation itself: the id and the stored pointer
        // stay, so `doubao login` is all the caller has to do before retrying this same call. The
        // claim on the id is released by `openSession`'s failure path, or it would lock the
        // conversation against the retry.
        this.loginRequired = true
        this.lastError = `doubao could not load session ${request.resumeSessionId}: the login has expired`
        throw new Error(
          `doubao could not load session ${request.resumeSessionId}: the login has expired; `
          + 'run doubao login in a terminal and reconnect, then retry with the same session id. '
          + 'The conversation pointer was kept.',
        )
      }
      if (kind === 'stop-unconfirmed') {
        // A history-only conversation cannot start turns again; reloading the same id just hits the
        // same failure. Mark the session so the next call has to opt into a fresh conversation.
        this.unusable = 'stop-unconfirmed'
        // There is no usable process behind this conversation any more; `dead` keeps the row (and
        // its history-only record) instead of letting the first failed call look like a session
        // that never started.
        this.status = 'dead'
        this.lastError = `doubao could not load session ${request.resumeSessionId}: the session is history-only (stop_unconfirmed)`
        // The stored pointer names a conversation doubao has declared history-only: a later run that
        // reloads it can only fail the same way. Drop it when it is the pointer this session owns;
        // an id the caller supplied may not be the one the store is keeping.
        if (this.resumeSessionId === request.resumeSessionId) this.forgetStored()
        throw new Error(
          `doubao could not load session ${request.resumeSessionId}: the session is history-only `
          + '(stop_unconfirmed); start a new conversation with newSession: true.',
        )
      }
      if (kind !== 'session-missing') {
        // An unclassified failure — a dropped shared service, a transport error — is not evidence
        // that the conversation is gone, so the pointer is kept and the caller may simply retry.
        throw new Error(
          `doubao could not reload session ${request.resumeSessionId} (${detail}); `
          + 'the stored conversation is kept, so retry after the service recovers, or start a new one',
        )
      }
      // Forget only the id this session was keeping on its own. An id the caller supplied belongs to
      // them: clearing our pointer for it would discard a conversation that may still be reloadable.
      const own = this.resumeSessionId === request.resumeSessionId
      if (own) {
        this.resumeSessionId = undefined
        releaseResume(this)
        // The stored pointer names a conversation doubao no longer has, so it has to go too: leaving
        // it would make the next run repeat this same failure.
        void this.forget?.()
      }
      throw new Error(
        `doubao could not reload session ${request.resumeSessionId} (${detail}); `
        + (own
            ? 'the id has been forgotten, so the next call starts a new conversation'
            : 'the stored conversation is unchanged, so pass a session id doubao still has or start a new one'),
      )
    }
  }

  /**
   * Take over a session that `openSession` opened.
   *
   * A process already adopted here is released first. Every caller is supposed to arrange that
   * before adopting — a replacement goes through `reset`, a restart has no client at all — so this
   * is the guard that keeps a forgotten path from silently overwriting a live child and leaving it
   * running with nobody holding it.
   * @param {object} prepared - that session's facts.
   * @returns {Promise<void>} settles after any replaced process has been reaped.
   */
  async adopt (prepared) {
    this.pendingClients.delete(prepared.client)
    const previous = this.client
    const previousSessionId = this.sessionId
    this.client = prepared.client
    this.cwd = prepared.cwd
    this.sessionId = prepared.sessionId
    this.configOptions = prepared.configOptions
    this.modes = prepared.modes
    this.models = prepared.models ?? null
    this.capabilities = prepared.capabilities ?? {}
    this.model = prepared.model
    this.effort = prepared.effort
    this.sessionMode = prepared.sessionMode
    // A configured option the agent does not expose was recorded while the session was built; it has
    // to survive adoption or the fact is lost before anyone can read it.
    this.configMismatch = prepared.configMismatch
    this.charterPending = prepared.charterPending === true
    this.charterUpdatePending = prepared.charterUpdate === true
    this.charterVersion = prepared.charterVersion ?? CHARTER_VERSION
    this.resumeSessionId = this.sessionId
    claimResume(this.sessionId, this)
    this.intentionalStop = false
    // The process that just opened this session is healthy: an earlier exit's class, and especially
    // a login requirement the user has since answered, belong to the process that is gone.
    this.lastExit = undefined
    this.loginRequired = false
    // The id has to outlive this process, or the next run opens a new conversation on doubao's side
    // while the old one is still sitting there under its own id. The write is durable before it
    // resolves, and a failure costs only that memory, so adoption does not wait for it.
    void this.remember?.({
      sessionId: this.sessionId,
      cwd: this.cwd,
      charterVersion: this.charterVersion,
    })
    // A process that started and opened a session is healthy; why the previous one died is history,
    // and reporting it as the current state would make every recovery look broken.
    this.lastError = undefined
    this.status = 'idle'
    if (previous === undefined || previous === prepared.client) return
    // The old process is not this session's any more, so its exit must not be read as this
    // session's death: `onProcessExit` ignores a client that is no longer `this.client`, which is
    // already the replacement by now.
    if (previousSessionId !== undefined && previousSessionId !== this.sessionId) {
      const holder = resumeHolders.get(previousSessionId)
      if (holder === this) resumeHolders.delete(previousSessionId)
    }
    try {
      await previous.dispose({ graceMs: this.config.disposeGraceMs })
    } catch { /* teardown is best effort */ }
  }

  async applyOption (category, wanted, target = this, options = {}) {
    return applyOption(this, category, wanted, target, options)
  }

  async applyMode (modeId, target = this, options = {}) {
    return applyMode(this, modeId, target, options)
  }

  async applyConfigEntries (entries, target = this, options = {}) {
    return applyConfigEntries(this, entries, target, options)
  }

  async applyConfigured (target) {
    return applyConfigured(this, target)
  }

  refreshFromOptions (target = this) {
    refreshFromOptions(this, target)
  }

  modelFacts () {
    return modelFacts(this)
  }

  onUpdate (params) {
    handleSessionUpdate(this, params)
  }

  noteChunk (update) {
    noteChunk(this, update)
  }

  relayProgress () {
    relayProgress(this)
  }

  noteBridgePrefix (title) {
    noteBridgePrefix(this, title)
  }

  pokeActivity () {
    pokeActivity(this)
  }

  /**
   * Finish the message being accumulated and keep it as the turn's closing candidate. An empty
   * message is dropped, because it carries no words for the parent to read.
   * @returns {void}
   */
  closeMessage () {
    this.transcript.closeMessage()
  }

  /**
   * The text a settled turn reports: the last message doubao wrote, which is the rule the host
   * applies to a native child's output. A transport that named no message boundaries leaves one
   * message behind, so the fallback reports the whole turn.
   * @returns {string} the closing text.
   */
  closingText () {
    return this.transcript.closingText()
  }

  /**
   * Read the images one call attaches as ACP content blocks.
   * @param {string[]} paths - absolute file paths.
   * @returns {Promise<object[]>} one `image` block per path.
   * @throws when the agent refuses images, a file is missing, or the payload is over its cap.
   */
  async readImages (paths) {
    return readPeerImages(this, paths)
  }

  /**
   * Record and report an unexpected exit of the process this session holds.
   * @param {{code: number|null, signal: string|null, stderr: string}} info - exit facts.
   * @param {object} [client] - the client reporting it.
   * @returns {void}
   */
  onProcessExit (info, client = this.client) {
    // Only the process this session holds can speak for it. A candidate that has not been adopted
    // yet, a client that was already replaced, and an exit that arrives after `dispose` (which has
    // cleared `this.client` and set `dead` itself) all have their failure handled where it happened;
    // reading them as this session's would turn a handshake failure into a crash report, and would
    // let a replaced process overwrite the session that now owns the name.
    if (client !== this.client) return
    // The id and the exit facts are saved before the live id is cleared, so a dead session can still
    // be resumed by name and `doubao_status` can say how it ended.
    this.lastSessionId = this.sessionId ?? this.resumeSessionId
    const classified = classifyExit(info)
    this.lastExit = { code: info.code ?? null, signal: info.signal ?? null, classified, at: Date.now() }
    this.loginRequired = classified === 'login-required'
    // A code 3 exit means the connection to the shared service dropped, so the supervisor's cached
    // "the service is up" answer is older than the drop. Forgetting it makes the next start ask the
    // CLI again, which is the only way a daemon that stopped meanwhile gets restarted before that
    // start turns into the new service host.
    if (classified === 'shared-service-lost') this.runtime?.sharedService?.invalidate?.()
    this.client = undefined
    this.sessionId = undefined
    this.status = 'dead'
    releaseResume(this)
    if (this.pendingAsks.length > 0) {
      // No process is left to answer these questions, so release whoever is blocked on them now
      // rather than leaving each ask to expire on its own budget.
      const stranded = this.pendingAsks.splice(0)
      for (const ask of stranded) ask.deferred.settle({ answer: null, timed_out: true })
    }
    // Messages queued for the dead process have no reader after a restart. Keeping them would hand
    // an instruction the old process may already have acted on back to the new conversation through
    // `check_messages`, so drop the queue here and count what was lost, same as `dispose` does.
    this.steerDropped += this.steerQueue.length
    this.steerQueue = []
    this.steerSeen.clear()
    if (this.intentionalStop) return
    this.lastError = exitErrorText(info, classified)
    // A turn whose prompt already went out has no wire left, and a later process must not be handed
    // the same words: doubao may already have acted on them. The queued turns that never reached
    // the wire keep their own path below.
    this.failSentPrompts()
    // A death is something the parent can read, so a caller blocked in `doubao_wait` is woken here
    // rather than after whatever this path delivers next.
    this.pokeActivity()
    const item = this.active
    const payload = { kind: 'error', text: item?.promptSent === true ? this.sentPromptText() : this.lastError }
    const waiter = this.liveWaiter(item)
    if (waiter === undefined) {
      if (item === undefined) {
        // Nothing was running, so no turn's ending carries this: without a notice of its own, a peer
        // that dies while idle disappears until the parent happens to call it again.
        this.announceIdleExit()
        // Turns queued behind the dead process have no wire left either, and no turn will unwind to
        // notice them.
        this.failQueued(this.lastError ?? 'doubao session stopped')
        return
      }
      this.announceEnding(item, payload, 'error')
      return
    }
    // The caller waiting on this turn reads the exit as its own result, so no notice is owed — and
    // the prompt rejection that follows one tick later must not push the same ending into the
    // session either.
    item.reported = true
    waiter.settle(payload)
  }

  announceIdleExit () {
    announceIdleExit(this)
  }

  /**
   * The error a turn whose prompt already went out ends with.
   *
   * It carries the exit's own reason, says that the turn will not run again, and names the id the
   * caller needs to reload the conversation.
   * @returns {string} the error text.
   */
  sentPromptText () {
    const id = this.resumeSessionId ?? this.lastSessionId
    return `${this.lastError ?? 'doubao session stopped'}; the prompt of this turn was already sent, `
      + 'so it is not replayed on a new process'
      + (id === undefined ? '' : `; the conversation id ${id} is preserved`)
  }

  /**
   * Release every queued turn whose prompt was already sent on the process that just died.
   *
   * The turn ends with the exit's own reason plus the id the caller needs to reload the
   * conversation. Replaying it on a fresh process would repeat whatever doubao already did with it,
   * so nothing here puts it back on the wire.
   * @returns {number} how many turns were released.
   */
  failSentPrompts () {
    const sent = this.queue.filter(item => item.promptSent === true)
    if (sent.length === 0) return 0
    this.queue.splice(0, this.queue.length, ...this.queue.filter(item => item.promptSent !== true))
    const text = this.sentPromptText()
    for (const item of sent) {
      const payload = { kind: 'error', text, stopReason: 'error' }
      for (const waiter of item.waiters) waiter.settle(payload)
      if (item.waiters.length === 0) this.announceEnding(item, payload, 'error')
    }
    return sent.length
  }

  /**
   * Submit one message to the peer.
   * @param {object} request - tool arguments, already validated.
   * @param {string} [request.text] - the message.
   * @param {'await'|'send'} [request.mode] - wait for an outcome or return on acceptance.
   * @param {boolean} [request.interrupt] - cancel the running turn first. Omitted means "cancel when
   *   something is running, unless a question is pending": that message is the answer, not a redirect.
   * @param {boolean} [request.newSession] - discard the current conversation.
   * @param {string} [request.cwd] - working directory for a new session.
   * @param {string} [request.model] - model id for this and later turns.
   * @param {string} [request.effort] - reasoning effort for this and later turns.
   * @param {string} [request.sessionMode] - ACP session mode for this and later turns.
   * @param {Record<string, string|boolean>} [request.config] - generic configuration options.
   * @param {string[]} [request.images] - image files to attach to this turn.
   * @param {string} [request.resumeSessionId] - reload a persisted remote session.
   * @param {string} [request.callId] - caller-supplied id, so a retry of the same call is not repeated.
   * @param {number} [request.waitSeconds] - budget for `await`.
   * @param {AbortSignal} [request.signal] - caller cancellation.
   * @returns {Promise<object>} the outcome.
   */
  async submit (request) {
    const mode = request.mode ?? 'await'
    const text = request.text?.trim() ?? ''
    const imagePaths = Array.isArray(request.images) ? request.images : []
    if (text === '' && imagePaths.length === 0) {
      throw new Error('doubao_send requires a non-empty `message` or at least one `images` entry')
    }
    // Captured before the first await: everything below may wait for another start or for a
    // replacement, and a teardown during that wait means this call was queued for a session that no
    // longer exists. Without it, the waiting caller would start a fresh child after the dispose.
    const stopEpoch = this.stopEpoch

    // Everything below judges the current conversation — which one is live, whether it is
    // history-only, whether it is blocked on a question. A replacement being built is about to
    // change all of that, so a message waits here before any of it is decided. A `newSession` call
    // skips the wait: it is the replacement, and waiting for itself would never end.
    if (request.newSession !== true && this.replacing !== undefined) {
      await this.waitForReplacement()
      // The replacement may have been the last thing this session did: a teardown while this call
      // waited means it must be refused instead of starting a conversation of its own.
      this.assertNotStopped(stopEpoch)
    }

    if (request.newSession === true) {
      // The two options disagree about which conversation to open: `newSession` asks for a fresh one
      // while `resumeSessionId` names an existing one. Silently loading the named conversation would
      // hand back the very history the caller asked to leave behind.
      if (request.resumeSessionId !== undefined) {
        throw new Error(
          'doubao_send: newSession: true and resumeSessionId disagree; '
          + 'pass resumeSessionId without newSession to reload that conversation, or omit it to start fresh',
        )
      }
      // Build the replacement before releasing anything: a model or effort doubao rejects must cost
      // the existing conversation nothing, so the old process keeps running until the new session is
      // open and configured.
      const cwd = request.cwd ?? this.cwd ?? this.config.cwd ?? process.cwd()
      // The replacement takes the same turn as an ordinary start. Both end by adopting a process, so
      // running them at once would let the later adoption overwrite the earlier client and leave
      // that child running with nobody holding it.
      // Counted before it is queued: a message arriving now has to wait for this replacement even
      // though it has not started, and for any sibling queued behind it.
      const releaseReplacement = this.beginReplacement()
      const replacing = this.withStartLock(async () => {
        this.assertNotStopped(stopEpoch)
        const epoch = this.startEpoch
        const prepared = await this.openSession({ cwd, resumeSessionId: request.resumeSessionId }, undefined, epoch)
        try {
          if (epoch !== this.startEpoch) throw startStoppedError()
          await this.reset(prepared.client)
          // A concurrent teardown may have reaped the replacement while the old process was being
          // stopped. It must not be adopted as a live session after that.
          if (!this.pendingClients.has(prepared.client)) throw startStoppedError()
          await this.adopt(prepared)
        } catch (error) {
          // The replacement never became this session's process, so it is reaped here rather than
          // left running behind a conversation nobody points at.
          await this.disposePrepared(prepared)
          throw error
        }
      })
      // Published before the first await: a message that arrives meanwhile would otherwise be put on
      // the wire of the very process this replacement is about to retire.
      this.replacing = replacing
      try {
        await replacing
      } finally {
        releaseReplacement()
        if (this.replacing === replacing) this.replacing = undefined
      }
    } else if (this.unusable !== undefined) {
      // A history-only session cannot take another turn. Reloading it would only reproduce the same
      // stop_unconfirmed failure, so the caller has to opt into a new conversation explicitly.
      throw new Error(
        'doubao session is unusable after stop_unconfirmed: the conversation is history-only; '
        + 'start a new conversation with newSession: true',
      )
    }
    // A message that reaches a peer blocked on a question is that question's answer; cancelling is what
    // the caller has to ask for explicitly, or every answer would end the turn it was meant to continue.
    // Everything else interrupts by default: ACP has no mid-turn input, so a message that does not
    // interrupt waits for the whole turn to end, which is not what "send it now" means.
    const interrupt = request.interrupt ?? (this.pendingAsks.length > 0 ? false : this.config.interruptByDefault !== false)
    const wasRunning = this.status === 'running' || this.status === 'asking'
    const interrupted = interrupt === true && wasRunning
    let confirmed
    if (interrupted) {
      confirmed = (await this.cancelActive()).confirmed
      if (confirmed === false) {
        // Sending into a session whose stop was never confirmed is how a conversation ends up
        // history-only. The message stays unsent so the caller can queue it instead, retry, or start
        // a new conversation — none of which the plugin may choose on its own.
        throw new Error(
          'doubao did not confirm the stop; the message was not sent. '
          + 'Retry with interrupt: false to queue it, or start a new conversation with newSession: true.',
        )
      }
    }

    if (this.pendingAsks.length > 0) {
      // One message answers one question: the oldest is served, so two questions asked in the same
      // step are answered by two messages in the order they were asked.
      const ask = this.pendingAsks.shift()
      if (this.active === undefined || this.client === undefined) {
        // The turn or the process ended while the question was pending, so the answer has no reader.
        // Drop the stale request and let this message take the normal restart path below.
        ask.deferred.settle({ answer: null, timed_out: true })
      } else {
        ask.deferred.settle({ answer: text, timed_out: false })
        // A second question asked in the same step is still waiting for the parent, so answering one
        // does not make the peer free of questions.
        this.status = this.pendingAsks.length > 0 ? 'asking' : 'running'
        // Answering a pending question is delivery, not waiting: `send` must still return at once.
        if (mode === 'send') {
          return { kind: 'accepted', queued: false, sessionId: this.sessionId ?? this.resumeSessionId }
        }
        const waiter = this.attachWaiter(this.active)
        return this.awaitWaiter(waiter, request)
      }
    }

    await this.ensureStarted(request)
    // A live session is not restarted for a later call, so an explicit model, effort, mode, or config
    // entry has to be applied through the session's configuration instead of at startup.
    if (request.model !== undefined) await this.applyOption('model', request.model)
    if (request.effort !== undefined) await this.applyOption('thought_level', request.effort)
    if (request.sessionMode !== undefined) await this.applyMode(request.sessionMode)
    if (request.config !== undefined) await this.applyConfigEntries(request.config)

    const images = imagePaths.length === 0 ? [] : await this.readImages(imagePaths)
    if (mode === 'send') {
      const busy = this.active !== undefined
      const item = { text, images, waiters: [] }
      if (this.structuredCarry !== undefined) {
        item.structured = this.structuredCarry
        this.structuredCarry = undefined
      }
      // One id per message, shared by the mid-turn copy and the queued turn: whichever reads it
      // first, the other must not deliver it again.
      const steerId = this.rememberSteer(text, request.callId, busy)
      if (steerId !== undefined) item.steerId = steerId
      this.enqueue(item)
      this.pump()
      return {
        kind: 'accepted',
        queued: this.active !== item,
        // The conversation id is known as soon as the session is open, and it is the one thing a
        // caller needs when the process dies before anyone asked for its status.
        sessionId: this.sessionId ?? this.resumeSessionId,
        ...interrupted ? { interrupted: true, confirmed } : {},
      }
    }

    const item = { text, images, waiters: [] }
    if (this.structuredCarry !== undefined) {
      item.structured = this.structuredCarry
      this.structuredCarry = undefined
    }
    this.enqueue(item)
    const waiter = this.attachWaiter(item)
    this.pump()
    const outcome = await this.awaitWaiter(waiter, request)
    return interrupted ? { ...outcome, interrupted: true, confirmed } : outcome
  }

  /**
   * Keep one message the parent sent while a turn was running, for `check_messages` to hand over.
   *
   * This is the only way a message reaches a turn already on the wire: ACP has no input channel
   * mid-turn, so the peer has to ask. A message that arrives while nothing runs needs no copy here,
   * because it becomes the next turn's own text.
   * @param {string} text - the message.
   * @param {string} [callId] - caller-supplied id, which makes a retry idempotent.
   * @param {boolean} busy - whether a turn was running when the message arrived.
   * @returns {void}
   */
  rememberSteer (text, callId, busy) {
    if (busy === false) return undefined
    if (this.config.steerOnBusy === false) return undefined
    if (text.trim() === '') return undefined
    const id = typeof callId === 'string' && callId !== '' ? callId : randomUUID()
    if (this.steerSeen.has(id)) return undefined
    this.steerSeen.add(id)
    if (this.steerSeen.size > CALL_ID_MEMORY) {
      const [oldest] = this.steerSeen
      this.steerSeen.delete(oldest)
    }
    const limit = Number.isFinite(this.config.steerQueueLimit) ? this.config.steerQueueLimit : 20
    if (this.steerQueue.length >= limit) {
      this.steerQueue.shift()
      this.steerDropped += 1
    }
    this.steerQueue.push({ id, text, at: Date.now() })
    return id
  }

  /**
   * Take one message back out of the mid-turn queue, because the turn it was queued behind has
   * become the turn carrying it.
   *
   * Left in place, the peer would read its own current instruction through `check_messages` and treat
   * it as a new one from the parent.
   * @param {string} id - the message id.
   * @returns {void}
   */
  dropSteer (id) {
    const index = this.steerQueue.findIndex(entry => entry.id === id)
    if (index >= 0) this.steerQueue.splice(index, 1)
  }

  /**
   * Hand every unread mid-turn message to the peer, in arrival order.
   *
   * Reading one settles it: the queued turn that would have carried the same words is marked as
   * already delivered, because an instruction doubao has acted on must not run a second time as a
   * turn of its own.
   * @returns {{messages: {id: string, text: string}[], count: number}} what was waiting.
   */
  takeSteerMessages () {
    const taken = this.steerQueue.splice(0)
    const ids = new Set(taken.map(entry => entry.id))
    if (ids.size > 0) {
      for (const item of this.queue) {
        if (item.steerId !== undefined && ids.has(item.steerId)) item.deliveredAsSteer = true
      }
    }
    const messages = taken.map(entry => ({ id: entry.id, text: entry.text }))
    return { messages, count: messages.length }
  }

  /**
   * Register a waiter on the turn that will carry this message.
   * @param {{waiters: object[]}} [item] - queued item, or the active turn when omitted.
   * @returns {{settled: boolean, promise: Promise<unknown>, settle: (value: unknown) => void, turn: object}}
   *   the waiter, tagged with the turn that owns it.
   */
  attachWaiter (item) {
    const waiter = new Deferred()
    const target = item ?? this.active
    if (target === undefined) {
      waiter.settle({ kind: 'error', text: 'no turn to attach to' })
      return waiter
    }
    waiter.turn = target
    target.waiters.push(waiter)
    return waiter
  }

  /**
   * The waiter that would still read a message or a closing text from one turn, if any.
   *
   * Every path that hands something to a caller has to agree on who is listening: a caller that
   * stops waiting takes its waiter off the turn, and the wake-up a cancellation registers carries
   * `listening: false` because it only wants to be woken. Neither may count as a reader.
   * @param {object} [item] - the turn to inspect; defaults to the active one.
   * @returns {object|undefined} the first waiter on that turn that is still listening.
   */
  liveWaiter (item = this.active) {
    return item?.waiters.find(waiter => !waiter.settled && waiter.listening !== false)
  }

  /**
   * Race a waiter against the caller's budget and its cancellation.
   *
   * A caller that gives up on the turn also stops the work it asked for: `cancelOnAbort` turns the
   * abort into `session/cancel`, so the peer is not left working on something nobody will read.
   * @param {object} waiter - registered waiter.
   * @param {{waitSeconds?: number, signal?: AbortSignal}} request - caller options.
   * @returns {Promise<object>} outcome.
   */
  async awaitWaiter (waiter, request) {
    const seconds = Math.max(1, request.waitSeconds ?? this.config.waitSeconds)
    let cancelTimeout
    const timeout = new Promise((resolve) => {
      cancelTimeout = this.schedule(() => resolve(this.abandonWaiter(waiter, { kind: 'timeout' })), seconds * 1000)
    })
    let onAbort
    const aborted = new Promise((resolve) => {
      if (request.signal === undefined) return
      const outcome = { kind: 'timeout', text: 'caller cancelled' }
      onAbort = () => {
        if (this.config.cancelOnAbort !== false) void this.cancelActive()
        resolve(this.abandonWaiter(waiter, outcome))
      }
      if (request.signal.aborted) onAbort()
      else request.signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const outcome = await Promise.race([waiter.promise, timeout, aborted])
      // A crash clears the live id before the waiter is settled; the resume id still names the
      // conversation, so the caller of a failed or timed-out turn can reload it.
      return { ...outcome, sessionId: this.sessionId ?? this.resumeSessionId }
    } finally {
      cancelTimeout?.()
      if (onAbort !== undefined) request.signal?.removeEventListener?.('abort', onAbort)
    }
  }

  /**
   * Stop waiting on a turn: settle the waiter with the caller's own outcome and take it off the turn.
   *
   * An unsettled waiter reads as "a caller is still listening" to `finishTurn`, `message_parent` and
   * `ask_parent` alike, so a caller that gives up has to mark its waiter settled and drop it. Left in
   * place, it suppresses the turn's closing text — the parent then gets neither the tool result nor
   * the settlement notice.
   * @param {object} waiter - the waiter this call registered.
   * @param {{kind: string, text?: string}} outcome - what the caller gets instead of the turn.
   * @returns {object} that same outcome, for the racing promise.
   */
  abandonWaiter (waiter, outcome) {
    const turn = waiter.turn
    if (turn !== undefined) {
      const index = turn.waiters.indexOf(waiter)
      if (index >= 0) turn.waiters.splice(index, 1)
    }
    waiter.settle(outcome)
    return outcome
  }

  /**
   * Compose the text one turn is sent with.
   *
   * The charter is carried by the item, not by the session: a turn the agent rejected as busy goes
   * back into the queue, and the retry has to send the same text or the conversation is opened
   * without its identity. A reloaded conversation whose charter is out of date gets the short delta
   * instead of the whole text a second time.
   * @param {object} item - the queued turn.
   * @returns {string} the prompt text.
   */
  composePrompt (item) {
    return composePrompt(this, item)
  }

  composePromptWithPrefix (item) {
    return composePromptWithPrefix(this, item)
  }

  enqueue (item) {
    enqueue(this, item)
  }

  dropDeliveredQueue () {
    dropDeliveredQueue(this)
  }

  /**
   * Start the next queued turn if the wire is free.
   * @returns {void}
   */
  pump () {
    if (this.active !== undefined) return
    this.dropDeliveredQueue()
    if (this.queue.length === 0) return
    if (this.client === undefined || this.sessionId === undefined) {
      // The process this queue belonged to is gone. Waiting for a reply that cannot arrive would hold
      // every caller until its budget runs out, so they are told now.
      this.failQueued(this.lastError ?? 'doubao session stopped')
      return
    }
    const item = this.queue.shift()
    this.active = item
    this.status = 'running'
    // A new turn starts its own delivery ledger: the ids that made a retry idempotent belong to the
    // turn that served them, and a message repeated in a later turn is a new message.
    this.seenCallIds.clear()
    // This turn's own text is not news to it, so the mid-turn copy is retired with it.
    if (item.steerId !== undefined) this.dropSteer(item.steerId)
    this.transcript.reset()
    this.lastActivityAt = Date.now()

    const body = this.composePromptWithPrefix(item)

    // From here on the words are on the wire. A process that dies after this point must not be
    // handed the same turn again, so the turn carries the fact for the exit path to read.
    item.promptSent = true
    this.client.prompt({ sessionId: this.sessionId, text: body, images: item.images })
      .then((result) => {
        // The charter reached the agent with this turn, so no later turn needs to carry it again.
        this.charterPending = false
        this.charterUpdatePending = false
        // The prefix note is only spent if this turn actually carried it: it is composed when the turn
        // starts, and a turn that starts between learning the prefix and sending it would otherwise
        // clear the debt without paying it.
        if (item.bridgeNote === true) this.bridgePrefixPending = false
        this.finishTurn(
          { kind: 'finished', stopReason: result?.stopReason ?? 'end_turn' },
          item,
        )
      })
      .catch((error) => {
        if (isSessionBusy(error)) {
          this.retryBusy(item)
          return
        }
        if (classifyPromptError(error) === 'stop-unconfirmed') {
          this.failStopUnconfirmed(item)
          return
        }
        this.finishTurn({ kind: 'error', text: error instanceof Error ? error.message : String(error) }, item)
      })
      .finally(() => {
        // The busy path released this turn and kept it queued; only a settled turn is still ours.
        if (this.active !== item) return
        this.active = undefined
        // A crash already recorded `dead` for this session; writing `idle` over it would report a
        // session with no process as available again, and `maxLiveSessions` would count it as live.
        if (this.status !== 'dead') this.status = this.pendingAsks.length === 0 ? 'idle' : 'asking'
        this.pump()
      })
  }

  /**
   * Release every turn still queued because there is no process left to run it.
   * @param {string} text - why they are being released.
   * @returns {number} how many turns were released.
   */
  failQueued (text) {
    return failQueued(this, text)
  }

  retryBusy (item) {
    retryBusy(this, item)
  }

  /**
   * End a session whose stop was never confirmed.
   *
   * Doubao answers an unconfirmed stop by declaring the conversation history-only: the process is
   * alive but no new turn will ever start on it. Treating that as an ordinary turn error would
   * return the session to idle and pump the next message into the same internal error, so the
   * session is marked dead and unusable, the active turn and every queued turn end with the
   * newSession instruction, and the child is reaped. The resume id is kept for the record, but the
   * `submit` guard stops anyone from reloading it without an explicit newSession.
   * @param {object} item - the turn whose prompt was rejected.
   * @returns {void}
   */
  failStopUnconfirmed (item) {
    // A rejection that arrives after this turn was replaced belongs to the old conversation: it must
    // not kill the session a newSession call has already adopted, same as `finishTurn`'s own guard.
    if (this.active !== item) return
    this.unusable = 'stop-unconfirmed'
    this.lastError = 'doubao reported stop_unconfirmed: the stop was never confirmed and the session '
      + 'is history-only; start a new conversation with newSession: true'
    // `dead` first: the finally block of the pump and `failQueued` itself only write a status when
    // the session is not dead, so no later bookkeeping can talk this session back to life.
    this.status = 'dead'
    const client = this.client
    this.client = undefined
    this.sessionId = undefined
    releaseResume(this)
    // A history-only conversation is not reloadable, so the durable pointer has to go with the
    // process. `resumeSessionId` stays in memory only for the record and for `doubao_status`.
    this.forgetStored()
    this.intentionalStop = true
    this.steerDropped += this.steerQueue.length
    this.steerQueue = []
    this.steerSeen.clear()
    if (this.pendingAsks.length > 0) {
      const stranded = this.pendingAsks.splice(0)
      for (const ask of stranded) ask.deferred.settle({ answer: null, timed_out: true })
    }
    this.finishTurn({
      kind: 'error',
      text: 'doubao reported stop_unconfirmed: the stop was never confirmed, so this session is '
        + 'history-only and cannot start new turns. Start a new conversation with newSession: true.',
    }, item)
    this.failQueued('doubao session is unusable after stop_unconfirmed; '
      + 'start a new conversation with newSession: true')
    // Reaping is best effort: the exit that follows must not re-enter this session's bookkeeping,
    // which is why `this.client` was already cleared and the stop marked intentional.
    void client?.dispose({ graceMs: this.config.disposeGraceMs }).catch(() => {})
  }

  /**
   * Compose the charter for this session's current facts.
   *
   * Effort, ACP session mode and the wake policy each travel as their own field: the charter states
   * them separately, and a value the caller never set must read as the agent's own default rather
   * than borrow another field's name. The permission line is generated from the policy this plugin
   * actually applies, because `-y` in doubao's arguments says nothing about how a request that still
   * arrives is answered here.
   * @returns {string} charter text.
   */
  charterTextNow () {
    return charterText({
      parentName: this.parentName,
      cwd: this.cwd ?? '',
      permission: permissionSentence({
        permission: this.config.permission,
        approvalFallback: this.config.approvalFallback,
        args: this.config.args,
      }),
      model: this.model ?? this.config.model ?? '(agent default)',
      reasoningEffort: this.effort ?? this.config.effort ?? '(agent default)',
      sessionMode: this.sessionMode ?? '(agent default)',
      wakeParentOnMessage: this.config.wakeParentOnMessage,
    })
  }

  /**
   * Answer one ACP permission request under this peer's policy.
   *
   * `ask` hands the request to the host's approval service, which needs an open parent turn; a turn a
   * background `send` started has none, so the request is answered by `approvalFallback` instead and
   * the reason is kept for `doubao_status`.
   * @param {object} params - `session/request_permission` parameters.
   * @returns {Promise<object>} the ACP response.
   */
  async handlePermissionRequest (params) {
    return handlePermissionRequest(this, params)
  }

  fallbackPermission (options) {
    return fallbackPermission(this, options)
  }

  finishTurn (outcome, item = this.active) {
    finishTurn(this, outcome, item)
  }

  announceEnding (item, payload, kind, extras = {}) {
    announceEnding(this, item, payload, kind, extras)
  }

  /**
   * Cancel the running turn and wait for the wire to clear.
   * @returns {Promise<{confirmed: boolean, state: string}>} whether the agent confirmed the stop by
   *   settling the active turn within the confirmation budget. A turn that ended history-only after
   *   the cancel counts as unconfirmed.
   */
  async cancelActive () {
    if (this.client === undefined || this.sessionId === undefined) {
      return { confirmed: true, state: this.status }
    }
    // No active turn — for example inside a busy-retry backoff window, where the turn is back in the
    // queue — means there is nothing to wait for. Passing an already-resolved promise instead would
    // read as an immediate timeout and report a healthy session as an unconfirmed stop.
    const settled = this.active === undefined
      ? undefined
      : new Promise((resolve) => {
          // A wake-up, not a reader: it must not make `finishTurn` treat this turn as carried.
          const waiter = { settled: false, listening: false, promise: Promise.resolve(), settle: (payload) => resolve(payload) }
          this.active.waiters.push(waiter)
        })
    let confirmed = true
    try {
      const waited = await this.client.cancelAndWait({ sessionId: this.sessionId, until: settled })
      confirmed = waited.confirmed
    } catch { confirmed = false }
    // A turn the cancel pushed into stop_unconfirmed settled, but it settled into a session that can
    // never start another turn; that is not the confirmation the caller was waiting for.
    if (this.unusable !== undefined) confirmed = false
    if (this.pendingAsks.length > 0) {
      // The cancelled turn will ask nothing more, so every question it left open is released without
      // an answer rather than being read as one.
      const cancelled = this.pendingAsks.splice(0)
      for (const ask of cancelled) ask.deferred.settle({ answer: null, timed_out: false })
    }
    return { confirmed, state: this.status }
  }

  /**
   * Handle one MCP tool call arriving from the peer.
   * @param {string} name - tool name.
   * @param {Record<string, unknown>} args - tool arguments.
   * @returns {Promise<object>} tool result payload.
   */
  async handleToolCall (name, args) {
    if (name === 'message_parent') return handleMessageParent(this, args)
    if (name === 'ask_parent') return handleAskParent(this, args)
    if (name === 'check_messages') return handleCheckMessages(this, args)
    if (name === 'submit_result') return handleSubmitResult(this, args)
    throw new Error(`unknown bridge tool: ${name}`)
  }

  deliver (lead, text) {
    return deliver(this, lead, text)
  }

  deliverSettlement (text, stopReason, options = {}) {
    return deliverSettlement(this, text, stopReason, options)
  }

  push (message, how) {
    return push(this, message, how)
  }

  /**
   * Block until this peer does something the parent can read, or the budget runs out.
   *
   * The native `wait_agent` waits on the caller's own next-step inbox and answers only whether it
   * timed out; the words keep their own delivery path and are not consumed by the wait. This does the
   * same: it is a way to stop polling `doubao_status`, not a second inbox.
   * @param {{seconds?: number, signal?: AbortSignal}} [request] - budget and cancellation.
   * @returns {Promise<{timedOut: boolean, state: string, sessionId?: string}>} the outcome.
   */
  async waitForActivity (request = {}) {
    const seconds = Math.max(1, request.seconds ?? this.config.waitSeconds)
    const deferred = new Deferred()
    this.activityWaiters.push(deferred)
    const cancel = this.schedule(() => {
      const index = this.activityWaiters.indexOf(deferred)
      if (index >= 0) this.activityWaiters.splice(index, 1)
      deferred.settle({ timedOut: true })
    }, seconds * 1000)
    let onAbort
    const cancelled = new Promise((resolve) => {
      if (request.signal === undefined) return
      onAbort = () => resolve({ timedOut: true })
      if (request.signal.aborted) onAbort()
      else request.signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const outcome = await Promise.race([deferred.promise, cancelled])
      return {
        timedOut: outcome.timedOut === true,
        state: this.status,
        ...this.sessionId === undefined ? {} : { sessionId: this.sessionId },
      }
    } finally {
      cancel()
      if (onAbort !== undefined) request.signal?.removeEventListener?.('abort', onAbort)
      const index = this.activityWaiters.indexOf(deferred)
      if (index >= 0) this.activityWaiters.splice(index, 1)
    }
  }

  /**
   * Stop the turn that is running and keep whatever was queued behind it.
   *
   * The native `interrupt_agent` has the same scope: the current turn ends, the queue survives, and
   * the peer can be given more work afterwards.
   * @returns {Promise<{interrupted: boolean, confirmed: boolean, state: string}>} whether a turn was
   *   running, and whether its stop was confirmed. Nothing to stop counts as confirmed.
   */
  async interruptTurn () {
    const running = this.status === 'running' || this.status === 'asking'
    if (running) {
      const { confirmed } = await this.cancelActive()
      return { interrupted: true, confirmed, state: this.status }
    }
    return { interrupted: false, confirmed: true, state: this.status }
  }

  /**
   * Drop the current conversation and start clean.
   * @param {object} [exemptClient] - a replacement client prepared by the caller; the teardown
   *   leaves it alive so the caller can adopt it after this reset.
   * @returns {Promise<void>} settles after the old process is gone.
   */
  async reset (exemptClient) {
    const epoch = this.startEpoch
    // The replacement this reset was called to install is not part of the old session being torn
    // down; `dispose` must leave it in the pending set so the caller can adopt it afterwards.
    await this.dispose({ keep: exemptClient, internal: true })
    // A second teardown while the first one was in flight owns the session now: the replacement
    // prepared for this reset must not revive what that teardown just stopped.
    if (this.startEpoch !== epoch + 1) throw startStoppedError()
    // A start that began while the old process was shutting down may already have adopted a client.
    // That session is newer than this reset; clearing its state or writing `new` over its status
    // would report the live conversation as an empty one.
    if (this.client !== undefined || this.sessionId !== undefined) throw startStoppedError()
    // `resumeSessionId` outlives a dispose so a crash can be recovered; an explicit reset must
    // forget it, or the "new" session silently reloads the conversation it was meant to drop.
    this.resumeSessionId = undefined
    this.unusable = undefined
    this.charterPending = false
    this.charterUpdatePending = false
    this.charterVersion = undefined
    this.steerQueue = []
    this.structuredCarry = undefined
    this.closingSource = undefined
    this.usage = undefined
    this.lastTool = undefined
    this.toolCalls = 0
    this.planTail = []
    this.imagesUnavailable = undefined
    // The prefix doubao uses for MCP tool names does not change with the conversation, but a fresh
    // session has not been told it yet.
    this.bridgePrefixPending = this.bridgePrefix !== undefined
    void this.forget?.()
    // The recorded error belongs to the process that just went away; a fresh conversation must not
    // report it as if the new one were already failing.
    this.lastError = undefined
    this.status = 'new'
  }

  /**
   * Drop the stored conversation pointer without touching the live process.
   *
   * A close is the one ending that says this conversation is over: a crash keeps the id so the next
   * call can reload it, while a close must leave nothing behind for the next run to pick up.
   * @returns {void}
   */
  forgetStored () {
    void this.forget?.()
  }

  /**
   * Kill the child and forget the session.
   * @param {{keep?: object, internal?: boolean}} [options] - `keep` is a candidate client this
   *   teardown must not reap; `internal` marks the teardown `reset` performs for itself, which does
   *   not count as the owner ending the session.
   * @returns {Promise<void>} settles after the process is gone.
   */
  async dispose (options = {}) {
    const epoch = this.startEpoch + 1
    this.startEpoch = epoch
    // `reset` is the session replacing its own conversation, not its owner ending it: work queued
    // behind that reset is still wanted, while work queued behind a real teardown is not.
    if (options.internal !== true) this.stopEpoch += 1
    this.intentionalStop = true
    const client = this.client
    this.client = undefined
    this.sessionId = undefined
    releaseResume(this)
    // A start in progress is an orphan once this teardown begins. Clearing the shared attempt lets a
    // caller that arrives now start afresh instead of waiting on work that is about to be stopped.
    this.starting = undefined
    // Move every candidate child an in-flight `openSessionNow` is preparing into this teardown. They
    // are not adopted yet, so without this list only the later epoch check would reap them — after
    // `dispose` had already returned.
    const pending = [...this.pendingClients].filter(candidate => candidate !== options.keep)
    for (const candidate of pending) this.pendingClients.delete(candidate)
    // Turns still queued or in flight lose their wire here, so their callers are told instead of
    // waiting out a budget for a reply that can no longer arrive.
    const dropped = this.queue.splice(0)
    if (this.active !== undefined) dropped.push(this.active)
    this.active = undefined
    this.steerQueue = []
    this.clearTimers()
    for (const item of dropped) {
      for (const waiter of item.waiters) waiter.settle({ kind: 'error', text: 'doubao session stopped' })
    }
    if (this.pendingAsks.length > 0) {
      const stranded = this.pendingAsks.splice(0)
      for (const ask of stranded) ask.deferred.settle({ answer: null, timed_out: true })
    }
    // A caller blocked in `doubao_wait` waits on a peer that is being torn down; telling it now is
    // the difference between "nothing happened" and "nothing can happen".
    const waiting = this.activityWaiters.splice(0)
    for (const waiter of waiting) waiter.settle({ timedOut: false })
    const reaping = []
    if (client !== undefined) reaping.push(client.dispose({ graceMs: this.config.disposeGraceMs }))
    for (const candidate of pending) {
      if (candidate === client) continue
      reaping.push(candidate.dispose({ graceMs: this.config.disposeGraceMs }))
    }
    await Promise.allSettled(reaping)
    // A concurrent submit may have adopted a new client while the old one was being reaped. Only
    // the teardown that still owns the slot may write its final state; otherwise this snapshot
    // would report a live conversation as dead.
    if (this.startEpoch === epoch && this.client === undefined && this.sessionId === undefined) {
      this.status = 'dead'
    }
  }
}
