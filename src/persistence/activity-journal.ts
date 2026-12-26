import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { assertSafeSessionId, errorMessage } from './sidecar-values.ts'
import {
  activityPresentationSchema,
  boundedActivityPresentation,
  type AcpActivityPresentation,
} from '../domain/policy/activity-presentation.ts'
import { decodeActivityPreview, readActivityDisplay, redactActivityDetail } from './activity-preview.ts'
import { activityDetailPackingEnabled, decodeActivityDetails, encodeActivityDetails } from './activity-detail-codec.ts'
import { EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR } from '../contract/external-subagent.ts'
import { redactSecretText } from '../domain/observability/redaction.ts'

/** Activity presentation/detail bounds keep the journal safe to render and page. */
const ACP_ACTIVITY_PRESENTATION_MAX = 2_048 as const
export const ACP_ACTIVITY_RAW_MAX = 16_384 as const
const ACP_ACTIVITY_REF_MAX = 512 as const

export type AcpActivityKind =
  'tool' | 'plan' | 'terminal' | 'diff' | 'resource' | 'delegated' | 'review-decline' | 'review-decision' | 'other'
export type AcpActivityStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'unfinished'
export interface AcpActivityRecord {
  readonly display?: AcpActivityPresentation
  /** First-seen insertion boundary in the native assistant content; absent on legacy records. */
  readonly contentIndex?: number
  readonly dshSessionId: string
  readonly ownerDshSessionId: string
  readonly promptAnchorMessageId: string
  readonly activityId: string
  /** Stable first-seen ordering used by the trajectory view. */
  readonly activitySeq: number
  /** Monotonic mutation cursor used by page/follow consumers. */
  readonly revisionSeq: number
  /** Last durable update time. */
  readonly time: number
  readonly kind: AcpActivityKind
  readonly status: AcpActivityStatus
  readonly presentation: string
  readonly rawDetail?: string
  readonly rawDetailRef?: string
}
interface ActivityWrite {
  readonly activity: AcpActivityRecord
  readonly inserted: boolean
}

export type AcpActivityInput = Omit<AcpActivityRecord, 'activitySeq' | 'revisionSeq'> & {
  readonly activitySeq?: number
  readonly revisionSeq?: number
}

/** Restricts an activity view to one owner/turn anchor.  Both fields are
 * optional so the host can ask for a whole session, but a client that renders
 * a single DSH turn should always provide the anchor. */
export interface AcpActivityFilter {
  readonly ownerDshSessionId?: string
  readonly promptAnchorMessageId?: string
}

/** Called only after the activity revision has committed in SQLite. */
export type AcpActivitySubscriber = (activity: AcpActivityRecord) => void

interface ActivityRow {
  readonly display_detail?: unknown
  readonly detail_frame?: unknown
  readonly detail_preview?: unknown
  readonly content_index?: unknown
  readonly dsh_session_id?: unknown
  readonly activity_id?: unknown
  readonly owner_dsh_session_id?: unknown
  readonly prompt_anchor_message_id?: unknown
  readonly activity_seq?: unknown
  readonly revision_seq?: unknown
  readonly time?: unknown
  readonly kind?: unknown
  readonly status?: unknown
  readonly presentation?: unknown
  readonly raw_detail?: unknown
  readonly raw_detail_ref?: unknown
}

// Seek to the next distinct id in the existing (session, id, revision DESC) index.
// GROUP BY / DISTINCT would visit all revisions before returning the opening frame.
const SNAPSHOT_IDS_SQL = `WITH RECURSIVE ids(id) AS (
  SELECT MIN(activity_id) FROM activity_journal
  WHERE dsh_session_id = :session AND activity_id > :afterId AND revision_seq <= :head
  UNION ALL
  SELECT (SELECT MIN(activity_id) FROM activity_journal
          WHERE dsh_session_id = :session AND activity_id > ids.id AND revision_seq <= :head)
  FROM ids WHERE id IS NOT NULL
  LIMIT :idLimit
)`
const SNAPSHOT_ROWS_SQL = `FROM ids CROSS JOIN activity_journal AS j
  WHERE j.dsh_session_id = :session AND j.revision_seq = (
    SELECT revision_seq FROM activity_journal
    WHERE dsh_session_id = :session AND activity_id = ids.id AND revision_seq <= :head
    ORDER BY revision_seq DESC LIMIT 1
  )`

