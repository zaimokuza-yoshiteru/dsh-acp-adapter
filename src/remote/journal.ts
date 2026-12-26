/** Owned session audit and activity reads, including resumable streams. */
import { ACP_ACTIVITY_WINDOW_BATCH_LIMIT } from '../contract/remote.ts'
import { setImmediate } from 'node:timers/promises'
import { activitySummary } from '../domain/policy/activity-summary.ts'
import type { ResolvedDeps } from './dependencies.ts'
import { type RemoteAccess, validateSessionId } from './access.ts'
import { acpRemoteFailure, badRequest } from './errors.ts'
import { matchesDiagnosticView } from '../contract/diagnostics.ts'
import type {
  AcpAuditTimelinePage,
  AcpAuditTimelineEntry,
  AcpAuditTimelineRequest,
  AcpActivityFilterView,
  AcpActivityPageView,
  AcpActivityWindowPageView,
  AcpActivityWindowRequest,
  AcpActivityWindowsRequest,
  AcpActivityWindowsView,
  AcpActivitySnapshotView,
  AcpActivityView,
  AcpActivityJournalFrame,
} from '../contract/remote.ts'

export class SessionJournal {
  constructor(
    private readonly resolved: Pick<
      ResolvedDeps,
      'activityTimeline' | 'activityReadStatus' | 'auditTimeline' | 'sessionDeletion'
    >,
    private readonly access: RemoteAccess,
  ) {}

  /** Read a bounded sidecar page. Raw payloads never cross the Remote boundary. */

  async auditTimeline(sessionId: string, request?: AcpAuditTimelineRequest): Promise<AcpAuditTimelinePage> {
    const source = this.resolved.auditTimeline
    if (source === null) throw acpRemoteFailure('config', 'ACP audit history is unavailable on this host')
    await this.access.requireOwnedSessionAccess(sessionId)
    let afterSeq = request?.afterSeq ?? 0
    const limit = request?.limit ?? 50
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw badRequest('ACP audit cursor is invalid')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw badRequest('ACP audit page size is invalid')
    const requestedHead = request?.snapshotHead
    if (requestedHead !== undefined && (!Number.isSafeInteger(requestedHead) || requestedHead < 0))
      throw badRequest('ACP audit snapshot head is invalid')
    if (requestedHead !== undefined && afterSeq > requestedHead)
      throw badRequest('ACP audit cursor exceeds the snapshot head')
    const view = request?.view
    if (view !== undefined && !['issues', 'operations', 'technical'].includes(view))
      throw badRequest('ACP diagnostic view is invalid')
    if (
      request?.recent &&
      (view !== undefined || !request.captureSnapshot || requestedHead !== undefined || afterSeq !== 0)
    )
      throw badRequest('Recent audit export requires an unfiltered opening snapshot')
    const beforeSeq = request?.beforeSeq
    if (beforeSeq !== undefined && (!request?.newestFirst || !Number.isSafeInteger(beforeSeq) || beforeSeq < 1))
      throw badRequest('ACP audit upper cursor is invalid')
    const newestFirst = request?.newestFirst === true
    if (newestFirst && (view === undefined || request?.afterSeq !== undefined))
      throw badRequest('Newest-first audit reads require a view and an upper cursor only')
    const snapshotHead =
      requestedHead ?? (newestFirst || request?.captureSnapshot === true ? await source.head(sessionId) : null)
    if (beforeSeq !== undefined && (snapshotHead === null || beforeSeq > snapshotHead))
      throw badRequest('ACP audit cursor exceeds the snapshot head')
    if (view !== undefined) {
      // Both directions advance by physical rows, including unreadable records.
      // Live ascending reads keep their open upper bound and null snapshot head.
      const entries: AcpAuditTimelineEntry[] = []
      let lower = afterSeq
      let upper = beforeSeq === undefined ? (snapshotHead ?? Number.MAX_SAFE_INTEGER) : beforeSeq - 1
      let scannedThrough = newestFirst ? upper : lower
      let scanned = 0
      let unreadableRecords = 0
      let hasMore = upper > lower
      while (hasMore && scanned < 1000 && entries.length < limit) {
        const page = await source.scanPage(sessionId, lower, 100, upper, newestFirst)
        if (page.scannedRecords === 0) {
          hasMore = false
          break
        }
        scanned += page.scannedRecords
        scannedThrough = page.scannedThrough
        hasMore = page.hasMore
        for (const entry of page.entries) {
          if (!matchesDiagnosticView(entry, view)) continue
          entries.push(entry)
          if (entries.length === limit) {
            // The unconsumed suffix must be read again on the next page.
            hasMore ||= entry.seq !== scannedThrough
            scannedThrough = entry.seq
            break
          }
        }
        if (page.unreadableRecords && scannedThrough !== page.scannedThrough) {
          // Only count malformed rows in the consumed prefix of a split batch.
          const prefix = await source.scanPage(
            sessionId,
            newestFirst ? scannedThrough - 1 : lower,
            100,
            newestFirst ? upper : scannedThrough,
            newestFirst,
          )
          unreadableRecords += prefix.unreadableRecords
        } else unreadableRecords += page.unreadableRecords
        if (newestFirst) upper = scannedThrough - 1
        else lower = scannedThrough
      }
      return {
        sessionId,
        entries,
        snapshotHead,
        scannedThrough,
        scannedRecords: null,
        unreadableRecords,
        nextCursor: hasMore ? scannedThrough : null,
        hasMore,
      }
    }
    if (request?.recent && snapshotHead !== null) {
      if (!source.recentStart) throw acpRemoteFailure('config', 'Recent audit export is unavailable')
      afterSeq = source.recentStart(sessionId, snapshotHead)
    }
    // A malformed record is still a physical row, including when it is the lookahead.
    // Live reads share the export scanner but do not pin the head across requests.
    const upper = snapshotHead ?? Number.MAX_SAFE_INTEGER
    const page = await source.scanPage(sessionId, afterSeq, limit, upper)
    if (
      page.scannedThrough < afterSeq ||
      page.scannedThrough > upper ||
      page.unreadableRecords > page.scannedRecords ||
      page.entries.length + page.unreadableRecords !== page.scannedRecords ||
      page.scannedRecords > limit ||
      (page.hasMore && (page.scannedRecords === 0 || page.scannedThrough === afterSeq))
    )
      throw badRequest('ACP audit page is invalid')
    return {
      sessionId,
      entries: page.entries,
      ...(request?.recent ? { omittedEarlier: afterSeq > 0 } : {}),
      snapshotHead,
      scannedThrough: page.scannedThrough,
      scannedRecords: snapshotHead === null ? null : page.scannedRecords,
      unreadableRecords: page.unreadableRecords,
      nextCursor: page.hasMore ? page.scannedThrough : null,
      hasMore: page.hasMore,
    }
  }

