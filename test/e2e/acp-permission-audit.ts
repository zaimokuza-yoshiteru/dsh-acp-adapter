import { DatabaseSync } from 'node:sqlite'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-app-boot'
import type { AcpPermissionAuditData } from '../../src/domain/policy/events.ts'
import { decodeActivityDetails } from '../../src/persistence/activity-detail-codec.ts'
import { ACP_ACTIVITY_RAW_MAX } from '../../src/persistence/activity-journal.ts'
import { required } from './required.ts'

/** Observe the durable ACP audit owner; native UI answerers need not rewrite Session policy or audit. */
export function acpPermissionAudit<P extends AcpPermissionAuditData['phase']>(host: { ctx: Context }, phase: P) {
  const database = new DatabaseSync(join(required(host.ctx.dshHomePath)('dsh-acp'), 'sidecar.sqlite'), {
    readOnly: true,
  })
  try {
    const rows = database
      .prepare("SELECT dsh_session_id, payload FROM audit WHERE kind = 'permission' ORDER BY time, rowid")
      .all()
    return rows.flatMap((row) => {
      const data = JSON.parse(String(row.payload)) as AcpPermissionAuditData
      return data.phase === phase
        ? [{ sessionId: String(row.dsh_session_id), data: data as Extract<AcpPermissionAuditData, { phase: P }> }]
        : []
    })
  } finally {
    database.close()
  }
}

/** Read the evidence fields from old inline journals or candidate packed ones without modifying the live database. */
export function permissionActivityEvidence(database: DatabaseSync, sessionId: string) {
  const hasFrames = database
    .prepare("SELECT 1 FROM pragma_table_info('activity_journal') WHERE name='detail_frame'")
    .get()
  const rows = database
    .prepare(
      `SELECT activity_id, prompt_anchor_message_id, content_index, revision_seq, kind, presentation, status,
            raw_detail, ${hasFrames ? 'detail_frame' : 'NULL'} AS detail_frame
     FROM activity_journal WHERE dsh_session_id = ? ORDER BY revision_seq`,
    )
    .iterate(sessionId)
  return Array.from(rows, ({ detail_frame, ...row }) => {
    const raw = decodeActivityDetails({ raw_detail: row.raw_detail, detail_frame }).raw_detail
    return {
      ...row,
      raw_detail: typeof raw === 'string' ? raw.slice(0, ACP_ACTIVITY_RAW_MAX) : null,
    }
  })
}
