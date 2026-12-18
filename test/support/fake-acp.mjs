// A fake ACP agent that answers the real `AcpClient` across a fake child's stdio.
//
// `PeerSession.openSession` builds its own `AcpClient` and takes no client from the outside: the
// only seam the runtime offers is `spawn`. So the fake sits on the far side of that spawn and speaks
// the real ACP wire format — real JSON-RPC requests in, real responses and `session/update`
// notifications out — and the method surface it answers is exactly the subset `AcpClient` calls:
// `initialize`, `session/new`, `session/load`, `session/prompt`, `session/cancel`,
// `session/set_config_option`.
//
// Two consequences of that choice are worth knowing when reading a test:
//
//   - Outgoing requests are validated by the SDK against its own zod schemas, so the payloads here
//     must be shaped like the protocol, not like whatever `peer-session.mjs` happens to read. The
//     SDK dispatches an inbound notification without awaiting it, which is why every `emit*` helper
//     waits one macrotask before returning: a response written in the same tick would let
//     `finishTurn` read the turn text before `onUpdate` has added it.
//   - Responses are not validated, so `newSession` may answer with the option lists below as they
//     are. They are still written per schema, because `peer-session.mjs` reads `category`,
//     `currentValue`, `options`, and `modes.currentModeId` off them.
//
// Cropped against the host `SubprocessHandle`
// (`@deepseek-ai/dsh-subprocess/src/types.ts:169`), for the handle `spawn` returns:
//
//   - `stdin` / `stdout` / `stderr` are optional in the host (`Writable | undefined`,
//     `Readable | undefined`, types.ts:170-175); this fake always owns a `PassThrough` per stream
//     (see `FakeChild` below), so tests never exercise an absent stream.
//   - `control: Duplex | undefined` (types.ts:177) and `collected: SubprocessCollectedOutputs`
//     (types.ts:179) have no counterpart here.
//   - Host `waitForExit(signal?: AbortSignal): Promise<boolean>` (types.ts:195) honours the abort
//     signal; the fake records the call and resolves the existing exit promise, ignoring the
//     signal. Its resolve behaviour is the same whether or not a signal is passed.

import { PassThrough } from 'node:stream'

/** What doubao rejects a second concurrent prompt with. */
const SESSION_BUSY = { code: -32901, message: 'session busy', data: { reason: 'session_busy' } }

/** What doubao's router answers when a stop was never confirmed and the session is history-only. */
export const STOP_UNCONFIRMED = {
  code: -32603,
  message: 'Internal error: Execution could not be confirmed stopped. This session is history-only.',
  data: { reason: 'stop_unconfirmed' },
}

/** What `session/load` answers when the login has expired. */
export const AUTH_REQUIRED = {
  code: -32000,
  message: 'Authentication required: Run doubao login in a terminal and reconnect.',
}

/** Let the SDK's un-awaited notification dispatch run before the next frame is written. */
const flush = () => new Promise((resolve) => setImmediate(resolve))

/**
 * Build one flat `SessionConfigSelectOption`.
 * @param {string} id - config id (`configId` in `session/set_config_option`).
 * @param {string} category - `model`, `thought_level`, `mode`, or a custom name.
 * @param {string[]} values - selectable value ids.
 * @param {string} [currentValue] - active value; defaults to the first.
 * @returns {object} the option.
 */
export function flatSelect (id, category, values, currentValue = values[0]) {
  return {
    id,
    name: id,
    type: 'select',
    category,
    currentValue,
    options: values.map(value => ({ value, name: value })),
  }
}

/**
 * Build one grouped `SessionConfigSelectOption`: its `options` are groups, each holding options.
 * The entries carry no top-level `value`, which is what makes a naive reader report an empty list.
 * @param {string} id - config id.
 * @param {string} category - option family.
 * @param {{group: string, values: string[]}[]} groups - the groups and their values.
 * @param {string} currentValue - active value.
 * @returns {object} the option.
 */
