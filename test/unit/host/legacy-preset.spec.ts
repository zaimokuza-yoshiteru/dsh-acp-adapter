import { Context } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { createRequire } from 'node:module'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { hasLegacyPresetSession, installLegacyPreset } from '../../../src/host/composition/legacy-preset.ts'

const legacy = 'acp-adapter'
const standard = 'standard'
const selected = (agentPreset: string) => ({ type: 'agent-preset/selected', data: { agentPreset } })
const turn = { type: 'turn/start', data: { turn: 1 } }

function history(options: {
  initial?: string | null
  events?: Array<{ type: string; data: unknown }>
  inherited?: number
  cached?: { preset: string | null; seq: number; selectable?: boolean; selectionSeq?: number; error?: boolean }
  live?: string
  migration?: boolean
  jsonl?: boolean
  sqlite?: boolean
  bound?: boolean
  fresh?: boolean
  unknownEventCount?: boolean
}) {
  const header = {
    id: 'history',
    ...(options.initial !== null && { agentPreset: options.initial ?? standard }),
    isSeeded: !!options.inherited,
  }
  const events = (options.events ?? []).map((event, seq) => ({ ...event, seq }))
  const read = vi.fn(async (offset: number, length: number) => ({ events: events.slice(offset, offset + length) }))
  const close = vi.fn()
  const open = vi.fn(async () => ({
    header,
    read,
    inheritedEventCount: options.inherited ?? 0,
    [Symbol.asyncDispose]: close,
  }))
  const list = vi.fn(async () =>
    options.fresh
      ? []
      : [
          {
            header,
            eventCount: options.unknownEventCount ? undefined : events.length,
            formatStatus: options.migration
              ? 'migration-required'
              : options.jsonl || options.sqlite
                ? 'current'
                : undefined,
            ...(options.jsonl && { location: { kind: 'jsonl' } }),
          },
        ],
  )
  const ctx = {
    sessionPersistence: { list, open },
    sessions: { list: () => (options.live ? [header] : []), get: () => (options.live ? header : undefined) },
    agentPresets: { presetForSession: () => options.live },
    sessionProjections: {
      getProjectionsFromCache: () => {
        const row = options.cached
        if (!row) return
        const selectionSeq = row.selectionSeq ?? row.seq
        return {
          asOfSeq: Math.min(row.seq, selectionSeq),
          values: { agentPreset: row.preset, agentPresetSelectable: row.selectable },
          meta: {
            agentPreset: { seq: row.seq, registered: true, error: row.error ?? false },
            agentPresetSelectable: { seq: selectionSeq, registered: true, error: false },
          },
        }
      },
    },
  }
  return {
    run: (onExtendedScan?: () => void) =>
      hasLegacyPresetSession(ctx as unknown as Context, new AbortController().signal, onExtendedScan, {
        readLatestBinding: async (id) => (options.bound && id === header.id ? { status: 'outdated' } : undefined),
      }),
    open,
    read,
    close,
    list,
  }
}

