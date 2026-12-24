import { transferWorkspaces, type TransferWorkspace } from '../../support/transfer-workspaces.ts'
import { sameTransferLocation } from '../../../src/contract/handoff.ts'
import { matchesTransferSource, transferLocation } from '../../../src/host/handoff/destination.ts'
import { AcpSessionFacts } from '../../../src/host/composition/session-facts.ts'
import { hasLocalToolHost } from '../../../src/host/handoff/execution-host.ts'
import LocalFileSystem from '@deepseek-ai/dsh-fs-local'
import WorkingDirectory from '@deepseek-ai/dsh-working-directory'
import { createDetachedSession, createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { scopeTarget } from '@deepseek-ai/dsh-scope'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Session } from '@deepseek-ai/dsh-session'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import {
  CreateSessionAuthority,
  createIndependentSession,
  installCreateAgentSession,
} from '../../../src/host/tools/create-agent-session.ts'
import { IndependentSessionRequests, independentSessionSchema } from '../../../src/persistence/independent-session.ts'

describe('independent Agent sessions', () => {
  let db: DatabaseSync
  beforeEach(() => {
    db = new DatabaseSync(':memory:')
    db.exec(independentSessionSchema)
  })
  afterEach(() => db.close())
  const selected = { agent: 'devin', model: 'swe-2-high' }
  function setup() {
    const requests = new IndependentSessionRequests(() => db)
    const deps = {
      requests,
      profileIds: () => ['devin'],
      targetProfile: (id: string) => (id === 'devin' ? 'profile-generation-1' : undefined),
      models: vi.fn(async () => [{ id: 'swe-2-high' }]),
      create: vi.fn(
        async (_source: string, _target: unknown, id: string, check: () => void, _existingOnly: boolean) => {
          check()
          return id
        },
      ),
      checkTaskHosts: vi.fn((_source: string, _destination?: string) => {}),
      submit: vi.fn(async () => {}),
      submitted: vi.fn(async () => false),
    }
    return { deps, requests }
  }
  it.each(['native', 'ptc'] as const)('withdraws and readmits the optional tool in the %s registry', async (mode) => {
    const ctx = new Context()
    try {
      await ctx.plugin(SessionStore)
      await ctx.plugin(MemorySessionDataService)
      await ctx.plugin(SessionProjectionRegistry)
      await ctx.plugin(SystemPrompt, {})
      await ctx.plugin(ToolRuntime)
      const ptc = mode === 'ptc' ? new PtcToolRegistry(ctx, { name: 'run_code' }) : undefined
      ctx.tools.setRoot(ptc ?? new NativeToolRegistry())
      const session = await createLiveSession(ctx, { id: SessionId('owner') })
      const agent = { id: session.id, session, status: 'running' } as Agent
      ctx.provide('agents', { list: () => [agent], get: () => agent })
      for (const name of ['llm', 'sessionQuery', 'sessionController', 'sessionPersistence', 'workspaceRegistry']) {
        ctx.provide(name, {})
      }
      let enabled = false
      const installed = setup()
      const shutdown = installCreateAgentSession(
        ctx,
        installed.requests,
        () => ['devin'],
        () => 'verified',
        () => enabled,
      )
      const step = () => ToolStep.capture(ctx.tools, agent)
      const definition = () =>
        (ptc?.bindings(agent, step()) ?? step().declarations).find((t) => t.name === 'create_agent_session')
      expect(definition()).toBeUndefined()
      enabled = true
      await ctx.parallel('loader/volatile-update', [])
      await expect.poll(definition).toBeDefined()
      const original = definition()!
      expect(original.host).toBe('independent')
      const originalStep = step()
      enabled = false
      await ctx.parallel('loader/volatile-update', [])
      expect(definition()).toBeUndefined()
      enabled = true
      await ctx.parallel('loader/volatile-update', [])
      expect(definition()).toBeDefined()
      expect(definition()).not.toBe(original)
      await expect(
        original.execute(selected, { agent, signal: new AbortController().signal } as never),
      ).rejects.toMatchObject({ code: 'ACP_SESSION_TOOL_DISABLED' })
      if (!ptc) expect(originalStep.declares(definition()!)).toBe(false)
      await shutdown()
    } finally {
      await ctx.fiber.dispose()
    }
  })
  it('rechecks the originating host before an independent task can enter the first step', async () => {
    const ctx = new Context()
    try {
      const session = { id: SessionId('target'), header: { cwd: '/project' } } as Session
      const origin = { id: SessionId('owner'), header: { cwd: '/project' } } as Session
      const agent = { id: session.id, session } as Agent
      const include = vi.fn()
      ctx.provide('tools', { include })
      ctx.provide('agents', { list: () => [] })
      ctx.provide('sessions', { get: (id: string) => (id === origin.id ? origin : session) })
      ctx.provide('workspaceRegistry', transferWorkspaces([]) as never)
      for (const name of ['llm', 'sessionQuery', 'sessionController', 'sessionPersistence']) ctx.provide(name, {})
      let withdrawn = false
      ctx.provide('execHostPolicy', {
        currentHost: () => ({ kind: 'local' }),
        allowedHosts: (subject: Session) => (withdrawn && subject === origin ? [] : [{ kind: 'local' }]),
      } as never)
      const shutdown = installCreateAgentSession(
        ctx,
        setup().requests,
        () => ['devin'],
        () => 'verified',
        () => true,
      )
      await expect.poll(() => include.mock.calls.length).toBeGreaterThan(0)
      const message = createUserMessage({
        source: {
          kind: 'dsh-acp-adapter/agent-task',
          sourceSessionId: origin.id,
          requestKey: 'request',
          agent: 'devin',
          model: selected.model,
          profileIdentity: 'verified',
          launchScope: { workspaceId: null, cwd: '/project' },
        },
        content: [],
      })
      const admit = () =>
        ctx.waterfall(
          scopeTarget(agent, undefined),
          'agent/pre-step',
          {
            agent,
            messages: [message],
            turn: 1,
            step: 1,
            signal: new AbortController().signal,
            modelSelection: { provider: 'acp-devin', model: selected.model },
          },
          async () => ({ kind: 'enter' as const, messages: [message] }),
        )
      expect(await admit()).toMatchObject({ kind: 'enter' })
      withdrawn = true
      await expect(admit()).rejects.toMatchObject({ code: 'ACP_SESSION_EXECUTION_HOST' })
      await shutdown()
    } finally {
      await ctx.fiber.dispose()
    }
  })
  it('creates one independent destination per owner input and task even when the bridge changes its call id', async () => {
    const { deps, requests } = setup()
    const create = (owner: string, args: typeof selected & { task?: string }) =>
      createIndependentSession(deps, 'source', owner, args, () => {})
    const first = await create('owner-input', selected)
    expect(first.status).toBe('created')
    expect(deps.submit).not.toHaveBeenCalled()
    expect(deps.create).toHaveBeenCalledWith(
      'source',
      { provider: 'acp-devin', model: 'swe-2-high' },
      first.sessionId,
      expect.any(Function),
      false,
    )
    expect(await create('owner-input', selected)).toEqual(first)
    const second = await create('owner-input', { ...selected, task: 'Check the tests' })
    expect(second.status).toBe('task-queued')
    expect(second.sessionId).not.toBe(first.sessionId)
    expect(await create('owner-input', { ...selected, task: 'Check the tests' })).toEqual(second)
    expect(deps.create).toHaveBeenCalledTimes(2)
    expect(deps.submit).toHaveBeenCalledTimes(1)
    expect(requests.list('source').map((row) => row.sessionId)).toEqual([second.sessionId, first.sessionId])
    expect(requests.list('unrelated')).toEqual([])
    const verified = requests.list('source', deps.targetProfile)
    expect(verified.map((row) => row.profileMatches)).toEqual([true, true])
    expect(JSON.stringify(verified)).not.toContain('profile-generation-1')
    expect(requests.list('source', () => 'replacement')).toEqual(requests.list('source'))
    expect(requests.list('source')[0]).toEqual({ ...selected, sessionId: second.sessionId })
    expect((await create('next-owner-input', selected)).sessionId).not.toEqual(first.sessionId)
  })
  it('allows a blank chat, refuses an automatic remote task and retries a changed destination exactly once', async () => {
    const { deps, requests } = setup()
    const task = { ...selected, task: 'run in the intended project' }
    let remote: 'source' | 'destination' | undefined = 'source'
    deps.checkTaskHosts.mockImplementation((_source, destination) => {
      if (remote === 'source' || (remote === 'destination' && destination)) throw new Error('check execution hosts')
    })
    const call = (args: typeof selected & { task?: string }) =>
      createIndependentSession(deps, 'source', 'owner', args, () => {})
    expect((await call(selected)).status).toBe('created')
    expect(deps.checkTaskHosts).not.toHaveBeenCalled()
    await expect(call(task)).rejects.toThrow('check execution hosts')
    expect(deps.create).toHaveBeenCalledTimes(1)
    remote = 'destination'
    await expect(call(task)).rejects.toThrow('check execution hosts')
    expect(deps.submit).not.toHaveBeenCalled()
    const target = requests.list('source')[0]!.sessionId
    remote = undefined
    expect(await call(task)).toEqual({ sessionId: target, status: 'task-queued' })
    expect(await call(task)).toEqual({ sessionId: target, status: 'task-queued' })
    expect(deps.create).toHaveBeenCalledTimes(2)
    expect(deps.submit).toHaveBeenCalledTimes(1)
  })

  it('reopens the reserved destination after a lost create reply and forbids minting a replacement', async () => {
    const { deps } = setup()
    deps.create.mockRejectedValueOnce(new Error('lost reply'))
    await expect(createIndependentSession(deps, 'source', 'owner', selected, () => {})).rejects.toThrow('lost reply')
    const reserved = deps.create.mock.calls[0]![2]
    const restarted = { ...deps, requests: new IndependentSessionRequests(() => db) }
    expect(await createIndependentSession(restarted, 'source', 'owner', selected, () => {})).toEqual({
      sessionId: reserved,
      status: 'created',
    })
    expect(deps.create.mock.calls[1]!.slice(2)).toEqual([reserved, expect.any(Function), true])
  })
  it('refuses to repair a pending task through a replacement installation with the same Agent and model IDs', async () => {
    const { deps } = setup()
    const args = { ...selected, task: 'Review project files' }
    deps.create.mockRejectedValueOnce(new Error('lost create reply'))
    await expect(createIndependentSession(deps, 'source', 'owner', args, () => {})).rejects.toThrow('lost create reply')
    const restarted = {
      ...deps,
      targetProfile: () => 'replacement-profile',
      requests: new IndependentSessionRequests(() => db),
    }
    await expect(createIndependentSession(restarted, 'source', 'owner', args, () => {})).rejects.toThrow(
      'ACP_SESSION_AGENT_CHANGED',
    )
    expect(deps.create).toHaveBeenCalledTimes(1)
    expect(deps.submit).not.toHaveBeenCalled()
  })
  it('reconciles task admission after restart without sending twice, even when the receipt is unavailable', async () => {
    const { deps } = setup()
    deps.submit.mockRejectedValueOnce(new Error('receipt was lost'))
    const args = { ...selected, task: 'Review docs' }
    await expect(createIndependentSession(deps, 'source', 'owner', args, () => {})).rejects.toThrow('receipt was lost')
    const restarted = { ...deps, requests: new IndependentSessionRequests(() => db) }
    await expect(createIndependentSession(restarted, 'source', 'owner', args, () => {})).rejects.toThrow(
      'TASK_UNCONFIRMED',
    )
    deps.submitted.mockResolvedValue(true)
    expect((await createIndependentSession(restarted, 'source', 'owner', args, () => {})).status).toBe('task-queued')
    expect(deps.submit).toHaveBeenCalledTimes(1)
    expect(deps.create).toHaveBeenCalledTimes(1)
  })
  it('requires a live named model and rechecks caller authority before creating', async () => {
    const { deps } = setup()
    await expect(
      createIndependentSession(deps, 'source', 'owner', { ...selected, agent: 'gone' }, () => {}),
    ).rejects.toThrow('UNKNOWN_AGENT')
    await expect(
      createIndependentSession(deps, 'source', 'owner', { ...selected, model: 'not-a-model' }, () => {}),
    ).rejects.toThrow('swe-2-high')
    const check = vi
      .fn()
      .mockImplementationOnce(() => {})
      .mockImplementationOnce(() => {
        throw new Error('revoked')
      })
    await expect(createIndependentSession(deps, 'source', 'owner', selected, check)).rejects.toThrow('revoked')
    expect(deps.create).not.toHaveBeenCalled()
    expect(deps.requests.list('source')).toEqual([])
  })
})