export function groupedSelect (id, category, groups, currentValue) {
  return {
    id,
    name: id,
    type: 'select',
    category,
    currentValue,
    options: groups.map(({ group, values }) => ({
      group,
      name: group,
      options: values.map(value => ({ value, name: value })),
    })),
  }
}

/**
 * The session modes a fake agent starts with.
 * @returns {object} `modes` of a `session/new` response.
 */
function defaultModes () {
  return {
    currentModeId: 'default',
    availableModes: [
      { id: 'default', name: 'Default' },
      { id: 'plan', name: 'Plan' },
    ],
  }
}

/**
 * The config options a fake agent starts with: a flat model list and a flat effort list.
 * @returns {object[]} `configOptions` of a `session/new` response.
 */
function defaultConfigOptions () {
  return [
    flatSelect('model', 'model', ['speed-1', 'deep-9'], 'speed-1'),
    flatSelect('effort', 'thought_level', ['low', 'high'], 'low'),
  ]
}

/**
 * Flatten a select option list, grouped or flat.
 * @param {object[]} entries - option entries.
 * @returns {object[]} flat entries.
 */
function flattenSelect (entries) {
  const flat = []
  for (const entry of entries) {
    if (Array.isArray(entry?.options)) flat.push(...flattenSelect(entry.options))
    else flat.push(entry)
  }
  return flat
}

/**
 * The top-level `models` answer a fake agent starts with, derived from its model option.
 * @param {object[]} [configOptions] - the option list.
 * @returns {object|null} the model surface, or null when no model option exists.
 */
function defaultModels (configOptions = defaultConfigOptions()) {
  const option = configOptions.find(candidate => candidate.category === 'model')
  if (option === undefined) return null
  return {
    currentModelId: option.currentValue,
    availableModels: flattenSelect(option.options ?? []).map(entry => ({
      modelId: entry.value,
      name: entry.name ?? entry.value,
    })),
  }
}

/**
 * The fake ACP agent. Owns the protocol behaviour; every `spawn` gets its own child and streams.
 */
export class FakeAcpAgent {
  /**
   * @param {object} [options] - initial session facts.
   * @param {object[]} [options.configOptions] - options for each `session/new`.
   * @param {object|null} [options.models] - the top-level model catalog each `session/new` reports.
   * @param {object|null} [options.modes] - modes for each `session/new`.
   */
  constructor (options = {}) {
    this.configOptions = options.configOptions ?? defaultConfigOptions()
    this.models = options.models !== undefined ? options.models : defaultModels(this.configOptions)
    this.modes = options.modes ?? defaultModes()
    this.agentCapabilities = options.agentCapabilities ?? {
      promptCapabilities: { image: true, audio: false, embeddedContext: false },
    }

    /** @type {object[]} one entry per spawn, in order. */
    this.children = []
    /** @type {object[]} every spawn spec, in order. */
    this.specs = []
    /** @type {object[]} every request frame the client sent, in order. */
    this.frames = []
    /** @type {object[]} one entry per `session/prompt`, whether answered or not. */
    this.prompts = []
    /** @type {string[]} session id of every `session/cancel` notification. */
    this.cancels = []
    /** @type {object[]} every `session/set_config_option` request parameters. */
    this.setConfigCalls = []
    /** @type {object[]} every `session/set_mode` request parameters. */
    this.setModeCalls = []
    /** @type {object[]} every `session/request_permission` the agent sent, with the client's answer. */
    this.permissionRequests = []
    /** @type {object[]} prompts waiting for `resolvePrompt`. */
    this.held = []
    /** @type {Set<number>} child indexes whose `initialize` fails. */
    this.initializeFailures = new Set()
    /** @type {Set<number>} child indexes whose `session/new` fails. */
    this.sessionNewFailures = new Set()
    /** @type {Map<number, object>} child indexes whose `session/load` fails, with the error to answer. */
    this.loadSessionFailures = new Map()
    /** @type {Map<number, {code: number|null, signal: string|null, stderr: string}>} children that
     *  exit right after answering `initialize`, before `session/new` can complete. */
    this.crashOnStartSpecs = new Map()
    /** @type {Map<number, {count: number, code: number|null, signal: string|null, stderr: string}>}
     *  children that exit once they have reported that many tool calls. */
    this.crashAfterToolsSpecs = new Map()
    /** @type {Map<number, {code: number|null, signal: string|null, stderr: string}>} children that
     *  exit as soon as a `session/prompt` reaches them: a turn whose words are on the wire when the
     *  shared service drops. */
    this.crashOnPromptSpecs = new Map()
    /** When true, a `session/cancel` is recorded but the held prompt is not released: the fake
     *  stands in for an agent that never confirms the stop. */
    this.holdCancels = false
    /** @type {object[]} errors the next prompts are rejected with, in order. */
    this.promptErrors = []
    /** When true, a prompt gets no response until a test calls `resolvePrompt`. */
    this.hold = false
    /** Text streamed as `agent_message_chunk` before an automatic response. */
    this.answerText = ''
    /** The stop reason an automatic or released prompt reports. */
    this.stopReason = 'end_turn'
    /** Called with each prompt as it arrives, before any rejection. */
    this.promptHook = undefined

    this.sessionCounter = 0
  }

