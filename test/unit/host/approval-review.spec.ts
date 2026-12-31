import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { deliverPermissionResponse } from '../../../src/protocol/v1/permission-response.ts'
import { resolvePromptPermission } from '../../../src/runtime/session/prompt-permission.ts'
import { reviewIdentity } from '../../../src/domain/session/review-identity.ts'
import type { ApprovalReviewRequest } from '../../../src/host/approval-review/backend.ts'
import { profileLaunchIdentityHash } from '../../../src/domain/session/launch-fingerprint.ts'
import type { AcpPermissionAuditRecord } from '../../../src/domain/policy/permissions.ts'
import { supportsLocalApprovalReview } from '../../../src/contract/approval-review.ts'
import { ACP_CURRENT_CONFIG_MODEL_ID, acpDeclaredModelRoute } from '../../../src/contract/model-selection.ts'
import { ACP_PROBE_CACHE_OK_TTL_MS, acpProbeConfigKey } from '../../../src/domain/session/agent-config.ts'
import { checkedReviewModels, type AcpProbeCacheEntry } from '../../../src/host/composition/llm-stub.ts'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { ApprovalReviewScope } from '../../../src/host/approval-review/scope.ts'
import { approvalReviewInput } from '../../../src/host/subagent/approval-intent.ts'
import { createAcpNativePermissionHandler } from '../../../src/domain/policy/permissions.ts'
import type { AcpPermissionReviewContext } from '../../../src/runtime/session/session-runtime.ts'

const profile = { name: 'Devin', command: 'devin', args: ['acp'], env: {} }
const context: AcpPermissionReviewContext = {
  task: () => 'Fix a typo',
  toolCall: { toolCallId: 'actual', rawInput: { path: 'README.md' } },
  agent: { name: 'affogato', title: 'Devin Agent', version: '3000.16.16' },
  humanOnly: false,
  current: () => true,
}
const cancel = { outcome: { outcome: 'cancelled' as const } }
const worker = () => ({
  review: vi.fn(async () => ({
    risk: 'not_high' as const,
    authorization: 'within_scope' as const,
    reason: 'Reversible edit',
  })),
  dispose: vi.fn(async () => {}),
})

it.skipIf(process.platform === 'win32').each([
  ['review-model-unavailable', 'current'],
  ['review-model-unavailable', 'replaced'],
  ['review-model-unavailable', 'aborted'],
  ['review-unavailable', 'replaced'],
  [true, 'replaced'],
] as const)('delivers a manual %s decision only to its live request (%s)', async (reason, state) => {
  const spawn = vi.fn(worker)
  const scope = new ApprovalReviewScope('devin', spawn, vi.fn())
  scope.configure(profile, 'missing-model')
  const controller = new AbortController()
  const owner = {}
  let current = true
  const request = {
    ...context,
    current: () => current,
    humanOnly: reason === true,
    task: () => (reason === 'review-unavailable' ? undefined : 'Fix a typo'),
  }
  const phases: string[] = []
  try {
    const result = await scope.handle(
      profile,
      request,
      'en',
      controller.signal,
      async (settings, signal) => {
        expect(settings).toEqual({ humanReviewOnly: reason })
        const answer = await createAcpNativePermissionHandler({
          ...settings,
          permissionProfile: 'devin',
          getAgent: () => owner,
          audit: {
            append: async (record) => {
              phases.push(record.data.phase)
            },
          },
          permissionQuestions: {
            ask: async ({ questions }) => ({ answers: [{ id: questions[0]!.id, selected: ['Allow once'] }] }),
          },
        })(
          {
            sessionId: 'session',
            toolCall: request.toolCall,
            options: [{ optionId: 'once', kind: 'allow_once', name: 'Allow once' }],
          },
          signal,
        )
        expect(answer.outcome).toEqual({ outcome: 'selected', optionId: 'once' })
        // The original call can change even after the native card has durably recorded its answer.
        if (state === 'replaced') current = false
        if (state === 'aborted') controller.abort()
        return answer
      },
      [],
    )
    expect(result).toEqual(state === 'current' ? { outcome: { outcome: 'selected', optionId: 'once' } } : cancel)
    expect(phases).toEqual(state === 'current' ? ['asked', 'decided'] : ['asked', 'decided', 'decision-withdrawn'])
    expect(spawn).not.toHaveBeenCalled()
  } finally {
    await scope.close()
  }
})

