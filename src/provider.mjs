/**
 * The optional native subagent provider: doubao as a one-shot external child.
 *
 * The primary path is the tool-driven peer in `peer-session.mjs`, and it stays primary because ACP
 * cannot do what a continuable native child does: `send_message` on an externally started run rejects
 * with `NOT_CONTINUABLE`, and `list_agents` hides non-continuable rows. This layer exists so that a
 * parent which only wants one delegation per task can address doubao through `@doubao` like any other
 * subagent, and it is off by default.
 *
 * What it deliberately leaves out is the MCP bridge. A one-shot run has no caller to answer a question
 * and no channel to steer a message into, so the bridge tools would advertise reach the run cannot
 * have. The charter's tool-missing rule is what keeps a model from writing "the result was sent" when
 * there is no `message_parent` to send it: it writes the result into the closing message, and that
 * closing message is the run's output.
 *
 * 0.3.0 replaced `prepareContinuable()` with a `continuable: true` declaration, and the subagent
 * manager now creates a declared provider's child itself. That path is for local, in-process
 * providers: the manager reserves the child, composes it, and never calls the provider's `start`. An
 * external ACP provider must stay on the `start` path and must not declare `continuable`, or the
 * manager would create an empty local Agent instead of a doubao process. The provider below therefore
 * declares `start` and no `continuable`, which is also what 0.3.0's `registerProvider` accepts.
 *
 * @module dsh-subagent-doubao/provider
 */

import { randomUUID } from 'node:crypto'
import { AcpClient } from './acp.mjs'
import { CHARTER_VERSION, charterText, permissionSentence, settlementStopReason, withCharter } from './charter.mjs'
import { noStartCapabilities, subagentNative } from './native.mjs'
import { createTranscriptCollector } from './transcript.mjs'

/** Cap on the closing text one run reports, matching what a native child's output is worth keeping. */
const MAX_OUTPUT_CHARS = 200_000

/**
 * Collect the assistant text of one ACP session, keeping the last message as the closing one.
 *
 * The boundary rule is the shared transcript collector; this wrapper only adds the provider's own
 * output-length cap.
 */
class OutputCollector {
  constructor () {
    this.transcript = createTranscriptCollector()
  }

  /**
   * Take one `session/update` payload.
   * @param {object} params - the notification parameters.
   * @returns {void}
   */
  onUpdate (params) {
    const update = params?.update
    if (update?.sessionUpdate !== 'agent_message_chunk') return
    if (update.content?.type !== 'text') return
    this.transcript.noteChunk(update.content.text, update.messageId ?? undefined)
  }

  /** Finish the message being accumulated. */
  close () {
    this.transcript.closeMessage()
  }

  /**
   * The output to report.
   * @returns {string} the closing message, or the whole turn when no boundary was named.
   */
  text () {
    const text = this.transcript.closingText()
    return text.length > MAX_OUTPUT_CHARS ? text.slice(0, MAX_OUTPUT_CHARS) : text
  }
}

/**
 * Wrap collected assistant text in the content-block shape the seam reads.
 *
 * `SubagentResult.output` is `readonly ContentBlock[]`, and the settlement notice keeps only text
 * blocks whose text is non-empty, so a run that produced nothing reports `[]` rather than a block
 * carrying an empty string.
 * @param {string} text - the closing text.
 * @returns {Array<{type: 'text', text: string}>} the output blocks.
 */
function textBlocks (text) {
  return text === '' ? [] : [{ type: 'text', text }]
}

/**
 * Flatten the host's prompt blocks into the one text turn ACP accepts.
 *
 * `SubagentStartRequest.prompt` is `ContentBlock[]`; interpolating it would yield `[object Object]`
 * and lose the task. Text blocks carry the task itself, and any other block is named rather than
 * dropped silently, so the child can say what it was not given. A plain string is still accepted
 * because that is what a hand-written caller passes.
 * @param {unknown} prompt - the request's prompt.
 * @returns {string} the flattened prompt text.
 */
function promptText (prompt) {
  if (typeof prompt === 'string') return prompt
  if (!Array.isArray(prompt)) return ''
  const parts = []
  for (const block of prompt) {
    if (block?.type === 'text' && typeof block.text === 'string') {
      parts.push(block.text)
    } else {
      parts.push(`[${typeof block?.type === 'string' ? block.type : 'unknown'} content omitted]`)
    }
  }
  return parts.join('\n')
}

/**
 * Build the provider object a host registers with `ctx.subagents.registerProvider`.
 *
 * The shape is the documented one: `name`, `capabilities`, `inheritsParentContext`, and `start`
 * returning `{ id, result, dispose }`. The result promise never rejects — `settleRunResult` turns a
 * failure into `stopReason: 'error'` with a diagnostic — because the seam reads it as the run's
 * outcome, not as a second error channel.
 * @param {object} options - wiring.
 * @param {object} options.config - resolved plugin configuration.
 * @param {{spawn: (spec: object) => object, timeout: (callback: () => void, delay: number) => (() => void)}} options.runtime
 *   process and timer source.
 * @param {(message: string) => void} [options.onLog] - diagnostic sink.
 * @param {<T>(task: () => Promise<T>) => Promise<T>} [options.startGate] - the plugin's one start
 *   gate; the handshake and `session/new` take their turn behind every other start of that run.
 * @returns {object} the provider.
 */
