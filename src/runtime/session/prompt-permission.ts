import type * as acp from '@agentclientprotocol/sdk'
import { isOpenCodeChildPermission, isOpenCodePeer } from '../../agents/opencode.ts'
import { devinPermissionIdentity, isDevinMcpRequest } from '../../agents/devin.ts'
import {
  discardPermissionResponse,
  rejectPermissionOnce,
  permissionResponseCurrent,
  type AcpPermissionFeedback,
} from '../../domain/policy/permissions.ts'
import type { AcpMcpLease } from './mcp-lease.ts'
import type { AcpPromptOptions, AcpSessionRuntimeOptions } from './session-runtime.ts'
import { observeReviewReply } from './review-reply-activity.ts'

/** ACP tool updates are top-level patches. Keep the detached fields that can
 * make a later id-only permission request understandable to the user. */
export function mergeToolCallSnapshot(
  previous: acp.ToolCallUpdate | undefined,
  patch: acp.ToolCallUpdate,
): acp.ToolCallUpdate {
  const next: acp.ToolCallUpdate = { ...(previous ?? {}), toolCallId: patch.toolCallId }
  if (patch.kind !== undefined) next.kind = patch.kind
  if (patch.status !== undefined) next.status = patch.status
  // ACP explicitly treats `name: null` as unchanged. A created tool call has
  // a required title, so retain that useful title across nullable updates too.
  if (patch.title !== undefined && patch.title !== null) next.title = patch.title
  if (patch.name !== undefined && patch.name !== null) next.name = patch.name
  if (patch.content !== undefined) next.content = patch.content
  if (patch.locations !== undefined) next.locations = patch.locations
  if (patch.rawInput !== undefined) next.rawInput = patch.rawInput
  if (patch.rawOutput !== undefined) next.rawOutput = patch.rawOutput
  if (patch._meta !== undefined) next._meta = patch._meta
  return structuredClone(next)
}

/** Permission requests may omit details already published for the same opaque call id. */
function permissionToolCall(
  snapshots: ReadonlyMap<string, acp.ToolCallUpdate> | undefined,
  request: acp.ToolCallUpdate,
): acp.ToolCallUpdate {
  const prior = snapshots?.get(request.toolCallId)
  return prior === undefined ? structuredClone(request) : mergeToolCallSnapshot(prior, request)
}

export async function raceAbort<T>(pending: Promise<T>, signal: AbortSignal | undefined, onAbort: () => T): Promise<T> {
  if (signal === undefined) return await pending
  let listener: (() => void) | undefined
  const aborted = new Promise<T>((resolve) => {
    listener = () => resolve(onAbort())
    if (signal.aborted) listener()
    else signal.addEventListener('abort', listener, { once: true })
  })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    if (listener !== undefined) signal.removeEventListener('abort', listener)
  }
}

type ReviewInput = ReturnType<NonNullable<AcpPromptOptions['reviewInput']>>
interface PromptPermissionScope {
  review: AcpPromptOptions | undefined
  signal: AbortSignal | undefined
  snapshots: Map<string, acp.ToolCallUpdate> | undefined
  reviewedOperations: WeakMap<acp.ToolCallUpdate, acp.ToolCallUpdate>
  handler: NonNullable<AcpSessionRuntimeOptions['onPermissionRequest']>
  onPermissionCheck: AcpSessionRuntimeOptions['onPermissionCheck']
  lease(): AcpMcpLease | undefined
  agent(): acp.Implementation | null | undefined
  verifiedCwd(): string | undefined
  isCurrent(input: ReviewInput): boolean
  rememberFeedback(feedback: AcpPermissionFeedback): void
}

