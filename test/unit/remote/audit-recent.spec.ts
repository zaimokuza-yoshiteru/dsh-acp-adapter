import { ACP_SUPPORT_EXPORT_ROW_LIMIT } from '../../../src/contract/diagnostics.ts'
import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { auditRecords, auditRequest, refreshedAuditSelection } from '../../../src/client/data/audit-pages.ts'
import { collectAcpSupportExport } from '../../../src/client/data/acp-support-export.ts'
import { describeDownload } from '../../../src/client/ui/AcpAuditSupport.ts'
import { registerActivityCodec } from '../../../src/persistence/activity-detail-codec.ts'
import { auditTimelineRowOf } from '../../../src/host/composition/audit-row.ts'
import { ACP_SIDECAR_DB_FILENAME, createAcpSidecar } from '../../../src/persistence/sidecar.ts'
import { AcpRemoteService } from '../../../src/remote/service.ts'

const id = SessionId('session')
async function fixture(root: string) {
  const store = createAcpSidecar({ root })
  await store.append(id, { kind: 'replay-assessment', data: { status: 'not-compared', detail: 'start' } })
  await store.flush()
  const db = new DatabaseSync(join(root, ACP_SIDECAR_DB_FILENAME))
  registerActivityCodec(db)
  const api = new AcpRemoteService(new Context(), {
    registry: { agents: () => new Map(), probeCacheFor: () => undefined },
    ownedSessionReadGate: (session) => session === id,
    auditTimeline: {
      head: () => store.auditHead(id),
      recentStart: (_, head) => store.supportSnapshotStart(id, 'audit', head, ACP_SUPPORT_EXPORT_ROW_LIMIT),
      scanPage: async (_, after, limit, through, newest) => {
        const page = await store.listPageScan(id, after, limit, through, newest)
        return { ...page, entries: page.entries.map(auditTimelineRowOf) }
      },
    },
    activityTimeline: {
      scanPage: (_, after, limit, head) => store.activityPageScan(id, after, limit, head),
      snapshot: async () => [],
      snapshotPage: async () => [],
      head: () => store.activityHead(id),
      recentStart: (_, head) => store.supportSnapshotStart(id, 'activity', head, ACP_SUPPORT_EXPORT_ROW_LIMIT),
      page: (_, after, limit, filter, through) => store.activityPage(id, after, limit, filter, through),
    },
  })
  return {
    api,
    db,
    async [Symbol.asyncDispose]() {
      db.close()
      await store.dispose()
    },
  }
}

it('keeps the live audit cursor moving across an unreadable row without pinning a snapshot', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'dsh-acp-audit-live-'))
  await using f = await fixture(dir.path)
  f.db.exec(`INSERT INTO audit(record_id,dsh_session_id,seq,time,kind,payload)
    VALUES ('bad','session',2,2,'permission','broken'),
           ('good','session',3,3,'replay-assessment','{"status":"matched"}')`)
  const first = await f.api.auditTimeline(id, { limit: 1 })
  expect(first).toMatchObject({ entries: [{ seq: 1 }], nextCursor: 1, hasMore: true, snapshotHead: null })
  const gap = await f.api.auditTimeline(id, { afterSeq: 1, limit: 1 })
  expect(gap).toMatchObject({
    entries: [],
    scannedThrough: 2,
    nextCursor: 2,
    unreadableRecords: 1,
    hasMore: true,
    snapshotHead: null,
  })
  const last = await f.api.auditTimeline(id, { afterSeq: 2, limit: 1 })
  expect(last).toMatchObject({ entries: [{ seq: 3 }], nextCursor: null, hasMore: false, snapshotHead: null })
})

