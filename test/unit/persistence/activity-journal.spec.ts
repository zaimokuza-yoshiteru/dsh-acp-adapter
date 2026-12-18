import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync, zstdDecompressSync } from 'node:zlib'
import { encodeActivityPreview, decodeActivityPreview } from '../../../src/persistence/activity-preview.ts'
import { afterEach, describe, expect, it } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ACP_SIDECAR_DB_FILENAME, createAcpSidecar, type AcpSidecar } from '../../../src/persistence/sidecar.ts'
import { registerActivityCodec } from '../../../src/persistence/activity-detail-codec.ts'
import { activitySummary } from '../../../src/domain/policy/activity-summary.ts'
import { activityRawDetail } from '../../../src/host/composition/notification-activities.ts'
import { turnActivities } from '../../../src/host/composition/turn-activities.ts'
import { stagePlanReplay } from '../../../src/host/composition/identified-plans.ts'
import { ReplySegments } from '../../../src/host/composition/reply-segments.ts'
import type { AcpSessionNotification } from '../../../src/protocol/v1/types.ts'
import { visibleActivityRows } from '../../../src/client/ui/AcpActivityNode.ts'
import { AcpActivityJournalStore } from '../../../src/client/data/activity-journal.ts'

const roots: string[] = []
const sidecars: AcpSidecar[] = []
afterEach(async () => {
  for (const sidecar of sidecars.splice(0)) await sidecar.dispose().catch(() => undefined)
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
})

function store(now = 1_700_000_000_000) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-activity-'))
  roots.push(root)
  const sidecar = createAcpSidecar({ root, now: () => now })
  sidecars.push(sidecar)
  return { root, sidecar }
}

function activity(id: string, time: number | undefined = 1_700_000_000_000, overrides: Record<string, unknown> = {}) {
  return {
    dshSessionId: 'session-1',
    ownerDshSessionId: 'session-1',
    promptAnchorMessageId: 'user-1',
    activityId: id,
    time,
    kind: 'tool' as const,
    status: 'running' as const,
    presentation: 'Run command',
    ...overrides,
  }
}

