import { connectFreshWorkspace, connectFreshWorkspaceZh } from '#host-support'
import { launchBrowser, type TestBrowser } from './browser.ts'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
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
  const path = join(world.workspaceCwd, 'optional-agent.log')
  if (!existsSync(path)) return 0
  const wire = readFileSync(path, 'utf8')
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
const direct = { name: probe, arguments: {} }
const program = {
  name: 'run_code',
  arguments: {
    description: 'Check both fixture receipts',
    code: `inspect(await tools.${probe}({}))\ninspect(await tools.${probe}({}))`,
  },
}

async function* toolResponse(
  calls: readonly { name: string; arguments: object }[],
): AsyncIterableIterator<StreamChunk> {
  for (const [index, call] of calls.entries()) {
    const block = {
      type: 'tool-call' as const,
      id: ToolCallId(`${call.name}-${index}`),
      name: call.name,
      arguments: JSON.stringify(call.arguments),
    }
    yield { type: 'block-start', index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index, id: block.id, name: block.name, argumentsDelta: block.arguments }
    yield { type: 'block-end', index, block }
  }
  yield { type: 'finish', reason: { kind: 'tool-calls' } }
}

const localReview = `- id: auxiliary-model-auto-review
  config:
    model: { provider: local-review, model: a }
`

async function autoWorld(sessionMode: 'standard' | 'ptc', primary = false) {
  const world = await launchOptionalToolWorld(['auto-review'], {
    sessionMode,
    extraPatches: primary ? [] : [localReview],
  })
  const { ctx } = world
  try {
    const agent = await world.create()
    const reviewer = new NativePermissionFixture()
    ctx.effect(() => ctx.llm.registerAdapter(['local-review'], reviewer))
    const execute = vi.fn(async () => 'fixture only')
    ctx.tools.register({
      name: probe,
      description: 'Return an in-memory receipt.',
      parameters: { type: 'object', properties: {} },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
      execute,
    })
    const failures: { code: unknown; message: string }[] = []
    ctx.on('tools/result', (exec, result) => {
      if (exec.agent === agent && result.isError)
        failures.push({ code: result.error.info?.code, message: result.error.message })
    })
    const prompts: (string | undefined)[] = []
    ctx.on(
      'approval/request',
      async (request) => {
        prompts.push(request.reason)
        return 'rejected'
      },
      { prepend: true },
    )
    const routes: string[] = []
    ctx.on('llm/stream', (request, next) => {
      if (request.purpose === 'auto-review') routes.push(request.provider)
      return next()
    })
    // Run the Host's real pre-execute hook, keeping the sandbox at workspace-write.
    const presets = ctx.permissionPresets
    const current = presets.current.bind(presets)
    expect(presets.names).toContain('auto')
    expect(current(agent.session)).toBe('workspace-write')
    const selection = vi
      .spyOn(presets, 'current')
      .mockImplementation((session) => (session === agent.session ? 'auto' : current(session)))
    return {
      ...world,
      agent,
      reviewer,
      execute,
      failures,
      prompts,
      routes,
      selection,
      async close() {
        selection.mockRestore()
        await world.close()
      },
    }
  } catch (error) {
    await world.close()
    throw error
  }
}

