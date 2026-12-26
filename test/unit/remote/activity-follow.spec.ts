import { getEventListeners } from 'node:events'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { AcpRemoteServiceDeps } from '../../../src/remote/dependencies.ts'
import { AcpRemoteService } from '../../../src/remote/service.ts'
import type { AcpActivityRecord } from '../../../src/persistence/sidecar.ts'

function row(revisionSeq: number): AcpActivityRecord {
  return {
    dshSessionId: 'session-1',
    ownerDshSessionId: 'session-1',
    promptAnchorMessageId: 'user-1',
    activityId: `activity-${revisionSeq}`,
    activitySeq: revisionSeq,
    revisionSeq,
    time: revisionSeq,
    kind: 'tool',
    status: 'running',
    presentation: `Activity ${revisionSeq}`,
  }
}

const idle = () => new Promise<void>((resolve) => setImmediate(resolve))
const abortListenerCount = (signal: AbortSignal) => getEventListeners(signal, 'abort').length

function createService(source: {
  sessionDeletion?: AcpRemoteServiceDeps['sessionDeletion']
  snapshotPage: () => Promise<readonly AcpActivityRecord[]>
  head: () => Promise<number>
  subscribe: (sessionId: string, filter: unknown, listener: (activity: AcpActivityRecord) => void) => () => void
  ownedSessionReadGate?: (sessionId: string) => boolean | Promise<boolean>
  activityReadStatus?: (
    sessionId: string,
  ) => 'owned' | 'binding-pending' | 'denied' | Promise<'owned' | 'binding-pending' | 'denied'>
}) {
  return new AcpRemoteService(new Context(), {
    registry: { agents: () => new Map(), probeCacheFor: () => undefined },
    ...(source.sessionDeletion && { sessionDeletion: source.sessionDeletion }),
    ownedSessionReadGate: source.ownedSessionReadGate ?? (() => true),
    ...(source.activityReadStatus === undefined ? {} : { activityReadStatus: source.activityReadStatus }),
    activityTimeline: {
      snapshot: async () => [],
      page: async () => {
        throw new Error('opening must not read the revision stream')
      },
      snapshotPage: source.snapshotPage,
      head: source.head,
      subscribe: source.subscribe,
    },
  })
}

