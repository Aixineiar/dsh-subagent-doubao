/**
 * `doubao_send`: the tool that talks to a persistent doubao conversation.
 *
 * The parameter schema, the canonical output, the execution body, and the model-facing renderer all
 * live here together. `defineTool` compiles the schema and validates every call before `execute`
 * runs, so malformed arguments fail with a path-qualified violation instead of reaching the session
 * layer.
 *
 * @module dsh-subagent-doubao/tools/send
 */

import { defineTool } from '@deepseek-ai/dsh-tools'
import { settlementStopReason } from '../charter.mjs'
import { assertWaitSeconds, compact, normalizeSessionName, sessionKey } from './shared.mjs'

/** `doubao_send` call modes. */
const SEND_MODES = ['await', 'send', 'close']

/** Parameters of `doubao_send`; `defineTool` compiles this into the enforced JSON Schema. */
const SEND_PARAMETERS = {
  message: {
    type: 'string',
    description: 'What to tell doubao. Required unless mode is "close" or you pass `images`.',
  },
  session: {
    type: 'string',
    description: 'Conversation name; separate names run separate doubao processes. Defaults to "default".',
  },
  mode: {
    type: 'string',
    enum: SEND_MODES,
    description:
      'await (default) blocks until doubao settles the turn your message opened, or messages you mid-turn; '
      + 'send returns as soon as doubao accepts the message; close stops the process.',
  },
  newSession: {
    type: 'boolean',
    description: 'Discard the current conversation and start a fresh doubao session. This is the only way its memory is reset.',
  },
  interrupt: {
    type: 'boolean',
    description:
      'Default true: cancel the turn doubao is running so it reads this message now. That turn\'s remaining '
      + 'work is discarded, and messages already queued ahead of this one still run first. Pass false to queue '
      + 'instead: it runs after the running turn ends, and doubao reads it earlier only through its own '
      + 'check_messages. A message that answers a question doubao is blocked on is delivered as the answer '
      + 'whatever this says, unless you pass true explicitly.',
  },
  cwd: {
    type: 'string',
    description: 'Working directory for a new doubao session. Defaults to your own cwd.',
  },
  model: {
    type: 'string',
    description: 'Doubao model id, applied through the session config option and kept for later turns.',
  },
  effort: {
    type: 'string',
    description: 'Reasoning effort (low, high, xhigh), applied the same way as model.',
  },
  sessionMode: {
    type: 'string',
    description:
      'ACP session mode id (for example "default" or "plan"), applied through session/set_mode and kept '
      + 'for later turns.',
  },
  config: {
    type: 'object',
    additionalProperties: true,
    description:
      'Additional ACP configuration options by their own id, each a string or boolean. An unknown id is '
      + 'rejected with the ids doubao does offer.',
  },
  images: {
    type: 'array',
    items: { type: 'string' },
    description:
      'Absolute paths of images to attach to this turn (8 MiB each, 20 MiB total). Only works with a doubao '
      + 'build that advertises image prompt support; doubao 2.39.1 does not, and doubao_status says so after '
      + 'one attempt.',
  },
  resumeSessionId: {
    type: 'string',
    description: 'Reload a doubao session id returned by an earlier call after the process died.',
  },
  waitSeconds: {
    type: 'integer',
    description: 'Budget for mode "await". Defaults to the plugin setting.',
  },
}

/** Canonical output of `doubao_send`. */
const SEND_OUTPUT = {
  type: 'object',
  additionalProperties: false,
  properties: {
    session: { type: 'string' },
    kind: { type: 'string' },
    text: { type: 'string' },
    sessionId: { type: 'string' },
    // Only `kind: "closed"` carries this: a running conversation is reloaded from the live session's
    // own id, and a turn that ended hands its id back in `sessionId`. A close is the one ending where
    // the process is gone and the caller has to keep the id itself.
    resumeSessionId: { type: 'string' },
    unusable: { type: 'string' },
    stopReason: { type: 'string' },
    queued: { type: 'boolean' },
    interrupted: { type: 'boolean' },
    confirmed: { type: 'boolean' },
    structured: { type: 'object', additionalProperties: true },
  },
}

/**
 * Carry out one `doubao_send` call.
 * @param {object} args - arguments already validated against the tool schema.
 * @param {object} deps - plugin wiring plus the call-scoped facts.
 * @param {object} deps.sessions - live sessions by key; the close branch removes its entry.
 * @param {object} deps.config - resolved plugin configuration.
 * @param {(agent: object, name?: string) => object} deps.sessionFor - look up or create a session.
 * @param {(key: string) => Promise<void>} [deps.closeSession] - the plugin's one close path.
 * @param {(key: string) => void} [deps.dropSession] - drop a row whose process never started.
 * @param {(agent: object, signal?: AbortSignal) => Promise<string>} deps.parentCwd - caller's directory.
 * @param {object} deps.agent - the calling Agent.
 * @param {AbortSignal} [deps.signal] - caller cancellation.
 * @returns {Promise<object>} the canonical tool value.
 */
