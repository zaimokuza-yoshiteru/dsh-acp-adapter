import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { bindNativeReview, nativeReviewCatalogs } from '../../../src/host/composition/native-review.ts'
import { ApprovalReviewScope } from '../../../src/host/approval-review/scope.ts'
import { projectApprovalReviews } from '../../../src/host/composition/review-history.ts'
import { approvalReviewAgent, supportsLocalApprovalReview } from '../../../src/contract/approval-review.ts'
import { cliReviewer, matchesReviewer } from '../../../src/contract/review-cli.ts'
import { nativeReviewProvider } from '../../../src/contract/review-source.ts'

const answer = JSON.stringify({
  effect: 'routine',
  authorization: 'within_scope',
  reason: 'Reading the requested file.',
})
const response = (text: string): StreamChunk[] => [
  { type: 'text-delta', index: 0, text },
  { type: 'usage', usage: { inputTokens: 6, outputTokens: 4, totalTokens: 10 } },
  { type: 'finish', reason: { kind: 'stop' } },
]
class TextModel extends LlmAdapter {
  requests: GenerateOptions[] = []
  chunks = response(answer)
  visible = true
  listed: string[] = []
  override async listModels(provider: string) {
    this.listed.push(provider)
    return this.visible
      ? [
          { provider, id: 'text-only', name: 'Small' },
          { provider, id: 'image-only', name: 'Image', inputModalities: ['image' as const] },
        ]
      : []
  }
  override async resolveModel(provider: string, id: string) {
    return { provider, id, name: id }
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    this.requests.push(options)
    yield* this.chunks
  }
}

const input = () => ({
  task: 'Read the documentation',
  toolCall: { toolCallId: 'read-1', name: 'read', rawInput: { path: 'notes.md', password: 'never-include' } },
  model: 'text-only',
  locale: 'zh',
  signal: new AbortController().signal,
  beforeInference: vi.fn(async () => {}),
  inference: { requestAttempt: vi.fn(), usage: vi.fn() },
})
async function setup() {
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  const adapter = new TextModel()
  const providers = ['acp-devin', 'native', 'unconfigured']
  const route = ctx.llm.registerAdapter(providers, adapter)
  const config = (settingsNs: string) =>
    ['native', 'acp-devin', 'dormant'].map((provider) => ({
      provider,
      settingsNs,
      settingsPath: [],
      displayName: provider,
    }))
  const directory = ctx.llm.registerConfigurableProviders(config('test'))
  const catalogs = await nativeReviewCatalogs(ctx)
  expect(catalogs).toEqual([
    {
      profileId: 'dsh:native',
      name: 'native',
      identity: expect.stringMatching(/^[0-9a-f]{16}$/),
      models: [{ id: 'text-only', name: 'Small' }],
    },
  ])
  expect(adapter.listed).toEqual(['native'])
  const selection = { profileId: 'dsh:native', identity: catalogs[0]!.identity, model: 'text-only' }
  const native = bindNativeReview(ctx, selection)!
  return { ctx, adapter, route, native, selection, change: () => directory.replace(config('different')) }
}

it('uses a fresh, single-message DSH call for each review without disclosing the actor session', async () => {
  const { ctx, native, adapter } = await setup()
  try {
    for (const task of ['First request', 'Second request']) {
      const r = { ...input(), task }
      await expect(native.review(r)).resolves.toMatchObject({ risk: 'not_high' })
      expect(r.beforeInference).toHaveBeenCalledOnce()
      expect(r.inference.requestAttempt).toHaveBeenCalledOnce()
      expect(r.inference.usage).toHaveBeenCalledWith({ inputTokens: 6, outputTokens: 4, totalTokens: 10 })
      const actual = adapter.requests.at(-1)!
      expect(actual).toMatchObject({ provider: 'native', model: 'text-only', purpose: 'auto-review' })
      expect(actual.sessionId).toBeUndefined()
      expect(actual.tools).toBeUndefined()
      expect(actual.messages).toHaveLength(1)
      expect(JSON.stringify(actual.messages)).toContain(task)
      expect(JSON.stringify(actual.messages)).not.toContain('never-include')
    }
    expect(JSON.stringify(adapter.requests[1]?.messages)).not.toContain('First request')
    for (const profileId of ['dsh:acp-devin', 'dsh:', 'dsh:acp-', 'native', 'dsh:gateway\n'])
      expect(nativeReviewProvider(profileId)).toBeUndefined()
  } finally {
    await ctx.fiber.dispose()
  }
})

it('never interprets tool blocks, duplicate keys, oversized answers or an incomplete stream as approval', async () => {
  const { ctx, native, adapter } = await setup()
  try {
    const invalid: StreamChunk[][] = [
      response('{"effect":"unknown",' + answer.slice(1)),
      response(answer + ' '.repeat(4096)),
      response(answer).slice(0, -1),
      [...response(answer), { type: 'text-delta', index: 1, text: 'extra' }],
      [{ type: 'block-start', index: 0, blockType: 'tool-call' }, ...response(answer)],
      [{ type: 'text-delta', index: 1, text: 'surprise' }, ...response(answer)],
    ]
    for (const chunks of invalid) {
      adapter.chunks = chunks
      await expect(native.review(input())).rejects.toMatchObject({ code: 'invalid-response' })
    }
  } finally {
    await ctx.fiber.dispose()
  }
})

