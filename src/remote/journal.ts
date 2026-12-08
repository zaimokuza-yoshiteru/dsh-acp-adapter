/** Owned session audit and activity reads, including resumable streams. */
import type { ResolvedDeps } from './dependencies.ts'
import { type RemoteAccess, validateSessionId } from './access.ts'
import { acpRemoteFailure, badRequest } from './errors.ts'
import { matchesDiagnosticView } from '../contract/diagnostics.ts'
import type {
  AcpAuditTimelinePage,
  AcpAuditTimelineEntry,
  AcpDiagnosticView,
  AcpActivityFilterView,
  AcpActivityPageView,
  AcpActivitySnapshotView,
  AcpActivityView,
  AcpActivityJournalFrame,
} from '../contract/remote.ts'

export class SessionJournal {
  constructor(
    private readonly resolved: Pick<ResolvedDeps, 'activityTimeline' | 'activityReadStatus' | 'auditTimeline'>,
    private readonly access: RemoteAccess,
  ) {}

  /** Read a bounded sidecar page. Raw payloads never cross the Remote boundary. */

  async auditTimeline(
    sessionId: string,
    request?: {
      readonly afterSeq?: number
      readonly limit?: number
      readonly view?: AcpDiagnosticView
      readonly captureSnapshot?: boolean
      readonly snapshotHead?: number
    },
  ): Promise<AcpAuditTimelinePage> {
    const source = this.resolved.auditTimeline
    if (source === null) throw acpRemoteFailure('config', 'ACP audit history is unavailable on this host')
    await this.access.requireOwnedSessionAccess(sessionId)
    const afterSeq = request?.afterSeq ?? 0
    const limit = request?.limit ?? 50
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw badRequest('ACP audit cursor is invalid')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw badRequest('ACP audit page size is invalid')
    const requestedHead = request?.snapshotHead
    if (requestedHead !== undefined && (!Number.isSafeInteger(requestedHead) || requestedHead < 0))
      throw badRequest('ACP audit snapshot head is invalid')
    if (requestedHead !== undefined && afterSeq > requestedHead)
      throw badRequest('ACP audit cursor exceeds the snapshot head')
    const snapshotHead = requestedHead ?? (request?.captureSnapshot === true ? await source.head(sessionId) : null)
    const view = request?.view
    if (view !== undefined && !['issues', 'operations', 'technical'].includes(view))
      throw badRequest('ACP diagnostic view is invalid')
    if (view !== undefined) {
      // Filter on the host so routine checkpoints cannot hide a later error.
      // Bound each request; the cursor tracks scanned facts, even on empty pages.
      const entries: AcpAuditTimelineEntry[] = []
      let scannedSeq = afterSeq
      let scanned = 0
      let hasMore = true
      while (entries.length < limit && scanned < 1000 && hasMore) {
        const page = await source.list(sessionId, scannedSeq, 100, snapshotHead ?? undefined)
        if (page.length === 0) {
          hasMore = false
          break
        }
        for (const entry of page) {
          scannedSeq = entry.seq
          scanned += 1
          if (matchesDiagnosticView(entry, view)) entries.push(entry)
          if (entries.length === limit) break
        }
        hasMore = await source.hasMore(sessionId, scannedSeq, snapshotHead ?? undefined)
      }
      return {
        sessionId,
        entries,
        snapshotHead,
        scannedThrough: scannedSeq,
        scannedRecords: null,
        unreadableRecords: 0,
        nextCursor: hasMore ? scannedSeq : null,
        hasMore,
      }
    }
    if (snapshotHead !== null) {
      const page = await source.scanPage(sessionId, afterSeq, limit, snapshotHead)
      if (
        page.scannedThrough < afterSeq ||
        page.scannedThrough > snapshotHead ||
        page.unreadableRecords > page.scannedRecords ||
        page.entries.length + page.unreadableRecords !== page.scannedRecords ||
        page.scannedRecords > limit ||
        (page.hasMore && page.scannedRecords === 0)
      )
        throw badRequest('ACP audit snapshot page is invalid')
      return {
        sessionId,
        entries: page.entries,
        snapshotHead,
        scannedThrough: page.scannedThrough,
        scannedRecords: page.scannedRecords,
        unreadableRecords: page.unreadableRecords,
        nextCursor: page.hasMore ? page.scannedThrough : null,
        hasMore: page.hasMore,
      }
    }
    const entries = await source.list(sessionId, afterSeq, limit, snapshotHead ?? undefined)
    const lastSeq = entries.at(-1)?.seq ?? afterSeq
    const hasMore = entries.length === limit && (await source.hasMore(sessionId, lastSeq, snapshotHead ?? undefined))
    return {
      sessionId,
      entries,
      snapshotHead,
      scannedThrough: lastSeq,
      scannedRecords: null,
      unreadableRecords: 0,
      nextCursor: hasMore ? lastSeq : null,
      hasMore,
    }
  }