export async function executeSend (args, deps) {
  const agent = deps.agent
  if (agent === undefined) throw new Error('doubao_send requires a calling agent')

  const mode = args.mode ?? 'await'
  if (!SEND_MODES.includes(mode)) {
    throw new Error(`doubao_send: unknown mode ${JSON.stringify(mode)}; expected one of ${SEND_MODES.join(', ')}`)
  }
  const waitSeconds = args.waitSeconds
  assertWaitSeconds(waitSeconds, 'doubao_send')
  const name = normalizeSessionName(args.session)
  if (args.images !== undefined && !Array.isArray(args.images)) {
    throw new Error('doubao_send: `images` must be an array of file paths')
  }
  if (args.config !== undefined) {
    if (args.config === null || typeof args.config !== 'object' || Array.isArray(args.config)) {
      throw new Error('doubao_send: `config` must be an object of option ids to string or boolean values')
    }
    for (const [configId, value] of Object.entries(args.config)) {
      if (typeof value !== 'string' && typeof value !== 'boolean') {
        throw new Error(`doubao_send: config "${configId}" must be a string or a boolean, got ${JSON.stringify(value)}`)
      }
    }
  }

  const key = sessionKey(agent, name)
  if (mode === 'close') {
    // The id is read before the close drops the stored pointer, so the caller still has what a later
    // `resumeSessionId` call needs.
    const existing = deps.sessions.get(key)
    let closed
    // One close path for both callers: it drops the table row, the bridge token, and the stored
    // conversation pointer, so a later run cannot reload the conversation this call stopped.
    if (deps.closeSession !== undefined) {
      closed = await deps.closeSession(key)
    } else {
      if (existing !== undefined) {
        closed = { resumeSessionId: existing.resumeSessionId, unusable: existing.unusable }
        await existing.dispose()
        // A close ends the conversation: leaving the id behind would make the next run reload the very
        // session this call just stopped.
        existing.forgetStored()
        deps.sessions.delete(key)
      }
    }
    // A history-only conversation has no id worth handing back: it cannot be reloaded. The session
    // may already have been dropped from the table by the plugin's close path, so its state is read
    // before that call.
    const detail = typeof closed === 'string' ? { resumeSessionId: closed } : (closed ?? {})
    const unusable = detail.unusable ?? existing?.unusable
    return compact({
      session: name,
      kind: 'closed',
      resumeSessionId: unusable === undefined ? detail.resumeSessionId : undefined,
      unusable,
    })
  }
  if (args.newSession === true && args.resumeSessionId !== undefined) {
    throw new Error(
      'doubao_send: newSession: true and resumeSessionId disagree; '
      + 'pass resumeSessionId without newSession to reload that conversation, or omit it to start fresh',
    )
  }
  const hasImages = Array.isArray(args.images) && args.images.length > 0
  if ((typeof args.message !== 'string' || args.message.trim() === '') && !hasImages) {
    throw new Error('doubao_send requires a non-empty `message` (or at least one `images` entry) unless mode is "close"')
  }

  const session = deps.sessionFor(agent, name)
  const cwd = args.cwd ?? session.cwd ?? deps.config.cwd ?? await deps.parentCwd(agent, deps.signal)
  let outcome
  try {
    outcome = await session.submit({
      text: typeof args.message === 'string' ? args.message : '',
      mode,
      newSession: args.newSession === true,
      interrupt: args.interrupt,
      cwd,
      model: args.model,
      effort: args.effort,
      sessionMode: args.sessionMode,
      config: args.config,
      images: hasImages ? args.images : undefined,
      resumeSessionId: args.resumeSessionId,
      waitSeconds,
      signal: deps.signal,
    })
  } catch (error) {
    // A session that never got a process is not a conversation: its row would keep the name occupied
    // and `doubao_status` would report a peer that cannot answer. The next call starts it cleanly.
    if (session.status === 'new' && deps.sessions.get(key) === session) {
      if (deps.dropSession !== undefined) deps.dropSession(key)
      else deps.sessions.delete(key)
    }
    throw error
  }
  return compact({
    session: session.name,
    kind: outcome.kind,
    text: outcome.text,
    sessionId: outcome.sessionId,
    stopReason: outcome.stopReason,
    queued: outcome.queued,
    // Whether this call cancelled a running turn is a fact the caller paid for, and the rendering
    // distinguishes it from a plain delivery, so it has to travel with the value.
    interrupted: outcome.interrupted,
    confirmed: outcome.interrupted === true ? outcome.confirmed : undefined,
    structured: outcome.structured,
  })
}

/**
 * Turn one `doubao_send` outcome into model-facing text.
 * @param {object} value - canonical tool value.
 * @returns {string} the rendered text.
 */
