import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import * as NativeExecutor from '@deepseek-ai/dsh-tool-registry-native'
import * as PtcExecutor from '@deepseek-ai/dsh-tool-registry-ptc'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { PtcRuntime, type PtcRunRequest, type PtcRunResult, type PtcRunSpec } from '@deepseek-ai/dsh-ptc-runtime'
import { installAcpForkTools } from '../../../src/host/composition/fork-tools.ts'

const requireDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const NativeSubagent = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-tool-subagent')).href)

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

class ForkTestPtcRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fake'
  behavior: (request: PtcRunRequest) => Promise<PtcRunResult> = async () => ({ output: [] })
  resolve(request: PtcRunRequest): PtcRunSpec {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 1_000 }
  }
  run(request: PtcRunRequest): Promise<PtcRunResult> {
    return this.behavior(request)
  }
}

async function harness(mode: 'native' | 'ptc' = 'native') {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt, {})
  await ctx.plugin(ToolRuntime, {})
  if (mode === 'native') await ctx.plugin(NativeExecutor)
  if (mode === 'ptc') {
    ctx.provide('workingDirectory', {
      defaultDirectory: process.cwd(),
      get: () => process.cwd(),
      ensure: async () => process.cwd(),
    })
    await ctx.plugin(ForkTestPtcRuntime)
    await ctx.plugin(PtcExecutor, {})
  }
  await ctx.plugin(AgentRegistry)
  const bodies = {
    subagent_fork: vi.fn(async () => 'created'),
    subagent: vi.fn(async () => 'fresh'),
  }
  const register = (name: keyof typeof bodies, owner = ctx) =>
    owner.tools.register(
      defineTool({
        name,
        description: `Delegate using ${name}.`,
        parameters: {
          name: { type: 'string' },
          description: { type: 'string', required: true },
          prompt: { type: 'string', required: true },
          provider: { type: 'string' },
          model: { type: 'string' },
        },
        output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
        execute: bodies[name],
      }),
    )
  const removeFork = register('subagent_fork')
  const removeFresh = register('subagent')
  const mount = () => ctx.plugin((child: Context) => installAcpForkTools(child, (route) => route === 'acp-demo'))
  const agent = async (provider = 'acp-demo') => {
    const session = await createLiveSession(ctx, { id: SessionId(`fork-tools-${Math.random()}`) })
    session.append('request/header', { header: { config: { provider, model: 'test' } }, reason: 'initial' })
    const key = {
      id: session.id,
      session,
      options: { provider, model: 'test' },
      model: { current: () => ({ provider, model: 'test' }) },
      status: 'running',
    } as Agent
    await ctx.plugin(
      Object.assign(
        (inner: Context) => {
          const scope = createScope(inner, key)
          Object.assign(key, { ctx: scope.ctx })
        },
        { inject: ['tools', 'systemPrompt'] },
      ),
    )
    return key
  }
  const completed = (owner: Agent) => {
    owner.session.append('turn/start', { turn: 1 })
    owner.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    owner.session.append('turn/start', { turn: 2 })
  }
  const execute = async (owner: Agent, name: string, args = {}) => {
    const result = await ctx.tools.execute({
      calls: [
        {
          type: 'tool-call',
          id: ToolCallId(`${name}-call`),
          name,
          arguments: JSON.stringify({
            ...(name === 'subagent' || name === 'subagent_fork'
              ? { description: 'Review a fixture', prompt: 'Review this fixture completely.' }
              : {}),
            ...args,
          }),
        },
      ],
      agent: owner,
      signal: new AbortController().signal,
    })
    return result.results[0]!.result
  }

  return { ctx, bodies, register, removeFork, removeFresh, mount, agent, completed, execute }
}

