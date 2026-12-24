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
function fixture(scenario = '') {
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
      const thread = {
        id: threadId,
        ephemeral: scenario !== 'persisted',
        modelProvider: 'openai',
        path: null,
        turns: [],
      }
      const turn = { id: turnId, status: 'inProgress', error: null }
      stdin.on('data', (chunk) => {
        const { id, method, params } = JSON.parse(chunk.toString())
        calls.push({ method, params })
        const reply = (result: unknown) => send({ id, result })
        if (method === 'initialize') {
          reply({ userAgent: 'dsh_acp_adapter/' + (scenario === 'old' ? '0.177.4' : '0.179.0') + ' (Linux)' })
        } else if (method === 'config/read') {
          reply({ config: { model_provider: null } })
        } else if (method === 'thread/start') {
          reply({
            isolatedDynamicTools: scenario === 'ignored' ? undefined : true,
            model: scenario === 'fallback' ? 'other' : model,
            modelProvider: scenario === 'provider' ? 'other' : 'openai',
            approvalPolicy: 'never',
            sandbox: { type: 'readOnly', networkAccess: false },
            instructionSources: scenario === 'project' ? ['AGENTS.md'] : [],
            thread,
            cwd,
          })
          send({ method: 'thread/started', params: { thread } })
        } else if (method === 'hooks/list') {
          reply({ data: [{ cwd, hooks: scenario === 'hooks' ? [{ enabled: true }] : [], warnings: [], errors: [] }] })
        } else if (method === 'turn/start') {
          reply({ turn })
          send({ method: 'turn/started', params: { threadId, turn } })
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
})
