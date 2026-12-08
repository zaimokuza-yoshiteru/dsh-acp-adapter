import { Context } from '@deepseek-ai/cordis'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { describe, expect, it, vi } from 'vitest'
import { hasLegacyPresetSession } from '../../../src/host/composition/legacy-preset.ts'

const legacy = 'acp-adapter'
const standard = 'standard'
const selected = (agentPreset: string) => ({ type: 'agent-preset/selected', data: { agentPreset } })
const turn = { type: 'turn/start', data: { turn: 1 } }

function history(options: {
  initial?: string
  events?: Array<{ type: string; data: unknown }>
  inherited?: number
  cached?: { preset: string; seq: number; blank: boolean }
  live?: string
  migration?: boolean
  jsonl?: boolean
  fresh?: boolean
  unknownEventCount?: boolean
}) {
  const header = { id: 'history', agentPreset: options.initial ?? standard, isSeeded: !!options.inherited }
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
            formatStatus: options.migration ? 'migration-required' : 'current',
            ...(options.jsonl && { location: { kind: 'jsonl' } }),
          },
        ],
  )
  const ctx = {
    sessionPersistence: { list, open },
    sessions: { list: () => (options.live ? [header] : []), get: () => (options.live ? header : undefined) },
    agentPresets: { presetForSession: () => options.live },
    get: () => ({
      cachedSnapshot: () =>
        options.cached && {
          asOfSeq: options.cached.seq,
          values: { agentPreset: options.cached.preset, sessionListMetadata: { blank: options.cached.blank } },
        },
    }),
  }
  return {
    run: (onExtendedScan?: () => void) =>
      hasLegacyPresetSession(ctx as unknown as Context, new AbortController().signal, onExtendedScan),
    open,
    read,
    close,
    list,
  }
}

describe('retired preset history detection', () => {
  it.each([
    { initial: legacy, events: [selected(standard), turn], expected: false },
    { events: [selected(legacy), selected(standard), turn], expected: false },
    { events: [selected(legacy), turn], expected: true },
    { events: [selected(legacy), selected(standard)], expected: false },
    { events: [selected(legacy)], expected: true },
    { events: [selected(legacy), turn, selected(standard)], inherited: 2, expected: false },
    { events: [selected(standard), turn, selected(legacy)], inherited: 2, expected: true },
    {
      events: [selected(legacy), selected(standard)],
      cached: { preset: legacy, seq: 0, blank: true },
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
    { initial: legacy, expected: true },
    { initial: legacy, live: standard, events: [turn], expected: false },
    { live: legacy, expected: true },
    { events: [selected(legacy)], cached: { preset: legacy, seq: 0, blank: true }, expected: true },
    { events: [selected(standard), turn, turn], cached: { preset: standard, seq: 1, blank: false }, expected: false },
    { migration: true, events: [turn], expected: true },
    { jsonl: true, events: [turn], expected: true },
  ])('avoids opening exact, locked, or migration-owned history ($expected)', async ({ expected, ...options }) => {
    const source = history(options)
    expect(await source.run()).toBe(expected)
    expect(source.open).not.toHaveBeenCalled()
  })

  it('releases startup for long cold histories and still resolves their actual preset', async () => {
    const source = history({ events: [...Array(24).fill(selected(standard)), selected(legacy)] })
    const slow = vi.fn()
    expect(await source.run(slow)).toBe(true)
    expect(slow).toHaveBeenCalledOnce()
    expect(source.read.mock.calls.every(([, limit]) => limit === 16)).toBe(true)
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
          get: () => undefined,
        } as unknown as Context
        expect(await hasLegacyPresetSession(ctx, new AbortController().signal)).toBe(target === legacy)
        expect(await readFile(path)).toEqual(before)
      } finally {
        await implementation.fiber.dispose()
        await rm(root, { recursive: true, force: true })
      }
    },
  )

  it('stops a current native log at its first turn even when the conversation is long', async () => {
    const source = history({
      events: [turn, ...Array.from({ length: 1000 }, () => ({ type: 'assistant/message', data: {} }))],
    })
    expect(await source.run()).toBe(false)
    expect(source.read).toHaveBeenCalledTimes(1)
    expect(source.read).toHaveBeenCalledWith(0, 16, expect.objectContaining({ signal: expect.any(AbortSignal) }))
  })
})
