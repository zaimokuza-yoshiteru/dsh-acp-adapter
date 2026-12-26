import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpSessionRuntime } from '../../runtime/session/session-runtime.ts'
import type { effectiveRuntimeOf } from '../../contract/agent-config.ts'
import type { ApprovalReviewScope } from '../approval-review/scope.ts'
import type { SessionReviewActivity } from '../approval-review/session-activity.ts'
import type { AcpLogFields } from '../../domain/observability/logging.ts'
import type { AcpSidecar } from '../../persistence/sidecar.ts'
import type { AcpStubAgentConfig } from '../../domain/session/agent-config.ts'
import type * as acp from '@agentclientprotocol/sdk'
import type { AcpPermissionReviewContext } from '../../runtime/session/session-runtime.ts'
import {
  createAcpNativePermissionHandler,
  NO_EXTERNAL_POLICY,
  type AcpNativeApprovalService,
  type AcpNativePermissionBridgeDeps,
  type AcpPermissionAuditChannel,
} from '../../domain/policy/permissions.ts'
import { createPermissionCheckAudit } from '../../domain/policy/events.ts'
import { permissionCopy } from '../../domain/policy/permission-copy.ts'
import { randomUUID } from 'node:crypto'
import { codexElicitationPolicyAvailable, codexQuestionNotes } from '../../agents/codex.ts'
import { readExternalPolicyDecision } from '../../contract/permission-policy.ts'
import {
  createAcpNativeElicitationHandler,
  type AcpNativeQuestionUnavailable,
  type AcpNativeUserQuestionService,
} from '../../domain/policy/elicitation.ts'
import { isClaudeQuestion, isOpenCodeQuestion } from '../../agents/compatibility.ts'
import type { checkedReviewModels } from './llm-stub.ts'
import type { LiveDiagnosticTrace } from '../../contract/live-diagnostic-trace.ts'
import type { ReviewInferenceObserver } from '../approval-review/backend.ts'

/** Host-owned DSH user-question seam resolved for the current DSH session. */
export interface AcpNativeQuestionBinding {
  readonly isUnattended?: () => boolean
  readonly observeNativeBlocks?: (receive: (reason: string) => void) => () => void
  readonly reportBlockedToLead?: (text: string, signal: AbortSignal) => Promise<void>
  readonly userQuestions?: AcpNativeUserQuestionService
  readonly permissionQuestions?: import('../../domain/policy/elicitation.ts').AcpPermissionQuestionService
  readonly approval?: AcpNativeApprovalService
  readonly getAgent: () => unknown
  readonly locale?: string
  readonly onUnavailable?: (issue: AcpNativeQuestionUnavailable) => void | Promise<void>
}

interface PermissionHost {
  readonly diagnosticTrace?: LiveDiagnosticTrace
  questions(): AcpNativeQuestionBinding | undefined
  reviewScope(): ApprovalReviewScope | undefined
  reviewModels(): ReturnType<typeof checkedReviewModels>
  reviewActivity: SessionReviewActivity
  sidecar: AcpSidecar | undefined
  log: ((message: string, fields?: AcpLogFields) => void) | undefined
}

type RuntimeOptions = ConstructorParameters<typeof AcpSessionRuntime>[0]

/** Bind permissions and native questions to the current owner at request time. */
export function profilePermissionHandlers(
  sessionId: string,
  profile: AcpStubAgentConfig,
  runtime: ReturnType<typeof effectiveRuntimeOf>,
  host: PermissionHost,
): Pick<
  RuntimeOptions,
  'onPermissionRequest' | 'onPermissionCheck' | 'unattendedQuestionReason' | 'onElicitationRequest'
