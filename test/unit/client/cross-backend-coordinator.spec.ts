import { describe, expect, it, vi } from 'vitest'
import { SessionCreateError } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { AcpOwnedRoutesView } from '../../../src/contract/remote.ts'
import { ACP_AGENT_MANAGED_MODEL_ID, ACP_CURRENT_CONFIG_MODEL_ID } from '../../../src/contract/model-selection.ts'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import {
  CrossBackendCoordinator,
  shouldConfirmBackendTransition,
} from '../../../src/client/coordinator/cross-backend-coordinator.ts'

type Selection = { provider: string; model: string; reasoningEffort?: string }
const owns = (provider: string | undefined): boolean => provider?.startsWith('acp-') === true
const settle = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}

function observable<T>(initial: T) {
  let value = initial
  const listeners = new Set<() => void>()
  return {
    getSnapshot: () => value,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    set(next: T) {
      value = next
      for (const listener of listeners) listener()
    },
  }
}

function fixture(
  options: {
    sessionId?: string
    row?: { blank: boolean; cwd?: string | null; agentPreset?: string; origin?: 'subagent' }
    livePreset?: string
    liveCwd?: string
    listedCwd?: string
    projection?: { lastUsed: Selection | null; next: Selection | null }
  } = {},
) {
  const sessionId = options.sessionId ?? 'session-1'
  const projection = observable(
    options.projection ?? {
      lastUsed: { provider: 'native', model: 'model-a' },
      next: { provider: 'native', model: 'model-a' },
    },
  )
  const list = observable({
    byId: {
      [sessionId]: {
        id: sessionId,
        ...(options.row?.origin ? { origin: options.row.origin } : {}),
        blank: options.row?.blank ?? false,
        ...((options.row?.agentPreset || options.listedCwd) && {
          projectionValues: {
            ...(options.row?.agentPreset && { agentPreset: options.row.agentPreset }),
            ...(options.listedCwd && { workingDirectory: options.listedCwd }),
          },
        }),
        cwd: options.row?.cwd === null ? undefined : (options.row?.cwd ?? '/tmp'),
      },
    },
  })
  const preset = observable(options.livePreset)
  const bindings = new Map([
    [
      sessionId,
      {
        session: {
          workingDirectory: (): string | undefined => options.liveCwd,
          projections: { faceOf: (key: string) => (key === 'agentPreset' ? preset : projection) },
        },
      },
    ],
  ])
  const sessionBinding = (id: string) => bindings.get(id)
  const main = observable({ retainedBy: { mainView: 1 } })
  const childReadable = observable(true)
  const sessions = {
    list: { subscribe: list.subscribe, getSnapshot: () => ({ ...list.getSnapshot(), phase: 'ready' }) },
    retainInfo: () => main,
    refresh: vi.fn(async () => {}),
    binding: sessionBinding,
    create: vi.fn(async () => 'destination'),
    open: vi.fn(),
  }
  const routes = observable<AcpOwnedRoutesView>({
    providers: ['acp-codex', 'acp-devin'],
    historicalProviders: [] as string[],
  })
  const select = vi.fn(
    async (_request: {
      sessionId: string
      provider: string
      model: string
    }): Promise<{ ok: boolean; error?: { message: string }; value?: unknown }> => ({ ok: true }),
  )
  const remote = {
    dshAcp: {
      selectBlankSessionModel: vi.fn((sessionId: string, target: Selection) => select({ sessionId, ...target })),
      restoreHandoffSource: vi.fn((sessionId: string, source: { provider: string; model: string }) =>
        select({ sessionId, ...source }),
      ),
      ownedProviderRoutes: vi.fn(async () => ({ ok: true, value: routes.getSnapshot() })),
      agentSessionSnapshot: vi.fn(async () => ({
        ok: true,
        value: { sessionId, profileId: 'buddy', managedModel: { confirmed: 'large' as string | null } },
      })),
      backendOf: vi.fn(
        async (): Promise<{ ok: true; value: { state: 'established'; provider: string; acpBinding?: true } }> => ({
          ok: true,
          value: { state: 'established', provider: 'acp-retired', acpBinding: true },
        }),
      ),
    },
    session: {
      list: vi.fn(
        async (): Promise<{
          ok: boolean
          value: { items: { sessionId: string; blank: boolean; cwd?: string }[] }
          error?: Error
        }> => ({ ok: true, value: { items: [] } }),
      ),
      projections: vi.fn(async () => ({ ok: true, value: null })),
      selectModel: vi.fn((request: Parameters<typeof select>[0]) => select(request)),
    },
  }
  const modelDirectories = vi.fn(() => {
    throw new Error('modelDirectories must not be read')
  })
  const ctx = {
    uiWorkspace: { openSession: sessions.open },
    locale: { resolveText: () => 'en' },
    get(name: string) {
      if (name === 'remoteAccess')
        return {
          source: (_kind: string, _id: string, action: string) =>
            action === 'session/follow' ? childReadable : observable(true),
        }
      if (name === 'sessions') return sessions
      if (name === 'modelDirectories') return { directoryFor: modelDirectories }
      if (name === 'workspaces') return { list: observable({ items: [] }) }
      return undefined
    },
    remote,
  } as never
  return {
    ctx,
    main,
    childReadable,
    select,
    remote,
    modelDirectories,
    sessions,
    bindings,
    list,
    projection,
    routes,
    coordinator: new CrossBackendCoordinator(ctx, routes),
  }
}

