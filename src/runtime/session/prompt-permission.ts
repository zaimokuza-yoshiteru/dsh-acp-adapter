import type * as acp from '@agentclientprotocol/sdk'
import { claudeReviewToolCall, supportsClaudeApproval } from '../../agents/review-claude.ts'
import type { PendingPermissionResponse } from '../../protocol/v1/permission-response.ts'
import { isOpenCodeChildPermission, isOpenCodePeer } from '../../agents/opencode.ts'
import { devinPermissionIdentity, isDevinMcpRequest } from '../../agents/devin.ts'
import {
  confirmPermissionResponse,
  discardPermissionResponse,
  rejectPermissionOnce,
  type AcpPermissionFeedback,
} from '../../domain/policy/permissions.ts'
import { permissionEvidence, type AcpMcpLease, type WorktreeRefusal } from './mcp-lease.ts'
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

export interface PendingPermission {
  readonly call: acp.ToolCallUpdate
  readonly controller: AbortController
}

function finished(call: acp.ToolCallUpdate): boolean {
  return call.status === 'completed' || call.status === 'failed'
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
  reviewedOperations: WeakMap<acp.ToolCallUpdate, PendingPermission>
  handler: NonNullable<AcpSessionRuntimeOptions['onPermissionRequest']>
  onPermissionCheck: AcpSessionRuntimeOptions['onPermissionCheck']
  lease(): AcpMcpLease | undefined
  worktreeRefusal?(tool: string, call: acp.ToolCallUpdate): WorktreeRefusal | undefined
  agent(): acp.Implementation | null | undefined
  verifiedCwd(): string | undefined
  isCurrent(input: ReviewInput): boolean
  rememberFeedback(feedback: AcpPermissionFeedback): void
}

interface Delivery {
  current(): boolean
  delivered?(): void
}

/** Resolve one request against its live prompt, including revocation after an asynchronous human or AI answer. */
export async function resolvePromptPermission(
  params: acp.RequestPermissionRequest,
  scope: PromptPermissionScope,
): Promise<PendingPermissionResponse> {
  const { snapshots, reviewedOperations } = scope
  const id = params.toolCall.toolCallId
  if (!snapshots) return { outcome: { outcome: 'cancelled' } }
  const previous = snapshots.get(id) ?? { toolCallId: id }
  // The lifetime of the requested operation applies equally to human, policy
  // and AI answers. A subsequent request for the same call replaces this one.
  reviewedOperations.get(previous)?.controller.abort()
  if (finished(previous) || finished(params.toolCall)) return { outcome: { outcome: 'cancelled' } }
  const call = mergeToolCallSnapshot(previous, params.toolCall)
  const controller = new AbortController()
  snapshots.set(id, previous)
  reviewedOperations.set(previous, { call, controller })
  const signal = scope.signal ? AbortSignal.any([scope.signal, controller.signal]) : controller.signal
  const release = () => {
    const latest = snapshots.get(id)
    if (latest && reviewedOperations.get(latest)?.call === call) reviewedOperations.delete(latest)
  }
  const delivery: Delivery = { current: () => !signal.aborted }
  try {
    const response = await decidePermission(params, scope, call, signal, delivery)
    if (response.outcome.outcome !== 'selected') {
      release()
      return response
    }
    let finished = false
    return {
      ...response,
      finish(current) {
        if (finished) return { outcome: { outcome: 'cancelled' } }
        finished = true
        try {
          return confirmPermissionResponse(response, () => current() && delivery.current(), delivery.delivered)
            ? response
            : discardPermissionResponse(response)
        } finally {
          release()
        }
      },
    }
  } catch (error) {
    release()
    throw error
  }
}