describe('ACP activity journal', () => {
  it('replaces identified plan snapshots by native session and id across turns, replay and reopen', async () => {
    const { root, sidecar } = store()
    const sessionId = SessionId('plan-history')
    const frames = (nativeId: string, anchor: string) => {
      const reducer = turnActivities({
        sessionId,
        profileId: 'fixture',
        profileKind: 'fixture',
        profile: { name: 'Fixture', command: 'fixture', args: [], env: {} },
        runtime: { acpSessionId: nativeId },
        storage: sidecar,
        session: undefined,
        managedTurn: undefined,
        terminalOutcomes: undefined,
        signal: undefined,
        reply: new ReplySegments(0, () => {}),
        emitAgentContent: async () => {},
        scheduleContent: (task) => {
          void task()
        },
        owner: () => ({ anchor, offset: 0 }),
        observe: () => ({ anchor, seq: 0 }),
      })
      return async (update: AcpSessionNotification['update']) => {
        reducer.onUpdate({ sessionId: nativeId, update })
        await reducer.written()
      }
    }
    const entries = (content: string) => [{ content, priority: 'medium' as const, status: 'pending' as const }]
    const markdown = (planId: string, content: string) =>
      ({ sessionUpdate: 'plan_update', plan: { type: 'markdown', planId, content } }) as const
    const items = (planId: string, content: string) =>
      ({ sessionUpdate: 'plan_update', plan: { type: 'items', planId, entries: entries(content) } }) as const
    const remove = (planId: string) => ({ sessionUpdate: 'plan_removed', planId }) as const
    const first = frames('native-one', 'first')
    await first({ sessionUpdate: 'plan', entries: entries('Legacy task') })
    await first(items('A', 'Original'))
    await first(markdown('B', '# Other plan'))
    const second = frames('native-one', 'second')
    await second(markdown('A', '# Revised'))
    await second(items('B', 'Only surviving checklist'))
    const current = () => sidecar.activitySnapshot(sessionId)
    expect((await current()).map((row) => [row.promptAnchorMessageId, row.display])).toEqual([
      ['first', { plan: [{ content: 'Legacy task', status: 'pending' }] }],
      ['first', { planMarkdown: '# Revised' }],
      ['first', { plan: [{ content: 'Only surviving checklist', status: 'pending', priority: 'medium' }] }],
    ])
    const fork = frames('native-two', 'third')
    await fork(markdown('A', '# Separate native session'))
    await second({
      sessionUpdate: 'plan_update',
      plan: { type: 'markdown', planId: 'A', content: '# Revised', path: '/sample/PLAN.md' },
    })
    expect((await current())[1]?.display).toEqual({ planMarkdown: '# Revised', planPath: '/sample/PLAN.md' })
    const head = await sidecar.activityHead(sessionId)
    await second(remove('unknown'))
    expect(await sidecar.activityHead(sessionId)).toBe(head)
    await second(remove('A'))
    const afterRemove = await sidecar.activityHead(sessionId)
    await second(remove('A'))
    expect(await sidecar.activityHead(sessionId)).toBe(afterRemove)
    const original = visibleActivityRows(await current())
    expect(original.map((row) => row.display)).toEqual([
      { plan: [{ content: 'Legacy task', status: 'pending' }] },
      { plan: [{ content: 'Only surviving checklist', status: 'pending', priority: 'medium' }] },
      { planMarkdown: '# Separate native session' },
    ])
    const replay = stagePlanReplay(
      sessionId,
      { profileId: 'fixture', agentSessionId: 'native-one' },
      sidecar,
      undefined,
    )
    replay.observe({ sessionId: 'native-two', update: remove('A') })
    replay.observe({ sessionId: 'native-one', update: markdown('B', '# Intermediate') })
    replay.observe({ sessionId: 'native-one', update: items('B', 'Only surviving checklist') })
    replay.observe({ sessionId: 'native-one', update: remove('unknown') })
    expect(await sidecar.activityHead(sessionId)).toBe(afterRemove)
    await replay.commit()
    expect(await sidecar.activityHead(sessionId)).toBe(afterRemove)
    replay.observe({ sessionId: 'native-one', update: markdown('B', '# Confirmed replay') })
    await replay.commit()
    await sidecar.dispose()
    const reader = createAcpSidecar({ root })
    sidecars.push(reader)
    expect(
      visibleActivityRows(await reader.activitySnapshot(sessionId)).map((row) => [
        row.promptAnchorMessageId,
        row.display,
      ]),
    ).toEqual([
      ['first', { plan: [{ content: 'Legacy task', status: 'pending' }] }],
      ['first', { planMarkdown: '# Confirmed replay' }],
      ['third', { planMarkdown: '# Separate native session' }],
    ])
  })

  it('pages current rows for a visible turn at a fixed watermark without replaying other turns', async () => {
    const { sidecar } = store()
    const sessionId = SessionId('session-1')
    const filter = { ownerDshSessionId: 'session-1', promptAnchorMessageId: 'visible' }
    for (let i = 0; i < 6; i++)
      await sidecar.upsertActivity(activity(`visible-${i}`, undefined, { promptAnchorMessageId: 'visible' }))
    for (let i = 0; i < 40; i++)
      await sidecar.upsertActivity(
        activity('noisy', undefined, { promptAnchorMessageId: 'other', presentation: `update ${i}` }),
      )
    await sidecar.upsertActivity(
      activity('visible-0', undefined, { promptAnchorMessageId: 'visible', presentation: 'at watermark' }),
    )
    const head = await sidecar.activityHead(sessionId, filter)
    await sidecar.upsertActivity(
      activity('visible-0', undefined, { promptAnchorMessageId: 'visible', presentation: 'after watermark' }),
    )
    const first = await sidecar.activityCurrentPage(sessionId, 0, 3, filter, head)
    const second = await sidecar.activityCurrentPage(sessionId, first.at(-1)!.activitySeq, 3, filter, head)
    expect([...first, ...second].map((row) => row.activityId)).toEqual(
      Array.from({ length: 6 }, (_, i) => `visible-${i}`),
    )
    expect(first[0]!.presentation).toBe('at watermark')
    expect([...first, ...second].every((row) => row.revisionSeq <= head)).toBe(true)
    expect(await sidecar.activityCurrentPage(sessionId, second.at(-1)!.activitySeq, 3, filter, head)).toEqual([])
  })

  it('advances the live cursor without regressing a newer history snapshot', () => {
    const store = new AcpActivityJournalStore()
    const base = { ...activity('tool'), activitySeq: 1, revisionSeq: 12, time: 1 }
    store.replace(9, [])
    store.merge([{ ...base, status: 'completed' }])
    store.append({ ...base, revisionSeq: 10, status: 'running' })
    store.append({ ...base, revisionSeq: 11, status: 'running' })
    expect(store.values('session-1', 'user-1')).toMatchObject([{ revisionSeq: 12, status: 'completed' }])
    store.append({ ...base, revisionSeq: 12, status: 'completed' })
    store.append({ ...base, revisionSeq: 13, presentation: 'next event', status: 'completed' })
    expect(store.values('session-1', 'user-1')).toMatchObject([{ revisionSeq: 13, presentation: 'next event' }])
  })

  it('does not let a delayed history snapshot overwrite a newer live revision', () => {
    const store = new AcpActivityJournalStore()
    const base = { ...activity('tool'), activitySeq: 1, revisionSeq: 10, time: 1 }
    store.replace(9, [])
    store.append({ ...base, status: 'completed' })
    store.merge([{ ...base, revisionSeq: 5, status: 'running' }])
    expect(store.values('session-1', 'user-1')).toMatchObject([{ revisionSeq: 10, status: 'completed' }])
    store.forget('session-1', 'user-1')
    expect(store.values('session-1', 'user-1')).toEqual([])
  })

  it('keeps full display content beyond audit limits after reopening', async () => {
    const { root, sidecar } = store()
    const text = 'same line\n'.repeat(6000)
    const display = { diffs: [{ path: '/workspace/a.ts', oldText: text + 'old', newText: text + 'new' }] }
    await sidecar.upsertActivity({ ...activity('diff:full'), kind: 'diff', display, rawDetail: 'x'.repeat(20000) })
    await sidecar.dispose()
    const reopened = createAcpSidecar({ root })
    sidecars.push(reopened)
    const [row] = await reopened.activitySnapshot(SessionId('session-1'))
    expect(row!.display).toEqual(display)
    expect(row!.rawDetail!.length).toBeLessThan(20000)
  })

  it('omits an oversized display atomically and lets plan updates reopen completed plans', async () => {
    const { sidecar } = store()
    const huge = 'x'.repeat(2 * 1024 * 1024)
    const row = await sidecar.upsertActivity({
      ...activity('diff:huge'),
      display: { diffs: [{ path: 'a', oldText: null, newText: huge }] },
    })
    expect(row.display).toEqual({ unavailable: 'too-large' })
    await sidecar.upsertActivity({ ...activity('plan'), kind: 'plan', status: 'completed' })
    await expect(
      sidecar.upsertActivity({ ...activity('plan'), kind: 'plan', status: 'running' }),
    ).resolves.toMatchObject({ status: 'running' })
  })
  it('preserves the first content boundary through patches, reopening, and legacy rows', async () => {
    const { root, sidecar } = store()
    await sidecar.upsertActivity(activity('tool:ordered', undefined, { contentIndex: 2 }))
    await sidecar.upsertActivity(activity('tool:ordered', undefined, { contentIndex: 9, status: 'completed' }))
    await sidecar.upsertActivity(activity('tool:legacy'))
    await sidecar.upsertActivity(activity('tool:legacy', undefined, { contentIndex: 3, status: 'completed' }))
    await sidecar.dispose()
    const reopened = createAcpSidecar({ root })
    sidecars.push(reopened)
    const rows = await reopened.activitySnapshot(SessionId('session-1'), 20)
    expect(rows.find((row) => row.activityId === 'tool:ordered')?.contentIndex).toBe(2)
    expect(rows.find((row) => row.activityId === 'tool:legacy')).not.toHaveProperty('contentIndex')
    await expect(reopened.upsertActivity(activity('bad', undefined, { contentIndex: -1 }))).rejects.toThrow(
      'content index',
    )
  })

  it('benchmarks 1000 current activities across 10000 durable revisions', async () => {
    const { sidecar } = store()
    const started = performance.now()
    const marks: number[] = []
    for (let revision = 0; revision < 10_000; revision += 1) {
      const activityId = `bench:${String(revision % 1_000)}`
      await sidecar.upsertActivity(
        activity(activityId, 1_700_000_000_000 + revision, {
          promptAnchorMessageId: `bench-anchor-${String(revision % 5)}`,
          activitySeq: revision < 1_000 ? revision + 1 : undefined,
          status: revision % 10 === 9 ? 'completed' : 'running',
          presentation: `Mutation ${String(revision)}`,
        }),
      )
      if ((revision + 1) % 1_000 === 0) marks.push(performance.now() - started)
    }
    const snapshots = await Promise.all(
      Array.from({ length: 5 }, (_, anchor) =>
        sidecar.activitySnapshot(SessionId('session-1'), 200, {
          promptAnchorMessageId: `bench-anchor-${String(anchor)}`,
        }),
      ),
    )
    const elapsedMs = performance.now() - started
    console.info(`[activity-benchmark] 1000 activities / 10000 revisions: ${elapsedMs.toFixed(1)}ms`)
    expect(snapshots.flat()).toHaveLength(1_000)
    expect(await sidecar.activityHead(SessionId('session-1'))).toBe(10_000)
    // Compare equivalent update batches to catch accidental growth without
    // turning shared-runner wall-clock time into a machine-specific contract.
    const firstUpdateBatch = (marks[1] ?? 0) - (marks[0] ?? 0)
    const lastUpdateBatch = (marks[9] ?? 0) - (marks[8] ?? 0)
    expect(firstUpdateBatch).toBeGreaterThan(0)
    expect(lastUpdateBatch).toBeLessThan(firstUpdateBatch * 5)
  }, 45_000)

  it('assigns a durable monotonic sequence and upserts an activity in place', async () => {
    const { sidecar } = store()
    const first = await sidecar.upsertActivity(activity('tool:1'))
    const update = await sidecar.upsertActivity(
      activity('tool:1', first.time + 1, { status: 'completed', presentation: 'Command completed' }),
    )
    const second = await sidecar.upsertActivity(
      activity('tool:2', first.time + 2, { kind: 'terminal', presentation: 'Terminal activity' }),
    )
    expect(update.activitySeq).toBe(first.activitySeq)
    expect(update.revisionSeq).toBe(secondRevision(first))
    expect(second.activitySeq).toBe(first.activitySeq + 1)
    expect(await sidecar.activityHead(SessionId('session-1'))).toBe(3)
    expect(
      (await sidecar.activitySnapshot(SessionId('session-1'))).map((item) => [item.activityId, item.status]),
    ).toEqual([
      ['tool:1', 'completed'],
      ['tool:2', 'running'],
    ])
  })

  it('returns a terminal revision after an opening cursor without moving the activity', async () => {
    const { sidecar } = store()
    const first = await sidecar.upsertActivity(activity('tool:cursor'))
    const cursor = await sidecar.activityHead(SessionId('session-1'))
    const updated = await sidecar.upsertActivity(
      activity('tool:cursor', first.time + 1, { status: 'completed', presentation: 'Finished' }),
    )
    expect(updated.activitySeq).toBe(first.activitySeq)
    expect(updated.revisionSeq).toBeGreaterThan(cursor)
    expect(
      (await sidecar.activityPage(SessionId('session-1'), cursor)).map((item) => [
        item.activityId,
        item.status,
        item.activitySeq,
      ]),
    ).toEqual([['tool:cursor', 'completed', first.activitySeq]])
  })

  it('keeps every mutation in the revision stream while snapshot exposes latest rows', async () => {
    const { sidecar } = store()
    const a = await sidecar.upsertActivity(activity('a'))
    await sidecar.upsertActivity(activity('b', a.time + 1, { presentation: 'Second activity' }))
    const aDone = await sidecar.upsertActivity(
      activity('a', a.time + 2, { status: 'completed', presentation: 'First activity complete' }),
    )
    expect(
      (await sidecar.activityPage(SessionId('session-1'), 0, 2)).map((row) => [row.activityId, row.revisionSeq]),
    ).toEqual([
      ['a', 1],
      ['b', 2],
    ])
    expect(
      (await sidecar.activityPage(SessionId('session-1'), 2, 2)).map((row) => [
        row.activityId,
        row.revisionSeq,
        row.status,
      ]),
    ).toEqual([['a', aDone.revisionSeq, 'completed']])
    expect(
      (await sidecar.activitySnapshot(SessionId('session-1'))).map((row) => [
        row.activityId,
        row.activitySeq,
        row.status,
      ]),
    ).toEqual([
      ['a', 1, 'completed'],
      ['b', 2, 'running'],
    ])
  })

  it('only commits semantic changes and does not broadcast or advance a timestamp-only retry across Hosts', async () => {
    const { root, sidecar } = store()
    const second = createAcpSidecar({ root })
    sidecars.push(second)
    const id = SessionId('session-1')
    const observed: number[] = []
    for (const host of [sidecar, second]) host.subscribeActivity(id, {}, (row) => observed.push(row.revisionSeq))
    const input = {
      ...activity('dup', 1),
      rawDetail: '{"a":1,"credentials":{"password":"secret"},"b":2}',
      rawDetailRef: 'ref',
      display: { diffs: [{ path: 'one', oldText: null, newText: 'v1' }] },
      contentIndex: 1,
    }
    const first = await sidecar.upsertActivity(input)
    for (let index = 0; index < 1_000; index++) {
      const retry = await (index % 2 ? second : sidecar).upsertActivity({
        ...input,
        time: index + 2,
        contentIndex: 99,
        rawDetail: '{"b":2,"a":1,"credentials":{"password":"different"}}',
      })
      expect(retry).toEqual(first)
    }
    expect(observed).toEqual([1])
    expect(await second.activityHead(id)).toBe(1)

    const withRef = await second.upsertActivity({ ...input, rawDetailRef: 'new ref' })
    const changedRaw = await sidecar.upsertActivity({ ...input, rawDetailRef: 'new ref', rawDetail: 'changed' })
    const changedDisplay = await second.upsertActivity({
      ...input,
      rawDetailRef: 'new ref',
      rawDetail: 'changed',
      display: { diffs: [{ path: 'one', oldText: null, newText: 'v2' }] },
    })
    const cleared = await sidecar.upsertActivity(activity('dup', 1111))
    expect([withRef, changedRaw, changedDisplay, cleared].map((row) => row.revisionSeq)).toEqual([2, 3, 4, 5])
    expect(observed).toEqual([1, 2, 3, 4, 5])
    expect(cleared).not.toHaveProperty('rawDetail')
    expect(cleared).not.toHaveProperty('display')
    expect(cleared).not.toHaveProperty('rawDetailRef')
    expect((await second.activityPage(id, 4, 1))[0]).toEqual(cleared)
    expect((await second.activityPage(id, 0, 1))[0]).toEqual(first)
  })

  it('keyset-pages fixed-head snapshots beyond 200 ids while writers update and insert elsewhere', async () => {
    const { sidecar } = store()
    const id = SessionId('session-1')
    for (let n = 208; n >= 0; n--) {
      const name = `tool-${String(n).padStart(3, '0')}`
      await sidecar.upsertActivity(activity(name, n + 1, { rawDetail: name }))
    }
    const head = await sidecar.activityHead(id)
    const page = await sidecar.activitySnapshotPage(id, head, undefined, 1000)
    expect(page).toHaveLength(200)
    expect(page[0]?.activityId).toBe('tool-000')
    expect(page.at(-1)?.activityId).toBe('tool-199')
    await sidecar.upsertActivity(activity('tool-204', 300, { rawDetail: 'new data' }))
    await sidecar.upsertActivity(activity('tool-300', 301))
    const tail = await sidecar.activitySnapshotPage(id, head, page.at(-1)!.activityId, 100)
    expect(tail.map((row) => row.activityId)).toEqual(Array.from({ length: 9 }, (_, n) => `tool-${200 + n}`))
    expect(tail.find((row) => row.activityId === 'tool-204')?.rawDetail).toBe('tool-204')
    expect((await sidecar.activitySnapshot(id, 1))[0]?.activityId).toBe('tool-208')
    expect(await sidecar.activitySnapshotPage(id, 0, undefined, 1)).toEqual([])
    expect(await sidecar.activitySnapshotPage(id, head, 'zzz', 1)).toEqual([])
  })

  it('keeps the strict 0.2 preview fields and reads old previews without guessing their operation', () => {
    const legacy = { detailDeferred: true, detailPaths: ['file.ts'], rawDetail: '{"toolKind":"edit"}' }
    expect(decodeActivityPreview(zstdCompressSync(Buffer.from(JSON.stringify(legacy))))).toEqual(legacy)
    for (const oldText of [null, '', 'before']) {
      const encoded = encodeActivityPreview(
        legacy.rawDetail,
        JSON.stringify({
          diffs: [{ path: 'file.ts', oldText, newText: 'x'.repeat(20_000) }],
        }),
        4096,
      )!
      const json = JSON.parse(zstdDecompressSync(encoded).toString())
      expect(json).toEqual({ ...legacy, rawDetail: expect.any(String) })
      expect(decodeActivityPreview(encoded)).toEqual({
        ...legacy,
        detailOperation: oldText === null ? 'write' : 'edit',
      })
    }
  })

  it('preserves an applied overwrite as a write while the full diff is deferred', () => {
    const display = {
      hostFileTool: 'write',
      diffs: [{ path: 'file.ts', oldText: 'before', newText: 'x'.repeat(20_000) }],
    }
    const preview = encodeActivityPreview('{}', JSON.stringify(display), 4096)!
    expect(decodeActivityPreview(preview)).toMatchObject({ detailOperation: 'write', detailPaths: ['file.ts'] })
  })

  it('opens packed large activities from previews without decompressing their exact revision', async () => {
    const { root, sidecar } = store()
    const id = SessionId('session-1')
    await sidecar.upsertActivity(activity('inline', 1, { rawDetail: 'small' }))
    await sidecar.dispose()
    const filename = path.join(root, ACP_SIDECAR_DB_FILENAME)
    const writer = createAcpSidecar({ root })
    sidecars.push(writer)
    const row = await writer.upsertActivity({
      ...activity('packed'),
      display: { diffs: [{ path: 'large.txt', oldText: null, newText: 'file contents\n'.repeat(4000) }] },
      rawDetail: '{"toolKind":"edit"}',
    })
    const summary = activitySummary(row)
    expect(summary).toMatchObject({
      detailDeferred: true,
      detailPaths: ['large.txt'],
      detailOperation: 'write',
      rawDetail: row.rawDetail,
    })
    expect((await writer.activitySnapshotPage(id, row.revisionSeq, 'inline', 20))[0]).toEqual(summary)
    expect((await writer.activityPage(id, row.revisionSeq - 1, 1))[0]).toEqual(row)
    // At the 1 KiB threshold this noisy ASCII text costs more after JSON escaping and compression.
    const noise = Array.from({ length: 32 }, (_, i) =>
      Array.from(createHash('sha256').update(String(i)).digest(), (byte) => String.fromCharCode(1 + (byte % 126))).join(
        '',
      ),
    ).join('')
    expect(Buffer.byteLength(noise)).toBe(1024)
    await writer.upsertActivity(activity('no-gain', 2, { rawDetail: noise }))
    await writer.dispose()

    // Damage only the synthetic full payload. The opening path never reads it;
    // explicit revision reads must surface the corruption instead of an empty diff.
    const db = new DatabaseSync(filename)
    try {
      registerActivityCodec(db)
      const encoded = db
        .prepare(
          'SELECT activity_id, raw_detail, length(detail_frame) AS frameBytes FROM activity_journal ORDER BY revision_seq',
        )
        .all()
      expect(encoded).toEqual([
        { activity_id: 'inline', raw_detail: 'small', frameBytes: null },
        { activity_id: 'packed', raw_detail: null, frameBytes: expect.any(Number) },
        { activity_id: 'no-gain', raw_detail: noise, frameBytes: null },
      ])
      db.prepare("UPDATE activity_journal SET detail_frame = X'00' WHERE activity_id = 'packed'").run()
    } finally {
      db.close()
    }
    const reader = createAcpSidecar({ root })
    sidecars.push(reader)
    expect((await reader.activitySnapshotPage(id, row.revisionSeq, 'inline', 20))[0]).toEqual(summary)
    expect(
      (
        await reader.activityCurrentPage(
          id,
          1,
          20,
          { ownerDshSessionId: 'session-1', promptAnchorMessageId: 'user-1' },
          row.revisionSeq,
        )
      )[0],
    ).toEqual(summary)
    await expect(reader.activityPage(id, row.revisionSeq - 1, 1)).rejects.toThrow('ACP_ACTIVITY_CORRUPT')
  })

  it('rejects immutable identity changes and terminal regressions', async () => {
    const { sidecar } = store()
    await sidecar.upsertActivity(activity('fixed'))
    await expect(sidecar.upsertActivity(activity('fixed', 1_700_000_000_001, { kind: 'diff' }))).rejects.toThrow(
      'ACP_ACTIVITY_IMMUTABLE',
    )
    await sidecar.upsertActivity(activity('fixed', 1_700_000_000_002, { status: 'completed' }))
    await expect(sidecar.upsertActivity(activity('fixed', 1_700_000_000_003, { status: 'running' }))).rejects.toThrow(
      'ACP_ACTIVITY_STATE',
    )
  })

  it('supports opening snapshots and after-sequence pagination', async () => {
    const { sidecar } = store()
    await sidecar.upsertActivity(activity('one'))
    await sidecar.upsertActivity(activity('two', 1_700_000_000_001))
    await sidecar.upsertActivity(activity('three', 1_700_000_000_002))
    expect((await sidecar.activitySnapshot(SessionId('session-1'), 2)).map((item) => item.activityId)).toEqual([
      'one',
      'two',
    ])
    expect((await sidecar.activityPage(SessionId('session-1'), 1, 10)).map((item) => item.activityId)).toEqual([
      'two',
      'three',
    ])
  })

  it('serializes concurrent activity inserts and updates without sequence collisions', async () => {
    const { sidecar } = store()
    await Promise.all([
      sidecar.upsertActivity(activity('parallel-a')),
      sidecar.upsertActivity(activity('parallel-b', 1_700_000_000_001)),
    ])
    const rows = await Promise.all([
      sidecar.upsertActivity(activity('parallel-a', 1_700_000_000_002, { status: 'completed' })),
      sidecar.upsertActivity(activity('parallel-b', 1_700_000_000_003, { status: 'failed' })),
    ])
    expect(new Set(rows.map((row) => row.revisionSeq)).size).toBe(2)
    expect((await sidecar.activitySnapshot(SessionId('session-1'))).map((row) => row.activitySeq)).toEqual([1, 2])
  })

  it('survives a cold reopen', async () => {
    const { root, sidecar } = store()
    await sidecar.upsertActivity(activity('cold'))
    await sidecar.dispose()
    const reopened = createAcpSidecar({ root })
    expect((await reopened.activitySnapshot(SessionId('session-1'))).map((item) => item.activityId)).toEqual(['cold'])
    expect(await reopened.activityHead(SessionId('session-1'))).toBe(1)
    await reopened.dispose()
  })

  it('proves durable ownership for cold reads and denies missing or unrelated sessions', async () => {
    const { root, sidecar } = store()
    expect(await sidecar.hasDurableActivityOwner(SessionId('session-1'))).toBe(false)
    await sidecar.append(SessionId('bound-parent'), {
      kind: 'binding',
      time: 1,
      data: {
        provider: 'acp-codex',
        agentSessionId: 'agent-1',
        profileId: 'codex',
        canonicalCwd: '/tmp/work',
        launchFingerprint: { command: 'codex-acp', args: [], envKeys: [] },
        agent: { name: 'codex-acp', version: '1.0.0' },
        protocolVersion: 1,
        capabilityHash: 'cap',
        configHash: 'config',
        generation: 1,
        bindingEpoch: 1,
        committedPromptOrdinal: 0,
        historyBaseSeq: 0,
        establishedAt: 1,
        dshCommittedSeq: 0,
      },
    })
    expect(await sidecar.hasDurableActivityOwner(SessionId('bound-parent'))).toBe(true)
    await sidecar.upsertActivity(activity('owner-proof'))
    expect(await sidecar.hasDurableActivityOwner(SessionId('session-1'))).toBe(true)
    expect(await sidecar.hasDurableActivityOwner(SessionId('random-session'))).toBe(false)
    await sidecar.dispose()

    const reopened = createAcpSidecar({ root })
    expect(await reopened.hasDurableActivityOwner(SessionId('session-1'))).toBe(true)
    expect(await reopened.hasDurableActivityOwner(SessionId('random-session'))).toBe(false)
    await reopened.dispose()
  })

  it('bounds presentation and raw detail without allowing unbounded rows', async () => {
    const { sidecar } = store()
    const saved = await sidecar.upsertActivity(
      activity('bounded', undefined, {
        presentation: 'x'.repeat(10_000),
        rawDetail: 'y'.repeat(100_000),
        rawDetailRef: 'z'.repeat(1_000),
      }),
    )
    expect(saved.presentation.length).toBeLessThanOrEqual(2_048)
    expect(saved.rawDetail?.length).toBeLessThanOrEqual(16_384)
    expect(saved.rawDetailRef?.length).toBeLessThanOrEqual(512)
  })

  it('redacts sensitive JSON fields and leaves a truncation marker', async () => {
    const { sidecar } = store()
    const saved = await sidecar.upsertActivity(
      activity('redacted', undefined, {
        rawDetail: JSON.stringify({ apiKey: 'do-not-store', output: 'x'.repeat(30_000) }),
      }),
    )
    expect(saved.rawDetail).not.toContain('do-not-store')
    expect(saved.rawDetail).toContain('[truncated]')
    const nested = await sidecar.upsertActivity(
      activity('nested', undefined, { rawDetail: JSON.stringify({ output: 'Bearer nested-secret-value' }) }),
    )
    expect(nested.rawDetail).toContain('Bearer <redacted>')
    const plain = await sidecar.upsertActivity(
      activity('plain', undefined, {
        rawDetail: 'authorization: Bearer plain-secret-value sk-abcdefghijklmnopqrstuvwxyz123456',
      }),
    )
    expect(plain.rawDetail).not.toContain('plain-secret-value')
    expect(plain.rawDetail).not.toContain('sk-abcdefghijklmnopqrstuvwxyz123456')
  })

  it('protects structured HTTP credentials at activity capture, persistence and historical detail reads', async () => {
    const { root, sidecar } = store()
    const rawInput = {
      headers: [['X-Api-Key', 'private-fixture']],
      'password=private-fixture': 'value-fixture',
      file_path: 'README',
    }
    const tool = { toolKind: 'read', rawInput }
    const raw = JSON.stringify(tool)
    const incomplete = '{"rawInput":{"headers":[{"value":"private-fixture"… [truncated]'
    const clippedOutput = raw.slice(0, -1) + ',"rawOutput":"private-fixture… [truncated]'
    expect(activityRawDetail(tool)).not.toContain('private-fixture')
    for (const id of ['new', 'complete', 'incomplete', 'clipped-output'])
      await sidecar.upsertActivity(activity(id, undefined, { rawDetail: raw }))
    await sidecar.dispose()

    const db = new DatabaseSync(path.join(root, ACP_SIDECAR_DB_FILENAME))
    try {
      registerActivityCodec(db)
      const saved = db.prepare('SELECT raw_detail FROM activity_journal WHERE activity_id = ?').get('new')
      expect(saved?.raw_detail).toBe(activityRawDetail(tool))
      const update = db.prepare('UPDATE activity_journal SET raw_detail = ? WHERE activity_id = ?')
      update.run(raw, 'complete')
      update.run(incomplete, 'incomplete')
      update.run(clippedOutput, 'clipped-output')
    } finally {
      db.close()
    }
    const reopened = createAcpSidecar({ root })
    sidecars.push(reopened)
    const rows = await reopened.activitySnapshot(SessionId('session-1'))
    expect(rows).toHaveLength(4)
    for (const row of rows) {
      expect(row.rawDetail).not.toContain('private-fixture')
      if (row.activityId !== 'incomplete') expect(row.rawDetail).toContain('README')
      if (row.activityId === 'clipped-output' || row.activityId === 'incomplete')
        expect(row.rawDetail).toContain('[truncated]')
    }
  })

  it('filters snapshots, revisions, and heads by owner and prompt anchor', async () => {
    const { sidecar } = store()
    await sidecar.upsertActivity(
      activity('parent', undefined, { ownerDshSessionId: 'parent', promptAnchorMessageId: 'p-1' }),
    )
    await sidecar.upsertActivity(
      activity('child', 1_700_000_000_001, { ownerDshSessionId: 'child', promptAnchorMessageId: 'c-1' }),
    )
    expect(
      (
        await sidecar.activitySnapshot(SessionId('session-1'), 100, {
          ownerDshSessionId: 'child',
          promptAnchorMessageId: 'c-1',
        })
      ).map((row) => row.activityId),
    ).toEqual(['child'])
    expect(
      (await sidecar.activityPage(SessionId('session-1'), 0, 100, { ownerDshSessionId: 'parent' })).map(
        (row) => row.activityId,
      ),
    ).toEqual(['parent'])
    expect(await sidecar.activityHead(SessionId('session-1'), { promptAnchorMessageId: 'missing' })).toBe(0)
  })

  it('notifies subscribers only after a durable commit and honors the filter', async () => {
    const { sidecar } = store()
    const received: number[] = []
    const dispose = sidecar.subscribeActivity(
      SessionId('session-1'),
      { ownerDshSessionId: 'session-1', promptAnchorMessageId: 'wanted' },
      (row) => {
        received.push(row.revisionSeq)
        expect(row.activityId).toBe('wanted')
      },
    )
    await sidecar.upsertActivity(activity('other', undefined, { promptAnchorMessageId: 'other' }))
    const wanted = await sidecar.upsertActivity(
      activity('wanted', 1_700_000_000_001, { promptAnchorMessageId: 'wanted' }),
    )
    expect(received).toEqual([wanted.revisionSeq])
    expect((await sidecar.activityPage(SessionId('session-1'), 0)).map((row) => row.revisionSeq)).toEqual([1, 2])
    dispose()
    await sidecar.upsertActivity(
      activity('wanted', 1_700_000_000_002, { promptAnchorMessageId: 'wanted', status: 'completed' }),
    )
    expect(received).toEqual([wanted.revisionSeq])
  })
})

