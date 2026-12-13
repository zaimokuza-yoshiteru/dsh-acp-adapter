import type {
  AcpAuditTimelineEntry,
  AcpAuditTimelinePage,
  AcpAuditTimelineRequest,
  AcpDiagnosticView,
} from '../../contract/remote.ts'

export interface AuditRecords {
  readonly entries: readonly AcpAuditTimelineEntry[]
  readonly head: number | null
  readonly next: number | null
  readonly skipped: boolean
}

export function auditRequest(view: AcpDiagnosticView, prior?: AuditRecords): AcpAuditTimelineRequest {
  const limit = 50
  if (view === 'technical') return { view, limit, afterSeq: prior?.next ?? 0 }
  if (prior?.next == null || prior.head === null) return { view, limit, newestFirst: true }
  return { view, limit, newestFirst: true, beforeSeq: prior.next, snapshotHead: prior.head }
}

export function refreshedAuditSelection(records: AuditRecords, selected: AcpAuditTimelineEntry | null) {
  if (!selected) return null
  return records.entries.find((row) => row.seq === selected.seq) ?? null
}

/** A refresh may overlap an existing page. Only retain older rows if the
 * refreshed scan reaches that window. A burst of new events must never
 * create an invisible gap across which the cursor skips. */
export function auditRecords(
  page: AcpAuditTimelinePage,
  previous: AuditRecords | undefined,
  refresh: boolean,
  newest: boolean,
): AuditRecords {
  const current = {
    entries: page.entries,
    next: page.nextCursor,
    head: page.snapshotHead,
    skipped: page.unreadableRecords > 0,
  }
  if (!previous) return current
  const skipped = previous.skipped || current.skipped
  if (!refresh) return { ...current, skipped, entries: [...previous.entries, ...current.entries] }
  if (
    newest &&
    page.hasMore &&
    previous.head !== null &&
    page.scannedThrough <= previous.head + 1 &&
    (previous.next === null || page.scannedThrough >= previous.next)
  )
    return {
      ...current,
      skipped,
      next: previous.next,
      entries: [...current.entries, ...previous.entries.filter((row) => row.seq < page.scannedThrough)],
    }
  return current
}
