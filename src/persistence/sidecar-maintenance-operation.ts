import {
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  rmSync,
  rmdirSync,
  statfsSync,
  statSync,
  type Stats,
  writeFileSync,
} from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { dirname, join } from 'node:path'
import {
  activityDetailPackingEnabled,
  decodeActivityDetails,
  encodeActivityDetails,
  registerActivityCodec,
  setActivityPacking,
} from './activity-detail-codec.ts'
import { migrateSidecarSchema } from './sidecar-schema.ts'
import type { SidecarMaintenanceMode, SidecarMaintenanceResult } from './sidecar-maintenance.ts'

function fileBytes(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0
}

function diskBytes(path: string): number {
  return fileBytes(path) + fileBytes(path + '-wal')
}

function assertIntegrity(db: DatabaseSync): void {
  if (db.prepare('PRAGMA integrity_check(1)').get()?.integrity_check !== 'ok')
    throw new Error('ACP_ACTIVITY_CORRUPT: SQLite integrity check failed')
}

function requireSidecar(db: DatabaseSync): void {
  const tables = db
    .prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name IN ('activity_journal','audit','bindings')")
    .all()
  if (tables.length !== 3) throw new Error('ACP_ACTIVITY_CORRUPT: unrecognized sidecar database')
}

/** The input can contain incompressible data or legacy values above today's render limits. */
function textColumn(value: unknown): string | null {
  if (value === null || typeof value === 'string') return value
  throw new Error('ACP_ACTIVITY_CORRUPT: invalid activity detail column')
}

function prepareCopy(copy: DatabaseSync, mode: SidecarMaintenanceMode): number {
  copy.exec(
    'CREATE TEMP TABLE changed_details (dsh_session_id TEXT, revision_seq INTEGER, PRIMARY KEY(dsh_session_id,revision_seq)) WITHOUT ROWID',
  )
  const keys = copy.prepare('SELECT rowid FROM activity_journal WHERE rowid > ? ORDER BY rowid LIMIT 128')
  const rowAt = copy.prepare(
    'SELECT dsh_session_id, revision_seq, raw_detail, display_detail, detail_frame FROM activity_journal WHERE rowid = ?',
  )
  const update = copy.prepare(
    `UPDATE activity_journal SET raw_detail=?, ${activityDetailPackingEnabled(copy) ? 'display_detail_inline' : 'display_detail'}=?, detail_frame=?, detail_preview=? WHERE rowid=?`,
  )
  const mark = copy.prepare('INSERT INTO changed_details VALUES (?,?)')
  let cursor = Number.MIN_SAFE_INTEGER
  let count = 0
  for (;;) {
    const ids = keys.all(cursor)
    if (ids.length === 0) return count
    // Only row ids stay in memory across iterations. A batch of full display payloads could exceed 256 MiB.
    copy.exec('BEGIN')
    for (const { rowid } of ids) {
      if (typeof rowid !== 'number') throw new Error('ACP_ACTIVITY_CORRUPT: invalid activity row id')
      cursor = rowid
      const row = rowAt.get(rowid)!
      const logical = decodeActivityDetails(row)
      const raw = textColumn(logical.raw_detail)
      const display = textColumn(logical.display_detail)
      const alreadyPacked = row.detail_frame !== null
      if ((mode === 'compact' && alreadyPacked) || (mode === 'restore-inline' && !alreadyPacked)) continue
      const stored =
        mode === 'compact'
          ? encodeActivityDetails(raw, display)
          : { raw_detail: raw, display_detail: display, detail_frame: null, detail_preview: null }
      if (mode === 'compact' && stored.detail_frame === null) continue
      update.run(stored.raw_detail, stored.display_detail, stored.detail_frame, stored.detail_preview, rowid)
      mark.run(row.dsh_session_id!, row.revision_seq!)
      count++
    }
    copy.exec('COMMIT')
  }
}

