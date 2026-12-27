import { existsSync } from 'node:fs'
import { PassThrough } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  isCodexReviewModel,
  isLocalCodexReviewProfile,
  supportsIsolatedCodexReview,
} from '../../../src/contract/codex-review.ts'
import type { ApprovalReviewRequest } from '../../../src/host/approval-review/backend.ts'
import { CodexReviewer } from '../../../src/host/approval-review/codex/index.ts'
import type { AcpSubprocessSpawnSpec, SubprocessSeam } from '../../../src/runtime/process/subprocess.ts'

const profile = { command: 'codex-acp', args: [], env: {} }
const model = 'gpt-test'
const task = 'Review this sample action'
const decision = JSON.stringify({
  effect: 'routine',
  authorization: 'within_scope',
  reason: 'Reads the requested file.',
})

it('accepts a standalone local Codex ACP launcher and advertised base IDs, without a model-family restriction', () => {
  expect(isLocalCodexReviewProfile(profile)).toBe(true)
  expect(isLocalCodexReviewProfile({ ...profile, command: '/opt/my bin/codex-acp' })).toBe(true)
  for (const command of ['other', 'npx', './codex-acp', 'codex', 'codex-acp.cmd'])
    expect(isLocalCodexReviewProfile({ ...profile, command })).toBe(false)
  expect(isLocalCodexReviewProfile({ ...profile, args: ['--unsafe'] })).toBe(false)
  for (const key of [
    'CI',
    'CODEX_PATH',
    'CODEX_CONFIG',
    'MODEL_PROVIDER',
    'DEFAULT_AUTH_REQUEST',
    'OPENAI_BASE_URL',
    'CODEX_HOME',
  ])
    expect(isLocalCodexReviewProfile({ ...profile, env: { [key]: 'override' } })).toBe(false)
  for (const name of [model, 'local/vendor:large.v1']) expect(isCodexReviewModel(name)).toBe(true)
  for (const value of ['', 'agent[high]', '--unsafe', 'bad\nname', null]) expect(isCodexReviewModel(value)).toBe(false)
  expect(supportsIsolatedCodexReview('2.17.0')).toBe(true)
  for (const version of ['2.14.1', '2.17.0-rc.0', 'fixture', 'unknown', '2.17', undefined])
    expect(supportsIsolatedCodexReview(version)).toBe(false)
})

