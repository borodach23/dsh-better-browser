/**
 * User approval for risky agent actions. Fail-closed: only `allowed-once` lets the action run; a
 * missing approval service, a missing agent or any other outcome refuses it.
 */
import { abortError, fail } from './errors.js'
import { siteKey, truncate } from './policy.js'

/**
 * @param {any} ctx - Cordis context of the host plugin.
 * @param {{confirmNavigation: string}} config
 */
export function createGate(ctx, config) {
  /** @type {Map<string, Set<string>>} chat → sites the user already approved for navigation. */
  const approvedSites = new Map()

  const service = () => {
    let approval
    try {
      approval = typeof ctx.get === 'function' ? ctx.get('approval') : undefined
    } catch {
      approval = undefined
    }
    if (approval === undefined || approval === null) {
      try {
        approval = Reflect.get(ctx, 'approval')
      } catch {
        approval = undefined
      }
    }
    return approval !== null && typeof approval?.request === 'function' ? approval : undefined
  }

  /** DSH rejects every ask without showing it when the chat's approval policy is `never`. */
  const approvalsOff = (approval, exec) => {
    try {
      return typeof approval.effectivePolicy === 'function' && approval.effectivePolicy(exec.agent.session) === 'never'
    } catch {
      return false
    }
  }

  const disabled = (reason, settingHint) => fail('APPROVAL_DISABLED', `approvals are turned off in this DSH chat, so DSH refuses every action that needs approval without asking the user: ${reason}. The user did not see or reject this. Do not retry it; tell the user they can turn approvals back on for this chat in DSH${settingHint ? `, or allow this kind of action with the browser plugin setting ${settingHint}` : ''}.`)

  /**
   * Ask the user to approve one action of the current tool call.
   * @param {any} exec - tool execution context.
   * @param {string} reason - what will happen, in plain words.
   * @param {string} [settingHint] - setting that removes the question.
   */
  async function confirm(exec, reason, settingHint) {
    const approval = service()
    const hint = settingHint ? ` (setting: ${settingHint})` : ''
    if (approval === undefined || exec?.agent === undefined) {
      throw fail('APPROVAL_UNAVAILABLE', `this action needs the user's approval, but no approval channel is available here: ${reason}${hint}`)
    }
    if (approvalsOff(approval, exec)) throw disabled(reason, settingHint)
    let outcome
    try {
      outcome = await approval.request({
        agent: exec.agent,
        toolName: typeof exec.name === 'string' ? exec.name : 'browser',
        ...(exec.callId === undefined ? {} : { callId: exec.callId }),
        reason: truncate(reason, 500),
        ...(exec.signal === undefined ? {} : { signal: exec.signal }),
      })
    } catch (error) {
      if (exec.signal?.aborted) throw abortError(exec.signal.reason)
      throw fail('APPROVAL_UNAVAILABLE', `the approval request failed (${truncate(error?.message ?? String(error), 200)}): ${reason}`)
    }
    if (outcome === 'allowed-once') return
    if (outcome === 'cancelled' && exec.signal?.aborted) throw abortError(exec.signal.reason)
    if (outcome === 'rejected' && approvalsOff(approval, exec)) throw disabled(reason, settingHint)
    throw fail('APPROVAL_DENIED', `the user did not approve this action (${String(outcome)}): ${reason}. Do not retry it; ask the user how to proceed.`)
  }

  /**
   * Apply `confirmNavigation` to an agent-initiated page load.
   * @param {any} exec
   * @param {string | undefined} sessionId
   * @param {string} href - normalized URL.
   */
  async function confirmNavigation(exec, sessionId, href) {
    const mode = config.confirmNavigation
    if (mode === 'never' || href === 'about:blank') return
    const site = siteKey(href)
    const key = sessionId ?? 'anonymous'
    const known = approvedSites.get(key)
    if (mode === 'new-host' && known?.has(site)) return
    await confirm(exec, `open ${truncate(href, 300)} in the browser`, 'confirmNavigation')
    if (known === undefined) approvedSites.set(key, new Set([site]))
    else known.add(site)
  }

  return { confirm, confirmNavigation, available: () => service() !== undefined }
}
