import { afterEach, describe, expect, it, vi } from 'vitest'
import { activityStreamFactory } from '../../support/activity-stream.ts'
import { AcpActivityJournalHub } from '../../../src/client/data/activity-journal.ts'
import type { AcpActivityView } from '../../../src/contract/remote.ts'

/** Animation and timeout advance separately, so early background dispatch is observable. */
function browserFrames(hidden = false) {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const callbacks = new Map<number, FrameRequestCallback>()
  let sequence = 0
  const request = (callback: FrameRequestCallback) => {
    callbacks.set(++sequence, callback)
    return sequence
  }
  const cancel = (token: number) => callbacks.delete(token)
  const document = Object.assign(new EventTarget(), { hidden, visibilityState: hidden ? 'hidden' : 'visible' })
  vi.stubGlobal('document', document)
  vi.stubGlobal('window', {
    document,
    requestAnimationFrame: request,
    cancelAnimationFrame: cancel,
    setTimeout,
    clearTimeout,
  })
  vi.stubGlobal('requestAnimationFrame', request)
  vi.stubGlobal('cancelAnimationFrame', cancel)
  return async () => {
    const previous = [...callbacks.values()]
    callbacks.clear()
    for (const callback of previous) callback(performance.now())
    await vi.advanceTimersByTimeAsync(0)
  }
}