describe('ACP client activity journal cursor', () => {
  const row = (revisionSeq: number, activityId = 'tool-1', status: 'running' | 'completed' = 'running') => ({
    dshSessionId: 'session-1',
    ownerDshSessionId: 'session-1',
    promptAnchorMessageId: 'user-1',
    activityId,
    activitySeq: activityId === 'tool-1' ? 1 : 2,
    revisionSeq,
    time: revisionSeq,
    kind: 'tool' as const,
    status,
    presentation: activityId,
  })

  it('keeps opening state and applies contiguous reconnect revisions', () => {
    const store = new AcpActivityJournalStore()
    store.replace(2, [row(2, 'tool-1', 'running')])
    store.append(row(3, 'tool-1', 'completed'))
    store.append(row(4, 'tool-2'))
    expect(store.values('session-1', 'user-1')).toMatchObject([
      { activityId: 'tool-1', revisionSeq: 3, status: 'completed' },
      { activityId: 'tool-2', revisionSeq: 4, status: 'running' },
    ])
  })

  it('rejects a filtered/non-contiguous page so the caller must repair from its cursor', () => {
    const store = new AcpActivityJournalStore()
    store.replace(2, [])
    expect(() => store.append(row(4))).toThrow('journal gap')
  })
})

function secondRevision(first: { revisionSeq: number }): number {
  return first.revisionSeq + 1
}