  /**
   * Start one fake child.
   * @param {object} spec - the spawn spec `AcpClient` built.
   * @returns {object} its process handle.
   */
  spawn (spec) {
    const child = new FakeChild(this, spec, this.children.length)
    this.children.push(child)
    this.specs.push(spec)
    return child.handle
  }

  /**
   * Make the next spawn's handshake fail.
   * @param {number} [index] - which child, counted from zero.
   * @returns {this} this agent, for chaining.
   */
  failHandshakeOn (index = this.children.length) {
    this.initializeFailures.add(index)
    return this
  }

  /**
   * Make the next spawn's `session/new` fail.
   * @param {number} [index] - which child, counted from zero.
   * @returns {this} this agent, for chaining.
   */
  failNewSessionOn (index = this.children.length) {
    this.sessionNewFailures.add(index)
    return this
  }

  /**
   * Make the next spawn's `session/load` answer the way a real agent answers for a conversation it no
   * longer has.
   * @param {number} [index] - which child, counted from zero.
   * @param {{code: number, message: string, data?: unknown}} [error] - the failure to answer with;
   *   defaults to the "Resource not found" an agent gives for a conversation it lost.
   * @returns {this} this agent, for chaining.
   */
  failLoadSessionOn (index = this.children.length, error = { code: -32602, message: 'Resource not found' }) {
    this.loadSessionFailures.set(index, error)
    return this
  }

  /**
   * Make the next spawn's `session/load` answer the way doubao answers when the login has expired.
   * @param {number} [index] - which child, counted from zero.
   * @returns {this} this agent, for chaining.
   */
  failLoadSessionAuthOn (index = this.children.length) {
    return this.failLoadSessionOn(index, { ...AUTH_REQUIRED })
  }

  /**
   * Make one child exit right after the handshake, before `session/new` completes: the W11 shape of
   * a dispatch whose process dies during startup.
   * @param {number} [index] - which child, counted from zero.
   * @param {{code?: number|null, signal?: string|null, stderr?: string}} [options] - exit facts;
   *   defaults to the shared-service code 3 exit.
   * @returns {this} this agent, for chaining.
   */
  crashOnStart (index = this.children.length, options = {}) {
    this.crashOnStartSpecs.set(index, {
      code: options.code === undefined ? 3 : options.code,
      signal: options.signal ?? null,
      stderr: options.stderr ?? 'auth_unavailable: 运行时与共享服务断开连接，任务已停止。请重试',
    })
    return this
  }

