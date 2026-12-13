import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { redactLegacyPermissionInput } from '../domain/policy/events.ts'
import type { AcpSidecarEntry, AcpSidecarKind } from './sidecar.ts'
import { readReviewFacts, type PermissionReviewFact } from './review-history-reader.ts'
import { assertSafeSessionId, errorMessage, isPlainObject } from './sidecar-values.ts'

/** sidecar 记录格式版本（envelope 的 `schemaVersion`）。 */
export const ACP_SIDECAR_SCHEMA_VERSION = 2 as const

/** 写/读路径共同承认的 v2 kind 全集（行校验用）。 */
const ACP_SIDECAR_KINDS: readonly AcpSidecarKind[] = [
  'binding',
  'permission',
  'reconciliation',
  'replay-assessment',
  'degradation',
  'filesystem',
  'terminal',
  'session-fork',
]

/** audit 表行（SELECT 的原始形态）。 */
interface AuditRow {
  readonly record_id: string
  readonly dsh_session_id: string
  readonly seq: number
  readonly time: number
  readonly kind: string
  readonly acp_provider_id: string | null
  readonly acp_session_id: string | null
  readonly dedupe_key: string | null
  readonly payload: string
}

export class AuditReader {
  private readonly openAudit: (sessionId: SessionId) => DatabaseSync | undefined
  private readonly warn: (message: string) => void
  private stmtList: StatementSync | undefined
  private stmtListPage: StatementSync | undefined

  constructor(openAudit: (sessionId: SessionId) => DatabaseSync | undefined, warn: (message: string) => void) {
    this.openAudit = openAudit
    this.warn = warn
  }

