import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { registerHooks } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId, SessionLogOffset, type SessionHeader } from '@deepseek-ai/dsh-session'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionAlreadyOwnedError, SessionPersistenceCorruptionError } from '@deepseek-ai/dsh-session-persistence'
import * as JsonlPersistence from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SessionProjectionCache from '@deepseek-ai/dsh-session-projection-cache'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import SessionStore, { Session, appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import Storage from '@deepseek-ai/dsh-storage'
import * as storageDomain from '@deepseek-ai/dsh-storage-domain'
import * as storageJson from '@deepseek-ai/dsh-storage-json'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { firstTurnOptionsRecord } from '../../../src/domain/session/first-turn-options.ts'
import { repairHiddenAcpSessions } from '../../../src/host/composition/repair-hidden-sessions.ts'
import { AcpSessionFacts } from '../../../src/host/composition/session-facts.ts'

class HistoryQuery extends SessionQueryEngine {
  override async searchSessions(): Promise<never> {
    throw new Error('Unexpected search')
  }
  override async searchEvents(): Promise<never> {
    throw new Error('Unexpected search')
  }
}

const roots: string[] = []
const contexts: Context[] = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true })
})

async function mount(root: string, compression: JsonlPersistence.JsonlCompression = 'none') {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Storage)
  await ctx.plugin(storageJson, { root })
  await ctx.plugin(storageDomain, { backend: 'json' })
  await ctx.plugin(SessionStore)
  await ctx.plugin(JsonlPersistence, { root: join(root, 'sessions'), compression })
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(HistoryQuery)
  await ctx.plugin(AcpSessionFacts)
  await ctx.plugin(SessionProjectionCache, { writeEveryEvents: 100, writeIntervalMs: 60_000 })
  return ctx
}

function metadata(ctx: Context, header: SessionHeader) {
  return ctx.sessionProjections.getProjectionsFromCache(header, ['sessionListMetadata'])
}

const id = SessionId('acp-history')
type Scenario = 'complete' | 'interrupted' | 'foreign' | 'empty' | 'inherited' | 'visible'

async function storeHistory(ctx: Context, root: string, id: SessionId, scenario: Scenario) {
  const data = await ctx.sessionData.create(id, { cwd: root })
  const session = Session.fromData(data, { mode: 'create' })
  try {
    await data.flush()
    await ctx.sessionProjectionCache.write(session)
    session.append('turn/start', { turn: 1 })
    session.append(
      'user/message',
      createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: scenario === 'empty' ? '   ' : 'Continue' }],
      }),
      { surfaceOp: 'append' },
    )
    if (scenario !== 'foreign')
      appendPluginRecord(session, firstTurnOptionsRecord, {
        provider: 'acp-demo',
        generation: 'g1',
        choices: [],
        consumed: true,
      })
    if (scenario !== 'interrupted') session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    await data.flush()
    if (scenario === 'visible') await ctx.sessionProjectionCache.write(session)
    return session
  } finally {
    await data.close()
  }
}

async function history(scenario: Scenario = 'complete', compression: JsonlPersistence.JsonlCompression = 'none') {
  const root = await mkdtemp(join(tmpdir(), 'acp-repair-'))
  roots.push(root)
  const ctx = await mount(root, compression)
  const session = await storeHistory(ctx, root, id, scenario)
  const record = (await ctx.sessionPersistence.stat(id))!
  const file = record.location!.path
  const archivedSessionIds: SessionId[] = []
  const bound = [id]
  const listed = async () => ({
    items: (await ctx.sessionQuery.listSessions()).map(({ header }) => ({
      sessionId: header.id,
      blank: metadata(ctx, header)?.values.sessionListMetadata?.blank ?? false,
    })),
  })
  const list = vi.fn(listed)
  ctx.provide('workspaceRegistry', { archivedSessionIds } as never)
  ctx.provide('sessionController', { list } as never)
  const added = vi.fn()
  ctx.on('api-session/added', added)
  const listBindings = vi.fn(async () => bound.map((dshSessionId) => ({ dshSessionId, binding: {} as never })))
  const run = (signal = new AbortController().signal) => repairHiddenAcpSessions(ctx, { listBindings }, signal)
  const write = vi.spyOn(ctx.sessionProjectionCache, 'write')
  const warn = vi.spyOn(ctx.logger, 'warn').mockImplementation(() => {})
  return {
    root,
    ctx,
    session,
    record,
    file,
    archivedSessionIds,
    bound,
    listBindings,
    list,
    listed,
    added,
    run,
    write,
    warn,
  }
}

