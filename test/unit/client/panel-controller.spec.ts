import { describe, expect, it, vi } from 'vitest'
import { AcpPanelController, type AcpPanelControllerDeps } from '../../../src/client/data/controller.ts'
import { createAcpPanelStore } from '../../../src/client/data/stores/panel-store.ts'
import {
  draftFromAgent,
  dropMaskedEnvKey,
  editAgentDraft,
  emptyDraft,
  type AcpAgentConfig,
  type AcpProviderHealth,
} from '../../../src/client/data/logic.ts'
import type { AcpHealthRequest, AcpHealthView } from '../../../src/contract/remote.ts'

it('pins the verified reviewer and opts in atomically, refusing stale catalogs and identities', async () => {
  const selection = { profileId: 'generic', model: 'work/fast', identity: '0123456789abcdef' }
  const health = vi.fn().mockResolvedValue({
    ok: true,
    value: view([
      {
        ...row('generic', '2.3.2'),
        reviewIdentity: selection.identity,
        openCodeReviewModels: [{ id: selection.model, name: 'Fast' }],
      },
    ]),
  })
  const { controller, mutate } = panel(health)
  expect(await controller.selectReviewModel(selection, true)).toBe('refused')
  await controller.refreshHealth()
  expect(await controller.selectReviewModel({ ...selection, model: 'work/missing' }, true)).toBe('refused')
  expect(await controller.selectReviewModel({ ...selection, identity: '1111111111111111' }, true)).toBe('refused')
  await controller.selectReviewModel(selection, true)
  await controller.setAiApproval(false)
  expect(mutate.mock.calls).toEqual([
    [
      [
        { op: 'set', path: ['reviewSelection'], value: selection },
        { op: 'set', path: ['aiApproval'], value: true },
        { op: 'set', path: ['highRiskAction'], value: 'deny' },
      ],
      1,
    ],
    [[{ op: 'set', path: ['aiApproval'], value: false }], 1],
  ])
  expect(health).toHaveBeenCalledTimes(1)
  controller.dispose()
})

it('pins a native route independently of ACP profiles and rejects a withdrawn or substituted model', async () => {
  const selection = { profileId: 'dsh:provider', model: 'review-small', identity: '0123456789abcdef' }
  const nativeReviewCatalogs = [
    {
      profileId: selection.profileId,
      name: 'Local',
      identity: selection.identity,
      models: [{ id: selection.model, name: 'Small' }],
    },
  ]
  const health = vi
    .fn()
    .mockResolvedValueOnce({ ok: true, value: { ...view([]), nativeReviewCatalogs } })
    .mockResolvedValue({ ok: true, value: view([]) })
  const { controller, mutate } = panel(health)
  await controller.refreshHealth()
  expect(await controller.selectReviewModel({ ...selection, identity: '1111111111111111' }, true)).toBe('refused')
  expect(await controller.selectReviewModel({ ...selection, model: 'absent' }, true)).toBe('refused')
  await controller.selectReviewModel(selection, true)
  expect(mutate).toHaveBeenCalledWith(
    [
      { op: 'set', path: ['reviewSelection'], value: selection },
      { op: 'set', path: ['aiApproval'], value: true },
      { op: 'set', path: ['highRiskAction'], value: 'deny' },
    ],
    1,
  )
  await controller.refreshHealth()
  expect(await controller.selectReviewModel(selection, true)).toBe('refused')
  expect(mutate).toHaveBeenCalledOnce()
  controller.dispose()
})

it('retains manual high-risk decisions when upgrading a previously enabled account', async () => {
  const { controller, mutate } = panel(vi.fn(), { aiApproval: true })
  await controller.setAiApproval(false)
  expect(mutate).toHaveBeenCalledWith(
    [
      { op: 'set', path: ['aiApproval'], value: false },
      { op: 'set', path: ['highRiskAction'], value: 'ask' },
    ],
    1,
  )
  await controller.setHighRiskAction('deny')
  expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['highRiskAction'], value: 'deny' }], 1)
  controller.dispose()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => {
    resolve = done
  })
  return { promise, resolve }
}

