import { expect, it, vi } from 'vitest'
import type { AcpReviewHistoryEntry, AcpReviewHistoryResponse } from '../../../src/contract/review-history.ts'
import { readReviewPages, type ReadApprovalReviews } from '../../../src/client/data/review-history-pages.ts'
import { formatReviewArguments, reviewCommandPreview } from '../../../src/client/ui/review-operation-display.ts'

const signal = new AbortController().signal
function row(
  reviewSeq: number,
  seq = reviewSeq,
  reply: AcpReviewHistoryEntry['reply'] = 'allow_once',
): AcpReviewHistoryEntry {
  return { reviewSeq, seq, time: 1000, judgment: 'not_high', reply }
}
const page = (reviews: readonly AcpReviewHistoryEntry[], nextBeforeSeq?: number): AcpReviewHistoryResponse => ({
  sessionId: 's',
  reviews,
  ...(nextBeforeSeq !== undefined && { nextBeforeSeq }),
})

it('appends only the next page, retaining request order and updating a withdrawn request once', async () => {
  const read = vi
    .fn<ReadApprovalReviews>()
    .mockResolvedValueOnce(page([row(31), row(30)], 30))
    .mockResolvedValueOnce(page([row(30, 40, 'withdrawn'), row(25)]))
  const first = await readReviewPages(read, 's', 1, signal)
  const loaded = await readReviewPages(read, 's', 2, signal, first)
  expect(read.mock.calls).toEqual([
    ['s', undefined],
    ['s', 30],
  ])
  expect(loaded.rows.map((item) => [item.reviewSeq, item.reply])).toEqual([
    [31, 'allow_once'],
    [30, 'withdrawn'],
    [25, 'allow_once'],
  ])
  expect(loaded.nextBeforeSeq).toBeUndefined()
  expect(await readReviewPages(read, 's', 3, signal, loaded)).toEqual(loaded)
  expect(read).toHaveBeenCalledTimes(2)
})

it('rereads every displayed page on a live revision and accepts the old one-page response', async () => {
  const read = vi
    .fn<ReadApprovalReviews>()
    .mockResolvedValueOnce(page([row(31)], 31))
    .mockResolvedValueOnce(page([row(30, 50, 'withdrawn')]))
  expect((await readReviewPages(read, 's', 2, signal)).rows).toEqual([row(31), row(30, 50, 'withdrawn')])
  const legacy: AcpReviewHistoryEntry = { seq: 7, time: 0, judgment: 'error', reply: 'selected' }
  const oldHost = vi.fn<ReadApprovalReviews>().mockResolvedValueOnce(page([legacy]))
  expect((await readReviewPages(oldHost, 's', 2, signal)).rows).toEqual([legacy])
  expect(oldHost).toHaveBeenCalledTimes(1)
})

it('refuses stale cross-session responses and non-progressing cursors', async () => {
  await expect(
    readReviewPages(async () => ({ ...page([row(6)]), sessionId: 'other' }), 's', 1, signal),
  ).rejects.toThrow('session')
  await expect(readReviewPages(async () => page([row(6)], 6), 's', 2, signal)).rejects.toThrow('cursor')
})

it('discards late results after the modal closes or switches sessions', async () => {
  const result = Promise.withResolvers<AcpReviewHistoryResponse>()
  const controller = new AbortController()
  const load = readReviewPages(() => result.promise, 's', 2, controller.signal)
  controller.abort()
  result.resolve(page([row(1)], 1))
  await expect(load).rejects.toMatchObject({ name: 'AbortError' })
})

it('preserves boundaries and literal quotes for display-only argument vectors', () => {
  expect(formatReviewArguments(['git', 'diff', 'a file', '', 'literal"quote', 'line\nbreak'])).toBe(
    ['git', 'diff', '"a file"', '""', JSON.stringify('literal"quote'), JSON.stringify('line\nbreak')].join(' '),
  )
})

it('shows the complete compact command for new and historical argument layouts', () => {
  expect(reviewCommandPreview({ command: 'git', argv: ['git', 'status', '--short'] })).toBe('git status --short')
  expect(reviewCommandPreview({ command: 'git', argv: ['status', '--short'] })).toBe('git status --short')
  expect(reviewCommandPreview({ command: 'git diff -- "two files"', argv: ['git', 'status'] })).toBe(
    'git diff -- "two files"',
  )
  expect(reviewCommandPreview({ argv: ['git', 'diff', 'two files'] })).toBe('git diff "two files"')
  expect(reviewCommandPreview({ command: 'git status --short' })).toBe('git status --short')
})