it.skipIf(process.platform === 'win32')(
  'asks a person before starting Devin when its fresh catalog excludes the saved model',
  async () => {
    const model = 'dsh-acp:custom'
    const named = { id: acpDeclaredModelRoute(model), provider: 'acp-devin', name: 'Custom' }
    const fallback = { id: ACP_CURRENT_CONFIG_MODEL_ID, provider: 'acp-devin', name: 'Current' }
    const snapshot = {
      key: acpProbeConfigKey(profile),
      at: Date.now(),
      result: {
        kind: 'ok',
        agentInfo: context.agent,
        models: [fallback],
        authMethods: [],
        agentCapabilities: undefined,
        capabilityHash: 'hash',
        protocolVersion: 1,
        configOptions: undefined,
        cleanup: { close: 'done', delete: 'done' },
      },
    } satisfies AcpProbeCacheEntry
    const spawn = vi.fn(worker)
    const scope = new ApprovalReviewScope('devin', spawn, vi.fn())
    scope.configure(profile, model)
    const signal = new AbortController().signal
    try {
      await scope.handle(
        profile,
        context,
        'en',
        signal,
        async (deps) => {
          expect(deps).toEqual({ humanReviewOnly: 'review-model-unavailable' })
          return cancel
        },
        checkedReviewModels('devin', profile, snapshot),
      )
      expect(spawn).not.toHaveBeenCalled()
      for (const inconclusive of [
        undefined,
        { ...snapshot, key: 'old-launch' },
        { ...snapshot, at: Date.now() - ACP_PROBE_CACHE_OK_TTL_MS },
        { ...snapshot, result: { ...snapshot.result, agentInfo: null } },
      ])
        expect(checkedReviewModels('devin', profile, inconclusive)).toBeUndefined()
      for (const catalog of [
        undefined,
        checkedReviewModels('devin', profile, { ...snapshot, result: { ...snapshot.result, models: [named] } }),
      ]) {
        await scope.handle(
          profile,
          context,
          'en',
          signal,
          async (deps) => {
            expect(deps.riskReviewer?.model).toBe(model)
            await deps.riskReviewer!.review(context.toolCall, signal)
            return cancel
          },
          catalog,
        )
      }
      expect(spawn).toHaveBeenCalledOnce()
    } finally {
      await scope.close()
    }
  },
)

it('enables local approval review only on supported execution platforms', () => {
  expect(supportsLocalApprovalReview('darwin')).toBe(true)
  expect(supportsLocalApprovalReview('linux')).toBe(true)
  expect(supportsLocalApprovalReview('win32')).toBe(false)
})

it('sends only fully represented current user or delegated inputs to the reviewer', () => {
  const approvalReviewTask = (messages: UserMessage[]) => approvalReviewInput(messages, () => undefined).task()
  const text = (kind: string, value: string) =>
    createUserMessage({ source: { kind } as UserMessage['source'], content: [{ type: 'text', text: value }] })
  expect(
    approvalReviewTask([
      text('skill-catalog', 'workflow'),
      text('user', 'Local changes only'),
      text('agent-message', 'Fix typo'),
    ]),
  ).toBe(
    JSON.stringify({
      currentInputs: [
        { role: 'user', text: 'Local changes only' },
        { role: 'reference', text: 'Fix typo' },
      ],
    }),
  )
  expect(approvalReviewTask([text('runtime-context', 'background data')])).toBeUndefined()
  expect(
    approvalReviewTask([
      text('user', 'Check these'),
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'reasoning', text: 'not a task' }] }),
    ]),
  ).toBeUndefined()
})

it('preserves existing decisions when off, and never starts a reviewer for explicit Ask or another Agent', async () => {
  const spawn = vi.fn(worker)
  const scope = new ApprovalReviewScope('devin', spawn, vi.fn())
  const signal = new AbortController().signal
  await scope.handle(profile, context, 'zh-CN', signal, async (deps, life) => {
    expect(life).toBe(signal)
    expect(deps).toEqual({})
    return cancel
  })
  scope.configure(profile, 'swe-2-high')
  for (const request of [
    { ...context, humanOnly: true },
    { ...context, agent: null },
    { ...context, task: () => undefined },
  ]) {
    await scope.handle(profile, request, undefined, signal, async (deps) => {
      expect(deps).toEqual({ humanReviewOnly: request.humanOnly ? true : 'review-unavailable' })
      return cancel
    })
  }
  expect(spawn).not.toHaveBeenCalled()
  await scope.close()
})

