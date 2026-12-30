import { mkdtempDisposableSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError, type PeerScope } from '@deepseek-ai/dsh-typert-protocol'
import type { RemoteAccessAction, RemoteAccessBinding } from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-api-gateway'
import { createTeamManagement } from '../../../src/host/teams/management.ts'
import { createAcpSidecar, type AcpSidecar } from '../../../src/persistence/sidecar.ts'
import { createNativeForkRegistrar } from '../../../src/host/composition/native-fork.ts'
import { syntheticHistory } from '../../fixtures/antigravity-history.ts'
import { projectApprovalReviewPage } from '../../../src/host/composition/review-history.ts'
import { AccountUsageService } from '../../../src/remote/account/service.ts'
import { AcpRemoteService, type AcpRemoteServiceDeps } from '../../../src/remote/service.ts'
import type { AcpApprovalChildView, AcpTeamMemberView } from '../../../src/contract/remote.ts'
import { AcpNativeForkError } from '../../../src/domain/session/native-fork-error.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from '../../../src/contract/config-options.ts'
import { acpProbeConfigKey } from '../../../src/domain/session/agent-config.ts'
import { supportsLocalApprovalReview } from '../../../src/contract/approval-review.ts'
import { acpDeclaredModelRoute } from '../../../src/contract/model-selection.ts'

// Exercise the exact published Host dispatch and principal implementation,
// without depending on generated plugin artifacts or starting an HTTP server.
const requireDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const Registry = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-typert-registry')).href)
const Access = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-api-remote-access')).href)
const Gateway = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-api-gateway')).href)
const Connection = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-client-connection')).href)

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface PrincipalMap {
    'acp-resource-test': { readonly kind: 'acp-resource-test' }
  }
}

const contexts: Context[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()))
})

const actions: readonly RemoteAccessAction[] = [
  'dshAcp/teamMembers',
  'dshAcp/teamInteraction',
  'dshAcp/setTeamInteraction',
  'dshAcp/approvalChildren',
  'dshAcp/createdAgentSessions',
  'dshAcp/teamMemberModels',
  'dshAcp/setTeamMemberModel',
  'dshAcp/setTeamMemberMode',
  'subagents/selectModelByUser',
  'dshAcp/health',
  'dshAcp/scanLocalAgents',
  'dshAcp/accountUsage',
  'dshAcp/renameAgent',
  'dshAcp/storageUsage',
  'dshAcp/scheduleStorageCompaction',
  'dshAcp/recentApprovalReviews',
  'dshAcp/handoff',
  'dshAcp/projectedSubagentIds',
  'dshAcp/backendOf',
  'dshAcp/activitySnapshot',
  'dshAcp/activityDetail',
  'dshAcp/activityFollow',
  'dshAcp/agentSessionSnapshot',
  'dshAcp/agentSessionFollow',
  'dshAcp/recoverySnapshot',
  'dshAcp/registerNativeFork',
  'dshAcp/nativeForkScope',
  'dshAcp/nativeForkUnsupported',
  'dshAcp/prepareNativeFork',
  'dshAcp/retryModelSwitchInput',
  'dshAcp/confirmUnsentModel',
]

const member: AcpTeamMemberView = {
  sessionId: 'member',
  profileId: 'test',
  name: 'worker',
  status: 'inactive',
  model: 'test-model',
  description: null,
}

async function fixture(
  options: {
    scanSeam?: Extract<NonNullable<AcpRemoteServiceDeps['subprocess']>, { ok: true }>['seam']
    reviewer?: Pick<AcpRemoteServiceDeps, 'registry' | 'subprocess'>
    storage?: AcpRemoteServiceDeps['storage']
    ownedSessionReadGate?: AcpRemoteServiceDeps['ownedSessionReadGate']
    recentApprovalReviews?: AcpRemoteServiceDeps['recentApprovalReviews']
    agentSessionControl?: AcpRemoteServiceDeps['agentSessionControl']
    sessionReads?: Pick<
      AcpRemoteServiceDeps,
      'activityTimeline' | 'recoveryStateStore' | 'agentSessionChanges' | 'sessionDeletion'
    >
    management?: (ctx: Context) => NonNullable<AcpRemoteServiceDeps['teamManagement']>
  } = {},
) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(Registry.default)
  await ctx.plugin(Access.default)
  await ctx.plugin(Gateway.default)
  ctx.typert.resources.register('session', { field: 'sessionId' })
  let held: readonly RemoteAccessBinding[] = []
  const bindings = vi.fn(() => held)
  ctx.remoteAccess.registerPolicy('acp-resource-test', { bindings })
  const members = vi.fn(async () => [{ ...member, resourcePath: ['lead', member.sessionId] }])
  const models = vi.fn(async () => ({ currentModel: 'test-model', pendingModel: null, models: [], writable: true }))
  const selectModel = vi.fn<NonNullable<NonNullable<AcpRemoteServiceDeps['teamManagement']>['selectModel']>>(
    async () => ({
      currentModel: 'test-model',
      pendingModel: null,
      models: [],
      writable: true,
    }),
  )
  const backend = vi.fn(async (): Promise<string | undefined> => 'acp-test')
  const nativeFork = vi.fn<NonNullable<AcpRemoteServiceDeps['nativeFork']>>(async () => {})
  const retryModelSwitchInput = vi.fn<NonNullable<AcpRemoteServiceDeps['retryModelSwitchInput']>>(async () => {})
  const restoreHandoffSource = vi.fn<NonNullable<AcpRemoteServiceDeps['restoreHandoffSource']>>(
    async (_id, _source, _target, authorize) => authorize(),
  )
  const handoff = vi.fn<NonNullable<AcpRemoteServiceDeps['handoff']>>(async (_id, _command, authorize) => {
    authorize('destination')
    return null
  })
  const nativeForkUnsupported = vi.fn(async () => true)
  const prepareNativeFork = vi.fn(async (): Promise<'ready' | 'auth-required' | 'access-denied'> => 'ready')
  const nativeForkScope = vi.fn(() => '11111111-1111-4111-8111-111111111111')
  const approvalChildren = vi.fn(async (): Promise<readonly AcpApprovalChildView[]> => [
    {
      sessionId: 'member',
      parentSessionId: 'lead',
      name: 'worker',
      mode: 'continuable',
      path: [{ sessionId: 'member', name: 'worker' }],
    },
    {
      sessionId: 'nested',
      parentSessionId: 'middle',
      name: 'nested worker',
      mode: 'continuable',
      path: [
        { sessionId: 'middle', name: 'middle' },
        { sessionId: 'nested', name: 'nested worker' },
      ],
    },
  ])
  new AcpRemoteService(ctx, {
    ...(options.storage && { storage: options.storage }),
    createdSessions: () => [{ sessionId: 'member', agent: 'codex', model: 'target' }],
    registry: { agents: () => new Map(), probeCacheFor: () => undefined },
    ...options.reviewer,
    nativeFork,
    retryModelSwitchInput,
    restoreHandoffSource,
    handoff,
    nativeForkScope,
    nativeForkUnsupported,
    prepareNativeFork,
    ...(options.agentSessionControl && { agentSessionControl: options.agentSessionControl }),
    ...options.sessionReads,
    ...(options.recentApprovalReviews && { recentApprovalReviews: options.recentApprovalReviews }),
    ...(options.scanSeam
      ? { subprocess: { ok: true as const, seam: options.scanSeam } }
      : { checkExecutable: async () => true }),
    queryVersion: async () => null,
    ownedSessionReadGate: options.ownedSessionReadGate ?? (async () => true),
    teamManagement: options.management?.(ctx) ?? { members, models, selectModel },
    approvalChildren,
    projectedSubagentIds: async () => ['lead', 'member', 'other'],
    listLiveSessions: () =>
      ['lead', 'member', 'other'].map((sessionId) => ({
        sessionId,
        continuity: { status: 'ok', cause: null, detail: null },
      })),
    backendFacts: { readBindingProvider: backend, peekHeaderProvider: backend, hasLiveAgent: () => true },
  })
  const owner: PeerScope = new Connection.Peer(ctx, { principal: { kind: 'owner' } })
  const restricted: PeerScope = new Connection.Peer(ctx, { principal: { kind: 'acp-resource-test' } })
  const hold = (sessions: readonly string[], global = false, sessionActions = actions, globalActions = actions) => {
    held = [
      ...sessions.map((id): RemoteAccessBinding => ({
        role: { name: 'acp-test-session', resource: 'session', actions: sessionActions },
        resource: { kind: 'session', id: SessionId(id) },
      })),
      ...(global
        ? [
            {
              role: { name: 'acp-test-global', resource: 'global' as const, actions: globalActions },
              resource: { kind: 'global' as const },
            },
          ]
        : []),
    ]
  }
  const call = (peer: PeerScope, method: string, args: Record<string, unknown> = {}) =>
    ctx.typertGateway.invoke({ peer, namespace: 'dshAcp', method, args })
  return {
    ctx,
    owner,
    restricted,
    hold,
    call,
    members,
    models,
    selectModel,
    approvalChildren,
    backend,
    bindings,
    retryModelSwitchInput,
    restoreHandoffSource,
    handoff,
    nativeFork,
    nativeForkScope,
    nativeForkUnsupported,
    prepareNativeFork,
  }
}