  /** Opening snapshot for the activity panel. Authorization is deliberately
   * separate from the sidecar query: a caller cannot turn an arbitrary string
   * into access to another DSH session's Agent trace. */

  async activitySnapshot(
    sessionId: string,
    request?: { readonly limit?: number; readonly filter?: AcpActivityFilterView },
  ): Promise<AcpActivitySnapshotView> {
    await this.access.requireOwnedSessionAccess(sessionId)
    const source = this.resolved.activityTimeline
    if (source === null) throw acpRemoteFailure('config', 'ACP activity history is unavailable on this host')
    const limit = request?.limit ?? 100
    validateActivityReadRequest(limit, request?.filter)
    const activities = await source.snapshot(sessionId, limit, request?.filter)
    const head = await source.head(sessionId, request?.filter)
    return { sessionId, activities: activities.map(activitySummary), head }
  }

  /** Exact immutable revision; use the same ownership gate as journal reads. */

  async activityDetail(
    sessionId: string,
    request: { readonly activityId: string; readonly revisionSeq: number; readonly ownerDshSessionId: string },
    signal?: AbortSignal,
  ): Promise<AcpActivityView> {
    signal?.throwIfAborted()
    await this.access.requireOwnedSessionAccess(sessionId)
    const source = this.resolved.activityTimeline
    if (source === null) throw acpRemoteFailure('config', 'ACP activity history is unavailable on this host')
    if (
      !Number.isSafeInteger(request.revisionSeq) ||
      request.revisionSeq < 1 ||
      !request.activityId ||
      !request.ownerDshSessionId
    )
      throw badRequest('ACP activity detail identity is invalid')
    const [row] = await source.page(sessionId, request.revisionSeq - 1, 1)
    signal?.throwIfAborted()
    if (
      row === undefined ||
      row.dshSessionId !== sessionId ||
      row.revisionSeq !== request.revisionSeq ||
      row.activityId !== request.activityId ||
      row.ownerDshSessionId !== request.ownerDshSessionId
    ) {
      throw badRequest('ACP activity detail revision is unavailable')
    }
    return row
  }

  /** Revision-cursor page used for reconnect/gap repair. The page contains
   * every committed revision, while the snapshot contains only current rows. */