it('routes to manual approval before any model call on an unverified execution provider', async () => {
  const seam = { resolveExecutable: vi.fn(), spawn: vi.fn() }
  const scope = ApprovalReviewScope.forProfile('devin', seam, vi.fn())
  try {
    scope.configure(profile, 'swe-2-high')
    await scope.handle(profile, context, 'en', new AbortController().signal, async (deps) => {
      expect(deps).toEqual({ humanReviewOnly: 'review-unavailable' })
      return cancel
    })
    expect(seam.resolveExecutable).not.toHaveBeenCalled()
    expect(seam.spawn).not.toHaveBeenCalled()
  } finally {
    await scope.close()
  }
})

it.each(['devin', 'opencode'] as const)(
  'keeps the original %s refusal on Windows after a saved reviewer opt-in',
  async (source) => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform')!
    const actor = reviewProfiles[source]
    const spawn = vi.fn(worker)
    const scope = new ApprovalReviewScope(actor.id, spawn, vi.fn())
    const asked = vi.fn()
    const owner = {}
    try {
      if (process.platform !== 'win32') Object.defineProperty(process, 'platform', { ...original, value: 'win32' })
      scope.configure(actor.profile, actor.model)
      const request = {
        ...context,
        agent: actor.peer,
        verifiedActorCwd: process.cwd(),
        toolCall: {
          toolCallId: 'requested-read',
          name: 'read',
          kind: 'read' as const,
          rawInput: { path: 'README.md' },
        },
      }
      const reply = await scope.handle(
        actor.profile,
        request,
        'en',
        new AbortController().signal,
        async (settings, signal) => {
          expect(settings).toEqual({ humanReviewOnly: 'review-unavailable' })
          return createAcpNativePermissionHandler({
            ...settings,
            ...(source === 'devin' ? { permissionProfile: 'devin' as const } : {}),
            getAgent: () => owner,
            permissionQuestions: {
              ask: async ({ questions }) => {
                const [question] = questions
                expect(question!.options!.map((option) => option.label)).toEqual(['Allow once', 'Reject once'])
                asked()
                return { answers: [{ id: question!.id, selected: ['Reject once'] }] }
              },
            },
          })(
            {
              sessionId: 'original',
              toolCall: request.toolCall,
              options: [
                { optionId: 'agent-allow-once', kind: 'allow_once', name: 'Allow once' },
                { optionId: 'agent-refuse-once', kind: 'reject_once', name: 'Reject once' },
              ],
            },
            signal,
          )
        },
      )
      expect(asked).toHaveBeenCalledOnce()
      expect(reply.outcome).toEqual({ outcome: 'selected', optionId: 'agent-refuse-once' })
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      Object.defineProperty(process, 'platform', original)
      await scope.close()
    }
  },
)

it.skipIf(process.platform === 'win32').each(['model', 'disposition'])(
  'revokes an in-flight permission when its %s changes, and drains its audit on shutdown',
  async (setting) => {
    const first = worker()
    const scope = new ApprovalReviewScope('devin', () => first, vi.fn())
    const admitted = Promise.withResolvers<void>()
    const audit = Promise.withResolvers<void>()
    scope.configure(profile, 'swe-2-high')
    const operation = scope.handle(profile, context, 'zh-CN', new AbortController().signal, async (deps, signal) => {
      expect(deps.riskReviewer!.highRiskAction).toBe('ask')
      await deps.riskReviewer!.review(deps.riskReviewer!.toolCall!, signal)
      expect(first.review).toHaveBeenCalledWith(
        expect.objectContaining({ task: 'Fix a typo', toolCall: context.toolCall, locale: 'zh-CN' }),
      )
      admitted.resolve()
      await audit.promise
      expect(signal.aborted).toBe(true)
      return cancel
    })
    await admitted.promise
    if (setting === 'model') scope.configure(profile, 'another-model')
    else scope.configure(profile, 'swe-2-high', undefined, 'deny')
    expect(first.dispose).toHaveBeenCalledOnce()
    const closed = vi.fn()
    const drain = scope.close().then(closed)
    await Promise.resolve()
    expect(closed).not.toHaveBeenCalled()
    audit.resolve()
    await Promise.all([drain, operation])
    expect(closed).toHaveBeenCalledOnce()
  },
)