function renderSendOutcome (value) {
  const suffix = value.structured === undefined
    ? ''
    : `\n\nStructured result: ${JSON.stringify(value.structured)}`
  const stop = value.stopReason === undefined ? undefined : settlementStopReason(value.stopReason)
  // The id is what a later call needs to reload this conversation, and the endings that report it are
  // exactly the ones where the conversation is out of reach: a turn that timed out, or a process that
  // failed. Every other ending leaves the peer running, so a caller who wants the id asks
  // `doubao_status` instead of reading it on every reply.
  const resume = value.sessionId === undefined || value.sessionId === null
    ? ''
    : `\n\nSession ${value.session ?? 'default'} · id ${value.sessionId}`
  switch (value.kind) {
    case 'finished': {
      if (value.text !== undefined && value.text !== '') {
        // The words and how the turn ended are two facts, and a turn cancelled or refused after writing
        // something ended early with text on the wire. Reporting only the text lets a caller take a
        // partial answer for a whole one.
        return stop === undefined || stop === 'completed'
          ? value.text + suffix
          : `${value.text}\n\n(doubao ended this turn as "${stop}" after writing the text above.)${suffix}`
      }
      // An empty closing text is the normal shape of a turn doubao refused, lost to a token limit or
      // was cancelled in, so the stop reason is the only fact the caller has about how it went.
      if (stop !== undefined && stop !== 'completed') {
        return `Doubao ended this turn as "${stop}" without writing a closing message.${suffix}`
      }
      return `Doubao finished without writing a closing message.${suffix}`
    }
    case 'message':
      return (value.text !== undefined && value.text !== '' ? value.text : '(doubao left no text)') + suffix
    case 'delivered':
      // The queued copy was cancelled because doubao read this very message mid-turn through its own
      // check_messages, so there is nothing left to wait for and no reply to expect from this call.
      return `Doubao already read this message mid-turn (session ${value.session}); the queued copy was `
        + 'dropped, so nothing further arrives from this call.' + resume
    case 'asked':
      return `Doubao is blocked waiting for your answer:\n${value.text ?? '(no question text)'}`
    case 'timeout':
      // Two different facts wore one sentence: the caller's budget ran out, and the caller itself was
      // cancelled. The reason travels in `text`, so it is quoted instead of dropped — without it a
      // caller cannot tell "it is still working" from "my own call was cancelled".
      return `Doubao has not finished (session ${value.session}). Its next message will arrive on its own; `
        + 'call doubao_send again when you want to push it further.'
        + (value.text === undefined || value.text === '' ? '' : ` (${value.text})`)
        + resume
    case 'accepted':
      // Three different facts wore one sentence before: handed to a turn already on the wire, taken by a
      // turn this call cancelled, and delivered to an idle peer.
      if (value.queued === true) {
        return `Message queued for doubao (session ${value.session}); it is read when the current turn ends, `
          + 'or with doubao\'s next check_messages call.' + resume
      }
      if (value.interrupted === true) {
        // `confirmed` is always true here: `submit` refuses the message outright when the stop it asked
        // for was never confirmed, so an interrupted outcome this call can read is a confirmed one. The
        // refusal is the sentence a caller sees for an unconfirmed stop.
        return `Doubao dropped the turn it was running and took this message (session ${value.session}); `
          + 'that turn\'s remaining work is gone.' + resume
      }
      return `Message delivered to doubao (session ${value.session}).` + resume
    case 'closed':
      if (value.unusable === 'stop-unconfirmed') {
        return `Doubao session ${value.session} stopped. Its conversation was history-only after an `
          + 'unconfirmed stop, so its id cannot be reloaded; start a new conversation with newSession: true.'
      }
      return `Doubao session ${value.session} stopped.`
        + (value.resumeSessionId === undefined || value.resumeSessionId === null
            ? ''
            : ` Its conversation id ${value.resumeSessionId} can still be reloaded with resumeSessionId.`)
    case 'error':
      return `Doubao failed: ${value.text ?? 'unknown error'}` + resume
    default:
      return value.text ?? `doubao returned "${value.kind}"`
  }
}

/**
 * Bind `doubao_send` to the plugin's runtime dependencies.
 * @param {object} deps - `sessions`, `config`, `sessionFor`, `parentCwd`.
 * @returns {object} a registry-ready tool definition.
 */
export function sendDefinition (deps) {
  return defineTool({
    name: 'doubao_send',
    description:
      'Talk to doubao, a persistent external agent process that keeps one conversation across calls. '
      + 'It runs with full permission in the working directory you give it. Use mode "await" to read its '
      + 'reply, "send" to hand it work and stay free, and "close" to stop it. By default a message cancels '
      + 'the turn doubao is already running so it reads the message now, and that turn\'s remaining work '
      + 'is discarded; pass `interrupt: false` to queue behind it instead, which doubao reads early only '
      + 'through its own check_messages tool. doubao may itself message you between calls, and it may '
      + 'interrupt you with a question it is blocked on.',
    parameters: SEND_PARAMETERS,
    presentCall (args) {
      const message = typeof args?.message === 'string' ? args.message.trim() : ''
      const session = typeof args?.session === 'string' ? args.session : 'default'
      const label = message === '' ? `session ${session}` : message.split('\n')[0]
      return {
        card: 'generic',
        title: `doubao · ${label.slice(0, 80)}`,
        kind: 'other',
      }
    },
    output: {
      schema: SEND_OUTPUT,
      render: (_args, value) => [{
        type: 'text',
        text: renderSendOutcome(value),
      }],
    },
    execute: (args, exec) => executeSend(args, { ...deps, agent: exec.agent, signal: exec.signal }),
  })
}