// Both readers expose the same bounded preview. A full compressed frame is needed
// only for older rows that do not carry a preview.
const SNAPSHOT_COLUMNS = `j.dsh_session_id, j.activity_id, j.owner_dsh_session_id,
  j.prompt_anchor_message_id, j.activity_seq, j.revision_seq, j.time, j.kind, j.status,
  j.presentation, j.content_index, j.raw_detail, j.raw_detail_ref, j.display_detail,
  j.detail_preview, CASE WHEN j.detail_preview IS NULL THEN j.detail_frame END AS detail_frame`

const WINDOW_SCOPE = `dsh_session_id = :session AND owner_dsh_session_id = :owner
  AND prompt_anchor_message_id = :anchor AND revision_seq <= :head`
// Zero seeds the caller's cursor; real revisions start at one. Separate index
// seeks skip all revisions of the previous tool, even when legacy tools share
// its first-seen sequence. A missing tie-breaker keeps the old seq-only cursor.
const WINDOW_PAGE_SQL = `WITH RECURSIVE candidates(rev) AS (
  VALUES (0)
  UNION ALL
  SELECT COALESCE(
    (SELECT revision_seq FROM activity_journal
     WHERE ${WINDOW_SCOPE} AND activity_seq = COALESCE(prev.activity_seq, :afterSeq)
       AND activity_id > COALESCE(prev.activity_id, :afterId)
     ORDER BY activity_id, revision_seq DESC LIMIT 1),
    (SELECT revision_seq FROM activity_journal
     WHERE ${WINDOW_SCOPE} AND activity_seq > COALESCE(prev.activity_seq, :afterSeq)
     ORDER BY activity_seq, activity_id, revision_seq DESC LIMIT 1)
  )
  FROM candidates LEFT JOIN activity_journal AS prev
    ON prev.dsh_session_id = :session AND prev.revision_seq = candidates.rev
  WHERE candidates.rev IS NOT NULL LIMIT :limit + 1
)
SELECT ${SNAPSHOT_COLUMNS}
FROM candidates CROSS JOIN activity_journal AS j
WHERE j.dsh_session_id = :session AND j.revision_seq = candidates.rev
ORDER BY j.activity_seq, j.activity_id`

/** Owns activity history, SQLite statements and delivery of committed revisions. */
export class ActivityJournal {
  private stmtActivityGet: StatementSync | undefined
  private stmtActivityInsert: StatementSync | undefined
  private stmtSnapshotPage: StatementSync | undefined
  private stmtWindowPage: StatementSync | undefined
  private packDetails = false
  private stmtActivityPage: StatementSync | undefined
  private stmtActivityHead: StatementSync | undefined
  /** In-process listeners are only a delivery optimization; SQLite remains the
   * source of truth and reconnecting consumers use activityPage to repair gaps. */
  private readonly activitySubscribers = new Map<
    string,
    Set<{ readonly filter: AcpActivityFilter; readonly subscriber: AcpActivitySubscriber }>
  >()

  private readonly openForWrite: () => DatabaseSync
  private readonly openIfExists: () => DatabaseSync | undefined
  private readonly warn: (message: string) => void

  constructor(
    openForWrite: () => DatabaseSync,
    openIfExists: () => DatabaseSync | undefined,
    warn: (message: string) => void,
  ) {
    this.openForWrite = openForWrite
    this.openIfExists = openIfExists
    this.warn = warn
  }