function publishCopy(source: DatabaseSync, copy: DatabaseSync, mode: SidecarMaintenanceMode, count: number): void {
  // Keys, not SQLite rowids, survive the VACUUM INTO snapshot and subsequent compaction.
  const changed =
    copy.prepare(`SELECT a.dsh_session_id,a.revision_seq,a.raw_detail,a.display_detail,a.detail_frame,a.detail_preview
    FROM changed_details c JOIN activity_journal a USING(dsh_session_id,revision_seq)`)
  const original = source.prepare(
    'SELECT raw_detail, display_detail, detail_frame FROM activity_journal WHERE dsh_session_id=? AND revision_seq=?',
  )
  source.exec('BEGIN IMMEDIATE')
  try {
    if (mode === 'compact' && count > 0) setActivityPacking(source, true)
    const update = source.prepare(
      `UPDATE activity_journal SET raw_detail=?, ${activityDetailPackingEnabled(source) ? 'display_detail_inline' : 'display_detail'}=?, detail_frame=?, detail_preview=? WHERE dsh_session_id=? AND revision_seq=?`,
    )
    for (const row of changed.iterate()) {
      const current = original.get(row.dsh_session_id!, row.revision_seq!)
      if (!current) throw new Error('ACP_ACTIVITY_CORRUPT: activity revision is missing')
      const before = decodeActivityDetails(current)
      const after = decodeActivityDetails(row)
      if (after.raw_detail !== before.raw_detail || after.display_detail !== before.display_detail)
        throw new Error('ACP_ACTIVITY_CORRUPT: compressed revision did not round-trip')
      update.run(
        row.raw_detail!,
        row.display_detail!,
        row.detail_frame!,
        row.detail_preview!,
        row.dsh_session_id!,
        row.revision_seq!,
      )
    }
    if (mode === 'restore-inline') setActivityPacking(source, false)
    source.exec('COMMIT')
  } catch (err) {
    if (source.isTransaction) source.exec('ROLLBACK')
    throw err
  }
}

const workspaceOwner = 'dsh-acp activity maintenance v1\n'

function isPrivate(info: Stats): boolean {
  // Windows ACLs are not represented by Node's POSIX mode bits or uid.
  return process.platform === 'win32' || (info.uid === process.geteuid?.() && (info.mode & 0o077) === 0)
}

/** Check the entire set before deleting any file, including on final cleanup. */
function removeCopy(path: string): void {
  const dir = dirname(path)
  const info = lstatSync(dir)
  if (!info.isDirectory() || !isPrivate(info))
    throw new Error('Sidecar maintenance workspace is not a private directory')
  const marker = join(dir, 'owner')
  const owner = lstatSync(marker, { throwIfNoEntry: false })
  if (
    !owner?.isFile() ||
    owner.nlink !== 1 ||
    !isPrivate(owner) ||
    owner.size !== workspaceOwner.length ||
    readFileSync(marker, 'utf8') !== workspaceOwner
  )
    throw new Error('Unrecognized sidecar maintenance workspace')
  const files = [path, path + '-journal', path + '-shm', path + '-wal']
  for (const file of files) {
    const entry = lstatSync(file, { throwIfNoEntry: false })
    if (entry && (!entry.isFile() || entry.nlink !== 1 || !isPrivate(entry)))
      throw new Error('Unrecognized file in sidecar maintenance workspace')
  }
  for (const file of files) rmSync(file, { force: true })
}

/** Only the process that creates the directory may mark it, even if an existing one is empty. */
function prepareWorkspace(dbPath: string): string {
  const dir = dbPath + '.maintenance'
  if (!lstatSync(dir, { throwIfNoEntry: false })) {
    mkdirSync(dir, { mode: 0o700 })
    writeFileSync(join(dir, 'owner'), workspaceOwner, { flag: 'wx', mode: 0o600 })
  }
  const path = join(dir, 'copy.sqlite')
  removeCopy(path) // Reclaim a previous interrupted copy while holding the database lock.
  return path
}

function releaseWorkspace(path: string): void {
  removeCopy(path)
  const dir = dirname(path)
  // An unrelated file that appears during maintenance always remains intact.
  const remaining = readdirSync(dir)
  if (remaining.length === 1 && remaining[0] === 'owner') {
    rmSync(join(dir, 'owner'))
    rmdirSync(dir)
  }
}