it.skipIf(process.platform === 'win32')(
  'uses the confirmed OpenCode model only for recognized main-session tools on the selected profile',
  async () => {
    const config = { name: 'Work', command: '/opt/tools/opencode', args: ['acp'], env: {} }
    const workerInstance = worker()
    const spawn = vi.fn(() => workerInstance)
    const scope = new ApprovalReviewScope('work', spawn, vi.fn())
    const signal = new AbortController().signal
    const request = {
      ...context,
      agent: { name: 'OpenCode', version: '2.4.5' },
      toolCall: { ...context.toolCall, name: 'read' },
      verifiedActorCwd: process.cwd(),
      sessionModel: 'private/fast',
    }
    try {
      scope.configure(config, '')
      for (const input of [
        { ...request, verifiedActorCwd: undefined },
        { ...request, sessionModel: '' },
        { ...request, sessionModel: 'unqualified' },
        { ...request, agent: { name: 'Unrecognized', version: request.agent.version } },
        { ...request, toolCall: { ...request.toolCall, name: 'question' } },
        { ...request, humanOnly: true },
      ]) {
        await scope.handle(config, input, 'en', signal, async (deps) => {
          expect(deps.humanReviewOnly).toBeTruthy()
          return cancel
        })
      }
      expect(spawn).not.toHaveBeenCalled()
      for (const model of ['', 'private/cheaper']) {
        scope.configure(config, model)
        await scope.handle(config, request, undefined, signal, async (deps) => {
          expect(deps.riskReviewer).toMatchObject({ agent: 'opencode', model: model || request.sessionModel })
          await deps.riskReviewer!.review(request.toolCall, signal)
          expect(workerInstance.review).toHaveBeenLastCalledWith(expect.objectContaining({ locale: undefined }))
          return cancel
        })
      }
      expect(spawn.mock.calls).toEqual([['opencode'], ['opencode']])
    } finally {
      await scope.close()
    }
  },
)

it.skipIf(process.platform === 'win32')('unloads OpenCode while the post-review origin check is pending', async () => {
  const started = Promise.withResolvers<void>()
  const blocked = Promise.withResolvers<void>()
  const verify = vi
    .fn(async () => {})
    .mockImplementationOnce(async () => {})
    .mockImplementationOnce(() => {
      started.resolve()
      return blocked.promise
    })
  const backend = worker()
  const scope = new ApprovalReviewScope(
    'work',
    () => ({
      ...backend,
      review: async (request) => {
        await request.beforeInference!()
        return backend.review()
      },
    }),
    vi.fn(),
    true,
    verify,
  )
  const config = { name: 'Work', command: 'opencode', args: ['acp'], env: {} }
  scope.configure(config, 'local/review')
  const call = { ...context.toolCall, name: 'read' }
  const checking = scope.handle(
    config,
    { ...context, toolCall: call, agent: { name: 'OpenCode', version: '2.3.2' }, verifiedActorCwd: '/test' },
    'en',
    new AbortController().signal,
    async ({ riskReviewer }, signal) => {
      await expect(riskReviewer!.review(call, signal)).rejects.toMatchObject({ name: 'AbortError' })
      return cancel
    },
  )
  try {
    await started.promise
    await scope.close()
    expect((await checking).outcome.outcome).toBe('cancelled')
    expect(verify).toHaveBeenCalledTimes(2)
  } finally {
    blocked.resolve()
    await scope.close()
  }
})