describe('recovering historical ACP sessions hidden by an old blank checkpoint', () => {
  it('intersects bindings with each native listing and picks up a restored JSONL without probing deleted IDs', async () => {
    const h = await history('visible')
    const missing = Array.from({ length: 906 }, (_, i) => SessionId('missing-' + i))
    h.bound.push(...missing)
    const stat = vi.spyOn(h.ctx.sessionPersistence, 'stat')
    const list = vi.spyOn(h.ctx.sessionPersistence, 'list')
    await h.run()
    await h.run()
    expect(list).toHaveBeenCalledTimes(2)
    expect(stat).not.toHaveBeenCalled()
    expect(h.warn).not.toHaveBeenCalled()

    const restored = missing.at(-1)!
    await storeHistory(h.ctx, h.root, restored, 'complete')
    stat.mockClear()
    await h.run()
    expect(h.added.mock.calls).toEqual([[{ sessionId: restored, blank: false }]])
    expect(new Set(stat.mock.calls.map(([id]) => id))).toEqual(new Set([restored]))
  })

  it('falls back to targeted checks on listing failure, grouping diagnostics without leaking paths or IDs', async () => {
    const h = await history()
    const denied = Object.assign(new Error('token /private/path'), { code: 'EACCES' })
    h.bound.unshift(SessionId('sensitive-one'), SessionId('sensitive-two'), SessionId('sensitive-three'))
    vi.spyOn(h.ctx.sessionPersistence, 'list').mockRejectedValueOnce(denied)
    vi.spyOn(h.ctx.sessionPersistence, 'stat')
      .mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(denied)
      .mockRejectedValueOnce(new SessionPersistenceCorruptionError('/private/path', {}))
    await h.run()
    expect(h.added).toHaveBeenCalledOnce()
    expect(h.warn).toHaveBeenCalledTimes(3)
    const logs = h.warn.mock.calls.flat().join(' ')
    expect(logs).toMatch(/list.*EACCES/)
    expect(logs).toMatch(/stat.*EACCES/)
    expect(logs).toMatch(/stat.*corrupt/)
    expect(logs).toMatch(/session=[0-9a-f]{16}/)
    expect(logs).not.toMatch(/sensitive|token|private/)
  })

  it.each(['stat', 'read', 'lease-stat', 'announce'] as const)(
    'finishes on cancellation during an uncooperative %s',
    async (stage) => {
      const h = await history()
      const abort = new AbortController()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const pause = async <T>(value: T) => {
        entered.resolve()
        await release.promise
        return value
      }
      if (stage === 'stat') vi.spyOn(h.ctx.sessionPersistence, 'stat').mockImplementationOnce(() => pause(h.record))
      if (stage === 'lease-stat') {
        vi.spyOn(h.ctx.sessionPersistence, 'stat')
          .mockResolvedValueOnce(h.record)
          .mockResolvedValueOnce(h.record)
          .mockImplementationOnce(() => pause(h.record))
      }
      if (stage === 'read') {
        const data = await h.ctx.sessionData.open(id, { mode: 'read' })
        vi.spyOn(h.ctx.sessionData, 'open').mockImplementationOnce(() => pause(data))
      }
      if (stage === 'announce') h.list.mockImplementationOnce(async () => pause(await h.listed()))
      const running = h.run(abort.signal)
      await entered.promise
      try {
        if (stage === 'lease-stat')
          await expect(h.ctx.sessionPersistence.open(id, 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
        abort.abort()
        await running
      } finally {
        release.resolve()
      }
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(h.write).toHaveBeenCalledTimes(stage === 'announce' ? 1 : 0)
      expect(h.warn).not.toHaveBeenCalled()
      expect(h.added).not.toHaveBeenCalled()
      await (await h.ctx.sessionPersistence.open(id, 'write')).close()
    },
  )

  it('skips the binding scan if cancelled while resolving the JSONL provider', async () => {
    const h = await history()
    const abort = new AbortController()
    const running = h.run(abort.signal)
    abort.abort()
    await running
    expect(h.listBindings).not.toHaveBeenCalled()
  })

  it('skips missing optional JSONL support but reports other resolution failures', async () => {
    const h = await history()
    const failure = new Error('Provider resolution failed')
    let missing = true
    const hooks = registerHooks({
      resolve(specifier, context, next) {
        if (specifier !== '@deepseek-ai/dsh-session-persistence-jsonl') return next(specifier, context)
        if (missing) return next('@deepseek-ai/dsh-missing-jsonl-fixture', context)
        throw failure
      },
    })
    try {
      await h.run()
      missing = false
      await expect(h.run()).rejects.toBe(failure)
      expect(h.listBindings).not.toHaveBeenCalled()
    } finally {
      hooks.deregister()
    }
  })

  it.each([
    ['complete', 'none'],
    ['interrupted', 'none'],
    ['complete', 'zstd'],
    ['interrupted', 'zstd'],
  ] as const)(
    'restores a %s conversation (%s) across a cache restart without changing the JSONL or projecting synthetic events',
    async (scenario, compression) => {
      const h = await history(scenario, compression)
      const before = await readFile(h.file)
      expect(metadata(h.ctx, h.session.header)?.values.sessionListMetadata?.blank).toBe(true)
      const opened = await h.ctx.sessionData.open(id, { mode: 'read' })
      expect(opened.persistedEventCount).toBe(h.session.seq)
      expect(opened.seq).toBe(h.session.seq + (scenario === 'interrupted' ? 1 : 0))
      await h.run()
      expect(h.warn).not.toHaveBeenCalled()
      expect(h.write).toHaveBeenCalledOnce()
      expect(h.added.mock.calls).toEqual([[{ sessionId: id, blank: false }]])
      const physical = h.write.mock.calls[0]![0]
      expect(physical.readonlyView().seq).toBe(h.session.seq)
      expect(await physical.readEvents()).toEqual(await h.session.readEvents())
      expect(physical.deriveMessages()).toEqual(h.session.deriveMessages())
      expect(() => physical.append('turn/start', { turn: 2 })).toThrow(/read-only/)
      await h.ctx.fiber.dispose()
      const cold = await mount(h.root, compression)
      expect(metadata(cold, h.session.header)).toMatchObject({
        meta: { sessionListMetadata: { seq: h.session.seq - 1 } },
        values: { sessionListMetadata: { blank: false } },
      })
      expect(cold.sessionProjectionCache.checkpointRowsForHeader(h.session.header)?.acpExecution).toMatchObject({
        seq: h.session.seq - 1,
        val: { turnOpen: scenario === 'interrupted' },
      })
      expect(await readFile(h.file)).toEqual(before)
      expect(await cold.sessionPersistence.stat(id)).toEqual(h.record)
    },
  )

  it.each([false, true])(
    'holds the lease until cache writes settle, including on disposal (cancelled=%s)',
    async (cancelled) => {
      const h = await history()
      const abort = new AbortController()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      h.write.mockImplementationOnce(async (session) => {
        entered.resolve()
        await release.promise
        await SessionProjectionCache.prototype.write.call(h.ctx.sessionProjectionCache, session)
      })
      const running = h.run(abort.signal)
      await entered.promise
      if (cancelled) abort.abort()
      try {
        await expect(h.ctx.sessionPersistence.open(id, 'write')).rejects.toBeInstanceOf(SessionAlreadyOwnedError)
        expect(h.added).not.toHaveBeenCalled()
      } finally {
        release.resolve()
        await running
      }
      expect(h.warn).not.toHaveBeenCalled()
      expect(h.added).toHaveBeenCalledTimes(cancelled ? 0 : 1)
      await (await h.ctx.sessionPersistence.open(id, 'write')).close()
    },
  )

  it('continues to the next summary after an announcement listener fails and excludes unrelated history', async () => {
    const h = await history()
    const other = SessionId('second-history')
    await storeHistory(h.ctx, h.root, other, 'complete')
    await storeHistory(h.ctx, h.root, SessionId('another-agent'), 'visible')
    h.bound.push(other)
    h.added.mockImplementationOnce(() => {
      throw new Error('listener unavailable')
    })
    await h.run()
    expect(h.added.mock.calls.map(([summary]) => summary.sessionId).sort()).toEqual([id, other])
    expect(h.warn).toHaveBeenCalledOnce()
  })

  it.each(['disabled', 'archived'])(
    'does not publish a stale row when %s as the final list resolves',
    async (change) => {
      const h = await history()
      const abort = new AbortController()
      h.list.mockImplementationOnce(async () => {
        const rows = await h.listed()
        if (change === 'disabled') abort.abort()
        else h.archivedSessionIds.push(id)
        return rows
      })
      await h.run(abort.signal)
      expect(h.list).toHaveBeenCalledOnce()
      expect(h.added).not.toHaveBeenCalled()
    },
  )

  it.each(['unbound', 'visible', 'active', 'archived', 'old-format', 'foreign-jsonl'] as const)(
    'does not open a %s record',
    async (reason) => {
      const h = await history(reason === 'visible' ? 'visible' : 'complete')
      const open = vi.spyOn(h.ctx.sessionPersistence, 'open')
      if (reason === 'unbound') h.bound.length = 0
      if (reason === 'active') vi.spyOn(h.ctx.sessions, 'get').mockReturnValue(h.session)
      if (reason === 'archived') h.archivedSessionIds.push(id)
      if (reason === 'old-format')
        vi.spyOn(h.ctx.sessionPersistence, 'stat').mockResolvedValue({
          ...h.record,
          formatStatus: 'migration-required',
        })
      if (reason === 'foreign-jsonl') {
        const other = new Context()
        contexts.push(other)
        other.provide('sessionPersistence', { stat: vi.fn(async () => h.record), open } as never)
        other.provide('workspaceRegistry', { archivedSessionIds: [] } as never)
        other.provide('sessionProjections', h.ctx.sessionProjections)
        other.provide('sessionProjectionCache', h.ctx.sessionProjectionCache)
        await repairHiddenAcpSessions(other, { listBindings: h.listBindings }, new AbortController().signal)
        expect(h.listBindings).not.toHaveBeenCalled()
      } else await h.run()
      expect(open).not.toHaveBeenCalled()
      expect(h.list).not.toHaveBeenCalled()
    },
  )

  it.each(['foreign', 'empty', 'inherited', 'changed', 'busy', 'failed', 'stopped', 'stale', 'still-blank'] as const)(
    'skips unsafe or unconfirmed updates (%s)',
    async (reason) => {
      const h = await history(reason === 'foreign' || reason === 'empty' ? reason : 'complete')
      const abort = new AbortController()
      const before = await readFile(h.file)
      if (reason === 'inherited') {
        const data = await h.ctx.sessionData.open(id, { mode: 'read' })
        vi.spyOn(data, 'inheritedEventCount', 'get').mockReturnValue(SessionLogOffset(data.seq))
        vi.spyOn(h.ctx.sessionData, 'open').mockResolvedValue(data)
      }
      if (reason === 'changed')
        vi.spyOn(h.ctx.sessionPersistence, 'stat')
          .mockResolvedValueOnce(h.record)
          .mockResolvedValue({ ...h.record, revision: 'new' as never })
      const lease = reason === 'busy' ? await h.ctx.sessionPersistence.open(id, 'write') : undefined
      if (reason === 'failed') h.write.mockRejectedValueOnce(new Error('disk full'))
      if (reason === 'stopped') abort.abort()
      if (reason === 'stale' || reason === 'still-blank') {
        const snapshot = h.ctx.sessionProjections.getProjections(h.session, ['sessionListMetadata'])
        vi.spyOn(h.ctx.sessionProjections, 'getProjections').mockReturnValue({
          ...snapshot,
          ...(reason === 'stale'
            ? { meta: { sessionListMetadata: { ...snapshot.meta.sessionListMetadata!, error: true } } }
            : { values: { sessionListMetadata: { blank: true, lastPromptAt: null } } }),
        })
      }
      try {
        await h.run(abort.signal)
      } finally {
        await lease?.close()
      }
      if (reason === 'stopped') expect(h.listBindings).not.toHaveBeenCalled()
      expect(h.write).toHaveBeenCalledTimes(reason === 'failed' ? 1 : 0)
      expect(h.added).not.toHaveBeenCalled()
      expect(await readFile(h.file)).toEqual(before)
      await (await h.ctx.sessionPersistence.open(id, 'write')).close()
    },
  )
})