it('requires an explicit handoff choice after this window selects a different backend', async () => {
  const source = { provider: 'native', model: 'model-a' }
  const target = { provider: 'acp-devin', model: 'new' }
  const f = fixture()
  const begin = vi.fn(async () => {})
  const coordinator = new CrossBackendCoordinator(f.ctx, f.routes, { begin } as never)
  const stop = coordinator.start()
  const directory = observable<{ status: string; pending: Selection | null }>({ status: 'ready', pending: null })
  const unwatch = coordinator.watchPicker('session-1', directory as never)
  f.projection.set({ lastUsed: source, next: target })
  await settle()
  expect(begin).not.toHaveBeenCalled()
  expect(f.select).not.toHaveBeenCalled()
  f.projection.set({ lastUsed: source, next: source })
  directory.set({ status: 'selecting', pending: target })
  directory.set({ status: 'ready', pending: null })
  f.projection.set({ lastUsed: source, next: target })
  await vi.waitFor(() => expect(coordinator.getSnapshot().pending?.canHandoff).toBe(true))
  expect(begin).not.toHaveBeenCalled()
  expect(f.sessions.create).not.toHaveBeenCalled()
  const key = coordinator.getSnapshot().pending!.ticket.key
  await coordinator.beginHandoff(key, 'en')
  expect(begin).toHaveBeenCalledExactlyOnceWith(
    'session-1',
    { kind: 'begin', id: key, locale: 'en', target },
    undefined,
  )
  expect(f.select).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session-1', ...source })
  expect(coordinator.getSnapshot().pending).toBeNull()
  unwatch()
  stop()
})

it('does not offer an independent session while a handoff destination hydrates its first model', async () => {
  const target = { provider: 'acp-devin', model: 'selected' }
  const f = fixture({ projection: { lastUsed: null, next: null }, row: { blank: false } })
  const begin = vi.fn()
  const coordinator = new CrossBackendCoordinator(f.ctx, f.routes, { begin } as never)
  const stop = coordinator.start()
  f.projection.set({ lastUsed: null, next: target })
  await settle()
  expect(coordinator.getSnapshot().pending).toBeNull()
  expect(begin).not.toHaveBeenCalled()
  expect(f.select).not.toHaveBeenCalled()
  stop()
})

it('consumes one local picker action even if the directory republishes pending before its acknowledgement', async () => {
  const source = { provider: 'native', model: 'model-a' }
  const target = { provider: 'acp-devin', model: 'new' }
  const f = fixture()
  const begin = vi.fn(async () => {})
  const coordinator = new CrossBackendCoordinator(f.ctx, f.routes, { begin } as never)
  const stop = coordinator.start()
  const directory = observable<{ status: string; pending: Selection | null }>({ status: 'ready', pending: null })
  const unwatch = coordinator.watchPicker('session-1', directory as never)
  const releaseSecondOccurrence = coordinator.watchPicker('session-1', directory as never)
  try {
    directory.set({ status: 'selecting', pending: target })
    // Closing one presentation must not erase the picker intent from the remaining pane.
    releaseSecondOccurrence()
    f.projection.set({ lastUsed: source, next: target })
    directory.set({ status: 'selecting', pending: { ...target } })
    directory.set({ status: 'ready', pending: null })
    await vi.waitFor(() => expect(coordinator.getSnapshot().pending?.canHandoff).toBe(true))
    await coordinator.cancel()
    expect(coordinator.getSnapshot().pending).toBeNull()
    f.projection.set({ lastUsed: source, next: source })
    // A different window selects the same target while this source stays visible.
    f.projection.set({ lastUsed: source, next: target })
    await new Promise<void>((done) => setImmediate(done))
    expect(f.select).toHaveBeenCalledOnce()
    expect(begin).not.toHaveBeenCalled()
    expect(coordinator.getSnapshot().pending).toBeNull()
  } finally {
    unwatch()
    stop()
  }
})

function transactionStatesOf(coordinator: CrossBackendCoordinator): Map<string, unknown> {
  const { tx } = coordinator as unknown as { tx: { states: Map<string, unknown> } }
  return tx.states
}

