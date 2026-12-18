/**
 * `session/update` notifications: streamed text, the agent's own config/mode/usage/plan facts, and
 * the tool activity relayed to the parent.
 *
 * Functions take the peer session as a friend handle. The session owns its wire and status; this
 * module owns how one notification updates the snapshot the parent and `doubao_status` read.
 *
 * @module dsh-subagent-doubao/session-updates
 */

import { LEAD_PROGRESS } from './charter.mjs'

/** Shortest gap between two progress relays, so a busy turn cannot flood the parent's inbox. */
const PROGRESS_RELAY_MS = 10_000

/** The bridge's own tools, by the suffix doubao's MCP client appends to a server-scoped name. */
const BRIDGE_TOOL_SUFFIXES = ['message_parent', 'ask_parent', 'check_messages', 'submit_result']

/**
 * The server-scoped prefix doubao puts in front of every MCP tool name, as its tool-call titles show
 * it: `mcp__acp_<hash>__`. The hash differs per session, so the prefix is learned, never assumed.
 */
const BRIDGE_TOOL_PREFIX = /(mcp__[A-Za-z0-9_.-]+__)(?:message_parent|ask_parent|check_messages|submit_result)/

/**
 * Read the bridge tool prefix out of one tool-call title.
 * @param {string} [title] - the title doubao reported.
 * @returns {string|undefined} the `mcp__<server>__` prefix, when the call named a bridge tool.
 */
function bridgePrefixOf (title) {
  if (typeof title !== 'string') return undefined
  const match = BRIDGE_TOOL_PREFIX.exec(title)
  return match === null ? undefined : match[1]
}

/**
 * Which bridge tool one tool-call notification names.
 * @param {object} update - the `tool_call` payload.
 * @returns {string|undefined} the bridge suffix, when the title or kind names one.
 */
function bridgeToolOf (update) {
  const text = `${update?.title ?? ''} ${update?.kind ?? ''}`
  return BRIDGE_TOOL_SUFFIXES.find(suffix => text.includes(suffix))
}

/**
 * Add one streamed text chunk to the turn's transcript views.
 * @param {object} peer - the peer session.
 * @param {object} update - the `agent_message_chunk` payload.
 * @returns {void}
 */
export function noteChunk (peer, update) {
  if (update.content?.type !== 'text') return
  peer.transcript.noteChunk(update.content.text, update.messageId ?? undefined)
}

/**
 * Pass tool activity to the parent when the plugin is configured to relay it.
 *
 * A caller blocked on this turn already reads the result, so relaying to it would show the same work
 * twice; and the gap between relays is what keeps a turn with hundreds of tool calls from becoming
 * hundreds of inbox messages.
 * @param {object} peer - the peer session.
 * @returns {void}
 */
export function relayProgress (peer) {
  if (peer.config.progress !== 'relay') return
  if (peer.lastTool === undefined) return
  if (peer.liveWaiter() !== undefined) return
  const now = Date.now()
  if (now - peer.lastProgressAt < PROGRESS_RELAY_MS) return
  peer.lastProgressAt = now
  const label = peer.lastTool.title ?? peer.lastTool.kind ?? 'tool'
  peer.deliver(LEAD_PROGRESS, `${label} — ${peer.lastTool.status ?? 'running'}`)
}

/**
 * Learn the server-scoped prefix doubao's tool list uses, and owe doubao one note about it.
 *
 * doubao names an MCP tool `mcp__<server>__<tool>`, with a server name that changes per session, so
 * the name cannot be written into the charter. The first tool call that names a bridge tool tells
 * the plugin what this session's prefix is; the next prompt tells doubao, which stops searching for
 * a bare `message_parent` and stops reporting that the tool does not exist.
 * @param {object} peer - the peer session.
 * @param {string} [title] - the title of a `tool_call` notification.
 * @returns {void}
 */
export function noteBridgePrefix (peer, title) {
  const prefix = bridgePrefixOf(title)
  if (prefix === undefined || prefix === peer.bridgePrefix) return
  peer.bridgePrefix = prefix
  peer.bridgePrefixPending = true
}

/**
 * Wake every caller blocked in `doubao_wait`: this peer just produced something to read.
 * @param {object} peer - the peer session.
 * @returns {void}
 */
export function pokeActivity (peer) {
  const waiters = peer.activityWaiters.splice(0)
  for (const waiter of waiters) waiter.settle({ timedOut: false })
}

/**
 * Accumulate assistant text from this turn's stream, follow the agent's own configuration and
 * session-mode changes, and keep the activity ACP reports so `snapshot` can show what doubao is
 * doing instead of only that it is busy.
 * @param {object} peer - the peer session.
 * @param {object} params - `session/update` parameters.
 * @returns {void}
 */
export function handleSessionUpdate (peer, params) {
  const update = params.update
  switch (update?.sessionUpdate) {
    case 'config_option_update':
      if (Array.isArray(update.configOptions)) {
        peer.configOptions = update.configOptions
        peer.refreshFromOptions()
      }
      return
    case 'current_mode_update':
      if (update.currentModeId !== undefined) peer.sessionMode = update.currentModeId
      return
    case 'usage_update':
      peer.usage = {
        used: Number.isFinite(update.used) ? update.used : null,
        size: Number.isFinite(update.size) ? update.size : null,
        ...update.cost === undefined ? {} : { cost: update.cost },
      }
      return
    case 'tool_call':
      peer.toolCalls += 1
      peer.lastTool = {
        title: typeof update.title === 'string' ? update.title : undefined,
        kind: typeof update.kind === 'string' ? update.kind : undefined,
        status: typeof update.status === 'string' ? update.status : 'pending',
        at: Date.now(),
      }
      // The host drops its closing-omission flag on the child's next tool call, so the flag only
      // outlives the turn when the message was the last thing done. Two things a literal reading
      // gets wrong here. A bridge tool is a tool call like any other: `check_messages` after a
      // message means the closing text reports work that message did not, so it has to restore
      // delivery — exempting every bridge tool swallowed the conclusion whenever the peer read its
      // mail before finishing. And the call that carries the message is not "the next tool call":
      // its own notification may land after the message was delivered, and resetting on it would
      // erase the flag it just wrote. Only that one notification is exempt, and only while the
      // notice owed by the call that wrote the flag has not arrived yet.
      if (peer.active !== undefined) {
        if (bridgeToolOf(update) !== 'message_parent') {
          peer.active.omitClosingText = false
        } else if (peer.active.messageNoticeOwed === true) {
          peer.active.messageNoticeOwed = false
        } else {
          peer.active.omitClosingText = false
        }
      }
      noteBridgePrefix(peer, update.title)
      relayProgress(peer)
      return
    case 'tool_call_update':
      peer.lastTool = {
        ...peer.lastTool,
        title: typeof update.title === 'string' ? update.title : peer.lastTool?.title,
        kind: typeof update.kind === 'string' ? update.kind : peer.lastTool?.kind,
        status: typeof update.status === 'string' ? update.status : peer.lastTool?.status,
        at: Date.now(),
      }
      relayProgress(peer)
      return
    case 'plan':
      if (Array.isArray(update.entries)) {
        peer.planTail = update.entries.slice(-5).map(entry => ({
          content: typeof entry?.content === 'string' ? entry.content : '',
          status: typeof entry?.status === 'string' ? entry.status : undefined,
        }))
      }
      return
    case 'agent_message_chunk':
      noteChunk(peer, update)
      return
    default:
  }
}
