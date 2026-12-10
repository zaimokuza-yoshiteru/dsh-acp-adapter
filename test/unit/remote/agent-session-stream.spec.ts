import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import { AcpClientError } from '../../../src/protocol/v1/errors.ts'
import { AcpRemoteService, type AcpAgentSessionControlLike } from '../../../src/remote/service.ts'
import type { AcpAgentSessionSnapshotView, AcpRecoveryView } from '../../../src/contract/remote.ts'

const snapshot = (): AcpAgentSessionSnapshotView => ({
  sessionId: 'session',
  profileId: 'generic',
  freshness: 'live',
  editable: false,
  configOptions: [],
  modes: [{ id: 'plan', name: 'Plan' }],
  currentModeId: 'plan',
  contextUsage: null,
  note: null,
})

function setup(
  ctx = new Context(),
  firstTurn?: Pick<AcpAgentSessionControlLike, 'firstTurnControls' | 'setFirstTurnOption'>,
) {
  let readable = true
  let bound = false
  let current = snapshot()
  let recovery: AcpRecoveryView = {
    dshSessionId: 'session',
    kind: 'healthy',
    cause: null,
    detail: null,
    provider: null,
    acpSessionId: null,
    generation: null,
    interruptedTurnId: null,
    lastAttemptAt: null,
    lastUserAction: null,
    updatedAt: 1,
  }
  const listeners = new Set<() => void>()
  const write = vi.fn(async () => current)
  const read = vi.fn(async () => current)
  const readRecovery = vi.fn(async () => recovery)
  const service = new AcpRemoteService(ctx, {
    registry: { agents: () => new Map(), probeCacheFor: () => undefined },
    backendFacts: {
      readBindingProvider: async () => (bound ? 'acp-generic' : undefined),
      peekHeaderProvider: async () => undefined,
      hasLiveAgent: () => true,
    },
    ownedSessionReadGate: async (id) => id === 'session',
    recoveryStateStore: { read: readRecovery },
    agentSessionControl: () => ({
      ...firstTurn,
      agentSessionSnapshot: read,
      setAgentSessionOption: write,
    }),
    agentSessionChanges: {
      canRead: (id) => readable && id === 'session',
      subscribe: (_id, notify) => {
        listeners.add(notify)
        return () => {
          listeners.delete(notify)
        }
      },
    },
  })
  return {
    service,
    write,
    read,
    readRecovery,
    listeners,
    revoke: () => {
      readable = false
    },
    bind: () => {
      bound = true
    },
    update: (patch: Partial<AcpAgentSessionSnapshotView>) => {
      current = { ...current, ...patch }
      for (const notify of listeners) notify()
    },
    updateRecovery: (next: AcpRecoveryView) => {
      recovery = next
      for (const notify of listeners) notify()
    },
    notify: () => {
      for (const notify of listeners) notify()
    },
  }
}