/** Called only on a worker/offline. WAL's EXCLUSIVE locking mode refuses even an idle open Host. */
export function maintainSidecar(path: string, mode: SidecarMaintenanceMode): SidecarMaintenanceResult {
  if (!statSync(path, { throwIfNoEntry: false })?.isFile()) throw new Error('Sidecar database does not exist')
  const beforeBytes = diskBytes(path)
  const db = new DatabaseSync(path)
  let count = 0
  let published = false
  try {
    registerActivityCodec(db)
    db.exec('PRAGMA busy_timeout=0; PRAGMA locking_mode=EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT')
    requireSidecar(db)
    assertIntegrity(db)
    const stagePath = prepareWorkspace(path)
    try {
      const usage = db
        .prepare(
          'SELECT (page_count-freelist_count)*page_size AS bytes FROM pragma_page_count, pragma_freelist_count, pragma_page_size',
        )
        .get()
      const fs = statfsSync(dirname(path), { bigint: true })
      if (fs.bavail * fs.bsize < BigInt(Number(usage?.bytes ?? 0)))
        throw Object.assign(new Error('Insufficient space for the verified maintenance copy'), { code: 'ENOSPC' })
      closeSync(openSync(stagePath, 'wx', 0o600))
      db.prepare('VACUUM INTO ?').run(stagePath)
      const copy = new DatabaseSync(stagePath)
      try {
        migrateSidecarSchema(copy, () => {})
        count = prepareCopy(copy, mode)
        assertIntegrity(copy)
        // The original DB remains untouched by packing until the copy is valid.
        migrateSidecarSchema(db, () => {})
        publishCopy(db, copy, mode, count)
        published = true
      } finally {
        copy.close()
      }
    } finally {
      releaseWorkspace(stagePath)
    }
    // VACUUM commits atomically. Even ENOSPC after the logical conversion leaves all revisions readable.
    db.exec('PRAGMA wal_checkpoint(TRUNCATE); VACUUM; PRAGMA wal_checkpoint(TRUNCATE)')
  } catch (err) {
    if (published)
      throw Object.assign(
        new Error('Verified revisions committed; physical reclamation is incomplete', { cause: err }),
        { code: 'SIDECAR_RECLAIM_PENDING' },
      )
    throw err
  } finally {
    db.close()
  }
  return { beforeBytes, afterBytes: diskBytes(path), compressedRevisions: count }
}

/** A read-only, offline breakdown. dbstat is optional in some distributions of Node/SQLite. */
export function inspectSidecar(path: string) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    registerActivityCodec(db)
    requireSidecar(db)
    db.exec('BEGIN')
    const columns = new Set(
      db
        .prepare("SELECT name FROM pragma_table_xinfo('activity_journal')")
        .all()
        .map((row) => row.name),
    )
    const totalBytes = (column: string) => (columns.has(column) ? `COALESCE(SUM(octet_length(${column})),0)` : '0')
    const displayColumn = columns.has('display_detail_inline') ? 'display_detail_inline' : 'display_detail'
    const activity = db
      .prepare(
        `SELECT count(*) AS revisions, ${totalBytes('raw_detail')} AS rawBytes,
      ${totalBytes(displayColumn)} AS displayBytes, ${totalBytes('detail_frame')} AS frameBytes,
      ${totalBytes('detail_preview')} AS previewBytes FROM activity_journal`,
      )
      .get()!
    const auditRows = Number(db.prepare('SELECT count(*) AS count FROM audit').get()!.count)
    const usage = db
      .prepare('SELECT page_size*freelist_count AS reusableBytes FROM pragma_freelist_count,pragma_page_size')
      .get()
    const hasDbstat = db.prepare("SELECT 1 FROM pragma_module_list WHERE name='dbstat'").get()
    const tableBytes = hasDbstat
      ? db
          .prepare(
            `SELECT m.tbl_name AS tableName, SUM(d.pgsize) AS bytes FROM dbstat d JOIN sqlite_master m ON m.name=d.name
        WHERE m.tbl_name IN ('activity_journal','audit') GROUP BY m.tbl_name`,
          )
          .all()
      : null
    return {
      fileBytes: fileBytes(path),
      walBytes: fileBytes(path + '-wal'),
      reusableBytes: Number(usage?.reusableBytes),
      tableBytes,
      activity,
      auditRows,
      packedFormat: activityDetailPackingEnabled(db),
    }
  } finally {
    db.close()
  }
}