it.each([
  ['LANG', 'zh_CN.UTF-8'],
  ['API_KEY', 'rotated'],
])('retains the pinned OpenCode reviewer while rechecking an edited %s', async (key, value) => {
  const health = vi.fn().mockResolvedValue({ ok: true, value: view([row('work', 'new')]) })
  const { controller, publishAgent, mutate } = panel(health)
  const profile = {
    name: 'Work',
    command: 'opencode',
    args: ['acp'],
    env: {},
    savedEnv: { keys: ['LANG', 'API_KEY'], revision: 'original' },
    openCodeReviewModel: 'local/private-review',
    openCodeProjectTools: [{ directory: '/projects/demo', tool: 'todo_write' }],
  }
  publishAgent('work', profile)
  const edited = { ...draftFromAgent('work', profile), envText: key + '=' + value }
  expect(await controller.saveAgent('work', edited)).toBeUndefined()
  expect(mutate).toHaveBeenCalledWith([{ op: 'set', path: ['agents', 'work', 'env', key], value }], 1)
  expect(health.mock.calls).toEqual([[{ recheck: true, agentId: 'work', afterSave: true }]])
  controller.dispose()
})

function row(id: string, version: string): AcpProviderHealth {
  return {
    id,
    name: id,
    command: id,
    args: [],
    loginHint: null,
    executable: true,
    version,
    state: 'saved-unverified',
    probe: { status: 'never', at: null },
  }
}

function view(rows: readonly AcpProviderHealth[]): AcpHealthView {
  return { providers: rows, liveSessions: null }
}

function panel(health: (request?: AcpHealthRequest) => Promise<unknown>, preferences: { aiApproval?: boolean } = {}) {
  const existing = { name: 'Existing', command: 'existing-acp', args: [], env: {} }
  let agents: Record<string, AcpAgentConfig> = { devin: existing, generic: existing }
  const mutate = vi.fn<AcpPanelControllerDeps['mutate']>().mockResolvedValue(true)
  const renameAgent = vi.fn().mockResolvedValue({ ok: true })
  const reload = vi.fn().mockResolvedValue(undefined)
  let revision = 1
  let writable = true
  let changed: (() => void) | undefined
  const controller = new AcpPanelController({
    scope: {
      getSnapshot: () => ({ status: 'ready', writable, revision, value: { agents, ...preferences } }),
      subscribe(listener) {
        changed = listener
        return () => {
          changed = undefined
        }
      },
    },
    mutate,
    reload,
    refusedMessage: () => 'refused',
    remote: { health, renameAgent } as unknown as AcpPanelControllerDeps['remote'],
  })
  const store = createAcpPanelStore().create()
  controller.attach(store.actions)
  return {
    controller,
    store,
    mutate,
    renameAgent,
    reload,
    publishScope(nextRevision: number, canWrite: boolean) {
      revision = nextRevision
      writable = canWrite
      changed?.()
    },
    publishAgent(id: string, config?: AcpAgentConfig) {
      agents = { ...agents }
      if (config) agents[id] = config
      else delete agents[id]
      changed?.()
    },
  }
}