  /** Current activity lives in its own journal. A migrated row may name a
   * different original owner. Never let one session grant stand in for both. */
  private requireOwner(sessionId: string, owner: string | undefined): void {
    if (owner === undefined || owner === sessionId) return
    validateSessionId(owner)
    this.access.requireReadable(owner)
  }

  private requireRows(sessionId: string, rows: readonly AcpActivityView[], requestedOwner?: string): void {
    this.access.requireReadable(sessionId)
    // An empty filtered page still carries its owner's watermark.
    this.requireOwner(sessionId, requestedOwner)
    let checked = requestedOwner ?? sessionId
    for (const row of rows) {
      const owner = row.ownerDshSessionId
      if (row.dshSessionId !== sessionId || !owner) throw badRequest('ACP activity journal identity is invalid')
      if (owner === sessionId || owner === checked) continue
      this.requireOwner(sessionId, owner)
      checked = owner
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
    this.requireOwner(sessionId, request?.filter?.ownerDshSessionId)
    const activities = await source.snapshot(sessionId, limit, request?.filter)
    const head = await source.head(sessionId, request?.filter)
    this.requireRows(sessionId, activities, request?.filter?.ownerDshSessionId)
    return { sessionId, activities: activities.map(activitySummary), head }
  }

  async activityCurrentPage(
    sessionId: string,
    request: AcpActivityWindowRequest,
    signal?: AbortSignal,
  ): Promise<AcpActivityWindowPageView> {
    signal?.throwIfAborted()
    await this.access.requireOwnedSessionAccess(sessionId)
    signal?.throwIfAborted()
    const source = this.resolved.activityTimeline
    if (source?.currentPage === undefined)
      throw acpRemoteFailure('config', 'ACP activity window paging is unavailable on this host')
    const filter = {
      ownerDshSessionId: request.ownerDshSessionId,
      promptAnchorMessageId: request.promptAnchorMessageId,
    }
    const limit = request.limit ?? 100
    validateActivityReadRequest(limit, filter)
    this.requireOwner(sessionId, filter.ownerDshSessionId)
    if (!request.ownerDshSessionId || !request.promptAnchorMessageId)
      throw badRequest('ACP activity window identity is invalid')
    const after = request.afterActivitySeq ?? 0
    const afterId = request.afterActivityId
    if (afterId !== undefined && (typeof afterId !== 'string' || !afterId || afterId.length > 256 || after === 0))
      throw badRequest('ACP activity window cursor is invalid')
    // A new mount needs a fresh watermark because off-screen live entries are discarded.
    // The session head uses the primary key. The window query still enforces owner and turn.
    const head = request.snapshotHead ?? (await source.head(sessionId))
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isSafeInteger(head) || head < 0)
      throw badRequest('ACP activity window cursor is invalid')
    const rows = await source.currentPage(sessionId, after, limit + 1, filter, head, afterId)
    signal?.throwIfAborted()
    this.requireRows(sessionId, rows, filter.ownerDshSessionId)
    return { sessionId, head, ...windowPage(rows, limit) }
  }

