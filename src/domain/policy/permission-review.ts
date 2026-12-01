import { randomUUID } from 'node:crypto'
import { devinChangesPermissionMode } from '../../contract/devin-review.ts'
import type { RequestPermissionRequest, ToolCallUpdate } from '@agentclientprotocol/sdk'
import { ApprovalReviewError, type ApprovalReviewDecision, type ReviewAgent } from '../../contract/approval-review.ts'
import { redactSecretText, permissionOperationHash, type AcpAiReviewAuditData, type AiReviewOutcome } from './events.ts'
import type { PermissionCopy } from './permission-copy.ts'

export interface PermissionRiskReviewer {
  readonly actor: ReviewAgent
  readonly actorProfileId: string
  readonly actorIdentity?: string
  readonly agent: ReviewAgent
  readonly reviewProfileId: string
  readonly reviewIdentity?: string
  readonly model: string
  readonly policyVersion: string
  /** Original wire action, before native question presentation. */
  readonly toolCall?: ToolCallUpdate
  /** Discovery may withdraw the selected model while durable audit writes are pending. */
  readonly modelAvailable?: () => boolean
  readonly intentCurrent?: () => boolean
  review(toolCall: ToolCallUpdate, signal?: AbortSignal): Promise<ApprovalReviewDecision>
}

type Outcome =
  | { readonly kind: 'human'; readonly reason: (copy: PermissionCopy) => string }
  | { readonly kind: 'allow'; readonly optionId: string }
  | { readonly kind: 'cancel' }

function reviewText(value: string): string {
  return redactSecretText(value)
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
    .trim()
    .slice(0, 512)
}

export function automaticOnceOption(
  options: RequestPermissionRequest['options'],
  kind: 'allow_once' | 'reject_once',
  devin: boolean,
) {
  const choices = options.filter((option) => option.kind === kind)
  if (choices.length !== 1) return undefined
  const choice = choices[0]!
  if (kind === 'allow_once' && devin && devinChangesPermissionMode(choice.optionId)) return undefined
  return choice
}

/** Only the live, durably audited request can consume a reviewer's one-time grant. */
export async function reviewPermissionRisk(
  reviewer: PermissionRiskReviewer,
  params: RequestPermissionRequest,
  toolCall: ToolCallUpdate,
  requestId: string,
  current: () => boolean,
  append: ((data: AcpAiReviewAuditData) => Promise<boolean>) | undefined,
  now: () => number,
  signal?: AbortSignal,
): Promise<Outcome> {
  if (toolCall.toolCallId !== params.toolCall.toolCallId)
    return { kind: 'human', reason: (copy) => copy.reviewUnavailable }
  const choice = automaticOnceOption(params.options, 'allow_once', reviewer.actor === 'devin')
  if (!choice) return { kind: 'human', reason: (copy) => copy.reviewNoOnce }
  const auditUnavailable: Outcome = { kind: 'human', reason: (copy) => copy.reviewAuditUnavailable }
  if (!append) return auditUnavailable
  const attempt = {
    requestId,
    attemptId: randomUUID(),
    agentSessionId: params.sessionId,
    toolCallId: params.toolCall.toolCallId,
    actorAgent: reviewer.actor,
    actorProfileId: reviewText(reviewer.actorProfileId),
    ...(reviewer.actorIdentity && { actorIdentity: reviewer.actorIdentity }),
    reviewAgent: reviewer.agent,
    reviewProfileId: reviewText(reviewer.reviewProfileId),
    ...(reviewer.reviewIdentity && { reviewIdentity: reviewer.reviewIdentity }),
    model: reviewText(reviewer.model),
    policyVersion: reviewText(reviewer.policyVersion),
    operationHash: permissionOperationHash(toolCall),
    operationHashVersion: 2 as const,
  }
  if (!(await append({ ...attempt, phase: 'ai-review-started' }))) return auditUnavailable
  const started = now()
  const cancelled = { status: 'cancelled' } as const
  let result: AiReviewOutcome = cancelled
  if (current()) {
    try {
      const review = await reviewer.review(toolCall, signal)
      const reason = typeof review?.reason === 'string' ? reviewText(review.reason) : ''
      result =
        reason && (review.risk === 'high' || review.risk === 'not_high')
          ? { status: review.risk, reason }
          : { status: 'error', failureCode: 'invalid-response' }
    } catch (error) {
      result =
        error instanceof Error && error.name === 'TimeoutError'
          ? { status: 'timeout' }
          : { status: 'error', failureCode: error instanceof ApprovalReviewError ? error.code : 'review-unavailable' }
    }
  }
  if (!current()) result = cancelled
  const facts = { ...attempt, phase: 'ai-review-result' as const, durationMs: Math.max(0, now() - started) }
  const stored = await append({ ...facts, ...result })
  if (!current() || result.status === 'cancelled') return { kind: 'cancel' }
  if (!stored) return auditUnavailable
  if (reviewer.intentCurrent?.() === false) return { kind: 'human', reason: (copy) => copy.reviewUnavailable }
  if (result.status === 'not_high' && reviewer.modelAvailable?.() === false)
    return { kind: 'human', reason: (copy) => copy.reviewFailures['model-unavailable'] }
  if (result.status === 'not_high') return { kind: 'allow', optionId: choice.optionId }
  if (result.status === 'high') return { kind: 'human', reason: (copy) => copy.reviewHighRisk(result.reason) }
  if (result.status === 'error') {
    const code = result.failureCode ?? 'review-unavailable'
    return { kind: 'human', reason: (copy) => copy.reviewFailures[code] }
  }
  return { kind: 'human', reason: (copy) => copy.reviewTimeout }
}
