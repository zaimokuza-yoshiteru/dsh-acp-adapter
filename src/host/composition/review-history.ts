import { reviewSources, reviewSourceVia } from '../../contract/review-source.ts'
import { isApprovalReviewFailureCode } from '../../contract/approval-review.ts'
import {
  readReviewOperationDetail,
  reviewOperationDetail,
  safeReviewExplanation,
  type AcpReviewOperationDetail,
} from '../../contract/review-operation-detail.ts'
import {
  reviewOperation,
  REVIEW_HISTORY_PAGE_SIZE,
  type AcpReviewHistoryEntry,
  type AcpReviewHistoryPage,
} from '../../contract/review-history.ts'
import { redactSecretText } from '../../domain/policy/events.ts'

interface LedgerEntry {
  readonly seq: number
  readonly time: number
  readonly kind: string
  readonly data: unknown
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function member<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((item) => item === value)
}

const options = ['allow_once', 'allow_always', 'reject_once', 'reject_always'] as const
const risks = ['not_high', 'high', 'unknown', 'error', 'timeout', 'cancelled'] as const
const scopes = ['within_scope', 'conflicts', 'unclear'] as const

function replySource(via: unknown): AcpReviewHistoryEntry['source'] {
  if (reviewSourceVia(via)) return 'ai'
  if (via === 'native-question' || via === 'native-approval' || via === 'acp-ui' || via === 'native-fallback')
    return 'approval'
  if (via === 'external-policy') return 'policy'
  if (via === 'unattended-delegation') return 'delegation'
  return undefined
}

interface OperationSnapshot {
  readonly operation?: AcpReviewHistoryEntry['operation']
  readonly detail: AcpReviewOperationDetail | undefined
}

// Earlier ledgers could retain a transport command after review identified a non-shell tool.
function operationDetail(
  operation: OperationSnapshot['operation'],
  recorded: unknown,
  fallback?: AcpReviewOperationDetail,
) {
  if (!operation || operation === 'execute') return readReviewOperationDetail(recorded) ?? fallback
  return (
    readReviewOperationDetail({ paths: record(recorded)?.paths }) ??
    readReviewOperationDetail({ paths: fallback?.paths })
  )
}

/** Fold only allowed fields. Unstructured Agent titles, raw inputs and tool outputs never enter a client row. */
export function projectApprovalReviews(
  entries: Iterable<LedgerEntry>,
  limit = REVIEW_HISTORY_PAGE_SIZE,
): (AcpReviewHistoryEntry & { reviewSeq: number })[] {
  const requests = new Map<string, AcpReviewHistoryEntry & { reviewSeq: number }>()
  const asked = new Map<string, OperationSnapshot>()
  const started = new Map<string, OperationSnapshot>()
  for (const { kind, seq, time, data: raw } of entries) {
    if (kind !== 'permission' || !Number.isSafeInteger(seq) || !Number.isFinite(new Date(time).getTime())) continue
    const data = record(raw)
    if (!data || typeof data.requestId !== 'string' || !data.requestId) continue
    const id = data.requestId
    if (data.phase === 'asked') {
      const call = record(data.toolCall)
      const operation = reviewOperation(call?.kind)
      asked.set(id, { operation, detail: operationDetail(operation, data.detail, reviewOperationDetail(call)) })
      continue
    }
    const previous = requests.get(id)
    if (previous && previous.seq >= seq) continue
    if (data.phase === 'ai-review-started' || data.phase === 'ai-review-result') {
      const question = asked.get(id) ?? (data.phase === 'ai-review-result' ? started.get(id) : undefined)
      const operation = reviewOperation(data.operation) ?? question?.operation
      const detail = operationDetail(operation, data.detail, question?.detail)
      if (data.phase === 'ai-review-started') started.set(id, { operation, detail })
      else started.delete(id)
      asked.delete(id)
      const model =
        typeof data.model === 'string' &&
        /^[\w.:+-]+(?:\/[\w.:+-]+)*(?:@[\w.+-]+)?(?:\[1m\])?$/i.test(data.model) &&
        data.model.length <= 150 &&
        redactSecretText(data.model) === data.model
          ? data.model
          : undefined
      const reviewer = member(data.reviewAgent, reviewSources) ?? (data.reviewAgent === undefined ? 'devin' : undefined)
      const judgment = data.phase === 'ai-review-result' ? member(data.status, risks) : undefined
      const scope = data.phase === 'ai-review-result' ? member(data.taskScope, scopes) : undefined
      const assessed = judgment === 'high' || judgment === 'not_high' || judgment === 'unknown'
      const reason = assessed ? safeReviewExplanation(data.reason) : undefined
      const alternative = assessed ? safeReviewExplanation(data.alternative) : undefined
      const durationMs =
        data.phase === 'ai-review-result' &&
        typeof data.durationMs === 'number' &&
        Number.isSafeInteger(data.durationMs) &&
        data.durationMs >= 0
          ? data.durationMs
          : undefined
      requests.set(id, {
        reviewSeq: previous?.reviewSeq ?? seq,
        reviewTime: previous?.reviewTime ?? time,
        seq,
        time,
        ...(detail && { detail }),
        ...(reason && { reason }),
        ...(alternative && { alternative }),
        ...(durationMs !== undefined && { durationMs }),
        ...(judgment === 'error' && isApprovalReviewFailureCode(data.failureCode) && { failureCode: data.failureCode }),
        ...(operation && { operation }),
        ...(model && { model }),
        ...(reviewer && { reviewer }),
        judgment: judgment ?? 'unrecorded',
        ...(scope && { scope }),
        reply: previous?.reply ?? 'unrecorded',
        ...(previous?.source && { source: previous.source }),
      })
    } else if (data.phase === 'decided') {
      const question = asked.get(id)
      asked.delete(id)
      const source = replySource(data.decisionVia)
      if ((!previous && source !== 'ai') || previous?.reply === 'withdrawn') continue
      const reply =
        data.outcome === 'cancelled'
          ? 'cancelled'
          : data.outcome === 'selected'
            ? (member(data.selectedOptionKind, options) ?? 'selected')
            : 'unrecorded'
      const base = previous ?? {
        reviewSeq: seq,
        reviewTime: time,
        judgment: 'unrecorded' as const,
        reviewer: reviewSourceVia(data.decisionVia)!,
        ...(question?.operation && { operation: question.operation }),
        ...(question?.detail && { detail: question.detail }),
      }
      requests.set(id, { ...base, seq, time, reply, ...(source && { source }) })
    } else if (data.phase === 'decision-withdrawn' && previous) {
      const withdrawnReply = member(previous.reply, [...options, 'selected'] as const)
      requests.set(id, { ...previous, seq, time, reply: 'withdrawn', ...(withdrawnReply && { withdrawnReply }) })
    }
  }
  return [...requests.values()].sort((a, b) => b.reviewSeq - a.reviewSeq).slice(0, limit)
}

export function projectApprovalReviewPage(entries: Iterable<LedgerEntry>): AcpReviewHistoryPage {
  const records = projectApprovalReviews(entries, REVIEW_HISTORY_PAGE_SIZE + 1)
  if (records.length <= REVIEW_HISTORY_PAGE_SIZE) return { reviews: records }
  const reviews = records.slice(0, REVIEW_HISTORY_PAGE_SIZE)
  return { reviews, nextBeforeSeq: reviews[reviews.length - 1]!.reviewSeq }
}