  /**
   * Make one child exit as soon as a `session/prompt` reaches it: the prompt has gone out, so the
   * process dies with the turn already on the wire.
   * @param {number} [index] - which child, counted from zero.
   * @param {{code?: number|null, signal?: string|null, stderr?: string}} [options] - exit facts;
   *   defaults to the shared-service code 3 exit.
   * @returns {this} this agent, for chaining.
   */
  crashOnPrompt (index = this.children.length, options = {}) {
    this.crashOnPromptSpecs.set(index, {
      code: options.code === undefined ? 3 : options.code,
      signal: options.signal ?? null,
      stderr: options.stderr ?? 'auth_unavailable: 运行时与共享服务断开连接，任务已停止。请重试',
    })
    return this
  }

  /**
   * Make one child exit once it has reported that many tool calls: a crash in the middle of a turn
   * that was already working.
   * @param {number} [index] - which child, counted from zero.
   * @param {{count: number, code?: number|null, signal?: string|null, stderr?: string}} options -
   *   how many tool calls to allow, and the exit facts.
   * @returns {this} this agent, for chaining.
   */
  crashAfterTools (index = this.children.length, options = {}) {
    this.crashAfterToolsSpecs.set(index, {
      count: options.count ?? 1,
      code: options.code === undefined ? 3 : options.code,
      signal: options.signal ?? null,
      stderr: options.stderr ?? 'auth_unavailable: 运行时与共享服务断开连接，任务已停止。请重试',
    })
    return this
  }

  /**
   * Reject that many upcoming prompts with doubao's stop-confirmation failure.
   * @param {number} [times] - how many.
   * @returns {this} this agent, for chaining.
   */
  rejectStopUnconfirmed (times = 1) {
    for (let index = 0; index < times; index += 1) this.promptErrors.push({ ...STOP_UNCONFIRMED })
    return this
  }

  /**
   * Reject that many upcoming prompts with the `session_busy` error.
   * @param {number} times - how many.
   * @returns {this} this agent, for chaining.
   */
  queueBusy (times) {
    for (let index = 0; index < times; index += 1) this.promptErrors.push({ ...SESSION_BUSY })
    return this
  }

  /**
   * Reject the next prompt with an arbitrary error.
   * @param {{code: number, message: string, data?: unknown}} error - the JSON-RPC error object.
   * @returns {this} this agent, for chaining.
   */
  queuePromptError (error) {
    this.promptErrors.push(error)
    return this
  }