  async activityPage(
    sessionId: string,
    request?: {
      readonly afterRevision?: number
      readonly limit?: number
      readonly filter?: AcpActivityFilterView
      readonly snapshotHead?: number
      readonly captureSnapshot?: boolean
    },
    signal?: AbortSignal,
  ): Promise<AcpActivityPageView> {
    signal?.throwIfAborted()
    await this.access.requireOwnedSessionAccess(sessionId)
    const source = this.resolved.activityTimeline
    if (source === null) throw acpRemoteFailure('config', 'ACP activity history is unavailable on this host')
    const afterRevision = request?.afterRevision ?? 0
    const limit = request?.limit ?? 100
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) throw badRequest('ACP activity cursor is invalid')
    validateActivityReadRequest(limit, request?.filter)
    const requestedHead = request?.snapshotHead
    if (requestedHead !== undefined && (!Number.isSafeInteger(requestedHead) || requestedHead < 0))
      throw badRequest('ACP activity snapshot head is invalid')
    if (requestedHead !== undefined && afterRevision > requestedHead)
      throw badRequest('ACP activity cursor exceeds the snapshot head')
    // The support exporter opts into an immutable opening watermark. Ordinary
    // activity paging retains its live-page behavior when this is omitted.
    const snapshotHead =
      requestedHead ?? (request?.captureSnapshot === true ? await source.head(sessionId, request?.filter) : undefined)
    const activities = await source.page(sessionId, afterRevision, limit, request?.filter, snapshotHead)
    signal?.throwIfAborted()
    const lastRevision = activities.at(-1)?.revisionSeq ?? afterRevision
    const head = snapshotHead ?? (await source.head(sessionId, request?.filter))
    const hasMore =
      snapshotHead === undefined ? activities.length === limit && lastRevision < head : lastRevision < snapshotHead
    return {
      sessionId,
      activities: activities.map(activitySummary),
      head,
      nextCursor: hasMore ? lastRevision : null,
      hasMore,
    }
  }

  /**
   * Snapshot-first live journal. The subscription is attached before the
   * opening read, so a revision committed during the opening window is either
   * present in the opening snapshot or remains queued for delivery. The
   * opening cursor is the unfiltered session head; clients filter activities
   * locally while retaining a contiguous reconnect cursor.
   */

  async *activityFollow(
    sessionId: string,
    request: { readonly limit?: number; readonly filter?: AcpActivityFilterView } | undefined,
    signal: AbortSignal,
  ): AsyncIterable<AcpActivityJournalFrame> {
    validateSessionId(sessionId)
    if (this.resolved.activityReadStatus !== null) {
      let status: 'owned' | 'binding-pending' | 'denied'
      try {
        status = await this.resolved.activityReadStatus(sessionId)
      } catch (cause) {
        throw acpRemoteFailure('activity-owner-unavailable', 'ACP activity ownership could not be read', cause)
      }
      if (status === 'binding-pending')
        throw acpRemoteFailure('activity-binding-pending', 'ACP activity is waiting for the session binding')
      if (status !== 'owned')
        throw acpRemoteFailure('user-rejected', 'ACP activity access is not authorized for this DSH session')
    } else if (!(await this.access.hasOwnedSessionAccess(sessionId))) {
      throw acpRemoteFailure('user-rejected', 'ACP activity access is not authorized for this DSH session')
    }
    const source = this.resolved.activityTimeline
    if (source === null || source.subscribe === undefined)
      throw acpRemoteFailure('config', 'ACP activity live stream is unavailable on this host')
    const limit = request?.limit ?? 100
    validateActivityReadRequest(limit, request?.filter)
    const queue: AcpActivityView[] = []
    let wake: (() => void) | undefined
    let openingHead = 0
    let closed = false
    // The production sidecar commits each revision under one synchronous
    // transaction and notifies subscribers immediately after commit. Those
    // notifications therefore arrive once, in strictly increasing revision
    // order. A high-water mark handles duplicate/stale delivery without
    // retaining every revision for the lifetime of this stream.
    let lastDeliveredRevision = 0
    const wakeWaiter = () => {
      const resolve = wake
      wake = undefined
      resolve?.()
    }
    const onAbort = () => wakeWaiter()
    let unsubscribe: (() => void) | undefined
    try {
      if (signal.aborted) return
      signal.addEventListener('abort', onAbort)
      unsubscribe = source.subscribe(sessionId, undefined, (activity) => {
        if (closed) return
        queue.push(activitySummary(activity))
        wakeWaiter()
      })
      // Subscribe first, then rebuild the complete current-state projection
      // from bounded revision pages up to one fixed head.  A bounded snapshot
      // cannot safely advance to the full head: when a session owns more rows
      // than the opening limit, doing so permanently skips every undisclosed
      // revision.  Folding revision pages keeps transport bounded without
      // making the user-visible journal lossy.
      openingHead = await source.head(sessionId, undefined)
      if (signal.aborted) return
      lastDeliveredRevision = openingHead
      const current = new Map<string, AcpActivityView>()
      let cursor = 0
      while (cursor < openingHead) {
        const before = cursor
        const page = await source.page(sessionId, cursor, limit, undefined)
        if (signal.aborted) return
        if (page.length === 0) break
        for (const activity of page) {
          if (activity.revisionSeq > openingHead) break
          current.set(activity.activityId, activitySummary(activity))
          cursor = Math.max(cursor, activity.revisionSeq)
        }
        // A racing writer may make a backend page contain only revisions above
        // the fixed opening head. No row was consumed in that case; stop the
        // opening fold and let the already-subscribed queue deliver them.
        if (cursor === before) break
      }
      const activities = [...current.values()].sort((left, right) => left.activitySeq - right.activitySeq)
      yield { type: 'opened', cursor: openingHead, activities, head: openingHead }
      while (!signal.aborted) {
        while (queue.length > 0) {
          const activity = queue.shift()!
          if (activity.revisionSeq <= lastDeliveredRevision) continue
          lastDeliveredRevision = activity.revisionSeq
          yield { type: 'entry', activity }
        }
        if (signal.aborted) break
        await new Promise<void>((resolve) => {
          wake = resolve
          if (signal.aborted) wakeWaiter()
        })
      }
    } finally {
      closed = true
      signal.removeEventListener('abort', onAbort)
      try {
        unsubscribe?.()
      } finally {
        wakeWaiter()
      }
    }
  }
}

function validateActivityReadRequest(limit: number, filter: AcpActivityFilterView | undefined): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw badRequest('ACP activity page size is invalid')
  if (filter === undefined) return
  for (const [key, value] of Object.entries(filter)) {
    if (key !== 'ownerDshSessionId' && key !== 'promptAnchorMessageId')
      throw badRequest(`ACP activity filter field is invalid: ${key}`)
    if (value !== undefined && (typeof value !== 'string' || value.length === 0 || value.length > 256))
      throw badRequest('ACP activity filter value is invalid')
  }
}

/** Bound the ordinary journal payload without mistaking truncated diagnostics for full display data. */
function activitySummary(row: AcpActivityView): AcpActivityView {
  const displaySize = JSON.stringify(row.display ?? {}).length
  const rawSize = row.rawDetail?.length ?? 0
  if (displaySize + rawSize <= 16_384) return row
  const { display: _display, rawDetail: _rawDetail, ...summary } = row
  return {
    ...summary,
    // Small diagnostic metadata keeps tool summaries and projection links available.
    ...(rawSize <= 16_384 && row.rawDetail !== undefined ? { rawDetail: row.rawDetail } : {}),
    detailDeferred: true,
    ...(row.display?.diffs === undefined
      ? {}
      : { detailPaths: [...new Set(row.display.diffs.map((diff) => diff.path))] }),
  }
}
