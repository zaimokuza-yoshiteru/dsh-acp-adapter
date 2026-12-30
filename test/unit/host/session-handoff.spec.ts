import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { Context } from '@deepseek-ai/cordis'
import { createUserMessage, HarnessError, type UserMessage } from '@deepseek-ai/dsh-llm'
import { afterEach, expect, it, vi } from 'vitest'
import { transferWorkspaces, type TransferWorkspace } from '../../support/transfer-workspaces.ts'
import { AcpHandoffs } from '../../../src/host/handoff/service.ts'
import { createAcpSidecar } from '../../../src/persistence/sidecar.ts'
import type { AcpHandoffTarget } from '../../../src/contract/handoff.ts'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0)) await cleanup()
})

function conversation(id: string, selected: AcpHandoffTarget, established: boolean) {
  const events: Array<{ type: string; seq: number; data: unknown }> = []
  function append(type: string, data: unknown) {
    events.push({ type, data, seq: events.length })
  }
  if (established) {
    append('turn/start', { turn: 1 })
    append('turn/end', { turn: 1, reason: { kind: 'completed' } })
  }
  const inbox: UserMessage[] = []
  const agent = {
    id,
    status: 'idle',
    session: {
      id,
      header: { id, cwd: '/project' },
      get seq() {
        return events.length
      },
      requestHeader: () => (established ? { config: selected } : undefined),
    },
    model: {
      current: () => selected,
      select: vi.fn((value: AcpHandoffTarget) => {
        selected = value
      }),
    },
    inbox: {
      nextTurn: inbox,
      nextStep: [] as UserMessage[],
      remove: (id: string) =>
        inbox.splice(
          inbox.findIndex((m) => m.id === id),
          1,
        ),
    },
    runMaintenance: <T>(task: (signal: AbortSignal) => Promise<T>) => task(new AbortController().signal),
    cancel: vi.fn(),
    followup: vi.fn((m: UserMessage) => {
      inbox.push(m)
      append('agent/inbox/spliced', { inserted: [m] })
    }),
  }
  function finish(text: string, completed = true) {
    const turn = established ? 2 : 1
    append('turn/start', { turn })
    append('user/message', inbox.shift())
    append('assistant/message', {
      turn,
      step: 1,
      message: { content: [{ type: 'text', text }] },
      ...(!completed && { interrupted: true }),
    })
    append('turn/end', { turn, reason: { kind: completed ? 'completed' : 'aborted' } })
  }
  return { agent, append, finish, events }
}

function fixture(history = () => true) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-handoff-'))
  const source = conversation('original', { provider: 'native', model: 'default' }, true)
  const sessions = new Map([[source.agent.id, source]])
  const target = { provider: 'acp-other', model: 'requested' }
  const profiles = new Map([['acp-other', 'verified-cli']])
  const workspaces: TransferWorkspace[] = []
  const archived: string[] = []
  const directories = new Map<string, string>()
  const stat = vi.fn(async (_id: string): Promise<object | undefined> => undefined)
  const prepareCall = vi.fn(async (): Promise<{ context?: { contextWindow: number } }> => ({}))
  const listModels = vi.fn(async () => [{ id: 'requested' }])
  const move = vi.fn(async (agent: typeof source.agent, cwd: string) => {
    directories.set(agent.id, cwd)
    sessions.get(agent.id)!.append('workspace-root/change', { cwd })
    agent.inbox.nextStep.push(
      createUserMessage({ source: { kind: 'working-directory' }, content: [{ type: 'text', text: cwd }] }),
    )
    return cwd
  })
  const ensure = vi.fn(async (agent: typeof source.agent) => directories.get(agent.id) ?? agent.session.header.cwd)
  const create = vi.fn((request: { sessionId: string; workspaceId?: string; cwd?: string }) => {
    const workspace = workspaces.find((row) => row.id === request.workspaceId)
    const child = conversation(request.sessionId, { provider: 'native', model: 'default' }, false)
    child.agent.session.header.cwd = workspace?.directories[0] ?? request.cwd ?? '/project'
    sessions.set(request.sessionId, child)
    workspace?.sessionIds.push(request.sessionId)
    return Promise.resolve({ sessionId: request.sessionId })
  })
  const duringRead = vi.fn((_id: string, _from: number, _to: number) => {})
  const defaultSelection = vi.fn()
  const roots: Context[] = []
  const stores: ReturnType<typeof createAcpSidecar>[] = []
  function mount() {
    const root = new Context()
    roots.push(root)
    const store = createAcpSidecar({ root: dir })
    stores.push(store)
    const services = {
      agents: { get: (id: string) => sessions.get(id)?.agent },
      sessions: { get: (id: string) => sessions.get(id)?.agent.session, flush: vi.fn(async () => true) },
      workspaceRegistry: transferWorkspaces(workspaces, archived),
      workingDirectory: { get: (session: { id: string }) => directories.get(session.id), set: move, ensure },
      sessionQuery: {
        observeSession: (id: string) => {
          const { agent, events } = sessions.get(id)!
          let released = false
          return {
            header: agent.session.header,
            cursor: events.length - 1,
            data: {
              header: agent.session.header,
              get seq() {
                return events.length
              },
              readEvents: async (from: number, to: number) => {
                duringRead(id, from, to)
                await Promise.resolve()
                if (released) throw new Error('Released observation')
                return events.slice(from, to)
              },
            },
            [Symbol.dispose]() {
              released = true
            },
          }
        },
      },
      sessionPersistence: { stat },
      agentDefaultModel: { saveSelection: defaultSelection },
      sessionController: { create, resolveAgent: (id: string) => ({ agent: sessions.get(id)!.agent }) },
      llm: { listModels, prepareCall, resolveCallConfig: async () => ({}) },
    }
    for (const [key, value] of Object.entries(services)) root.provide(key, value)
    return new AcpHandoffs(root, store, (p) => profiles.get(p) ?? null, history)
  }
  cleanups.push(async () => {
    await Promise.all(roots.map((root) => root.fiber.dispose()))
    for (const store of stores) store.dispose()
    rmSync(dir, { recursive: true, force: true })
  })
  const service = mount()
  const id = randomUUID()
  const allow = vi.fn()
  const begin = () => service.action('original', { kind: 'begin', id, target, locale: 'en' }, allow)
  return {
    root: roots[0]!,
    store: stores[0]!,
    id,
    source,
    sessions,
    service,
    mount,
    create,
    defaultSelection,
    duringRead,
    begin,
    allow,
    target,
    profiles,
    workspaces,
    archived,
    directories,
    move,
    ensure,
    stat,
    listModels,
    prepareCall,
  }
}