it.each(['withdrawn', 'replaced', 'stream'] as const)(
  'discards a %s native model before using its answer',
  async (phase) => {
    const { ctx, native, adapter, route } = await setup()
    try {
      const r = input()
      if (phase === 'stream') {
        r.inference.requestAttempt.mockImplementation(() => ctx.emit('llm/models-updated', 'native'))
      } else {
        r.beforeInference.mockImplementation(async () => {
          if (phase === 'withdrawn') adapter.visible = false
          else {
            route()
            ctx.llm.registerAdapter(['native'], new TextModel())
          }
        })
      }
      await expect(native.review(r)).rejects.toMatchObject({ code: 'model-unavailable' })
      if (phase !== 'stream') expect(adapter.requests).toHaveLength(0)
    } finally {
      await ctx.fiber.dispose()
    }
  },
)

it('checks membership and consent again after preparation and before dispatch', async () => {
  const { ctx, native, adapter, change } = await setup()
  try {
    await expect(native.review({ ...input(), model: 'different' })).rejects.toMatchObject({ code: 'model-unavailable' })
    adapter.visible = false
    await expect(native.review(input())).rejects.toMatchObject({ code: 'model-unavailable' })
    adapter.visible = true
    const lifetime = new AbortController()
    await expect(
      native.review({ ...input(), signal: lifetime.signal, beforeInference: async () => lifetime.abort() }),
    ).rejects.toMatchObject({ name: 'AbortError' })
    await expect(native.review({ ...input(), beforeInference: async () => change() })).rejects.toMatchObject({
      code: 'model-unavailable',
    })
    expect(native.current()).toBe(false)
    expect(adapter.requests).toHaveLength(0)
  } finally {
    await ctx.fiber.dispose()
  }
})

it.skipIf(!supportsLocalApprovalReview(process.platform))(
  'binds native review to a real actor scope and invalidates its pending result on replacement',
  async () => {
    const { ctx, native, adapter, selection } = await setup()
    const spawn = vi.fn(() => {
      throw new Error('must not invoke an ACP launcher')
    })
    const scope = new ApprovalReviewScope('devin', spawn, vi.fn())
    const actor = { name: 'Devin', command: 'devin', args: ['acp'], env: {} }
    const request = input()
    try {
      scope.configure(actor, selection.model, {
        ...selection,
        native,
        profile: undefined,
        checkedModels: () => undefined,
      })
      expect(scope.reviewerUnavailable).toBe(false)
      const reply = await scope.handle(
        actor,
        {
          task: () => request.task,
          toolCall: request.toolCall,
          current: () => true,
          humanOnly: false,
          agent: { name: 'affogato', title: 'Devin Agent', version: '1' },
        },
        'zh',
        request.signal,
        async ({ riskReviewer }, signal) => {
          expect(riskReviewer).toMatchObject({ actor: 'devin', agent: 'dsh', reviewProfileId: 'dsh:native' })
          await expect(riskReviewer!.review(request.toolCall, signal)).resolves.toMatchObject({ risk: 'not_high' })
          scope.configure(undefined, undefined)
          return { outcome: { outcome: 'selected', optionId: 'allow' } }
        },
      )
      expect(reply.outcome.outcome).toBe('cancelled')
      expect(adapter.requests).toHaveLength(1)
      expect(spawn).not.toHaveBeenCalled()
    } finally {
      await scope.close()
      await ctx.fiber.dispose()
    }
  },
)

it.each([
  ['claude', 'claude-agent-acp', '@agentclientprotocol/claude-agent-acp', '0.119.2'],
  ['codex', 'codex-acp', '@agentclientprotocol/codex-acp', '2.17.0'],
  ['codebuddy', 'codebuddy', 'codebuddy-code', '2.191.3'],
] as const)('makes %s selectable without granting it new permission authority', (runtime, command, name, version) => {
  const profile = {
    runtime,
    command,
    args: runtime === 'codebuddy' ? ['--acp'] : [],
    env: runtime === 'codebuddy' ? { CODEBUDDY_API_KEY: 'fixture' } : {},
    name: 'Work',
  }
  expect(approvalReviewAgent('work', profile)).toBeUndefined()
  expect(cliReviewer('work', profile)).toBe(runtime)
  expect(cliReviewer('work', { ...profile, command: 'ssh' })).toBeUndefined()
  expect(matchesReviewer(runtime, { name, version })).toBe(true)
  expect(matchesReviewer(runtime, { name: 'wrong', version })).toBe(false)
  if (runtime === 'codex') expect(matchesReviewer(runtime, { name, version: '2.14.1' })).toBe(false)
  if (runtime === 'codebuddy') {
    expect(matchesReviewer(runtime, undefined)).toBe(true)
    expect(matchesReviewer(runtime, { name, version: '2.191.6' })).toBe(true)
    expect(matchesReviewer(runtime, { name, version: '2.191.5' })).toBe(false)
    expect(matchesReviewer(runtime, { name, version: '2.185.0' })).toBe(false)
  }
})

it.each(['dsh', 'claude', 'codex', 'codebuddy'])(
  'keeps the %s source for both complete and legacy decision-only records',
  (reviewer) => {
    const facts = [
      { phase: 'ai-review-result', reviewAgent: reviewer, status: 'not_high', requestId: 'full' },
      { phase: 'decided', decisionVia: reviewer + '-ai', requestId: 'full', outcome: 'selected' },
      { phase: 'decided', decisionVia: reviewer + '-ai', requestId: 'only', outcome: 'selected' },
    ].map((data, seq) => ({ kind: 'permission', seq: seq + 1, time: 1, data }))
    expect(projectApprovalReviews(facts)).toMatchObject([
      { reviewer, source: 'ai' },
      { reviewer, source: 'ai' },
    ])
  },
)