> {
  const handlePermission = async (
    params: acp.RequestPermissionRequest,
    signal?: AbortSignal,
    policy?: Pick<
      AcpNativePermissionBridgeDeps,
      'onPolicyDenial' | 'syntheticApproval' | 'verifiedToolName' | 'humanReviewOnly' | 'patchTargets'
    >,
    context?: AcpPermissionReviewContext,
  ): Promise<acp.RequestPermissionResponse> => {
    const binding = host.questions()
    if (binding === undefined) return { outcome: { outcome: 'cancelled' } }
    let reviewed = false
    const audit: AcpPermissionAuditChannel | undefined =
      host.sidecar === undefined
        ? undefined
        : {
            append: async (record) => {
              await host.sidecar!.append(SessionId(sessionId), record)
              context?.onRecorded?.(record.data)
              const phase = record.data.phase
              if (phase === 'ai-review-started' || phase === 'ai-review-result') reviewed = true
              if (reviewed && (phase === 'ai-review-result' || phase === 'decided' || phase === 'decision-withdrawn')) {
                host.reviewActivity.recorded(sessionId)
              }
            },
          }
    const handle = (
      review: Pick<AcpNativePermissionBridgeDeps, 'riskReviewer' | 'humanReviewOnly'>,
      lifetime?: AbortSignal,
    ) =>
      createAcpNativePermissionHandler({
        ...policy,
        ...review,
        ...(binding.isUnattended && { isUnattended: binding.isUnattended }),
        ...(binding.userQuestions === undefined ? {} : { userQuestions: binding.userQuestions }),
        ...(binding.permissionQuestions === undefined ? {} : { permissionQuestions: binding.permissionQuestions }),
        ...(binding.approval === undefined ? {} : { approval: binding.approval }),
        ...(runtime === undefined ? {} : { permissionProfile: runtime }),
        ...(runtime === 'antigravity' ? { nativeQuestionProfile: 'antigravity' as const } : {}),
        getAgent: binding.getAgent,
        ...(context && { requestCurrent: context.current }),
        ...(binding.locale === undefined ? {} : { locale: binding.locale }),
        ...(audit === undefined ? {} : { audit }),
        log: (message) => host.log?.(message, { operation: 'permission' }),
        ...(binding.onUnavailable === undefined ? {} : { onUnavailable: binding.onUnavailable }),
      })(params, lifetime)
    if (policy?.humanReviewOnly) return handle({ humanReviewOnly: true }, signal)
    const review = host.reviewScope()
    if (context && signal && review?.enabled) {
      const models = runtime === 'devin' ? host.reviewModels() : undefined
      return review.handle(profile, context, binding.locale, signal, handle, models, (signal, requestId, reviewer) => {
        const activity = host.reviewActivity.start(sessionId, signal)
        const trace = host.diagnosticTrace
        if (!trace?.enabled() || !requestId) return activity
        const correlation = {
          sessionId: trace.id('dsh-session', sessionId) ?? 'unavailable',
          requestId: trace.id('permission-request', requestId) ?? 'unavailable',
          reviewer,
        }
        const inference: ReviewInferenceObserver = {
          requestAttempt: () => trace.emit({ type: 'approval-review/request-attempt', ...correlation }),
          usage: (counts) => trace.emit({ type: 'approval-review/usage', ...correlation, ...counts }),
        }
        return { ...activity, inference }
      })
    }
    return handle({}, signal)
  }
  return {
    onPermissionRequest: (params, signal, onPolicyDenial, context, verifiedToolName, hints) =>
      handlePermission(
        params,
        signal,
        {
          ...hints,
          ...(onPolicyDenial && { onPolicyDenial }),
          ...(verifiedToolName !== undefined && { verifiedToolName }),
        },
        context,
      ),
    onPermissionCheck: async (check, request) => {
      await host.sidecar?.append(SessionId(sessionId), {
        kind: 'permission',
        time: Date.now(),
        data: createPermissionCheckAudit(check, request.sessionId, request.toolCall.toolCallId),
      })
    },
    unattendedQuestionReason: (hostToolName) => {
      const binding = host.questions()
      if (!binding?.isUnattended?.()) return undefined
      const copy = permissionCopy(binding.locale)
      return hostToolName === undefined ? copy.unattendedQuestion : copy.unattendedPermission(hostToolName)
    },
    onElicitationRequest: async (params, signal, hostToolName, hostToolCall, agentTool, humanQuestionAllowed) => {
      const nativeSessionId = (params as { sessionId?: unknown }).sessionId
      const binding = host.questions()
      if (binding?.userQuestions === undefined) return { action: 'cancel' }
      const customFields = hostToolName === undefined ? codexQuestionNotes(agentTool?.agentName, params) : undefined
      const canAsk = customFields
        ? () => !binding.isUnattended?.() && humanQuestionAllowed?.() !== false
        : humanQuestionAllowed
      return await createAcpNativeElicitationHandler({
        ...(canAsk && { humanQuestionAllowed: canAsk }),
        ...(isOpenCodeQuestion(agentTool?.agentName, params, agentTool?.toolCall) && { pairedQuestion: 'opencode' }),
        ...(isClaudeQuestion(agentTool?.agentName, params, agentTool?.toolCall) && { pairedQuestion: 'claude' }),
        customFields,
        userQuestions: binding.userQuestions,
        ...(binding.permissionQuestions === undefined ? {} : { permissionQuestions: binding.permissionQuestions }),
        getAgent: binding.getAgent,
        ...(binding.onUnavailable === undefined ? {} : { onUnavailable: binding.onUnavailable }),
        ...(binding.locale === undefined ? {} : { locale: binding.locale }),
        ...(hostToolName === undefined ? {} : { hostToolName }),
        ...(hostToolName && hostToolCall && { hostToolCall }),
        ...(hostToolName === undefined || hostToolCall === undefined || binding.approval === undefined
          ? {}
          : {
              ...(runtime === 'codex' &&
                typeof nativeSessionId === 'string' &&
                binding.approval.evaluateElicitation &&
                codexElicitationPolicyAvailable(agentTool?.agentName, params, hostToolCall) && {
                  evaluateOnce: async (agent: unknown) => {
                    const requestId = `dsh-acp-elicitation-${randomUUID()}`
                    const result = await binding.approval!.evaluateElicitation!({
                      requestId,
                      profile: 'codex',
                      agent,
                      params,
                      toolCall: hostToolCall,
                      dshTool: { name: hostToolName },
                      ...(signal && { signal }),
                    })
                    if (result === NO_EXTERNAL_POLICY) return 'not-applicable' as const
                    const { decision } = readExternalPolicyDecision(result)
                    await host.sidecar?.append(SessionId(sessionId), {
                      kind: 'permission',
                      data: {
                        phase: 'elicitation-policy',
                        requestId,
                        agentSessionId: nativeSessionId,
                        toolCallId: hostToolCall.toolCallId,
                        toolName: hostToolName,
                        decision,
                      },
                    })
                    return decision
                  },
                }),
              approveDelegatedOnce: async (approvalSignal?: AbortSignal): Promise<boolean> => {
                const scope = params as { sessionId?: unknown }
                if (typeof scope.sessionId !== 'string') return false
                const raw = hostToolCall.rawInput as { arguments?: unknown } | undefined
                const response = await handlePermission(
                  {
                    sessionId: scope.sessionId,
                    toolCall: {
                      ...hostToolCall,
                      name: hostToolName,
                      title: hostToolName,
                      ...(hostToolName === 'bash' ? { kind: 'execute' as const } : {}),
                      rawInput: raw?.arguments ?? hostToolCall.rawInput,
                    },
                    options: [
                      { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
                      { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
                    ],
                  },
                  approvalSignal,
                  { syntheticApproval: true },
                )
                return response.outcome.outcome === 'selected' && response.outcome.optionId === 'once'
              },
            }),
      })(params, signal)
    },
  }
}