const settled = () => new Promise<void>((resolve) => setImmediate(resolve))
const leases: Array<{ release(): void }> = []
afterEach(() => {
  for (const lease of leases.splice(0)) lease.release()
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

function row(owner: string, anchor: string, revision = 1): AcpActivityView {
  return {
    dshSessionId: 'view',
    ownerDshSessionId: owner,
    promptAnchorMessageId: anchor,
    activityId: `${owner}:${anchor}`,
    activitySeq: 1,
    revisionSeq: revision,
    time: revision,
    kind: 'tool',
    status: revision === 1 ? 'running' : 'completed',
    presentation: anchor,
  }
}

function windows() {
  const calls: Array<{ owner: string; anchors: readonly string[] }> = []
  const unblock = Promise.withResolvers<'ready' | 'failed'>()
  const live = Promise.withResolvers<AcpActivityView>()
  async function read(owner: string, anchors: readonly string[]) {
    calls.push({ owner, anchors })
    if (owner === 'parent' && anchors.includes('hot') && (await unblock.promise) === 'failed') {
      throw new Error('visible window unavailable')
    }
    return anchors.map((anchor) => ({
      promptAnchorMessageId: anchor,
      activities: [row(owner, anchor)],
      nextActivitySeq: null,
    }))
  }
  const remote = {
    async *activityFollow(_session: string, _request: unknown, signal: AbortSignal) {
      const closed = new Promise<undefined>((resolve) =>
        signal.addEventListener('abort', () => resolve(undefined), { once: true }),
      )
      yield { type: 'opened', head: 1, cursor: 1, activities: [] }
      const activity = await Promise.race([live.promise, closed])
      if (activity) yield { type: 'entry', activity }
      await closed
    },
    async activityCurrentPage(
      _id: string,
      { ownerDshSessionId, promptAnchorMessageId }: { ownerDshSessionId: string; promptAnchorMessageId: string },
    ) {
      const [page] = await read(ownerDshSessionId, [promptAnchorMessageId])
      return { ok: true, value: { sessionId: 'view', head: 1, ...page } }
    },
    async activityCurrentWindows(
      _id: string,
      { ownerDshSessionId, promptAnchorMessageIds }: { ownerDshSessionId: string; promptAnchorMessageIds: string[] },
    ) {
      return {
        ok: true,
        value: { sessionId: 'view', head: 1, windows: await read(ownerDshSessionId, promptAnchorMessageIds) },
      }
    },
  }
  const hub = new AcpActivityJournalHub(remote as never, activityStreamFactory() as never)
  function acquire(owner: string, anchor: string, prioritize?: () => boolean) {
    const lease = hub.acquire('view', owner, anchor, () => {}, prioritize)
    leases.push(lease)
    return lease
  }
  return { acquire, calls, unblock, live }
}

describe('visible activity window priority', () => {
  it('serves a window once if either consumer needs it and keeps older pages behind a paint opportunity', async () => {
    const paint = browserFrames()
    const f = windows()
    const cold = f.acquire('parent', 'cold', () => false)
    const shared = f.acquire('parent', 'hot', () => false)
    const hot = f.acquire('parent', 'hot', () => true)
    const other = f.acquire('branch', 'hot', () => false)
    await settled()
    expect(f.calls).toEqual([{ owner: 'parent', anchors: ['hot'] }])
    f.live.resolve(row('parent', 'cold', 2))
    f.unblock.resolve('ready')
    await settled()
    expect(shared.ready() && hot.ready()).toBe(true)
    expect(cold.snapshot()).toMatchObject([{ revisionSeq: 2, status: 'completed' }])
    expect(other.ready()).toBe(false)
    expect(f.calls).toHaveLength(1)
    await paint()
    await paint()
    await settled()
    expect(cold.ready() && other.ready()).toBe(true)
    expect(cold.snapshot()).toMatchObject([{ revisionSeq: 2, status: 'completed' }])
    expect(other.snapshot()).toMatchObject([{ ownerDshSessionId: 'branch', activityId: 'branch:hot' }])
    expect(f.calls.filter(({ owner, anchors }) => owner === 'parent' && anchors.includes('hot'))).toHaveLength(1)
  })

  it.each(['reject', 'release'] as const)(
    'still loads background windows when the visible request ends by %s',
    async (action) => {
      const paint = browserFrames()
      const f = windows()
      const hot = f.acquire('parent', 'hot', () => true)
      const cold = f.acquire('parent', 'cold', () => false)
      await settled()
      expect(f.calls).toEqual([{ owner: 'parent', anchors: ['hot'] }])
      if (action === 'release') hot.release()
      else f.unblock.resolve('failed')
      await settled()
      await paint()
      await paint()
      await vi.advanceTimersByTimeAsync(60_000)
      await settled()
      expect(cold.ready()).toBe(true)
      if (action === 'reject') expect(hot.error()).toBeInstanceOf(Error)
      else {
        f.unblock.resolve('ready')
        await settled()
        expect(hot.snapshot()).toEqual([])
      }
    },
  )

  it('continues a background read if the visible read never answers', async () => {
    browserFrames()
    const f = windows()
    const hot = f.acquire('parent', 'hot', () => true)
    const cold = f.acquire('parent', 'cold', () => false)
    await settled()
    expect(f.calls).toEqual([{ owner: 'parent', anchors: ['hot'] }])
    await vi.advanceTimersByTimeAsync(60_000)
    await settled()
    expect(hot.ready()).toBe(false)
    expect(cold.ready()).toBe(true)
    f.unblock.resolve('ready')
    await settled()
    expect(hot.ready()).toBe(true)
  })

  it.each([false, true])('makes progress when the browser supplies no animation frames (hidden=%s)', async (hidden) => {
    browserFrames(hidden)
    const f = windows()
    const hot = f.acquire('parent', 'hot', () => true)
    const cold = f.acquire('parent', 'cold', () => false)
    f.unblock.resolve('ready')
    await settled()
    await vi.advanceTimersByTimeAsync(60_000)
    await settled()
    expect(hot.ready() && cold.ready()).toBe(true)
    expect(cold.snapshot()).toMatchObject([{ activityId: 'parent:cold' }])
  })

  it('retains a shared priority predicate until its last consumer releases', async () => {
    const paint = browserFrames()
    const f = windows()
    const cold = f.acquire('parent', 'cold', () => false)
    const priority = () => true
    const first = f.acquire('parent', 'hot', priority)
    const remaining = f.acquire('parent', 'hot', priority)
    first.release()
    await settled()
    expect(f.calls).toEqual([{ owner: 'parent', anchors: ['hot'] }])
    f.unblock.resolve('ready')
    await settled()
    await paint()
    await paint()
    expect(remaining.ready() && cold.ready()).toBe(true)
  })

  it('ignores a released priority consumer and preserves ordinary batching when every survivor has no hint', async () => {
    browserFrames()
    const f = windows()
    const old = f.acquire('parent', 'old')
    const shared = f.acquire('parent', 'hot')
    const removed = f.acquire('parent', 'hot', () => true)
    const unmounted = f.acquire('parent', 'gone', () => true)
    removed.release()
    unmounted.release()
    f.unblock.resolve('ready')
    await settled()
    expect(f.calls).toEqual([{ owner: 'parent', anchors: ['old', 'hot'] }])
    expect(old.ready() && shared.ready()).toBe(true)
  })
})
