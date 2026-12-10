import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'

const [released, candidate] = process.argv.slice(2)
assert(released && candidate, 'Usage: node scripts/verify-sidecar-upgrade.mjs RELEASED.tgz CANDIDATE.tgz')
const release = '0.2.3-alpha.4.3'
const integrity = 'sha512-ebKrM62AEfC6oqAy07XW/Apn3lQ6gMGAInV5fTYZiIS1zw5wzEqDNUjmnEMpR8vk0QgGtu9vJXTtT9Z4j3DdIA=='
assert.equal('sha512-' + createHash('sha512').update(readFileSync(released)).digest('base64'), integrity)

// Both published bundles resolve the checkout's pinned DSH dependencies through their parent directory.
const scratch = resolve(dirname(fileURLToPath(import.meta.url)), '../.local')
mkdirSync(scratch, { recursive: true })
const sandbox = mkdtempSync(join(scratch, 'sidecar-upgrade-'))
function unpack(tarball, name) {
  const directory = join(sandbox, name)
  mkdirSync(directory)
  execFileSync('tar', ['-xzf', resolve(tarball), '-C', directory])
  return (file) => pathToFileURL(join(directory, 'package', file))
}
const session = 'sidecar-upgrade-test'
async function open(sidecar, root, fn) {
  const store = sidecar.createAcpSidecar({ root })
  try {
    return await fn(store)
  } finally {
    await store.dispose()
  }
}
async function history(store) {
  return { revisions: await store.activityPage(session, 0), audit: await store.list(session) }
}
function activity(time) {
  const text = '完整详情 🧪\r\n'.repeat(1000) + time
  return {
    dshSessionId: session,
    ownerDshSessionId: session,
    promptAnchorMessageId: 'prompt',
    activityId: 'edit',
    time,
    kind: 'diff',
    status: 'running',
    presentation: 'Edit sample',
    rawDetail: 'stage ' + time,
    rawDetailRef: 'fixture/' + time,
    display: { diffs: [{ path: '示例.txt', oldText: null, newText: text }] },
  }
}
async function addHistory(store, events, time) {
  const input = activity(time)
  const saved = await store.upsertActivity(input)
  assert.deepEqual(saved.display, input.display)
  const request = { requestId: 'req-' + time, agentSessionId: 'native' }
  const toolCallId = 'edit-' + time
  const asked = events.createPermissionAskedAudit({
    ...request,
    toolCall: { toolCallId, title: 'Edit', kind: 'edit' },
    options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }],
  })
  const decided = events.createPermissionDecidedAudit({
    ...request,
    toolCallId,
    outcome: 'selected',
    optionId: 'once',
    approvalOutcome: 'allowed-once',
  })
  await store.append(session, { kind: 'permission', time, data: asked })
  await store.append(session, { kind: 'permission', time: time + 1, data: decided })
  const result = await history(store)
  assert.deepEqual(result.revisions.at(-1), saved)
  assert.deepEqual(
    result.audit.slice(-2).map((entry) => entry.data),
    [asked, decided],
  )
  return result
}

function storedFormats(dbPath) {
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db
      .prepare(
        'SELECT detail_frame IS NOT NULL AS packed FROM activity_journal WHERE dsh_session_id=? ORDER BY revision_seq',
      )
      .all(session)
      .map((row) => (row.packed ? 'packed' : 'inline'))
  } finally {
    db.close()
  }
}

async function assertOldReaderBlocked(old, root) {
  // Reuse one obsolete Host: a failed first open must never leave a partially initialized cached connection.
  const blocked = old.createAcpSidecar({ root })
  const guard = { code: 'ERR_SQLITE_ERROR' }
  await assert.rejects(blocked.activityPage(session, 0), guard)
  await assert.rejects(blocked.activityPage(session, 0), guard)
  await assert.rejects(blocked.upsertActivity(activity(99)), guard)
  await assert.rejects(blocked.dispose(), guard)
}

