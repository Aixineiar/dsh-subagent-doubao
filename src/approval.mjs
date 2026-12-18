/**
 * Bridge between an ACP permission request and the host's approval service.
 *
 * doubao asks permission for a tool call through `session/request_permission`, and the host asks the
 * person through `ctx.approval.request`. Both are a question with a fixed answer set, so the adapter
 * is a translation: ACP's option list on one side, the approval outcomes `allowed-once`, `rejected`,
 * `cancelled`, `unavailable` on the other.
 *
 * The approval service requires an open turn, because it writes an asked/decided audit pair into the
 * session log. A turn that a background `mode: "send"` started has no parent turn open, so that
 * question cannot be asked there. The adapter reports `unavailable` instead of throwing, and the call
 * site falls back to its configured policy and records the reason for `doubao_status`.
 *
 * @module dsh-subagent-doubao/approval
 */

import { pickAllowance } from './acp.mjs'

/**
 * Read a permission request as the one sentence a person needs to decide it.
 * @param {object} params - `session/request_permission` parameters.
 * @returns {string} the reason, naming the tool and what it will do.
 */
export function describePermission (params) {
  const call = params?.toolCall ?? {}
  const what = typeof call.title === 'string' && call.title !== ''
    ? call.title
    : typeof call.kind === 'string' && call.kind !== ''
      ? `${call.kind} tool call`
      : 'a tool call'
  return `doubao asks to run ${what}`
}

/**
 * Turn one approval outcome into the ACP response.
 * @param {'allowed-once'|'rejected'|'cancelled'|'unavailable'} outcome - what the approval ended as.
 * @param {object[]} options - the request's `options`.
 * @returns {object} the `session/request_permission` response.
 */
export function answerFromDecision (outcome, options) {
  if (outcome !== 'allowed-once') return { outcome: { outcome: 'cancelled' } }
  const allowed = pickAllowance(options)
  return allowed === undefined
    ? { outcome: { outcome: 'cancelled' } }
    : { outcome: { outcome: 'selected', optionId: allowed.optionId } }
}

/**
 * Build the requester a peer session calls when ACP asks for permission.
 *
 * The approval service is read on every request rather than captured once: a profile may mount or
 * unmount it while this plugin stays loaded.
 * @param {object} options - wiring.
 * @param {() => object|undefined} options.service - returns the host's approval service, if any.
 * @param {(message: string) => void} [options.onLog] - diagnostic sink.
 * @returns {(request: {agent: object, reason: string, signal?: AbortSignal}) =>
 *   Promise<{outcome: string, detail?: string}>} the requester.
 */
export function createApprovalRequester (options) {
  return async function requestApproval (request) {
    const service = options.service()
    if (service === undefined) return { outcome: 'unavailable', detail: 'no approval service is mounted' }
    try {
      const outcome = await service.request({
        agent: request.agent,
        toolName: 'doubao',
        reason: request.reason,
        ...request.signal === undefined ? {} : { signal: request.signal },
      })
      return { outcome: typeof outcome === 'string' ? outcome : 'unavailable' }
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error)
      options.onLog?.(`doubao-peer: approval request failed: ${detail}`)
      return { outcome: 'unavailable', detail }
    }
  }
}