/** Resolve one request against its live prompt, including revocation after an asynchronous human or AI answer. */
export async function resolvePromptPermission(
  params: acp.RequestPermissionRequest,
  scope: PromptPermissionScope,
): Promise<acp.RequestPermissionResponse> {
  const { snapshots, review, handler, signal } = scope
  const cancelled = (): acp.RequestPermissionResponse => ({ outcome: { outcome: 'cancelled' } })
  const hasDirectInput = params.toolCall.rawInput !== undefined
  const request = {
    ...params,
    toolCall: permissionToolCall(snapshots, params.toolCall),
  }
  const input = review?.reviewInput?.()
  const receipt = review?.onReviewReply && input ? observeReviewReply(review.onReviewReply) : undefined
  if (input && snapshots && request.toolCall.status !== 'completed' && request.toolCall.status !== 'failed') {
    const previous = snapshots.get(request.toolCall.toolCallId) ?? { toolCallId: request.toolCall.toolCallId }
    snapshots.set(request.toolCall.toolCallId, previous)
    scope.reviewedOperations.set(previous, request.toolCall)
  }
  const lease = scope.lease()
  const currentPeerIdentity = () => {
    const previous = snapshots?.get(params.toolCall.toolCallId)
    return devinPermissionIdentity(scope.agent(), previous, params.toolCall)
  }
  const inspectPromise = Promise.resolve(lease?.inspectPermission?.(request, currentPeerIdentity()))
  const targetSignal = lease?.permissionSignal?.(request)
  const inspectionSignal =
    targetSignal === undefined
      ? signal
      : AbortSignal.any(signal === undefined ? [targetSignal] : [signal, targetSignal])
  let inspected: Awaited<typeof inspectPromise>
  if (inspectionSignal === undefined) inspected = await inspectPromise
  else {
    const abortToken = Symbol('permission-abort')
    let onAbort: (() => void) | undefined
    const aborted = new Promise<typeof abortToken>((resolve) => {
      onAbort = () => resolve(abortToken)
      if (inspectionSignal?.aborted) onAbort()
      else inspectionSignal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      const result = await Promise.race([inspectPromise, aborted])
      if (result === abortToken) return cancelled()
      inspected = result
    } finally {
      if (onAbort !== undefined) inspectionSignal.removeEventListener('abort', onAbort)
    }
  }
  // A prior streaming snapshot or a normalized presentation can be incomplete.
  // Only the current permission request can establish a syntax failure.
  const patchDenial =
    inspected?.reason === 'approval-required' &&
    inspected.verifiedToolName === 'apply_patch' &&
    targetSignal !== undefined &&
    !targetSignal.aborted &&
    request.toolCall.status !== 'failed' &&
    request.toolCall.status !== 'completed' &&
    hasDirectInput
      ? lease?.invalidPatchFeedback?.(request.toolCall)
      : undefined
  if (scope.onPermissionCheck !== undefined) {
    // Audit stores only the bounded decision facts, never capability names or addresses.
    try {
      await scope.onPermissionCheck(
        patchDenial ? { ...inspected, reason: 'invalid-patch' } : (inspected ?? { reason: 'bridge-unavailable' }),
        request,
      )
    } catch {
      return cancelled()
    }
  }
  // A matching DSH title alone does not establish identity, but it
  // is ambiguous ownership and must retain the bridge's revocation fence.
  const ownedByBridge = inspected?.reason !== 'identity-unmatched' || inspected.titleMatchesCurrentTool === true
  const decisionRevoked = () =>
    (targetSignal !== undefined || inspected?.reason === 'approval-required') &&
    lease?.validatePermissionDecision?.(request, currentPeerIdentity()) === false
  if (
    inspectionSignal?.aborted ||
    inspected?.reason === 'inactive-connection' ||
    inspected?.reason === 'inactive-prompt' ||
    (ownedByBridge && (lease !== scope.lease() || lease?.signal.aborted)) ||
    decisionRevoked()
  )
    return cancelled()
  // Reuse the checked identity and revocation decision recorded in the audit.
  if (inspected?.reason === 'invalid-tool-name') return inspected.response ?? cancelled()
  if (patchDenial) {
    if (!patchDenial.isCurrentOwner()) return cancelled()
    scope.rememberFeedback(patchDenial)
    return rejectPermissionOnce(request)
  }
  // Resolve bridge decisions against the original wire identity first; normalize
  // only the request shown by the native approval surface.
  // Native Agent permissions outlive an unrelated MCP bridge. A permission
  // for this bridge instead remains revocable while the user is answering;
  // a late answer cannot authorize a retired capability.
  const approvalSignal =
    ownedByBridge && lease !== undefined
      ? AbortSignal.any(inspectionSignal === undefined ? [lease.signal] : [inspectionSignal, lease.signal])
      : inspectionSignal
  const verifiedToolName =
    inspected?.reason === 'approval-required' && targetSignal !== undefined ? inspected.verifiedToolName : undefined
  const sessionModel = input?.model?.()
  const intent = input?.capture?.()
  let denial: AcpPermissionFeedback | undefined
  const pending = handler(
    { ...request, toolCall: lease?.presentTool?.(request.toolCall) ?? request.toolCall },
    approvalSignal,
    (feedback) => {
      denial = feedback
    },
    input && {
      ...(receipt && { onRecorded: receipt.recorded }),
      task: intent?.task ?? input.task,
      ...(intent && { intentCurrent: intent.current }),
      sessionModel,
      verifiedActorCwd: scope.verifiedCwd(),
      agent: scope.agent(),
      toolCall: request.toolCall,
      current: () => {
        if (!scope.isCurrent(input)) return false
        if (isOpenCodePeer(scope.agent()?.name) && sessionModel !== input.model?.()) return false
        const latest = snapshots?.get(request.toolCall.toolCallId)
        return latest !== undefined && scope.reviewedOperations.get(latest) === request.toolCall
      },
      humanOnly:
        isOpenCodeChildPermission(
          scope.agent()?.name,
          params._meta,
          params.toolCall._meta,
          request.toolCall._meta,
          snapshots?.get(request.toolCall.toolCallId)?._meta,
        ) ||
        (verifiedToolName === undefined && isDevinMcpRequest(scope.agent(), request.toolCall)) ||
        (inspected !== undefined &&
          (inspected.reason === 'identity-unmatched' ? inspected.titleMatchesCurrentTool === true : !verifiedToolName)),
    },
    verifiedToolName,
  )
  // Recheck after the race, even when the answer resolved in the same microtask as cancellation.
  const response = await raceAbort(pending, approvalSignal, cancelled)
  if (
    approvalSignal?.aborted ||
    (ownedByBridge && lease !== scope.lease()) ||
    decisionRevoked() ||
    !permissionResponseCurrent(response)
  ) {
    // If cancellation won the race, the review scope still owns any outstanding audit write.
    // A selected answer that arrives after this point must also carry its withdrawal.
    if (response.outcome.outcome === 'cancelled') void pending.then(discardPermissionResponse).catch(() => {})
    return discardPermissionResponse(response)
  }
  if (
    denial !== undefined &&
    denial.isCurrentOwner() &&
    (denial.selectedOptionId === undefined ||
      (response.outcome.outcome === 'selected' && response.outcome.optionId === denial.selectedOptionId))
  ) {
    scope.rememberFeedback(denial)
    if (denial.unattended) review?.onDelegationBlocked?.(denial.text)
  }
  receipt?.delivered(response)
  return response
}