describe('editing a profile with a redacted environment', () => {
  const profile = {
    name: 'Work',
    command: 'launcher',
    args: [],
    env: {},
    savedEnv: { keys: ['AUTH', 'CUSTOM', 'EMPTY'], revision: 'original' },
    accountPolicy: { query: false, refresh: false, sites: [] },
  }
  it('issues only the named changes and never replays a saved value', async () => {
    const { controller, publishAgent, mutate } = panel(vi.fn())
    publishAgent('work', profile)
    const original = draftFromAgent('work', profile)
    await controller.saveAgent('work', { ...original, name: 'New' })
    expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['agents', 'work', 'name'], value: 'New' }], 1)
    const dropped = dropMaskedEnvKey(original, 'AUTH')
    await controller.saveAgent('work', { ...dropped, envText: 'CUSTOM=\nNEW=fresh' })
    expect(mutate).toHaveBeenLastCalledWith(
      [
        { op: 'unset', path: ['agents', 'work', 'env', 'AUTH'] },
        { op: 'set', path: ['agents', 'work', 'env', 'CUSTOM'], value: '' },
        { op: 'set', path: ['agents', 'work', 'env', 'NEW'], value: 'fresh' },
      ],
      1,
    )
    controller.dispose()
  })
  it('does not inherit previous account-refresh consent on a launch change', async () => {
    const { controller, publishAgent, mutate } = panel(vi.fn())
    const custom = {
      ...profile,
      runtime: 'codex' as const,
      accountPolicy: { ...profile.accountPolicy, refresh: true, query: true },
      autoRefreshAccount: true,
    }
    publishAgent('work', custom)
    const draft = editAgentDraft(draftFromAgent('work', custom), { envText: 'CUSTOM=new' })
    await controller.saveAgent('work', draft)
    expect(mutate).toHaveBeenCalledWith(
      [
        { op: 'set', path: ['agents', 'work', 'autoRefreshAccount'], value: false },
        { op: 'set', path: ['agents', 'work', 'env', 'CUSTOM'], value: 'new' },
      ],
      1,
    )
    controller.dispose()
  })
  it('moves a profile in a single authorized operation without fallback after refusal', async () => {
    const { controller, publishAgent, mutate, renameAgent, reload } = panel(vi.fn())
    publishAgent('work', profile)
    const draft = editAgentDraft(dropMaskedEnvKey(draftFromAgent('work', profile), 'AUTH'), {
      id: 'other',
      envText: 'CUSTOM=replacement',
    })
    renameAgent.mockResolvedValueOnce({ ok: false })
    expect(await controller.saveAgent('work', draft)).toBe('refused')
    expect(await controller.saveAgent('work', draft)).toBeUndefined()
    expect(renameAgent).toHaveBeenCalledWith(
      'work',
      'other',
      1,
      { name: 'Work', command: 'launcher', args: [], env: { CUSTOM: 'replacement' } },
      ['AUTH'],
    )
    expect(reload).toHaveBeenCalledTimes(2)
    expect(mutate).not.toHaveBeenCalled()
    controller.dispose()
  })
  it('starts a single check after a committed rename even while the settings mirror is queued', async () => {
    const health = vi.fn().mockResolvedValue({ ok: true, value: view([row('new', 'v1')]) })
    const { controller, publishAgent, reload } = panel(health)
    const pending = deferred<void>()
    reload.mockReturnValueOnce(pending.promise)
    publishAgent('work', profile)
    const saving = controller.saveAgent('work', { ...draftFromAgent('work', profile), id: 'new' })
    await vi.waitFor(() => expect(health).toHaveBeenCalledTimes(1))
    pending.resolve()
    await saving
    expect(health.mock.calls).toEqual([[{ recheck: true, agentId: 'new', afterSave: true }]])
    controller.dispose()
  })
  it('saves against the latest unrelated revision but refuses both write paths after access is withdrawn', async () => {
    const { controller, publishAgent, publishScope, mutate, renameAgent } = panel(vi.fn())
    publishAgent('work', profile)
    const draft = editAgentDraft(draftFromAgent('work', profile), { envText: 'AUTH=new' })
    publishScope(4, true)
    expect(await controller.saveAgent('work', draft)).toBeUndefined()
    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      [{ op: 'set', path: ['agents', 'work', 'env', 'AUTH'], value: 'new' }],
      4,
    )
    publishScope(5, false)
    expect(await controller.saveAgent('work', draft)).toBe('refused')
    expect(await controller.saveAgent('work', { ...draft, id: 'moved' })).toBe('refused')
    expect(renameAgent).not.toHaveBeenCalled()
    expect(mutate).toHaveBeenCalledOnce()
    controller.dispose()
  })
  it('does not rebase an old draft on a concurrent same-key rotation or removal', async () => {
    const { controller, publishAgent, mutate, renameAgent } = panel(vi.fn())
    publishAgent('work', profile)
    const draft = dropMaskedEnvKey(draftFromAgent('work', profile), 'CUSTOM')
    publishAgent('work', { ...profile, savedEnv: { ...profile.savedEnv, revision: 'rotated' } })
    expect(await controller.saveAgent('work', draft)).toBe('refused')
    expect(await controller.saveAgent('work', { ...draft, id: 'moved' })).toBe('refused')
    publishAgent('work')
    expect(await controller.saveAgent('work', draft)).toBe('refused')
    expect(renameAgent).not.toHaveBeenCalled()
    expect(mutate).not.toHaveBeenCalled()
    controller.dispose()
  })
})

