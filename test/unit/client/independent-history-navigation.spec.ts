import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { ConversationNavigation } from '../../../src/client/coordinator/conversation-navigation.ts'
import { SessionCreateError } from '@deepseek-ai/dsh-api-session-controller/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import {
  DefaultPresetRepair,
  independentSessionNavigation,
  readDefaultAgentPreset,
  reconcileIndependentChild,
  sourcePresetUnavailable,
} from '../../../src/client/coordinator/native-session-navigation.ts'

const source = SessionId('history')
const child = SessionId('created')

const current = () => true

class Conversation {
  session = source
  sidebar: boolean | 'stale' = true
  isConnected = true
  getClientRects = () => [{}]
  ownerDocument = { visibilityState: 'visible' }
  target = { paneId: 'previous', host: 'dock', tabId: 'chat', occurrence: {}, navigationRevision: 0 }
  getAttribute = (key: string) => (key === 'data-conversation-session' ? this.session : null)
  closest = (key: string) => (key === '[data-conversation-session]' || this.sidebar ? this : null)
}

function navigationFixture() {
  const openResource = vi.fn()
  const openSession = vi.fn()
  const state = { displayed: 'main', mayFollow: true, valid: true }
  const sidebarRight = {
    mounted: { getSnapshot: () => state.displayed },
    focusedTarget: (element: Conversation) => (element.sidebar === true ? { ...element.target } : undefined),
    isTargetCurrent: () => state.valid,
    openResource,
  }
  const navigation = new ConversationNavigation({
    get: (service: string) =>
      service === 'remoteAccess' ? { source: () => ({ getSnapshot: () => state.mayFollow }) } : undefined,
    sidebarRight,
    uiWorkspace: { openSession },
  } as never)
  let focus!: (target: Conversation) => void
  const ownerDocument = {
    defaultView: { Element: Conversation },
    addEventListener: (event: string, listener: (ev: object) => void) => {
      if (event === 'focusin') focus = (target) => listener({ target })
    },
    removeEventListener: vi.fn(),
  }
  const detach = navigation.attachDocument({ ownerDocument } as never)
  const origin = new Conversation()
  focus(origin)
  const create = vi.fn(async () => child)
  const start = independentSessionNavigation(
    { create },
    () => ({ cwd: '/work' }),
    navigation.from,
    async () => 'missing',
  )
  return {
    origin,
    state,
    create,
    focus,
    start: () => start(source, current, 'create'),
    openResource,
    openSession,
    detach,
  }
}

it('follows the originating tab through a move or float even when focus shifts during creation', async () => {
  const f = navigationFixture()
  const other = new Conversation()
  other.target.paneId = 'other'
  const moved = f.start()
  f.focus(other)
  f.origin.target.paneId = 'next'
  expect(await moved).toBe('idle')
  expect(f.openResource).toHaveBeenLastCalledWith(expect.any(String), { kind: 'subagentchat', paneId: 'next' })
  f.focus(f.origin)
  const floated = f.start()
  other.session = SessionId('another')
  f.focus(other)
  f.origin.target.host = 'float'
  expect(await floated).toBe('idle')
  expect(f.openResource).toHaveBeenLastCalledWith(expect.any(String), { kind: 'subagentchat', destination: 'float' })
  expect(f.openSession).not.toHaveBeenCalled()
  f.detach?.()
})

it.each(['close', 'reopen', 'navigate', 'hidden', 'reuse', 'stale', 'revoke', 'switch'])(
  'blocks a stale destination (%s) and lets an explicit retry reuse the child in its own pane',
  async (change) => {
    const f = navigationFixture()
    const pending = f.start()
    if (change === 'close') f.origin.isConnected = false
    if (change === 'reopen') f.origin.target.occurrence = {}
    if (change === 'navigate') f.origin.target.navigationRevision++
    if (change === 'hidden') f.origin.ownerDocument.visibilityState = 'hidden'
    if (change === 'reuse') f.origin.session = SessionId('another')
    if (change === 'stale') f.state.valid = false
    if (change === 'revoke') f.state.mayFollow = false
    if (change === 'switch') f.state.displayed = 'another'
    expect(await pending).toBe('open-failed')
    expect(f.openResource).not.toHaveBeenCalled()
    expect(f.openSession).not.toHaveBeenCalled()
    f.state.valid = f.state.mayFollow = true
    const retry = new Conversation()
    retry.target.paneId = 'retry'
    f.focus(retry)
    expect(await f.start()).toBe('idle')
    expect(f.openResource).toHaveBeenCalledExactlyOnceWith('dsh-resource://subagentchat/session/created', {
      kind: 'subagentchat',
      paneId: 'retry',
    })
    expect(f.create).toHaveBeenCalledOnce()
    f.detach?.()
  },
)

