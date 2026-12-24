import type { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent, type AgentPauseId } from '@deepseek-ai/dsh-agent'
import { randomUUID } from 'node:crypto'
import { createTeamToolContext } from '../teams/tool-context.ts'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-user-approval'
import {
  NO_EXTERNAL_POLICY,
  type AcpExternalPermissionPolicyRequest,
  type AcpNativeApprovalService,
} from '../../domain/policy/permissions.ts'
import type {} from './external-permission-policy.ts'
import type { PendingChildApprovals } from '../subagent/approval-children.ts'

/**
 * ACP owns these requests and their durable audit. Reuse the public native
 * answerer chain and pending card, without changing the Session policy that
 * DSH tools execute under. This is never installed as the Host approval service.
 */
export function externalAgentApproval(
  ctx: Context,
  getAgent: () => Agent | undefined,
  pending?: PendingChildApprovals,
): AcpNativeApprovalService {
  type FormRequest = Parameters<NonNullable<AcpNativeApprovalService['evaluateElicitation']>>[0]
  const evaluate = async (request: AcpExternalPermissionPolicyRequest | FormRequest, binary: boolean) => {
    const agent = getAgent()
    if (agent === undefined || request.agent !== agent || agent.status !== 'running' || request.signal?.aborted)
      return 'cancelled'
    const policy = ctx.get('acpPermissionPolicy')
    if (!policy || (binary && !policy.evaluateBinary) || ('toolCall' in request && !policy.evaluateElicitation))
      return NO_EXTERNAL_POLICY
    const tree = request.dshTool && createTeamToolContext(ctx, agent)
    const membership = tree?.membership()
    const team =
      membership && (membership.role === 'teammate' || ctx.get('agentTeams', false)?.isEnabled?.(agent))
        ? { rootSessionId: membership.id, role: membership.role }
        : undefined
    const dshTool = request.dshTool && { name: request.dshTool.name, ...(team && { team }) }
    let reachedEnd = false
    const onChainEnd = () => {
      reachedEnd = true
    }
    const outcome =
      'toolCall' in request
        ? await policy.evaluateElicitation(
            { ...request, agent, dshTool: { name: request.dshTool.name, ...(team && { team }) } },
            onChainEnd,
          )
        : await policy[binary ? 'evaluateBinary' : 'evaluate'](
            { ...request, agent, ...(dshTool && { dshTool }) },
            onChainEnd,
          )
    if (request.signal?.aborted || getAgent() !== agent || agent.status !== 'running') return 'cancelled'
    if (team && (!tree?.isLive() || (team.role === 'lead' && ctx.get('agentTeams', false)?.isEnabled(agent) !== true)))
      return 'cancelled'
    return reachedEnd && outcome === 'not-applicable' ? NO_EXTERNAL_POLICY : outcome
  }
  return {
    evaluateElicitation: (request) => evaluate(request, false),
    evaluateExternal: (request) => evaluate(request, false),
    evaluateBinary: (request) => evaluate(request, true),
    async request(request) {
      const agent = getAgent()
      if (agent === undefined || request.agent !== agent || agent.status !== 'running') return 'unavailable'
      if (request.signal?.aborted) return 'cancelled'
      const native = ctx.get('approval')
      if (native === undefined) return 'unavailable'
      const signal = request.signal
      // ACP calls lack a native tool record. Forward the same operation facts to either native answerer.
      const operation = {
        toolName: request.toolName,
        ...(request.callId === undefined ? {} : { callId: request.callId as ToolCallId }),
        ...(request.reason === undefined ? {} : { reason: request.reason }),
        ...(request.displayReason === undefined ? {} : { displayReason: request.displayReason }),
        ...(request.toolArgs === undefined ? {} : { toolArgs: request.toolArgs }),
        ...(request.commandLine === undefined ? {} : { commandLine: request.commandLine }),
        ...(signal === undefined ? {} : { signal }),
      }
      const release =
        pending && request.requestId && typeof request.callId === 'string' && agent.session.header.origin === 'subagent'
          ? pending.open(agent, { requestId: request.requestId, toolCallId: request.callId }, request.signal)
          : undefined
      try {
        // Preserve native audit for sessions where its policy admits the request.
        // Delegation's `never` still governs every DSH tool, but cannot stand in
        // for the independent external Agent's own permission decision.
        if ((native.overrideOf(agent.session) ?? native.config.policy ?? 'ask') !== 'never') {
          const result = await native.request({ agent, ...operation })
          return signal?.aborted || getAgent() !== agent ? 'cancelled' : result
        }
        // Only this external wait bypasses ApprovalService's pause notifications.
        // Concurrent waits each own one id, including cancellation and failure.
        const events = agentEvents(ctx, agent)
        const id = `acp-${randomUUID()}` as AgentPauseId
        const { promise: cancelled, resolve: cancel } = Promise.withResolvers<'cancelled'>()
        const onAbort = () => cancel('cancelled')
        signal?.addEventListener('abort', onAbort, { once: true })
        try {
          events.emit('agent/paused', { id })
          const answer = Promise.resolve()
            .then(() => {
              if (signal?.aborted || getAgent() !== agent) return 'cancelled' as const
              return events.waterfall('approval/request', operation, async () => 'unavailable')
            })
            .catch(() => 'unavailable' as const)
          const result = await Promise.race([answer, cancelled])
          if (signal?.aborted || getAgent() !== agent) return 'cancelled'
          return result === 'allowed-once' || result === 'rejected' || result === 'cancelled' ? result : 'unavailable'
        } finally {
          signal?.removeEventListener('abort', onAbort)
          events.emit('agent/resumed', { id, ...(signal?.aborted && { cancelled: true }) })
        }
      } finally {
        release?.()
      }
    },
  }
}