async function decidePermission(
  params: acp.RequestPermissionRequest,
  scope: PromptPermissionScope,
  toolCall: acp.ToolCallUpdate,
  signal: AbortSignal,
  delivery: Delivery,
): Promise<acp.RequestPermissionResponse> {
  const { snapshots, review, handler } = scope
  const cancelled = (): acp.RequestPermissionResponse => ({ outcome: { outcome: 'cancelled' } })
  const hasDirectInput = params.toolCall.rawInput !== undefined
  const directKind = params.toolCall.kind
  const request = { ...params, toolCall }
  // Reserve the call before inspection can yield, even if this attempt is
  // later cancelled. A repeated call id invalidates any previous display hint.
  const observed = review?.observePermission?.(request)
  const input = review?.reviewInput?.()
  // Capture before the first await. A later snapshot cannot supply missing consent or arguments.
  // A subagent can ask before its child session is attached. These callbacks
  // look like root calls. Keep that prompt manual after any delegation.
  const claudeOperation =
    input && supportsClaudeApproval(scope.agent(), snapshots?.values())
      ? claudeReviewToolCall(params, snapshots?.get(params.toolCall.toolCallId))
      : undefined
  const receipt = review?.onReviewReply && input ? observeReviewReply(review.onReviewReply) : undefined
  const lease = scope.lease()
  const currentPeerIdentity = () => {
    const previous = snapshots?.get(params.toolCall.toolCallId)
    return devinPermissionIdentity(scope.agent(), previous, params.toolCall)
  }
  const inspectPromise = Promise.resolve(lease?.inspectPermission?.(request, currentPeerIdentity(), params.toolCall))
  const targetSignal = lease?.permissionSignal?.(request)
  const inspectionSignal = targetSignal ? AbortSignal.any([signal, targetSignal]) : signal
  const inspected = await raceAbort(inspectPromise, inspectionSignal, () => undefined)
  if (inspectionSignal.aborted) return cancelled()
  const lazyDispatch = inspected?.identitySource === 'antigravity-deferred-input'
  const verifiedToolName =
    inspected?.reason === 'approval-required' && targetSignal !== undefined ? inspected.verifiedToolName : undefined
  // A prior streaming snapshot or a normalized presentation can be incomplete.
  // Only the current permission request can establish a syntax failure.
  const patchKind = request.toolCall.kind
  const evidence = verifiedToolName === undefined ? undefined : inspected?.[permissionEvidence]
  const lazyExecute = directKind === 'execute' && lazyDispatch && evidence?.wrappedArguments !== undefined
  const patchInput =
    hasDirectInput && (patchKind == null || patchKind === 'edit' || patchKind === 'other' || lazyExecute)
  const patch =
    verifiedToolName === 'apply_patch' && patchInput
      ? lease?.inspectPatch?.(request.toolCall, evidence?.wrappedArguments)
      : undefined
  const patchDenial = patch?.denial
  const worktreeDenial =
    verifiedToolName !== undefined && lease === scope.lease()
      ? scope.worktreeRefusal?.(verifiedToolName, request.toolCall)
      : undefined
  const reason = patchDenial ? 'invalid-patch' : worktreeDenial ? 'worktree-unsupported' : undefined
  if (scope.onPermissionCheck !== undefined) {
    // Audit stores only the bounded decision facts, never capability names or addresses.
    try {
      await scope.onPermissionCheck(
        reason ? { ...inspected, reason } : inspected ? { ...inspected } : { reason: 'bridge-unavailable' },
        request,
      )
    } catch {
      return cancelled()
    }
  }
  // A matching DSH title alone does not establish identity, but it
  // is ambiguous ownership and must retain the bridge's revocation fence.
  const ownedByBridge =
    targetSignal !== undefined ||
    inspected?.reason !== 'identity-unmatched' ||
    inspected.titleMatchesCurrentTool === true
  const decisionRevoked = () =>
    (targetSignal !== undefined || inspected?.reason === 'approval-required') &&
    lease?.validatePermissionDecision?.(request, currentPeerIdentity()) === false
  const refusal = patchDenial ?? worktreeDenial
  delivery.current = () =>
    !inspectionSignal.aborted &&
    (!ownedByBridge || (lease === scope.lease() && !lease?.signal.aborted)) &&
    !decisionRevoked() &&
    (!refusal || refusal.isCurrentOwner())
  if (inspected?.reason === 'inactive-connection' || inspected?.reason === 'inactive-prompt' || !delivery.current())
    return cancelled()
  // Reuse the checked identity and revocation decision recorded in the audit.
  if (inspected?.reason === 'invalid-tool-name') return inspected.response ?? cancelled()
  if (refusal) {
    const response = rejectPermissionOnce(request)
    const report = () => {
      scope.rememberFeedback(refusal)
      worktreeDenial?.notify()
    }
    if (response.outcome.outcome === 'selected') delivery.delivered = report
    else report()
    return response
  }
  // A title can fence revocation, never establish permission identity. Keep
  // ambiguous evidence intact for human inspection and policy denials.
  const ambiguous =
    inspected?.ambiguous === true ||
    (verifiedToolName === undefined &&
      (targetSignal !== undefined ||
        inspected?.titleMatchesCurrentTool === true ||
        inspected?.unverifiedMcp === true ||
        inspected?.identitySource === 'codebuddy-deferred-input' ||
        inspected?.identitySource === 'codex-input' ||
        inspected?.reason === 'approval-required')) ||
    (verifiedToolName === 'apply_patch' && (!patchInput || patch?.ambiguous === true))
  // A verified patch can have an accurate file summary and still require a person.
  const humanOnly = ambiguous || patch?.humanReviewOnly === true
  // Preserve the established policy classification separately from the direct
  // request kind. An ambiguous request always keeps its original envelope.
  const policyCall = ambiguous ? request.toolCall : (evidence?.call ?? request.toolCall)
  // Native Agent permissions outlive an unrelated MCP bridge. A permission
  // for this bridge instead remains revocable while the user is answering;
  // a late answer cannot authorize a retired capability.
  const approvalSignal =
    ownedByBridge && lease !== undefined ? AbortSignal.any([inspectionSignal, lease.signal]) : inspectionSignal
  const sessionModel = input?.model?.()
  const intent = input?.capture?.()
  const observation = verifiedToolName && !ambiguous ? observed : undefined
  const onRecorded = observation?.recorded
  let denial: AcpPermissionFeedback | undefined
  const pending = handler(
    { ...request, toolCall: policyCall },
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
      ...(claudeOperation && { claudeOperation }),
      agent: scope.agent(),
      toolCall: request.toolCall,
      current: () => {
        if (!scope.isCurrent(input)) return false
        if (isOpenCodePeer(scope.agent()?.name) && sessionModel !== input.model?.()) return false
        return !approvalSignal.aborted
      },
      humanOnly:
        humanOnly ||
        inspected?.reason === 'bridge-unavailable' ||
        isOpenCodeChildPermission(
          scope.agent()?.name,
          params._meta,
          params.toolCall._meta,
          request.toolCall._meta,
          snapshots?.get(request.toolCall.toolCallId)?._meta,
        ) ||
        (verifiedToolName === undefined && isDevinMcpRequest(scope.agent(), request.toolCall)),
    },
    ambiguous ? undefined : verifiedToolName,
    humanOnly || patch?.targets || directKind !== undefined || onRecorded
      ? {
          ...(onRecorded && { onRecorded }),
          ...(humanOnly && { humanReviewOnly: true }),
          ...(!ambiguous && patch?.targets && { patchTargets: patch.targets }),
          ...(directKind !== undefined && { transportKind: directKind }),
        }
      : undefined,
  )
  // Recheck after the race, even when the answer resolved in the same microtask as cancellation.
  const response = await raceAbort(pending, approvalSignal, cancelled)
  if (!confirmPermissionResponse(response, delivery.current)) {
    // If cancellation won the race, the review scope still owns any outstanding audit write.
    // A selected answer that arrives after this point must also carry its withdrawal.
    if (response.outcome.outcome === 'cancelled') void pending.then(discardPermissionResponse).catch(() => {})
    return discardPermissionResponse(response)
  }
  const rememberDenial = () => {
    if (
      denial !== undefined &&
      denial.isCurrentOwner() &&
      (denial.selectedOptionId === undefined ||
        (response.outcome.outcome === 'selected' && response.outcome.optionId === denial.selectedOptionId))
    ) {
      scope.rememberFeedback(denial)
      if (denial.unattended) review?.onDelegationBlocked?.(denial.text)
    }
  }
  if (response.outcome.outcome === 'cancelled') {
    rememberDenial()
    observation?.delivered(response)
  } else {
    delivery.delivered = () => {
      rememberDenial()
      receipt?.delivered(response)
      observation?.delivered(response)
    }
  }
  return response
}