it('loads the newest 50 matches from SQLite, continues below a stable cursor and refreshes without losing older matches', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'dsh-acp-audit-recent-'))
  await using f = await fixture(dir.path)
  const issue = f.db.prepare(`INSERT INTO audit(record_id,dsh_session_id,seq,time,kind,payload)
    VALUES (?, 'session', ?, 1, 'filesystem', '{"operation":"read","outcome":"error","path":"private"}')`)
  for (let i = 2; i <= 56; i++) issue.run(String(i), i)
  const first = await f.api.auditTimeline(id, auditRequest('issues'))
  expect(first.entries.map((e) => e.seq)).toEqual(Array.from({ length: 50 }, (_, i) => 56 - i))
  expect(first.nextCursor).toBe(7)
  const records = auditRecords(first, undefined, true, true)
  issue.run('later', 57)
  const older = await f.api.auditTimeline(id, auditRequest('issues', records))
  expect(older.entries.map((e) => e.seq)).toEqual([6, 5, 4, 3, 2])
  expect(older.nextCursor).toBeNull()
  const loaded = auditRecords(older, records, false, true)
  const updated = await f.api.auditTimeline(id, auditRequest('issues'))
  const merged = auditRecords(updated, loaded, true, true)
  expect(merged.entries.map((e) => e.seq)).toEqual(Array.from({ length: 56 }, (_, i) => 57 - i))
  expect(merged.next).toBeNull()
  const selected = older.entries[0]!
  expect(refreshedAuditSelection(merged, selected)).toEqual(selected)
  for (let i = 58; i <= 110; i++) issue.run(String(i), i)
  const burst = await f.api.auditTimeline(id, auditRequest('issues'))
  const replaced = auditRecords(burst, merged, true, true)
  expect(replaced.next).toBe(61)
  expect(refreshedAuditSelection(replaced, selected)).toBeNull()
  expect((await f.api.auditTimeline(id, auditRequest('technical'))).entries[0]?.seq).toBe(1)
  expect((await f.api.auditTimeline(id, { view: 'issues' })).entries[0]?.seq).toBe(2)
  await expect(f.api.auditTimeline('other', auditRequest('issues'))).rejects.toThrow(/not authorized/)
  for (const request of [
    { view: 'issues', beforeSeq: 0, newestFirst: true },
    { view: 'issues', beforeSeq: 1 },
    { view: 'issues', beforeSeq: 111, newestFirst: true },
    { view: 'issues', afterSeq: 1, newestFirst: true },
    { recent: true, afterSeq: 1, captureSnapshot: true },
  ] as const)
    await expect(f.api.auditTimeline(id, request)).rejects.toMatchObject({ code: 'gateway/bad-request' })
})

it('keeps technical records reachable beyond a malformed lookahead row or an unreadable page', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'dsh-acp-audit-technical-'))
  await using f = await fixture(dir.path)
  f.db.exec(`WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i + 1 FROM n WHERE i < 1051)
    INSERT INTO audit(record_id,dsh_session_id,seq,time,kind,payload)
    SELECT CAST(i AS TEXT),'session',i,i,'replay-assessment',
      CASE WHEN i BETWEEN 51 AND 1050 THEN 'broken' ELSE '{"status":"matched"}' END FROM n`)
  const first = await f.api.auditTimeline(id, auditRequest('technical'))
  expect(first).toMatchObject({ nextCursor: 50, hasMore: true, unreadableRecords: 0 })
  expect(first.entries.map((entry) => entry.seq)).toEqual(Array.from({ length: 50 }, (_, i) => i + 1))
  const loaded = auditRecords(first, undefined, true, false)
  const resume = auditRequest('technical', loaded)
  await expect(f.api.auditTimeline('other', resume)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
  const gap = await f.api.auditTimeline(id, resume)
  expect(gap).toMatchObject({ entries: [], nextCursor: 1050, hasMore: true, unreadableRecords: 1000 })
  const skipped = auditRecords(gap, loaded, false, false)
  const last = await f.api.auditTimeline(id, auditRequest('technical', skipped))
  expect(last).toMatchObject({ entries: [{ seq: 1051 }], nextCursor: null, hasMore: false })
  const all = auditRecords(last, skipped, false, false)
  expect(all.skipped).toBe(true)
  const refreshed = auditRecords(first, all, true, false)
  expect(refreshedAuditSelection(refreshed, last.entries[0]!)).toBeNull()
  expect(refreshedAuditSelection(refreshed, first.entries[0]!)).toBe(first.entries[0])
})

it('continues after a bounded empty page of routine or unreadable rows', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'dsh-acp-audit-scan-'))
  await using f = await fixture(dir.path)
  f.db.exec(`WITH RECURSIVE n(i) AS (VALUES(2) UNION ALL SELECT i + 1 FROM n WHERE i < 1002)
    INSERT INTO audit(record_id,dsh_session_id,seq,time,kind,payload)
    SELECT CAST(i AS TEXT),'session',i,i,'replay-assessment',
      CASE WHEN i=2 THEN '{"status":"different"}' WHEN i>902 THEN 'broken' ELSE '{"status":"matched"}' END FROM n`)
  const first = await f.api.auditTimeline(id, auditRequest('issues'))
  expect(first).toMatchObject({ entries: [], nextCursor: 3, hasMore: true, unreadableRecords: 100 })
  const rows = auditRecords(first, undefined, true, true)
  const last = await f.api.auditTimeline(id, auditRequest('issues', rows))
  expect(last).toMatchObject({ entries: [{ seq: 2 }], hasMore: false })
  expect(auditRecords(last, rows, false, true).skipped).toBe(true)
})