const reviewProfiles = {
  claude: {
    id: 'claude',
    profile: { name: 'Claude Agent', command: 'claude-agent-acp', args: [], env: {} },
    model: 'opus[1m]',
  },
  codex: { id: 'codex', profile: { name: 'Codex', command: 'codex-acp', args: [], env: {} }, model: 'gpt-test' },
  codebuddy: {
    id: 'buddy',
    profile: { name: 'CodeBuddy', runtime: 'codebuddy' as const, command: 'codebuddy', args: ['--acp'], env: {} },
    model: 'fast-model',
  },
  devin: { id: 'devin', profile, peer: context.agent, model: 'swe-2-high' },
  opencode: {
    id: 'open-work',
    profile: { name: 'OpenCode', command: 'opencode', args: ['acp'], env: {} },
    peer: { name: 'OpenCode', version: '2.3.2' },
    model: 'open/test',
  },
}

it.skipIf(process.platform === 'win32').each([
  ['devin', 'devin'],
  ['opencode', 'opencode'],
  ['devin', 'opencode'],
  ['opencode', 'devin'],
  ['devin', 'claude'],
  ['opencode', 'claude'],
  ['devin', 'codex'],
  ['opencode', 'codex'],
  ['devin', 'codebuddy'],
  ['opencode', 'codebuddy'],
] as const)('preserves the %s actor and uses only the selected %s reviewer account', async (source, destination) => {
  const actor = reviewProfiles[source],
    target = reviewProfiles[destination]
  const actorProfile = { ...actor.profile, env: { MOCK_ACCOUNT: 'actor' } }
  const reviewProfile = {
    ...target.profile,
    env:
      destination === 'codex'
        ? { CODEX_HOME: '/selected' }
        : destination === 'codebuddy'
          ? { CODEBUDDY_API_KEY: 'fixture' }
          : destination === 'claude'
            ? { CLAUDE_CONFIG_DIR: '/fixture', MOCK_ACCOUNT: 'selected' }
            : { MOCK_ACCOUNT: 'selected' },
  }
  const verifyOrigin = vi.fn(async (_profile: { env: Record<string, string> }, _cwd: string) => {})
  const review = vi.fn(async (request: ApprovalReviewRequest) => {
    await request.beforeInference!()
    request.inference?.requestAttempt()
    return { risk: 'not_high' as const, authorization: 'within_scope' as const, reason: 'Ordinary local read' }
  })
  const spawn = vi.fn(() => ({ dispose: vi.fn(async () => {}), review }))
  const scope = new ApprovalReviewScope(actor.id, spawn, vi.fn(), true, verifyOrigin)
  const checked = vi.fn(() => [{ id: target.model }])
  const selection = {
    profileId: target.id,
    identity: reviewIdentity(target.id, reviewProfile)!,
    profile: reviewProfile,
    model: target.model,
    checkedModels: checked,
  }
  const owner = {}
  try {
    scope.configure(actorProfile, target.model, selection)
    expect(scope.reviewerUnavailable).toBe(false)
    const call = { toolCallId: 'actual', name: 'read', kind: 'read' as const, rawInput: { path: 'README.md' } }
    const request = { ...context, agent: actor.peer, toolCall: call, verifiedActorCwd: '/verified/actor' }
    const records: AcpPermissionAuditRecord[] = []
    const dispatch = vi.fn<(requestId: string | undefined) => void>()
    const ask = vi.fn(async () => ({ answers: [{ id: 'permission', selected: ['Reject'] }] }))
    const reply = (optionId: string) =>
      scope.handle(
        actorProfile,
        request,
        'en',
        new AbortController().signal,
        (settings, signal) =>
          createAcpNativePermissionHandler({
            ...settings,
            ...(source === 'devin' ? { permissionProfile: 'devin' as const } : {}),
            getAgent: () => owner,
            audit: {
              append: async (row) => {
                records.push(row)
              },
            },
            permissionQuestions: { ask },
          })(
            {
              sessionId: 'acting-acp-session',
              toolCall: call,
              options: [
                { kind: 'allow_once', optionId, name: 'Only this time' },
                { kind: 'reject_once', optionId: 'reject', name: 'Reject' },
              ],
            },
            signal,
          ),
        undefined,
        (_signal, requestId, reviewer) => {
          expect(reviewer).toBe(destination)
          return { finish: vi.fn(), inference: { requestAttempt: () => dispatch(requestId), usage: vi.fn() } }
        },
      )
    expect((await reply('original-once')).outcome).toEqual({ outcome: 'selected', optionId: 'original-once' })
    expect(spawn).toHaveBeenCalledWith(destination)
    expect(review).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ profile: reviewProfile, model: target.model }),
    )
    expect(verifyOrigin).toHaveBeenCalledTimes(source === 'opencode' ? 2 : 0)
    if (source === 'opencode')
      expect(verifyOrigin.mock.calls.every(([p, cwd]) => p === actorProfile && cwd === '/verified/actor')).toBe(true)
    expect(records.map((record) => record.data.phase)).toEqual([
      'asked',
      'ai-review-started',
      'ai-review-result',
      'decided',
    ])
    expect(records[1]?.data).toMatchObject({
      actorAgent: source,
      actorProfileId: actor.id,
      reviewAgent: destination,
      reviewProfileId: target.id,
      model: target.model,
      agentSessionId: 'acting-acp-session',
      actorIdentity: profileLaunchIdentityHash(actor.id, actorProfile),
      reviewIdentity: selection.identity,
    })
    expect(records[3]?.data).toMatchObject({ decisionVia: destination + '-ai', optionId: 'original-once' })
    const asked = records.find((r) => r.data.phase === 'asked')?.data
    expect(asked?.phase).toBe('asked')
    if (asked?.phase === 'asked') {
      expect(dispatch.mock.calls).toEqual([[asked.requestId]])
      expect(records[3]?.data).toMatchObject({ requestId: asked.requestId })
    }
    expect(ask).not.toHaveBeenCalled()
    if (source === 'devin') {
      await reply('plan_bypass')
      expect(ask).toHaveBeenCalledOnce()
      expect(review).toHaveBeenCalledTimes(1)
    }
    scope.configure(actorProfile, target.model, {
      ...selection,
      profile: { ...reviewProfile, env: { MOCK_ACCOUNT: 'replacement' } },
    })
    expect(scope.enabled).toBe(true)
    expect(scope.reviewerUnavailable).toBe(true)
    await reply('original-once')
    expect(review).toHaveBeenCalledTimes(1)
    scope.configure(actorProfile, target.model, { ...selection, profile: undefined })
    expect(scope.reviewerUnavailable).toBe(true)
    await reply('original-once')
    expect(review).toHaveBeenCalledTimes(1)
  } finally {
    await scope.close()
  }
})