describe('Agent controls snapshot stream', () => {
  it('returns bounded public Agent errors and keeps unclassified error details in process', async () => {
    const state = setup()
    state.bind()
    const option = { kind: 'mode', id: 'plan' } as const
    const note = 'Bearer synthetic-value-for-test-only'
    const acpFailure = new AcpClientError('protocol-error', note + ' ' + 'x'.repeat(1500))
    state.write.mockRejectedValueOnce(acpFailure)
    const failure = await state.service.setAgentSessionOption('session', option).catch((error: unknown) => error)
    expect(failure).toMatchObject({
      code: 'dsh-acp/protocol-incompatible',
      details: { kind: 'protocol-error', correlationId: acpFailure.correlationId },
    })
    expect((failure as Error).message).not.toContain('synthetic-value')
    expect((failure as Error).message.length).toBeLessThanOrEqual(1024)
    state.write.mockRejectedValueOnce(new Error(note))
    await expect(state.service.setAgentSessionOption('session', option)).rejects.toMatchObject({
      code: 'gateway/internal',
      message: 'The ACP operation failed.',
    })
  })

  it('waits for binding, follows changes, and unsubscribes a cancelled pending read', async () => {
    const state = setup()
    const abort = new AbortController()
    const stream = state.service.agentSessionFollow('session', abort.signal)[Symbol.asyncIterator]()
    expect((await stream.next()).value).toEqual({ type: 'opened', snapshot: null })
    expect(state.read).not.toHaveBeenCalled()
    const first = stream.next()
    state.bind()
    state.update({})
    expect((await first).value).toMatchObject({ type: 'changed', snapshot: { currentModeId: 'plan', editable: false } })
    const changed = stream.next()
    state.update({ editable: true, currentModeId: 'ask' })
    expect((await changed).value).toMatchObject({ snapshot: { editable: true, currentModeId: 'ask' } })
    const pending = stream.next()
    abort.abort()
    expect((await pending).done).toBe(true)
    expect(state.listeners.size).toBe(0)
  })

  it('does not publish the previous Agent to a composer following a different provider', async () => {
    const preview = vi.fn(() => snapshot())
    const state = setup(new Context(), { firstTurnControls: preview })
    state.bind()
    const abort = new AbortController()
    const stream = state.service.agentSessionFollow({ sessionId: 'session', provider: 'acp-other' }, abort.signal)
    const iterator = stream[Symbol.asyncIterator]()
    expect((await iterator.next()).value).toEqual({ type: 'opened', snapshot: null })
    expect(preview).not.toHaveBeenCalled()
    expect(state.read).not.toHaveBeenCalled()
    abort.abort()
    await iterator.next()
  })

  it('skips a superseded command directory when the connection changes during a read', async () => {
    const state = setup()
    state.bind()
    const reading = Promise.withResolvers<AcpAgentSessionSnapshotView>()
    state.read.mockImplementationOnce(() => reading.promise)
    const abort = new AbortController()
    const stream = state.service.agentSessionFollow('session', abort.signal)[Symbol.asyncIterator]()
    const opening = stream.next()
    await vi.waitFor(() => expect(state.read).toHaveBeenCalledOnce())
    const nativeCommands = { connectionId: 'new', commands: [] }
    state.update({ nativeCommands })
    reading.resolve({
      ...snapshot(),
      nativeCommands: { connectionId: 'old', commands: [{ name: 'gone', description: '' }] },
    })
    expect((await opening).value).toMatchObject({ type: 'opened', snapshot: { nativeCommands } })
    abort.abort()
    await stream.next()
  })

  it('withholds the session review model when access is revoked during a snapshot read', async () => {
    const state = setup()
    state.bind()
    const open = Promise.withResolvers<AcpAgentSessionSnapshotView>()
    state.read.mockImplementationOnce(() => open.promise)
    const stream = state.service.agentSessionFollow('session', new AbortController().signal)[Symbol.asyncIterator]()
    const first = stream.next()
    await vi.waitFor(() => expect(state.read).toHaveBeenCalledOnce())
    state.revoke()
    open.resolve({ ...snapshot(), approvalReview: { state: 'reviewing', model: 'review/model' } })
    await expect(first).rejects.toThrow(/not authorized/)
    expect(state.listeners.size).toBe(0)
  })

  it('does not lose an update racing the opening read; reconnect uses the latest baseline', async () => {
    const state = setup()
    state.bind()
    const opened = Promise.withResolvers<AcpAgentSessionSnapshotView>()
    state.read.mockImplementationOnce(() => opened.promise)
    const abort = new AbortController()
    const stream = state.service.agentSessionFollow('session', abort.signal)[Symbol.asyncIterator]()
    const first = stream.next()
    await vi.waitFor(() => expect(state.read).toHaveBeenCalledOnce())
    state.update({ currentModeId: 'ask' })
    opened.resolve(snapshot())
    expect((await first).value).toMatchObject({ type: 'opened', snapshot: { currentModeId: 'plan' } })
    expect((await stream.next()).value).toMatchObject({ type: 'changed', snapshot: { currentModeId: 'ask' } })
    abort.abort()
    await stream.next()
    const reconnect = new AbortController()
    const second = state.service.agentSessionFollow('session', reconnect.signal)[Symbol.asyncIterator]()
    expect((await second.next()).value).toMatchObject({ type: 'opened', snapshot: { currentModeId: 'ask' } })
    reconnect.abort()
    await second.next()
    expect(state.listeners.size).toBe(0)
  })

  it('withholds the preselection receipt and reconnect frame after a failed checkpoint, then retries the buffered setting', async () => {
    const ctx = new Context()
    const release = Promise.withResolvers<void>()
    const bothEntered = Promise.withResolvers<void>()
    const target = { sessionId: 'session', provider: 'acp-generic', preselectionRevision: 0 }
    const choice = { kind: 'mode', id: 'plan' } as const
    const chosen = { ...snapshot(), preselection: true, preselectionRevision: 1, preselected: [choice] } as const
    const abort = new AbortController()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(MemorySessionDataService)
      await createLiveSession(ctx, { id: SessionId(target.sessionId) })
      let entries = 0
      const failing = ctx.on('session/flush', async () => {
        if (++entries === 2) bothEntered.resolve()
        await release.promise
        throw new Error('storage is offline')
      })
      const state = setup(ctx, { firstTurnControls: () => chosen, setFirstTurnOption: () => chosen })
      const changed = state.service.setAgentSessionOption(target, choice)
      const stream = state.service.agentSessionFollow(target, abort.signal)[Symbol.asyncIterator]()
      const results = Promise.allSettled([changed, stream.next()])
      await bothEntered.promise
      const stillPending = Symbol()
      expect(await Promise.race([results, Promise.resolve(stillPending)])).toBe(stillPending)
      release.resolve()
      for (const result of await results)
        expect(result).toMatchObject({ status: 'rejected', reason: { code: 'dsh-acp/resume-conflict' } })
      failing()
      const flushed = vi.fn()
      ctx.on('session/flush', flushed)
      const recovered = state.service.agentSessionFollow(target, abort.signal)[Symbol.asyncIterator]()
      expect((await recovered.next()).value).toMatchObject({ type: 'opened', snapshot: chosen })
      expect(flushed).toHaveBeenCalledOnce()
      abort.abort()
      await recovered.next()
    } finally {
      release.resolve()
      abort.abort()
      await ctx.fiber.dispose()
    }
  })

  it('coalesces redundant updates, rejects unknown sessions, and surfaces real read failures', async () => {
    const state = setup()
    const denied = state.service.agentSessionFollow('foreign', new AbortController().signal)[Symbol.asyncIterator]()
    await expect(denied.next()).rejects.toThrow('not authorized')
    expect(state.listeners.size).toBe(0)
    state.bind()
    const abort = new AbortController()
    const stream = state.service.agentSessionFollow('session', abort.signal)[Symbol.asyncIterator]()
    await stream.next()
    const pending = stream.next()
    state.update({})
    await vi.waitFor(() => expect(state.read).toHaveBeenCalledTimes(2))
    state.update({ currentModeId: 'ask' })
    expect((await pending).value).toMatchObject({ snapshot: { currentModeId: 'ask' } })
    state.read.mockRejectedValueOnce(new Error('fixture storage failure'))
    const failed = stream.next()
    state.update({})
    await expect(failed).rejects.toMatchObject({
      code: 'gateway/internal',
      cause: { message: 'fixture storage failure' },
    })
    expect(state.listeners.size).toBe(0)
  })
})