it('keeps a main-view action in the main view when a sidebar copy gains focus', async () => {
  const f = navigationFixture()
  f.state.displayed = source
  f.origin.sidebar = false
  const pending = f.start()
  f.focus(new Conversation())
  expect(await pending).toBe('idle')
  expect(f.openSession).toHaveBeenCalledExactlyOnceWith(child)
  expect(f.openResource).not.toHaveBeenCalled()
  f.detach?.()
})

it('never falls back to the main session from a stale sidebar copy of that session', async () => {
  const f = navigationFixture()
  f.state.displayed = source
  f.origin.sidebar = 'stale'
  expect(await f.start()).toBe('open-failed')
  expect(f.openSession).not.toHaveBeenCalled()
  expect(f.openResource).not.toHaveBeenCalled()
  f.detach?.()
})

it('reads the current associated preset roster and leaves availability to the Host when unavailable', async () => {
  const list = vi
    .fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValue({
      ok: true,
      value: {
        presets: [
          { id: 'default', isDefault: true },
          { id: 'old', broken: true },
        ],
      },
    })
  const get = vi.fn().mockReturnValueOnce(undefined).mockReturnValueOnce({}).mockReturnValue({ list })
  const ctx = { get } as never
  expect(await readDefaultAgentPreset(ctx)).toBeUndefined()
  expect(await sourcePresetUnavailable(ctx, 'missing')).toBe(false)
  expect(await sourcePresetUnavailable(ctx, 'old')).toBe(false)
  expect(await readDefaultAgentPreset(ctx)).toBe('default')
  expect(await sourcePresetUnavailable(ctx, 'old')).toBe(true)
  expect(await sourcePresetUnavailable(ctx, 'default')).toBe(false)
  expect(await sourcePresetUnavailable(ctx, 'unknown')).toBe(true)
  expect(new Set(get.mock.calls.map(([name]) => name))).toEqual(new Set(['remote:agentPresets']))
})

it('opens the known ungrouped child only on request after a workspace attachment failure', async () => {
  const create = vi.fn().mockRejectedValue(
    new SessionCreateError(
      new RemoteError('session/workspace-attach-failed', 'offline', {
        sessionId: child,
        workspaceId: 'workspace' as never,
      }),
      undefined,
    ),
  )
  const open = vi.fn().mockImplementationOnce(() => {
    throw new Error('offline')
  })
  const start = independentSessionNavigation(
    { create },
    () => ({ workspaceId: 'workspace' }),
    () => open,
    async () => 'missing',
  )
  expect(await start(source, current, 'create')).toBe('ungrouped')
  expect(open).not.toHaveBeenCalled()
  expect(await start(source, current, 'open-existing')).toBe('ungrouped-open-failed')
  expect(await start(source, current, 'open-existing')).toBe('idle')
  expect(create).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'workspace', sessionId: expect.any(String) })
  expect(open.mock.calls).toEqual([[child], [child]])
})

it('retries opening the exact published destination without creating it again', async () => {
  const create = vi.fn().mockResolvedValue(child)
  const open = vi.fn().mockImplementationOnce(() => {
    throw new Error('offline')
  })
  const start = independentSessionNavigation(
    { create },
    () => ({ cwd: '/work' }),
    () => open,
    async () => 'missing',
  )
  expect(await start(source, current, 'create')).toBe('open-failed')
  expect(await start(source, current, 'create')).toBe('idle')
  expect(create).toHaveBeenCalledExactlyOnceWith({ cwd: '/work', sessionId: expect.any(String) })
  expect(open.mock.calls).toEqual([[child], [child]])
})