it.skipIf(!supportsLocalApprovalReview(process.platform)).each(['claude', 'codex'] as const)(
  'binds %s reviews to the selected CLI destination across calls',
  async (runtime) => {
    const home = await mkdtemp(join(tmpdir(), 'acp-destination-'))
    const file = join(home, runtime === 'claude' ? 'settings.json' : 'config.toml')
    const target = {
      name: 'Reviewer',
      command: runtime === 'claude' ? 'claude-agent-acp' : 'codex-acp',
      args: [],
      runtime,
      env: { HOME: home, [runtime === 'claude' ? 'CLAUDE_CONFIG_DIR' : 'CODEX_HOME']: home },
    }
    const review = vi.fn(async (request: ApprovalReviewRequest) => {
      await request.beforeInference!()
      return { risk: 'not_high' as const, authorization: 'within_scope' as const, reason: 'Read a file' }
    })
    const scope = new ApprovalReviewScope('devin', () => ({ review, dispose: async () => {} }), vi.fn())
    try {
      const select = (host: string) =>
        writeFile(
          file,
          runtime === 'claude'
            ? JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://' + host, ANTHROPIC_AUTH_TOKEN: 'fixture' } })
            : 'model_provider = "custom"\n[model_providers.custom]\nbase_url = "https://' + host + '"',
        )
      await select('one.invalid')
      const identity = reviewIdentity(runtime, target)!
      const model = 'review'
      scope.configure(profile, model, {
        profileId: runtime,
        profile: target,
        model,
        identity,
        checkedModels: () => [{ id: model }],
      })
      const ask = () =>
        scope.handle(profile, context, 'en', new AbortController().signal, async ({ riskReviewer }, signal) => {
          if (riskReviewer) await riskReviewer.review(context.toolCall, signal)
          return cancel
        })
      await ask()
      expect(review).toHaveBeenCalledOnce()
      await select('two.invalid')
      expect(reviewIdentity(runtime, target)).not.toBe(identity)
      expect(scope.reviewerUnavailable).toBe(true)
      await ask()
      expect(review).toHaveBeenCalledOnce()
    } finally {
      await scope.close()
      await rm(home, { recursive: true, force: true })
    }
  },
)