function exportRemote(api: AcpRemoteService) {
  return {
    auditTimeline: async (...args: Parameters<typeof api.auditTimeline>) => ({
      ok: true as const,
      value: await api.auditTimeline(...args),
    }),
    activityPage: async (...args: Parameters<typeof api.activityPage>) => ({
      ok: true as const,
      value: await api.activityPage(...args),
    }),
    recoverySnapshot: async () => ({ ok: true as const, value: { dshSessionId: id, kind: 'healthy', updatedAt: 1 } }),
  }
}

it('reports unreadable activity revisions and advances past whole bad pages up to a damaged tail', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'dsh-acp-activity-scan-'))
  await using f = await fixture(dir.path)
  f.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 202)
    INSERT INTO activity_journal(dsh_session_id,activity_id,owner_dsh_session_id,prompt_anchor_message_id,
      activity_seq,revision_seq,time,kind,status,presentation)
    SELECT 'session',CAST(i AS TEXT),'session','user',i,i*3,i,'tool',
      CASE WHEN i=2 OR i BETWEEN 101 AND 200 THEN 'broken' ELSE 'completed' END,'private' FROM n`)
  const remote = exportRemote(f.api)
  const capture = await collectAcpSupportExport(remote as never, id, 'test')
  expect(describeDownload(capture)).toMatchObject({
    partial: true,
    unreadableActivities: 101,
    activity: { count: 101, reachedHead: true, truncated: false },
  })
  expect(capture.activity.rows.at(-1)?.revision).toBe(606)
  expect(capture.activity.rows.map((row) => row.revision)).not.toContain(6)
  await expect(f.api.activityPage('other', { captureSnapshot: true })).rejects.toMatchObject({
    code: 'dsh-acp/user-rejected',
  })
  f.db.exec("UPDATE activity_journal SET detail_frame = X'FF' WHERE revision_seq = 606")
  const recent = await collectAcpSupportExport(
    remote as never,
    id,
    'test',
    undefined,
    undefined,
    undefined,
    undefined,
    'recent',
  )
  expect(describeDownload(recent)).toMatchObject({
    partial: true,
    unreadableActivities: 102,
    activity: { count: 100, reachedHead: false, truncated: false },
  })
  expect(recent.activity.unreadableRecords).toBe(102)
  expect(recent.activity.rows.at(-1)?.revision).toBe(603)
  expect(JSON.stringify(recent)).not.toContain('private')
  await expect(f.api.activityPage(id, { afterRevision: 603 })).rejects.toThrow('ACP_ACTIVITY_CORRUPT')
})

it('exports the last 5,000 stored records of sparse logs and marks omissions, preserving the original export', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'dsh-acp-audit-export-'))
  await using f = await fixture(dir.path)
  f.db.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 5001)
    INSERT INTO audit(record_id,dsh_session_id,seq,time,kind,payload)
    SELECT CAST(i AS TEXT),'session',i*2,i,'filesystem','{"operation":"read","outcome":"error","path":"private"}' FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 5001)
    INSERT INTO activity_journal(dsh_session_id,activity_id,owner_dsh_session_id,prompt_anchor_message_id,
      activity_seq,revision_seq,time,kind,status,presentation)
    SELECT 'session',CAST(i AS TEXT),'session','user',i,i*3,i,'tool','completed','private' FROM n`)
  const remote = exportRemote(f.api)
  const recent = await collectAcpSupportExport(
    remote as never,
    id,
    'test',
    undefined,
    undefined,
    undefined,
    undefined,
    'recent',
  )
  expect(describeDownload(recent)).toMatchObject({
    partial: true,
    audit: { count: 5000, start: 2, end: 5001, truncated: true, reachedHead: true },
    activity: { count: 5000, start: 2, end: 5001, truncated: true, reachedHead: true },
  })
  expect(recent.audit.rows.at(-1)?.sequence).toBe(10002)
  expect(recent.activity.rows.at(-1)?.revision).toBe(15003)
  expect(JSON.stringify(recent)).not.toContain('private')
  const original = await collectAcpSupportExport(remote as never, id, 'test')
  expect(original.range).toBeUndefined()
  expect(original.audit.rows[0]?.sequence).toBe(1)
  expect(original.activity.rows[0]?.revision).toBe(3)
  expect(original.audit.storedRecordsReachedHead).toBe(false)
  expect(original.activity.storedRecordsReachedHead).toBe(false)
})
