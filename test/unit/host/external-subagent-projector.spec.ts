import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR,
  ExternalSubagentProjector,
} from '../../../src/host/subagent/external-projector.ts'
import {
  SessionAlreadyExistsError,
  SessionPersistenceNotFoundError,
  SessionPersistenceRevision,
} from '@deepseek-ai/dsh-session-persistence'
import type { SessionHandle, SessionHandleReadResult } from '@deepseek-ai/dsh-session-persistence'
import { SessionId, SessionLogOffset, snapshotSessionEvent } from '@deepseek-ai/dsh-session'
import type { SessionHeader, SessionEvent, SessionSeedEventState } from '@deepseek-ai/dsh-session'
import { createAcpSidecar } from '../../../src/persistence/sidecar.ts'
import { BlockAssembler, expandAssistantStream } from '@deepseek-ai/dsh-llm'
import { foldSubagentDescriptor, SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'

function handleStorage(
  records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>(),
  order: string[] = [],
  eventState: SessionSeedEventState = 'detached',
) {
  const handle = (id: string, access: 'read' | 'write'): SessionHandle => ({
    id: SessionId(id),
    header: records.get(id)!.meta,
    access,
    inheritedEventCount: SessionLogOffset(0),
    read: async (): Promise<SessionHandleReadResult> => ({
      eventState,
      events: eventState === 'detached' ? structuredClone(records.get(id)!.events) : [...records.get(id)!.events],
    }),
    append: async (events: readonly SessionEvent[]) => {
      order.push('append')
      records.get(id)!.events.push(...events.map((event) => snapshotSessionEvent(event)))
    },
    flush: async () => {
      order.push('child-flush')
    },
    close: async () => {
      order.push(`${access}-close`)
    },
    [Symbol.asyncDispose]: async () => {
      order.push(`${access}-close`)
    },
  })
  return {
    stat: vi.fn(async (id: string) => {
      const record = records.get(id)
      return record && { header: record.meta, revision: SessionPersistenceRevision('fixture') }
    }),
    open: vi.fn(async (id: string, access: 'read' | 'write') => {
      if (!records.has(id)) throw new SessionPersistenceNotFoundError(SessionId(id))
      return handle(id, access)
    }),
    create: vi.fn(async (meta: SessionHeader) => {
      const id = (meta as { id: string }).id
      if (records.has(id)) throw new SessionAlreadyExistsError(SessionId(id))
      order.push('create')
      records.set(id, { meta, events: [] })
      return handle(id, 'write')
    }),
  }
}

const observation = {
  profileKind: 'claude',
  vendorDelegationKey: 'child-1',
  vendorChildId: 'child-1',
  label: 'Code inspection',
  task: { text: 'Inspect code', source: 'structured-tool-input' as const },
  result: { text: 'Done', source: 'verbatim-child-final' as const, completeness: 'final-output' as const },
  status: 'completed' as const,
  timing: { observedStartedAt: 100, observedCompletedAt: 250, source: 'client-observed' as const },
  projectionEligible: true,
}

describe('external subagent projector', () => {
  it('ignores failed or evidence-incomplete delegations even when projection is automatic', async () => {
    const persistence = handleStorage()
    const sidecar = { isSessionDeleted: () => false, upsertActivity: vi.fn() }
    const projector = new ExternalSubagentProjector(persistence, sidecar as never)
    const context = {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: vi.fn(async () => true),
    }

    await expect(projector.project({ ...observation, projectionEligible: false }, context)).resolves.toBeUndefined()
    await expect(projector.project({ ...observation, status: 'failed' }, context)).resolves.toBeUndefined()
    expect(context.flushParent).not.toHaveBeenCalled()
    expect(persistence.create).not.toHaveBeenCalled()
    expect(sidecar.upsertActivity).not.toHaveBeenCalled()
  })

  it.each(['detached', 'shared-frozen'] as const)(
    'publishes a native transcript after the parent barrier with %s events',
    async (eventState) => {
      const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
      const order: string[] = []
      const persistence = handleStorage(records, order, eventState)
      const activities: Array<{ status: string; rawDetail?: string }> = []
      const projector = new ExternalSubagentProjector(persistence, {
        isSessionDeleted: () => false,
        upsertActivity: vi.fn(async (row) => {
          activities.push(row)
          return row as never
        }),
      })
      const result = await projector.project(observation, {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'session-parent',
        parentCwd: '/tmp',
        flushParent: async () => {
          order.push('flush')
          return true
        },
      })
      expect(order).toEqual(['flush', 'create', 'append', 'child-flush', 'write-close'])
      expect(result?.childSessionId).toMatch(/^session-dsh-acp-/)
      const stored = records.get(result!.childSessionId)!
      expect(foldSubagentDescriptor(stored.events)).toEqual({
        version: SUBAGENT_DESCRIPTOR_VERSION,
        mode: 'one-shot',
        provider: 'dsh-acp-adapter',
        label: 'Code inspection',
      })
      expect(stored.events.map((event) => (event as { type: string }).type)).toEqual([
        'subagent/descriptor',
        'turn/start',
        'step/start',
        'user/message',
        'assistant/message',
        'step/end',
        'turn/end',
      ])
      expect(JSON.stringify(stored.events)).toContain('Inspect code')
      expect(JSON.stringify(stored.events)).toContain('Done')
      expect(activities.map((row) => row.status)).toEqual(['running', 'completed'])
    },
  )

  it('is idempotent for the same evidence and rejects when the parent has no durability seam', async () => {
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    const persistence = handleStorage(records)
    const projector = new ExternalSubagentProjector(persistence, {
      isSessionDeleted: () => false,
      upsertActivity: async (row) => row as never,
    })
    const context = {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: async () => true,
    }
    const first = await projector.project(observation, context)
    const second = await projector.project(observation, context)
    expect(second).toEqual({ childSessionId: first?.childSessionId, created: false })
    await expect(
      projector.project(observation, { ...context, rootAcpSessionId: 'other', flushParent: async () => false }),
    ).rejects.toThrow('PARENT_NOT_DURABLE')
  })

  it('persists a stream whose content and usage reproduce the reported result', async () => {
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    const projector = new ExternalSubagentProjector(handleStorage(records), {
      isSessionDeleted: () => false,
      upsertActivity: async (row) => row as never,
    })
    const result = await projector.project(
      { ...observation, usage: { inputTokens: 10, outputTokens: 3, source: 'agent-structured-live' } },
      {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'parent',
        parentCwd: '/tmp',
        flushParent: async () => true,
      },
    )
    const events = records.get(result!.childSessionId)!.events as import('@deepseek-ai/dsh-session').SessionEvent[]
    const event = events.find((event) => event.type === 'assistant/message')!
    if (event.type !== 'assistant/message') throw new Error('missing assistant settlement')
    const assembler = new BlockAssembler()
    for (const { chunk, time } of expandAssistantStream(event.data.stream)) {
      expect(time).toBe(250)
      assembler.push(chunk)
    }
    expect(assembler.blocks()).toEqual(event.data.message.content)
    expect(assembler.usage).toEqual(event.data.usage)
  })

  it.each(['missing stream', 'mismatched stream', 'mismatched usage'])(
    'rejects a stored current projection with %s',
    async (corruption) => {
      const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
      const projector = new ExternalSubagentProjector(handleStorage(records), {
        isSessionDeleted: () => false,
        upsertActivity: async (row) => row as never,
      })
      const context = {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'parent',
        parentCwd: '/tmp',
        flushParent: async () => true,
      }
      const result = await projector.project(observation, context)
      const record = records.get(result!.childSessionId)!
      const corrupted = structuredClone(record.events)
      const event = corrupted.find((event) => event.type === 'assistant/message')!
      if (event.type !== 'assistant/message') throw new Error('missing settlement')
      if (corruption === 'missing stream') event.data.stream = []
      else if (corruption === 'mismatched stream')
        event.data.stream = [
          { type: 'chunk', time: 250, chunk: { type: 'text-delta', index: 0, text: 'foreign content' } },
        ]
      else event.data.usage = { inputTokens: 100, outputTokens: 200 }
      record.events = corrupted
      await expect(projector.project(observation, context)).rejects.toThrow('PROJECTION_CONFLICT')
      expect(record.events).toEqual(corrupted)
    },
  )

  it.each(['flush', 'dispose'])('does not publish completion when %s fails', async (stage) => {
    const order: string[] = []
    const storage = handleStorage(undefined, order)
    const create = storage.create.getMockImplementation()!
    storage.create.mockImplementation(async (header) => {
      const handle = await create(header)
      return {
        ...handle,
        ...(stage === 'flush'
          ? {
              flush: async () => {
                throw new Error('disk unavailable')
              },
            }
          : {
              [Symbol.asyncDispose]: async () => {
                await handle[Symbol.asyncDispose]()
                throw new Error('disk unavailable')
              },
            }),
      }
    })
    const statuses: string[] = []
    const projector = new ExternalSubagentProjector(storage, {
      isSessionDeleted: () => false,
      upsertActivity: async (row) => {
        statuses.push(row.status)
        return row as never
      },
    })
    await expect(
      projector.project(observation, {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'parent',
        parentCwd: '/tmp',
        flushParent: async () => true,
      }),
    ).rejects.toThrow('disk unavailable')
    expect(statuses).toEqual(['running', 'failed'])
    expect(order.at(-1)).toBe('write-close')
  })

  it.each(['external-subagent-v1.json', 'external-subagent-v2.json'])(
    'leaves unsupported historical evidence untouched: %s',
    async (filename) => {
      const fixture = JSON.parse(fs.readFileSync(new URL(`../../fixtures/${filename}`, import.meta.url), 'utf8'))
      const row = { dshSessionId: fixture.detail.childSessionId, rawDetail: JSON.stringify(fixture.detail) }
      const original = structuredClone(row)
      const storage = handleStorage()
      const update = vi.fn(async (row) => row)
      const projector = new ExternalSubagentProjector(storage, {
        isSessionDeleted: () => false,
        upsertActivity: update,
        listProjectedSubagentActivities: async () => [row] as never,
      })
      await expect(projector.repairInterrupted()).resolves.toEqual({ committed: 0, repaired: 0, conflicted: 0 })
      expect(row).toEqual(original)
      expect(storage.create).not.toHaveBeenCalled()
      expect(storage.open).not.toHaveBeenCalled()
      expect(update).not.toHaveBeenCalled()
    },
  )

  it.each(['metadata', 'descriptor'] as const)(
    'repairs a staged transaction and rejects conflicting child %s',
    async (conflict) => {
      const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
      records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
      const activities = new Map<string, Record<string, unknown>>()
      const sidecar = {
        isSessionDeleted: () => false,
        upsertActivity: vi.fn(async (row: Record<string, unknown>) => {
          const previous = activities.get(row.dshSessionId as string)
          const committed = {
            activitySeq: previous?.activitySeq ?? 1,
            revisionSeq: Number(previous?.revisionSeq ?? 0) + 1,
            ...previous,
            ...row,
          }
          activities.set(row.dshSessionId as string, committed)
          return committed as never
        }),
        listProjectedSubagentActivities: vi.fn(async () => [...activities.values()] as never),
      }
      const persistence = handleStorage(records)
      const projector = new ExternalSubagentProjector(persistence, sidecar as never)
      const context = {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'parent',
        parentCwd: '/tmp',
        flushParent: async () => false,
      }

      await expect(projector.project(observation, context)).rejects.toThrow('PARENT_NOT_DURABLE')
      const [staged] = [...activities.values()]
      expect(staged?.status).toBe('failed')
      const stagedDetail = JSON.parse(staged?.rawDetail as string) as {
        version: number
        projectionHeader: { parentSession: string }
        projectionLabel: string
        projectionDigest: string
      }
      expect(stagedDetail.version).toBe(5)
      expect(stagedDetail.projectionHeader.parentSession).toBe('parent')
      expect(stagedDetail.projectionLabel).toBe('Code inspection')
      expect(stagedDetail.projectionDigest).toMatch(/^[a-f0-9]{64}$/)

      await expect(projector.repairInterrupted()).resolves.toEqual({ committed: 1, repaired: 1, conflicted: 0 })
      expect(activities.get(staged!.dshSessionId as string)?.status).toBe('completed')

      const id = staged!.dshSessionId as string
      const original = records.get(id)!
      const conflicting =
        conflict === 'metadata'
          ? { meta: { id, cwd: '/different' } as never, events: [] }
          : {
              ...original,
              events: original.events.map((event) =>
                event.type === 'subagent/descriptor'
                  ? { ...event, data: { ...event.data, mode: 'continuable' as const, label: 'Changed lifecycle' } }
                  : event,
              ),
            }
      records.set(id, conflicting)
      await expect(projector.repairInterrupted()).resolves.toEqual({ committed: 0, repaired: 0, conflicted: 1 })
      expect(activities.get(staged!.dshSessionId as string)?.status).toBe('failed')
      expect(records.get(id)).toEqual(conflicting)
    },
  )

  it.each(['parent', 'child'] as const)(
    'does not recreate or publish a child when the %s is deleted during a repair read',
    async (deleted) => {
      const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-projection-'))
      const sidecar = createAcpSidecar({ root })
      const peer = createAcpSidecar({ root })
      const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
      const storage = handleStorage(records)
      const publish = vi.fn()
      const projector = new ExternalSubagentProjector(storage, sidecar, publish)
      const parent = SessionId('parent')
      const context = {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: parent,
        parentCwd: '/tmp',
        flushParent: async () => true,
      }
      try {
        const result = await projector.project(observation, context)
        const child = SessionId(result!.childSessionId)
        records.delete(child)
        publish.mockClear()
        storage.create.mockClear()
        storage.stat.mockImplementationOnce(async () => {
          peer.purgeDeletedSessions([deleted === 'parent' ? parent : child])
          return { header: { id: parent, cwd: '/tmp' } as SessionHeader, revision: SessionPersistenceRevision('old') }
        })
        expect(await projector.repairInterrupted()).toEqual({ committed: 0, repaired: 0, conflicted: 0 })
        expect(await projector.project(observation, context)).toBeUndefined()
        expect(storage.create).not.toHaveBeenCalled()
        expect(storage.open).not.toHaveBeenCalled()
        expect(publish).not.toHaveBeenCalled()
        expect(await sidecar.listProjectedSubagentActivities()).toHaveLength(deleted === 'child' ? 0 : 1)
      } finally {
        await projector.close()
        await peer.dispose()
        await sidecar.dispose()
        fs.rmSync(root, { recursive: true, force: true })
      }
    },
  )

  it.each(['missing', 'stored', 'live', 'stat failed', 'changed', 'invalid', 'published'] as const)(
    'cleans only verified, unpublished children of a deleted parent (%s)',
    async (state) => {
      using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'dsh-acp-staged-'))
      const sidecar = createAcpSidecar({ root: dir.path })
      const peer = createAcpSidecar({ root: dir.path })
      const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
      const storage = handleStorage(records)
      const projector = new ExternalSubagentProjector(storage, sidecar, undefined, () => state === 'live')
      const parent = SessionId('parent')
      try {
        await expect(
          projector.project(observation, {
            profileId: 'claude',
            bindingGeneration: 1,
            rootAcpSessionId: 'root',
            parentDshSessionId: parent,
            parentCwd: '/tmp',
            flushParent: async () => false,
          }),
        ).rejects.toThrow('ACP_SUBAGENT_PARENT_NOT_DURABLE')
        const [row] = await sidecar.listProjectedSubagentActivities(true)
        expect(row?.status).toBe('failed')
        const child = SessionId(row!.dshSessionId)
        const detail = JSON.parse(row!.rawDetail!)
        expect(await sidecar.activityPage(child, 0)).toHaveLength(2)
        // A stop, failed deletion or unrelated batch is not evidence of permanent removal.
        await projector.discardUnpublished([parent])
        expect(storage.stat).not.toHaveBeenCalled()
        expect(await sidecar.activityPage(child, 0)).toHaveLength(2)
        if (state === 'stored') records.set(child, { meta: detail.projectionHeader, events: [] })
        if (state === 'published') {
          await peer.upsertActivity({ ...row!, status: 'completed' })
          await peer.upsertActivity({ ...row!, status: 'failed' })
        }
        if (state === 'stat failed') storage.stat.mockRejectedValueOnce(new Error('unavailable'))
        if (state === 'invalid')
          await peer.upsertActivity({
            ...row!,
            rawDetail: JSON.stringify({ ...detail, projectionDigest: 'tampered' }),
          })
        if (state === 'changed')
          storage.stat.mockImplementationOnce(async () => {
            await peer.upsertActivity({ ...row!, status: 'completed' })
            return undefined
          })
        peer.purgeDeletedSessions([parent])
        const cleanup = projector.discardUnpublished([parent])
        if (state === 'stat failed') {
          await expect(cleanup).rejects.toThrow('ACP_SUBAGENT_CLEANUP_PENDING')
          expect(await peer.activityPage(child, 0)).toHaveLength(2)
          const reopened = new ExternalSubagentProjector(storage, peer, undefined, () => false)
          await reopened.repairInterrupted()
          await reopened.close()
        } else await cleanup
        const erased = state === 'missing' || state === 'stat failed'
        expect((await peer.activityPage(child, 0)).length === 0).toBe(erased)
        expect(await peer.listProjectedSubagentIds()).toEqual(erased ? [] : [child])
        expect(peer.isSessionDeleted(child)).toBe(false)
        expect(storage.create).not.toHaveBeenCalled()
        expect(storage.open).not.toHaveBeenCalled()
      } finally {
        await projector.close()
        await peer.dispose()
        await sidecar.dispose()
      }
    },
  )

  it.each(['flushing', 'creating'])(
    'distinguishes an unpublished stage from a child being created (%s)',
    async (phase) => {
      using dir = fs.mkdtempDisposableSync(path.join(os.tmpdir(), 'dsh-acp-staged-'))
      const sidecar = createAcpSidecar({ root: dir.path })
      const storage = handleStorage()
      const projector = new ExternalSubagentProjector(storage, sidecar, undefined, () => false)
      const parent = SessionId('parent')
      const started = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const pause = () => {
        started.resolve()
        return release.promise
      }
      const create = storage.create.getMockImplementation()!
      storage.create.mockImplementationOnce(async (header) => {
        await pause()
        return create(header)
      })
      const task = projector.project(observation, {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: parent,
        parentCwd: '/tmp',
        flushParent: async () => {
          if (phase === 'flushing') await pause()
          return true
        },
      })
      try {
        await started.promise
        sidecar.purgeDeletedSessions([parent])
        await projector.discardUnpublished([parent])
        release.resolve()
        expect(await task).toBeUndefined()
        expect(await sidecar.listProjectedSubagentIds()).toHaveLength(phase === 'flushing' ? 0 : 1)
      } finally {
        release.resolve()
        await projector.close()
        await sidecar.dispose()
      }
    },
  )

  it('skips native catalog publication if the child disappears while releasing the write handle', async () => {
    const storage = handleStorage()
    const removed = new Set<string>()
    const create = storage.create.getMockImplementation()!
    storage.create.mockImplementationOnce(async (meta) => {
      const writer = await create(meta)
      return {
        ...writer,
        [Symbol.asyncDispose]: async () => {
          removed.add(meta.id)
        },
      }
    })
    const publish = vi.fn()
    const upsertActivity = vi.fn(async (row) => row as never)
    const projector = new ExternalSubagentProjector(
      storage,
      { isSessionDeleted: (id) => removed.has(id), upsertActivity },
      publish,
    )
    expect(
      await projector.project(observation, {
        profileId: 'claude',
        bindingGeneration: 1,
        rootAcpSessionId: 'root',
        parentDshSessionId: 'parent',
        parentCwd: '/tmp',
        flushParent: async () => true,
      }),
    ).toBeUndefined()
    expect(upsertActivity).toHaveBeenCalledOnce()
    expect(publish).not.toHaveBeenCalled()
  })

  it('migrates authenticated V3 sidecar transactions through the released catalog and publishes discovery after commit', async () => {
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
    let row: Record<string, unknown> | undefined
    const sidecar = {
      isSessionDeleted: () => false,
      upsertActivity: async (value: Record<string, unknown>) => {
        row = value
        return value as never
      },
      listProjectedSubagentActivities: async () => (row === undefined ? [] : ([row] as never)),
    }
    const projector = new ExternalSubagentProjector(handleStorage(records), sidecar)
    const result = await projector.project(observation, {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: async () => true,
    })
    const detail = JSON.parse(row!.rawDetail as string)
    detail.projectionHeader.version = 3
    const original = { header: detail.projectionHeader, events: records.get(result!.childSessionId)!.events }
    const canonical = (value: unknown): string =>
      Array.isArray(value)
        ? `[${value.map(canonical).join(',')}]`
        : value !== null && typeof value === 'object'
          ? `{${Object.entries(value)
              .filter(([, item]) => item !== undefined)
              .sort(([a], [b]) => a.localeCompare(b))
              .map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`)
              .join(',')}}`
          : JSON.stringify(value)
    detail.projectionDigest = createHash('sha256').update(canonical(original)).digest('hex')
    row = { ...row, rawDetail: JSON.stringify(detail) }
    records.delete(result!.childSessionId)
    const publish = vi.fn(async (header: SessionHeader, label: string) => {
      expect(records.get(header.id)?.events).toHaveLength(7)
      expect(header.version).toBe(4)
      expect(label).toBe('Code inspection')
    })
    const order: string[] = []
    const storage = handleStorage(records, order)
    const update = vi.spyOn(sidecar, 'upsertActivity')
    const repair = new ExternalSubagentProjector(storage, sidecar, publish)
    expect(await repair.repairInterrupted()).toEqual({ committed: 1, repaired: 1, conflicted: 0 })
    expect(publish).toHaveBeenCalledOnce()
    update.mockClear()
    storage.open.mockClear()
    order.length = 0
    expect(await repair.repairInterrupted()).toEqual({ committed: 1, repaired: 0, conflicted: 0 })
    expect(storage.stat).toHaveBeenCalledWith('parent')
    expect(storage.open).not.toHaveBeenCalledWith('parent', 'read')
    expect(storage.open).not.toHaveBeenCalledWith(result!.childSessionId, 'write')
    expect(order).not.toContain('child-flush')
    expect(update).not.toHaveBeenCalled()
    expect(publish).toHaveBeenCalledTimes(2)
    detail.projectionDigest = 'tampered'
    row = { ...row, rawDetail: JSON.stringify(detail) }
    expect(await repair.repairInterrupted()).toEqual({ committed: 0, repaired: 0, conflicted: 0 })
  })

  it('keeps the repair payload valid after real Activity redaction and long Agent text', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-projection-'))
    const sidecar = createAcpSidecar({ root })
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
    const persistence = handleStorage(records)
    try {
      const projector = new ExternalSubagentProjector(persistence, sidecar)
      const result = await projector.project(
        {
          ...observation,
          label: 'Inspect token=sk-1234567890abcdefghijklmnop',
          task: { ...observation.task, text: 'T'.repeat(20_000) },
          result: { ...observation.result, text: 'R'.repeat(20_000) },
        },
        {
          profileId: 'claude',
          bindingGeneration: 1,
          rootAcpSessionId: 'root',
          parentDshSessionId: 'parent',
          parentCwd: '/tmp',
          flushParent: async () => true,
        },
      )
      const [stored] = await sidecar.listProjectedSubagentActivities()
      expect(stored?.rawDetail?.length).toBeLessThan(16_384)
      expect(() => JSON.parse(stored!.rawDetail!)).not.toThrow()
      expect(JSON.parse(stored!.rawDetail!)).toMatchObject({ projectionLabel: 'Inspect token=<redacted>' })
      expect(records.get(result!.childSessionId)?.events[0]).toMatchObject({
        data: { label: 'Inspect token=<redacted>' },
      })
      await expect(projector.repairInterrupted()).resolves.toEqual({ committed: 1, repaired: 0, conflicted: 0 })
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })

  it('redacts text before digesting and restores numeric usage after a real sidecar close/reopen', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-projection-reopen-'))
    let sidecar = createAcpSidecar({ root })
    const records = new Map<string, { meta: SessionHeader; events: SessionEvent[] }>()
    records.set('parent', { meta: { id: 'parent', cwd: '/tmp' } as never, events: [] })
    const persistence = handleStorage(records)
    persistence.create.mockRejectedValueOnce(new Error('simulated projection commit failure'))
    const context = {
      profileId: 'claude',
      bindingGeneration: 1,
      rootAcpSessionId: 'root',
      parentDshSessionId: 'parent',
      parentCwd: '/tmp',
      flushParent: async () => true,
    }
    const input = {
      ...observation,
      label: 'Inspect token=label-secret',
      task: { ...observation.task, text: 'Read apiKey=task-secret' },
      result: { ...observation.result, text: 'Bearer result-secret-value' },
      model: { id: 'provider/apiKey=model-secret', source: 'agent-structured-live' as const },
      usage: {
        inputTokens: 17,
        outputTokens: 4,
        cacheReadTokens: 8,
        totalTokens: 21,
        source: 'agent-structured-live' as const,
      },
    }
    try {
      const first = new ExternalSubagentProjector(persistence, sidecar)
      await expect(first.project(input, context)).rejects.toThrow('simulated projection commit failure')
      const [staged] = await sidecar.listProjectedSubagentActivities()
      const stagedDetail = JSON.parse(staged!.rawDetail!) as {
        task: { text: string }
        result: { text: string }
        model: { id: string }
        usage: Record<string, unknown>
        projectionLabel: string
      }
      expect(stagedDetail.task.text).toBe('Read apiKey=<redacted>')
      expect(stagedDetail.result.text).toBe('Bearer <redacted>')
      expect(stagedDetail.projectionLabel).toBe('Inspect token=<redacted>')
      expect(stagedDetail.model.id).toBe('provider/apiKey=<redacted>')
      expect(stagedDetail.usage).toMatchObject({
        inputTokens: 17,
        outputTokens: 4,
        cacheReadTokens: 8,
        totalTokens: 21,
      })

      await sidecar.dispose()
      sidecar = createAcpSidecar({ root })
      const reopened = new ExternalSubagentProjector(persistence, sidecar)
      await expect(reopened.repairInterrupted()).resolves.toEqual({ committed: 1, repaired: 1, conflicted: 0 })
      const [restored] = await sidecar.listProjectedSubagentActivities()
      expect(restored?.status).toBe('completed')
      const child = records.get(restored!.dshSessionId)!
      const assistant = child.events.find((event) => event.type === 'assistant/message')
      expect(assistant?.type === 'assistant/message' ? assistant.data.usage : undefined).toMatchObject({
        inputTokens: 17,
        outputTokens: 4,
      })
      expect(assistant?.type === 'assistant/message' ? assistant.data.message.source : undefined).toMatchObject({
        model: 'provider/apiKey=<redacted>',
      })
      expect(JSON.stringify(child.events)).not.toContain('task-secret')
      expect(JSON.stringify(child.events)).not.toContain('result-secret-value')

      const brokenChildId = 'session-dsh-acp-broken-v5'
      const broken = {
        ...stagedDetail,
        childSessionId: brokenChildId,
        projectionHeader: { ...JSON.parse(staged!.rawDetail!).projectionHeader, id: brokenChildId },
        usage: { ...stagedDetail.usage, inputTokens: '[redacted]' },
      }
      const unsupportedChildId = 'session-dsh-acp-unsupported-header'
      const unsupported = {
        ...broken,
        childSessionId: unsupportedChildId,
        projectionHeader: { ...broken.projectionHeader, id: unsupportedChildId, version: 999 },
      }
      const activity = (dshSessionId: string, detail: unknown) => ({
        dshSessionId,
        ownerDshSessionId: dshSessionId,
        promptAnchorMessageId: EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR,
        activityId: 'external-subagent-record',
        time: 300,
        kind: 'delegated' as const,
        status: 'running' as const,
        presentation: 'test',
        rawDetail: JSON.stringify(detail),
      })
      await sidecar.upsertActivity(activity(brokenChildId, broken))
      await sidecar.upsertActivity(activity(unsupportedChildId, unsupported))
      await expect(reopened.repairInterrupted()).resolves.toEqual({ committed: 1, repaired: 0, conflicted: 1 })
      const afterRepair = await sidecar.listProjectedSubagentActivities()
      expect(afterRepair.find((row) => row.dshSessionId === brokenChildId)?.status).toBe('failed')
      expect(afterRepair.find((row) => row.dshSessionId === unsupportedChildId)?.status).toBe('running')
      expect(JSON.parse(afterRepair.find((row) => row.dshSessionId === brokenChildId)!.rawDetail!)).toMatchObject({
        childSessionId: brokenChildId,
      })
      await expect(reopened.repairInterrupted()).resolves.toEqual({ committed: 1, repaired: 0, conflicted: 0 })
    } finally {
      await sidecar.dispose()
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