it('rejects an automatic picker request from an older client before generating or sharing anything', async () => {
  const f = fixture()
  const command = { kind: 'begin', automatic: true, id: f.id, target: f.target, locale: 'en' } as const
  await expect(f.service.action('original', command, f.allow)).rejects.toMatchObject({ code: 'gateway/bad-request' })
  expect(f.store.readHandoff('original')).toBeUndefined()
  expect(f.source.agent.followup).not.toHaveBeenCalled()
  expect(f.create).not.toHaveBeenCalled()
})

it.each(['removed', 'broken'] as const)('does not request a summary for a %s source mode', async (state) => {
  const f = fixture()
  const resolve = vi.fn(async (id: string) => {
    if (state === 'removed') throw Object.assign(new Error('Missing preset'), { code: 'agent-preset/not-found' })
    return { id, broken: 'Private activation diagnostic' }
  })
  f.root.provide('agentPresets', { presetForSession: () => 'custom', resolve })
  await expect(f.begin()).rejects.toMatchObject({
    code: 'agent-preset/invalid',
    details: { reason: 'HANDOFF_PRESET_UNAVAILABLE' },
  })
  expect(resolve).toHaveBeenCalledExactlyOnceWith('custom')
  expect(f.store.readHandoff('original')).toBeUndefined()
  expect(f.source.agent.followup).not.toHaveBeenCalled()
  expect(f.create).not.toHaveBeenCalled()
})

it('uses the effective hidden mode for the summary and the new session', async () => {
  const f = fixture()
  const resolve = vi.fn(async (id: string) => ({ id }))
  f.root.provide('agentPresets', { presetForSession: () => 'standard', resolve })
  await f.begin()
  expect(resolve).toHaveBeenCalledExactlyOnceWith('standard')
  expect(f.source.agent.followup).toHaveBeenCalledOnce()
  f.source.finish('Summary')
  const next = await f.service.action('original', { kind: 'status' }, f.allow)
  expect(next?.phase).toBe('draft')
  expect(f.create).toHaveBeenCalledWith(expect.objectContaining({ agentPreset: 'standard' }))
})

it('does not advance a previous automatic transfer when a reconnected client polls it', async () => {
  const f = fixture()
  await f.begin()
  const saved = f.store.readHandoff('original', f.id)!
  f.store.writeHandoff({ ...saved, automatic: true })
  f.source.finish('Summary generated before the upgrade')
  const reconnected = f.mount()
  const status = { kind: 'status', id: f.id } as const
  for (const principal of [undefined, { kind: 'owner' } as const]) {
    expect(await reconnected.action('original', status, f.allow, principal)).toMatchObject({
      phase: 'interrupted',
      allowHistory: false,
      destinationSessionId: null,
    })
  }
  expect(f.create).not.toHaveBeenCalled()
  expect(await reconnected.historyFor(saved.requestedDestinationId)).toBeUndefined()
})

it('never restores consent from an older saved draft or carries it into a later send', async () => {
  const f = fixture()
  await f.begin()
  f.source.finish('source summary')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  f.store.writeHandoff({ ...f.store.readHandoff(id, f.id)!, allowHistory: true })
  const restored = f.mount()
  const view = (await restored.action(id, { kind: 'status' }, f.allow))!
  expect(view).toMatchObject({ phase: 'draft', allowHistory: false })
  expect(await restored.historyCandidateFor(id)).toBeUndefined()
  await restored.action(
    id,
    {
      kind: 'send',
      id: view.id,
      revision: view.revision,
      document: view.document,
      instruction: view.instruction,
      allowHistory: view.allowHistory,
    },
    f.allow,
  )
  expect(await f.mount().historyFor(id)).toBeUndefined()
})

it('delivers an edited handoff without history when a stale client grants it after the setting is disabled', async () => {
  let enabled = true
  const f = fixture(() => enabled)
  await f.begin()
  f.source.finish('source summary')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const destination = draft.destinationSessionId!
  const edits = { id: f.id, document: 'edited summary', instruction: '', allowHistory: true }
  enabled = false
  const saved = await f.service.action(destination, { kind: 'save', revision: draft.revision, ...edits }, f.allow)
  expect(saved).toMatchObject({ historyToolDisabled: true, allowHistory: false })
  await f.service.action(destination, { kind: 'send', revision: saved!.revision, ...edits }, f.allow)
  const message = f.sessions.get(destination)!.agent.followup.mock.calls[0]![0]
  expect(JSON.stringify(message.content)).toContain('edited summary')
  expect(JSON.stringify(message.content)).not.toContain('read_handoff_history')
  enabled = true
  expect(await f.mount().historyFor(destination)).toBeUndefined()
})