  /**
   * Stream one assistant text chunk into the current turn.
   * @param {string} text - chunk text.
   * @param {object} [child] - which child; defaults to the last spawned.
   * @param {string} [messageId] - the message this chunk belongs to; omitted for a transport that
   *   reports no boundaries.
   * @returns {Promise<void>} settles after the client has had a chance to dispatch it.
   */
  async emitText (text, child = this.lastChild(), messageId = undefined) {
    child.write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: child.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text },
          ...messageId === undefined ? {} : { messageId },
        },
      },
    })
    await flush()
  }

  /**
   * Report a configuration change the way doubao does mid-turn.
   * @param {object[]} configOptions - the full refreshed option list.
   * @param {object} [child] - which child; defaults to the last spawned.
   * @returns {Promise<void>} settles after the client has had a chance to dispatch it.
   */
  async emitConfigUpdate (configOptions, child = this.lastChild()) {
    this.configOptions = configOptions
    child.write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: child.sessionId,
        update: { sessionUpdate: 'config_option_update', configOptions },
      },
    })
    await flush()
  }

  /**
   * Report a session-mode change the way doubao does mid-turn.
   * @param {string} modeId - the new mode id.
   * @param {object} [child] - which child; defaults to the last spawned.
   * @returns {Promise<void>} settles after the client has had a chance to dispatch it.
   */
  async emitModeUpdate (modeId, child = this.lastChild()) {
    this.modes = { ...this.modes, currentModeId: modeId }
    child.write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: child.sessionId,
        update: { sessionUpdate: 'current_mode_update', currentModeId: modeId },
      },
    })
    await flush()
  }

  /**
   * Answer the oldest held prompt.
   * @param {{stopReason?: string, text?: string}} [options] - how the turn ends, and any last text.
   * @returns {Promise<object>} the prompt that was released.
   */
  async resolvePrompt (options = {}) {
    const prompt = this.held.shift()
    if (prompt === undefined) throw new Error('fake-acp: no prompt is being held')
    if (options.text !== undefined) await this.emitText(options.text, prompt.child)
    prompt.answered = true
    prompt.child.respond(prompt.frame, { stopReason: options.stopReason ?? this.stopReason })
    return prompt
  }

  /**
   * End the oldest held prompt the way an agent answers `session/cancel`.
   * @param {string} [stopReason] - the reason to report.
   * @returns {Promise<boolean>} whether a held prompt was released.
   */
  async cancelHeld (stopReason = 'cancelled') {
    const prompt = this.held.shift()
    if (prompt === undefined) return false
    prompt.answered = true
    prompt.child.respond(prompt.frame, { stopReason })
    await flush()
    return true
  }

  /**
   * Ask the client for permission and wait for its answer.
   * @param {object} params - the request parameters without `sessionId`.
   * @param {object} [child] - which child asks; defaults to the last spawned.
   * @returns {Promise<object>} the client's `session/request_permission` response frame.
   */
  requestPermission (params, child = this.lastChild()) {
    const id = `perm-${this.permissionRequests.length + 1}`
    const answered = new Promise((resolve) => { child.pending.set(id, resolve) })
    this.permissionRequests.push({ params, answered })
    child.write({
      jsonrpc: '2.0',
      id,
      method: 'session/request_permission',
      params: { sessionId: child.sessionId, ...params },
    })
    return answered
  }

  /**
   * Report context usage the way doubao does.
   * @param {{used: number, size: number, cost?: object}} usage - the figures.
   * @param {object} [child] - which child; defaults to the last spawned.
   * @returns {Promise<void>} settles after the client had a chance to dispatch it.
   */
  async emitUsage (usage, child = this.lastChild()) {
    child.write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: child.sessionId,
        update: { sessionUpdate: 'usage_update', ...usage },
      },
    })
    await flush()
  }

  /**
   * Report one tool call, or an update to one, the way doubao does.
   * @param {object} update - `title`, `kind`, `status`, `toolCallId`.
   * @param {'tool_call'|'tool_call_update'} [kind] - which notification to send.
   * @param {object} [child] - which child; defaults to the last spawned.
   * @returns {Promise<void>} settles after the client had a chance to dispatch it.
   */
  async emitToolCall (update, kind = 'tool_call', child = this.lastChild()) {
    child.write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: child.sessionId,
        update: { sessionUpdate: kind, ...update },
      },
    })
    await flush()
    child.toolCallCount += 1
    const crash = this.crashAfterToolsSpecs.get(child.index)
    if (crash !== undefined && child.toolCallCount >= crash.count && !child.exited) {
      child.die(crash)
    }
  }

  /**
   * Report the agent's plan the way doubao does.
   * @param {object[]} entries - plan entries.
   * @param {object} [child] - which child; defaults to the last spawned.
   * @returns {Promise<void>} settles after the client had a chance to dispatch it.
   */
  async emitPlan (entries, child = this.lastChild()) {
    child.write({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: child.sessionId,
        update: { sessionUpdate: 'plan', entries },
      },
    })
    await flush()
  }

  /**
   * The most recently spawned child.
   * @returns {object} that child.
   */
  lastChild () {
    const child = this.children.at(-1)
    if (child === undefined) throw new Error('fake-acp: nothing has been spawned yet')
    return child
  }

  /**
   * Kill the fake process, as a crash would, after writing one stderr line.
   * @param {object} [child] - which child; defaults to the last spawned.
   * @param {string} [line] - the stderr line the plugin will quote in `lastError`.
   * @param {{exitCode?: number|null, signal?: string|null}} [outcome] - exit facts; code 1 by default.
   * @returns {void}
   */
  crash (child = this.lastChild(), line = 'doubao: the agent process died', outcome = {}) {
    child.die({
      code: outcome.exitCode === undefined ? 1 : outcome.exitCode,
      signal: outcome.signal ?? null,
      stderr: line,
    })
  }

  /**
   * Run one prompt to completion: stream the configured text, then report the stop reason.
   * @param {object} prompt - the recorded prompt.
   * @returns {Promise<void>} settles after the response is written.
   */
  async answerPrompt (prompt) {
    if (this.answerText !== '') await this.emitText(this.answerText, prompt.child)
    prompt.answered = true
    prompt.child.respond(prompt.frame, { stopReason: this.stopReason })
  }
}