describe('ACP fork tool admission', () => {
  it('rejects an explicit ACP target before the body while fresh delegations remain available', async () => {
    const h = await harness()
    await h.mount()
    const acp = await h.agent()
    h.completed(acp)
    const result = await h.execute(acp, 'subagent_fork', { provider: 'acp-demo', model: 'test' })
    expect(result).toMatchObject({
      isError: true,
      error: { info: { name: 'HarnessError', code: 'ACP_DELEGATED_FORK_UNAVAILABLE' } },
    })
    expect(h.bodies.subagent_fork).not.toHaveBeenCalled()
    expect((await h.execute(acp, 'subagent')).isError).toBe(false)
  })

  it('keeps the complete tool schema in native assembly for routes decided by its own preflight', async () => {
    const h = await harness()
    await h.mount()
    const acp = await h.agent()
    h.completed(acp)
    expect(h.ctx.tools.getAll(acp).map((tool) => tool.name)).toContain('subagent_fork')
    expect(
      (
        await h.ctx.systemPrompt.assemble({ scope: acp, agent: acp, toolStep: ToolStep.capture(h.ctx.tools, acp) })
      ).tools.map((tool) => tool.name),
    ).toContain('subagent_fork')
  })

  it('blocks only explicit ACP forks during the first turn, even before a step or after an earlier step', async () => {
    const h = await harness()
    await h.mount()
    const acp = await h.agent()
    const args = { provider: 'acp-demo', model: 'test' }
    const fork = () => h.execute(acp, 'subagent_fork', args)
    expect((await fork()).isError).toBe(false)
    acp.session.append('turn/start', { turn: 1 })
    expect((await fork()).isError).toBe(true)
    for (const step of [1, 2]) {
      acp.session.append('step/start', { turn: 1, step })
      expect((await fork()).isError).toBe(true)
      acp.session.append('step/end', { turn: 1, step })
    }
    expect(h.bodies.subagent_fork).toHaveBeenCalledOnce()
    expect((await h.execute(acp, 'subagent_fork', { provider: 'deepseek', model: 'native' })).isError).toBe(false)
    expect((await h.execute(acp, 'subagent_fork')).isError).toBe(false)
    expect((await h.execute(acp, 'subagent', args)).isError).toBe(false)
    acp.session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
    expect((await fork()).isError).toBe(false)
  })

  it('applies target checks to scoped definitions while preserving their native route parameters', async () => {
    const h = await harness()
    await h.mount()
    const acp = await h.agent()
    h.register('subagent_fork', acp.ctx)
    h.completed(acp)
    expect((await h.execute(acp, 'subagent_fork', { provider: 'acp-demo', model: 'test' })).isError).toBe(true)
    expect(h.bodies.subagent_fork).not.toHaveBeenCalled()
    expect((await h.execute(acp, 'subagent_fork', { provider: 'deepseek', model: 'native' })).isError).toBe(false)
  })

  it('mounts and removes the execution guard without retaining per-agent schema masks', async () => {
    const h = await harness()
    const acp = await h.agent()
    h.completed(acp)
    const args = { provider: 'acp-demo', model: 'test' }
    const plugin = await h.mount()
    expect((await h.execute(acp, 'subagent_fork', args)).isError).toBe(true)
    await plugin.dispose()
    expect((await h.execute(acp, 'subagent_fork', args)).isError).toBe(false)
    await h.mount()
    expect((await h.execute(acp, 'subagent_fork', args)).isError).toBe(true)
  })

  it('retains target admission when inherited and scoped definitions are replaced', async () => {
    const h = await harness()
    await h.mount()
    const acp = await h.agent()
    h.completed(acp)
    h.removeFork()
    h.register('subagent_fork')
    expect(h.ctx.tools.getAll(acp).map((tool) => tool.name)).toContain('subagent_fork')
    const removeScoped = h.register('subagent_fork', acp.ctx)
    expect((await h.execute(acp, 'subagent_fork', { provider: 'acp-demo', model: 'test' })).isError).toBe(true)
    removeScoped()
    expect((await h.execute(acp, 'subagent_fork', { provider: 'deepseek', model: 'native' })).isError).toBe(false)
  })

  it('preserves the PTC SDK and checks the explicit target through real nested dispatch', async () => {
    const h = await harness('ptc')
    await h.mount()
    const acp = await h.agent()
    h.completed(acp)
    const assembly = await h.ctx.systemPrompt.assemble({
      scope: acp,
      agent: acp,
      toolStep: ToolStep.capture(h.ctx.tools, acp),
    })
    const sdk = assembly.sections.find((section) => section.name === 'tools:sdk')?.text
    expect(sdk).toContain('subagent_fork')
    const runtime = h.ctx.ptcRuntime as ForkTestPtcRuntime
    runtime.behavior = async (request) => {
      await expect(
        request.bindings[0]!.functions.subagent_fork!({
          description: 'Review a fixture',
          prompt: 'Review the fixture.',
          provider: 'acp-demo',
          model: 'test',
        }),
      ).rejects.toThrow('ACP_DELEGATED_FORK_UNAVAILABLE')
      expect(h.bodies.subagent_fork).not.toHaveBeenCalled()
      await expect(
        request.bindings[0]!.functions.subagent_fork!({
          description: 'Review a fixture',
          prompt: 'Review the fixture.',
          provider: 'deepseek',
          model: 'native',
        }),
      ).resolves.toBe('created')
      return { output: [{ type: 'text', text: 'checked' }] }
    }
    const result = await h.execute(acp, 'run_code', {
      code: 'await tools.subagent_fork({ provider: "deepseek", model: "native" })',
      description: 'Check fork target admission',
    })
    expect(result.isError).toBe(false)
    expect(result.value).toEqual({ logs: ['checked'] })
    expect(h.bodies.subagent_fork).toHaveBeenCalledOnce()
  })
})