describe('recovery facts stream', () => {
  it('publishes local status changes even when the Agent controls snapshot is unchanged', async () => {
    const state = setup()
    const abort = new AbortController()
    const stream = state.service.recoveryFollow('session', abort.signal)[Symbol.asyncIterator]()
    const opened = await stream.next()
    expect(opened.value).toMatchObject({ type: 'opened', snapshot: { kind: 'healthy' } })

    const changed = stream.next()
    state.updateRecovery({ ...opened.value!.snapshot, localStatus: 'finishing-tools' })
    expect((await changed).value).toMatchObject({
      type: 'changed',
      snapshot: { kind: 'healthy', localStatus: 'finishing-tools', updatedAt: 1 },
    })
    expect(state.read).not.toHaveBeenCalled()

    const nextChange = stream.next()
    state.notify()
    await vi.waitFor(() => expect(state.readRecovery).toHaveBeenCalledTimes(3))
    state.updateRecovery({ ...opened.value!.snapshot, localStatus: 'saving-results' })
    expect((await nextChange).value).toMatchObject({
      type: 'changed',
      snapshot: { kind: 'healthy', localStatus: 'saving-results', updatedAt: 1 },
    })

    const cleared = stream.next()
    state.updateRecovery(opened.value!.snapshot)
    const clearedFrame = await cleared
    expect(clearedFrame.value).toMatchObject({ type: 'changed', snapshot: { kind: 'healthy', updatedAt: 1 } })
    expect(clearedFrame.value!.snapshot).not.toHaveProperty('localStatus')
    abort.abort()
    await stream.next()
    expect(state.listeners.size).toBe(0)
  })
})