it.skipIf(!supportsLocalApprovalReview(process.platform))(
  'requires separate Claude consent and only selects the original one-time answer',
  async () => {
    const actor = {
      name: 'Claude Agent',
      command: 'claude-agent-acp',
      runtime: 'claude' as const,
      args: [],
      env: { HOME: '/fixture', CLAUDE_CONFIG_DIR: '/fixture' },
    }
    const identity = reviewIdentity('claude', actor)!
    const target = {
      profileId: 'claude',
      profile: actor,
      identity,
      model: 'sonnet',
      checkedModels: () => [{ id: 'sonnet' }],
    }
    const backend = worker()
    const scope = new ApprovalReviewScope('claude', () => backend, vi.fn())
    const toolCall = {
      toolCallId: 'toolu_test',
      title: 'Read /fixture/synthetic.txt',
      rawInput: { file_path: '/fixture/synthetic.txt' },
    }
    const options = [
      { optionId: 'allow-once', kind: 'allow_once' as const, name: 'Yes' },
      { optionId: 'allow-with-updates', kind: 'allow_always' as const, name: 'Remember' },
      { optionId: 'reject', kind: 'reject_once' as const, name: 'No' },
    ]
    const records: AcpPermissionAuditRecord[] = []
    const dispatch = async (variant: 'ordinary' | 'ask' | 'child' | 'unknown') => {
      const snapshots = new Map<string, typeof context.toolCall>([
        [
          toolCall.toolCallId,
          {
            ...toolCall,
            name: 'Read',
            kind: 'read',
            status: 'pending',
            content: [],
            locations: [{ path: toolCall.rawInput.file_path, line: 1 }],
            _meta: { claudeCode: { toolName: 'Read' } },
          },
        ],
      ])
      if (variant === 'child') snapshots.set('child', { toolCallId: 'child', name: 'Agent' })
      const approval = await resolvePromptPermission(
        {
          sessionId: 'fixture',
          toolCall,
          options: variant === 'ask' ? options.filter((o) => o.kind !== 'allow_always') : options,
          _meta: {
            jetbrains: {
              air: {
                version: 1,
                permission: {
                  version: 1,
                  title: toolCall.title,
                  description: 'Reason: Path is outside allowed working directories',
                },
              },
            },
          },
        },
        {
          snapshots,
          reviewedOperations: new WeakMap(),
          signal: new AbortController().signal,
          agent: () => ({
            name: '@agentclientprotocol/claude-agent-acp',
            title: 'Claude Agent',
            version: variant === 'unknown' ? '0.99.9' : '0.119.2',
          }),
          review: { reviewInput: () => ({ task: () => 'Read the fixture' }) },
          onPermissionCheck: undefined,
          lease: () => undefined,
          verifiedCwd: () => undefined,
          isCurrent: () => true,
          rememberFeedback: vi.fn(),
          handler: (request, signal, _deny, review) =>
            scope.handle(actor, review!, 'en', signal!, async (settings, lifetime) => {
              if (!settings.riskReviewer) return cancel
              return createAcpNativePermissionHandler({
                ...settings,
                permissionProfile: 'claude',
                getAgent: () => actor,
                audit: {
                  append: async (row) => {
                    records.push(row)
                  },
                },
              })(request, lifetime)
            }),
        },
      )
      return deliverPermissionResponse(approval, () => true)
    }
    try {
      scope.configure(actor, target.model, target)
      expect(scope.enabled).toBe(false)
      scope.configure(actor, target.model, { ...target, includeClaude: true })
      for (const variant of ['child', 'unknown', 'ask'] as const) expect(await dispatch(variant)).toEqual(cancel)
      expect(backend.review).not.toHaveBeenCalled()
      expect((await dispatch('ordinary')).outcome).toEqual({ outcome: 'selected', optionId: 'allow-once' })
      expect(backend.review).toHaveBeenCalledOnce()
      expect(records.map((r) => r.data)).toContainEqual(
        expect.objectContaining({ actorAgent: 'claude', reviewAgent: 'claude' }),
      )
      scope.configure(actor, target.model, target)
      expect(scope.enabled).toBe(false)
    } finally {
      await scope.close()
    }
  },
)
