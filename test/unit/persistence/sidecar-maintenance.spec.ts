import {
  chmodSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  readdirSync,
  existsSync,
  mkdirSync,
  symlinkSync,
} from 'node:fs'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { SessionId } from '@deepseek-ai/dsh-session'
import { afterEach, expect, it, vi } from 'vitest'
import { createAcpSidecar, ACP_SIDECAR_DB_FILENAME } from '../../../src/persistence/sidecar.ts'
import { compactSidecar } from '../../../src/persistence/sidecar-maintenance.ts'
import { inspectSidecar } from '../../../src/persistence/sidecar-maintenance-operation.ts'
import { registerActivityCodec } from '../../../src/persistence/activity-detail-codec.ts'
import { createPermissionDecidedAudit } from '../../../src/domain/policy/events.ts'

const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})
const session = SessionId('maintenance-fixture')
const activity = {
  activityId: 'edit',
  dshSessionId: session,
  ownerDshSessionId: session,
  promptAnchorMessageId: 'prompt',
  kind: 'diff' as const,
  status: 'running' as const,
  presentation: 'Edit sample file',
  rawDetailRef: 'original-ref',
}
// Retained exactly as in the released inline format, including for stores with no journal rows.
const legacyBindingsSchema = `CREATE TABLE bindings (
  dsh_session_id TEXT PRIMARY KEY, time INTEGER NOT NULL, acp_provider_id TEXT, acp_session_id TEXT, payload TEXT NOT NULL
) STRICT`

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), 'dsh-acp-storage-'))
  roots.push(root)
  const path = join(root, ACP_SIDECAR_DB_FILENAME)
  const legacy = new DatabaseSync(path)
  try {
    legacy.exec(legacyBindingsSchema)
  } finally {
    legacy.close()
  }
  const store = createAcpSidecar({ root })
  try {
    for (let time = 1; time <= 16; time++) {
      await store.upsertActivity({
        ...activity,
        time,
        rawDetail: String(time),
        display: {
          diffs: [{ path: 'demo.txt', oldText: null, newText: '测试 '.repeat(8000) + String(time) }],
        },
      })
    }
    await store.upsertActivity({ ...activity, time: 17, rawDetail: '' })
    const decision = createPermissionDecidedAudit({
      requestId: 'r',
      agentSessionId: 'acp',
      toolCallId: 'edit',
      outcome: 'selected',
      optionId: 'once',
      approvalOutcome: 'allowed-once',
    })
    await store.append(session, { kind: 'permission', data: decision })
    return { root, path, decision, revisions: await store.activityPage(session, 0), audit: await store.list(session) }
  } finally {
    await store.dispose()
  }
}

it('retries a contended WAL transition and respects another Host that initializes the old schema first', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsh-acp-first-open-'))
  roots.push(root)
  const path = join(root, ACP_SIDECAR_DB_FILENAME)
  const competing = new DatabaseSync(path)
  const current = createAcpSidecar({ root })
  const exec = DatabaseSync.prototype.exec
  let contended = false
  let oldHostInitialized = false
  // Hold a real rollback-journal writer while the candidate tries to switch to WAL.
  competing.exec('BEGIN IMMEDIATE')
  const interleave = vi.spyOn(DatabaseSync.prototype, 'exec').mockImplementation(function (this: DatabaseSync, sql) {
    if (this !== competing && sql === 'BEGIN IMMEDIATE' && !oldHostInitialized) {
      // Complete the old Host's creation after the optimistic empty-schema check, before the writer lock.
      exec.call(competing, legacyBindingsSchema)
      oldHostInitialized = true
    }
    try {
      return exec.call(this, sql)
    } catch (error) {
      if (sql === 'PRAGMA journal_mode = WAL' && !contended) {
        expect(error).toMatchObject({ errcode: 5 })
        exec.call(competing, 'COMMIT')
        contended = true
      }
      throw error
    }
  })
  try {
    await current.upsertActivity({ ...activity, time: 1, rawDetail: 'large'.repeat(2000) })
    expect(contended).toBe(true)
    expect(oldHostInitialized).toBe(true)
    expect(inspectSidecar(path)).toMatchObject({
      packedFormat: false,
      activity: { revisions: 1, rawBytes: 10000, frameBytes: 0 },
    })
  } finally {
    interleave.mockRestore()
    competing.close()
    await current.dispose()
  }
})