try {
  const oldFile = unpack(released, 'release')
  const newFile = unpack(candidate, 'candidate')
  assert.equal(JSON.parse(readFileSync(oldFile('package.json'), 'utf8')).version, release)
  const old = await import(oldFile('lib/persistence/sidecar.js'))
  const current = await import(newFile('lib/persistence/sidecar.js'))
  const oldEvents = await import(oldFile('lib/domain/policy/events.js'))
  const currentEvents = await import(newFile('lib/domain/policy/events.js'))
  const { compactSidecar } = await import(newFile('lib/persistence/sidecar-maintenance.js'))
  const dbPath = (root) => join(root, current.ACP_SIDECAR_DB_FILENAME)

  async function restore(root, expected, count) {
    assert.equal((await compactSidecar(dbPath(root), 'restore-inline')).compressedRevisions, count)
    await open(old, root, async (store) => {
      assert.deepEqual(await history(store), expected)
      assert.equal((await store.upsertActivity(activity(20))).revisionSeq, expected.revisions.length + 1)
    })
    await open(current, root, async (store) => {
      assert.deepEqual((await store.activityPage(session, expected.revisions.length))[0].display, activity(20).display)
      await store.upsertActivity(activity(21))
    })
    // A restored database must stay compatible even after a new Host subsequently writes another large detail.
    assert.deepEqual(storedFormats(dbPath(root)), Array(expected.revisions.length + 2).fill('inline'))
    await open(old, root, async (store) => {
      assert.deepEqual(
        (await store.activityPage(session, expected.revisions.length + 1))[0].display,
        activity(21).display,
      )
      assert.deepEqual(await store.list(session), expected.audit)
    })
  }

  for (const populated of [false, true]) {
    const root = join(sandbox, populated ? 'legacy-history' : 'legacy-empty')
    const before = await open(old, root, async (store) => {
      if (populated) return addHistory(store, oldEvents, 1)
      // Create the actual released schema, including the journal, without inserting an activity.
      store.initializeNativeForkScope()
      return history(store)
    })
    assert.equal(before.revisions.length, populated ? 1 : 0)
    const inline = await open(current, root, async (store) => {
      assert.deepEqual(await history(store), before)
      return addHistory(store, currentEvents, 3)
    })
    assert.deepEqual(storedFormats(dbPath(root)), Array(inline.revisions.length).fill('inline'))
    assert.deepEqual(await open(old, root, history), inline)
    assert.equal((await compactSidecar(dbPath(root))).compressedRevisions, inline.revisions.length)
    await assertOldReaderBlocked(old, root)
    const after = await open(current, root, async (store) => {
      assert.deepEqual(await history(store), inline)
      return addHistory(store, currentEvents, 5)
    })
    assert.equal(after.audit.length, populated ? 6 : 4)
    assert.deepEqual(storedFormats(dbPath(root)), Array(after.revisions.length).fill('packed'))
    await restore(root, after, after.revisions.length)
  }

  const fresh = join(sandbox, 'fresh')
  // Deterministic, non-NUL ASCII with control characters whose escaped representation costs more than packing saves.
  const bytes = createHash('shake256', { outputLength: 2048 }).update('sidecar high entropy fixture').digest()
  const noisy = '!' + String.fromCharCode(...bytes.map((byte) => 1 + (byte % 127)))
  const auto = await open(current, fresh, async (store) => {
    assert.equal(
      (await store.upsertActivity({ ...activity(1), display: undefined, rawDetail: noisy })).rawDetail,
      noisy,
    )
    return addHistory(store, currentEvents, 3)
  })
  assert.equal(auto.revisions.length, 2)
  assert.equal(auto.revisions[0].rawDetail, noisy)
  assert.equal(auto.audit.length, 2)
  assert.deepEqual(storedFormats(dbPath(fresh)), ['inline', 'packed'])
  await assertOldReaderBlocked(old, fresh)
  await restore(fresh, auto, 1)

  const small = join(sandbox, 'fresh-small')
  const inline = await open(current, small, async (store) => {
    await store.upsertActivity({ ...activity(1), display: undefined, rawDetail: 'small detail' })
    return history(store)
  })
  assert.deepEqual(storedFormats(dbPath(small)), ['inline'])
  await assertOldReaderBlocked(old, small)
  await restore(small, inline, 0)
  console.log(
    `Verified with released ${release}: opt-in packing for empty and populated legacy journals, automatic beneficial packing for fresh journals, exact history and writable downgrades including an inline-only fresh journal.`,
  )
} finally {
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