describe('cross-backend coordinator', () => {
  it('offers an independent session for a reinstalled Agent and invalidates the offer on replacement', async () => {
    const previous = { provider: 'acp-a', model: 'old' }
    const target = { provider: 'acp-a', model: 'new' }
    const f = fixture({ projection: { lastUsed: previous, next: previous } })
    const routes = {
      providers: ['acp-a'],
      historicalProviders: ['acp-a'],
      reinstalledProviders: ['acp-a'],
      generations: { 'acp-a': 'second' },
    }
    f.routes.set(routes)
    const stop = f.coordinator.start()
    const offer = () => f.coordinator.offerForRemovedAgent(SessionId('session-1'), previous.provider, target)
    try {
      offer()
      expect(f.coordinator.getSnapshot().pending?.ticket.sourceUnavailable).toBe(true)
      expect(f.coordinator.getSnapshot().pending?.canHandoff).toBeUndefined()
      f.routes.set({ ...routes, generations: { 'acp-a': 'third' } })
      expect(f.coordinator.getSnapshot().pending).toBeNull()
      expect(f.sessions.create).not.toHaveBeenCalled()
      offer()
      await f.coordinator.confirm()
      expect(f.remote.dshAcp.selectBlankSessionModel).toHaveBeenCalledExactlyOnceWith('destination', target)
      expect(f.remote.session.selectModel).not.toHaveBeenCalled()
      expect(f.remote.dshAcp.restoreHandoffSource).not.toHaveBeenCalled()
      expect(f.projection.getSnapshot().next).toEqual(previous)
    } finally {
      stop()
    }
  })

  it('previews a replacement without writing a removed source or its global model preference', async () => {
    const previous = { provider: 'acp-retired', model: 'old' }
    const target = { provider: 'acp-codex', model: 'new' }
    const f = fixture({ projection: { lastUsed: previous, next: previous } })
    f.routes.set({ providers: [target.provider], historicalProviders: [previous.provider] })
    const stop = f.coordinator.start()
    const offer = () => f.coordinator.offerForRemovedAgent(SessionId('session-1'), previous.provider, target)
    try {
      offer()
      expect(f.coordinator.getSnapshot().pending?.ticket).toMatchObject({
        sourceUnavailable: true,
        sourceSelection: undefined,
        targetSelection: target,
      })
      expect(f.coordinator.getSnapshot().pending?.canHandoff).toBeUndefined()
      await f.coordinator.cancel()
      expect(f.sessions.create).not.toHaveBeenCalled()
      expect(f.select).not.toHaveBeenCalled()
      offer()
      await f.coordinator.confirm()
      expect(f.remote.dshAcp.selectBlankSessionModel).toHaveBeenCalledExactlyOnceWith('destination', target)
      expect(f.remote.session.selectModel).not.toHaveBeenCalled()
      expect(f.remote.dshAcp.restoreHandoffSource).not.toHaveBeenCalled()
      expect(f.projection.getSnapshot().next).toEqual(previous)
      offer()
      f.routes.set({ providers: [target.provider, previous.provider], historicalProviders: [previous.provider] })
      expect(f.coordinator.getSnapshot().pending).toBeNull()
      offer()
      expect(f.coordinator.getSnapshot().pending).toBeNull()
      expect(f.sessions.create).toHaveBeenCalledOnce()
    } finally {
      stop()
    }
  })

  it('keeps native-to-native selection entirely outside the ACP path', () => {
    expect(
      shouldConfirmBackendTransition(
        {
          lastUsed: { provider: 'native-a', model: 'a' },
          next: { provider: 'native-b', model: 'b' },
          blank: false,
        },
        owns,
      ),
    ).toBe(false)
  })

  it.each(['cancel', 'confirm'] as const)(
    'can %s a verified historical handoff without selecting a removed model',
    async (action) => {
      const previous = { provider: 'acp-retired', model: 'old' }
      const next = { provider: 'native', model: 'new' }
      const f = fixture({ projection: { lastUsed: previous, next: previous } })
      const history = { providers: [], historicalProviders: [previous.provider] }
      f.routes.set(history)
      const stop = f.coordinator.start()
      f.projection.set({ lastUsed: previous, next })
      await settle()
      expect(f.coordinator.getSnapshot().pending?.ticket).toMatchObject({
        sourceUnavailable: true,
        targetSelection: next,
      })
      expect(f.select).not.toHaveBeenCalled()
      await f.coordinator[action]()
      if (action === 'confirm') {
        expect(f.remote.dshAcp.selectBlankSessionModel).toHaveBeenCalledExactlyOnceWith('destination', next)
        expect(f.remote.session.selectModel).not.toHaveBeenCalled()
        expect(f.sessions.open).toHaveBeenCalledOnce()
      } else {
        expect(f.sessions.create).not.toHaveBeenCalled()
        expect(f.select).not.toHaveBeenCalled()
      }
      f.routes.set(history)
      f.projection.set({ lastUsed: previous, next })
      expect(f.coordinator.getSnapshot().pending).toBeNull()
      stop()
      const returned = fixture({ projection: { lastUsed: previous, next } })
      returned.routes.set(history)
      const leave = returned.coordinator.start()
      await settle()
      expect(returned.coordinator.getSnapshot().pending).toBeNull()
      leave()
    },
  )

  it('does not claim a foreign session with a historical provider name or a superseded historical choice', async () => {
    const previous = { provider: 'acp-retired', model: 'old' }
    const f = fixture({ projection: { lastUsed: previous, next: previous } })
    f.routes.set({ providers: [], historicalProviders: [previous.provider] })
    const stop = f.coordinator.start()
    const proof = Promise.withResolvers<Awaited<ReturnType<typeof f.remote.dshAcp.backendOf>>>()
    f.remote.dshAcp.backendOf.mockReturnValueOnce(proof.promise).mockResolvedValueOnce({
      ok: true,
      value: { state: 'established', provider: previous.provider },
    })
    f.projection.set({ lastUsed: previous, next: { provider: 'native', model: 'first' } })
    f.projection.set({ lastUsed: previous, next: { provider: 'native', model: 'second' } })
    proof.resolve({ ok: true, value: { state: 'established', provider: previous.provider, acpBinding: true } })
    await settle()
    expect(f.coordinator.getSnapshot().pending).toBeNull()
    expect(f.select).not.toHaveBeenCalled()
    expect(f.sessions.create).not.toHaveBeenCalled()
    stop()
  })

  it.each(['before confirmation', 'while creating'] as const)(
    'revokes a handoff when the target changes owners %s',
    async (phase) => {
      const f = fixture()
      const stop = f.coordinator.start()
      f.projection.set({
        lastUsed: { provider: 'native', model: 'model-a' },
        next: { provider: 'acp-devin', model: 'new' },
      })
      await settle()
      expect(f.coordinator.getSnapshot().pending).not.toBeNull()
      const retired = { providers: ['acp-codex'], historicalProviders: ['acp-devin'] }
      const created = Promise.withResolvers<string>()
      if (phase === 'while creating') f.sessions.create.mockReturnValueOnce(created.promise)
      else f.remote.dshAcp.ownedProviderRoutes.mockResolvedValueOnce({ ok: true, value: retired })
      const confirming = f.coordinator.confirm()
      if (phase === 'while creating') {
        await vi.waitFor(() => expect(f.sessions.create).toHaveBeenCalledOnce())
        f.routes.set(retired)
      }
      created.resolve('published-child')
      await confirming
      expect(f.coordinator.getSnapshot().pending).toBeNull()
      expect(f.sessions.create).toHaveBeenCalledTimes(phase === 'while creating' ? 1 : 0)
      expect(f.remote.session.selectModel).not.toHaveBeenCalled()
      expect(f.select).toHaveBeenCalledExactlyOnceWith({
        sessionId: 'session-1',
        provider: 'native',
        model: 'model-a',
      })
      expect(f.sessions.open).not.toHaveBeenCalled()
      const source = SessionId('session-1')
      const child = SessionId('published-child')
      const entry = { source, child }
      expect(f.coordinator.getSnapshot().created).toEqual(phase === 'while creating' ? [entry] : [])
      if (phase === 'while creating') {
        f.list.set({ byId: { ...f.list.getSnapshot().byId, [child]: { id: child, blank: true, cwd: '/tmp' } } })
        f.main.set({ retainedBy: { mainView: 0 } })
        expect(f.coordinator.openCreated(source, child, () => true)).toBe(false)
        f.main.set({ retainedBy: { mainView: 1 } })
        expect(f.coordinator.openCreated(source, child, () => false)).toBe(false)
        expect(f.coordinator.openCreated(SessionId('other'), child, () => true)).toBe(false)
        expect(f.sessions.open).not.toHaveBeenCalled()
        expect(f.coordinator.openCreated(source, child, () => true)).toBe(true)
        expect(f.coordinator.openCreated(source, child, () => true)).toBe(false)
        expect(f.sessions.open).toHaveBeenCalledExactlyOnceWith(child)
        expect(f.sessions.create).toHaveBeenCalledOnce()
      }
      stop()
    },
  )

  it('abandons a selection when an Agent is replaced under the same provider id and offers the published child once', async () => {
    const f = fixture()
    f.routes.set({ ...f.routes.getSnapshot(), generations: { 'acp-devin': 'original' } })
    const stop = f.coordinator.start()
    f.projection.set({
      lastUsed: { provider: 'native', model: 'model-a' },
      next: { provider: 'acp-devin', model: 'new' },
    })
    await settle()
    const select = Promise.withResolvers<{ ok: boolean }>()
    f.select.mockReturnValueOnce(select.promise)
    const confirming = f.coordinator.confirm()
    await vi.waitFor(() => expect(f.select).toHaveBeenCalledTimes(2))
    f.routes.set({ ...f.routes.getSnapshot(), generations: { 'acp-devin': 'replacement' } })
    expect(f.coordinator.getSnapshot()).toMatchObject({
      pending: null,
      created: [{ source: 'session-1', child: 'destination' }],
    })
    f.coordinator.dismissCreated('session-1', SessionId('destination'))
    select.resolve({ ok: true })
    await confirming
    expect(f.coordinator.getSnapshot().created).toEqual([])
    expect(f.sessions.open).not.toHaveBeenCalled()
    stop()
  })

  it('requires a new decision to switch with the default when the source preset disappears', async () => {
    const f = fixture({
      row: { blank: false, agentPreset: 'cordis' },
      projection: {
        lastUsed: { provider: 'native', model: 'old' },
        next: { provider: 'acp-codex', model: 'new' },
      },
    })
    f.sessions.create.mockRejectedValueOnce(
      new SessionCreateError(
        new RemoteError('agent-preset/not-found', 'gone', { agentPreset: 'cordis', available: ['standard'] }),
        undefined,
      ),
    )
    const stop = f.coordinator.start()
    await settle()
    await f.coordinator.confirm()
    expect(f.coordinator.getSnapshot().pending?.failure?.phase).toBe('preset-unavailable')
    const key = f.coordinator.getSnapshot().pending!.ticket.key
    await f.coordinator.confirm(key)
    await f.coordinator.confirm('previous', true)
    expect(f.sessions.create).toHaveBeenCalledExactlyOnceWith({
      sessionId: expect.any(String),
      cwd: '/tmp',
      agentPreset: 'cordis',
    })
    await f.coordinator.confirm(key, true)
    expect(f.sessions.create).toHaveBeenLastCalledWith({ sessionId: expect.any(String), cwd: '/tmp' })
    expect(f.sessions.open).toHaveBeenCalledExactlyOnceWith('destination')
    stop()
  })

  it('retains the selected child if its follow grant is revoked before opening', async () => {
    const f = fixture({
      projection: { lastUsed: { provider: 'native', model: 'old' }, next: { provider: 'acp-codex', model: 'new' } },
    })
    const stop = f.coordinator.start()
    await settle()
    f.childReadable.set(false)
    await f.coordinator.confirm()
    expect(f.coordinator.getSnapshot().pending?.failure?.phase).toBe('open-destination')
    expect(f.sessions.open).not.toHaveBeenCalled()
    f.childReadable.set(true)
    await f.coordinator.confirm()
    expect(f.sessions.create).toHaveBeenCalledOnce()
    expect(f.select).toHaveBeenCalledTimes(2)
    expect(f.sessions.open).toHaveBeenCalledExactlyOnceWith('destination')
    stop()
  })

  it('recovers a late blank after withdrawal only once the Host confirms its requested identity', async () => {
    const f = fixture({
      projection: { lastUsed: { provider: 'native', model: 'old' }, next: { provider: 'acp-devin', model: 'new' } },
    })
    const stop = f.coordinator.start()
    await settle()
    let requested = ''
    const lost = Promise.withResolvers<string>()
    f.sessions.create.mockImplementationOnce(function (...args: unknown[]) {
      requested = (args[0] as { sessionId: string }).sessionId
      return lost.promise
    })
    const listing = f.remote.session.list
    listing.mockRejectedValueOnce(new Error('disconnected'))
    const confirming = f.coordinator.confirm()
    await vi.waitFor(() => expect(requested).not.toBe(''))
    f.routes.set({ providers: [], historicalProviders: ['acp-devin'] })
    lost.reject(new Error('no create response'))
    await confirming
    const entry = { id: requested, blank: true, cwd: '/tmp' }
    listing.mockRejectedValueOnce(new Error('still disconnected'))
    f.list.set({ byId: { ...f.list.getSnapshot().byId, [requested]: entry } })
    await vi.waitFor(() => expect(listing).toHaveBeenCalledTimes(2))
    await settle()
    expect(f.coordinator.getSnapshot().created).toEqual([])
    listing.mockResolvedValueOnce({ ok: true, value: { items: [{ sessionId: requested, blank: true }] } })
    f.list.set({ ...f.list.getSnapshot() })
    await vi.waitFor(() =>
      expect(f.coordinator.getSnapshot().created).toEqual([{ source: 'session-1', child: requested }]),
    )
    expect(f.sessions.create).toHaveBeenCalledOnce()
    expect(f.sessions.open).not.toHaveBeenCalled()
    stop()
  })

  it('does not display a stale decision after restoring the source', async () => {
    const f = fixture()
    const restored = Promise.withResolvers<{ ok: boolean }>()
    f.select.mockReturnValueOnce(restored.promise)
    const stop = f.coordinator.start()
    f.projection.set({
      lastUsed: { provider: 'native', model: 'model-a' },
      next: { provider: 'acp-devin', model: 'new' },
    })
    f.routes.set({ providers: ['acp-codex'], historicalProviders: ['acp-devin'] })
    restored.resolve({ ok: true })
    await settle()
    expect(f.coordinator.getSnapshot().pending).toBeNull()
    expect(f.sessions.create).not.toHaveBeenCalled()
    stop()
  })

  it('returns an identity-stable external snapshot', () => {
    const f = fixture()
    expect(f.coordinator.getSnapshot()).toBe(f.coordinator.getSnapshot())
  })

  it('adopts ACP directly for a blank session and does not open a modal', () => {
    const f = fixture({
      row: { blank: true },
      projection: { lastUsed: null, next: { provider: 'acp-codex', model: 'gpt' } },
    })
    const stop = f.coordinator.start()
    expect(f.coordinator.getSnapshot().pending).toBeNull()
    stop()
  })

  it.each([undefined, '/live-checkout'])(
    'uses the current local directory of an ungrouped history (live %s)',
    async (liveCwd) => {
      const f = fixture({
        ...(liveCwd && { liveCwd }),
        listedCwd: '/listed-checkout',
        projection: { lastUsed: null, next: null },
      })
      const stop = f.coordinator.start()
      f.projection.set({ lastUsed: null, next: { provider: 'acp-codex', model: 'gpt' } })
      await settle()
      await f.coordinator.confirm()
      expect(f.sessions.create).toHaveBeenCalledExactlyOnceWith({
        sessionId: expect.any(String),
        cwd: liveCwd ?? '/listed-checkout',
      })
      stop()
    },
  )

  it('requires confirmation when historical state has no committed source model', async () => {
    const f = fixture({
      row: { blank: false },
      projection: { lastUsed: null, next: null },
    })
    const stop = f.coordinator.start()
    expect(f.coordinator.getSnapshot().pending).toBeNull()

    f.projection.set({ lastUsed: null, next: { provider: 'acp-codex', model: 'gpt' } })
    await settle()

    const pending = f.coordinator.getSnapshot().pending
    expect(pending?.ticket.sourceSelection).toBeUndefined()
    expect(pending?.ticket.sourceAlreadyRestored).toBeUndefined()
    expect(pending?.ticket.targetSelection).toEqual({ provider: 'acp-codex', model: 'gpt' })
    expect(pending?.confirmable).toBe(true)
    expect(f.select).not.toHaveBeenCalled()

    await f.coordinator.confirm()

    expect(f.sessions.create).toHaveBeenCalledTimes(1)
    expect(f.select).toHaveBeenCalledWith({
      sessionId: 'destination',
      provider: 'acp-codex',
      model: 'gpt',
    })
    expect(f.sessions.open).toHaveBeenCalledExactlyOnceWith('destination')
    expect(f.coordinator.getSnapshot().pending).toBeNull()
    expect(transactionStatesOf(f.coordinator).has(pending!.ticket.key)).toBe(false)
    stop()
  })

  it('offers to open the published child outside its workspace after attachment fails', async () => {
    const f = fixture({ projection: { lastUsed: null, next: null } })
    const stop = f.coordinator.start()
    f.projection.set({ lastUsed: null, next: { provider: 'acp-codex', model: 'gpt' } })
    await settle()
    f.sessions.create.mockRejectedValueOnce(
      new SessionCreateError(
        new RemoteError('session/workspace-attach-failed', 'attachment failed', {
          sessionId: 'ungrouped' as never,
          workspaceId: 'workspace' as never,
        }),
        undefined,
      ),
    )
    await f.coordinator.confirm()
    expect(f.coordinator.getSnapshot().pending?.failure?.phase).toBe('ungrouped-destination')
    expect(f.select).not.toHaveBeenCalled()
    expect(f.sessions.open).not.toHaveBeenCalled()
    await f.coordinator.confirm()
    expect(f.sessions.create).toHaveBeenCalledOnce()
    expect(f.select).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'ungrouped',
      provider: 'acp-codex',
      model: 'gpt',
    })
    expect(f.sessions.open).toHaveBeenCalledExactlyOnceWith('ungrouped')
    stop()
  })

  it.each([false, true])(
    'can dismiss an unknown-source transition without inventing a rollback model (failed confirm: %s)',
    async (failConfirm) => {
      const f = fixture({
        row: { blank: false },
        projection: { lastUsed: null, next: null },
      })
      const stop = f.coordinator.start()
      f.projection.set({ lastUsed: null, next: { provider: 'acp-codex', model: 'gpt' } })
      await settle()

      const key = f.coordinator.getSnapshot().pending!.ticket.key
      if (failConfirm) {
        f.select.mockResolvedValueOnce({
          ok: false,
          error: { message: 'destination selection failed' },
        })
        await f.coordinator.confirm()
        expect(transactionStatesOf(f.coordinator).has(key)).toBe(true)
      }

      await f.coordinator.cancel()

      expect(f.coordinator.getSnapshot().pending).toBeNull()
      expect(transactionStatesOf(f.coordinator).has(key)).toBe(false)
      expect(f.select).toHaveBeenCalledTimes(failConfirm ? 1 : 0)
      expect(f.sessions.create).toHaveBeenCalledTimes(failConfirm ? 1 : 0)
      expect(f.sessions.open).not.toHaveBeenCalled()
      expect(f.projection.getSnapshot().next).toEqual({ provider: 'acp-codex', model: 'gpt' })
      stop()
    },
  )

  it('restores the used ACP model and waits for explicit independent-session confirmation', async () => {
    const f = fixture({
      projection: {
        lastUsed: { provider: 'acp-codex', model: 'old' },
        next: { provider: 'acp-codex', model: 'new' },
      },
    })
    const stop = f.coordinator.start()
    await settle()
    expect(f.coordinator.getSnapshot().pending?.reason).toBe('model-switch')
    expect(f.remote.session.selectModel).not.toHaveBeenCalled()
    expect(f.remote.dshAcp.restoreHandoffSource).toHaveBeenCalledExactlyOnceWith(
      'session-1',
      { provider: 'acp-codex', model: 'old' },
      { provider: 'acp-codex', model: 'new' },
    )
    expect(f.select).toHaveBeenCalledWith({
      sessionId: 'session-1',
      provider: 'acp-codex',
      model: 'old',
    })
    expect(f.sessions.create).not.toHaveBeenCalled()
    await f.coordinator.confirm()
    expect(f.sessions.create).toHaveBeenCalledTimes(1)
    expect(f.select).toHaveBeenLastCalledWith(expect.objectContaining({ provider: 'acp-codex', model: 'new' }))
    expect(f.sessions.open).toHaveBeenCalledTimes(1)
    stop()
  })

  it('does not let a stale standard roster entry enable in-place switching for a retired preset', async () => {
    const used = { provider: 'acp-codex', model: 'old' }
    const next = { ...used, model: 'new' }
    const f = fixture({
      livePreset: 'acp-adapter',
      row: { blank: false, agentPreset: 'standard' },
      projection: { lastUsed: used, next: used },
    })
    f.routes.set({ providers: [used.provider], switchableProviders: [used.provider], historicalProviders: [] })
    const stop = f.coordinator.start()
    f.projection.set({ lastUsed: used, next })
    await settle()
    expect(f.coordinator.getSnapshot().pending?.ticket).toMatchObject({ sourceSelection: used, targetSelection: next })
    expect(f.select).toHaveBeenCalledWith({ sessionId: 'session-1', ...used })
    expect(f.sessions.create).not.toHaveBeenCalled()
    stop()
  })

  it('requires a handoff without a verified switch or concrete model identities', () => {
    const route = { provider: 'acp-codex', model: 'a' }
    const next = { ...route, model: 'b' }
    expect(
      shouldConfirmBackendTransition(
        { lastUsed: route, next, blank: false, preset: 'chat', canSwitchSessionModel: true },
        owns,
      ),
    ).toBe(true)
    for (const preset of [undefined, 'standard', 'cordis', 'ptc', 'minimal', 'custom'])
      expect(shouldConfirmBackendTransition({ lastUsed: route, next, blank: false, preset }, owns)).toBe(true)
    const current = { ...route, model: ACP_CURRENT_CONFIG_MODEL_ID }
    for (const [source, target] of [
      [route, current],
      [current, next],
    ] as const)
      expect(
        shouldConfirmBackendTransition(
          { lastUsed: source, next: target, blank: false, preset: 'standard', canSwitchSessionModel: true },
          owns,
        ),
      ).toBe(true)
  })

  it.each(['standard', 'cordis', 'ptc', 'minimal'])(
    'continues named or Agent-managed sessions with the same verified Agent in %s and hands off other providers',
    async (preset) => {
      for (const model of ['small', ACP_AGENT_MANAGED_MODEL_ID]) {
        const source = { provider: 'acp-buddy', model }
        const target = { ...source, model: 'large' }
        const f = fixture({ livePreset: preset, projection: { lastUsed: source, next: source } })
        f.routes.set({ providers: [source.provider], switchableProviders: [source.provider], historicalProviders: [] })
        const stop = f.coordinator.start()
        f.projection.set({ lastUsed: source, next: target })
        await settle()
        expect(f.coordinator.getSnapshot().pending).toBeNull()
        expect(f.select).not.toHaveBeenCalled()
        f.projection.set({ lastUsed: source, next: { provider: 'native', model: 'native' } })
        await settle()
        expect(f.coordinator.getSnapshot().pending?.ticket.sourceSelection).toEqual(target)
        expect(f.select).toHaveBeenCalledWith({ sessionId: 'session-1', ...target })
        stop()
      }
    },
  )

  it.each([true, false])(
    'uses only the original confirmed model when cancelling a cross-backend legacy choice (%s)',
    async (confirmed) => {
      const source = { provider: 'acp-buddy', model: ACP_AGENT_MANAGED_MODEL_ID }
      const f = fixture({ livePreset: 'standard', projection: { lastUsed: source, next: source } })
      f.routes.set({ providers: [source.provider], switchableProviders: [source.provider], historicalProviders: [] })
      if (!confirmed)
        f.remote.dshAcp.agentSessionSnapshot.mockResolvedValue({
          ok: true,
          value: { sessionId: 'session-1', profileId: 'buddy', managedModel: { confirmed: null } },
        })
      const stop = f.coordinator.start()
      f.projection.set({ lastUsed: source, next: { provider: 'native', model: 'inference' } })
      await vi.waitFor(() => expect(f.coordinator.getSnapshot().pending).not.toBeNull())
      expect(f.coordinator.getSnapshot().pending?.ticket.sourceSelection).toEqual(
        confirmed ? { provider: source.provider, model: 'large' } : undefined,
      )
      if (confirmed)
        expect(f.select).toHaveBeenCalledWith({
          sessionId: 'session-1',
          provider: source.provider,
          model: 'large',
        })
      else expect(f.select).not.toHaveBeenCalled()
      stop()
    },
  )

  it('rechecks a capability discovered by the first native catalog probe before showing a handoff', async () => {
    const source = { provider: 'acp-buddy', model: 'small' }
    const f = fixture({ livePreset: 'standard', projection: { lastUsed: source, next: source } })
    const registered = {
      providers: [source.provider],
      historicalProviders: [],
      generations: { [source.provider]: '1' },
    }
    f.routes.set(registered)
    f.remote.dshAcp.ownedProviderRoutes.mockResolvedValue({
      ok: true,
      value: { ...registered, switchableProviders: [source.provider] },
    })
    const stop = f.coordinator.start()
    f.projection.set({ lastUsed: source, next: { ...source, model: 'large' } })
    await settle()
    expect(f.remote.dshAcp.ownedProviderRoutes).toHaveBeenCalledOnce()
    expect(f.coordinator.getSnapshot().pending).toBeNull()
    expect(f.select).not.toHaveBeenCalled()
    stop()
  })

  it('leaves selection on a native Teams child to its authorized member controller', async () => {
    const source = { provider: 'acp-buddy', model: 'small' }
    const target = { ...source, model: 'large' }
    const f = fixture({
      row: { origin: 'subagent', blank: false, agentPreset: 'standard' },
      projection: { lastUsed: source, next: source },
    })
    f.routes.set({ providers: [source.provider], switchableProviders: [source.provider], historicalProviders: [] })
    const stop = f.coordinator.start()
    f.projection.set({ lastUsed: source, next: target })
    await settle()
    expect(f.coordinator.getSnapshot().pending).toBeNull()
    expect(f.select).not.toHaveBeenCalled()
    stop()
  })

  it('keeps reasoning-only changes and unowned routes outside the model-switch exit', () => {
    expect(
      shouldConfirmBackendTransition(
        {
          lastUsed: { provider: 'acp-codex', model: 'same' },
          next: { provider: 'acp-codex', model: 'same', reasoningEffort: 'high' },
          blank: false,
        },
        owns,
      ),
    ).toBe(false)
    expect(
      shouldConfirmBackendTransition(
        { lastUsed: { provider: 'acp-other', model: 'a' }, next: { provider: 'acp-other', model: 'b' }, blank: false },
        () => false,
      ),
    ).toBe(false)
  })

  it('does not restore a previously pending unsupported ACP model', async () => {
    const f = fixture({
      projection: { lastUsed: { provider: 'acp-codex', model: 'used' }, next: { provider: 'acp-codex', model: 'bad' } },
    })
    const stop = f.coordinator.start()
    await settle()
    await f.coordinator.cancel()
    f.projection.set({
      lastUsed: { provider: 'acp-codex', model: 'used' },
      next: { provider: 'acp-codex', model: 'another' },
    })
    await settle()
    expect(f.coordinator.getSnapshot().pending?.ticket.sourceSelection?.model).toBe('used')
    expect(f.sessions.create).not.toHaveBeenCalled()
    stop()
  })

  it('cancels a later cross-profile switch back to the latest visible selection', async () => {
    const f = fixture({
      projection: {
        lastUsed: { provider: 'acp-codex', model: 'GPT-5.4-Mini', reasoningEffort: 'low' },
        next: { provider: 'acp-codex', model: 'GPT-5.4-Mini', reasoningEffort: 'low' },
      },
    })
    const stop = f.coordinator.start()
    f.projection.set({
      lastUsed: { provider: 'acp-codex', model: 'GPT-5.4-Mini', reasoningEffort: 'low' },
      next: { provider: 'acp-codex', model: 'GPT-5.4-Mini', reasoningEffort: 'medium' },
    })
    f.projection.set({
      lastUsed: { provider: 'acp-codex', model: 'GPT-5.4-Mini', reasoningEffort: 'low' },
      next: { provider: 'acp-devin', model: 'Devin' },
    })
    await settle()
    expect(f.coordinator.getSnapshot().pending?.ticket.sourceSelection).toEqual({
      provider: 'acp-codex',
      model: 'GPT-5.4-Mini',
      reasoningEffort: 'medium',
    })
    await f.coordinator.cancel()
    expect(f.select).toHaveBeenCalledWith({
      sessionId: 'session-1',
      provider: 'acp-codex',
      model: 'GPT-5.4-Mini',
      reasoningEffort: 'medium',
    })
    expect(f.sessions.create).not.toHaveBeenCalled()
    stop()
  })

  it('restores the source before exposing one pending decision and keeps it across navigation', async () => {
    const f = fixture({
      projection: {
        lastUsed: { provider: 'native', model: 'old' },
        next: { provider: 'acp-codex', model: 'new' },
      },
    })
    const stop = f.coordinator.start()
    expect(f.coordinator.getSnapshot().pending).toBeNull()
    await settle()
    const pending = f.coordinator.getSnapshot().pending
    expect(pending?.ticket.sourceSessionId).toBe('session-1')
    expect(f.select).toHaveBeenCalledWith({
      sessionId: 'session-1',
      provider: 'native',
      model: 'old',
    })
    f.list.set({
      byId: { 'session-2': { id: 'session-2', blank: true, cwd: '/tmp' } },
    })
    expect(f.coordinator.getSnapshot().pending?.ticket.sourceSessionId).toBe('session-1')
    stop()
  })

  it('does not read modelDirectories while observing a native or ACP transition', () => {
    const f = fixture({
      projection: {
        lastUsed: { provider: 'native', model: 'old' },
        next: { provider: 'acp-codex', model: 'new' },
      },
    })
    const stop = f.coordinator.start()
    expect(f.modelDirectories).not.toHaveBeenCalled()
    stop()
  })

  it('restores a no-location transition before exposing a non-confirmable decision', async () => {
    const f = fixture({
      row: { blank: false, cwd: null },
      projection: {
        lastUsed: { provider: 'native', model: 'old' },
        next: { provider: 'acp-codex', model: 'new' },
      },
    })
    const stop = f.coordinator.start()
    await settle()
    expect(f.coordinator.getSnapshot().pending?.confirmable).toBe(false)
    await f.coordinator.confirm()
    expect(f.sessions.create).not.toHaveBeenCalled()
    expect(f.select).toHaveBeenCalledWith({
      sessionId: 'session-1',
      provider: 'native',
      model: 'old',
    })
    stop()
  })

  it('does not leave a second decision after a failed source rollback', async () => {
    const f = fixture({
      projection: {
        lastUsed: { provider: 'native', model: 'old' },
        next: { provider: 'acp-codex', model: 'new' },
      },
    })
    const selectModel = f.select
    selectModel.mockResolvedValueOnce({ ok: false, error: { message: 'rollback failed' } })
    const stop = f.coordinator.start()
    await settle()
    expect(f.coordinator.getSnapshot().pending?.failure).toEqual({
      phase: 'restore-source',
      message: 'rollback failed',
    })
    expect(selectModel).toHaveBeenCalledTimes(1)
    stop()
  })

  it.each([
    ['create-unknown', 'create'],
    ['select-destination', 'select'],
    ['open-destination', 'open'],
  ] as const)('retains the structured %s failure for localized UI handling', async (phase, failedStep) => {
    const f = fixture({
      projection: {
        lastUsed: { provider: 'native', model: 'old' },
        next: { provider: 'acp-codex', model: 'new' },
      },
    })
    if (failedStep === 'create') f.sessions.create.mockRejectedValueOnce(new Error('CREATE_DIAGNOSTIC'))
    if (failedStep === 'select')
      f.select
        .mockResolvedValueOnce({ ok: true })
        .mockResolvedValueOnce({ ok: false, error: { message: 'SELECT_DIAGNOSTIC' } })
    if (failedStep === 'open')
      f.sessions.open.mockImplementationOnce(() => {
        throw new Error('OPEN_DIAGNOSTIC')
      })
    const stop = f.coordinator.start()
    await settle()
    await f.coordinator.confirm()
    expect(f.coordinator.getSnapshot().pending?.failure).toMatchObject({ phase })
    stop()
  })

  it('observes a retained sidebar independently and queues simultaneous decisions without mixing their sources', async () => {
    const f = fixture()
    const child = observable({
      lastUsed: { provider: 'native', model: 'child-old' },
      next: { provider: 'native', model: 'child-old' },
    })
    f.bindings.set('child', { session: { workingDirectory: () => undefined, projections: { faceOf: () => child } } })
    f.list.set({ byId: { ...f.list.getSnapshot().byId, child: { id: 'child', blank: false, cwd: '/child' } } })
    const stop = f.coordinator.start()
    child.set({
      lastUsed: { provider: 'native', model: 'child-old' },
      next: { provider: 'acp-devin', model: 'child-new' },
    })
    f.projection.set({
      lastUsed: { provider: 'native', model: 'model-a' },
      next: { provider: 'acp-codex', model: 'parent-new' },
    })
    await settle()
    expect(f.select).toHaveBeenCalledWith({
      sessionId: 'child',
      provider: 'native',
      model: 'child-old',
    })
    expect(f.select).toHaveBeenCalledWith({
      sessionId: 'session-1',
      provider: 'native',
      model: 'model-a',
    })
    expect(f.coordinator.getSnapshot().pending?.ticket.sourceSessionId).toBe('child')
    await f.coordinator.cancel()
    expect(f.coordinator.getSnapshot().pending?.ticket.sourceSessionId).toBe('session-1')
    await f.coordinator.confirm()
    expect(f.sessions.open).toHaveBeenCalledTimes(1)
    expect(f.coordinator.getSnapshot().pending).toBeNull()
    stop()
  })

  it('does not reopen a released sidebar or publish a late decision from its old binding', async () => {
    const f = fixture()
    let restore!: (value: { ok: boolean }) => void
    f.select.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          restore = resolve
        }),
    )
    const stop = f.coordinator.start()
    f.projection.set({
      lastUsed: { provider: 'native', model: 'model-a' },
      next: { provider: 'acp-codex', model: 'new' },
    })
    f.bindings.clear()
    f.list.set({ ...f.list.getSnapshot() })
    restore({ ok: true })
    await settle()
    expect(f.coordinator.getSnapshot().pending).toBeNull()
    f.projection.set({
      lastUsed: { provider: 'native', model: 'model-a' },
      next: { provider: 'acp-devin', model: 'another' },
    })
    expect(f.select).toHaveBeenCalledTimes(1)
    stop()
  })
})