type Rpc = { method: string; params: Record<string, unknown> }
const workspace = {
  chatgptAccountId: 'workspace-fixture',
  backendOrigin: 'https://chatgpt.com',
  accountRoutingOverride: 'NO_CONSTRAINT',
}
const account = {
  account: { type: 'chatgpt', planType: 'plus', workspaceName: 'Fixture' },
  userId: 'user-fixture',
  requiresOpenaiAuth: true,
  workspaceRouting: workspace,
}
const routing = { authMode: 'chatgpt', planType: 'plus', reason: 'workspaceRoutingReady' }
const ready = { method: 'account/updated', params: routing }
const unselected = {
  account: { type: 'chatgpt', planType: 'plus', workspaceName: null, email: null },
  requiresOpenaiAuth: true,
  userId: null,
  workspaceRouting: null,
}
interface RoutingFixture {
  notice?: object
  when?: 'config' | 'hooks' | 'answer' | 'final-read' | 'turn'
  first?: object
  next?: object
  changePolicy?: boolean
  changeSource?: boolean
  changeEndpoint?: boolean
  changeAfterTurn?: boolean
  failRead?: 'account/read' | 'configRequirements/read'
  customProvider?: boolean
  repeatNotice?: boolean
}
function fixture(scenario = '', route: RoutingFixture = {}) {
  const calls: Rpc[] = []
  const launches: AcpSubprocessSpawnSpec[] = []
  const inference = { requestAttempt: vi.fn(), usage: vi.fn() }
  const hookCheck = vi.fn(async () => {
    if (scenario === 'revoked') throw new Error('disabled')
  })
  const host: SubprocessSeam = {
    localExecution: true,
    resolveExecutable: async () => process.execPath,
    spawn(spec) {
      launches.push(spec)
      const { cwd } = spec
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      const send = (message: object) => stdout.write(JSON.stringify(message) + '\n')
      const threadId = 'thread-' + launches.length
      const turnId = 'turn-' + launches.length
      const provider = route.customProvider ? 'custom' : 'openai'
      let reads = 0
      let sourceReads = 0
      const changeAt = route.changeAfterTurn ? 3 : 2
      const notify = (stage: RoutingFixture['when']) => {
        if (route.notice && (route.when ?? 'turn') === stage) send(route.notice)
      }
      const thread = {
        id: threadId,
        ephemeral: scenario !== 'persisted',
        modelProvider: provider,
        path: null,
        turns: [],
      }
      const turn = { id: turnId, status: 'inProgress', error: null }
      stdin.on('data', (chunk) => {
        const { id, method, params } = JSON.parse(chunk.toString())
        calls.push({ method, params })
        const reply = (result: unknown) => send({ id, result })
        if (method === route.failRead) {
          send({ id, error: { code: -32603, message: 'Private account detail' } })
        } else if (method === 'initialize') {
          reply({ userAgent: 'dsh_acp_adapter/' + (scenario === 'old' ? '0.177.4' : '0.179.0') + ' (Linux)' })
        } else if (method === 'config/read') {
          if (++sourceReads === 1) notify('config')
          reply({
            config: {
              model_provider:
                sourceReads >= changeAt && route.changeSource ? 'other' : route.customProvider ? provider : null,
              ...(route.customProvider && {
                model_providers: {
                  custom: {
                    base_url:
                      route.changeEndpoint && sourceReads >= changeAt ? 'https://changed.test' : 'https://initial.test',
                  },
                },
              }),
            },
          })
        } else if (method === 'account/read') {
          if (++reads === 3) notify('final-read')
          reply((reads >= changeAt ? route.next : undefined) ?? route.first ?? account)
        } else if (method === 'configRequirements/read') {
          reply({
            requirements: reads >= changeAt && route.changePolicy ? { allowedApprovalPolicies: ['never'] } : null,
          })
        } else if (method === 'thread/start') {
          reply({
            isolatedDynamicTools: scenario === 'ignored' ? undefined : true,
            model: scenario === 'fallback' ? 'other' : model,
            modelProvider: scenario === 'provider' ? 'other' : provider,
            approvalPolicy: 'never',
            sandbox: { type: 'readOnly', networkAccess: false },
            instructionSources: scenario === 'project' ? ['AGENTS.md'] : [],
            thread,
            cwd,
          })
          send({ method: 'thread/started', params: { thread } })
        } else if (method === 'hooks/list') {
          notify('hooks')
          reply({ data: [{ cwd, hooks: scenario === 'hooks' ? [{ enabled: true }] : [], warnings: [], errors: [] }] })
        } else if (method === 'turn/start') {
          const limit = { codexErrorInfo: 'usageLimitExceeded', message: 'Private account detail' }
          if (scenario === 'start-limit' || scenario === 'foreign-limit' || scenario === 'plain-error') {
            send({
              id: scenario === 'foreign-limit' ? -1 : id,
              error: { code: -32603, message: 'usageLimitExceeded', data: scenario === 'plain-error' ? {} : limit },
            })
            return
          }
          reply({ turn })
          send({ method: 'turn/started', params: { threadId, turn } })
          if (scenario.startsWith('notice-limit')) {
            send({
              method: 'error',
              params: {
                threadId,
                turnId: scenario === 'notice-limit-foreign' ? 'other' : turnId,
                willRetry: scenario === 'notice-limit-retry',
                error: limit,
              },
            })
            send({ method: 'turn/completed', params: { threadId, turn: { ...turn, status: 'failed', error: limit } } })
            return
          }
          if (scenario === 'turn-limit' || scenario === 'other-thread-limit') {
            send({
              method: 'turn/completed',
              params: {
                threadId: scenario === 'turn-limit' ? threadId : 'other',
                turn: { ...turn, status: 'failed', error: limit },
              },
            })
            return
          }
          notify('turn')
          const reasoning = { type: 'reasoning' }
          send({ method: 'item/started', params: { threadId, turnId, item: reasoning } })
          send({ method: 'item/reasoning/summaryTextDelta', params: { threadId, turnId, delta: 'analysis' } })
          send({ method: 'item/completed', params: { threadId, turnId, item: reasoning } })
          if (scenario === 'unexpected-retry')
            send({
              method: 'thread/tokenUsage/updated',
              params: { threadId, turnId, tokenUsage: { total: { inputTokens: 8, outputTokens: 4, totalTokens: 12 } } },
            })
          if (scenario === 'question') send({ method: 'item/tool/requestUserInput', id: 'ask', params: {} })
          if (scenario === 'reroute') send({ method: 'model/rerouted', params: { threadId, turnId } })
          if (scenario === 'tool')
            send({ method: 'item/started', params: { threadId, turnId, item: { type: 'commandExecution' } } })
          const item = { type: 'agentMessage', text: scenario === 'invalid' ? '{}' : decision, phase: 'final_answer' }
          send({ method: 'item/completed', params: { threadId, turnId, item } })
          notify('answer')
          if (route.repeatNotice) send(ready)
          if (scenario === 'duplicate') send({ method: 'item/completed', params: { threadId, turnId, item } })
          send({
            method: 'thread/tokenUsage/updated',
            params: { threadId, turnId, tokenUsage: { total: { inputTokens: 9, outputTokens: 4, totalTokens: 13 } } },
          })
          send({
            method: 'turn/completed',
            params: {
              threadId: scenario === 'foreign' ? 'elsewhere' : threadId,
              turn: {
                ...turn,
                status: 'completed',
                items: [reasoning, scenario === 'inconsistent' ? { ...item, text: '{}' } : item],
              },
            },
          })
        }
      })
      return {
        stdin,
        stdout,
        stderr: undefined,
        done: Promise.resolve({ exitCode: 0, signal: null }),
        waitForExit: async () => true,
        terminate() {},
      }
    },
  }
  const reviewer = new CodexReviewer(host)
  const request: ApprovalReviewRequest = {
    model,
    profile,
    task,
    locale: 'en',
    signal: AbortSignal.timeout(3000),
    toolCall: { toolCallId: 'op', name: 'read', rawInput: { path: 'file' } },
    beforeInference: hookCheck,
    inference,
  }
  return { calls, launches, inference, hookCheck, request, reviewer }
}