describe('ACP activity follow lifecycle', () => {
  it('does not deliver buffered frames or an in-flight page after permanent deletion', async () => {
    const deleted = new AbortController()
    const release = vi.fn()
    const held = Promise.withResolvers<number>()
    const entered = Promise.withResolvers<void>()
    let emit!: (activity: AcpActivityRecord) => void
    const service = createService({
      sessionDeletion: {
        isDeleted: () => deleted.signal.aborted,
        observe: () => ({ signal: deleted.signal, [Symbol.dispose]: release }),
      },
      snapshotPage: async () => [],
      head: vi
        .fn(async () => {
          entered.resolve()
          return held.promise
        })
        .mockResolvedValueOnce(0),
      subscribe: (_id, _filter, listener) => {
        emit = listener
        return () => undefined
      },
    })
    const stream = service.activityFollow('session-1', undefined, new AbortController().signal)[Symbol.asyncIterator]()
    await stream.next()
    emit(row(1))
    emit(row(2))
    expect((await stream.next()).done).toBeFalsy()
    const page = service.activitySnapshot('session-1')
    await entered.promise
    deleted.abort()
    held.resolve(2)
    await expect(page).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect((await stream.next()).done).toBe(true)
    expect(release).toHaveBeenCalledOnce()
    await expect(service.activitySnapshot('session-1')).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
  })

  it('opens a live-only subscription without reading historical revisions', async () => {
    const snapshotPage = vi.fn(async () => [])
    let listener: ((activity: AcpActivityRecord) => void) | undefined
    const service = createService({
      snapshotPage,
      head: async () => 100_000,
      subscribe: (_session, _filter, subscriber) => {
        listener = subscriber
        return () => undefined
      },
    })
    const abort = new AbortController()
    const iterator = service.activityFollow('session-1', { liveOnly: true }, abort.signal)[Symbol.asyncIterator]()
    try {
      await expect(iterator.next()).resolves.toMatchObject({
        value: { type: 'opened', cursor: 100_000, activities: [] },
      })
      expect(snapshotPage).not.toHaveBeenCalled()
      const pending = iterator.next()
      listener?.(row(100_001))
      await expect(pending).resolves.toMatchObject({ value: { type: 'entry', activity: { revisionSeq: 100_001 } } })
    } finally {
      abort.abort()
      await iterator.return?.()
    }
  })

  it('distinguishes an initial binding wait from a confirmed denial', async () => {
    const source = {
      snapshotPage: async () => [],
      head: async () => 0,
      subscribe: () => () => undefined,
      ownedSessionReadGate: () => false,
      activityReadStatus: () => 'binding-pending' as const,
    }
    const service = createService(source)
    const abort = new AbortController()
    const iterator = service.activityFollow('session-1', undefined, abort.signal)[Symbol.asyncIterator]()
    await expect(iterator.next()).rejects.toMatchObject({ code: 'dsh-acp/activity-binding-pending' })
    await expect(service.activityPage('session-1')).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })

    const unauthorized = createService({ ...source, activityReadStatus: () => 'denied' as const })
    const denied = unauthorized
      .activityFollow('foreign', undefined, new AbortController().signal)
      [Symbol.asyncIterator]()
    await expect(denied.next()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
  })

  it('withholds the journal through a temporary ownership-read failure and opens on a confirmed retry', async () => {
    const subscribe = vi.fn(() => () => undefined)
    const status = vi
      .fn<() => Promise<'owned'>>()
      .mockRejectedValueOnce(new Error('binding store unavailable'))
      .mockResolvedValue('owned')
    const service = createService({
      snapshotPage: async () => [],
      head: async () => 0,
      subscribe,
      activityReadStatus: status,
    })
    const controller = new AbortController()
    const open = (id: string) => service.activityFollow(id, undefined, controller.signal)[Symbol.asyncIterator]()
    await expect(open('../invalid').next()).rejects.toMatchObject({ code: 'gateway/bad-request' })
    expect(status).not.toHaveBeenCalled()
    await expect(open('session-1').next()).rejects.toMatchObject({ code: 'dsh-acp/activity-owner-unavailable' })
    expect(subscribe).not.toHaveBeenCalled()
    const retry = open('session-1')
    try {
      await expect(retry.next()).resolves.toMatchObject({ value: { type: 'opened' } })
      expect(subscribe).toHaveBeenCalledTimes(1)
    } finally {
      controller.abort()
      await retry.return?.()
    }
  })

  it('uses one abort listener for a long stream and releases it on iterator return', async () => {
    let listener: ((activity: AcpActivityRecord) => void) | undefined
    let unsubscribed = false
    const service = createService({
      snapshotPage: async () => [],
      head: async () => 0,
      subscribe: (_sessionId, _filter, subscriber) => {
        listener = subscriber
        return () => {
          unsubscribed = true
        }
      },
    })
    const abort = new AbortController()
    const iterator = service.activityFollow('session-1', undefined, abort.signal)[Symbol.asyncIterator]()

    await expect(iterator.next()).resolves.toMatchObject({ value: { type: 'opened', cursor: 0 }, done: false })
    for (let revision = 1; revision <= 100; revision += 1) {
      const next = iterator.next()
      await idle()
      expect(abortListenerCount(abort.signal)).toBe(1)
      listener?.(row(revision))
      await expect(next).resolves.toMatchObject({
        value: { type: 'entry', activity: { revisionSeq: revision } },
        done: false,
      })
    }

    await expect(iterator.return!()).resolves.toMatchObject({ done: true })
    expect(abortListenerCount(abort.signal)).toBe(0)
    expect(unsubscribed).toBe(true)
    abort.abort()
    expect(abortListenerCount(abort.signal)).toBe(0)
  })

  it('wakes a pending read on abort and cleans up its source subscription', async () => {
    let listener: ((activity: AcpActivityRecord) => void) | undefined
    let unsubscribed = false
    const service = createService({
      snapshotPage: async () => [],
      head: async () => 0,
      subscribe: (_sessionId, _filter, subscriber) => {
        listener = subscriber
        return () => {
          unsubscribed = true
        }
      },
    })
    const abort = new AbortController()
    const iterator = service.activityFollow('session-1', undefined, abort.signal)[Symbol.asyncIterator]()

    await iterator.next()
    const pending = iterator.next()
    await idle()
    expect(abortListenerCount(abort.signal)).toBe(1)
    abort.abort()
    await expect(pending).resolves.toMatchObject({ done: true })
    expect(abortListenerCount(abort.signal)).toBe(0)
    expect(unsubscribed).toBe(true)
    listener?.(row(1))
  })

  it('removes its abort listener and subscription when opening fails', async () => {
    let unsubscribed = false
    const failure = new Error('opening head failed')
    const service = createService({
      snapshotPage: async () => [],
      head: async () => {
        throw failure
      },
      subscribe: () => () => {
        unsubscribed = true
      },
    })
    const abort = new AbortController()
    const iterator = service.activityFollow('session-1', undefined, abort.signal)[Symbol.asyncIterator]()

    await expect(iterator.next()).rejects.toBe(failure)
    expect(abortListenerCount(abort.signal)).toBe(0)
    expect(unsubscribed).toBe(true)
  })

  it('cleans up when aborted while the opening head is pending', async () => {
    let resolveHead: ((head: number) => void) | undefined
    let unsubscribed = false
    const service = createService({
      snapshotPage: async () => [],
      head: () =>
        new Promise((resolve) => {
          resolveHead = resolve
        }),
      subscribe: () => () => {
        unsubscribed = true
      },
    })
    const abort = new AbortController()
    const iterator = service.activityFollow('session-1', undefined, abort.signal)[Symbol.asyncIterator]()
    const opening = iterator.next()
    await idle()
    expect(abortListenerCount(abort.signal)).toBe(1)

    abort.abort()
    resolveHead?.(0)
    await expect(opening).resolves.toMatchObject({ done: true })
    expect(abortListenerCount(abort.signal)).toBe(0)
    expect(unsubscribed).toBe(true)
  })

  it('cleans up when aborted while an opening page is pending', async () => {
    let resolvePage: ((page: readonly AcpActivityRecord[]) => void) | undefined
    let unsubscribed = false
    const service = createService({
      snapshotPage: () =>
        new Promise((resolve) => {
          resolvePage = resolve
        }),
      head: async () => 1,
      subscribe: () => () => {
        unsubscribed = true
      },
    })
    const abort = new AbortController()
    const iterator = service.activityFollow('session-1', undefined, abort.signal)[Symbol.asyncIterator]()
    const opening = iterator.next()
    await idle()
    expect(abortListenerCount(abort.signal)).toBe(1)

    abort.abort()
    resolvePage?.([row(1)])
    await expect(opening).resolves.toMatchObject({ done: true })
    expect(abortListenerCount(abort.signal)).toBe(0)
    expect(unsubscribed).toBe(true)
  })

  it('uses the ordered revision high-water mark to ignore a duplicate without skipping the next row', async () => {
    let listener: ((activity: AcpActivityRecord) => void) | undefined
    const service = createService({
      snapshotPage: async () => [],
      head: async () => 0,
      subscribe: (_sessionId, _filter, subscriber) => {
        listener = subscriber
        return () => undefined
      },
    })
    const abort = new AbortController()
    const iterator = service.activityFollow('session-1', undefined, abort.signal)[Symbol.asyncIterator]()
    await iterator.next()

    const first = iterator.next()
    listener?.(row(1))
    await expect(first).resolves.toMatchObject({ value: { type: 'entry', activity: { revisionSeq: 1 } }, done: false })
    const next = iterator.next()
    listener?.(row(1))
    listener?.(row(2))
    await expect(next).resolves.toMatchObject({ value: { type: 'entry', activity: { revisionSeq: 2 } }, done: false })

    await iterator.return!()
  })
})