it('binds authority to an admitted foreground owner input in a main Session, including mixed owner/reader turns', () => {
  const auth = new CreateSessionAuthority()
  const session = { header: {} } as Session
  const message = (source: object) => createUserMessage({ content: [], source: source as UserMessage['source'] })
  const owner = message({ kind: 'user', rpcId: 'owner-1' })
  auth.claimed(session, 1, owner)
  expect(auth.owner(session)).toBeUndefined()
  auth.committed(session, owner)
  expect(auth.owner(session)).toBe(owner.id)
  auth.claimed(session, 1, message({ kind: 'user', rpcId: 'reader-2', principal: { type: 'guest' } }))
  expect(auth.owner(session)).toBeUndefined()
  auth.end(session)
  const task = message({ kind: 'dsh-acp-adapter/agent-task', sourceSessionId: 'other', requestKey: 'k' })
  auth.claimed(session, 2, task)
  auth.committed(session, task)
  expect(auth.owner(session)).toBeUndefined()
  const child = { header: { origin: 'subagent', delegationDepth: 1 } } as Session
  auth.claimed(child, 1, owner)
  auth.committed(child, owner)
  expect(auth.owner(child)).toBeUndefined()
})

it('binds owner requests to the original project and directories even when the Session follows a different environment', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(AcpSessionFacts)
    const session = await createLiveSession(ctx, { id: SessionId('owner'), meta: { cwd: '/project' } })
    const row: TransferWorkspace = { id: 'home', directories: ['/project', '/docs'], sessionIds: [session.id] }
    const workspaces = [row]
    ctx.provide('workspaceRegistry', transferWorkspaces(workspaces) as never)
    const placement = (source: Session) => transferLocation(ctx, source, 'placement')
    const auth = new CreateSessionAuthority(placement)
    const owner = createUserMessage({
      content: [],
      source: { kind: 'user', rpcId: 'request' } as UserMessage['source'],
    })
    auth.claimed(session, 1, owner)
    auth.committed(session, owner)
    session.append('environment/change', { id: 'env-home' })
    const original = auth.placement(session)!
    expect(original).toMatchObject({ workspaceId: 'home', cwd: '/project', environmentKey: expect.any(String) })
    expect(sameTransferLocation(placement(session), original)).toBe(true)
    expect(matchesTransferSource(ctx, session.id, original)).toBe(true)
    row.directories.push('/extra')
    expect(sameTransferLocation(placement(session), original)).toBe(false)
    row.directories.pop()
    row.sessionIds = []
    expect(matchesTransferSource(ctx, session.id, original)).toBe(false)
    expect(placement(session)).toBeUndefined()
    workspaces.push({ id: 'other', directories: ['/project'], sessionIds: [session.id] })
    expect(placement(session)).toBeUndefined()
    // DSH keeps the log entry even when deletion removes the old environment.
    workspaces.length = 0
    expect(placement(session)).toEqual({ workspaceId: null, cwd: '/project' })
  } finally {
    await ctx.fiber.dispose()
  }
})