describe('ACP resources through the published Gateway and Peer', () => {
  it('requires both global grants for a move and rechecks them under the configuration lock', async () => {
    const h = await fixture()
    const input = {
      sourceId: 'source',
      targetId: 'target',
      expectedRevision: 4,
      profile: { name: 'Agent', command: 'agent', args: [], env: {} },
      remove: [],
    }
    const ns = 'dsh-acp-adapter'
    const original = { ...input.profile, env: { LABEL: 'synthetic-value' } }
    const entry = { options: { id: ns, name: '@zaimokuza/dsh-acp-adapter' } }
    const describe = vi.fn(() => [{ ns, revision: 4 }])
    const release = Promise.withResolvers<void>()
    const started = Promise.withResolvers<void>()
    const committed = vi.fn()
    const edit = vi.fn(async (_entry, change) => {
      started.resolve()
      await release.promise
      committed(change({ agents: { source: original } }, {}))
    })
    h.ctx.provide('settings', { writable: true, describe } as never)
    h.ctx.provide('configEditor', { entries: () => [entry], edit } as never)
    const move = () => h.call(h.restricted, 'renameAgent', input)
    h.hold([], true, [], ['settings/mutate'])
    await expect(move()).rejects.toMatchObject({ code: 'remote-access/denied' })
    h.hold([], true, [], ['dshAcp/renameAgent'])
    await expect(move()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(edit).not.toHaveBeenCalled()
    h.hold([], true, [], ['settings/mutate', 'dshAcp/renameAgent'])
    const pending = move()
    await started.promise
    h.hold([], true, [], ['dshAcp/renameAgent'])
    release.resolve()
    await expect(pending).rejects.toBeDefined()
    expect(committed).not.toHaveBeenCalled()
    expect(describe).not.toHaveBeenCalled()
    await expect(h.call(h.owner, 'renameAgent', input)).resolves.toBeUndefined()
    expect(committed).toHaveBeenCalledExactlyOnceWith({ agents: { target: original } })
    expect(describe).toHaveBeenCalledWith({ redactSecrets: true })
  })

  it('returns safe permission history from the requested SQLite session and rechecks ownership and grants', async () => {
    using folder = mkdtempDisposableSync(join(tmpdir(), 'dsh-acp-review-history-'))
    const sidecar = createAcpSidecar({ root: folder.path })
    try {
      for (const id of ['lead', 'other']) {
        await sidecar.append(SessionId(id), {
          kind: 'permission',
          time: 1,
          data: {
            phase: 'ai-review-result',
            requestId: 'request',
            attemptId: 'attempt',
            agentSessionId: 'agent',
            toolCallId: 'call',
            model: id + '/review',
            policyVersion: '1',
            operationHash: 'hash',
            durationMs: 12,
            status: 'not_high',
            reason: 'Writes outside the requested directory.',
            detail: { paths: ['docs/draft.md'] },
            taskScope: 'within_scope',
          },
        })
      }
      let owned = true
      let afterRead = () => {}
      const read = vi.fn(async (id: string, beforeSeq?: number) => {
        const reviews = await sidecar.readPermissionHistory(SessionId(id), projectApprovalReviewPage, beforeSeq)
        afterRead()
        return reviews
      })
      const h = await fixture({ ownedSessionReadGate: () => owned, recentApprovalReviews: read })
      const call = (id: string) => h.call(h.restricted, 'recentApprovalReviews', { sessionId: id })
      h.hold(['lead', 'empty'])
      await expect(call('lead')).resolves.toEqual({
        sessionId: 'lead',
        reviews: [
          {
            seq: 1,
            reviewSeq: 1,
            reviewTime: 1,
            time: 1,
            reason: 'Writes outside the requested directory.',
            detail: { paths: ['docs/draft.md'] },
            durationMs: 12,
            reviewer: 'devin',
            model: 'lead/review',
            judgment: 'not_high',
            scope: 'within_scope',
            reply: 'unrecorded',
          },
        ],
      })
      await expect(call('empty')).resolves.toEqual({ sessionId: 'empty', reviews: [] })
      await expect(call('other')).rejects.toMatchObject({ code: 'remote-access/denied' })
      expect(read).toHaveBeenCalledTimes(2)
      const page = (beforeSeq: number) =>
        h.call(h.restricted, 'recentApprovalReviews', { sessionId: 'lead', beforeSeq })
      await expect(page(0)).rejects.toMatchObject({ code: 'gateway/bad-request' })
      await expect(page(1)).resolves.toEqual({ sessionId: 'lead', reviews: [] })
      expect(read).toHaveBeenLastCalledWith('lead', 1)
      owned = false
      await expect(call('lead')).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
      expect(read).toHaveBeenCalledTimes(3)
      owned = true
      afterRead = () => h.hold([])
      await expect(call('lead')).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
      h.hold(['lead'])
      afterRead = () => {
        owned = false
      }
      await expect(call('lead')).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
      owned = true
      read.mockRejectedValueOnce(new Error('audit database unavailable'))
      await expect(call('lead')).rejects.toMatchObject({
        code: 'dsh-acp/config',
        message: 'ACP approval history could not be read',
      })
    } finally {
      await sidecar.dispose()
    }
  })
  it('scopes the team interaction preference to the root and its write action before any member exists', async () => {
    const view = { interaction: null, defaultInteraction: 'members' as const, availableBeforeMembers: true }
    const readInteraction = vi.fn(() => view)
    const setInteraction = vi.fn(async () => ({ ...view, interaction: 'interactive' as const }))
    const h = await fixture({ management: () => ({ members: async () => [], readInteraction, setInteraction }) })
    h.hold(['lead'], false, ['dshAcp/teamInteraction'])
    await expect(h.call(h.restricted, 'teamInteraction', { lead: 'lead' })).resolves.toEqual(view)
    await expect(h.call(h.restricted, 'teamInteraction', { lead: 'other' })).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    const change = { lead: 'lead', interaction: 'interactive' }
    await expect(h.call(h.restricted, 'setTeamInteraction', change)).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    expect(setInteraction).not.toHaveBeenCalled()
    h.hold(['lead'])
    await expect(h.call(h.restricted, 'setTeamInteraction', change)).resolves.toMatchObject({
      interaction: change.interaction,
    })
    await expect(
      h.call(h.restricted, 'setTeamInteraction', { lead: 'other', interaction: null }),
    ).rejects.toMatchObject({ code: 'remote-access/denied' })
    await expect(h.call(h.restricted, 'setTeamInteraction', { lead: 'lead', interaction: 'all' })).rejects.toBeDefined()
    expect(setInteraction).toHaveBeenCalledExactlyOnceWith('lead', 'interactive')
  })
  it('keeps local account information behind global Host settings management', async () => {
    const h = await fixture()
    const args = { agentId: 'devin' }
    h.hold(['reader'])
    await expect(h.call(h.restricted, 'accountUsage', args)).rejects.toMatchObject({ code: 'remote-access/denied' })
    h.hold([], true)
    await expect(h.call(h.restricted, 'accountUsage', args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    await expect(h.call(h.owner, 'accountUsage', args)).resolves.toMatchObject({ status: 'unsupported' })
  })

  it('authorizes automatic quota reads before dispatch and keeps peeks passive', async () => {
    const h = await fixture()
    const args = { agentId: 'codex', refresh: false, peek: false, automatic: true }
    const read = vi.spyOn(AccountUsageService.prototype, 'read').mockResolvedValue({
      status: 'available',
      provider: 'codex',
      checkedAt: null,
      plan: null,
      credits: null,
      windows: [],
    })
    try {
      h.hold([], true, [], ['settings/mutate'])
      await expect(h.call(h.restricted, 'accountUsage', args)).rejects.toMatchObject({ code: 'remote-access/denied' })
      h.hold([], true, [], ['dshAcp/accountUsage'])
      await expect(h.call(h.restricted, 'accountUsage', args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
      expect(read).not.toHaveBeenCalled()
      h.hold([], true, [], ['settings/mutate', 'dshAcp/accountUsage'])
      await h.call(h.restricted, 'accountUsage', args)
      expect(read).toHaveBeenCalledExactlyOnceWith('codex', false, false, true, expect.any(Function))
      await h.call(h.restricted, 'accountUsage', { ...args, peek: true })
      expect(read).toHaveBeenLastCalledWith('codex', false, true)
      await h.call(h.restricted, 'accountUsage', { agentId: 'codex', refresh: true })
      expect(read).toHaveBeenLastCalledWith('codex', true, false, false, expect.any(Function))
    } finally {
      read.mockRestore()
    }
  })

  it.each(['dshAcp/accountUsage', 'settings/mutate'] as const)(
    'withdraws account data if the caller loses %s while awaiting a response',
    async (revoked) => {
      const h = await fixture()
      const access = ['dshAcp/accountUsage', 'settings/mutate'] as const
      h.hold([], true, [], access)
      const started = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      const read = vi.spyOn(AccountUsageService.prototype, 'read').mockImplementation(async () => {
        started.resolve()
        await finish.promise
        return { provider: 'codex', status: 'ready', checkedAt: 1, plan: 'Team', credits: '0', windows: [] }
      })
      const call = h.call(h.restricted, 'accountUsage', { agentId: 'codex', refresh: false, peek: true })
      await started.promise
      h.hold(
        [],
        true,
        [],
        access.filter((action) => action !== revoked),
      )
      finish.resolve()
      await expect(call).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
      expect(read).toHaveBeenCalledExactlyOnceWith('codex', false, true)
      read.mockRestore()
    },
  )
  it('scans only preset commands for managers without launching or exposing paths', async () => {
    const spawn = vi.fn()
    const missing = Object.assign(new Error('missing'), { code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
    const resolveExecutable = vi.fn(async (command: string) => {
      if (['codebuddy', 'codex-acp', 'agy', 'opencode'].includes(command)) return '/fixture/bin/' + command
      throw missing
    })
    const h = await fixture({ scanSeam: { localExecution: true, spawn, resolveExecutable } })
    h.hold([], true, [], ['dshAcp/scanLocalAgents'])
    await expect(h.call(h.restricted, 'scanLocalAgents')).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(resolveExecutable).not.toHaveBeenCalled()
    h.hold([], true, [], ['dshAcp/scanLocalAgents', 'settings/mutate'])
    await expect(h.call(h.restricted, 'scanLocalAgents')).resolves.toEqual([
      { id: 'antigravity-acp', command: 'agy' },
      { id: 'codebuddy-code', command: 'codebuddy' },
      { id: 'codex-acp', command: 'codex-acp' },
      { id: 'opencode', command: 'opencode' },
    ])
    const names = resolveExecutable.mock.calls.map(([name]) => name)
    expect(names).toContain('claude-agent-acp')
    expect(names).not.toContain('kimi')
    expect(names).not.toContain('')
    expect(spawn).not.toHaveBeenCalled()
    resolveExecutable.mockRejectedValue(missing)
    await expect(h.call(h.owner, 'scanLocalAgents')).resolves.toEqual([])
    resolveExecutable.mockRejectedValue(new Error('private remote diagnostic'))
    await expect(h.call(h.owner, 'scanLocalAgents')).rejects.toMatchObject({
      code: 'dsh-acp/config',
      message: 'Executable lookup unavailable',
    })
    resolveExecutable.mockClear().mockImplementation(async (command) => {
      h.hold([])
      return '/fixture/bin/' + command
    })
    await expect(h.call(h.restricted, 'scanLocalAgents')).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(resolveExecutable).toHaveBeenCalledOnce()
    expect(spawn).not.toHaveBeenCalled()
  })

  it('scans a single-slot SSH executor in order and stops on the first transport failure', async () => {
    let busy = false
    const resolveExecutable = vi.fn(async (command: string) => {
      if (busy) throw new Error('SSH helper pending request limit reached')
      busy = true
      await Promise.resolve()
      busy = false
      if (command === 'codebuddy-code')
        throw Object.assign(new Error('missing'), { code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
      return '/remote/private/' + command
    })
    const h = await fixture({ scanSeam: { spawn: vi.fn(), resolveExecutable } })
    const result = await h.call(h.owner, 'scanLocalAgents')
    expect(result).toEqual(expect.arrayContaining([{ id: 'codebuddy-code', command: 'codebuddy' }]))
    expect(resolveExecutable.mock.calls.length).toBeGreaterThan(4)

    resolveExecutable.mockClear().mockRejectedValueOnce(new Error('SSH connection lost'))
    await expect(h.call(h.owner, 'scanLocalAgents')).rejects.toMatchObject({ code: 'dsh-acp/config' })
    expect(resolveExecutable).toHaveBeenCalledOnce()
  })

  it('ends the whole scan after ten seconds even if a lookup ignores cancellation', async () => {
    const started = Promise.withResolvers<AbortSignal | undefined>()
    const late = Promise.withResolvers<string>()
    const resolveExecutable = vi.fn(async (_command: string, _env?: unknown, signal?: AbortSignal) => {
      started.resolve(signal)
      return late.promise
    })
    const h = await fixture({ scanSeam: { spawn: vi.fn(), resolveExecutable } })
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    try {
      resolveExecutable.mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => setTimeout(resolve, 6_000))
        return '/private/first'
      })
      const call = h.call(h.owner, 'scanLocalAgents')
      const failed = expect(call).rejects.toMatchObject({
        code: 'dsh-acp/config',
        message: 'Executable lookup unavailable',
      })
      await vi.advanceTimersByTimeAsync(6_000)
      const signal = await started.promise
      expect(signal?.aborted).toBe(false)
      await vi.advanceTimersByTimeAsync(4_000)
      await failed
      expect(signal?.aborted).toBe(true)
      late.resolve('/private/second')
      await vi.advanceTimersByTimeAsync(0)
      expect(resolveExecutable).toHaveBeenCalledTimes(2)
    } finally {
      vi.useRealTimers()
    }
  })

  it('requires global settings management before observing or scheduling storage maintenance', async () => {
    const view = { bytes: 4096, reclaimedBytes: 0, state: 'idle' as const }
    const storage = { status: vi.fn(() => view), schedule: vi.fn(() => ({ ...view, state: 'scheduled' as const })) }
    const h = await fixture({ storage })
    h.hold([], true)
    for (const [method, args] of [
      ['storageUsage', {}],
      ['scheduleStorageCompaction', { enabled: true }],
    ] as const)
      await expect(h.call(h.restricted, method, args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(storage.status).not.toHaveBeenCalled()
    expect(storage.schedule).not.toHaveBeenCalled()
    await expect(h.call(h.owner, 'storageUsage')).resolves.toEqual(view)
    await expect(h.call(h.owner, 'scheduleStorageCompaction', { enabled: true })).resolves.toMatchObject({
      state: 'scheduled',
    })
  })

  it('shares cached status while keeping launch settings and active checks with settings managers', async () => {
    const profile = {
      name: 'Worker',
      command: 'local-worker',
      args: ['private-argument'],
      loginHint: 'local help',
      env: {},
    }
    const started = Promise.withResolvers<void>()
    const finish = Promise.withResolvers<void>()
    const listModels = vi.fn(async () => {
      started.resolve()
      await finish.promise
      return []
    })
    const invalidateProbe = vi.fn()
    const h = await fixture({
      reviewer: {
        subprocess: { ok: true, seam: { localExecution: true, spawn: vi.fn(), resolveExecutable: vi.fn() } },
        registry: {
          agents: () => new Map([['work', profile]]),
          probeCacheFor: () => ({
            invalidateProbe,
            listModels,
            probeSnapshot: () => ({
              key: acpProbeConfigKey(profile),
              at: 123,
              result: {
                kind: 'ok',
                models: [{ id: 'private-model', name: 'Local' }],
                configOptions: [
                  {
                    type: 'select',
                    id: 'reasoning_effort',
                    name: 'Effort',
                    currentValue: 'low',
                    options: [{ value: 'low', name: 'Low', description: 'not on the wire' }],
                  },
                ],
              },
            }),
          }),
        },
      },
    })
    const privateCheck = { request: { agentId: 'work', recheck: true } }
    h.hold([], true)
    const ownerHealth = await h.call(h.owner, 'health')
    expect(ownerHealth).toMatchObject({
      providers: [
        {
          reasoningGroups: [
            { models: [{ id: 'private-model', name: 'Local' }], efforts: [{ id: 'low', name: 'Low' }] },
          ],
        },
      ],
    })
    expect(JSON.stringify(ownerHealth)).not.toContain('not on the wire')
    expect(JSON.stringify(await h.call(h.restricted, 'health'))).not.toContain('private-model')
    await expect(h.call(h.restricted, 'health')).resolves.toMatchObject({
      providers: [{ id: 'work', name: 'Worker', command: '', args: [], loginHint: null }],
    })
    await expect(h.call(h.owner, 'health')).resolves.toMatchObject({
      providers: [{ command: 'local-worker', args: ['private-argument'], loginHint: 'local help' }],
    })
    await expect(h.call(h.restricted, 'health', privateCheck)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(listModels).not.toHaveBeenCalled()
    expect(invalidateProbe).not.toHaveBeenCalled()
    h.hold([], true, [], ['dshAcp/health', 'settings/mutate'])
    const pending = h.call(h.restricted, 'health', privateCheck)
    await started.promise
    h.hold([], true)
    finish.resolve()
    await expect(pending).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(listModels).toHaveBeenCalledOnce()
  })

  it.skipIf(!supportsLocalApprovalReview(process.platform))(
    'exposes the review profile identity only to settings managers',
    async () => {
      const profile = { name: 'Private', command: 'opencode', args: ['acp'], env: {} }
      const catalog = {
        profileId: 'dsh:local',
        identity: '0123456789abcdef',
        name: 'Local',
        models: [{ id: 'test', name: 'Text' }],
      }
      const nativeReviewCatalogs = vi.fn(async () => [catalog])
      const h = await fixture({
        reviewer: {
          registry: {
            nativeReviewCatalogs,
            agents: () => new Map([['work', profile]]),
            probeCacheFor: () => ({
              invalidateProbe: () => {},
              listModels: async () => [],
              probeSnapshot: () => ({
                key: acpProbeConfigKey(profile),
                at: Date.now(),
                result: {
                  kind: 'ok',
                  agentInfo: { name: 'OpenCode', version: '2.3.2' },
                  models: [{ id: 'work/small' }],
                },
              }),
            }),
          },
          subprocess: { ok: true, seam: { localExecution: true, spawn: vi.fn(), resolveExecutable: vi.fn() } },
        },
      })
      h.hold([], true)
      const view = async (peer: PeerScope) =>
        ((await h.call(peer, 'health')) as { providers: Record<string, unknown>[] }).providers[0]
      expect(await view(h.owner)).toHaveProperty('reviewIdentity', expect.stringMatching(/^[0-9a-f]{16}$/))
      expect(await view(h.restricted)).not.toHaveProperty('reviewIdentity')
      expect(await h.call(h.restricted, 'health')).not.toHaveProperty('nativeReviewCatalogs')
      expect(nativeReviewCatalogs).toHaveBeenCalledOnce()
      expect(await h.call(h.owner, 'health')).toMatchObject({ nativeReviewCatalogs: [catalog] })
    },
  )

  it('rechecks the setting grant after resolving the Agent without granting model selection', async () => {
    const applied = vi.fn()
    const h = await fixture({
      agentSessionControl: () => ({
        agentSessionSnapshot: vi.fn(),
        setAgentSessionOption: async (_id, request, canWrite) => {
          applied(request, canWrite?.('option'), canWrite?.('model'))
          return {} as never
        },
      }),
    })
    const request = { kind: 'mode', id: 'plan' }
    const change = () => h.call(h.restricted, 'setAgentSessionOption', { target: 'member', request })
    let session = { id: SessionId('member') }
    h.ctx.provide('sessions', { get: () => session })
    h.hold(['member'], false, ['dshAcp/setAgentSessionOption'])
    h.backend.mockImplementationOnce(async () => {
      session = { id: SessionId('member') }
      return 'acp-test'
    })
    await expect(change()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(applied).not.toHaveBeenCalled()
    h.backend.mockImplementationOnce(async () => {
      h.hold(['member'], false, ['session/selectModel'])
      return 'acp-test'
    })
    await expect(change()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(applied).not.toHaveBeenCalled()
    h.hold(['member'], false, ['dshAcp/setAgentSessionOption'])
    await change()
    expect(applied).toHaveBeenCalledExactlyOnceWith(request, true, false)
  })

  it('clears first-turn settings only with the current grants and live request signal', async () => {
    const request = new AbortController()
    let beforeCommit = () => {}
    const applied: number[] = []
    const h = await fixture({
      agentSessionControl: () => ({
        agentSessionSnapshot: vi.fn(),
        setAgentSessionOption: vi.fn(),
        setFirstTurnOption: (_sessionId, choice, authorized, revision) => {
          expect(choice).toBeNull()
          expect(authorized()).toBe(true)
          beforeCommit()
          if (!authorized()) throw new Error('Authorization expired')
          applied.push(revision!)
          return {} as never
        },
      }),
    })
    const session = { id: SessionId('first') }
    h.ctx.provide('sessions', { get: () => session, flush: async () => true })
    const args = { target: { sessionId: 'first', provider: 'acp-test', preselectionRevision: 3 } }
    const clear = () =>
      h.ctx.typertGateway.invoke({
        peer: h.restricted,
        namespace: 'dshAcp',
        method: 'clearAgentPreselection',
        args,
        signal: request.signal,
      })
    const clearOnly = [...actions, 'dshAcp/clearAgentPreselection'] as const
    const both = [...clearOnly, 'dshAcp/setAgentSessionOption'] as const
    h.hold(['first'], false, clearOnly)
    await expect(clear()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    h.hold(['first'], false, both)
    await clear()
    beforeCommit = () =>
      h.hold(
        ['first'],
        false,
        both.filter((action) => action !== 'dshAcp/clearAgentPreselection'),
      )
    await expect(clear()).rejects.toThrow()
    h.hold(['first'], false, both)
    beforeCommit = () => request.abort()
    await expect(clear()).rejects.toThrow()
    expect(applied).toEqual([3])
  })

  it('checks session and settings authority before and during same-Agent model restoration', async () => {
    const h = await fixture()
    const restore = () =>
      h.call(h.restricted, 'restoreHandoffSource', {
        id: 'original',
        source: { provider: 'acp-test', model: 'A' },
        target: { provider: 'acp-test', model: 'B' },
      })
    const endpoint = ['dshAcp/restoreHandoffSource'] as const
    const grant = [...endpoint, 'session/selectModel'] as const
    h.hold(['original'], true, endpoint, ['settings/mutate'])
    await expect(restore()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    h.hold(['original'], false, grant)
    await expect(restore()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(h.restoreHandoffSource).not.toHaveBeenCalled()
    h.hold(['original'], true, grant, ['settings/mutate'])
    h.restoreHandoffSource.mockImplementationOnce(async (_id, _source, _target, authorize) => {
      h.hold(['original'], false, grant)
      authorize()
    })
    await expect(restore()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    h.hold(['original'], true, grant, ['settings/mutate'])
    await restore()
    expect(h.restoreHandoffSource).toHaveBeenCalledTimes(2)
  })

  it('requires independent creation authority and permission to use both ends of a handoff', async () => {
    const h = await fixture()
    const args = { sessionId: 'original', command: { kind: 'status' } }
    const grant = [...actions, 'session/prompt', 'session/events', 'session/selectModel'] as const
    h.hold(['original', 'destination'], false, grant)
    await expect(h.call(h.restricted, 'handoff', args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(h.handoff).not.toHaveBeenCalled()
    h.hold(['original'], true, grant, ['session/create'])
    await expect(h.call(h.restricted, 'handoff', args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    h.hold(['original', 'destination'], true, grant, ['session/create'])
    await expect(h.call(h.restricted, 'handoff', args)).resolves.toBeNull()
    await expect(h.call(h.owner, 'handoff', args)).resolves.toBeNull()
  })

  it('requires both retry and native prompt grants on the same session and passes the actual caller', async () => {
    const h = await fixture()
    const args = { sessionId: 'original', failureSeq: 17 }
    h.hold(['different'], false, [...actions, 'session/prompt'])
    await expect(h.call(h.restricted, 'retryModelSwitchInput', args)).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    h.hold(['original'])
    await expect(h.call(h.restricted, 'retryModelSwitchInput', args)).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
    })
    expect(h.retryModelSwitchInput).not.toHaveBeenCalled()
    h.hold(['original'], false, [...actions, 'session/prompt'])
    await h.call(h.restricted, 'retryModelSwitchInput', args)
    expect(h.retryModelSwitchInput).toHaveBeenCalledWith(
      'original',
      17,
      { kind: 'acp-resource-test' },
      expect.any(Function),
      expect.any(AbortSignal),
      expect.any(Function),
      { only: false, allowed: expect.any(Function) },
    )
    const destination = { provider: 'acp-test', model: 'chosen' }
    await h.call(h.restricted, 'retryModelSwitchInput', {
      sessionId: args.sessionId,
      failureSeq: { failureSeq: args.failureSeq, ...destination },
    })
    expect(h.retryModelSwitchInput.mock.lastCall![6].expected).toEqual(destination)
    const canConfirm = h.retryModelSwitchInput.mock.lastCall![5]!
    expect(canConfirm()).toBe(false)
    h.hold(['original'], false, [...actions, 'session/prompt', 'session/selectModel'])
    expect(canConfirm()).toBe(false)
    h.hold(['original'], false, [...actions, 'session/prompt', 'dshAcp/setAgentSessionOption'])
    expect(canConfirm()).toBe(false)
    h.hold(['original'], false, [...actions, 'session/prompt', 'session/selectModel', 'dshAcp/setAgentSessionOption'])
    expect(canConfirm()).toBe(true)
    h.hold(['different'], false, [...actions, 'session/prompt', 'session/selectModel', 'dshAcp/setAgentSessionOption'])
    expect(canConfirm()).toBe(false)
    await h.call(h.owner, 'retryModelSwitchInput', args)
    expect(h.retryModelSwitchInput).toHaveBeenLastCalledWith(
      'original',
      17,
      undefined,
      expect.any(Function),
      expect.any(AbortSignal),
      expect.any(Function),
      { only: false, allowed: expect.any(Function) },
    )
  })

  it('requires model, reconnect and delivery rights on the original session for a no-send confirmation', async () => {
    const h = await fixture()
    const args = { sessionId: 'original', failureSeq: 17 }
    const grants = [
      ...actions,
      'session/prompt',
      'session/selectModel',
      'dshAcp/setAgentSessionOption',
      'dshAcp/retryOriginal',
    ] as const
    for (const missing of [
      'session/prompt',
      'session/selectModel',
      'dshAcp/retryModelSwitchInput',
      'dshAcp/setAgentSessionOption',
      'dshAcp/retryOriginal',
    ]) {
      h.hold(
        ['original'],
        false,
        grants.filter((action) => action !== missing),
      )
      await expect(h.call(h.restricted, 'confirmUnsentModel', args)).rejects.toMatchObject({
        code: 'dsh-acp/user-rejected',
      })
    }
    expect(h.retryModelSwitchInput).not.toHaveBeenCalled()
    h.hold(['original'], false, grants)
    await h.call(h.restricted, 'confirmUnsentModel', args)
    const call = h.retryModelSwitchInput.mock.lastCall!
    expect(call[6].only).toBe(true)
    expect(call[3]()).toBe(true)
    h.hold(['different'], false, grants)
    expect(call[3]()).toBe(false)
    expect(call[6].allowed()).toBe(false)
  })
  it('discovers a bound ACP grandchild of a cold native lead through the Gateway and SQLite owner gate', async () => {
    using dir = mkdtempDisposableSync(join(tmpdir(), 'acp-mixed-team-'))
    const sidecar = createAcpSidecar({ root: dir.path })
    try {
      await sidecar.append(SessionId('member'), {
        kind: 'binding',
        time: 1,
        data: {
          provider: 'acp-test',
          agentSessionId: 'agent-1',
          profileId: 'test',
          canonicalCwd: dir.path,
          launchFingerprint: { command: 'test-agent', args: [], envKeys: [] },
          agent: { name: 'test', version: '1' },
          protocolVersion: 1,
          capabilityHash: 'cap',
          configHash: 'config',
          generation: 1,
          bindingEpoch: 1,
          committedPromptOrdinal: 0,
          historyBaseSeq: 0,
          establishedAt: 1,
          dshCommittedSeq: 0,
        },
      })
      const gate = (id: string) => sidecar.hasDurableActivityOwner(SessionId(id))
      expect(await gate('lead')).toBe(false)
      expect(await gate('member')).toBe(true)
      const rows = [
        { id: 'middle', parentId: 'lead', kind: 'child', mode: 'continuable' },
        { id: 'member', parentId: 'middle', kind: 'child', mode: 'continuable' },
      ]
      const readBinding = vi.fn(async (id: string) => {
        const record = await sidecar.readLatestBinding(SessionId(id))
        return record?.status === 'ok' ? record.binding.provider : undefined
      })
      const h = await fixture({
        ownedSessionReadGate: gate,
        management(ctx) {
          ctx.provide('agents', { get: () => undefined } as never)
          ctx.provide('subagents', { listDescendants: async () => rows } as never)
          ctx.provide('sessionQuery', {
            observeSession: async (id: string) => ({
              header: { id },
              inheritedEventCount: 0,
              cursor: 2,
              projections: { values: { subagent: null, subagentCatalog: rows } },
              [Symbol.dispose]() {},
            }),
          } as never)
          return {
            ...createTeamManagement(ctx, (provider) => provider === 'acp-test', readBinding),
            models: async () => ({ currentModel: 'selected', pendingModel: null, models: [], writable: false }),
          }
        },
      })
      h.hold(['lead', 'member'])
      await expect(h.call(h.restricted, 'teamMembers', { lead: 'lead' })).resolves.toEqual([])
      const memberModels = () => h.call(h.restricted, 'teamMemberModels', { lead: 'lead', sessionId: 'member' })
      await expect(memberModels()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
      expect(readBinding).not.toHaveBeenCalled()
      h.hold(['lead', 'middle', 'member'])
      await expect(memberModels()).resolves.toMatchObject({ currentModel: 'selected' })
      expect(readBinding).toHaveBeenCalledExactlyOnceWith('member')
      for (const peer of [h.restricted, h.owner]) {
        await expect(h.call(peer, 'teamMembers', { lead: 'lead' })).resolves.toMatchObject([
          { sessionId: 'member', profileId: 'test' },
        ])
      }
    } finally {
      await sidecar.dispose()
    }
  })

  it('requires ownership of the ACP member for direct controls on a native team', async () => {
    const gate = vi.fn(async (id: string) => id === 'member')
    const h = await fixture({ ownedSessionReadGate: gate })
    h.hold(['lead', 'member'])
    await expect(
      h.call(h.restricted, 'teamMemberModels', { lead: 'lead', sessionId: 'member' }),
    ).resolves.toMatchObject({
      currentModel: 'test-model',
    })
    expect(gate).toHaveBeenCalledExactlyOnceWith('member')
    gate.mockResolvedValue(false)
    await expect(
      h.call(h.owner, 'setTeamMemberModel', { lead: 'lead', sessionId: 'member', model: 'test-model' }),
    ).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
    })
    expect(h.selectModel).not.toHaveBeenCalled()
  })

  it('requires the member’s native model permission in addition to the ACP grants', async () => {
    const h = await fixture()
    h.hold(
      ['lead', 'member'],
      false,
      actions.filter((action) => action !== 'subagents/selectModelByUser'),
    )
    await expect(
      h.call(h.restricted, 'setTeamMemberModel', { lead: 'lead', sessionId: 'member', model: 'ok' }),
    ).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(h.selectModel).not.toHaveBeenCalled()
  })

  it('accepts a framed maximum-length member model while rejecting oversized Agent values', async () => {
    const h = await fixture()
    h.hold(['lead', 'member'])
    const model = acpDeclaredModelRoute('dsh-acp:'.padEnd(ACP_CONFIG_IDENTIFIER_MAX, 'x'))
    await expect(
      h.call(h.restricted, 'setTeamMemberModel', { lead: 'lead', sessionId: 'member', model }),
    ).resolves.toMatchObject({ currentModel: 'test-model' })
    expect(h.selectModel).toHaveBeenCalledExactlyOnceWith('lead', 'member', model, expect.any(Function))
    for (const invalid of [`${model}x`, 'x'.repeat(ACP_CONFIG_IDENTIFIER_MAX + 1)])
      await expect(
        h.call(h.restricted, 'setTeamMemberModel', { lead: 'lead', sessionId: 'member', model: invalid }),
      ).rejects.toMatchObject({ message: 'Invalid member model' })
    expect(h.selectModel).toHaveBeenCalledOnce()
  })

  it('gates the stable fork journal scope by source access and reports initialization failure', async () => {
    const h = await fixture()
    await expect(h.call(h.restricted, 'nativeForkScope', { sessionId: 'source' })).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    expect(h.nativeForkScope).not.toHaveBeenCalled()
    h.hold(['source'])
    await expect(h.call(h.restricted, 'nativeForkScope', { sessionId: 'source' })).resolves.toBe(
      '11111111-1111-4111-8111-111111111111',
    )
    h.nativeForkScope.mockImplementation(() => {
      throw new Error('storage unavailable')
    })
    await expect(h.call(h.restricted, 'nativeForkScope', { sessionId: 'source' })).rejects.toMatchObject({
      code: 'dsh-acp/native-fork-scope-unavailable',
      details: { sessionId: 'source' },
    })
  })

  it('consults live fork evidence only for an authorized native fork and rechecks a withdrawn grant', async () => {
    const h = await fixture()
    const args = { sessionId: 'source', atSeq: 8, scope: '11111111-1111-4111-8111-111111111111' }
    const check = () => h.call(h.restricted, 'nativeForkUnsupported', args)
    const prepare = () =>
      h.call(h.restricted, 'prepareNativeFork', { ...args, operationId: '22222222-2222-4222-8222-222222222222' })
    h.hold(['another-session'], false, [...actions, 'session/fork'])
    await expect(check()).rejects.toMatchObject({ code: 'remote-access/denied' })
    h.hold(['source'])
    await expect(check()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(h.nativeForkUnsupported).not.toHaveBeenCalled()
    await expect(prepare()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(h.prepareNativeFork).not.toHaveBeenCalled()
    h.hold(['source'], false, [...actions, 'session/fork'])
    await expect(check()).resolves.toBe(true)
    await expect(prepare()).resolves.toBe('ready')
    h.prepareNativeFork.mockResolvedValueOnce('auth-required')
    await expect(prepare()).rejects.toMatchObject({
      code: 'dsh-acp/auth-required',
      message: 'The ACP Agent requires authentication.',
    })
    h.prepareNativeFork.mockResolvedValueOnce('access-denied')
    await expect(prepare()).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
      message: 'ACP fork access is not authorized.',
    })
    h.prepareNativeFork.mockImplementationOnce(async () => {
      h.hold(['source'])
      return 'auth-required' as const
    })
    await expect(prepare()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    h.hold(['source'], false, [...actions, 'session/fork'])
    h.nativeForkUnsupported.mockImplementationOnce(async () => {
      h.hold(['source'])
      return true
    })
    await expect(check()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    h.hold(['source'], false, [...actions, 'session/fork'])
    h.nativeForkScope.mockReturnValue('22222222-2222-4222-8222-222222222222')
    await expect(check()).rejects.toMatchObject({ code: 'dsh-acp/native-fork-scope-unavailable' })
  })

  it.each(['nativeForkUnsupported', 'prepareNativeFork', 'nativeFork'] as const)(
    'rechecks ACL before reporting %s exceptions',
    async (method) => {
      const h = await fixture()
      const scope = '11111111-1111-4111-8111-111111111111'
      const operationId = '22222222-2222-4222-8222-222222222222'
      const args = { sessionId: 'source', atSeq: 7, scope }
      const call = () =>
        method === 'nativeFork'
          ? h.call(h.restricted, 'registerNativeFork', {
              ...args,
              sessionId: 'child',
              sourceSessionId: 'source',
              handle: operationId,
            })
          : h.call(
              h.restricted,
              method,
              method === 'prepareNativeFork' ? { ...args, operationId, child: 'child' } : args,
            )
      for (const revoked of [false, true]) {
        h.hold(['source', 'child'], false, [...actions, 'session/events', 'session/fork'])
        h[method].mockImplementationOnce(async () => {
          if (revoked) h.hold(['source', 'child'], false, [...actions, 'session/events'])
          throw new RemoteError('dsh-acp/auth-required', '/private/token', { kind: null, correlationId: 'secret' })
        })
        const error = await call().catch((e: unknown) => e)
        expect(error).toMatchObject(
          revoked
            ? {
                code: 'dsh-acp/user-rejected',
                message:
                  method === 'nativeForkUnsupported'
                    ? 'Forking this session is not authorized'
                    : 'Native fork authorization changed',
              }
            : { code: 'dsh-acp/auth-required', message: 'The ACP Agent requires authentication.' },
        )
        expect(JSON.stringify(error)).not.toMatch(/private|secret/)
      }
    },
  )

  function grantFork(
    h: Awaited<ReturnType<typeof fixture>>,
    childActions: readonly RemoteAccessAction[] = ['session/events', 'dshAcp/registerNativeFork'],
    sourceFork = true,
  ) {
    const sourceActions: RemoteAccessAction[] = [
      'session/events',
      'dshAcp/prepareNativeFork',
      'dshAcp/registerNativeFork',
    ]
    if (sourceFork) sourceActions.push('session/fork')
    h.bindings.mockReturnValue(
      ['source', 'child'].map((id): RemoteAccessBinding => ({
        role: { name: id, resource: 'session', actions: id === 'source' ? sourceActions : childActions },
        resource: { kind: 'session', id: SessionId(id) },
      })),
    )
  }

  it.each(['session/events', 'dshAcp/registerNativeFork', 'session/fork', 'dshAcp/prepareNativeFork'] as const)(
    'checks child %s at the correct recovery boundary',
    async (missing) => {
      const h = await fixture()
      const all: RemoteAccessAction[] = [
        'session/events',
        'dshAcp/registerNativeFork',
        'session/fork',
        'dshAcp/prepareNativeFork',
      ]
      grantFork(
        h,
        all.filter((action) => action !== missing),
      )
      const args = {
        sessionId: 'source',
        child: 'child',
        atSeq: 7,
        scope: '11111111-1111-4111-8111-111111111111',
        operationId: '22222222-2222-4222-8222-222222222222',
      }
      await expect(h.call(h.restricted, 'prepareNativeFork', args)).rejects.toMatchObject({
        code: 'dsh-acp/user-rejected',
      })
      // Only historical authorization (the fixture returns ready) needs both extra actions.
      expect(h.prepareNativeFork).toHaveBeenCalledTimes(
        missing === 'session/fork' || missing === 'dshAcp/prepareNativeFork' ? 1 : 0,
      )
      expect(h.nativeFork).not.toHaveBeenCalled()
    },
  )

  it('preserves typed fork refusal details through the real Gateway', async () => {
    const h = await fixture()
    grantFork(h)
    h.nativeFork.mockRejectedValueOnce(new AcpNativeForkError('child-changed', 'child has new activity'))
    await expect(
      h.call(h.restricted, 'registerNativeFork', { sessionId: 'child', sourceSessionId: 'source', atSeq: 7 }),
    ).rejects.toMatchObject({
      code: 'dsh-acp/native-fork-rejected',
      details: { sessionId: 'child', sourceSessionId: 'source', atSeq: 7, reason: 'child-changed' },
    })
  })
  it.each(['source', 'child', 'source-fork', 'source-fork-error'])(
    'rechecks ordinary registration before writing when %s access is revoked',
    async (revoked) => {
      const h = await fixture()
      const history = syntheticHistory()
      const child = history.seed()
      const started = Promise.withResolvers<void>()
      const resume = Promise.withResolvers<void>()
      let throwOnRead = false
      const readSession = vi.fn(async (id: string) => {
        started.resolve()
        await resume.promise
        if (throwOnRead)
          throw new RemoteError('dsh-acp/auth-required', '/private/token', { kind: null, correlationId: 'secret' })
        return id === 'source' ? history.parent : child
      })
      const source = { dshSessionId: 'child', sourceSessionId: 'source', atSeq: 308 }
      let recorded = false
      const recordNativeFork = vi.fn(async () => {
        recorded = true
      })
      const sidecar = {
        readNativeFork: async () => (recorded ? source : undefined),
        readLatestBinding: async (id: string) =>
          id === 'source' ? { status: 'ok', binding: history.binding } : undefined,
        recordNativeFork,
      } as unknown as AcpSidecar
      h.ctx.provide('sessions', { get: () => undefined } as never)
      h.ctx.provide('sessionQuery', { readSession } as never)
      await h.ctx.plugin((scope) => {
        const registrar = createNativeForkRegistrar(scope, sidecar)
        h.nativeFork.mockImplementation((dshSessionId, sourceSessionId, atSeq, handle, authority, authorizeOrdinary) =>
          registrar.register({ dshSessionId, sourceSessionId, atSeq }, handle, authority, authorizeOrdinary),
        )
      })
      const register = () =>
        h.call(h.restricted, 'registerNativeFork', { sessionId: 'child', sourceSessionId: 'source', atSeq: 308 })
      grantFork(h)
      const pending = register()
      await started.promise
      if (revoked.startsWith('source-fork')) {
        grantFork(h, undefined, false)
        throwOnRead = revoked === 'source-fork-error'
      } else {
        h.bindings.mockReset()
        h.hold([revoked === 'child' ? 'source' : 'child'], false, [...actions, 'session/events', 'session/fork'])
      }
      resume.resolve()
      await expect(pending).rejects.toMatchObject({
        code: 'dsh-acp/user-rejected',
        message: 'ACP fork access is not authorized for both sessions',
      })
      throwOnRead = false
      expect(recordNativeFork).not.toHaveBeenCalled()
      grantFork(h)
      await register()
      readSession.mockClear()
      await register()
      expect(recordNativeFork).toHaveBeenCalledExactlyOnceWith(source)
      expect(readSession).not.toHaveBeenCalled()
    },
  )

  it('requires access to both the source and child before accepting fork provenance', async () => {
    const h = await fixture()
    for (const allowed of [['source'], ['child'], []]) {
      h.hold(allowed, false, [...actions, 'session/events', 'session/fork'])
      await expect(
        h.call(h.restricted, 'registerNativeFork', { sessionId: 'child', sourceSessionId: 'source', atSeq: 7 }),
      ).rejects.toMatchObject({ code: 'remote-access/denied' })
      expect(h.nativeFork).not.toHaveBeenCalled()
    }
    grantFork(h)
    await h.call(h.restricted, 'registerNativeFork', { sessionId: 'child', sourceSessionId: 'source', atSeq: 7 })
    expect(h.nativeFork).toHaveBeenCalledExactlyOnceWith(
      'child',
      'source',
      7,
      undefined,
      undefined,
      expect.any(Function),
    )
  })
  it('only links independent chats visible to this source session reader', async () => {
    const h = await fixture()
    h.hold(['lead'])
    await expect(h.call(h.restricted, 'createdAgentSessions', { source: 'lead' })).resolves.toEqual([])
    h.hold(['member'])
    await expect(h.call(h.restricted, 'createdAgentSessions', { source: 'lead' })).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    h.hold(['lead', 'member'])
    await expect(h.call(h.restricted, 'createdAgentSessions', { source: 'lead' })).resolves.toEqual([
      { sessionId: 'member', agent: 'codex', model: 'target' },
    ])
  })
  it('filters child approvals by every current path resource and permits native parent discovery', async () => {
    const h = await fixture()
    h.hold(['lead'])
    await expect(h.call(h.restricted, 'approvalChildren', { parent: 'lead' })).resolves.toEqual([])
    h.hold(['lead', 'member', 'nested'])
    await expect(h.call(h.restricted, 'approvalChildren', { parent: 'lead' })).resolves.toMatchObject([
      { sessionId: 'member' },
    ])
    h.hold(['lead', 'middle', 'nested'])
    await expect(h.call(h.restricted, 'approvalChildren', { parent: 'lead' })).resolves.toMatchObject([
      { sessionId: 'nested' },
    ])
    h.hold(['member'])
    await expect(h.call(h.restricted, 'approvalChildren', { parent: 'lead' })).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    await expect(h.call(h.owner, 'approvalChildren', { parent: 'native-parent' })).resolves.toHaveLength(2)
  })
  it('does not return child approvals when root access is revoked during directory discovery', async () => {
    const h = await fixture()
    const rows = await h.approvalChildren()
    h.hold(['lead', 'member', 'middle', 'nested'])
    h.approvalChildren.mockImplementationOnce(async () => {
      h.hold(['member', 'middle', 'nested'])
      return rows
    })
    await expect(h.call(h.restricted, 'approvalChildren', { parent: 'lead' })).resolves.toEqual([])
  })

  it('keeps owner defaults and complete discovery without consulting non-owner policies', async () => {
    const h = await fixture()
    await expect(h.call(h.owner, 'teamMembers', { lead: 'lead' })).resolves.toEqual([member])
    await expect(h.call(h.owner, 'projectedSubagentIds')).resolves.toEqual({ sessionIds: ['lead', 'member', 'other'] })
    await expect(h.call(h.owner, 'health')).resolves.toMatchObject({
      liveSessions: [{ sessionId: 'lead' }, { sessionId: 'member' }, { sessionId: 'other' }],
    })
    expect(h.bindings).not.toHaveBeenCalled()
  })

  it('authorizes a lead resource without requiring global access and refuses another lead before reading', async () => {
    const h = await fixture()
    h.hold(['lead'])
    await expect(h.call(h.restricted, 'teamMembers', { lead: 'lead' })).resolves.toEqual([])
    h.hold(['lead', 'member'])
    await expect(h.call(h.restricted, 'teamMembers', { lead: 'lead' })).resolves.toEqual([member])
    await expect(h.call(h.restricted, 'teamMembers', { lead: 'other' })).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    expect(h.members).toHaveBeenCalledTimes(2)
  })

  it('requires each creation ancestor for member discovery and direct model controls', async () => {
    const h = await fixture()
    const nested = { ...member, sessionId: 'nested', name: 'worker/checker' }
    const internal = { ...nested, resourcePath: ['lead', 'middle', 'nested'] }
    h.members.mockResolvedValue([internal])
    h.hold(['lead', 'nested'])
    await expect(h.call(h.restricted, 'teamMembers', { lead: 'lead' })).resolves.toEqual([])
    for (const method of ['teamMemberModels', 'setTeamMemberModel'])
      await expect(
        h.call(h.restricted, method, {
          lead: 'lead',
          sessionId: 'nested',
          ...(method === 'setTeamMemberModel' ? { model: 'test-model' } : {}),
        }),
      ).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(h.models).not.toHaveBeenCalled()
    expect(h.selectModel).not.toHaveBeenCalled()
    h.hold(['lead', 'middle', 'nested'])
    await expect(h.call(h.restricted, 'teamMembers', { lead: 'lead' })).resolves.toEqual([nested])
    await expect(
      h.call(h.restricted, 'teamMemberModels', { lead: 'lead', sessionId: 'nested' }),
    ).resolves.toMatchObject({ currentModel: 'test-model' })
    // Recheck permissions after discovery yields, including the root resource.
    h.members.mockImplementationOnce(async () => {
      h.hold(['middle', 'nested'])
      return [internal]
    })
    await expect(h.call(h.restricted, 'teamMembers', { lead: 'lead' })).resolves.toEqual([])
  })

  it.each(['teamMemberModels', 'setTeamMemberModel', 'setTeamMemberMode'])(
    'rechecks the complete member path when ownership lookup yields in %s',
    async (method) => {
      const gate = vi.fn(async () => true)
      const mode = vi.fn()
      const h = await fixture({
        ownedSessionReadGate: gate,
        agentSessionControl: () => ({
          agentSessionSnapshot: vi.fn(),
          setAgentSessionOption: vi.fn(),
          setTeamMemberMode: mode,
        }),
      })
      const resourcePath = ['lead', 'middle', 'member']
      h.members.mockResolvedValue([{ ...member, resourcePath }])
      h.hold(resourcePath)
      gate.mockImplementationOnce(async () => {
        h.hold(['lead', 'member'])
        return true
      })
      const args = {
        lead: 'lead',
        sessionId: 'member',
        ...(method === 'setTeamMemberModel' ? { model: 'test-model' } : {}),
        ...(method === 'setTeamMemberMode' ? { modeId: 'plan' } : {}),
      }
      await expect(h.call(h.restricted, method, args)).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
      expect(gate).toHaveBeenCalledOnce()
      expect(h.models).not.toHaveBeenCalled()
      expect(h.selectModel).not.toHaveBeenCalled()
      expect(mode).not.toHaveBeenCalled()
    },
  )

  it('rechecks the middle ancestor before returning a catalog and before saving a selection', async () => {
    const h = await fixture()
    const resourcePath = ['lead', 'middle', 'member']
    const args = { lead: 'lead', sessionId: 'member' }
    const view = { currentModel: 'test-model', pendingModel: null, models: [], writable: true }
    h.members.mockResolvedValue([{ ...member, resourcePath }])
    h.hold(resourcePath)
    h.models.mockImplementationOnce(async () => {
      h.hold(['lead', 'member'])
      return view
    })
    await expect(h.call(h.restricted, 'teamMemberModels', args)).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
    })
    h.hold(resourcePath)
    const save = vi.fn()
    h.selectModel.mockImplementationOnce(async (_lead, _id, _model, authorize) => {
      h.hold(['lead', 'member'])
      authorize?.()
      save()
      return view
    })
    await expect(h.call(h.restricted, 'setTeamMemberModel', { ...args, model: 'test-model' })).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
    })
    expect(h.selectModel).toHaveBeenCalledOnce()
    expect(save).not.toHaveBeenCalled()
  })

  it.each(['teamMemberModels', 'setTeamMemberModel'])(
    'requires both lead and member resources for %s',
    async (method) => {
      const h = await fixture()
      const args = {
        lead: 'lead',
        sessionId: 'member',
        ...(method === 'setTeamMemberModel' ? { model: 'test-model' } : {}),
      }
      h.hold(['member'])
      await expect(h.call(h.restricted, method, args)).rejects.toMatchObject({ code: 'remote-access/denied' })
      h.hold(['lead'])
      await expect(h.call(h.restricted, method, args)).rejects.toMatchObject({ code: 'remote-access/denied' })
      expect(h.members).not.toHaveBeenCalled()
      expect(h.models).not.toHaveBeenCalled()
      expect(h.selectModel).not.toHaveBeenCalled()
      h.hold(['lead', 'member'])
      await expect(h.call(h.restricted, method, args)).resolves.toMatchObject({ currentModel: 'test-model' })
    },
  )

  it('filters session identities inside global discoveries by the actual caller and current bindings', async () => {
    const h = await fixture()
    h.hold(['member'], true)
    await expect(h.call(h.restricted, 'projectedSubagentIds')).resolves.toEqual({ sessionIds: ['member'] })
    await expect(h.call(h.restricted, 'health')).resolves.toMatchObject({ liveSessions: [{ sessionId: 'member' }] })
    h.hold([], true)
    await expect(h.call(h.restricted, 'projectedSubagentIds')).resolves.toEqual({ sessionIds: [] })
    await expect(h.call(h.restricted, 'health')).resolves.toMatchObject({ liveSessions: [] })
  })

  it('rechecks session grants after asynchronous backend, Agent and recovery reads', async () => {
    let revoke = () => {}
    const read = vi.fn(async () => {
      revoke()
      return undefined
    })
    const h = await fixture({
      agentSessionControl: () => ({
        agentSessionSnapshot: async (sessionId) => {
          revoke()
          return {
            sessionId,
            profileId: 'test',
            freshness: 'live',
            editable: false,
            configOptions: [],
            modes: [],
            currentModeId: null,
            contextUsage: null,
            note: null,
          }
        },
        setAgentSessionOption: vi.fn(),
      }),
      sessionReads: { recoveryStateStore: { read } },
    })
    revoke = () => h.hold([])
    h.backend.mockImplementationOnce(async () => {
      revoke()
      return 'acp-test'
    })
    for (const method of ['backendOf', 'agentSessionSnapshot', 'recoverySnapshot']) {
      h.hold(['lead'])
      await expect(h.call(h.restricted, method, { sessionId: 'lead' })).rejects.toMatchObject({
        code: 'dsh-acp/user-rejected',
      })
    }
    expect(read).toHaveBeenCalledOnce()
  })

  it('refuses deleted bindings even to the owner without requiring ACP ownership of native sessions', async () => {
    const gate = vi.fn(() => false)
    const h = await fixture({
      ownedSessionReadGate: gate,
      sessionReads: { sessionDeletion: { isDeleted: (id) => id === 'deleted', observe: vi.fn() } },
    })
    await expect(h.call(h.owner, 'backendOf', { sessionId: 'deleted' })).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
    })
    expect(h.backend).not.toHaveBeenCalled()
    h.backend.mockResolvedValueOnce(undefined).mockResolvedValueOnce('native')
    await expect(h.call(h.owner, 'backendOf', { sessionId: 'native' })).resolves.toEqual({
      state: 'established',
      provider: 'native',
    })
    h.backend.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined)
    await expect(h.call(h.owner, 'backendOf', { sessionId: 'blank' })).resolves.toEqual({ state: 'blank' })
    expect(gate).not.toHaveBeenCalled()
  })

  it('requires the current action on both the journal and original owner of legacy activity', async () => {
    const row = {
      dshSessionId: 'member',
      ownerDshSessionId: 'lead',
      activityId: 'old',
      promptAnchorMessageId: 'turn',
      activitySeq: 1,
      revisionSeq: 1,
      time: 1,
      kind: 'tool' as const,
      status: 'completed' as const,
      presentation: 'legacy',
    }
    const page = vi.fn(async () => [row])
    const snapshot = vi.fn(async () => [row])
    const h = await fixture({
      sessionReads: {
        activityTimeline: {
          snapshot,
          snapshotPage: async () => [row],
          head: async () => 1,
          page,
          subscribe: () => () => undefined,
        },
      },
    })
    const args = { sessionId: 'member' }
    const detail = () =>
      h.call(h.restricted, 'activityDetail', {
        ...args,
        request: { activityId: 'old', revisionSeq: 1, ownerDshSessionId: 'lead' },
      })
    h.hold(['member'])
    await expect(h.call(h.restricted, 'activitySnapshot', args)).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
    })
    await expect(detail()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(page).not.toHaveBeenCalled()
    h.hold(['member', 'lead'])
    await expect(detail()).resolves.toMatchObject(row)
    snapshot.mockImplementationOnce(async () => {
      h.hold(['member'])
      return []
    })
    const filtered = { ...args, request: { filter: { ownerDshSessionId: 'lead' } } }
    await expect(h.call(h.restricted, 'activitySnapshot', filtered)).rejects.toMatchObject({
      code: 'dsh-acp/user-rejected',
    })
    h.hold(['member', 'lead'])
    const stream = await h.ctx.typertGateway.stream({
      peer: h.restricted,
      namespace: 'dshAcp',
      method: 'activityFollow',
      args,
    })
    h.hold(['member'])
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
  })

  it('rechecks the invocation grant after the last asynchronous Agent stream gate', async () => {
    let revoke = () => {}
    const unsubscribe = vi.fn()
    const canRead = vi
      .fn(async () => {
        revoke()
        return true
      })
      .mockResolvedValueOnce(true)
    const h = await fixture({
      agentSessionControl: () => ({
        agentSessionSnapshot: vi.fn(async () => {
          throw new Error('unbound')
        }),
        setAgentSessionOption: vi.fn(),
      }),
      sessionReads: { agentSessionChanges: { canRead, subscribe: () => unsubscribe } },
    })
    h.backend.mockResolvedValueOnce(undefined)
    h.hold(['member'])
    revoke = () => h.hold([])
    const stream = await h.ctx.typertGateway.stream({
      peer: h.restricted,
      namespace: 'dshAcp',
      method: 'agentSessionFollow',
      args: { target: 'member' },
    })
    await expect(stream[Symbol.asyncIterator]().next()).rejects.toMatchObject({ code: 'dsh-acp/user-rejected' })
    expect(unsubscribe).toHaveBeenCalledOnce()
  })

  it('uses the native default sessionId resource for ordinary ACP reads before opening backend facts', async () => {
    const h = await fixture()
    h.hold(['member'])
    await expect(h.call(h.restricted, 'backendOf', { sessionId: 'member' })).resolves.toEqual({
      state: 'established',
      provider: 'acp-test',
      acpBinding: true,
    })
    await expect(h.call(h.restricted, 'backendOf', { sessionId: 'other' })).rejects.toMatchObject({
      code: 'remote-access/denied',
    })
    expect(h.backend).toHaveBeenCalledOnce()
  })
})
