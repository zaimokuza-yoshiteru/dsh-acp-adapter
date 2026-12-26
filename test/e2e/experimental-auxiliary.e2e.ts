import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage, ToolCallId, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-session-title-llm'
import type {} from '@deepseek-ai/dsh-tools'
import { expect, it, vi } from 'vitest'
import { NativePermissionFixture } from './fixtures/native-permission.ts'
import { callResult, launchOptionalToolWorld } from './optional-tool-world.ts'
import { required } from './required.ts'
import { OPTIONAL_TOOL_PLAN } from '../mock-agent/optional-tools-turn.ts'

type World = Awaited<ReturnType<typeof launchOptionalToolWorld>>

function promptCount(world: World) {
  const wire = readFileSync(join(world.workspaceCwd, 'optional-agent.log'), 'utf8')
  return wire.split('\n').filter((line) => line.includes('--> session/prompt id=')).length
}

it('keeps the native fallback when no separate title model is configured, without a second ACP dispatch', async () => {
  const world = await launchOptionalToolWorld(['session-titles-bundle'])
  try {
    const agent = await world.create()
    await world.run(agent, { label: 'one-user-turn', calls: [] })
    const titles = world.ctx.sessionTitle
    const first = required(titles.get(agent.session))
    expect(first.source.kind).toBe('fallback')
    expect(agent.session.snapshotEvents().filter((event) => event.type === 'session/title-llm-request')).toMatchObject([
      {
        data: {
          titleProvider: 'session-title-all-prompts-llm',
          route: { provider: 'acp-devin', model: 'mock-model-a' },
        },
      },
    ])
    await expect(titles.refresh(agent.session)).rejects.toThrow(/separate non-ACP provider and model/)
    await world.ctx.settings.replace('locale', { preference: 'zh' })
    await expect(titles.refresh(agent.session)).rejects.toThrow(/辅助模型设置中为会话标题选择原生模型/)
    expect(titles.get(agent.session)).toEqual(first)
    expect(promptCount(world)).toBe(1)
  } finally {
    await world.close()
  }
})

function titleFrame(request: GenerateOptions) {
  expect(request).toMatchObject({ purpose: 'session-title', provider: 'local-title', model: 'a' })
  expect(request.tools ?? []).toEqual([])
  expect(request.messages).toHaveLength(1)
  const message = required(request.messages[0])
  expect(message).toMatchObject({ role: 'user', source: { kind: 'dsh-session-title-llm' } })
  const block = required(message.content[0])
  if (message.content.length !== 1 || block.type !== 'text') throw new Error('Expected one title input')
  return JSON.parse(block.text.slice(block.text.indexOf('\n') + 1))
}

it('routes eligible human text to an explicit local title model and lets a manual title win during refresh', async () => {
  const patch = `- id: optional-session-title-all-prompts
  config:
    targetWords: 5
    targetCjkCharacters: 10
    maxInputBytes: 4096
    maxOutputTokens: 64
    timeoutMs: 60000
- id: auxiliary-model-session-title
  config:
    model: { provider: local-title, model: a }
`
  const world = await launchOptionalToolWorld(['session-titles-bundle'], { extraPatches: [patch] })
  const resume = Promise.withResolvers<void>()
  try {
    const local = new NativePermissionFixture()
    world.ctx.effect(() => world.ctx.llm.registerAdapter(['local-title'], local))
    const agent = await world.create()
    const titles = world.ctx.sessionTitle
    const first = { label: 'first-human-input', calls: [] }
    const second = { label: 'next-human-input', calls: [] }
    const human = (plan: typeof first) => ({ seq: expect.any(Number), text: OPTIONAL_TOOL_PLAN + JSON.stringify(plan) })
    await world.run(agent, first)
    await vi.waitFor(() =>
      expect(titles.get(agent.session)).toMatchObject({
        title: 'NATIVE_DONE',
        source: { kind: 'provider', model: { provider: 'local-title', model: 'a' } },
      }),
    )
    expect(titleFrame(required(local.requests[0]))).toEqual([human(first)])

    // Hold only the next title generation. No artificial delay in the ACP turn.
    const stream = local.stream.bind(local)
    let updating: GenerateOptions | undefined
    vi.spyOn(local, 'stream').mockImplementationOnce(async function* (request) {
      updating = request
      await resume.promise
      yield* stream(request)
    })
    await world.run(agent, second)
    await vi.waitFor(() => expect(updating).toBeDefined())
    expect(titleFrame(required(updating))).toEqual({
      currentTitle: 'NATIVE_DONE',
      messages: [human(first), human(second)],
    })
    titles.rename(agent.session, 'Pinned by owner')
    expect(required(updating).signal?.aborted).toBe(true)
    resume.resolve()
    await world.run(agent, { label: 'user-after-rename', calls: [] })
    expect(titles.get(agent.session)).toMatchObject({ title: 'Pinned by owner', source: { kind: 'user' } })
    expect(agent.session.snapshotEvents().filter((event) => event.type === 'session/title-llm-request')).toHaveLength(2)
    expect(promptCount(world)).toBe(3)
  } finally {
    resume.resolve()
    await world.close()
  }
})

