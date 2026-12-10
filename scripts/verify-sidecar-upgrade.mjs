import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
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
const root = join(sandbox, 'data')
async function open(sidecar, fn) {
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
  return history(store)
}

try {
  const oldFile = unpack(released, 'release')
  const newFile = unpack(candidate, 'candidate')
  assert.equal(JSON.parse(readFileSync(oldFile('package.json'), 'utf8')).version, release)
  const old = await import(oldFile('lib/persistence/sidecar.js'))
  const current = await import(newFile('lib/persistence/sidecar.js'))
  const { compactSidecar } = await import(newFile('lib/persistence/sidecar-maintenance.js'))
  const db = join(root, current.ACP_SIDECAR_DB_FILENAME)
  const before = await open(old, async (store) =>
    addHistory(store, await import(oldFile('lib/domain/policy/events.js')), 1),
  )
  assert.equal(before.revisions.length, 1)
  assert.equal(before.audit.length, 2)
  assert.equal((await compactSidecar(db)).compressedRevisions, 1)

  // Reuse one obsolete Host: a failed first open must never leave a partially initialized cached connection.
  const blocked = old.createAcpSidecar({ root })
  const guard = { code: 'ERR_SQLITE_ERROR' }
  await assert.rejects(blocked.activityPage(session, 0), guard)
  await assert.rejects(blocked.activityPage(session, 0), guard)
  await assert.rejects(blocked.upsertActivity(activity(2)), guard)
  await assert.rejects(blocked.dispose(), guard)

  const after = await open(current, async (store) => {
    assert.deepEqual(await history(store), before)
    return addHistory(store, await import(newFile('lib/domain/policy/events.js')), 3)
  })
  assert.equal(after.revisions.length, 2)
  assert.equal(after.audit.length, 4)
  assert.equal((await compactSidecar(db, 'restore-inline')).compressedRevisions, 2)
  await open(old, async (store) => {
    assert.deepEqual(await history(store), after)
    const next = await store.upsertActivity(activity(5))
    assert.equal(next.revisionSeq, 3)
  })
  await open(old, async (store) =>
    assert.deepEqual((await store.activityPage(session, 2))[0].display, activity(5).display),
  )
  console.log(
    `Sidecar downgrade verified with released ${release}: 2 exact revisions, 4 permission records, subsequent write persisted`,
  )
} finally {
  rmSync(sandbox, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
}
