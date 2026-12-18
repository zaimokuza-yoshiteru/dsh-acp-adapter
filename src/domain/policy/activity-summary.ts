import type { AcpActivityView } from '../../contract/remote.ts'

export type DeferredActivityDetails = Pick<AcpActivityView, 'rawDetail' | 'detailPaths' | 'detailOperation'> & {
  detailDeferred: true
}

export function deferredActivityDetails(
  display: AcpActivityView['display'],
  rawDetail: string | undefined,
): DeferredActivityDetails | undefined {
  const rawSize = rawDetail?.length ?? 0
  // A single large diff side already proves deferral. Avoid materializing
  // a second copy of the entire file just to measure its JSON encoding.
  const budget = 16_384 - rawSize
  const diffs = display?.diffs
  if (
    budget >= 2 &&
    (!display ||
      (!diffs?.some((diff) => (diff.oldText?.length ?? 0) + diff.newText.length > budget) &&
        JSON.stringify(display).length <= budget))
  )
    return undefined
  return {
    detailDeferred: true,
    // Small diagnostic metadata keeps tool summaries and projection links available.
    ...(rawSize <= 16_384 && rawDetail !== undefined ? { rawDetail } : {}),
    ...(diffs?.length
      ? {
          detailPaths: [...new Set(diffs.map((diff) => diff.path))],
          detailOperation: display?.hostFileTool ?? (diffs.every((diff) => diff.oldText === null) ? 'write' : 'edit'),
        }
      : {}),
  }
}

/** Bound the ordinary journal payload while preserving the identity used by activityDetail. */
export function activitySummary(row: AcpActivityView): AcpActivityView {
  if (row.detailDeferred) return row
  const preview = deferredActivityDetails(row.display, row.rawDetail)
  if (!preview) return row
  const { display: _display, rawDetail: _rawDetail, ...summary } = row
  return { ...summary, ...preview }
}