/** One fake doubao process: the streams, the exit facts, and the calls it received. */
class FakeChild {
  /**
   * @param {FakeAcpAgent} agent - the protocol behaviour shared by every child.
   * @param {object} spec - the spawn spec.
   * @param {number} index - its spawn ordinal.
   */
  constructor (agent, spec, index) {
    this.agent = agent
    this.spec = spec
    this.index = index
    this.sessionId = undefined
    /** How many tool calls this child has reported; `crashAfterTools` counts them. */
    this.toolCallCount = 0
    /** @type {string[]} teardown calls the plugin made on this handle, in order. */
    this.calls = []
    this.exited = false
    this.buffer = ''

    this.stdin = new PassThrough()
    this.stdout = new PassThrough()
    this.stderr = new PassThrough()
    for (const stream of [this.stdin, this.stdout, this.stderr]) stream.on('error', () => {})

    this.done = new Promise((resolve) => { this.resolveDone = resolve })
    this.gone = this.done.then(() => true, () => true)
    /** @type {Map<string, (frame: object) => void>} responses this child is waiting for. */
    this.pending = new Map()
    /** @type {object[]} every request frame this child received, in order. */
    this.frames = []

    this.stdin.setEncoding('utf8')
    this.stdin.on('data', (chunk) => this.ingest(chunk))
    // Closing stdin is how `AcpClient.dispose` asks the child to leave; a real process exits, and
    // so does this one, which keeps a dispose inside its grace period instead of escalating.
    this.stdin.once('finish', () => {
      this.calls.push('stdin.end')
      this.exit({ exitCode: 0, signal: null })
    })

    this.handle = {
      stdin: this.stdin,
      stdout: this.stdout,
      stderr: this.stderr,
      done: this.done,
      // Accept the host's optional abort signal (`SubprocessHandle.waitForExit(signal?)`); the fake
      // ignores it and resolves the existing exit promise, matching its pre-fake resolve behaviour.
      waitForExit: (_signal) => {
        this.calls.push('waitForExit')
        return this.gone
      },
      terminate: () => {
        this.calls.push('terminate')
        this.exit({ exitCode: 1, signal: 'SIGTERM' })
      },
    }
  }

  /**
   * Whether the plugin ever called one teardown method on this handle.
   * @param {'stdin.end'|'terminate'|'waitForExit'} call - the call to look for.
   * @returns {boolean} whether it happened.
   */
  sawCall (call) {
    return this.calls.includes(call)
  }

  /**
   * Split incoming bytes into frames and hand each one to the agent.
   * @param {string} chunk - one read from the client.
   * @returns {void}
   */
  ingest (chunk) {
    this.buffer += chunk
    let newline
    while ((newline = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, newline).trim()
      this.buffer = this.buffer.slice(newline + 1)
      if (line === '') continue
      let frame
      try {
        frame = JSON.parse(line)
      } catch {
        continue
      }
      this.dispatch(frame)
    }
  }