it('does not open a stale child and reuses it if the user returns and asks again', async () => {
  const created = Promise.withResolvers<typeof child>()
  const create = vi.fn().mockReturnValue(created.promise)
  const open = vi.fn()
  const start = independentSessionNavigation(
    { create },
    () => ({ cwd: '/work' }),
    () => open,
    async () => 'missing',
  )
  let selected = true
  const first = start(source, () => selected, 'create')
  await start(source, current, 'create')
  selected = false
  created.resolve(child)
  await first
  await start(source, () => false, 'create')
  expect(open).not.toHaveBeenCalled()
  await start(source, current, 'create')
  expect(open).toHaveBeenCalledExactlyOnceWith(child)
  expect(create).toHaveBeenCalledOnce()
})

it('reconciles the preallocated identity after a lost create response', async () => {
  const create = vi.fn().mockRejectedValue(new Error('transport closed'))
  const reconcile = vi.fn().mockResolvedValue('created')
  const open = vi.fn()
  const start = independentSessionNavigation(
    { create },
    () => ({ workspaceId: 'workspace' }),
    () => open,
    reconcile,
  )
  expect(await start(source, current, 'create')).toBe('create-unknown')
  const requested = create.mock.calls[0]![0].sessionId
  expect(await start(source, current, 'create')).toBe('idle')
  expect(open).toHaveBeenCalledExactlyOnceWith(requested)
  expect(create).toHaveBeenCalledOnce()
  expect(reconcile).toHaveBeenCalledExactlyOnceWith(requested, { workspaceId: 'workspace' })
})

it('only checks a lost create until the Host publishes the child, including when a ready cache survives a failed pull', async () => {
  const create = vi.fn().mockRejectedValue(new Error('transport closed'))
  const list = vi.fn().mockResolvedValue({ ok: true, value: { items: [] } })
  const projections = vi.fn().mockResolvedValue({ ok: true, value: null })
  const ctx = {
    remote: { session: { list, projections } },
    get: () => ({
      source: () => ({ getSnapshot: () => true }),
      list: { getSnapshot: () => ({ phase: 'ready', byId: {} }) },
    }),
  }
  const open = vi.fn()
  const start = independentSessionNavigation(
    { create },
    () => ({ cwd: '/work' }),
    () => open,
    (id, setup) => reconcileIndependentChild(ctx as never, id, setup),
  )
  expect(await start(source, current, 'create')).toBe('create-unknown')
  list.mockResolvedValueOnce({ ok: false, error: new Error('offline') })
  await expect(start(source, current, 'create')).rejects.toThrow('offline')
  expect(await start(source, current, 'create')).toBe('create-unknown')
  expect(create).toHaveBeenCalledOnce()
  const requested = create.mock.calls[0]![0].sessionId
  list.mockResolvedValueOnce({
    ok: true,
    value: { items: [{ sessionId: requested, blank: true, agentAvailable: true, cwd: '/work' }] },
  })
  expect(await start(source, current, 'create')).toBe('idle')
  expect(open).toHaveBeenCalledExactlyOnceWith(requested)
  expect(create).toHaveBeenCalledOnce()
})

it('keeps the same child for an explicitly recovered preset that failed after publishing a blank', async () => {
  const create = vi
    .fn()
    .mockRejectedValue(
      new SessionCreateError(
        new RemoteError('agent-preset/invalid', 'broken', { agentPreset: 'cordis', reason: 'unloaded' }),
        undefined,
      ),
    )
  const open = vi.fn()
  const repair = vi.fn(async (_repair, id) => id)
  const start = independentSessionNavigation(
    { create },
    () => ({ workspaceId: 'w', agentPreset: 'cordis' }),
    () => open,
    async () => 'ungrouped',
    async () => false,
    repair,
  )
  expect(await start(source, current, 'create')).toBe('preset-unavailable')
  const requested = create.mock.calls[0]![0].sessionId
  expect(await start(source, current, 'use-default')).toBe('ungrouped')
  expect(repair).toHaveBeenCalledExactlyOnceWith(expect.anything(), requested, current)
  expect(open).not.toHaveBeenCalled()
  expect(await start(source, current, 'open-existing')).toBe('idle')
  expect(create).toHaveBeenCalledOnce()
  expect(open).toHaveBeenCalledExactlyOnceWith(requested)
})

