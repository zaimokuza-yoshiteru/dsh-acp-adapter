import type { ApprovalReviewFailureCode } from './approval-review.ts'
import type { AcpReviewOperationDetail } from './review-operation-detail.ts'

export const REVIEW_HISTORY_PAGE_SIZE = 30

const reviewOperations = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
] as const

export function reviewOperation(value: unknown): (typeof reviewOperations)[number] | undefined {
  return reviewOperations.find((kind) => kind === value)
}

type SelectedReviewReply = 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | 'selected'

/** Read-only facts for the current DSH session. A judgment and an ACP reply are independent. */
export interface AcpReviewHistoryEntry {
  readonly seq: number
  readonly time: number
  readonly reviewer?: import('./review-source.ts').ReviewSource
  readonly model?: string
  readonly operation?: (typeof reviewOperations)[number]
  /** First independent review in the request. Stable across a later decision or withdrawal. */
  readonly reviewSeq?: number
  /** Time of the first review fact. time above is the latest effective transition. */
  readonly reviewTime?: number
  readonly detail?: AcpReviewOperationDetail
  readonly failureCode?: ApprovalReviewFailureCode
  readonly reason?: string
  readonly alternative?: string
  /** Measured worker review time, in milliseconds. Missing for old or pending attempts. */
  readonly durationMs?: number
  readonly judgment: 'unrecorded' | 'not_high' | 'high' | 'unknown' | 'error' | 'timeout' | 'cancelled'
  readonly scope?: 'within_scope' | 'conflicts' | 'unclear'
  readonly reply: SelectedReviewReply | 'unrecorded' | 'cancelled' | 'withdrawn'
  /** The selection that lost effect. An old ledger may record withdrawal without a selection. */
  readonly withdrawnReply?: SelectedReviewReply
  /** Source of the ACP decision, including the original selection when it was withdrawn. */
  readonly source?: 'ai' | 'approval' | 'policy' | 'delegation'
}

export interface AcpReviewHistoryPage {
  readonly reviews: readonly AcpReviewHistoryEntry[]
  /** Exclusive anchor for the next page, only present when older requests exist. */
  readonly nextBeforeSeq?: number
}

export interface AcpReviewHistoryResponse extends AcpReviewHistoryPage {
  readonly sessionId: string
}
