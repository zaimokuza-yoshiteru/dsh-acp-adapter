import type { AcpActivityView } from '../../contract/remote.ts'

export type DeferredActivityDetails = Pick<AcpActivityView, 'rawDetail' | 'detailPaths'> & { detailDeferred: true }

export function deferredActivityDetails(
  display: AcpActivityView['display'],
  rawDetail: string | undefined,
): DeferredActivityDetails | undefined {
  const rawSize = rawDetail?.length ?? 0
  if (JSON.stringify(display ?? {}).length + rawSize <= 16_384) return undefined
  return {
    detailDeferred: true,
    // Small diagnostic metadata keeps tool summaries and projection links available.
    ...(rawSize <= 16_384 && rawDetail !== undefined ? { rawDetail } : {}),
    ...(display?.diffs === undefined ? {} : { detailPaths: [...new Set(display.diffs.map((diff) => diff.path))] }),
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
