/**
 * Permission requests: how a `session/request_permission` call is answered under the configured
 * policy, and the fallback when no approval service is wired in.
 *
 * Functions take the peer session as a friend handle.
 *
 * @module dsh-subagent-doubao/permission
 */

import { answerFromDecision, describePermission } from './approval.mjs'

/**
 * Answer a permission request that could not be asked, under the configured fallback policy.
 * @param {object} peer - the peer session.
 * @param {object[]} options - the request's options.
 * @returns {object} the ACP response.
 */
export function fallbackPermission (peer, options) {
  return peer.config.approvalFallback === 'allow'
    ? answerFromDecision('allowed-once', options)
    : { outcome: { outcome: 'cancelled' } }
}

/**
 * Handle one `session/request_permission` from doubao.
 *
 * The `allow` and `reject` policies answer without a service. Anything in between asks the host
 * approval service; when that service is absent, busy, or answers `unavailable`, the request falls
 * back to `approvalFallback` instead of hanging the turn, and the reason is kept for `doubao_status`.
 * @param {object} peer - the peer session.
 * @param {object} params - `session/request_permission` parameters.
 * @returns {Promise<object>} the ACP response.
 */
export async function handlePermissionRequest (peer, params) {
  const options = params?.options ?? []
  const policy = peer.config.permission ?? 'allow'
  if (policy === 'allow') return answerFromDecision('allowed-once', options)
  if (policy === 'reject') return { outcome: { outcome: 'cancelled' } }
  if (peer.requestApproval === undefined) {
    peer.approvalUnavailable = 'no approval service is wired into this plugin'
    return fallbackPermission(peer, options)
  }
  const decision = await peer.requestApproval({ agent: peer.parent, reason: describePermission(params) })
  if (decision.outcome === 'allowed-once') {
    peer.approvalUnavailable = undefined
    return answerFromDecision('allowed-once', options)
  }
  if (decision.outcome === 'unavailable') {
    peer.approvalUnavailable = decision.detail ?? 'the approval service is unavailable'
    return fallbackPermission(peer, options)
  }
  return { outcome: { outcome: 'cancelled' } }
}