describe('fork target route admission', () => {
  it.each(['deepseek', 'acp-thirdparty'])(
    'keeps the native child route %s executable from an ACP parent',
    async (provider) => {
      const h = await harness()
      await h.mount()
      const acp = await h.agent()
      h.completed(acp)
      expect(h.ctx.tools.getAll(acp).map((tool) => tool.name)).toContain('subagent_fork')
      expect((await h.execute(acp, 'subagent_fork', { provider, model: 'native' })).isError).toBe(false)
      expect(h.bodies.subagent_fork).toHaveBeenCalledOnce()
    },
  )

  it('does not infer a configured child route from its ACP parent when arguments omit provider', async () => {
    const h = await harness()
    await h.mount()
    const acp = await h.agent()
    h.completed(acp)
    h.bodies.subagent_fork.mockResolvedValue('configured native route')
    const result = await h.execute(acp, 'subagent_fork')
    expect(result).toMatchObject({ isError: false, value: 'configured native route' })
  })

  it('rejects an explicit ACP child route from a native active parent with a completed prefix', async () => {
    const h = await harness()
    await h.mount()
    h.ctx.provide('settings', { describe: () => [{ ns: 'locale', value: { preference: 'zh-CN' } }] } as never)
    const native = await h.agent('deepseek')
    h.completed(native)
    const result = await h.execute(native, 'subagent_fork', { provider: 'acp-demo', model: 'test' })
    expect(result.isError).toBe(true)
    expect(JSON.stringify(result)).toContain('创建独立子任务')
    expect(h.bodies.subagent_fork).not.toHaveBeenCalled()
  })

  it('preserves fresh and fork provider separation through the published native tool', async () => {
    const h = await harness()
    h.removeFresh()
    h.removeFork()
    const providers = new Map(
      ['spawn', 'fork'].map((name) => [
        name,
        {
          name,
          inheritsParentContext: name === 'fork',
          capabilities: { agentOptions: true, depthLimit: true },
          prepareContinuable: async () => ({}),
        },
      ]),
    )
    const startActivation = vi.fn(async () => ({ name: 'reviewer' }))
    h.ctx.provide('subagents', {
      getProvider: (name: string) => providers.get(name),
      resolveMaxDepth: () => undefined,
      startActivation,
    } as never)
    h.ctx.provide('llm', { resolveCallConfig: vi.fn(async (config: unknown) => config) } as never)
    await h.ctx.plugin(NativeSubagent, { provider: 'spawn', toolName: 'subagent', modelSelection: true })
    await h.ctx.plugin(NativeSubagent, { provider: 'fork', toolName: 'subagent_fork', modelSelection: true })
    await h.mount()
    const acp = await h.agent()
    acp.session.append('turn/start', { turn: 1 })
    acp.session.append('step/start', { turn: 1, step: 1 })
    const args = { name: 'reviewer', provider: 'acp-demo', model: 'test' }
    const fresh = h.ctx.tools.get('subagent', acp)!
    expect(fresh.parameters.properties).toHaveProperty('name')
    expect(fresh.parameters.properties).not.toHaveProperty('context')
    expect((await h.execute(acp, 'subagent', args)).isError).toBe(false)
    expect(startActivation).toHaveBeenLastCalledWith(
      expect.objectContaining({
        provider: 'spawn',
        name: 'reviewer',
        parent: acp,
        agentOptions: expect.objectContaining({ provider: 'acp-demo', model: 'test' }),
      }),
    )
    expect((await h.execute(acp, 'subagent_fork', args)).isError).toBe(true)
    expect(startActivation).toHaveBeenCalledOnce()
    // Omitted child routing remains the native fork tool's preflight responsibility.
    expect((await h.execute(acp, 'subagent_fork', { name: 'fork-reviewer' })).isError).toBe(false)
    expect(startActivation).toHaveBeenLastCalledWith(
      expect.objectContaining({ provider: 'fork', name: 'fork-reviewer' }),
    )
  })
})