it.each(['source', 'destination', 'both', 'withdrawn', 'unavailable'] as const)(
  'keeps edits retryable without delivery when the tool host changes on %s',
  async (where) => {
    const f = fixture()
    let local = false
    const set = vi.fn()
    f.root.provide('execHostPolicy', {
      setCurrentHost: set,
      allowedHosts: () =>
        where === 'withdrawn' && !local ? [{ kind: 'exec-host', id: 'ssh-dev', cwd: '/project' }] : [{ kind: 'local' }],
      currentHost(session: { id: string }) {
        if (local || where === 'withdrawn') return { kind: 'local' }
        if (where === 'unavailable') throw new Error('private host information')
        if (where === 'source' && session.id !== 'original') return { kind: 'local' }
        if (where === 'destination' && session.id === 'original') return { kind: 'local' }
        return { kind: 'exec-host', id: 'ssh-dev', cwd: '/project' }
      },
    } as never)
    await f.begin()
    f.source.finish('summary')
    const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
    const id = draft.destinationSessionId!
    const edits = { id: f.id, document: 'edited before debounce', instruction: 'continue here', allowHistory: true }
    const send = (revision: number) => f.service.action(id, { kind: 'send', revision, ...edits }, f.allow)
    await expect(send(draft.revision)).rejects.toMatchObject({
      code: 'session/agent-busy',
      details: { reason: 'HANDOFF_EXECUTION_HOST' },
    })
    const saved = (await f.service.action(id, { kind: 'status' }, f.allow))!
    expect(saved).toMatchObject({ ...edits, allowHistory: false, phase: 'draft', destinationSessionId: id })
    expect(saved.revision).toBeGreaterThan(draft.revision)
    expect(f.sessions.get(id)!.agent.followup).not.toHaveBeenCalled()
    expect(await f.service.historyFor(id)).toBeUndefined()
    local = true
    expect(await send(saved.revision)).toMatchObject({ phase: 'queued' })
    expect(f.sessions.get(id)!.agent.followup).toHaveBeenCalledTimes(1)
    expect(f.create).toHaveBeenCalledTimes(1)
    expect(set).not.toHaveBeenCalled()
  },
)

it.each(['source', 'target', 'cold source', 'source during lookup', 'target during lookup'] as const)(
  'rechecks the %s tool host for an already queued delivery',
  async (side) => {
    const f = fixture()
    const local = { kind: 'local' }
    const remote = { kind: 'exec-host', id: 'ssh-dev', cwd: '/project' }
    let revoked = ''
    f.root.provide('execHostPolicy', {
      currentHost: ({ id }: { id: string }) => (id === revoked && side === 'target' ? remote : local),
      allowedHosts: ({ id }: { id: string }) => (id === revoked && side !== 'target' ? [remote] : [local]),
    } as never)
    await f.begin()
    f.source.finish('summary')
    const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
    const id = draft.destinationSessionId!
    await f.service.action(
      id,
      { kind: 'send', id: f.id, revision: draft.revision, document: 'reviewed', instruction: '', allowHistory: false },
      f.allow,
    )
    const queued = f.sessions.get(id)!.agent.followup.mock.calls[0]![0]
    const agent = f.sessions.get(id)!.agent as unknown as Agent
    const cold = side !== 'target' && side !== 'source'
    const release = vi.fn()
    const observe = vi.spyOn(f.root.sessionQuery, 'observeSession')
    if (cold) {
      const sessions = f.root.sessions
      const attached = sessions.get.bind(sessions)
      let reattached = false
      vi.spyOn(sessions, 'get').mockImplementation((key) =>
        key === 'original' && !reattached ? undefined : attached(key),
      )
      const meta = { registered: true, seq: 10 }
      f.root.provide('sessionProjections', {
        getProjections: () => ({
          asOfSeq: 10,
          meta: { workingDirectoryHost: meta, acpExecution: meta },
          values: { workingDirectoryHost: null, acpExecution: {} },
        }),
      } as never)
      observe.mockImplementation(async () => {
        if (revoked && side === 'source during lookup') reattached = true
        if (revoked && side === 'target during lookup') revoked = id
        const header = f.source.agent.session.header
        const allowed = revoked && side === 'cold source' ? [remote] : null
        return {
          header,
          data: {
            header,
            getStates: () => ({
              asOfSeq: 10,
              meta: { execHostPolicy: { ...meta, stateVersion: 3 } },
              states: { execHostPolicy: { allowed } },
            }),
          },
          [Symbol.dispose]: release,
        } as never
      })
    }
    f.duringRead.mockClear()
    const admit = () =>
      f.root.waterfall(
        scopeTarget(agent, undefined),
        'agent/pre-step',
        {
          agent,
          messages: [queued],
          turn: 1,
          step: 1,
          signal: new AbortController().signal,
          modelSelection: f.target,
        },
        async () => ({ kind: 'enter' as const, messages: [queued] }),
      )
    expect(await admit()).toMatchObject({ kind: 'enter' })
    revoked = side === 'target' ? id : 'original'
    await expect(admit()).rejects.toMatchObject({ code: 'ACP_SESSION_EXECUTION_HOST' })
    expect(observe).toHaveBeenCalledTimes(cold ? 2 : 0)
    expect(release).toHaveBeenCalledTimes(cold ? 2 : 0)
    expect(f.duringRead).not.toHaveBeenCalled()
  },
)

it('omits the history tool hint when a queued delivery is admitted after withdrawal', async () => {
  let enabled = true
  const f = fixture(() => enabled)
  await f.begin()
  f.source.finish('summary')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  const agent = f.sessions.get(id)!.agent
  await f.service.action(
    id,
    {
      kind: 'send',
      id: f.id,
      revision: draft.revision,
      document: 'edited summary',
      instruction: 'continue',
      allowHistory: true,
    },
    f.allow,
  )
  const queued = agent.followup.mock.calls[0]![0]
  expect(JSON.stringify(queued.content)).toContain('read_handoff_history')
  enabled = false
  const destination = agent as unknown as Agent
  const admitted = await f.root.waterfall(
    scopeTarget(destination, undefined),
    'agent/pre-step',
    {
      agent: destination,
      messages: [queued],
      turn: 1,
      step: 1,
      signal: new AbortController().signal,
      modelSelection: f.target,
    },
    async () => ({ kind: 'enter' as const, messages: [queued] }),
  )
  expect(admitted).toMatchObject({
    kind: 'enter',
    messages: [{ id: queued.id, content: [{ text: expect.stringContaining('edited summary') }] }],
  })
  expect(JSON.stringify(admitted)).not.toContain('read_handoff_history')
})