it.each(['standard', 'ptc'] as const)(
  'explains an unlinked MCP call once and never dispatches it in Auto (%s)',
  async (mode) => {
    const world = await autoWorld(mode)
    let browser: TestBrowser | undefined
    try {
      const { agent, ctx } = world
      const zh = mode === 'ptc'
      await ctx.settings.replace('locale', { preference: zh ? 'zh' : 'en' })
      const sourceTitle = zh ? '核对发布清单' : 'Review the release checklist'
      ctx.sessionTitle.rename(agent.session, sourceTitle)
      browser = await launchBrowser({ headless: true })
      const page = await browser.newPage({
        viewport: { width: zh ? 390 : 1366, height: 860 },
        locale: zh ? 'zh-CN' : 'en-US',
      })
      await page.goto(world.authenticatedUrl)
      if (zh) await connectFreshWorkspaceZh(page, world.workspaceCwd, '.')
      else await connectFreshWorkspace(page, world.workspaceCwd, '.')
      const notices: { id: string; message: string }[] = []
      ctx.on('api-session/error', (id, message) => notices.push({ id, message }))
      const tool = mode === 'standard' ? direct : program
      const request = { ...tool, directMcp: true }
      const records = await world.run(agent, { label: 'review-bridge', calls: [request, request] })
      const results = records.filter((record) => record.kind === 'call')
      expect(results).toHaveLength(2)
      expect(world.failures).toMatchObject([{ code: 'AUTO_REVIEW_FAILED' }, { code: 'AUTO_REVIEW_FAILED' }])
      expect(notices).toEqual([{ id: agent.id, message: expect.stringContaining('[AUTO_REVIEW_FAILED]') }])
      const notice = required(notices[0]).message
      const summary = zh ? '操作未执行' : 'Nothing ran'
      expect(notice).toContain(summary)
      const toast = page.getByRole('alert').filter({ hasText: summary })
      await toast.waitFor({ state: 'visible', timeout: 6000 })
      expect(await toast.innerText()).toContain(sourceTitle)
      expect(await toast.innerText()).not.toContain('[AUTO_REVIEW_FAILED]')
      await expect
        .poll(() =>
          toast.evaluate((el) => {
            const rect = el.getBoundingClientRect()
            return Number(getComputedStyle(el).opacity) > 0.95 && rect.left >= 0 && rect.right <= window.innerWidth
          }),
        )
        .toBe(true)
      const evidence = process.env.DSH_E2E_EVIDENCE_DIR
      if (evidence) {
        mkdirSync(evidence, { recursive: true })
        await page.screenshot({ path: join(evidence, 'auto-review-' + mode + '.png') })
      }
      for (const [index, record] of results.entries()) {
        const failed = callResult([record], tool.name)
        expect(failed.isError).toBe(true)
        expect(failed.text).toContain(required(world.failures[index]).message)
        expect(failed.text).toContain(notice)
      }
      expect(world.routes).toEqual([])
      expect(world.prompts).toEqual([])
      expect(world.execute).not.toHaveBeenCalled()
      expect(promptCount(world)).toBe(1)

      world.selection.mockRestore()
      expect(ctx.permissionPresets.current(agent.session)).toBe('workspace-write')
      const control = await world.run(agent, { label: 'manual-control', calls: [request] })
      expect(callResult(control, tool.name).isError).toBe(false)
      expect(world.execute).toHaveBeenCalledTimes(mode === 'standard' ? 1 : 2)
      expect(notices).toHaveLength(1)
    } finally {
      await browser?.close()
      await world.close()
    }
  },
)

it.each([
  ['standard', 'primary'],
  ['standard', 'allow'],
  ['standard', 'deny'],
  ['standard', 'invalid'],
  ['ptc', 'allow'],
  ['ptc', 'deny'],
] as const)('reviews the whole native %s response before executing its tools (%s)', async (mode, decision) => {
  const world = await autoWorld(mode, decision === 'primary')
  try {
    const { agent, ctx, reviewer } = world
    const calls = mode === 'ptc' ? [program] : [direct, direct]
    let started = false
    ctx.on('llm/stream', (request, next) => {
      if (request.sessionId !== agent.id || request.purpose !== undefined) return next()
      if (started) return new NativePermissionFixture().stream(request)
      started = true
      return toolResponse(calls)
    })
    if (decision === 'invalid') {
      // A text-only approval from the previous protocol cannot authorize any action.
      reviewer.response = JSON.stringify({ risk: 'low', decision: 'allow' })
    } else if (decision !== 'primary') {
      const verdicts = calls.map((_, index) =>
        index === 0 && decision === 'deny'
          ? { index: 1, risk: 'high', userApproval: 'forbidden', outcome: 'deny', rationale: 'Fixture rejected.' }
          : { index: index + 1, risk: 'low', userApproval: 'direct', outcome: 'allow' },
      )
      vi.spyOn(reviewer, 'stream').mockImplementation(async function* (request) {
        reviewer.requests.push(request)
        yield* toolResponse([{ name: 'verdict', arguments: { verdicts } }])
      })
    }

    agent.followup(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check both receipts' }] }),
    )
    await agent.whenIdle()
    expect(started).toBe(true)
    expect(promptCount(world)).toBe(0)
    const attempts = decision === 'invalid' ? 2 : 1
    expect(world.routes).toEqual(Array(attempts).fill(decision === 'primary' ? 'acp-devin' : 'local-review'))
    expect(reviewer.requests).toHaveLength(decision === 'primary' ? 0 : attempts)
    for (const request of reviewer.requests)
      expect(request).toMatchObject({ purpose: 'auto-review', model: 'a', tools: [{ name: 'verdict' }] })
    expect(world.execute).toHaveBeenCalledTimes(decision === 'allow' ? 2 : 0)
    const codes = world.failures.map((error) => error.code)
    if (decision === 'primary' || decision === 'invalid') {
      expect(world.prompts).toHaveLength(1)
      if (decision === 'primary') expect(world.prompts[0]).toContain('manual approval')
      expect(codes).toEqual(['AUTO_REVIEW_USER_REJECTED', 'AUTO_REVIEW_USER_REJECTED'])
    } else {
      expect(world.prompts).toEqual([])
      const expected = mode === 'ptc' ? ['AUTO_REVIEW_DENIED'] : ['AUTO_REVIEW_DENIED', 'AUTO_REVIEW_STOPPED']
      expect(codes).toEqual(decision === 'deny' ? expected : [])
    }
  } finally {
    await world.close()
  }
})