describe.runIf(['linux', 'darwin'].includes(process.platform))('isolated Codex review', () => {
  beforeEach(() => {
    for (const key of [
      'CI',
      'CODEX_PATH',
      'CODEX_CONFIG',
      'MODEL_PROVIDER',
      'DEFAULT_AUTH_REQUEST',
      'OPENAI_BASE_URL',
      'CODEX_HOME',
    ])
      vi.stubEnv(key, undefined)
    vi.stubEnv('PATH', '/usr/bin:/bin')
    vi.stubEnv('OPENAI_API_KEY', 'other-account')
  })
  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('creates a fresh ephemeral thread per action and checks isolation before sending any evidence', async () => {
    const { reviewer, request, launches, calls, inference, hookCheck } = fixture()
    for (let n = 0; n < 2; n++) {
      await expect(reviewer.review(request)).resolves.toMatchObject({ risk: 'not_high', authorization: 'within_scope' })
    }
    await reviewer.dispose()
    expect(launches).toHaveLength(2)
    expect(new Set(launches.map((x) => x.cwd)).size).toBe(2)
    for (const launch of launches) {
      expect(launch.argv.slice(1, 4)).toEqual(['cli', 'app-server', '--stdio'])
      expect(launch.env?.OPENAI_API_KEY).toBeUndefined()
      expect(existsSync(launch.cwd)).toBe(false)
    }
    const start = calls.find((x) => x.method === 'thread/start')!.params
    expect(start).toMatchObject({
      model,
      ephemeral: true,
      isolatedDynamicTools: true,
      environments: [],
      dynamicTools: [],
      allowProviderModelFallback: false,
      approvalPolicy: 'never',
      sandbox: 'read-only',
    })
    expect(JSON.stringify(calls.filter((x) => x.method !== 'turn/start'))).not.toContain(task)
    expect(JSON.stringify(calls.filter((x) => x.method === 'turn/start'))).toContain(task)
    expect(hookCheck).toHaveBeenCalledTimes(2)
    expect(inference.requestAttempt).toHaveBeenCalledTimes(2)
    expect(inference.usage).toHaveBeenCalledWith({ inputTokens: 9, outputTokens: 4, totalTokens: 13 })
  })

  it.each(['old', 'ignored', 'persisted', 'fallback', 'provider', 'project', 'hooks', 'revoked'])(
    'withholds evidence on %s',
    async (scenario) => {
      const { reviewer, request, calls, inference } = fixture(scenario)
      await expect(reviewer.review(request)).rejects.toThrow()
      await reviewer.dispose()
      if (scenario === 'old') expect(calls.map((x) => x.method)).toEqual(['initialize'])
      expect(JSON.stringify(calls)).not.toContain(task)
      expect(inference.requestAttempt).not.toHaveBeenCalled()
    },
  )

  it.each(['unexpected-retry', 'tool', 'question', 'reroute', 'foreign', 'duplicate', 'inconsistent', 'invalid'])(
    'rejects an unverified result on %s',
    async (scenario) => {
      const { reviewer, request, inference } = fixture(scenario)
      await expect(reviewer.review(request)).rejects.toMatchObject({
        code: ['invalid', 'duplicate'].includes(scenario) ? 'invalid-response' : 'unverified-reviewer',
      })
      await reviewer.dispose()
      expect(inference.requestAttempt).toHaveBeenCalledTimes(1)
    },
  )

  it.each(['config', 'hooks', 'turn', 'answer', 'final-read'] as const)(
    'confirms the same account, workspace and managed requirements when routing becomes ready during %s',
    async (when) => {
      const { reviewer, request, calls, inference } = fixture('', { notice: ready, when })
      await expect(reviewer.review(request)).resolves.toMatchObject({ risk: 'not_high', authorization: 'within_scope' })
      await reviewer.dispose()
      const reads = calls.filter((c) => c.method === 'account/read')
      expect(reads.map((c) => c.params)).toEqual(Array(when === 'final-read' ? 4 : 3).fill({ refreshToken: false }))
      expect(calls.filter((c) => c.method === 'configRequirements/read')).toHaveLength(reads.length)
      expect(inference.requestAttempt).toHaveBeenCalledTimes(1)
      expect(JSON.stringify(calls)).not.toContain(account.userId)
      expect(JSON.stringify(calls)).not.toContain(workspace.chatgptAccountId)
    },
  )

  it.each([
    ['rate limit', { notice: { method: 'account/rateLimits/updated', params: { rateLimits: {} } } }],
    ['API key', { first: { account: { type: 'apiKey' }, userId: null, workspaceRouting: null } }],
    ['API key without experimental fields', { first: { account: { type: 'apiKey' } } }],
    ['saved ChatGPT login with no selected workspace or startup notification', { first: unselected }],
    ['Bedrock without experimental fields', { first: { account: { type: 'amazonBedrock' } } }],
    ['GCP without experimental fields', { first: { account: { type: 'gcp' } } }],
    ['custom provider', { customProvider: true }],
    [
      'enterprise',
      {
        first: { ...account, account: { type: 'chatgpt', planType: 'enterprise' } },
        notice: { ...ready, params: { ...routing, planType: 'enterprise' } },
      },
    ],
  ] as const)('retains the %s review path', async (_, route) => {
    const { reviewer, request } = fixture('', route)
    await expect(reviewer.review(request)).resolves.toMatchObject({ risk: 'not_high' })
    await reviewer.dispose()
  })

  it.each([
    ['unknown reason', { ...routing, reason: 'unknown' }],
    ['no reason', { ...routing, reason: null }],
    ['plan changed', { ...routing, planType: 'team' }],
    ['login mode changed', { ...routing, authMode: 'apikey' }],
    ['logout', { authMode: null, planType: null, reason: null }],
    ['missing metadata', { reason: routing.reason }],
    ['unexpected identity assertion', { ...routing, userId: account.userId }],
  ] as const)('never treats an account notice as authorization on %s', async (_, params) => {
    const { reviewer, request } = fixture('', { notice: { method: 'account/updated', params } })
    await expect(reviewer.review(request)).rejects.toMatchObject({ code: 'unverified-review-account' })
    await reviewer.dispose()
  })

  it.each([
    ['missing user', { first: { ...account, userId: null } }],
    ['unselected workspace with a routing notification', { first: unselected }],
    ['missing route', { first: { ...account, workspaceRouting: null } }],
    [
      'non-HTTPS origin',
      { first: { ...account, workspaceRouting: { ...workspace, backendOrigin: 'http://localhost' } } },
    ],
    ['custom provider', { customProvider: true }],
    ['API key', { first: { account: { type: 'apiKey' }, userId: null, workspaceRouting: null } }],
    ['another user in the same workspace', { next: { ...account, userId: 'another' } }],
    [
      'same user in another workspace',
      { next: { ...account, workspaceRouting: { ...workspace, chatgptAccountId: 'other' } } },
    ],
    [
      'backend changed',
      { next: { ...account, workspaceRouting: { ...workspace, backendOrigin: 'https://other.test' } } },
    ],
    ['region changed', { next: { ...account, workspaceRouting: { ...workspace, accountRoutingOverride: 'us' } } }],
    ['policy changed', { changePolicy: true }],
    ['provider changed', { changeSource: true }],
  ] as const)('keeps evidence private before inference on %s', async (_, route) => {
    const { reviewer, request, calls, inference } = fixture('', { ...route, notice: ready, when: 'hooks' })
    await expect(reviewer.review(request)).rejects.toMatchObject({ code: 'unverified-review-account' })
    await reviewer.dispose()
    expect(JSON.stringify(calls)).not.toContain(task)
    expect(inference.requestAttempt).not.toHaveBeenCalled()
  })

  it.each([
    ['user changed after answer', { notice: ready, when: 'answer', next: { ...account, userId: 'different' } }],
    ['late notice without a selected workspace', { first: unselected, notice: ready, when: 'answer' }],
    [
      'silent workspace change',
      { next: { ...account, workspaceRouting: { ...workspace, chatgptAccountId: 'other' } } },
    ],
    ['policy changed during inference', { notice: ready, changePolicy: true }],
    ['API key switched to a workspace', { first: { account: { type: 'apiKey' } }, next: account }],
    ['custom provider endpoint changed', { customProvider: true, changeEndpoint: true }],
    ['duplicate startup notification', { notice: ready, repeatNotice: true }],
    ['provider changed during inference', { notice: ready, changeSource: true }],
  ] as const)('discards a plausible answer on %s', async (_, route) => {
    const { reviewer, request, inference } = fixture('', { ...route, changeAfterTurn: true })
    await expect(reviewer.review(request)).rejects.toMatchObject({ code: 'unverified-review-account' })
    await reviewer.dispose()
    expect(inference.requestAttempt).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['account read error', { failRead: 'account/read' }],
    ['policy read error', { failRead: 'configRequirements/read' }],
    ['silent user change', { next: { ...account, userId: 'new-user' } }],
    ['workspace became selected without a notification', { first: unselected, next: account }],
    ['selected workspace with missing user identity', { first: { ...account, userId: null } }],
    ['silent logout', { next: { account: null, userId: null, workspaceRouting: null } }],
    ['API key switched to a workspace', { first: { account: { type: 'apiKey' } }, next: account }],
    ['Bedrock switched to GCP', { first: { account: { type: 'amazonBedrock' } }, next: { account: { type: 'gcp' } } }],
    [
      'Bedrock credential source changed',
      {
        first: { account: { type: 'amazonBedrock', usesCodexManagedCredentials: true } },
        next: { account: { type: 'amazonBedrock' } },
      },
    ],
    [
      'authentication requirement changed',
      {
        first: { account: { type: 'apiKey' }, requiresOpenaiAuth: true },
        next: { account: { type: 'apiKey' }, requiresOpenaiAuth: false },
      },
    ],
    ['custom provider changed', { customProvider: true, changeSource: true }],
    ['custom provider endpoint changed', { customProvider: true, changeEndpoint: true }],
  ] as const)('stops before disclosure without a notification on %s', async (_, route) => {
    const { reviewer, request, inference } = fixture('', route)
    await expect(reviewer.review(request)).rejects.toMatchObject({
      code: 'unverified-review-account',
      message: 'Approval review unavailable',
    })
    await reviewer.dispose()
    expect(inference.requestAttempt).not.toHaveBeenCalled()
  })

  it.each([
    ['start-limit', 'review-usage-limit'],
    ['turn-limit', 'review-usage-limit'],
    ['notice-limit', 'review-usage-limit'],
    ['notice-limit-foreign', 'unverified-reviewer'],
    ['notice-limit-retry', 'unverified-reviewer'],
    ['other-thread-limit', 'unverified-reviewer'],
    ['foreign-limit', 'unverified-reviewer'],
    ['plain-error', 'unverified-reviewer'],
  ])('only identifies a usage limit on a matching review request or turn (%s)', async (scenario, code) => {
    const { reviewer, request, inference } = fixture(scenario)
    await expect(reviewer.review(request)).rejects.toMatchObject({ code, message: 'Approval review unavailable' })
    await reviewer.dispose()
    expect(inference.requestAttempt).toHaveBeenCalledTimes(1)
  })

  it('rejects a server request disguised as a routing notification', async () => {
    const { reviewer, request } = fixture('', { notice: { ...ready, id: 70 } })
    await expect(reviewer.review(request)).rejects.toMatchObject({ code: 'unverified-reviewer' })
    await reviewer.dispose()
  })
})