it('recovers one editable draft and delivers only its edited text to the selected destination once', async () => {
  let enabled = true
  const f = fixture(() => enabled)
  await Promise.all([f.begin(), f.begin()])
  expect(f.source.agent.followup).toHaveBeenCalledTimes(1)
  f.source.finish('original summary with private detail')
  const recovered = f.mount()
  const draft = await recovered.action('original', { kind: 'status', id: f.id }, f.allow)
  expect(draft).toMatchObject({ phase: 'draft', document: 'original summary with private detail' })
  const id = draft!.destinationSessionId!
  expect(draft).toMatchObject({ allowHistory: false })
  const destination = f.sessions.get(id)!
  expect(destination.agent.model.select).toHaveBeenCalledWith(f.target)
  const edits = { id: f.id, document: 'reviewed text dsh-session:opaque', instruction: 'continue', allowHistory: true }
  const saved = await recovered.action(id, { kind: 'save', revision: draft!.revision, ...edits }, f.allow)
  expect(saved?.allowHistory).toBe(false)
  expect(f.store.readHandoff(id, f.id)?.allowHistory).toBe(false)
  await expect(
    recovered.action(id, { kind: 'save', revision: draft!.revision, ...edits, document: 'stale edit' }, f.allow),
  ).rejects.toThrow()
  expect(await recovered.historyFor(id)).toBeUndefined()
  await Promise.all(
    [1, 2].map(() => recovered.action(id, { kind: 'send', revision: saved!.revision, ...edits }, f.allow)),
  )
  const delivered = destination.agent.followup.mock.calls[0]![0]
  expect(delivered.source.kind).toBe('acp-handoff')
  expect(delivered.source).toMatchObject({ part: 'delivery', automatic: true })
  expect(delivered.content[0]).toMatchObject({ text: expect.stringContaining('reviewed text') })
  expect(JSON.stringify(delivered)).not.toContain('private detail')
  expect(await recovered.historyFor(id)).toEqual({ sourceSessionId: 'original', sourceCwd: '/project', throughSeq: 1 })
  destination.finish('received')
  const reopened = f.mount()
  expect(await reopened.action(id, { kind: 'status', id: f.id }, f.allow)).toMatchObject({ phase: 'completed' })
  expect(await reopened.historyFor(id)).toEqual({ sourceSessionId: 'original', sourceCwd: '/project', throughSeq: 1 })
  expect(await reopened.historyFor('original')).toBeUndefined()
  expect(f.create).toHaveBeenCalledTimes(1)
  expect(destination.agent.followup).toHaveBeenCalledTimes(1)
  expect(f.defaultSelection).not.toHaveBeenCalled()
  await destination.agent.model.select({ provider: 'unrelated-provider', model: 'another-model' })
  expect(await recovered.historyFor(id)).toBeUndefined()
  const candidate = await recovered.historyCandidateFor(id)
  expect(candidate?.isCurrent()).toBe(false)
  await destination.agent.model.select({ ...f.target, model: 'another-model' })
  expect(candidate?.isCurrent()).toBe(false)
  expect(await recovered.historyFor(id)).toBeUndefined()
  await destination.agent.model.select(f.target)
  expect(candidate?.isCurrent()).toBe(true)
  enabled = false
  expect(candidate?.isCurrent()).toBe(false)
  expect(await recovered.historyFor(id)).toBeUndefined()
  enabled = true
  expect(await recovered.historyFor(id)).toBeDefined()
  f.profiles.set('acp-other', 'replacement-cli')
  expect(candidate?.isCurrent()).toBe(false)
  expect(await recovered.historyFor(id)).toBeUndefined()
})

it('keeps the completed document private when a source or destination CLI is replaced under the same ID', async () => {
  const interrupted = fixture()
  await interrupted.begin()
  interrupted.source.finish('complete summary')
  interrupted.profiles.set('acp-other', 'replacement-cli')
  expect(await interrupted.service.action('original', { kind: 'status' }, interrupted.allow)).toMatchObject({
    phase: 'interrupted',
    document: 'complete summary',
    destinationSessionId: null,
  })
  expect(interrupted.create).not.toHaveBeenCalled()

  const f = fixture()
  f.profiles.set('native', 'source-cli')
  await f.begin()
  f.source.finish('completed document')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  f.profiles.set('native', 'new-source-cli')
  await expect(
    f.mount().action(
      id,
      {
        kind: 'send',
        id: f.id,
        revision: draft.revision,
        document: draft.document,
        instruction: '',
        allowHistory: true,
      },
      f.allow,
    ),
  ).rejects.toMatchObject({ code: 'session/model-unavailable' })
  expect(f.sessions.get(id)!.agent.followup).not.toHaveBeenCalled()
  expect(await f.mount().action(id, { kind: 'status' }, f.allow)).toMatchObject({
    phase: 'draft',
    document: draft.document,
  })
})

it('discards interrupted source output and never creates a target on cancel', async () => {
  const f = fixture()
  await f.begin()
  f.source.finish('half a sentence', false)
  expect(await f.service.action('original', { kind: 'status' }, f.allow)).toMatchObject({
    phase: 'interrupted',
    document: '',
  })
  const next = randomUUID()
  await f.service.action('original', { kind: 'begin', id: next, locale: 'zh', target: f.target }, f.allow)
  await f.service.action('original', { kind: 'cancel', id: next }, f.allow)
  expect(f.source.agent.inbox.nextTurn).toEqual([])
  expect(await f.mount().action('original', { kind: 'status', id: next }, f.allow)).toMatchObject({
    phase: 'cancelled',
  })
  expect(f.create).not.toHaveBeenCalled()
})

function worktreeHandoff() {
  const f = fixture()
  const worktree = '/project/worktrees/feature'
  f.workspaces.push({ id: 'project', directories: ['/project'], sessionIds: ['original'] })
  f.directories.set('original', worktree)
  return { ...f, worktree }
}