  async activityCurrentWindows(
    sessionId: string,
    request: AcpActivityWindowsRequest,
    signal?: AbortSignal,
  ): Promise<AcpActivityWindowsView> {
    signal?.throwIfAborted()
    await this.access.requireOwnedSessionAccess(sessionId)
    signal?.throwIfAborted()
    const source = this.resolved.activityTimeline
    if (source?.currentPage === undefined)
      throw acpRemoteFailure('config', 'ACP activity window paging is unavailable on this host')
    const { ownerDshSessionId, promptAnchorMessageIds: anchors } = request
    if (
      !Array.isArray(anchors) ||
      anchors.length < 1 ||
      anchors.length > ACP_ACTIVITY_WINDOW_BATCH_LIMIT ||
      new Set(anchors).size !== anchors.length ||
      !ownerDshSessionId
    )
      throw badRequest('ACP activity window batch is invalid')
    // Keep each response within the ordinary 200-row page budget; deeper turns
    // continue independently with their own cursor at the shared opening head.
    const limit = Math.min(100, Math.floor(200 / anchors.length))
    for (const promptAnchorMessageId of anchors) {
      if (!promptAnchorMessageId) throw badRequest('ACP activity window identity is invalid')
      validateActivityReadRequest(limit, { ownerDshSessionId, promptAnchorMessageId })
    }
    this.requireOwner(sessionId, ownerDshSessionId)
    const head = await source.head(sessionId)
    const windows = []
    for (const promptAnchorMessageId of anchors) {
      signal?.throwIfAborted()
      const rows = await source.currentPage(sessionId, 0, limit + 1, { ownerDshSessionId, promptAnchorMessageId }, head)
      windows.push({ promptAnchorMessageId, ...windowPage(rows, limit) })
    }
    signal?.throwIfAborted()
    this.requireRows(
      sessionId,
      windows.flatMap((window) => window.activities),
      ownerDshSessionId,
    )
    return { sessionId, head, windows }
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
    this.requireOwner(sessionId, request.ownerDshSessionId)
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
    this.requireRows(sessionId, [row])
    return row
  }

  /** Revision-cursor page used for reconnect/gap repair. The page contains
   * every committed revision, while the snapshot contains only current rows. */