describe('AcpPanelController targeted health checks', () => {
  it('keeps passive progress separate from explicit checks and drops late reads after an edit', async () => {
    const pending = deferred<{ ok: true; value: AcpHealthView }>()
    const health = vi
      .fn()
      .mockResolvedValueOnce({
        ok: true,
        value: view([{ ...row('devin', 'old'), checking: true }, row('generic', '1')]),
      })
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true, value: view([row('generic', '2')]) })
    const { controller, store, publishAgent } = panel(health)
    await controller.refreshHealth()
    const follow = controller.refreshHealth()
    expect(store.getSnapshot().health).toMatchObject({
      status: 'ready',
      checkingAgentIds: [],
      rows: [{ checking: true }, { id: 'generic' }],
    })
    await controller.refreshAgentHealth('generic')
    publishAgent('devin', { name: 'Edited', command: 'new-command', args: [], env: {} })
    pending.resolve({ ok: true, value: view([row('devin', 'old'), row('generic', '1')]) })
    await follow
    expect(store.getSnapshot().health.rows).toEqual([row('generic', '2')])
    expect(health.mock.calls).toEqual([[undefined], [undefined], [{ recheck: true, agentId: 'generic' }]])
    controller.dispose()
  })

  it('marks all configured cards only for an explicit full check and clears progress on error', async () => {
    const health = vi.fn().mockResolvedValue({ ok: false, error: { message: 'unreachable' } })
    const { controller, store } = panel(health)
    const read = controller.refreshHealth()
    expect(store.getSnapshot().health.checkingAgentIds).toEqual([])
    await read
    expect(store.getSnapshot().health.agentErrors).toEqual({})
    const all = controller.refreshHealth(true)
    expect(store.getSnapshot().health.checkingAgentIds).toEqual(['devin', 'generic'])
    await all
    expect(store.getSnapshot().health).toMatchObject({ status: 'unreachable', checkingAgentIds: [] })
    expect(store.getSnapshot().health.agentErrors).toEqual({ devin: 'unreachable', generic: 'unreachable' })
    health.mockResolvedValue({ ok: true, value: view([row('devin', '1'), row('generic', '1')]) })
    await controller.refreshAgentHealth('generic')
    await controller.refreshHealth(false)
    expect(store.getSnapshot().health.agentErrors).toEqual({ devin: 'unreachable' })
    await controller.refreshHealth(true)
    expect(store.getSnapshot().health.agentErrors).toEqual({})
    controller.dispose()
  })

  it('allows different agents concurrently, deduplicates the same agent, and merges only its row', async () => {
    const devin = deferred<{ ok: true; value: AcpHealthView }>()
    const generic = deferred<{ ok: true; value: AcpHealthView }>()
    const health = vi.fn((request?: { recheck?: boolean; agentId?: string }) => {
      if (request?.agentId === 'devin') return devin.promise
      if (request?.agentId === 'generic') return generic.promise
      return Promise.resolve({ ok: true as const, value: view([row('devin', 'old'), row('generic', 'old')]) })
    })
    const { controller, store } = panel(health)

    const initial = controller.refreshHealth()
    await initial
    const first = controller.refreshAgentHealth('devin')
    const duplicate = controller.refreshAgentHealth('devin')
    const second = controller.refreshAgentHealth('generic')
    expect(store.getSnapshot().health.checkingAgentIds).toEqual(['devin', 'generic'])
    expect(health).toHaveBeenCalledTimes(3)

    generic.resolve({ ok: true, value: view([row('devin', 'stale-from-generic'), row('generic', 'new-generic')]) })
    await second
    expect(store.getSnapshot().health.checkingAgentIds).toEqual(['devin'])
    devin.resolve({ ok: true, value: view([row('devin', 'new-devin'), row('generic', 'stale-from-devin')]) })
    await Promise.all([first, duplicate])

    expect(store.getSnapshot().health.checkingAgentIds).toEqual([])
    expect(store.getSnapshot().health.rows.map((entry) => [entry.id, entry.version])).toEqual([
      ['devin', 'new-devin'],
      ['generic', 'new-generic'],
    ])
    expect(health).toHaveBeenNthCalledWith(2, { recheck: true, agentId: 'devin' })
    expect(health).toHaveBeenNthCalledWith(3, { recheck: true, agentId: 'generic' })
    controller.dispose()
  })

  it('carries a Host version mismatch into the panel and clears it when the Host no longer reports one', async () => {
    const responses = [
      { ...view([]), localReviewUnavailable: true, hostVersion: { required: '0.2.2-rc.1', running: '0.2.2-rc.2' } },
      { ...view([]), hostVersion: { required: 1 } },
    ]
    const { controller, store } = panel(async () => ({ ok: true, value: responses.shift() }))
    await controller.refreshHealth()
    expect(store.getSnapshot().health.hostVersion).toEqual({ required: '0.2.2-rc.1', running: '0.2.2-rc.2' })
    expect(store.getSnapshot().health.localReviewUnavailable).toBe(true)
    await controller.refreshHealth()
    expect(store.getSnapshot().health.hostVersion).toBeUndefined()
    expect(store.getSnapshot().health.localReviewUnavailable).toBeUndefined()
    controller.dispose()
  })

  it('keeps a saved Agent after its first check fails and retries only that Agent', async () => {
    const config = { name: 'New agent', command: 'manual-acp', args: [], env: {} }
    const draft = { ...emptyDraft(), id: ' new-agent ', name: config.name, command: config.command }
    const write = deferred<boolean>()
    const probe = deferred<{ ok: false; error: { message: string } }>()
    const health = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: view([row('generic', '1')]) })
      .mockReturnValueOnce(probe.promise)
      .mockResolvedValueOnce({ ok: true, value: view([row('new-agent', '2')]) })
    const { controller, store, mutate, publishAgent } = panel(health)
    await controller.refreshHealth()
    mutate.mockReturnValueOnce(write.promise)
    const saving = controller.saveAgent(undefined, draft)
    expect(health.mock.calls).toEqual([[undefined]])
    expect(mutate).toHaveBeenCalledWith([{ op: 'set', path: ['agents', 'new-agent'], value: config }], 1)
    publishAgent('new-agent', config)
    write.resolve(true)
    expect(await saving).toBeUndefined()
    const target = { recheck: true, agentId: 'new-agent', afterSave: true }
    expect(health.mock.calls).toEqual([[undefined], [target]])
    expect(store.getSnapshot().health.checkingAgentIds).toEqual(['new-agent'])

    probe.resolve({ ok: false, error: { message: 'Connection failed' } })
    await vi.waitFor(() => expect(store.getSnapshot().health.agentErrors).toEqual({ 'new-agent': 'Connection failed' }))
    expect(store.getSnapshot().health.status).toBe('ready')
    expect(store.getSnapshot().settings.agents['new-agent']).toEqual(config)
    const retry = controller.refreshAgentHealth('new-agent')
    expect(store.getSnapshot().health.agentErrors).toEqual({ 'new-agent': 'Connection failed' })
    await retry
    expect(store.getSnapshot().health.agentErrors).toEqual({})
    expect(store.getSnapshot().health.rows.map(({ id, version }) => [id, version])).toEqual([
      ['generic', '1'],
      ['new-agent', '2'],
    ])
    expect(health.mock.calls).toEqual([[undefined], [target], [{ agentId: 'new-agent', recheck: true }]])
    expect(mutate).toHaveBeenCalledOnce()
    controller.dispose()
  })

  it('runs the first check even when an earlier panel-wide check is still pending', async () => {
    const pending = deferred<{ ok: true; value: AcpHealthView }>()
    const health = vi
      .fn()
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce({ ok: true, value: view([row('new-agent', 'checked')]) })
    const { controller, store, mutate, publishAgent } = panel(health)
    const initial = controller.refreshHealth(true)
    const config = { name: 'New agent', command: 'manual-acp', args: [], env: {} }
    mutate.mockImplementationOnce(async () => {
      publishAgent('new-agent', config)
      return true
    })
    expect(await controller.saveAgent(undefined, { ...emptyDraft(), id: 'new-agent', ...config })).toBeUndefined()
    pending.resolve({ ok: true, value: view([row('generic', 'older')]) })
    await initial
    await vi.waitFor(() =>
      expect(store.getSnapshot().health.rows.map(({ id }) => id)).toEqual(['generic', 'new-agent']),
    )
    expect(health.mock.calls).toEqual([[{ recheck: true }], [{ recheck: true, agentId: 'new-agent', afterSave: true }]])
    controller.dispose()
  })

  it('keeps the replacement check when a deleted Agent with the same ID responds late', async () => {
    const previous = deferred<{ ok: true; value: AcpHealthView }>()
    const replacement = deferred<{ ok: true; value: AcpHealthView }>()
    const health = vi.fn().mockReturnValueOnce(previous.promise).mockReturnValueOnce(replacement.promise)
    const { controller, store, publishAgent } = panel(health)
    const id = 'same-agent'
    const original = { name: 'Original', command: 'first-acp', args: [], env: {} }
    const updated = { ...original, name: 'Replacement', command: 'replacement-acp' }
    const add = async (config: AcpAgentConfig) => {
      expect(
        await controller.saveAgent(undefined, { ...emptyDraft(), id, name: config.name, command: config.command }),
      ).toBeUndefined()
      publishAgent(id, config)
    }
    await add(original)
    expect(await controller.deleteAgent(id)).toBeUndefined()
    publishAgent(id)
    await add(updated)
    const target = { recheck: true, agentId: id, afterSave: true }
    expect(health.mock.calls).toEqual([[target], [target]])

    replacement.resolve({ ok: true, value: view([row(id, 'replacement')]) })
    await vi.waitFor(() => expect(store.getSnapshot().health.rows[0]?.version).toBe('replacement'))
    previous.resolve({ ok: true, value: view([row(id, 'deleted')]) })
    await new Promise<void>((done) => setImmediate(done))
    expect(store.getSnapshot().health.rows.map(({ version }) => version)).toEqual(['replacement'])
    expect(store.getSnapshot().health.checkingAgentIds).toEqual([])
    controller.dispose()
  })

  it.each(['delete', 'rename', 'dispose'] as const)('drops a queued first check after %s', async (action) => {
    const pending = deferred<{ ok: true; value: AcpHealthView }>()
    const health = vi.fn(() => pending.promise)
    const { controller, publishAgent } = panel(health)
    const initial = controller.refreshHealth()
    const draft = { ...emptyDraft(), id: 'new-agent', name: 'New agent', command: 'manual-acp' }
    expect(await controller.saveAgent(undefined, draft)).toBeUndefined()
    publishAgent(draft.id, { name: draft.name, command: draft.command, args: [], env: {} })
    if (action === 'delete') expect(await controller.deleteAgent(draft.id)).toBeUndefined()
    if (action === 'rename') expect(await controller.saveAgent(draft.id, { ...draft, id: 'renamed' })).toBeUndefined()
    if (action === 'dispose') controller.dispose()
    pending.resolve({ ok: true, value: view([]) })
    await initial
    expect(health.mock.calls).toEqual(
      action === 'rename' ? [[undefined], [{ recheck: true, agentId: 'renamed', afterSave: true }]] : [[undefined]],
    )
    if (action !== 'dispose') controller.dispose()
  })

  it('checks the new ID and launch, ignoring an old ID response after renaming', async () => {
    const old = deferred<{ ok: true; value: AcpHealthView }>()
    const health = vi
      .fn()
      .mockReturnValueOnce(old.promise)
      .mockResolvedValueOnce({ ok: true, value: view([row('new-id', 'new')]) })
    const { controller, store } = panel(health)
    const obsolete = controller.refreshAgentHealth('generic')
    expect(
      await controller.saveAgent('generic', { ...emptyDraft(), id: 'new-id', name: 'Agent', command: 'new-cli' }),
    ).toBeUndefined()
    old.resolve({ ok: true, value: view([row('generic', 'stale')]) })
    await obsolete
    expect(health.mock.calls).toEqual([
      [{ recheck: true, agentId: 'generic' }],
      [{ recheck: true, agentId: 'new-id', afterSave: true }],
    ])
    expect(store.getSnapshot().health.rows.map(({ id }) => id)).toEqual(['new-id'])
    controller.dispose()
  })

  it('edits and clears reasoning defaults without a new health check', async () => {
    const health = vi.fn()
    const { controller, mutate, publishAgent } = panel(health)
    const base = { name: 'Existing', command: 'existing-acp', args: [], env: {} }
    const saved = { ...base, defaultReasoningEffort: 'medium', modelDefaultReasoningEfforts: { 'org/model': 'low' } }
    const draft = draftFromAgent('generic', saved)
    expect(draft.reasoningOverrides).toEqual([{ model: 'org/model', effort: 'low' }])
    expect(await controller.saveAgent('generic', draft)).toBeUndefined()
    expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['agents', 'generic'], value: saved }], 1)
    publishAgent('generic', saved)
    await controller.saveAgent('generic', { ...draft, defaultReasoningEffort: '', reasoningOverrides: [] })
    expect(mutate).toHaveBeenLastCalledWith([{ op: 'set', path: ['agents', 'generic'], value: base }], 1)
    expect(health).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('does not start a check for a refused add or a display-name edit', async () => {
    const health = vi.fn()
    const { controller, mutate } = panel(health)
    const draft = { ...emptyDraft(), id: 'new-agent', name: 'New agent', command: 'manual-acp' }
    mutate.mockResolvedValueOnce(false)
    expect(await controller.saveAgent(undefined, draft)).toBe('refused')
    expect(await controller.saveAgent('generic', { ...draft, id: 'generic', command: 'existing-acp' })).toBeUndefined()
    expect(mutate).toHaveBeenCalledTimes(2)
    expect(health).not.toHaveBeenCalled()
    controller.dispose()
  })

  it('rechecks an edited launch and discards a late result after the same ID is edited elsewhere', async () => {
    const probe = deferred<{ ok: true; value: AcpHealthView }>()
    const checked: AcpProviderHealth = {
      ...row('generic', '1'),
      command: 'existing-acp',
      state: 'ready',
      probe: {
        status: 'ok',
        at: 1,
        modelCount: 1,
        authMethods: null,
        agentInfo: null,
        capabilities: null,
        cleanup: null,
        capabilityHash: null,
        protocolVersion: 1,
        versionCompatibility: null,
        matrix: [],
      },
    }
    const health = vi
      .fn()
      .mockResolvedValueOnce({ ok: true, value: view([checked]) })
      .mockReturnValueOnce(probe.promise)
    const { controller, store, mutate, publishAgent } = panel(health)
    await controller.refreshHealth()
    expect(store.getSnapshot().health.rows[0]?.state).toBe('ready')
    const updated = { name: 'Edited', command: 'new-program', args: [], env: { MODE: 'new' } }
    mutate.mockImplementationOnce(async () => {
      publishAgent('generic', updated)
      return true
    })
    expect(
      await controller.saveAgent('generic', {
        ...emptyDraft(),
        id: 'generic',
        name: updated.name,
        command: updated.command,
        envText: 'MODE=new',
      }),
    ).toBeUndefined()
    expect(store.getSnapshot().health.rows).toEqual([])
    expect(store.getSnapshot().health.checkingAgentIds).toEqual(['generic'])
    publishAgent('generic', { ...updated, name: 'Just a new label' })
    expect(store.getSnapshot().health.checkingAgentIds).toEqual(['generic'])
    publishAgent('generic', { ...updated, env: { MODE: 'third' } })
    probe.resolve({ ok: true, value: view([{ ...checked, command: updated.command }]) })
    await new Promise<void>((done) => setImmediate(done))
    expect(store.getSnapshot().health.rows).toEqual([])
    expect(store.getSnapshot().health.checkingAgentIds).toEqual([])
    expect(health.mock.calls).toEqual([[undefined], [{ recheck: true, agentId: 'generic', afterSave: true }]])
    controller.dispose()
  })

  it('discards obsolete rows from a panel-wide read while keeping unaffected rows', async () => {
    const pending = deferred<{ ok: true; value: AcpHealthView }>()
    const { controller, publishAgent, store } = panel(() => pending.promise)
    const read = controller.refreshHealth()
    publishAgent('generic', { name: 'Existing', command: 'existing-acp', args: ['--changed'], env: {} })
    pending.resolve({ ok: true, value: view([row('generic', 'previous'), row('devin', 'unchanged')]) })
    await read
    expect(store.getSnapshot().health.rows.map((row) => row.id)).toEqual(['devin'])
    controller.dispose()
  })
})
