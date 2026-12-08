/** Read-only facts for the current DSH session. A judgment and an ACP reply are independent. */
export interface AcpReviewHistoryEntry {
  readonly seq: number
  readonly time: number
  readonly reviewer?: 'devin' | 'opencode'
  readonly model?: string
  readonly operation?:
    'read' | 'edit' | 'delete' | 'move' | 'search' | 'execute' | 'think' | 'fetch' | 'switch_mode' | 'other'
  readonly judgment: 'unrecorded' | 'not_high' | 'high' | 'unknown' | 'error' | 'timeout' | 'cancelled'
  readonly scope?: 'within_scope' | 'conflicts' | 'unclear'
  readonly reply:
    | 'unrecorded'
    | 'allow_once'
    | 'allow_always'
    | 'reject_once'
    | 'reject_always'
    | 'selected'
    | 'cancelled'
    | 'withdrawn'
  readonly source?: 'ai' | 'approval' | 'policy' | 'delegation'
}

export interface AcpReviewHistoryResponse {
  readonly sessionId: string
  readonly reviews: readonly AcpReviewHistoryEntry[]
}