  prepare(db: DatabaseSync): void {
    this.packDetails = activityDetailPackingEnabled(db)
    this.stmtActivityGet = db.prepare(
      'SELECT * FROM activity_journal WHERE dsh_session_id = ? AND activity_id = ? ORDER BY revision_seq DESC LIMIT 1',
    )
    this.stmtActivityInsert = db.prepare(
      `INSERT INTO activity_journal (dsh_session_id, activity_id, owner_dsh_session_id, prompt_anchor_message_id,
       activity_seq, revision_seq, time, kind, status, presentation, raw_detail, raw_detail_ref, content_index,
       ${this.packDetails ? 'display_detail_inline' : 'display_detail'}, detail_frame, detail_preview)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.stmtSnapshotPage = db.prepare(`${SNAPSHOT_IDS_SQL}
        SELECT ${SNAPSHOT_COLUMNS}
        ${SNAPSHOT_ROWS_SQL} ORDER BY ids.id`)
    this.stmtWindowPage = db.prepare(WINDOW_PAGE_SQL)
    this.stmtActivityPage = db.prepare(
      'SELECT * FROM activity_journal WHERE dsh_session_id = ? AND revision_seq > ? ORDER BY revision_seq ASC LIMIT ?',
    )
    this.stmtActivityHead = db.prepare(
      'SELECT COALESCE(MAX(revision_seq), 0) AS head FROM activity_journal WHERE dsh_session_id = ?',
    )
  }

  clearSubscribers(): void {
    this.activitySubscribers.clear()
  }

  forgetDeleted(sessions: ReadonlySet<string>): void {
    for (const [sessionId, listeners] of this.activitySubscribers) {
      if (sessions.has(sessionId)) listeners.clear()
      for (const entry of listeners) {
        if (entry.filter.ownerDshSessionId && sessions.has(entry.filter.ownerDshSessionId)) listeners.delete(entry)
      }
      if (!listeners.size) this.activitySubscribers.delete(sessionId)
    }
  }

  async upsertActivity(record: AcpActivityInput): Promise<AcpActivityRecord> {
    return (await this.writeActivity(record)).activity
  }

  /** Identified plans retain their original DSH anchor across turns and native session replay. */
  applyPlanActivity(record: AcpActivityInput, onlyExisting = false): Promise<ActivityWrite | undefined> {
    if (record.kind !== 'plan') throw new TypeError('Expected an ACP plan activity')
    return this.writeActivity(record, { onlyExisting })
  }

  private writeActivity(record: AcpActivityInput): Promise<ActivityWrite>
  private writeActivity(record: AcpActivityInput, plan: { onlyExisting: boolean }): Promise<ActivityWrite | undefined>
  private async writeActivity(
    record: AcpActivityInput,
    plan?: { onlyExisting: boolean },
  ): Promise<ActivityWrite | undefined> {
    assertSafeSessionId(record.dshSessionId)
    assertSafeSessionId(record.ownerDshSessionId)
    if (!isActivityKind(record.kind) || !isActivityStatus(record.status))
      throw new TypeError('dsh-acp activity record has an unknown kind or status')
    if (record.activityId.length === 0 || record.activityId.length > 256)
      throw new TypeError('dsh-acp activity id must be 1..256 characters')
    if (record.promptAnchorMessageId.length === 0 || record.promptAnchorMessageId.length > 256)
      throw new TypeError('dsh-acp activity anchor must be 1..256 characters')
    if (!Number.isSafeInteger(record.time) || record.time < 0)
      throw new TypeError('dsh-acp activity time must be a non-negative safe integer')
    if (record.contentIndex !== undefined && (!Number.isSafeInteger(record.contentIndex) || record.contentIndex < 0))
      throw new TypeError('dsh-acp activity content index must be a non-negative safe integer')
    const presentation =
      boundedActivityText(
        record.kind === 'review-decline' ? redactSecretText(record.presentation) : record.presentation,
        ACP_ACTIVITY_PRESENTATION_MAX,
      ) ?? ''
    if (presentation.length === 0) throw new TypeError('dsh-acp activity presentation must not be empty')
    const display =
      record.display === undefined
        ? undefined
        : boundedActivityPresentation(activityPresentationSchema.parse(record.display))
    const rawDetail =
      record.rawDetail === undefined
        ? undefined
        : boundedActivityText(redactActivityDetail(record.rawDetail), ACP_ACTIVITY_RAW_MAX)
    const rawDetailRef = boundedActivityText(record.rawDetailRef, ACP_ACTIVITY_REF_MAX)
    if (plan && (plan.onlyExisting || record.status === 'cancelled') && !this.openIfExists()) return undefined
    const db = this.openForWrite()
    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.stmtActivityGet?.get(record.dshSessionId, record.activityId) as ActivityRow | undefined
      if (
        plan &&
        ((plan.onlyExisting && !existing) ||
          (record.status === 'cancelled' && (!existing || existing.status === 'cancelled')))
      ) {
        db.exec('COMMIT')
        return undefined
      }
      const promptAnchorMessageId =
        plan && typeof existing?.prompt_anchor_message_id === 'string'
          ? existing.prompt_anchor_message_id
          : record.promptAnchorMessageId
      const displayDetail = display === undefined ? null : JSON.stringify(display)
      let activitySeq: number
      let contentIndex: number | undefined
      if (existing !== undefined) {
        const oldDetail = decodeActivityDetails(existing)
        const current = rowToActivity(existing, oldDetail)
        if (current === undefined) throw new Error(`ACP_ACTIVITY_CORRUPT: activity ${record.activityId} is malformed`)
        if (
          record.ownerDshSessionId !== current.ownerDshSessionId ||
          promptAnchorMessageId !== current.promptAnchorMessageId ||
          record.kind !== current.kind
        )
          throw new Error(`ACP_ACTIVITY_IMMUTABLE: activity ${record.activityId} owner, anchor, and kind cannot change`)
        if (record.kind !== 'plan' && isTerminalActivityStatus(current.status) && record.status === 'running')
          throw new Error(`ACP_ACTIVITY_STATE: terminal activity ${record.activityId} cannot return to running`)
        if (
          current.status === record.status &&
          current.presentation === presentation &&
          current.rawDetailRef === rawDetailRef &&
          equalDetail(oldDetail.raw_detail, rawDetail ?? null) &&
          equalDetail(oldDetail.display_detail, displayDetail)
        ) {
          db.exec('COMMIT')
          return { activity: current, inserted: false }
        }
        activitySeq = current.activitySeq
        contentIndex = current.contentIndex
      } else {
        activitySeq =
          Number(
            (
              db
                .prepare('SELECT COALESCE(MAX(activity_seq), 0) AS head FROM activity_journal WHERE dsh_session_id = ?')
                .get(record.dshSessionId) as { head: number | bigint }
            ).head,
          ) + 1
        contentIndex = record.contentIndex
      }
      const revisionSeq =
        Number((this.stmtActivityHead!.get(record.dshSessionId) as { head: number | bigint }).head) + 1
      const detail = this.packDetails
        ? encodeActivityDetails(rawDetail ?? null, displayDetail)
        : { raw_detail: rawDetail ?? null, display_detail: displayDetail, detail_frame: null, detail_preview: null }
      this.stmtActivityInsert?.run(
        record.dshSessionId,
        record.activityId,
        record.ownerDshSessionId,
        promptAnchorMessageId,
        activitySeq,
        revisionSeq,
        record.time,
        record.kind,
        record.status,
        presentation,
        detail.raw_detail,
        rawDetailRef ?? null,
        contentIndex ?? null,
        detail.display_detail,
        detail.detail_frame,
        detail.detail_preview,
      )
      db.exec('COMMIT')
      const committed = {
        ...(display === undefined ? {} : { display }),
        ...(contentIndex === undefined ? {} : { contentIndex }),
        dshSessionId: record.dshSessionId,
        ownerDshSessionId: record.ownerDshSessionId,
        promptAnchorMessageId,
        activityId: record.activityId,
        activitySeq,
        revisionSeq,
        time: record.time,
        kind: record.kind,
        status: record.status,
        presentation,
        ...(rawDetail === undefined ? {} : { rawDetail: redactActivityDetail(rawDetail) }),
        ...(rawDetailRef === undefined ? {} : { rawDetailRef }),
      }
      this.notifyActivitySubscribers(committed)
      return { activity: committed, inserted: existing === undefined }
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* best effort */
      }
      throw error
    }
  }

  activitySnapshot(
    sessionId: SessionId,
    limit = 100,
    filter?: AcpActivityFilter,
  ): Promise<readonly AcpActivityRecord[]> {
    assertSafeSessionId(sessionId)
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError('dsh-acp activity limit must be a positive integer')
    try {
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve([])
      const rows = this.activitySnapshotRows(db, sessionId, Math.min(limit, 200), filter ?? {})
      return Promise.resolve(
        rows.map((row) => rowToActivity(row)).filter((row): row is AcpActivityRecord => row !== undefined),
      )
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  /** Page current rows as of one fixed revision. The binary SQLite id order is
   * only a paging cursor; consumers render all collected rows by activitySeq. */
  async activitySnapshotPage(
    sessionId: SessionId,
    throughRevision: number,
    afterActivityId: string | undefined,
    limit: number,
  ): Promise<readonly AcpActivityRecord[]> {
    assertSafeSessionId(sessionId)
    if (!Number.isSafeInteger(throughRevision) || throughRevision < 0)
      throw new TypeError('dsh-acp activity snapshot head is invalid')
    if (afterActivityId !== undefined && (typeof afterActivityId !== 'string' || afterActivityId.length > 256))
      throw new TypeError('dsh-acp activity snapshot cursor is invalid')
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError('dsh-acp activity limit must be a positive integer')
    if (this.openIfExists() === undefined) return []
    const rows = this.stmtSnapshotPage!.all({
      session: sessionId,
      head: throughRevision,
      afterId: afterActivityId ?? '',
      idLimit: Math.min(limit, 200),
    }) as unknown as ActivityRow[]
    return rows.map((row) => {
      const record = rowToActivity(row)
      if (record === undefined) throw new Error('ACP_ACTIVITY_CORRUPT: invalid activity in snapshot')
      return row.detail_preview == null ? record : { ...record, ...decodeActivityPreview(row.detail_preview) }
    })
  }

  activityPage(
    sessionId: SessionId,
    afterSeq: number,
    limit = 100,
    filter?: AcpActivityFilter,
    throughRevision?: number,
  ): Promise<readonly AcpActivityRecord[]> {
    assertSafeSessionId(sessionId)
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0)
      throw new TypeError('dsh-acp activity cursor must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError('dsh-acp activity limit must be a positive integer')
    if (throughRevision !== undefined && (!Number.isSafeInteger(throughRevision) || throughRevision < afterSeq))
      throw new TypeError('dsh-acp activity snapshot head is invalid')
    try {
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve([])
      const rows =
        throughRevision !== undefined
          ? this.activityPageRows(db, sessionId, afterSeq, Math.min(limit, 200), filter ?? {}, throughRevision)
          : filter === undefined ||
              (filter.ownerDshSessionId === undefined && filter.promptAnchorMessageId === undefined)
            ? ((this.stmtActivityPage?.all(sessionId, afterSeq, Math.min(limit, 200)) ??
                []) as unknown as ActivityRow[])
            : this.activityPageRows(db, sessionId, afterSeq, Math.min(limit, 200), filter)
      return Promise.resolve(
        rows.map((row) => rowToActivity(row)).filter((row): row is AcpActivityRecord => row !== undefined),
      )
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  /** Export snapshots must advance even over corrupt or unrecognized revisions.
   * The ordinary reconnect reader retains its existing error semantics. */
  async activityPageScan(sessionId: SessionId, after: number, limit: number, head: number) {
    assertSafeSessionId(sessionId)
    if (
      !Number.isSafeInteger(after) ||
      after < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 200 ||
      !Number.isSafeInteger(head) ||
      head < after
    )
      throw new TypeError('dsh-acp activity snapshot cursor or limit is invalid')
    const db = this.openIfExists()
    const rows = db ? this.activityPageRows(db, sessionId, after, limit, {}, head) : []
    const activities: AcpActivityRecord[] = []
    for (const row of rows) {
      let detail
      try {
        detail = decodeActivityDetails(row)
      } catch {
        // A damaged compressed frame does not invalidate the other revisions.
        continue
      }
      const activity = rowToActivity(row, detail)
      if (activity) activities.push(activity)
    }
    const scannedThrough = Number(rows.at(-1)?.revision_seq ?? after)
    return { activities, scannedThrough, unreadableRecords: rows.length - activities.length }
  }

  activityCurrentPage(
    sessionId: SessionId,
    afterActivitySeq: number,
    limit: number,
    filter: AcpActivityFilter,
    throughRevision: number,
    afterActivityId?: string,
  ): Promise<readonly AcpActivityRecord[]> {
    assertSafeSessionId(sessionId)
    validateActivityFilter(filter)
    if (
      !Number.isSafeInteger(afterActivitySeq) ||
      afterActivitySeq < 0 ||
      (afterActivityId !== undefined &&
        (typeof afterActivityId !== 'string' || !afterActivityId || afterActivityId.length > 256)) ||
      !Number.isSafeInteger(throughRevision) ||
      throughRevision < 0 ||
      !Number.isSafeInteger(limit) ||
      limit < 1 ||
      limit > 201
    )
      return Promise.reject(new TypeError('dsh-acp activity window cursor or limit is invalid'))
    try {
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve([])
      let rows: ActivityRow[]
      if (filter.ownerDshSessionId !== undefined && filter.promptAnchorMessageId !== undefined) {
        rows = this.stmtWindowPage!.all({
          session: sessionId,
          owner: filter.ownerDshSessionId,
          anchor: filter.promptAnchorMessageId,
          head: throughRevision,
          afterSeq: afterActivitySeq,
          afterId: afterActivityId ?? null,
          limit,
        }) as unknown as ActivityRow[]
      } else {
        const { where, params } = activityFilterSql(sessionId, filter)
        rows = db
          .prepare(
            `SELECT ${SNAPSHOT_COLUMNS} FROM activity_journal AS j
          INNER JOIN (
            SELECT MAX(revision_seq) AS revision_seq FROM activity_journal
            WHERE ${where} AND revision_seq <= ? GROUP BY activity_id
          ) AS latest ON j.dsh_session_id = ? AND j.revision_seq = latest.revision_seq
          WHERE j.activity_seq > ? OR (j.activity_seq = ? AND j.activity_id > ?)
          ORDER BY j.activity_seq, j.activity_id LIMIT ?`,
          )
          .all(
            ...params,
            throughRevision,
            sessionId,
            afterActivitySeq,
            afterActivitySeq,
            afterActivityId ?? null,
            limit,
          ) as unknown as ActivityRow[]
      }
      return Promise.resolve(
        rows.map((row) => {
          const record = rowToActivity(row)
          if (record === undefined) throw new Error('ACP_ACTIVITY_CORRUPT: invalid activity in window')
          return row.detail_preview == null ? record : { ...record, ...decodeActivityPreview(row.detail_preview) }
        }),
      )
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  activityHead(sessionId: SessionId, filter?: AcpActivityFilter): Promise<number> {
    assertSafeSessionId(sessionId)
    try {
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve(0)
      if (
        filter === undefined ||
        (filter.ownerDshSessionId === undefined && filter.promptAnchorMessageId === undefined)
      ) {
        return Promise.resolve(
          Number((this.stmtActivityHead?.get(sessionId) as { head?: number | bigint } | undefined)?.head ?? 0),
        )
      }
      return Promise.resolve(
        Number((this.activityHeadRow(db, sessionId, filter) as { head?: number | bigint } | undefined)?.head ?? 0),
      )
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  async listProjectedSubagentIds(): Promise<readonly string[]> {
    const db = this.openIfExists()
    if (db === undefined) return []
    const rows = db
      .prepare(
        'SELECT DISTINCT dsh_session_id FROM activity_journal WHERE prompt_anchor_message_id = ? ORDER BY dsh_session_id ASC',
      )
      .all(EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR) as Array<{ dsh_session_id?: unknown }>
    return rows.flatMap((row) => (typeof row.dsh_session_id === 'string' ? [row.dsh_session_id] : []))
  }

  async listProjectedSubagentActivities(unpublishedOnly = false): Promise<readonly AcpActivityRecord[]> {
    const db = this.openIfExists()
    if (db === undefined) return []
    // Select heads from the partial projection index before loading any detail frame.
    const rows = db
      .prepare(
        `SELECT a.* FROM (
          SELECT dsh_session_id, MAX(revision_seq) AS revision_seq FROM activity_journal
          WHERE prompt_anchor_message_id = ?
          GROUP BY dsh_session_id, activity_id
        ) heads JOIN activity_journal a USING(dsh_session_id, revision_seq)
        ${unpublishedOnly ? "WHERE a.status IN ('running', 'failed')" : ''}
        ORDER BY a.dsh_session_id, a.activity_seq`,
      )
      .all(EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR) as unknown as ActivityRow[]
    return rows.map((row) => rowToActivity(row)).filter((row): row is AcpActivityRecord => row !== undefined)
  }

  /** Inside the caller's write transaction, remove only the exact unpublished
   * projection. Another connection may have finished or replaced it during stat. */
  discardUnpublishedProjection(db: DatabaseSync, row: AcpActivityRecord): void {
    const id = row.dshSessionId
    const revisions = db
      .prepare('SELECT * FROM activity_journal WHERE dsh_session_id = ? AND activity_id = ? ORDER BY revision_seq DESC')
      .all(id, EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR) as unknown as ActivityRow[]
    if (!row.rawDetail || revisions[0]?.revision_seq !== row.revisionSeq) return
    for (const revision of revisions) {
      if (
        revision.prompt_anchor_message_id !== EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR ||
        revision.owner_dsh_session_id !== id ||
        revision.kind !== 'delegated' ||
        (revision.status !== 'running' && revision.status !== 'failed') ||
        rowToActivity(revision)?.rawDetail !== row.rawDetail
      )
        return
    }
    db.prepare('DELETE FROM activity_journal WHERE dsh_session_id = ? AND activity_id = ?').run(
      id,
      EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR,
    )
  }

  subscribeActivity(sessionId: SessionId, filter: AcpActivityFilter, subscriber: AcpActivitySubscriber): () => void {
    assertSafeSessionId(sessionId)
    validateActivityFilter(filter)
    if (typeof subscriber !== 'function') throw new TypeError('dsh-acp activity subscriber must be a function')
    const entry = { filter: { ...filter }, subscriber }
    let listeners = this.activitySubscribers.get(sessionId as string)
    if (listeners === undefined) {
      listeners = new Set()
      this.activitySubscribers.set(sessionId as string, listeners)
    }
    listeners.add(entry)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      listeners?.delete(entry)
      if (listeners?.size === 0 && this.activitySubscribers.get(sessionId) === listeners)
        this.activitySubscribers.delete(sessionId)
    }
  }

  private notifyActivitySubscribers(activity: AcpActivityRecord): void {
    const listeners = this.activitySubscribers.get(activity.dshSessionId)
    if (listeners === undefined) return
    for (const { filter, subscriber } of listeners) {
      if (!activityMatchesFilter(activity, filter)) continue
      try {
        subscriber(activity)
      } catch (error) {
        this.warn(`dsh-acp activity subscriber failed: ${errorMessage(error)}`)
      }
    }
  }

  private activitySnapshotRows(
    db: DatabaseSync,
    sessionId: SessionId,
    limit: number,
    filter: AcpActivityFilter,
  ): ActivityRow[] {
    validateActivityFilter(filter)
    const filters = []
    const params: Record<string, string | number> = {
      session: sessionId,
      afterId: '',
      head: Number.MAX_SAFE_INTEGER,
      idLimit: -1,
      limit,
    }
    if (filter.ownerDshSessionId !== undefined) {
      filters.push('AND j.owner_dsh_session_id = :owner')
      params.owner = filter.ownerDshSessionId
    }
    if (filter.promptAnchorMessageId !== undefined) {
      filters.push('AND j.prompt_anchor_message_id = :anchor')
      params.anchor = filter.promptAnchorMessageId
    }
    // Sort only metadata, then fetch the bounded set of requested payloads.
    return db
      .prepare(
        `${SNAPSHOT_IDS_SQL}, chosen AS MATERIALIZED (
      SELECT j.revision_seq, j.activity_seq ${SNAPSHOT_ROWS_SQL} ${filters.join(' ')}
      ORDER BY j.activity_seq LIMIT :limit
    )
    SELECT j.* FROM chosen CROSS JOIN activity_journal AS j
    WHERE j.dsh_session_id = :session AND j.revision_seq = chosen.revision_seq
    ORDER BY chosen.activity_seq`,
      )
      .all(params) as unknown as ActivityRow[]
  }

  private activityPageRows(
    db: DatabaseSync,
    sessionId: SessionId,
    afterSeq: number,
    limit: number,
    filter: AcpActivityFilter,
    throughRevision?: number,
  ): ActivityRow[] {
    const { where, params } = activityFilterSql(sessionId, filter)
    if (throughRevision !== undefined) {
      return db
        .prepare(
          `SELECT * FROM activity_journal WHERE ${where} AND revision_seq > ? AND revision_seq <= ? ORDER BY revision_seq ASC LIMIT ?`,
        )
        .all(...params, afterSeq, throughRevision, limit) as unknown as ActivityRow[]
    }
    return db
      .prepare(`SELECT * FROM activity_journal WHERE ${where} AND revision_seq > ? ORDER BY revision_seq ASC LIMIT ?`)
      .all(...params, afterSeq, limit) as unknown as ActivityRow[]
  }

  private activityHeadRow(db: DatabaseSync, sessionId: SessionId, filter: AcpActivityFilter): unknown {
    const { where, params } = activityFilterSql(sessionId, filter)
    return db
      .prepare(`SELECT COALESCE(MAX(revision_seq), 0) AS head FROM activity_journal WHERE ${where}`)
      .get(...params)
  }
}

const ACP_ACTIVITY_KINDS: readonly AcpActivityKind[] = [
  'tool',
  'plan',
  'terminal',
  'diff',
  'resource',
  'delegated',
  'review-decline',
  'review-decision',
  'other',
]
const ACP_ACTIVITY_STATUSES: readonly AcpActivityStatus[] = [
  'running',
  'completed',
  'failed',
  'cancelled',
  'unfinished',
]

function isActivityKind(value: unknown): value is AcpActivityKind {
  return typeof value === 'string' && ACP_ACTIVITY_KINDS.includes(value as AcpActivityKind)
}

function isActivityStatus(value: unknown): value is AcpActivityStatus {
  return typeof value === 'string' && ACP_ACTIVITY_STATUSES.includes(value as AcpActivityStatus)
}

function isTerminalActivityStatus(value: AcpActivityStatus): boolean {
  return value === 'completed' || value === 'failed' || value === 'cancelled' || value === 'unfinished'
}

function validateActivityFilter(filter: AcpActivityFilter): void {
  if (filter === null || typeof filter !== 'object') throw new TypeError('dsh-acp activity filter must be an object')
  for (const [name, value] of Object.entries(filter)) {
    if (name !== 'ownerDshSessionId' && name !== 'promptAnchorMessageId')
      throw new TypeError(`dsh-acp activity filter has unknown field ${name}`)
    if (value !== undefined && (typeof value !== 'string' || value.length === 0 || value.length > 256))
      throw new TypeError(`dsh-acp activity filter ${name} must be 1..256 characters`)
  }
}

function activityMatchesFilter(activity: AcpActivityRecord, filter: AcpActivityFilter): boolean {
  return (
    (filter.ownerDshSessionId === undefined || activity.ownerDshSessionId === filter.ownerDshSessionId) &&
    (filter.promptAnchorMessageId === undefined || activity.promptAnchorMessageId === filter.promptAnchorMessageId)
  )
}

function activityFilterSql(sessionId: SessionId, filter: AcpActivityFilter): { where: string; params: string[] } {
  validateActivityFilter(filter)
  const clauses = ['dsh_session_id = ?']
  const params: string[] = [sessionId as string]
  if (filter.ownerDshSessionId !== undefined) {
    clauses.push('owner_dsh_session_id = ?')
    params.push(filter.ownerDshSessionId)
  }
  if (filter.promptAnchorMessageId !== undefined) {
    clauses.push('prompt_anchor_message_id = ?')
    params.push(filter.promptAnchorMessageId)
  }
  return { where: clauses.join(' AND '), params }
}

function boundedActivityText(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined
  if (value.length <= max) return value
  return `${value.slice(0, max - 15)}… [truncated]`
}

/** Identical normalized bytes are the common case; JSON key order alone is not a tool mutation. */
function equalDetail(stored: unknown, next: string | null): boolean {
  if (stored === next) return true
  if (typeof stored !== 'string' || next === null || !/^[[{]/.test(next)) return false
  try {
    return isDeepStrictEqual(JSON.parse(stored), JSON.parse(next))
  } catch {
    return false
  }
}

function rowToActivity(row: ActivityRow, detail = decodeActivityDetails(row)): AcpActivityRecord | undefined {
  if (
    typeof row.dsh_session_id !== 'string' ||
    typeof row.activity_id !== 'string' ||
    typeof row.owner_dsh_session_id !== 'string' ||
    typeof row.prompt_anchor_message_id !== 'string' ||
    typeof row.activity_seq !== 'number' ||
    !Number.isSafeInteger(row.activity_seq) ||
    row.activity_seq < 1 ||
    typeof row.revision_seq !== 'number' ||
    !Number.isSafeInteger(row.revision_seq) ||
    row.revision_seq < 1 ||
    typeof row.time !== 'number' ||
    !Number.isSafeInteger(row.time) ||
    row.time < 0 ||
    !isActivityKind(row.kind) ||
    !isActivityStatus(row.status) ||
    typeof row.presentation !== 'string'
  )
    return undefined
  if (detail.raw_detail !== null && detail.raw_detail !== undefined && typeof detail.raw_detail !== 'string')
    return undefined
  if (row.raw_detail_ref !== null && row.raw_detail_ref !== undefined && typeof row.raw_detail_ref !== 'string')
    return undefined
  return {
    ...readActivityDisplay(detail.display_detail),
    dshSessionId: row.dsh_session_id,
    ownerDshSessionId: row.owner_dsh_session_id,
    promptAnchorMessageId: row.prompt_anchor_message_id,
    activityId: row.activity_id,
    ...(typeof row.content_index === 'number' && Number.isSafeInteger(row.content_index) && row.content_index >= 0
      ? { contentIndex: row.content_index }
      : {}),
    activitySeq: row.activity_seq,
    revisionSeq: row.revision_seq,
    time: row.time,
    kind: row.kind,
    status: row.status,
    presentation: row.kind === 'review-decline' ? redactSecretText(row.presentation) : row.presentation,
    ...(detail.raw_detail === undefined || detail.raw_detail === null
      ? {}
      : { rawDetail: redactActivityDetail(detail.raw_detail) }),
    ...(row.raw_detail_ref === undefined || row.raw_detail_ref === null ? {} : { rawDetailRef: row.raw_detail_ref }),
  }
}