it('starts at the new main directory after a reorder, and refuses a queued delivery after another root changes', async () => {
  const f = fixture()
  const project: TransferWorkspace = {
    id: 'selected',
    directories: ['/new-main', '/project'],
    sessionIds: ['original'],
  }
  f.workspaces.push({ id: 'same-path', directories: ['/new-main'], sessionIds: [] }, project)
  f.source.append('environment/change', { id: 'env-selected' })
  await f.begin()
  f.source.finish('summary')
  const service = f.mount()
  const draft = (await service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  expect(f.create).toHaveBeenCalledExactlyOnceWith({ sessionId: id, workspaceId: 'selected' })
  expect(f.move).not.toHaveBeenCalled()
  const target = f.sessions.get(id)!.agent
  expect(target.session.header.cwd).toBe('/new-main')
  await service.action(
    id,
    {
      kind: 'send',
      id: f.id,
      revision: draft.revision,
      document: draft.document,
      instruction: '',
      allowHistory: true,
    },
    f.allow,
  )
  const grant = await f.mount().historyFor(id)
  expect(grant).toMatchObject({
    workspaceId: 'selected',
    sourceCwd: '/new-main',
    sourceExecutionCwd: '/project',
    environmentKey: expect.any(String),
  })
  expect(grant?.destinationWorktree).toBeUndefined()
  const queued = target.followup.mock.calls[0]![0]
  expect(JSON.stringify(queued.source)).not.toContain('/project')
  const agent = target as unknown as Agent
  const admit = () =>
    f.root.waterfall(
      scopeTarget(agent, undefined),
      'agent/pre-step',
      { agent, messages: [queued], turn: 1, step: 1, signal: new AbortController().signal, modelSelection: f.target },
      async () => ({ kind: 'enter' as const, messages: [queued] }),
    )
  expect(await admit()).toMatchObject({ kind: 'enter' })
  f.archived.push('original')
  expect(await admit()).toMatchObject({ kind: 'reject' })
  f.archived.pop()
  project.sessionIds = [id]
  expect(await admit()).toMatchObject({ kind: 'reject' })
  project.sessionIds.push('original')
  expect(await admit()).toMatchObject({ kind: 'enter' })
  project.directories[1] = '/private'
  expect(await admit()).toMatchObject({ kind: 'reject' })
})

it.each(['add', 'remove', 'replace', 'regroup'] as const)(
  'keeps the summary private when workspace resources change mid-generation (%s)',
  async (change) => {
    const f = worktreeHandoff()
    const project = f.workspaces[0]!
    if (change !== 'add') project.directories.push('/reference')
    await f.begin()
    f.source.finish('review this summary')
    if (change === 'add') project.directories.push('/private')
    if (change === 'remove') project.directories.pop()
    if (change === 'replace') project.directories[1] = '/private'
    if (change === 'regroup') project.id = 'other-same-directory'
    expect(await f.mount().action('original', { kind: 'status' }, f.allow)).toMatchObject({
      phase: 'interrupted',
      document: 'review this summary',
      destinationSessionId: null,
    })
    expect(f.create).not.toHaveBeenCalled()
  },
)

it('rejects a workspace change during discovery before requesting a summary', async () => {
  const f = worktreeHandoff()
  f.prepareCall.mockImplementationOnce(async () => {
    f.workspaces[0]!.directories.push('/private')
    return {}
  })
  await expect(f.begin()).rejects.toMatchObject({ code: 'session/agent-busy' })
  expect(f.source.agent.followup).not.toHaveBeenCalled()
})

it('does not reattach a destination detached after a lost create reply', async () => {
  const f = worktreeHandoff()
  await f.begin()
  f.source.finish('summary')
  const create = f.create.getMockImplementation()!
  f.create.mockImplementationOnce(async (request) => {
    await create(request)
    throw new Error('lost reply')
  })
  await expect(f.service.action('original', { kind: 'status' }, f.allow)).rejects.toThrow('lost reply')
  const project = f.workspaces[0]!
  const detached = project.sessionIds.pop()!
  await expect(f.mount().action('original', { kind: 'status' }, f.allow)).rejects.toMatchObject({
    code: 'session/agent-busy',
  })
  expect(project.sessionIds).toEqual(['original'])
  expect(f.sessions.get(detached)!.agent.followup).not.toHaveBeenCalled()
  expect(f.move).not.toHaveBeenCalled()
  expect(f.create).toHaveBeenCalledTimes(1)
})

it.each(['before move', 'after move', 'old draft'] as const)(
  'resumes the same named-project handoff after %s and preserves its checkout and history scope',
  async (interruption) => {
    const f = worktreeHandoff()
    await f.begin()
    const record = f.store.readHandoff('original', f.id)!
    if (interruption === 'old draft') {
      const { destinationWorktree: _, ...legacy } = record
      f.store.writeHandoff(legacy)
    } else {
      const move = f.move.getMockImplementation()!
      f.move.mockImplementationOnce(async (...args) => {
        if (interruption === 'after move') await move(...args)
        throw new Error('connection interrupted')
      })
    }
    f.source.finish('worktree summary')
    const status = { kind: 'status', id: f.id } as const
    if (interruption !== 'old draft')
      await expect(f.service.action('original', status, f.allow)).rejects.toThrow('connection interrupted')
    const resumed = f.mount()
    const draft = (await resumed.action('original', status, f.allow))!
    const id = draft.destinationSessionId!
    const child = f.sessions.get(id)!.agent
    expect(draft.phase).toBe('draft')
    expect(f.create).toHaveBeenCalledTimes(1)
    expect(f.workspaces[0]!.sessionIds).toContain(id)
    expect(child.session.header.cwd).toBe('/project')
    const expectedCwd = interruption === 'old draft' ? '/project' : f.worktree
    expect(f.directories.get(id) ?? child.session.header.cwd).toBe(expectedCwd)
    expect(child.inbox.nextStep).toHaveLength(interruption === 'old draft' ? 0 : 1)
    await resumed.action(
      id,
      {
        kind: 'send',
        id: f.id,
        revision: draft.revision,
        document: draft.document,
        instruction: '',
        allowHistory: true,
      },
      f.allow,
    )
    expect(child.followup.mock.calls[0]![0].source).toMatchObject({
      launchScope: { workspaceId: 'project', cwd: expectedCwd },
    })
    const grant = await f.mount().historyFor(id)
    expect(grant).toMatchObject({ workspaceId: 'project', sourceCwd: '/project', sourceExecutionCwd: f.worktree })
    expect(grant?.destinationWorktree ?? grant?.sourceCwd).toBe(expectedCwd)
  },
)

it.each(['user moved', 'user moved back', 'checkout removed'] as const)(
  'preserves the draft text and avoids sending or relocating a destination when %s',
  async (change) => {
    const f = worktreeHandoff()
    await f.begin()
    f.source.finish('saved worktree summary')
    const status = { kind: 'status', id: f.id } as const
    if (change === 'checkout removed') {
      f.move.mockRejectedValueOnce(new HarnessError('missing', 'WORKING_DIRECTORY_NOT_FOUND'))
    } else {
      f.move.mockRejectedValueOnce(new Error('transient interruption'))
      await expect(f.service.action('original', status, f.allow)).rejects.toThrow('transient interruption')
      const id = f.store.readHandoff('original', f.id)!.requestedDestinationId
      const child = f.sessions.get(id)!
      child.append('workspace-root/change', { cwd: '/different' })
      f.directories.set(id, '/different')
      if (change === 'user moved back') {
        child.append('workspace-root/change', { cwd: '/project' })
        f.directories.set(id, '/project')
      }
    }
    expect(await f.mount().action('original', status, f.allow)).toMatchObject({
      phase: 'interrupted',
      document: 'saved worktree summary',
      destinationSessionId: null,
    })
    const child = f.sessions.get(f.store.readHandoff('original', f.id)!.requestedDestinationId)!.agent
    expect(child.followup).not.toHaveBeenCalled()
    expect(f.create).toHaveBeenCalledTimes(1)
    expect(f.move).toHaveBeenCalledTimes(1)
  },
)

it('keeps the edited handoff unsent if DSH recovers a deleted checkout after the preview', async () => {
  const f = worktreeHandoff()
  await f.begin()
  f.source.finish('private summary')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  f.ensure.mockImplementationOnce(async (agent) => f.move(agent, agent.session.header.cwd))
  const result = await f.mount().action(
    id,
    {
      kind: 'send',
      id: f.id,
      revision: draft.revision,
      document: 'edited summary',
      instruction: 'continue',
      allowHistory: true,
    },
    f.allow,
  )
  expect(result).toMatchObject({ phase: 'interrupted', document: 'edited summary', allowHistory: false })
  expect(f.sessions.get(id)!.agent.followup).not.toHaveBeenCalled()
  expect(await f.mount().historyFor(id)).toBeUndefined()
})

it('retains the summary without transferring it if the source moved during generation', async () => {
  const f = fixture()
  await f.begin()
  f.source.finish('completed at the original location')
  f.workspaces.push({ id: 'another-workspace', directories: ['/another'], sessionIds: ['original'] })
  expect(await f.service.action('original', { kind: 'status' }, f.allow)).toMatchObject({
    phase: 'interrupted',
    destinationSessionId: null,
    document: 'completed at the original location',
  })
  expect(f.create).not.toHaveBeenCalled()
})

it.each(['workspace', 'cwd'])('keeps the document out of a destination with a changed %s', async (move) => {
  const f = fixture()
  await f.begin()
  f.source.finish('private source summary')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  const send = () =>
    f.service.action(
      id,
      {
        kind: 'send',
        id: f.id,
        revision: draft.revision,
        document: draft.document,
        allowHistory: true,
        instruction: '',
      },
      f.allow,
    )
  if (move === 'workspace') f.workspaces.push({ id: 'other', directories: ['/project'], sessionIds: [id] })
  else f.directories.set(id, '/other')
  await expect(send()).rejects.toMatchObject({ code: 'session/agent-busy' })
  expect(f.sessions.get(id)!.agent.followup).not.toHaveBeenCalled()
  f.workspaces.length = 0
  f.directories.clear()
  const current = (await f.service.action(id, { kind: 'status' }, f.allow))!
  await f.service.action(
    id,
    {
      kind: 'send',
      id: f.id,
      revision: current.revision,
      document: current.document,
      allowHistory: true,
      instruction: '',
    },
    f.allow,
  )
  expect(f.sessions.get(id)!.agent.followup.mock.calls[0]![0].source).toMatchObject({
    launchScope: { workspaceId: null, cwd: '/project' },
  })
})

it('retries discovery errors but releases the source and keeps its document when the named model disappears', async () => {
  const f = fixture()
  await f.begin()
  f.source.finish('finished summary')
  const read = () => f.service.action('original', { kind: 'status' }, f.allow)
  f.listModels.mockRejectedValueOnce(new Error('Agent probe disconnected'))
  await expect(read()).rejects.toThrow('probe disconnected')
  expect(f.create).not.toHaveBeenCalled()
  f.listModels.mockResolvedValueOnce([])
  expect(await read()).toMatchObject({ phase: 'interrupted', destinationSessionId: null, document: 'finished summary' })
  expect(await f.mount().action('original', { kind: 'status' }, f.allow)).toMatchObject({ phase: 'interrupted' })
  expect(f.create).not.toHaveBeenCalled()
  expect(
    await f.service.action('original', { kind: 'begin', id: randomUUID(), locale: 'en', target: f.target }, f.allow),
  ).toMatchObject({ phase: 'summarizing' })
})

it.each(['archived', 'deleted'])('recovers the latest edited source document after its target is %s', async (state) => {
  const f = fixture()
  await f.begin()
  f.source.finish('generated')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  await f.service.action(
    id,
    {
      kind: 'save',
      id: f.id,
      revision: draft.revision,
      document: 'private edit',
      instruction: 'verify',
      allowHistory: true,
    },
    f.allow,
  )
  if (state === 'archived') f.archived.push(id)
  else {
    f.sessions.delete(id)
    f.stat.mockRejectedValueOnce(new Error('unavailable storage'))
    await expect(f.service.action('original', { kind: 'status' }, f.allow)).rejects.toThrow('unavailable storage')
    f.stat.mockResolvedValueOnce({})
    expect(await f.service.action('original', { kind: 'status' }, f.allow)).toMatchObject({
      phase: 'draft',
      destinationSessionId: id,
    })
  }
  const read = () => f.mount().action('original', { kind: 'status' }, f.allow)
  expect(await read()).toMatchObject({
    phase: 'interrupted',
    destinationSessionId: null,
    allowHistory: false,
    document: 'private edit',
    instruction: 'verify',
  })
  const restricted = (session: string) => {
    if (session === id) throw new Error('access revoked')
  }
  await expect(f.service.action('original', { kind: 'status' }, restricted)).rejects.toThrow('access revoked')
  expect(await read()).toMatchObject({ phase: 'interrupted', destinationSessionId: null })
  expect(
    await f.service.action('original', { kind: 'begin', id: randomUUID(), locale: 'en', target: f.target }, f.allow),
  ).toMatchObject({ phase: 'summarizing' })
  expect(f.create).toHaveBeenCalledTimes(1)
})

it('never recreates a destination deleted after creation was accepted but its reply was lost', async () => {
  const f = fixture()
  await f.begin()
  f.source.finish('complete')
  let accepted = ''
  f.create.mockImplementationOnce(({ sessionId }) => {
    accepted = sessionId
    f.sessions.set(sessionId, conversation(sessionId, f.target, false))
    return Promise.reject(new Error('lost create reply'))
  })
  await expect(f.service.action('original', { kind: 'status' }, f.allow)).rejects.toThrow('lost create reply')
  f.sessions.delete(accepted)
  expect(await f.mount().action('original', { kind: 'status' }, f.allow)).toMatchObject({
    phase: 'interrupted',
    destinationSessionId: null,
    document: 'complete',
  })
  expect(f.create).toHaveBeenCalledTimes(1)
})

it('requires the latest draft revision to discard from either session', async () => {
  const f = fixture()
  await f.begin()
  f.source.finish('written')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  const saved = (await f.service.action(
    id,
    {
      kind: 'save',
      id: f.id,
      revision: draft.revision,
      document: 'edited elsewhere',
      instruction: '',
      allowHistory: false,
    },
    f.allow,
  ))!
  for (const cancel of [
    { kind: 'cancel', id: f.id } as const,
    { kind: 'cancel', id: f.id, revision: draft.revision } as const,
  ])
    await expect(f.mount().action('original', cancel, f.allow)).rejects.toMatchObject({
      details: { reason: 'HANDOFF_STALE_DRAFT' },
    })
  expect(await f.service.action(id, { kind: 'status' }, f.allow)).toMatchObject({
    phase: 'draft',
    document: 'edited elsewhere',
  })
  expect(
    await f.service.action('original', { kind: 'cancel', id: f.id, revision: saved.revision }, f.allow),
  ).toMatchObject({ phase: 'cancelled', document: '' })
  expect(f.sessions.get(id)!.agent.followup).not.toHaveBeenCalled()
})

it('recovers an interrupted onward handoff on reload, then restores the link to the incoming conversation', async () => {
  const f = fixture()
  await f.begin()
  const previous = f.store.readHandoff('original', f.id)!
  await f.service.action('original', { kind: 'cancel', id: f.id }, f.allow)
  const incoming = f.store.writeHandoff({
    ...previous,
    revision: 0,
    id: randomUUID(),
    sourceSessionId: 'earlier',
    destinationSessionId: 'original',
    phase: 'completed',
  })
  const onward = randomUUID()
  const begin = (id: string) =>
    f.service.action('original', { kind: 'begin', id, locale: 'en', target: f.target }, f.allow)
  const read = () => f.mount().action('original', { kind: 'status' }, f.allow)
  await begin(onward)
  f.source.finish('keep the onward summary')
  f.listModels.mockResolvedValueOnce([])
  await f.service.action('original', { kind: 'status', id: onward }, f.allow)
  expect(await read()).toMatchObject({ id: onward, phase: 'interrupted', document: 'keep the onward summary' })
  const next = randomUUID()
  await begin(next)
  await f.service.action('original', { kind: 'cancel', id: next }, f.allow)
  expect(await read()).toMatchObject({ id: incoming.id, sourceSessionId: 'earlier', phase: 'completed' })
})

it('refuses a changed target and never grants history from a document-only transfer', async () => {
  const f = fixture()
  await f.begin()
  f.source.finish('summary')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  const send = () =>
    f.service.action(
      id,
      { id: f.id, revision: draft.revision, kind: 'send', document: 'shared', instruction: '', allowHistory: false },
      f.allow,
    )
  const destination = f.sessions.get(id)!
  destination.agent.model.select({ provider: 'acp-other', model: 'replacement' })
  await expect(send()).rejects.toThrow()
  expect(destination.agent.followup).not.toHaveBeenCalled()
  destination.agent.model.select(f.target)
  await send()
  expect(await f.service.historyFor(id)).toBeUndefined()
  expect(await f.service.historyFor('unrelated')).toBeUndefined()
})

it('budgets the source summary and preserves oversized multilingual edits before any destination input', async () => {
  const f = fixture()
  f.prepareCall.mockResolvedValue({ context: { contextWindow: 2048 } })
  await f.begin()
  expect(f.source.agent.followup.mock.calls[0]?.[0].content[0]).toMatchObject({
    text: expect.stringContaining('UTF-8 bytes'),
  })
  f.source.finish('initial summary')
  const draft = await f.service.action('original', { kind: 'status', id: f.id }, f.allow)
  const id = draft!.destinationSessionId!
  const edits = { document: '中文🌳\n"'.repeat(90), instruction: '额外要求', allowHistory: false }
  expect(edits.document.length).toBeLessThan(1024)
  await expect(
    f.service.action(id, { kind: 'send', id: f.id, revision: draft!.revision, ...edits }, f.allow),
  ).rejects.toMatchObject({ code: 'dsh-acp/handoff-budget' })
  const saved = f.store.readHandoff(id, f.id)!
  expect(saved).toMatchObject({ ...edits, phase: 'draft' })
  expect(f.sessions.get(id)!.agent.followup).not.toHaveBeenCalled()
  expect(await f.service.historyFor(id)).toBeUndefined()
  await f.service.action(id, { kind: 'send', id: f.id, revision: saved.revision, ...edits, document: 'short' }, f.allow)
  expect(f.sessions.get(id)!.agent.followup).toHaveBeenCalledOnce()
  expect(await f.service.historyFor(id)).toBeUndefined()
})

it.each(['replaced', 'advanced'])('does not summarize a source that was %s during a bounded read', async (change) => {
  const f = fixture()
  f.duringRead.mockImplementationOnce(() => {
    if (change === 'advanced') f.source.append('turn/start', { turn: 2 })
    else f.sessions.set('original', { ...f.source, agent: { ...f.source.agent } })
  })
  await expect(f.begin()).rejects.toMatchObject({ code: 'session/agent-busy' })
  expect(f.duringRead).toHaveBeenCalledExactlyOnceWith('original', 0, 2)
  expect(f.source.agent.followup).not.toHaveBeenCalled()
  expect(f.store.readHandoff('original')).toBeUndefined()
})

it('polls only the summary suffix and checks the original location before creating the destination', async () => {
  const f = fixture()
  for (let i = 2; i <= 150; i++) {
    f.source.append('turn/start', { turn: i })
    f.source.append('turn/end', { turn: i, reason: { kind: 'completed' } })
  }
  await f.begin()
  const status = () => f.service.action('original', { kind: 'status' }, f.allow)
  f.duringRead.mockClear()
  expect(await status()).toMatchObject({ phase: 'summarizing' })
  expect(await status()).toMatchObject({ phase: 'summarizing' })
  expect(f.duringRead.mock.calls).toEqual([
    ['original', 300, 301],
    ['original', 300, 301],
  ])
  f.source.finish('finished')
  expect(await status()).toMatchObject({ phase: 'draft', document: 'finished' })
  expect(f.duringRead).toHaveBeenCalledWith('original', 0, 300)
})

it('leaves a just-finished summary pending until a fresh receipt instead of interrupting or duplicating it', async () => {
  const f = fixture()
  await f.begin()
  f.duringRead.mockImplementationOnce(() => f.source.finish('finished while reading'))
  const status = () => f.service.action('original', { kind: 'status', id: f.id }, f.allow)
  expect(await status()).toMatchObject({ phase: 'summarizing' })
  expect(f.create).not.toHaveBeenCalled()
  expect(await status()).toMatchObject({ phase: 'draft', document: 'finished while reading' })
  expect(f.create).toHaveBeenCalledOnce()
  expect(f.source.agent.followup).toHaveBeenCalledOnce()
})

it('still cancels the same summary if its step advances during the receipt read', async () => {
  const f = fixture()
  await f.begin()
  f.source.append('turn/start', { turn: 2 })
  f.source.append('user/message', f.source.agent.inbox.nextTurn.shift())
  f.duringRead.mockImplementationOnce(() => f.source.append('step/start', { turn: 2, step: 1 }))
  expect(await f.service.action('original', { kind: 'cancel', id: f.id }, f.allow)).toMatchObject({
    phase: 'cancelled',
  })
  expect(f.source.agent.cancel).toHaveBeenCalledOnce()
  expect(f.duringRead).toHaveBeenLastCalledWith('original', 2, 6)
})

it('keeps cancellation retryable when no stable receipt is available', async () => {
  const f = fixture()
  await f.begin()
  f.source.append('turn/start', { turn: 2 })
  f.source.append('user/message', f.source.agent.inbox.nextTurn.shift())
  const cancel = () => f.service.action('original', { kind: 'cancel', id: f.id }, f.allow)
  f.duringRead.mockImplementation(() => f.source.append('step/start', { turn: 2, step: 1 }))
  await expect(cancel()).rejects.toThrow('changed or is busy')
  expect(f.source.agent.cancel).not.toHaveBeenCalled()
  f.duringRead.mockReset()
  expect(await cancel()).toMatchObject({ phase: 'cancelled' })
  expect(f.source.agent.cancel).toHaveBeenCalledOnce()
})

it('does not cancel a later turn while checking the claimed summary receipt', async () => {
  const f = fixture()
  await f.begin()
  f.duringRead.mockClear()
  f.source.append('turn/start', { turn: 2 })
  f.source.append('user/message', f.source.agent.inbox.nextTurn.shift())
  f.duringRead.mockImplementationOnce(() => {
    f.source.append('turn/end', { turn: 2, reason: { kind: 'completed' } })
    f.source.append('turn/start', { turn: 3 })
  })
  expect(await f.service.action('original', { kind: 'cancel', id: f.id }, f.allow)).toMatchObject({
    phase: 'cancelled',
  })
  expect(f.duringRead).toHaveBeenNthCalledWith(1, 'original', 2, 5)
  expect(f.duringRead).toHaveBeenLastCalledWith('original', 2, 7)
  expect(f.source.agent.cancel).not.toHaveBeenCalled()
})

it('does not queue a second first input if the destination advances during delivery validation', async () => {
  const f = fixture()
  await f.begin()
  f.source.finish('a summary')
  const draft = (await f.service.action('original', { kind: 'status' }, f.allow))!
  const id = draft.destinationSessionId!
  const dest = f.sessions.get(id)!
  dest.append('model/selection', f.target)
  f.duringRead.mockImplementation((reading) => {
    if (reading === id) dest.append('turn/start', { turn: 1 })
  })
  await expect(
    f.service.action(
      id,
      {
        kind: 'send',
        id: f.id,
        revision: draft.revision,
        document: draft.document,
        instruction: '',
        allowHistory: true,
      },
      f.allow,
    ),
  ).rejects.toMatchObject({ code: 'session/agent-busy' })
  expect(dest.agent.followup).not.toHaveBeenCalled()
  expect(f.store.readHandoff(id, f.id)?.phase).toBe('draft')
  expect(await f.service.historyFor(id)).toBeUndefined()
})