const probe = 'review_receipt_probe'

// Control for the MCP path: a DSH model response carries the native tool/call
// and surface entries which RC.2 requires before consulting the reviewer.
async function* nativeTurn(replied: boolean): AsyncIterable<StreamChunk> {
  if (replied) {
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return
  }
  const block = { type: 'tool-call' as const, id: ToolCallId('review-probe'), name: probe, arguments: '{}' }
  yield { type: 'block-start', index: 0, blockType: 'tool-call' }
  yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
  yield { type: 'block-end', index: 0, block }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

it.each(['primary', 'local-review'])(
  'requires a pending native call and an eligible reviewer (route: %s)',
  async (route) => {
    const localReview = route === 'local-review'
    const extraPatches = localReview
      ? [
          `- id: auxiliary-model-auto-review
  config:
    model: { provider: local-review, model: a }
`,
        ]
      : []
    const world = await launchOptionalToolWorld(['auto-review'], { extraPatches })
    const { ctx } = world
    try {
      const reviewer = new NativePermissionFixture()
      reviewer.response = JSON.stringify({ risk: 'low', decision: 'allow' })
      ctx.effect(() => ctx.llm.registerAdapter(['local-review'], reviewer))
      expect(ctx.permissionPresets.names).toContain('auto')
      const execute = vi.fn(async () => 'fixture only')
      ctx.tools.register({
        name: probe,
        description: 'Return an in-memory receipt.',
        parameters: { type: 'object', properties: {} },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
        execute,
      })
      const mcp = await world.create()
      const native = await world.create()
      const presets = ctx.permissionPresets
      const current = presets.current.bind(presets)
      expect(current(mcp.session)).toBe('workspace-write')
      const denied: string[] = []
      const reviewers: string[] = []
      ctx.on('tools/result', (exec, result) => {
        if (exec.name === probe && result.isError) {
          expect(result.error.info?.code).toBe('AUTO_REVIEW_FAILED')
          denied.push(result.error.message)
        }
      })
      let count = 0
      ctx.on('llm/stream', (request, next) => {
        if (String(request.purpose) === 'auto-review') reviewers.push(request.provider)
        if (request.sessionId === native.id && request.purpose === undefined) return nativeTurn(count++ > 0)
        return next()
      })
      // The real Auto preset writes danger-full-access. Exercise its actual
      // pre-execute hook via a selection read without changing either sandbox.
      const selection = vi
        .spyOn(presets, 'current')
        .mockImplementation((session) =>
          session === mcp.session || session === native.session ? 'auto' : current(session),
        )
      try {
        const result = await world.run(mcp, { label: 'review-direct', calls: [{ name: probe, directMcp: true }] })
        expect(callResult(result, probe).isError).toBe(true)
        expect(denied[0]).toContain('pending root call')
        expect(reviewers).toEqual([])
        expect(execute).not.toHaveBeenCalled()
        native.followup(
          createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the fixture' }] }),
        )
        await native.whenIdle()
        if (localReview) {
          expect(reviewers).toEqual(['local-review'])
          expect(reviewer.requests).toMatchObject([{ purpose: 'auto-review', provider: 'local-review', model: 'a' }])
          expect(reviewer.requests[0]?.tools ?? []).toEqual([])
          expect(denied).toHaveLength(1)
          expect(execute).toHaveBeenCalledOnce()
        } else {
          expect(reviewers).toEqual(['acp-devin'])
          expect(reviewer.requests).toHaveLength(0)
          expect(denied[1]).toContain('manual approval')
          expect(execute).not.toHaveBeenCalled()
        }
        expect(promptCount(world)).toBe(1)
      } finally {
        selection.mockRestore()
      }
      expect(current(mcp.session)).toBe('workspace-write')
      expect(current(native.session)).toBe('workspace-write')
      execute.mockClear()
      const control = await world.run(mcp, { label: 'manual-control', calls: [{ name: probe, directMcp: true }] })
      expect(callResult(control, probe).isError).toBe(false)
      expect(execute).toHaveBeenCalledOnce()
    } finally {
      await world.close()
    }
  },
)
