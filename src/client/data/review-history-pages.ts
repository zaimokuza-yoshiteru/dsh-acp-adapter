import type { AcpReviewHistoryEntry, AcpReviewHistoryResponse } from '../../contract/review-history.ts'

export type ReadApprovalReviews = (sessionId: string, beforeSeq?: number) => Promise<AcpReviewHistoryResponse>

export interface ReviewPages {
  rows: readonly AcpReviewHistoryEntry[]
  nextBeforeSeq?: number
  depth: number
}

export function reviewKey(row: AcpReviewHistoryEntry): number {
  return row.reviewSeq ?? row.seq
}

/** Continue the loaded cursor chain, or reread it from the head after a live decision changes. */
export async function readReviewPages(
  read: ReadApprovalReviews,
  sessionId: string,
  depth: number,
  signal: AbortSignal,
  previous?: ReviewPages,
): Promise<ReviewPages> {
  const rows = new Map(previous?.rows.map((row) => [reviewKey(row), row]))
  let pages = previous?.depth ?? 0
  let cursor = previous?.nextBeforeSeq
  while (pages < depth && (pages === 0 || cursor !== undefined)) {
    signal.throwIfAborted()
    const result = await read(sessionId, cursor)
    signal.throwIfAborted()
    if (result.sessionId !== sessionId) throw new Error('Unexpected ACP review history session')
    for (const row of result.reviews) rows.set(reviewKey(row), row)
    const next = result.nextBeforeSeq
    if (next !== undefined && (!Number.isSafeInteger(next) || next <= 0 || (cursor !== undefined && next >= cursor)))
      throw new Error('Invalid ACP review history cursor')
    cursor = next
    pages++
  }
  return { rows: [...rows.values()], ...(cursor !== undefined && { nextBeforeSeq: cursor }), depth: pages }
}