  prepare(db: DatabaseSync): void {
    this.stmtList = db.prepare('SELECT * FROM audit WHERE dsh_session_id = ? ORDER BY seq ASC')
    this.stmtListPage = db.prepare('SELECT * FROM audit WHERE dsh_session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
  }

  async readPermissionHistory<T>(
    sessionId: SessionId,
    project: (rows: Iterable<PermissionReviewFact>) => T,
    beforeSeq?: number,
  ): Promise<T> {
    assertSafeSessionId(sessionId)
    const db = this.openAudit(sessionId)
    return project(db ? readReviewFacts(db, sessionId, beforeSeq) : [])
  }

  list(sessionId: SessionId): Promise<readonly AcpSidecarEntry[]> {
    assertSafeSessionId(sessionId)
    try {
      const db = this.openAudit(sessionId)
      if (db === undefined) return Promise.resolve([])
      const rows = (this.stmtList?.all(sessionId) ?? []) as unknown as AuditRow[]
      const entries: AcpSidecarEntry[] = []
      let skipped = 0
      for (const row of rows) {
        const entry = rowToEntry(row)
        if (entry === undefined) skipped += 1
        else entries.push(entry)
      }
      if (skipped > 0)
        this.warn(
          `dsh-acp sidecar: skipped ${String(skipped)} malformed audit row(s) for session ${JSON.stringify(sessionId as string)}`,
        )
      return Promise.resolve(entries)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  listPage(
    sessionId: SessionId,
    afterSeq: number,
    limit: number,
    throughSeq?: number,
  ): Promise<readonly AcpSidecarEntry[]> {
    assertSafeSessionId(sessionId)
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0)
      throw new TypeError('dsh-acp sidecar: audit cursor must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new TypeError('dsh-acp sidecar: audit page size must be between 1 and 100')
    if (throughSeq !== undefined && (!Number.isSafeInteger(throughSeq) || throughSeq < afterSeq))
      throw new TypeError('dsh-acp sidecar: audit snapshot head is invalid')
    try {
      const db = this.openAudit(sessionId)
      if (db === undefined) return Promise.resolve([])
      const rows =
        throughSeq === undefined
          ? ((this.stmtListPage?.all(sessionId, afterSeq, limit) ?? []) as unknown as AuditRow[])
          : (db
              .prepare('SELECT * FROM audit WHERE dsh_session_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?')
              .all(sessionId, afterSeq, throughSeq, limit) as unknown as AuditRow[])
      const entries: AcpSidecarEntry[] = []
      let skipped = 0
      for (const row of rows) {
        const entry = rowToEntry(row)
        if (entry === undefined) skipped += 1
        else entries.push(entry)
      }
      if (skipped > 0)
        this.warn(
          `dsh-acp sidecar: skipped ${String(skipped)} malformed audit row(s) in page for session ${JSON.stringify(sessionId as string)}`,
        )
      return Promise.resolve(entries)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  async listPageScan(
    sessionId: SessionId,
    afterSeq: number,
    limit: number,
    throughSeq: number,
    newestFirst?: boolean,
  ): Promise<{
    readonly entries: readonly AcpSidecarEntry[]
    readonly scannedThrough: number
    readonly scannedRecords: number
    readonly unreadableRecords: number
    readonly hasMore: boolean
  }> {
    assertSafeSessionId(sessionId)
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0)
      throw new TypeError('dsh-acp sidecar: audit cursor must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new TypeError('dsh-acp sidecar: audit page size must be between 1 and 100')
    if (!Number.isSafeInteger(throughSeq) || throughSeq < afterSeq)
      throw new TypeError('dsh-acp sidecar: audit snapshot head is invalid')
    const db = this.openAudit(sessionId)
    if (db === undefined)
      return { entries: [], scannedThrough: afterSeq, scannedRecords: 0, unreadableRecords: 0, hasMore: false }
    // Use the session/sequence index in either direction. Look ahead by one
    // physical row so a malformed record cannot hide earlier readable facts.
    const order = newestFirst ? 'DESC' : 'ASC'
    const rows = db
      .prepare(`SELECT * FROM audit WHERE dsh_session_id = ? AND seq > ? AND seq <= ? ORDER BY seq ${order} LIMIT ?`)
      .all(sessionId, afterSeq, throughSeq, limit + 1) as unknown as AuditRow[]
    const hasMore = rows.length > limit
    if (hasMore) rows.pop()
    const entries: AcpSidecarEntry[] = []
    let unreadableRecords = 0
    for (const row of rows) {
      const entry = rowToEntry(row)
      if (entry === undefined) unreadableRecords += 1
      else entries.push(entry)
    }
    const scannedThrough = rows.at(-1)?.seq ?? afterSeq
    if (unreadableRecords > 0)
      this.warn(`dsh-acp sidecar: skipped ${String(unreadableRecords)} malformed audit row(s) in support snapshot`)
    return { entries, scannedThrough, scannedRecords: rows.length, unreadableRecords, hasMore }
  }
}

function rowToEntry(row: AuditRow): AcpSidecarEntry | undefined {
  if (!ACP_SIDECAR_KINDS.includes(row.kind as AcpSidecarKind)) return undefined
  if (typeof row.time !== 'number' || !Number.isFinite(row.time)) return undefined
  if (typeof row.seq !== 'number' || !Number.isInteger(row.seq) || row.seq < 1) return undefined
  if (typeof row.record_id !== 'string' || row.record_id.length === 0) return undefined
  if (typeof row.dsh_session_id !== 'string' || row.dsh_session_id.length === 0) return undefined
  let payload: unknown
  try {
    payload = JSON.parse(row.payload)
  } catch {
    return undefined
  }
  if (!isPlainObject(payload)) return undefined
  const safePayload = row.kind === 'permission' ? redactLegacyPermissionInput(payload) : payload
  return {
    schemaVersion: ACP_SIDECAR_SCHEMA_VERSION,
    recordId: row.record_id,
    seq: row.seq,
    time: row.time,
    kind: row.kind as AcpSidecarKind,
    dshSessionId: row.dsh_session_id,
    ...(row.acp_provider_id === null ? {} : { acpProviderId: row.acp_provider_id }),
    ...(row.acp_session_id === null ? {} : { acpSessionId: row.acp_session_id }),
    data: safePayload,
  } as unknown as AcpSidecarEntry
}