  /**
   * Route one frame: a response to nothing we sent, a notification, or a request.
   * @param {object} frame - the decoded frame.
   * @returns {void}
   */
  dispatch (frame) {
    if (typeof frame?.method !== 'string') {
      // A response to a request this child sent, which only the permission path uses.
      this.settleResponse(frame)
      return
    }
    if (frame.id === undefined) {
      if (frame.method === 'session/cancel') {
        this.agent.cancels.push(frame.params?.sessionId)
        // A real agent answers a cancellation by ending the turn it is in.
        // `holdCancels` stands in for one that never does, which is how an unconfirmed stop is tested.
        if (!this.agent.holdCancels) void this.agent.cancelHeld('cancelled')
      }
      return
    }
    this.agent.frames.push(frame)
    this.frames.push(frame)
    switch (frame.method) {
      case 'initialize':
        this.onInitialize(frame)
        return
      case 'session/new':
        this.onNewSession(frame)
        return
      case 'session/load':
        this.onLoadSession(frame)
        return
      case 'session/prompt':
        this.onPrompt(frame)
        return
      case 'session/set_config_option':
        this.onSetConfigOption(frame)
        return
      case 'session/set_mode':
        this.onSetMode(frame)
        return
      default:
        this.fail(frame, { code: -32601, message: `fake-acp: unsupported method ${frame.method}` })
    }
  }

  /**
   * Resolve the promise waiting on one response id.
   * @param {object} frame - a JSON-RPC response.
   * @returns {void}
   */
  settleResponse (frame) {
    const pending = this.pending.get(frame.id)
    if (pending === undefined) return
    this.pending.delete(frame.id)
    pending(frame)
  }

  /**
   * Answer the handshake.
   * @param {object} frame - the `initialize` request.
   * @returns {void}
   */
  onInitialize (frame) {
    if (this.agent.initializeFailures.has(this.index)) {
      this.fail(frame, { code: -32603, message: 'fake-acp: handshake refused' })
      return
    }
    this.respond(frame, { protocolVersion: 1, agentCapabilities: this.agent.agentCapabilities })
    // The W11 startup failure: the handshake completes, then the process dies before `session/new`.
    const crash = this.agent.crashOnStartSpecs.get(this.index)
    if (crash !== undefined) this.die(crash)
  }

  /**
   * Open a session with this child's own id.
   * @param {object} frame - the `session/new` request.
   * @returns {void}
   */
  onNewSession (frame) {
    if (this.agent.sessionNewFailures.has(this.index)) {
      this.fail(frame, { code: -32603, message: 'fake-acp: session/new refused' })
      return
    }
    this.agent.sessionCounter += 1
    this.sessionId = `fake-session-${this.agent.sessionCounter}`
    this.respond(frame, {
      sessionId: this.sessionId,
      configOptions: this.agent.configOptions,
      modes: this.agent.modes,
      models: this.agent.models,
    })
  }

  /**
   * Reload a session named by the caller.
   * @param {object} frame - the `session/load` request.
   * @returns {void}
   */
  onLoadSession (frame) {
    const failure = this.agent.loadSessionFailures.get(this.index)
    if (failure !== undefined) {
      this.fail(frame, failure)
      return
    }
    this.sessionId = frame.params?.sessionId
    this.respond(frame, {
      configOptions: this.agent.configOptions,
      modes: this.agent.modes,
      models: this.agent.models,
    })
  }

