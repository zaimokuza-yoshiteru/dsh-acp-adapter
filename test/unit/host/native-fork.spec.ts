import { afterEach, describe, expect, it, vi } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Context } from '@deepseek-ai/cordis'
import {
  buildForkSeed,
  SESSION_FORMAT_VERSION,
  SessionId,
  SessionLogOffset,
  SessionSeq,
} from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot } from '@deepseek-ai/dsh-session-query'
import {
  assertNativeForkSeed,
  createNativeForkRegistrar,
  inheritedForkMessage,
  registerNativeFork,
} from '../../../src/host/composition/native-fork.ts'
import { forkDisplayCopy } from '../../../src/contract/fork-messages.ts'
import { AcpNativeForkError } from '../../../src/domain/session/native-fork-error.ts'
import {
  applySessionFact,
  initialSessionFacts,
  type SessionEventLike,
} from '../../../src/domain/session/session-facts.ts'
import {
  acpCanonicalHash16,
  createAcpSidecar,
  ACP_SIDECAR_DB_FILENAME,
  type AcpSidecar,
} from '../../../src/persistence/sidecar.ts'

const roots: string[] = []
const stores: AcpSidecar[] = []
afterEach(async () => {
  for (const store of stores.splice(0)) await store.dispose()
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})

function snapshots() {
  const parent: SessionLogSnapshot = {
    session: { id: SessionId('source'), version: SESSION_FORMAT_VERSION, createdAt: 1, isSeeded: false },
    inheritedEventCount: SessionLogOffset(0),
    events: [
      { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
      { type: 'step/start', seq: SessionSeq(1), time: 2, data: { turn: 1, step: 1 } },
      { type: 'step/end', seq: SessionSeq(2), time: 3, data: { turn: 1, step: 1 } },
      { type: 'turn/end', seq: SessionSeq(3), time: 4, data: { turn: 1, reason: { kind: 'completed' } } },
    ],
  }
  const child: SessionLogSnapshot = {
    session: { ...parent.session, id: SessionId('child'), isSeeded: true },
    inheritedEventCount: SessionLogOffset(4),
    events: buildForkSeed(parent.events, SessionSeq(3)),
  }
  return { parent, child }
}

describe('explicit ordinary native fork provenance', () => {
  it.each(['auth-required', 'access-denied', 'candidate-not-available'] as const)(
    'reopens %s in either locale',
    (reason) => {
      const zh = inheritedForkMessage('zh', reason, undefined)
      const en = inheritedForkMessage('en', reason, undefined)
      if (reason === 'auth-required') {
        expect(zh).toBe('Agent 认证失败。请重新登录或检查 ACP 连接配置。')
        expect(en).toBe('Agent authentication failed. Sign in again or check the ACP connection settings.')
      }
      for (const code of ['ACP_FORK_UNAVAILABLE', 'ACP_DELEGATED_FORK_UNAVAILABLE']) {
        expect(forkDisplayCopy(code, zh)?.en).toBe(en)
        expect(forkDisplayCopy(code, en)?.zh).toBe(zh)
        expect(forkDisplayCopy(code, en + ' private')).toBeUndefined()
      }
    },
  )
  async function liveSource(forkSupported = false) {
    const ctx = new Context()
    const binding = {
      profileId: 'test',
      provider: 'acp-test',
      generation: 2,
      agentSessionId: 'agent-session',
      bindingEpoch: 2,
      committedPromptOrdinal: 3,
      launchFingerprint: {},
    }
    const payload = {
      kind: 'dsh-acp',
      version: 1,
      ownerDshSessionId: 'source',
      profileId: 'test',
      profileGeneration: 2,
      agentSessionId: 'agent-session',
      bindingEpoch: 2,
      committedPromptOrdinal: 3,
      committedActivitySeq: 0,
      launchFingerprint: acpCanonicalHash16(binding.launchFingerprint),
    }
    const events: SessionEventLike[] = [
      { type: 'turn/start', seq: 0, data: {} },
      { type: 'assistant/message', seq: 1, data: { message: { source: { replayState: { response: payload } } } } },
      { type: 'turn/end', seq: 2, data: {} },
      { type: 'session/title', seq: 3, data: {} },
    ]
    const source = {
      get seq() {
        return events.length
      },
      requestHeader: () => ({ config: { provider: 'acp-test' } }),
    }
    const release = vi.fn()
    const readEvents = vi.fn(async (from: number, to: number) => events.slice(from, to))
    const cut = { inheritedEventCount: 0 }
    ctx.provide('sessions', { get: () => source } as never)
    ctx.provide('sessionQuery', {
      observeSession: async () => ({
        source: 'live',
        inheritedEventCount: cut.inheritedEventCount,
        cursor: events.length - 1,
        data: { readEvents },
        [Symbol.dispose]: release,
      }),
    } as never)
    const recovery = vi.fn(async (): Promise<{ kind: string } | undefined> => undefined)
    let registrar!: ReturnType<typeof createNativeForkRegistrar>
    await ctx.plugin((scope) => {
      registrar = createNativeForkRegistrar(
        scope,
        {
          readLatestBinding: async () => ({ status: 'ok', binding }),
          readRecoveryState: recovery,
          hasUncertainDispatch: async () => false,
        } as unknown as AcpSidecar,
        (_id, owner) => owner === source && !forkSupported,
      )
    })
    return { ctx, registrar, events, binding, payload, release, readEvents, recovery, cut }
  }

  it('uses the latest completed reply and falls back for stale bindings, recovery, and an older cut', async () => {
    const { ctx, registrar, events, binding, release, readEvents, recovery, cut } = await liveSource()
    try {
      expect(await registrar.unsupported('source', 2)).toBe(true)
      recovery.mockResolvedValueOnce({ kind: 'reconnect-required' })
      expect(await registrar.unsupported('source', 2)).toBe('unavailable')
      binding.committedPromptOrdinal++
      expect(await registrar.unsupported('source', 2)).toBe('unavailable')
      binding.committedPromptOrdinal--
      events.push({ type: 'turn/start', seq: 4, data: {} }, { type: 'turn/end', seq: 5, data: {} })
      expect(await registrar.unsupported('source', 2)).toBe('unavailable')
      expect(await registrar.unsupported('source', 5)).toBe('unavailable')
      binding.committedPromptOrdinal++
      expect(await registrar.unsupported('source', 2)).toBe(true)
      expect(release).toHaveBeenCalledTimes(6)
      cut.inheritedEventCount = 4
      readEvents.mockClear()
      expect(await registrar.unsupported('source', 2)).toBe('unavailable')
      expect(readEvents).not.toHaveBeenCalled()
      expect(await registrar.unsupported('source', 5)).toBe('unavailable')
      expect(readEvents).toHaveBeenCalledWith(4, 6)
      cut.inheritedEventCount = 0
      readEvents.mockImplementationOnce(async (from, to) => {
        events.push({ type: 'session/title', seq: 6, data: {} })
        return events.slice(from, to)
      })
      expect(await registrar.unsupported('source', 2)).toBe('unavailable')
      expect(readEvents).toHaveBeenLastCalledWith(0, 6)
      expect(release).toHaveBeenCalledTimes(9)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each([true, false])('checks a partial reply after steering (fork supported: %s)', async (supported) => {
    const { ctx, registrar, events, binding } = await liveSource(supported)
    try {
      const source = { provider: binding.provider }
      const partial = { message: { source }, interrupted: true }
      events.splice(
        2,
        2,
        { type: 'user/message', seq: 2, data: {} },
        { type: 'assistant/message', seq: 3, data: partial },
        { type: 'turn/end', seq: 4, data: { reason: { kind: 'aborted' } } },
      )
      expect(events.reduce(applySessionFact, initialSessionFacts(events.length)).forkReplay).toBeNull()
      expect(await registrar.unsupported('source', 4)).toBe(supported ? 'historical-position' : true)
      partial.interrupted = false
      expect(await registrar.unsupported('source', 4)).toBe('unavailable')
      partial.interrupted = true
      source.provider = 'other'
      expect(await registrar.unsupported('source', 4)).toBe('unavailable')
      source.provider = binding.provider
      events[1] = { type: 'step/start', seq: 1, data: {} }
      expect(await registrar.unsupported('source', 4)).toBe('unavailable')
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it('checks the same stopped-turn prefix that the child will inherit', async () => {
    const { ctx, registrar, events, binding, payload } = await liveSource(true)
    try {
      const end = { type: 'turn/end', seq: 3, data: { turn: 1, reason: { kind: 'aborted', reason: { kind: 'user' } } } }
      for (const type of ['step/end', 'tool/call', 'tool/result', 'request/header', 'user/message']) {
        events.splice(2, 2, { type, seq: 2, data: {} }, end)
        const seed = events.reduce(applySessionFact, initialSessionFacts(events.length))
        expect(seed.forkReplay).toEqual(type === 'step/end' ? payload : null)
        expect(await registrar.unsupported('source', end.seq), type).toBe(
          seed.forkReplay ? false : 'historical-position',
        )
      }
      // An answer to the steering input restores an exact cut. A later
      // request outside this turn must not affect the selected prefix.
      const response = { ...payload, committedPromptOrdinal: ++binding.committedPromptOrdinal }
      events.splice(
        3,
        1,
        { type: 'assistant/message', seq: 3, data: { message: { source: { replayState: { response } } } } },
        { ...end, seq: 4 },
        { type: 'request/header', seq: 5, data: {} },
      )
      expect(await registrar.unsupported('source', 4)).toBe(false)
    } finally {
      await ctx.fiber.dispose()
    }
  })

  it.each(['owner', 'query-provider'])(
    'drains accepted verification during %s removal before releasing dependencies',
    async (target) => {
      const ctx = new Context()
      const { parent, child } = snapshots()
      let release!: () => void
      let announce!: () => void
      const gate = new Promise<void>((resolve) => {
        release = resolve
      })
      const reading = new Promise<void>((resolve) => {
        announce = resolve
      })
      let closed = false
      const recordNativeFork = vi.fn(async () => {
        expect(closed).toBe(false)
      })
      const sidecar = {
        readNativeFork: async () => undefined,
        readLatestBinding: async (id: string) => (id === 'source' ? { status: 'ok', binding: {} } : undefined),
        recordNativeFork,
      } as unknown as AcpSidecar
      const provider = ctx.plugin((scope) => {
        scope.provide('sessionQuery', {
          readSession: async (id: string) => {
            announce()
            await gate
            return id === 'source' ? parent : child
          },
        } as never)
        scope.provide('sessions', { get: () => ({ seq: child.events.length }) } as never)
      })
      await provider
      let registrar!: ReturnType<typeof createNativeForkRegistrar>
      const owner = ctx.plugin((scope) => {
        registrar = createNativeForkRegistrar(scope, sidecar)
        scope.effect(function* () {
          yield scope.effect(() => () => {
            closed = true
          })
          yield registrar.releaseQuery
          yield scope.effect(() => registrar.drain)
        })
      })
      await owner
      const source = { dshSessionId: 'child', sourceSessionId: 'source', atSeq: 3 }
      const accepted = registrar.register(source)
      await reading
      let disposed = false
      const disposal = (target === 'owner' ? owner : provider).dispose().then(() => {
        disposed = true
      })
      await Promise.resolve()
      expect(disposed).toBe(false)
      expect(closed).toBe(false)
      release()
      await accepted
      await disposal
      expect(recordNativeFork).toHaveBeenCalledExactlyOnceWith(source)
      expect(closed).toBe(target === 'owner')
      await expect(registrar.register(source)).rejects.toMatchObject({ reason: 'unavailable' })
      await owner.dispose()
      expect(closed).toBe(true)
      await ctx.fiber.dispose()
    },
  )

  it('uses the public native seed builder, preserving no parentSession relationship', () => {
    const { parent, child } = snapshots()
    expect(() => assertNativeForkSeed(parent, child, 3)).not.toThrow()
    expect(child.session.parentSession).toBeUndefined()
  })

  it('accepts the Team startup event immediately after the seed, followed by native metadata', () => {
    const { parent, child } = snapshots()
    child.events.push(
      { type: 'team/mode', seq: SessionSeq(5), time: 6, data: { enabled: true } },
      {
        type: 'session/title',
        seq: SessionSeq(6),
        time: 7,
        data: { title: 'Branch', messageSeqs: [], source: { kind: 'user' } },
      },
    )
    expect(() => assertNativeForkSeed(parent, child, 3)).not.toThrow()
  })

  it.each(['disabled', 'extra field', 'gap', 'duplicate', 'after title'])(
    'rejects Team metadata outside the startup contract (%s)',
    (scenario) => {
      const { parent, child } = snapshots()
      if (scenario === 'duplicate')
        child.events.push({ type: 'team/mode', seq: SessionSeq(5), time: 6, data: { enabled: true } })
      if (scenario === 'after title')
        child.events.push({
          type: 'session/title',
          seq: SessionSeq(5),
          time: 6,
          data: { title: 'Branch', messageSeqs: [], source: { kind: 'user' } },
        })
      const data = scenario === 'extra field' ? { enabled: true, unexpected: 1 } : { enabled: scenario !== 'disabled' }
      child.events.push({
        type: 'team/mode',
        seq: SessionSeq(scenario === 'gap' ? 6 : child.events.length),
        time: 7,
        data,
      })
      expect(() => assertNativeForkSeed(parent, child, 3)).toThrow(AcpNativeForkError)
    },
  )

  it.each(['subagent', 'side', 'rewind'] as const)('rejects a %s fork even without its parent link', (origin) => {
    const { parent, child } = snapshots()
    child.session = { ...child.session, origin }
    child.events.push({ type: 'team/mode', seq: SessionSeq(5), time: 6, data: { enabled: true } })
    expect(() => assertNativeForkSeed(parent, child, 3)).toThrow(AcpNativeForkError)
  })

  it.each(['source', 'cut', 'payload', 'subagent', 'appended activity'])(
    'rejects an incompatible %s before recording provenance',
    (mismatch) => {
      const { parent, child } = snapshots()
      if (mismatch === 'source') child.session = { ...child.session, id: parent.session.id }
      if (mismatch === 'cut') child.inheritedEventCount = SessionLogOffset(3)
      if (mismatch === 'payload') child.events[0] = { ...child.events[0]!, time: 99 }
      if (mismatch === 'subagent')
        child.session = { ...child.session, origin: 'subagent', parentSession: parent.session.id }
      if (mismatch === 'appended activity')
        child.events.push({ type: 'turn/start', seq: SessionSeq(5), time: 6, data: { turn: 2 } })
      expect(() => assertNativeForkSeed(parent, child, 3)).toThrow(AcpNativeForkError)
    },
  )

  it('persists once across restart and rejects an attempt to replace the source or cut', async () => {
    const root = mkdtempSync(join(tmpdir(), 'acp-native-fork-'))
    roots.push(root)
    const first = createAcpSidecar({ root })
    const scope = await first.initializeNativeForkScope()
    const source = { dshSessionId: 'child', sourceSessionId: 'source', atSeq: 3 }
    await first.recordNativeFork(source)
    await first.dispose()
    const reopened = createAcpSidecar({ root })
    stores.push(reopened)
    expect(await reopened.initializeNativeForkScope()).toBe(scope)
    expect(await reopened.readNativeFork(SessionId('child'))).toEqual(source)
    await reopened.recordNativeFork(source)
    await expect(reopened.recordNativeFork({ ...source, sourceSessionId: 'other' })).rejects.toThrow('different source')
    await expect(reopened.recordNativeFork({ ...source, atSeq: 2 })).rejects.toThrow('different source')
    expect(await reopened.readNativeFork(SessionId('child'))).toEqual(source)
    const db = new DatabaseSync(join(root, ACP_SIDECAR_DB_FILENAME))
    try {
      db.prepare('UPDATE native_fork_sources SET payload = ? WHERE dsh_session_id = ?').run('{"invalid":true}', 'child')
    } finally {
      db.close()
    }
    await expect(reopened.readNativeFork(SessionId('child'))).rejects.toThrow()
  })

  it('assigns separate durable scopes to independent Sidecar profiles and rejects corrupt metadata', async () => {
    const ids: string[] = []
    for (let index = 0; index < 2; index++) {
      const root = mkdtempSync(join(tmpdir(), 'acp-fork-scope-'))
      roots.push(root)
      const store = createAcpSidecar({ root })
      stores.push(store)
      ids.push(await store.initializeNativeForkScope())
    }
    expect(ids[0]).not.toBe(ids[1])
    const db = new DatabaseSync(join(roots.at(-1)!, ACP_SIDECAR_DB_FILENAME))
    db.prepare('UPDATE native_fork_scope SET scope_id = ?').run('corrupted')
    db.close()
    expect(() => stores.at(-1)!.initializeNativeForkScope()).toThrow('malformed')
  })

  it('registers only an unchanged exact child and retries without rereading or overwriting history', async () => {
    const { parent, child } = snapshots()
    const root = mkdtempSync(join(tmpdir(), 'acp-native-fork-'))
    roots.push(root)
    const store = createAcpSidecar({ root })
    stores.push(store)
    const readBinding = vi
      .spyOn(store, 'readLatestBinding')
      .mockImplementation(async (id) => (id === 'source' ? { status: 'ok', binding: {} as never } : undefined))
    const readSession = vi.fn(async (id) => (id === 'source' ? parent : child))
    const ctx = {
      sessionQuery: { readSession },
      sessions: { get: () => ({ seq: child.events.length }) },
    } as unknown as Context
    const source = { dshSessionId: 'child', sourceSessionId: 'source', atSeq: 3 }
    await registerNativeFork(ctx, store, source)
    expect(await store.readNativeFork(SessionId('child'))).toEqual(source)
    readSession.mockClear()
    readBinding.mockClear()
    await registerNativeFork(ctx, store, source)
    expect(readSession).not.toHaveBeenCalled()
    expect(readBinding).not.toHaveBeenCalled()
    await expect(registerNativeFork(ctx, store, { ...source, sourceSessionId: 'other' })).rejects.toThrow(
      'different source',
    )
  })

  it('rejects an already bound child and a child changed during verification', async () => {
    const { parent, child } = snapshots()
    const recordNativeFork = vi.fn()
    const ctx = {
      sessionQuery: { readSession: async (id: string) => (id === 'source' ? parent : child) },
      sessions: { get: () => ({ seq: child.events.length + 1 }) },
    } as unknown as Context
    const sidecar = {
      readNativeFork: async () => undefined,
      readLatestBinding: vi.fn(async () => ({ status: 'ok', binding: {} })),
      recordNativeFork,
    } as unknown as AcpSidecar
    const source = { dshSessionId: 'child', sourceSessionId: 'source', atSeq: 3 }
    await expect(registerNativeFork(ctx, sidecar, source)).rejects.toThrow('already bound')
    vi.mocked(sidecar.readLatestBinding).mockImplementation(async (id) =>
      id === 'source' ? { status: 'ok', binding: {} as never } : undefined,
    )
    await expect(registerNativeFork(ctx, sidecar, source)).rejects.toThrow('changed')
    expect(recordNativeFork).not.toHaveBeenCalled()
  })
})