export function createDoubaoProvider (options) {
  const { config, runtime, onLog, startGate } = options

  return {
    name: 'doubao',
    // Another process cannot honour parent-enforced start features, so it advertises none of them.
    capabilities: noStartCapabilities(),
    // Doubao runs in another process with no DSH Agent behind it: there is no local child for the
    // manager to create, so this provider keeps the external `start` path and declares no
    // `continuable`. Children of a `start` provider accept no follow-up message, which is why the
    // tool-driven peer in `peer-session.mjs` stays the primary path.
    inheritsParentContext: false,

    /**
     * Run one task on a fresh doubao process.
     * @param {object} request - the host's start request: `prompt`, `cwd`, `parent`, `signal`.
     * @returns {Promise<{id: string, result: Promise<object>, dispose: () => Promise<void>}>} the run handle.
     */
    async start (request) {
      const native = await subagentNative()
      const id = `doubao-${randomUUID()}`
      const signal = request.signal
      const cwd = request.cwd
      const collector = new OutputCollector()
      let diagnostic
      let cancelled = false
      let sessionId
      // A one-shot run has nobody to ask: no parent turn is open around it, so `ask` would only ever
      // reach its fallback. Resolving it once here keeps the answer and the charter's description of it
      // from disagreeing.
      const permission = config.permission === 'ask' ? config.approvalFallback ?? 'reject' : config.permission

      const client = new AcpClient({
        spawn: runtime.spawn,
        timer: runtime,
        command: config.doubaoExe,
        args: config.args,
        cwd,
        graceMs: config.disposeGraceMs,
        permission,
        onStderr: (line) => onLog?.(`doubao[${id}] stderr: ${line}`),
        onSessionUpdate: (params) => collector.onUpdate(params),
        onExit: (info) => {
          if (info.stderr.trim() !== '') diagnostic = info.stderr.trim().split('\n').slice(-3).join(' | ')
        },
      })

      const onAbort = () => {
        cancelled = true
        try {
          if (sessionId !== undefined) client.cancel(sessionId)
        } catch { /* the child may already be gone */ }
      }
      signal.addEventListener('abort', onAbort, { once: true })

      const charter = charterText({
        parentName: request.parent?.name ?? 'lead',
        cwd,
        permission: permissionSentence({ permission, args: config.args }),
        model: config.model ?? '(agent default)',
        reasoningEffort: config.effort ?? '(agent default)',
        sessionMode: config.sessionMode ?? '(agent default)',
        wakeParentOnMessage: true,
      })

      const attempt = async () => {
        // Only the start is gated: it is the part that authenticates against the shared local
        // runtime, so it takes its turn behind every other start of the same plugin run. The
        // prompt and the reads that follow stay outside the gate, so a one-shot run still works
        // while other conversations are mid-turn. The gate releases on a throw, so a failed start
        // never leaves the next one waiting.
        const open = async () => {
          // A one-shot run spawns the same kind of ACP child the conversations do, so it waits for
          // the shared service too: a child that became the service host would take every open
          // conversation down when this run is disposed.
          await runtime?.sharedService?.ensure?.()
          await client.start()
          return client.newSession({ cwd, mcpServers: [] })
        }
        const opened = startGate === undefined ? await open() : await startGate(open)
        sessionId = opened.sessionId
        if (config.model !== undefined) {
          const option = opened.configOptions.find(candidate => candidate.category === 'model')
          if (option !== undefined) {
            await client.setConfigOption({ sessionId, configId: option.id, value: config.model })
          }
        }
        const result = await client.prompt({
          sessionId,
          text: withCharter(`${charter}\n\n_本次委派的章程版本：${CHARTER_VERSION}_`, promptText(request.prompt)),
        })
        return {
          output: textBlocks(collector.text()),
          stopReason: settlementStopReason(result?.stopReason),
        }
      }

      const result = native.settleRunResult({
        attempt,
        cancelled: () => cancelled === true || signal.aborted === true,
        collectOutput: () => textBlocks(collector.text()),
        collectDiagnostic: () => diagnostic,
        onError: (error) => { diagnostic = error.message },
        signal,
        onAbort,
      })

      return native.subprocessRunHandle({
        id,
        result,
        signal,
        onAbort,
        requestCancel: () => {
          try {
            if (sessionId !== undefined) client.cancel(sessionId)
          } catch { /* the child may already be gone */ }
        },
        teardown: () => client.dispose({ graceMs: config.disposeGraceMs }),
      })
    },
  }
}