it.each(['agent-preset/not-found', 'agent-preset/invalid'] as const)(
  'offers an explicit default only after the Host refuses the recorded mode (%s)',
  async (code) => {
    const refused =
      code === 'agent-preset/not-found'
        ? new RemoteError(code, 'gone', { agentPreset: 'cordis', available: ['standard'] })
        : new RemoteError(code, 'broken', { agentPreset: 'cordis', reason: 'unloaded' })
    const create = vi.fn().mockRejectedValueOnce(new SessionCreateError(refused, undefined)).mockResolvedValue(child)
    const open = vi.fn()
    const start = independentSessionNavigation(
      { create },
      () => ({ workspaceId: 'w', agentPreset: 'cordis' }),
      () => open,
      async () => 'missing',
    )
    expect(await start(source, current, 'create')).toBe('preset-unavailable')
    expect(await start(source, current, 'create')).toBe('preset-unavailable')
    expect(create).toHaveBeenCalledExactlyOnceWith({
      sessionId: expect.any(String),
      workspaceId: 'w',
      agentPreset: 'cordis',
    })
    expect(open).not.toHaveBeenCalled()
    expect(await start(source, current, 'use-default')).toBe('idle')
    expect(create).toHaveBeenLastCalledWith({ sessionId: create.mock.calls[0]![0].sessionId, workspaceId: 'w' })
    expect(open).toHaveBeenCalledExactlyOnceWith(child)
  },
)

it.each([
  { blank: false, agentAvailable: true },
  { blank: true, running: true },
  { blank: true, origin: 'subagent' },
  { blank: true, parentSessionId: 'parent' },
])('refuses an existing child no longer available as an idle blank main session (%o)', async (row) => {
  const list = vi.fn().mockResolvedValue({ ok: true, value: { items: [{ sessionId: child, ...row }] } })
  const ctx = { remote: { session: { list } } }
  await expect(reconcileIndependentChild(ctx as never, child, { cwd: '/work' })).rejects.toThrow()
})

it('does not use a filtered list omission as proof of a blank or absent child', async () => {
  const list = async () => ({ ok: true, value: { items: [] } })
  const projections = vi.fn(async () => ({
    ok: true,
    value: { kind: 'sequenced', values: { sessionListMetadata: { blank: true, lastPromptAt: null } } },
  }))
  const ctx = {
    remote: { session: { list, projections } },
    get: () => ({ source: () => ({ getSnapshot: () => true }) }),
  }
  await expect(reconcileIndependentChild(ctx as never, child, { cwd: '/work' })).rejects.toThrow(
    'missing from the current list',
  )
})

it.each(['acknowledged', 'lost reply'] as const)(
  'refreshes a repaired blank before opening without recreating it (%s)',
  async (receipt) => {
    const create = vi.fn(async () => {
      if (receipt === 'lost reply') throw new Error('connection lost')
      return child
    })
    const refresh = vi.fn(async () => {})
    const sessions = {
      create,
      refresh,
      list: { getSnapshot: () => ({ byId: { [child]: { blank: refresh.mock.calls.length > 1 } } }) },
    }
    const values = { sessionListMetadata: { blank: true, lastPromptAt: null }, agentPreset: 'standard' }
    const projections = async () => ({ ok: true, value: { kind: 'sequenced', values } })
    const list = async () => ({
      ok: true,
      value: {
        items: [
          {
            sessionId: child,
            agentAvailable: create.mock.calls.length > 0,
            blank: create.mock.calls.length > 0,
            cwd: '/work',
            projections: { values },
          },
        ],
      },
    })
    const roster = { list: async () => ({ ok: true, value: { presets: [{ id: 'standard', isDefault: true }] } }) }
    const ctx = {
      remote: { session: { list, projections } },
      get: (name: string) => (name === 'sessions' ? sessions : roster),
    } as never
    const repair = new DefaultPresetRepair()
    if (receipt === 'lost reply') {
      await expect(repair.run(ctx, child, current)).rejects.toThrow('connection lost')
      expect(refresh).not.toHaveBeenCalled()
    }
    await expect(repair.run(ctx, child, current)).resolves.toBe(child)
    expect(create).toHaveBeenCalledExactlyOnceWith({ sessionId: child, cwd: '/work' })
    expect(refresh).toHaveBeenCalledTimes(2)
    expect(sessions.list.getSnapshot().byId[child]?.blank).toBe(true)
  },
)