  async activityPage(
    sessionId: string,
    request?: {
      readonly afterRevision?: number
      readonly recent?: boolean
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
    let afterRevision = request?.afterRevision ?? 0
    const limit = request?.limit ?? 100
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) throw badRequest('ACP activity cursor is invalid')
    validateActivityReadRequest(limit, request?.filter)
    this.requireOwner(sessionId, request?.filter?.ownerDshSessionId)
    const requestedHead = request?.snapshotHead
    if (requestedHead !== undefined && (!Number.isSafeInteger(requestedHead) || requestedHead < 0))
      throw badRequest('ACP activity snapshot head is invalid')
    if (requestedHead !== undefined && afterRevision > requestedHead)
      throw badRequest('ACP activity cursor exceeds the snapshot head')
    // The support exporter opts into an immutable opening watermark. Ordinary
    // activity paging retains its live-page behavior when this is omitted.
    const snapshotHead =
      requestedHead ?? (request?.captureSnapshot === true ? await source.head(sessionId, request?.filter) : undefined)
    if (request?.recent) {
      if (
        snapshotHead === undefined ||
        requestedHead !== undefined ||
        afterRevision !== 0 ||
        request.filter !== undefined
      )
        throw badRequest('Recent activity export requires an unfiltered opening snapshot')
      if (!source.recentStart) throw acpRemoteFailure('config', 'Recent activity export is unavailable')
      afterRevision = source.recentStart(sessionId, snapshotHead)
    }
    const scan =
      snapshotHead !== undefined && request?.filter === undefined && source.scanPage
        ? await source.scanPage(sessionId, afterRevision, limit, snapshotHead)
        : undefined
    const activities =
      scan?.activities ?? (await source.page(sessionId, afterRevision, limit, request?.filter, snapshotHead))
    signal?.throwIfAborted()
    const lastRevision = scan?.scannedThrough ?? activities.at(-1)?.revisionSeq ?? afterRevision
    const head = snapshotHead ?? (await source.head(sessionId, request?.filter))
    const hasMore =
      snapshotHead === undefined ? activities.length === limit && lastRevision < head : lastRevision < snapshotHead
    this.requireRows(sessionId, activities, request?.filter?.ownerDshSessionId)
    return {
      sessionId,
      activities: activities.map(activitySummary),
      ...(scan?.unreadableRecords ? { unreadableRecords: scan.unreadableRecords } : {}),
      ...(request?.recent ? { omittedEarlier: afterRevision > 0 } : {}),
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
    request:
      { readonly limit?: number; readonly filter?: AcpActivityFilterView; readonly liveOnly?: boolean } | undefined,
    signal: AbortSignal,
  ): AsyncIterable<AcpActivityJournalFrame> {
    validateSessionId(sessionId)
    this.access.requireReadable(sessionId)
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
    this.requireOwner(sessionId, request?.filter?.ownerDshSessionId)
    using observer = this.resolved.sessionDeletion?.observe(sessionId)
    if (observer) signal = AbortSignal.any([signal, observer.signal])
    const queue: AcpActivityView[] = []
    let wake: (() => void) | undefined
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
      // Fix the watermark after subscribing. Page by stable identity so a patch
      // committed during the opening cannot replace its predecessor at that watermark.
      const openingHead = await source.head(sessionId)
      if (signal.aborted) return
      lastDeliveredRevision = openingHead
      const activities: AcpActivityView[] = []
      let afterActivityId: string | undefined
      while (request?.liveOnly !== true && openingHead > 0) {
        const page = await source.snapshotPage(sessionId, openingHead, afterActivityId, limit)
        if (signal.aborted) return
        for (const activity of page) activities.push(activitySummary(activity))
        if (page.length < limit) break
        afterActivityId = page[page.length - 1]!.activityId
        // SQLite reads are synchronous. Let the Host service other sessions between pages.
        await setImmediate()
        if (signal.aborted) return
      }
      activities.sort((left, right) => left.activitySeq - right.activitySeq)
      if (signal.aborted) return
      this.requireRows(sessionId, activities, request?.filter?.ownerDshSessionId)
      yield { type: 'opened', cursor: openingHead, activities, head: openingHead }
      while (!signal.aborted) {
        while (queue.length > 0 && !signal.aborted) {
          const activity = queue.shift()!
          if (activity.revisionSeq <= lastDeliveredRevision) continue
          lastDeliveredRevision = activity.revisionSeq
          this.requireRows(sessionId, [activity], request?.filter?.ownerDshSessionId)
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

function windowPage(rows: readonly AcpActivityView[], limit: number) {
  const page = rows.slice(0, limit)
  return {
    activities: page.map(activitySummary),
    nextActivitySeq: rows.length > limit ? page.at(-1)!.activitySeq : null,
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