it('reads the same official execution-host selection from attached and cold session data without opening an Agent', async () => {
  const ctx = new Context()
  try {
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    const cwd = process.cwd()
    await ctx.plugin(LocalFileSystem, { cwd })
    await ctx.plugin(WorkingDirectory, { defaultDirectory: cwd })
    await ctx.plugin(AcpSessionFacts)
    const session = await createDetachedSession(ctx, { id: SessionId('unloaded-source'), meta: { cwd } })
    const data = session.readonlyView()
    expect(hasLocalToolHost(ctx, session.id)).toBe(false)
    expect(hasLocalToolHost(ctx, session.id, data)).toBe(true)
    expect(hasLocalToolHost(ctx, 'different-id', data)).toBe(false)
    const legacy = { cwd, environment: { id: 'ssh-build', cwd } }
    session.append('workspace-root/change', legacy)
    expect(ctx.workingDirectory.host(session)).toBeUndefined()
    expect(ctx.sessionProjections.getProjections(session).values.acpExecution?.legacyToolEnvironment).toBe(true)
    expect(hasLocalToolHost(ctx, session)).toBe(false)
    expect(hasLocalToolHost(ctx, session.id, data)).toBe(false)
    session.append('workspace-root/change', { cwd, host: { id: 'ssh-build', cwd } })
    expect(ctx.sessionProjections.getProjections(session).values.acpExecution?.legacyToolEnvironment).toBeUndefined()
    expect(hasLocalToolHost(ctx, session)).toBe(false)
    expect(hasLocalToolHost(ctx, session.id, data)).toBe(false)
    session.append('workspace-root/change', { cwd })
    expect(hasLocalToolHost(ctx, session)).toBe(true)
    expect(hasLocalToolHost(ctx, session.id, data)).toBe(true)
    expect(ctx.sessions.get(session.id)).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})