  /**
   * Record a turn, then reject it, hold it, or run it to completion.
   * @param {object} frame - the `session/prompt` request.
   * @returns {void}
   */
  onPrompt (frame) {
    const blocks = frame.params?.prompt ?? []
    const prompt = {
      text: blocks.map(block => block.text ?? '').join(''),
      blocks,
      images: blocks.filter(block => block.type === 'image'),
      frame,
      child: this,
      answered: false,
    }
    this.agent.prompts.push(prompt)
    this.agent.promptHook?.(prompt)
    // The prompt reached the agent, so a process that dies now dies with the turn on the wire.
    const crash = this.agent.crashOnPromptSpecs.get(this.index)
    if (crash !== undefined) {
      prompt.answered = true
      this.die(crash)
      return
    }
    const error = this.agent.promptErrors.shift()
    if (error !== undefined) {
      prompt.answered = true
      this.fail(frame, error)
      return
    }
    if (this.agent.hold) {
      this.agent.held.push(prompt)
      return
    }
    void this.agent.answerPrompt(prompt).catch(() => {})
  }

  /**
   * Switch one option and echo the refreshed list.
   * @param {object} frame - the `session/set_config_option` request.
   * @returns {void}
   */
  onSetConfigOption (frame) {
    const params = frame.params ?? {}
    this.agent.setConfigCalls.push(params)
    const option = this.agent.configOptions.find(candidate => candidate.id === params.configId)
    if (option === undefined) {
      this.fail(frame, { code: -32602, message: `fake-acp: unknown configId ${String(params.configId)}` })
      return
    }
    option.currentValue = params.value
    this.respond(frame, { configOptions: this.agent.configOptions })
  }

  /**
   * Record and apply one mode change.
   * @param {object} frame - the `session/set_mode` request.
   * @returns {void}
   */
  onSetMode (frame) {
    const params = frame.params ?? {}
    this.agent.setModeCalls.push(params)
    const available = this.agent.modes?.availableModes ?? []
    if (available.length > 0 && !available.some(mode => mode.id === params.modeId)) {
      this.fail(frame, { code: -32602, message: `fake-acp: unknown modeId ${String(params.modeId)}` })
      return
    }
    this.agent.modes = { ...this.agent.modes, currentModeId: params.modeId }
    this.respond(frame, {})
  }

  /**
   * Write one JSON-RPC result.
   * @param {object} frame - the request being answered.
   * @param {object} result - its result payload.
   * @returns {void}
   */
  respond (frame, result) {
    this.write({ jsonrpc: '2.0', id: frame.id, result })
  }

  /**
   * Write one JSON-RPC error.
   * @param {object} frame - the request being refused.
   * @param {{code: number, message: string, data?: unknown}} error - the error object.
   * @returns {void}
   */
  fail (frame, error) {
    this.write({ jsonrpc: '2.0', id: frame.id, error })
  }

  /**
   * Write one raw frame to the client.
   * @param {object} frame - the frame.
   * @returns {void}
   */
  write (frame) {
    if (this.exited) return
    this.stdout.write(JSON.stringify(frame) + '\n')
  }

  /**
   * Write one stderr line.
   * @param {string} line - the line, newline included.
   * @returns {void}
   */
  writeStderr (line) {
    if (this.exited) return
    this.stderr.write(line)
  }

  /**
   * Die the way a crashed agent does: write the diagnostic line, then exit.
   * @param {{code: number|null, signal: string|null, stderr: string}} crash - the exit facts.
   * @returns {void}
   */
  die (crash) {
    if (crash.stderr !== '') this.writeStderr(`${crash.stderr}\n`)
    this.exit({ exitCode: crash.code, signal: crash.signal })
  }

  /**
   * End this process: settle `done`, then close stdout so the client's read loop stops.
   * @param {{exitCode: number|null, signal: string|null}} outcome - exit facts.
   * @returns {void}
   */
  exit (outcome) {
    if (this.exited) return
    this.exited = true
    this.resolveDone(outcome)
    this.stdin.removeAllListeners('data')
    this.stdin.on('data', () => {})
    try {
      this.stdout.end()
      this.stderr.end()
    } catch { /* already closed */ }
  }
}