it('uses exact cold blankness for mode repair and rejects a different published identity', async () => {
  const list = async () => ({
    ok: true,
    value: { items: [{ sessionId: child, blank: false, agentAvailable: false, running: false, cwd: '/work' }] },
  })
  const projections = async () => ({
    ok: true,
    value: { kind: 'sequenced', values: { sessionListMetadata: { blank: true, lastPromptAt: null } } },
  })
  const create = vi.fn().mockResolvedValue('other')
  const ctx = {
    remote: { session: { list, projections } },
    get: (name: string) => (name === 'sessions' ? { create } : undefined),
  }
  const repair = new DefaultPresetRepair()
  await expect(repair.run(ctx as never, child, current)).rejects.toThrow('could not reuse the original')
  await expect(repair.run(ctx as never, child, current)).rejects.toThrow('has not been confirmed')
  expect(create).toHaveBeenCalledExactlyOnceWith({ sessionId: child, cwd: '/work' })
})

it.each(['standard', 'minimal', 'cordis', 'private'])(
  'keeps the recorded ID when the Host hides %s from the picker',
  async (id) => {
    const value = {
      presets: [{ id: 'ptc', isDefault: true }],
      unavailable: {
        standard: { id: 'standard' },
        minimal: { id: 'minimal' },
        cordis: { id: 'standard' },
        private: { id: 'private' },
      },
    }
    const ctx = { get: () => ({ list: async () => ({ ok: true, value }) }) } as never
    const create = vi.fn(async () => child)
    const open = vi.fn()
    const start = independentSessionNavigation(
      { create },
      () => ({ workspaceId: 'w', agentPreset: id }),
      () => open,
      async () => 'missing',
      (preset) => sourcePresetUnavailable(ctx, preset),
    )
    expect(await start(source, current, 'create')).toBe('idle')
    expect(create).toHaveBeenCalledExactlyOnceWith({ workspaceId: 'w', agentPreset: id, sessionId: expect.any(String) })
    expect(open).toHaveBeenCalledExactlyOnceWith(child)
    expect(await readDefaultAgentPreset(ctx)).toBe('ptc')
  },
)

it.each(['gone', 'constructor', 'broken'])('requires a separate fallback decision for %s', async (id) => {
  const value = {
    presets: [
      { id: 'ptc', isDefault: true },
      { id: 'broken', broken: 'failed' },
    ],
    unavailable: { cordis: { id: 'standard' } },
  }
  const ctx = { get: () => ({ list: async () => ({ ok: true, value }) }) } as never
  const create = vi.fn(async () => child)
  const open = vi.fn()
  const start = independentSessionNavigation(
    { create },
    () => ({ cwd: '/project', agentPreset: id }),
    () => open,
    async () => 'missing',
    (preset) => sourcePresetUnavailable(ctx, preset),
  )
  expect(await start(source, current, 'create')).toBe('preset-unavailable')
  expect(await start(source, current, 'create')).toBe('preset-unavailable')
  expect(create).not.toHaveBeenCalled()
  expect(open).not.toHaveBeenCalled()
  expect(await start(source, current, 'use-default')).toBe('idle')
  expect(create).toHaveBeenCalledExactlyOnceWith({ cwd: '/project', sessionId: expect.any(String) })
  expect(open).toHaveBeenCalledExactlyOnceWith(child)
})
