import type { Context } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SessionAlreadyOwnedError } from '@deepseek-ai/dsh-session-persistence'
import { describe, expect, it, vi } from 'vitest'
import { firstTurnOptionsRecord } from '../../../src/domain/session/first-turn-options.ts'
import { repairHiddenAcpSessions } from '../../../src/host/composition/repair-hidden-sessions.ts'

function history() {
  const header = { id: 'acp-history' }
  const record = { header, formatStatus: 'current', eventCount: 3, revision: 'first', location: { kind: 'jsonl' } }
  const events = [
    { seq: 0, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Continue' }] } },
    { seq: 2, type: firstTurnOptionsRecord, ignorable: true, data: { consumed: true } },
  ]
  const reader = {
    header,
    inheritedEventCount: 0,
    read: vi.fn(async () => ({ events, eventState: 'detached' })),
    close: vi.fn(),
  }
  const lease = { close: vi.fn() }
  const prepared = { id: header.id }
  const summary = { sessionId: header.id, blank: false, agentAvailable: false }
  const final = { asOfSeq: 2, values: { sessionListMetadata: { blank: false } } }
  const workspaceRegistry = { archivedSessionIds: [] as string[] }
  let changed: ((event: { key: string }) => void) | undefined
  const ctx = {
    sessionPersistence: {
      stat: vi.fn(async () => record),
      open: vi.fn(async (_id, access) => (access === 'read' ? reader : lease)),
    },
    get: (key: string) => (key === 'workspaceRegistry' ? workspaceRegistry : undefined),
    workspaceRegistry,
    on: (_name: string, fn: NonNullable<typeof changed>) => {
      changed = fn
      return () => {
        changed = undefined
      }
    },
    sessionProjections: { restore: vi.fn(() => ({ snapshot: final })) },
    sessionProjectionCache: {
      cachedSnapshot: vi.fn(() => ({ asOfSeq: -1, values: { sessionListMetadata: { blank: true } } })),
      coldSnapshot: vi.fn(() => final),
    },
    sessions: { get: vi.fn(), prepare: vi.fn(() => prepared) },
    sessionController: {
      list: vi.fn(async () => ({ items: [summary, { sessionId: 'another-agent', blank: false }] })),
    },
    emit: vi.fn(),
    logger: { warn: vi.fn() },
  }
  Object.setPrototypeOf(ctx.sessionPersistence, JsonlSessionPersistence.prototype)
  const sidecar = { listBindings: vi.fn(async () => [{ dshSessionId: header.id }]) }
  const run = (signal = new AbortController().signal) =>
    repairHiddenAcpSessions(ctx as unknown as Context, sidecar as never, signal)
  return {
    ctx,
    sidecar,
    summary,
    final,
    record,
    prepared,
    reader,
    lease,
    run,
    notify: (key: string) => changed?.({ key }),
  }
}

describe('recovering historical ACP sessions hidden by an old blank checkpoint', () => {
  it('publishes only the previously hidden summary after durable write and lease release', async () => {
    const h = history()
    const repair = h.run()
    await vi.waitFor(() => expect(h.ctx.sessionProjectionCache.coldSnapshot).toHaveBeenCalledOnce())
    expect(h.reader.close).toHaveBeenCalledOnce()
    expect(h.lease.close).not.toHaveBeenCalled()
    expect(h.ctx.emit).not.toHaveBeenCalled()
    h.ctx.sessionProjectionCache.cachedSnapshot.mockReturnValue(h.final)
    h.notify(h.record.header.id)
    await repair
    expect(h.lease.close).toHaveBeenCalledOnce()
    expect(h.ctx.emit.mock.calls).toEqual([['api-session/added', h.summary]])
  })

  it('continues to the next repaired session if an announcement listener fails', async () => {
    const h = history()
    const other = { ...h.summary, sessionId: 'second-history' }
    h.sidecar.listBindings.mockResolvedValue([h.summary, other].map(({ sessionId }) => ({ dshSessionId: sessionId })))
    h.ctx.sessionController.list.mockResolvedValue({ items: [h.summary, other] })
    const old = h.ctx.sessionProjectionCache.cachedSnapshot.getMockImplementation()!
    let committed = false
    h.ctx.sessionPersistence.stat.mockImplementation(async () => h.record)
    h.ctx.sessionProjectionCache.cachedSnapshot.mockImplementation(() => (committed ? h.final : old()))
    h.ctx.sessionProjectionCache.coldSnapshot.mockImplementation(() => {
      committed = true
      return h.final
    })
    h.lease.close.mockImplementation(() => {
      committed = false
    })
    h.ctx.emit.mockImplementationOnce(() => {
      throw new AggregateError([new Error('listener unavailable')])
    })
    await h.run()
    expect(h.ctx.emit.mock.calls).toEqual([
      ['api-session/added', h.summary],
      ['api-session/added', other],
    ])
    expect(h.ctx.logger.warn).toHaveBeenCalledOnce()
  })

  it('releases listeners and native ownership if the plugin stops before persistence confirms', async () => {
    const h = history(),
      abort = new AbortController()
    const running = h.run(abort.signal)
    await vi.waitFor(() => expect(h.ctx.sessionProjectionCache.coldSnapshot).toHaveBeenCalledOnce())
    abort.abort()
    await running
    expect(h.lease.close).toHaveBeenCalledOnce()
    expect(h.ctx.emit).not.toHaveBeenCalled()
  })

  it.each(['disabled', 'archived'])(
    'does not publish a stale row when %s as the final list resolves',
    async (change) => {
      const h = history()
      const abort = new AbortController()
      const list = h.ctx.sessionController.list.getMockImplementation()!
      h.ctx.sessionController.list.mockImplementationOnce(async () => {
        const rows = await list()
        if (change === 'disabled') abort.abort()
        else h.ctx.workspaceRegistry.archivedSessionIds.push(h.summary.sessionId)
        return rows
      })
      const running = h.run(abort.signal)
      await vi.waitFor(() => expect(h.ctx.sessionProjectionCache.coldSnapshot).toHaveBeenCalledOnce())
      h.ctx.sessionProjectionCache.cachedSnapshot.mockReturnValue(h.final)
      h.notify(h.record.header.id)
      await running
      expect(h.lease.close).toHaveBeenCalledOnce()
      expect(h.ctx.emit).not.toHaveBeenCalled()
    },
  )

  it('leaves unbound, visible, active and migration-requiring sessions unopened', async () => {
    for (const reason of ['unbound', 'visible', 'active', 'archived', 'old-format', 'foreign-jsonl']) {
      const h = history()
      if (reason === 'unbound') h.sidecar.listBindings.mockResolvedValue([])
      if (reason === 'visible')
        h.ctx.sessionProjectionCache.cachedSnapshot.mockReturnValue({
          asOfSeq: 2,
          values: { sessionListMetadata: { blank: false } },
        })
      if (reason === 'active') h.ctx.sessions.get.mockReturnValue(h.prepared)
      if (reason === 'archived') h.ctx.workspaceRegistry.archivedSessionIds.push(h.record.header.id)
      if (reason === 'old-format') h.record.formatStatus = 'migration-required'
      if (reason === 'foreign-jsonl') Object.setPrototypeOf(h.ctx.sessionPersistence, Object.prototype)
      await h.run()
      expect(h.ctx.sessionPersistence.open).not.toHaveBeenCalled()
      expect(h.ctx.sessionController.list).not.toHaveBeenCalled()
    }
  })

  it('skips foreign or inherited history, concurrent updates, other writers, and failed writes', async () => {
    for (const reason of ['foreign', 'empty', 'inherited', 'still-blank', 'changed', 'busy', 'failed', 'stopped']) {
      const h = history(),
        abort = new AbortController()
      if (reason === 'foreign')
        h.reader.read.mockResolvedValue({
          events: [{ seq: 0, type: 'turn/start', data: { turn: 1 } }],
          eventState: 'detached',
        })
      if (reason === 'still-blank')
        h.ctx.sessionProjections.restore.mockReturnValue({
          snapshot: { asOfSeq: 2, values: { sessionListMetadata: { blank: true } } },
        })
      if (reason === 'empty')
        h.reader.read.mockResolvedValue({
          events: [
            { seq: 0, type: 'turn/start', data: { turn: 1 } },
            { seq: 1, type: firstTurnOptionsRecord, ignorable: true, data: { consumed: true } },
          ],
          eventState: 'detached',
        })
      if (reason === 'inherited') h.reader.inheritedEventCount = 2
      if (reason === 'changed')
        h.ctx.sessionPersistence.stat
          .mockResolvedValueOnce(h.record)
          .mockResolvedValue({ ...h.record, revision: 'new' })
      if (reason === 'busy')
        h.ctx.sessionPersistence.open
          .mockResolvedValueOnce(h.reader)
          .mockRejectedValueOnce(new SessionAlreadyOwnedError(h.record.header.id as never))
      if (reason === 'failed')
        h.ctx.sessionProjectionCache.coldSnapshot.mockImplementation(() => {
          throw new Error('disk full')
        })
      if (reason === 'stopped') h.reader.close.mockImplementation(() => abort.abort())
      await h.run(abort.signal)
      expect(h.ctx.emit).not.toHaveBeenCalled()
      expect(h.reader.close).toHaveBeenCalledOnce()
      expect(h.lease.close).toHaveBeenCalledTimes(reason === 'changed' || reason === 'failed' ? 1 : 0)
      expect(h.ctx.sessionProjectionCache.coldSnapshot).toHaveBeenCalledTimes(reason === 'failed' ? 1 : 0)
    }
  })
})
