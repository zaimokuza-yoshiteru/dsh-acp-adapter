import type * as acp from '@agentclientprotocol/sdk'
import type { AcpPermissionAuditData } from '../../domain/policy/events.ts'

type ReviewResult = Extract<AcpPermissionAuditData, { phase: 'ai-review-result' }>
type CompletedReview = Extract<ReviewResult, { reason: string }>

/** A prompt-local presentation receipt. No input, command, path, credentials or raw response is copied. */
export interface ReviewReplyActivity {
  readonly requestId: string
  readonly toolCallId: string
  readonly judgment: ReviewResult['status']
  readonly scope?: CompletedReview['taskScope']
  readonly reply: 'allow_once' | 'reject_once' | 'withdrawn'
  /** Existing redacted refusal guidance, shown only for an effective rejection. */
  readonly reason?: string
  readonly alternative?: string
}

/** Correlate the audit commit with the response that passed this exact request's final runtime guards. */
export function observeReviewReply(publish: (receipt: ReviewReplyActivity) => void) {
  let review: ReviewResult | undefined
  let selected: { optionId: string; kind: 'allow_once' | 'reject_once' } | undefined
  let published: ReviewReplyActivity['reply'] | undefined
  const emit = (reply: ReviewReplyActivity['reply']) => {
    if (!review || published === reply || published === 'withdrawn') return
    published = reply
    try {
      publish({
        requestId: review.requestId,
        toolCallId: review.toolCallId,
        judgment: review.status,
        ...('taskScope' in review && review.taskScope && { scope: review.taskScope }),
        reply,
        ...(reply === 'reject_once' && 'reason' in review && { reason: review.reason }),
        ...(reply === 'reject_once' &&
          'alternative' in review &&
          review.alternative && { alternative: review.alternative }),
      })
    } catch {
      // A retired presentation must not change the reply or a committed withdrawal.
    }
  }

  return {
    recorded(data: AcpPermissionAuditData) {
      if (data.phase === 'ai-review-result') {
        review = data
        return
      }
      if (
        !review ||
        !('requestId' in data) ||
        !('toolCallId' in data) ||
        data.requestId !== review.requestId ||
        data.toolCallId !== review.toolCallId ||
        data.agentSessionId !== review.agentSessionId
      )
        return
      if (data.phase === 'decision-withdrawn' && selected) emit('withdrawn')
      if (data.phase !== 'decided') return
      selected =
        data.outcome === 'selected' &&
        (data.decisionVia === 'devin-ai' || data.decisionVia === 'opencode-ai') &&
        typeof data.optionId === 'string' &&
        (data.selectedOptionKind === 'allow_once' || data.selectedOptionKind === 'reject_once')
          ? { optionId: data.optionId, kind: data.selectedOptionKind }
          : undefined
    },
    delivered(response: acp.RequestPermissionResponse) {
      if (selected && response.outcome.outcome === 'selected' && response.outcome.optionId === selected.optionId)
        emit(selected.kind)
    },
  }
}