describe('retired preset history detection', () => {
  it.each([
    { initial: legacy, events: [selected(standard), turn], expected: false },
    { initial: null, events: [turn, selected(legacy), turn], expected: true },
    { initial: null, events: [turn, selected(legacy), selected(standard), turn], expected: false },
    { initial: null, events: [turn, turn], expected: false },
    {
      initial: null,
      events: [turn, selected(legacy), turn],
      cached: { preset: null, seq: 0, selectable: true },
      expected: true,
    },
    {
      events: [selected(standard), selected(legacy), turn],
      cached: { preset: standard, seq: 0, selectionSeq: 2, selectable: false },
      expected: true,
    },
    {
      events: [selected(legacy), turn, selected(standard)],
      inherited: 2,
      cached: { preset: legacy, seq: 1, selectable: false },
      expected: false,
    },
    {
      events: [selected(legacy), turn],
      cached: { preset: standard, seq: 0 },
      expected: true,
    },
    {
      events: [selected(legacy), turn],
      cached: { preset: standard, seq: 1, error: true },
      expected: true,
    },
    { events: [selected(legacy), selected(standard), turn], expected: false },
    { events: [selected(legacy), turn], expected: true },
    { events: [selected(legacy), selected(standard)], expected: false },
    { events: [selected(legacy)], expected: true },
    { events: [selected(legacy), turn, selected(standard)], inherited: 2, expected: false },
    { events: [selected(standard), turn, selected(legacy)], inherited: 2, expected: true },
    {
      events: [selected(legacy), selected(standard)],
      cached: { preset: legacy, seq: 0, selectable: true },
      expected: false,
    },
  ])(
    'uses the final effective selection in the blank or forked session ($initial, $expected, $inherited)',
    async ({ expected, ...options }) => {
      const source = history(options)
      expect(await source.run()).toBe(expected)
      expect(source.close).toHaveBeenCalledOnce()
    },
  )

  it.each([
    { fresh: true, expected: false },
    { initial: null, events: [turn], cached: { preset: null, seq: 0 }, expected: false },
    {
      initial: null,
      events: [turn, selected(legacy)],
      cached: { preset: legacy, seq: 1, selectionSeq: 0 },
      expected: true,
    },
    { initial: legacy, expected: true },
    { initial: legacy, live: standard, events: [turn], expected: false },
    { live: legacy, expected: true },
    { events: [selected(legacy)], cached: { preset: legacy, seq: 0, selectable: true }, expected: true },
    {
      events: [selected(standard), turn, turn],
      cached: { preset: standard, seq: 1, selectable: false },
      expected: false,
    },
    { migration: true, events: [turn], expected: true },
    { jsonl: true, events: [turn], expected: true },
    { sqlite: true, initial: legacy, events: [turn], expected: true },
    { sqlite: true, bound: true, events: [turn], expected: true },
    { sqlite: true, bound: true, events: [turn], cached: { preset: standard, seq: 0 }, expected: false },
    { sqlite: true, events: [selected(legacy), turn], cached: { preset: legacy, seq: 0 }, expected: true },
  ])('avoids opening exact, locked, or migration-owned history ($expected)', async ({ expected, ...options }) => {
    const source = history(options)
    expect(await source.run()).toBe(expected)
    expect(source.open).not.toHaveBeenCalled()
  })

  it('releases startup for long cold histories and still resolves their actual preset', async () => {
    const source = history({ initial: null, events: [...Array(50000).fill(turn), selected(legacy), turn] })
    const slow = vi.fn()
    expect(await source.run(slow)).toBe(true)
    expect(slow).toHaveBeenCalledOnce()
    expect(source.read.mock.calls[0]?.slice(0, 2)).toEqual([0, 16])
    expect(source.read.mock.calls.slice(1).every(([, limit]) => limit <= 256)).toBe(true)
    expect(source.read.mock.calls.length).toBeLessThan(200)
    expect(source.close).toHaveBeenCalledOnce()
  })

  it('settles a short native history before exposing any legacy option when the event count is unknown', async () => {
    const source = history({ initial: legacy, events: [selected(standard)], unknownEventCount: true })
    const slow = vi.fn()
    expect(await source.run(slow)).toBe(false)
    expect(slow).not.toHaveBeenCalled()
  })

  it.each([standard, legacy])(
    'reads a cold native JSONL session with final mode %s without modifying its file',
    async (target) => {
      const root = await mkdtemp(join(tmpdir(), 'acp-legacy-preset-'))
      const implementation = new Context()
      try {
        const store = new JsonlSessionPersistence(implementation, { root, compression: 'none' })
        const id = SessionId('past-chat')
        const handle = await store.create({
          version: SESSION_FORMAT_VERSION,
          id,
          cwd: root,
          isSeeded: false,
          createdAt: 1,
          agentPreset: standard,
        })
        try {
          await handle.append([
            { seq: SessionSeq(0), time: 1, type: 'agent-preset/selected', data: { agentPreset: target } },
          ])
          await handle.flush()
        } finally {
          await handle.close()
        }
        const path = (await store.stat(id))!.location!.path
        const before = await readFile(path)
        const ctx = {
          sessions: { list: () => [], get: () => undefined },
          sessionPersistence: implementation.sessionPersistence,
          sessionProjections: { getProjectionsFromCache: () => undefined },
        } as unknown as Context
        expect(await hasLegacyPresetSession(ctx, new AbortController().signal)).toBe(target === legacy)
        expect(await readFile(path)).toEqual(before)
      } finally {
        await implementation.fiber.dispose()
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it('leaves a native SQLite cold archive asleep when no preset checkpoint is available', async () => {
    const host = createRequire(createRequire(import.meta.url).resolve('@deepseek-ai/dsh/package.json'))
    const sqlite = host('@deepseek-ai/dsh-session-persistence-sqlite')
    const root = await mkdtemp(join(tmpdir(), 'acp-legacy-cold-'))
    const seed = new Context()
    const reader = new Context()
    try {
      await seed.plugin(sqlite, sqlite.Config({ root, coldAfterDays: 0 }))
      const id = SessionId('native-cold')
      {
        await using handle = await seed.sessionPersistence.create({
          version: SESSION_FORMAT_VERSION,
          id,
          isSeeded: false,
          createdAt: 0,
          agentPreset: standard,
        })
        await handle.append([
          { seq: SessionSeq(0), time: 1, type: 'agent-preset/selected', data: { agentPreset: standard } },
        ])
        await handle.flush()
      }
      await seed.fiber.dispose()
      await reader.plugin(sqlite, sqlite.Config({ root, coldAfterDays: 30 }))
      const storage = reader.sessionPersistence
      await storage.list()
      const archives = () =>
        readdir(join(root, '.segments', 'sessions.sqlite.cold')).then(
          (files) => files.filter((file) => file.endsWith('.jsonl.zst')),
          () => [],
        )
      await expect.poll(archives).toHaveLength(1)
      const before = await archives()
      const open = vi.fn(storage.open.bind(storage))
      const ctx = {
        sessions: { list: () => [], get: () => undefined },
        sessionPersistence: { list: storage.list.bind(storage), open },
        sessionProjections: { getProjectionsFromCache: () => undefined },
      } as unknown as Context
      expect(await hasLegacyPresetSession(ctx, new AbortController().signal)).toBe(false)
      expect(open).not.toHaveBeenCalled()
      expect(await archives()).toEqual(before)
    } finally {
      await reader.fiber.dispose()
      await seed.fiber.dispose()
      await rm(root, { recursive: true, force: true })
    }
  })

  it('respects explicit legacy preset settings without inspecting any history', async () => {
    const ctx = new Context()
    const list = vi.fn()
    try {
      const registry = { defaultId: standard as string }
      ctx.provide('agentPresets', registry as never)
      ctx.provide('sessionPersistence', { list } as never)
      ctx.provide('sessions', { list } as never)
      let enabled = true
      installLegacyPreset(ctx, { legacyAcpPreset: { get: () => enabled } } as never)
      await expect.poll(() => ctx.get('dshAcpLegacyPreset', false)).toBe(true)
      enabled = false
      await ctx.parallel('loader/volatile-update', [])
      expect(ctx.get('dshAcpLegacyPreset', false)).toBeUndefined()
      registry.defaultId = legacy
      await ctx.parallel('loader/volatile-update', [])
      expect(ctx.get('dshAcpLegacyPreset', false)).toBe(true)
      registry.defaultId = standard
      await ctx.parallel('loader/volatile-update', [])
      expect(ctx.get('dshAcpLegacyPreset', false)).toBeUndefined()
      expect(list).not.toHaveBeenCalled()
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('stops a current native log at its first turn even when the conversation is long', async () => {
    const source = history({
      events: [turn, ...Array.from({ length: 1000 }, () => ({ type: 'assistant/message', data: {} }))],
    })
    expect(await source.run()).toBe(false)
    expect(source.read).toHaveBeenCalledTimes(1)
    expect(source.read).toHaveBeenCalledWith(0, 16, expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })
})