it('compacts old revisions, preserves audit identity and restores detail written after conversion', async () => {
  const { root, path, decision, revisions, audit } = await fixture()
  // The published previous schema has neither encoding column.
  const previous = new DatabaseSync(path)
  previous.exec(
    'ALTER TABLE activity_journal DROP COLUMN detail_frame; ALTER TABLE activity_journal DROP COLUMN detail_preview',
  )
  previous.close()
  expect(inspectSidecar(path)).toMatchObject({
    packedFormat: false,
    activity: { revisions: 17, frameBytes: 0, previewBytes: 0 },
    auditRows: 1,
  })
  const { beforeBytes, afterBytes, compressedRevisions } = await compactSidecar(path)
  expect(afterBytes).toBeLessThan(beforeBytes)
  expect(compressedRevisions).toBe(16)
  const compacted = inspectSidecar(path)
  expect(compacted).toMatchObject({ packedFormat: true, activity: { revisions: 17, displayBytes: 0 }, auditRows: 1 })
  expect(Number(compacted.activity.frameBytes)).toBeGreaterThan(0)
  const legacy = new DatabaseSync(path)
  try {
    // The previous release's guarded migration uses table_info and ALTER to provide optional columns.
    for (let i = 0; i < 2; i++) {
      expect(
        legacy.prepare("SELECT name FROM pragma_table_info('activity_journal') WHERE name='display_detail'").get(),
      ).toBeUndefined()
      expect(() => legacy.exec('ALTER TABLE activity_journal ADD COLUMN display_detail TEXT')).toThrow(
        /duplicate column/i,
      )
      expect(() => legacy.prepare('SELECT * FROM activity_journal').all()).toThrow(/dsh_acp_activity_inline_v1/)
    }
  } finally {
    legacy.close()
  }
  const current = createAcpSidecar({ root })
  const last = { ...activity, time: 18, rawDetail: 'after-upgrade'.repeat(1000), status: 'completed' as const }
  let saved
  try {
    expect(await current.activityPage(session, 0)).toEqual(revisions)
    await current.append(session, { kind: 'permission', data: decision })
    expect(await current.list(session)).toEqual(audit)
    saved = await current.upsertActivity(last)
    expect((await current.activityPage(session, 17))[0]).toEqual(saved)
  } finally {
    await current.dispose()
  }
  expect((await compactSidecar(path)).compressedRevisions).toBe(0)
  expect((await compactSidecar(path, 'restore-inline')).compressedRevisions).toBe(17)
  const restored = new DatabaseSync(path)
  try {
    const rows = restored.prepare('SELECT * FROM activity_journal ORDER BY revision_seq').all()
    expect(rows).toHaveLength(18)
    expect(rows.every((row) => row.detail_frame === null && row.detail_preview === null)).toBe(true)
    expect(rows[0]?.display_detail).toBe(JSON.stringify(revisions[0]!.display))
    expect(rows[17]?.raw_detail).toBe(saved.rawDetail)
    expect(restored.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok')
  } finally {
    restored.close()
  }
})

it('refuses a busy source or unowned scratch directory without touching existing files', async () => {
  const { path } = await fixture()
  const reader = new DatabaseSync(path)
  try {
    reader.prepare('SELECT 1 FROM audit').get()
    await expect(compactSidecar(path)).rejects.toMatchObject({ code: 'SQLITE_BUSY' })
    expect(inspectSidecar(path).packedFormat).toBe(false)
  } finally {
    reader.close()
  }
  const scratch = path + '.maintenance'
  mkdirSync(scratch, { mode: 0o700 })
  await expect(compactSidecar(path)).rejects.toMatchObject({ code: 'SIDECAR_MAINTENANCE_FAILED' })
  expect(readdirSync(scratch)).toEqual([])
  const unexpected = join(scratch, 'copy.sqlite')
  writeFileSync(unexpected, 'foreign file')
  await expect(compactSidecar(path)).rejects.toMatchObject({ code: 'SIDECAR_MAINTENANCE_FAILED' })
  expect(readFileSync(unexpected, 'utf8')).toBe('foreign file')
})

const maintenanceMarker = 'dsh-acp activity maintenance v1\n'

it('does not follow a workspace symlink or Windows junction into a marked directory', async () => {
  const { path, root } = await fixture()
  const target = join(root, 'other')
  mkdirSync(target, { mode: 0o700 })
  writeFileSync(join(target, 'owner'), maintenanceMarker, { mode: 0o600 })
  writeFileSync(join(target, 'copy.sqlite'), 'foreign', { mode: 0o600 })
  const scratch = path + '.maintenance'
  symlinkSync(target, scratch, process.platform === 'win32' ? 'junction' : 'dir')
  await expect(compactSidecar(path)).rejects.toMatchObject({ code: 'SIDECAR_MAINTENANCE_FAILED' })
  expect(lstatSync(scratch).isSymbolicLink()).toBe(true)
  expect(readFileSync(join(target, 'copy.sqlite'), 'utf8')).toBe('foreign')
})

it
  .skipIf(process.platform === 'win32')
  .each(['directory', 'owner', 'shared copy', 'linked owner', 'linked journal', 'hard-linked WAL'] as const)(
  'refuses an unsafe maintenance %s before deleting any previous copy',
  async (unsafe) => {
    const { path, root } = await fixture()
    const scratch = path + '.maintenance'
    const marker = join(scratch, 'owner')
    const copy = join(scratch, 'copy.sqlite')
    const external = join(root, 'outside')
    mkdirSync(scratch, { mode: 0o700 })
    writeFileSync(external, maintenanceMarker, { mode: 0o600 })
    writeFileSync(copy, 'foreign', { mode: 0o600 })
    if (unsafe === 'linked owner') symlinkSync(external, marker)
    else writeFileSync(marker, maintenanceMarker, { mode: 0o600 })
    if (unsafe === 'directory') chmodSync(scratch, 0o755)
    if (unsafe === 'owner') chmodSync(marker, 0o644)
    if (unsafe === 'shared copy') chmodSync(copy, 0o644)
    if (unsafe === 'hard-linked WAL') linkSync(external, copy + '-wal')
    if (unsafe === 'linked journal') symlinkSync(external, copy + '-journal')
    await expect(compactSidecar(path)).rejects.toMatchObject({ code: 'SIDECAR_MAINTENANCE_FAILED' })
    expect(readFileSync(copy, 'utf8')).toBe('foreign')
    expect(readFileSync(external, 'utf8')).toBe(maintenanceMarker)
    if (unsafe === 'linked journal') expect(lstatSync(copy + '-journal').isSymbolicLink()).toBe(true)
    if (unsafe === 'hard-linked WAL') expect(lstatSync(external).nlink).toBe(2)
  },
)

it('reports a damaged compressed revision without making the source look restored', async () => {
  const { path, root, revisions } = await fixture()
  await compactSidecar(path)
  const db = new DatabaseSync(path)
  try {
    registerActivityCodec(db)
    db.prepare('UPDATE activity_journal SET detail_frame=? WHERE revision_seq=2').run(Buffer.from('damaged'))
  } finally {
    db.close()
  }
  await expect(compactSidecar(path, 'restore-inline')).rejects.toMatchObject({ code: 'SIDECAR_INTEGRITY' })
  expect(inspectSidecar(path).packedFormat).toBe(true)
  const store = createAcpSidecar({ root })
  try {
    expect(await store.activityPage(session, 0, 1)).toEqual(revisions.slice(0, 1))
    await expect(store.activityPage(session, 1, 1)).rejects.toThrow('ACP_ACTIVITY_CORRUPT')
  } finally {
    await store.dispose()
  }
})

function faultAt(source: string, fault: string) {
  const fixture = fileURLToPath(new URL('../../fixtures/sidecar-maintenance-fault.mjs', import.meta.url))
  return spawnSync(process.execPath, [fixture, fault, source], { encoding: 'utf8', timeout: 15_000 })
}

it('recovers after killing the maintenance process with an uncommitted source update and an unfinished scratch file', async () => {
  const { path, root, revisions, audit } = await fixture()
  const interrupted = faultAt(path, 'interrupt')
  expect(interrupted.stdout, interrupted.stderr).toContain('first revision updated, transaction open')
  expect(interrupted.status).not.toBe(0)
  expect(existsSync(join(path + '.maintenance', 'copy.sqlite'))).toBe(true)
  expect(inspectSidecar(path).packedFormat).toBe(false)
  const recovered = createAcpSidecar({ root })
  try {
    expect(await recovered.activityPage(session, 0)).toEqual(revisions)
    expect(await recovered.list(session)).toEqual(audit)
  } finally {
    await recovered.dispose()
  }
  await expect(compactSidecar(path)).resolves.toMatchObject({ compressedRevisions: 16 })
  expect(existsSync(path + '.maintenance')).toBe(false)
})

it('rolls back on real SQLite page exhaustion and distinguishes a committed conversion awaiting disk reclamation', async () => {
  const { path, root, revisions, audit } = await fixture()
  const pending = faultAt(path, 'vacuum-failed')
  expect(pending.stdout, pending.stderr).toContain('SIDECAR_RECLAIM_PENDING')
  expect(inspectSidecar(path).packedFormat).toBe(true)
  const retry = await compactSidecar(path)
  expect(retry.compressedRevisions).toBe(0)
  const full = faultAt(path, 'sqlite-full')
  expect(full.stdout, full.stderr).toContain('SQLite returned SQLITE_FULL')
  expect(inspectSidecar(path).packedFormat).toBe(true)
  const recovered = createAcpSidecar({ root })
  try {
    expect(await recovered.activityPage(session, 0)).toEqual(revisions)
    expect(await recovered.list(session)).toEqual(audit)
  } finally {
    await recovered.dispose()
  }
  await expect(compactSidecar(path, 'restore-inline')).resolves.toMatchObject({ compressedRevisions: 16 })
})
