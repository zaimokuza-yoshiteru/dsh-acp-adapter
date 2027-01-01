import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { fileURLToPath } from 'node:url'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { ApprovalReviewScope } from '../../../src/host/approval-review/scope.ts'
import { reviewPrompt } from '../../../src/host/approval-review/decision.ts'
import type { ApprovalReviewRequest } from '../../../src/host/approval-review/backend.ts'
import { supportsLocalApprovalReview } from '../../../src/contract/approval-review.ts'
import { createAcpNativePermissionHandler } from '../../../src/domain/policy/permissions.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context, type Fiber } from '@deepseek-ai/cordis'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import LlmRuntime, { createUserMessage, LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolsService, { defineTool, ToolBatchExecutionError } from '@deepseek-ai/dsh-tools'
import { AgentToolRegistry, type ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import * as NativeRoot from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import SandboxPolicyService from '@deepseek-ai/dsh-sandbox-policy'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import type { PtcRunRequest } from '@deepseek-ai/dsh-ptc-runtime'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createDshToolBridge, createDshToolBridgeKey } from '../../../src/host/tools/bridge.ts'
import { installStepToolAdmissions } from '../../../src/host/tools/step-tool-admissions.ts'
import type { AcpMcpLease } from '../../../src/runtime/session/mcp-lease.ts'
import type { CreateElicitationRequest } from '@agentclientprotocol/sdk'

const cleanups: Array<() => unknown | Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close()
})

class BindingProbeRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fake'
  readonly visible: string[][] = []
  resolve(request: PtcRunRequest) {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 120_000 }
  }
  async run(request: PtcRunRequest) {
    const functions = request.bindings[0]!.functions
    this.visible.push(Object.keys(functions))
    const value = functions.conditional === undefined ? 'not admitted' : await functions.conditional({})
    return { output: [], value }
  }
}

// Observe the Host's actual PTC admission without launching a privileged subprocess.
class RetainedBindingProbe extends BindingProbeRuntime {
  override get retainsState() {
    return true
  }
  override get sandboxMode() {
    return 'read-only' as const
  }
  readonly calls: { owner: object | undefined; mode: string | undefined }[] = []
  override release = vi.fn(async (_owner: object) => {})
  override async run(request: PtcRunRequest) {
    this.calls.push({ owner: request.stateOwner, mode: request.sandboxPolicy?.mode })
    return super.run(request)
  }
}

class BridgeAdapter extends LlmAdapter {
  run?: (options: GenerateOptions) => Promise<void>
  failure: unknown
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model }
  }
  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    try {
      await this.run?.(options)
    } catch (error) {
      this.failure = error
      throw error
    }
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text: 'done' }
    yield { type: 'block-end', index: 0, block: { type: 'text', text: 'done' } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function fixture(mode: 'native' | 'ptc' | 'retained' = 'native') {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.use(LlmRuntime)
  await ctx.use(SessionStore)
  await ctx.use(MemorySessionDataService)
  await ctx.use(SessionProjectionRegistry)
  await ctx.use(SystemPrompt, {})
  const toolsFiber = ctx.use(ToolsService)
  await toolsFiber
  await ctx.use(AgentRegistry)
  await ctx.use(AgentLoop)
  ctx.provide('workingDirectory', { get: () => process.cwd(), ensure: async () => process.cwd() } as never)
  if (mode === 'ptc') await ctx.use(BindingProbeRuntime)
  if (mode === 'retained') {
    await ctx.use(SandboxPolicyService, { mode: 'read-only' })
    await ctx.use(ApprovalService, { policy: 'ask' })
    await ctx.use(RetainedBindingProbe)
  }
  const ptc = mode === 'native' ? undefined : new PtcToolRegistry(ctx, { name: 'run_code' })
  const removeRoot = ptc ? ptc.mountRoot() : ctx.tools.setRoot(new NativeRoot.NativeToolRegistry())
  const readAdmission = installStepToolAdmissions(ctx)
  const key = createDshToolBridgeKey(readAdmission)
  const registry = new AgentToolRegistry()
  ctx.tools.include(registry)
  const execute = vi.fn(async () => 'ran')
  registry.register(
    defineTool({
      name: 'conditional',
      description: 'Conditional fixture tool.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute,
    }),
  )
  registry.register(
    defineTool({
      name: 'never',
      description: 'Never admitted.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: async () => {
        throw new Error('unadmitted tool executed')
      },
    }),
  )
  const adapter = new BridgeAdapter()
  ctx.llm.registerAdapter(['bridge-step'], adapter)
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(`step-${mode}`),
    agentOptions: { provider: 'bridge-step', model: 'fixture' },
  })
  registry.set(agent, ['conditional'])
  const connect = async (options: GenerateOptions, wireProfile?: string) => {
    const lease = await createDshToolBridge(
      ctx,
      agent.id,
      { mcpCapabilities: { http: true } },
      wireProfile,
      options.tools,
      readAdmission,
    )
    if (lease === undefined) throw new Error('Expected an admitted MCP directory')
    cleanups.push(() => lease.close())
    const server = lease.servers[0]!
    if (!('url' in server)) throw new Error('Expected HTTP MCP')
    const client = new Client({ name: 'step-admission', version: '1' })
    cleanups.push(() => client.close())
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
    return { lease, client }
  }
  const send = async () => {
    agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'run' }] }))
    await agent.whenIdle()
    if (adapter.failure !== undefined) throw adapter.failure
  }
  return {
    ctx,
    toolsFiber,
    ptc,
    removeRoot,
    agent,
    adapter,
    connect,
    send,
    readAdmission,
    key,
    execute,
    disable: () => {
      registry.set(agent, [])
    },
  }
}

describe('Host admission reaches the MCP executor', () => {
  it.skipIf(!supportsLocalApprovalReview(process.platform))(
    'answers the verified Devin bridge permission once and enforces the Host guard on the ensuing MCP call',
    async () => {
      const f = await fixture()
      const body = vi.fn(async () => 'Synthetic ticket title')
      f.ctx.tools.register(
        defineTool({
          name: 'ticket_title',
          description: 'Read one ticket title.',
          parameters: { issueKey: { type: 'string', required: true } },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          execute: body,
        }),
      )
      const guard = vi.fn(() => 'Session policy denies this ticket')
      f.ctx.tools.guard(guard)
      const task = 'Read the title of ticket DEMO-1'
      const input = { task: () => task }
      const review = vi.fn(async (request: ApprovalReviewRequest) => {
        expect(reviewPrompt(request.task, request.toolCall, 'en')).toContain('DEMO-1')
        return {
          risk: 'not_high' as const,
          authorization: 'within_scope' as const,
          reason: 'Read a single ticket title.',
        }
      })
      const profile = { name: 'Devin', command: 'devin', args: ['acp'], env: {} }
      const scope = new ApprovalReviewScope('devin', () => ({ review, dispose: async () => {} }), vi.fn())
      scope.configure(profile, 'swe-2-high')
      cleanups.push(() => scope.close())
      const inspect = vi.fn(async () => {})
      const ask = vi.fn(async () => ({ answers: [] }))
      const append = vi.fn(async (_record: { data: { phase: string } }) => {})
      const received: unknown[] = []
      const { seam } = await sharedTestSubprocess()
      const argv = [process.execPath, fileURLToPath(new URL('../../fixtures/devin-bridge-review.mjs', import.meta.url))]
      f.adapter.run = async (options) => {
        const runtime = new AcpSessionRuntime({
          profileId: 'devin',
          config: profile,
          subprocess: seam,
          cwd: process.cwd(),
          prepareLaunch: async () => ({ argv, env: {}, spawnPlan: { argv, env: {} } }),
          createMcpLease: (capabilities) =>
            createDshToolBridge(f.ctx, f.agent.id, capabilities, 'devin', options.tools, f.readAdmission),
          onPermissionCheck: inspect,
          onPermissionRequest: async (params, signal, _onDenial, context) => {
            if (!signal || !context) throw new Error('Missing active permission review context')
            return scope.handle(profile, context, 'en', signal, (settings, lifetime) =>
              createAcpNativePermissionHandler({
                ...settings,
                permissionProfile: 'devin',
                getAgent: () => (context.current() ? f.agent : undefined),
                audit: { append },
                permissionQuestions: { ask },
              })(params, lifetime),
            )
          },
        })
        try {
          await runtime.prompt(
            [{ type: 'text', text: task }],
            ({ update }) => {
              if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text')
                received.push(JSON.parse(update.content.text))
            },
            options.signal,
            undefined,
            undefined,
            undefined,
            { reviewInput: () => input },
          )
        } finally {
          await runtime.close()
        }
      }
      await f.send()
      expect(inspect).toHaveBeenCalledWith(
        expect.objectContaining({
          reason: 'approval-required',
          identitySource: 'devin-meta',
          verifiedToolName: 'ticket_title',
        }),
        expect.anything(),
      )
      expect(review).toHaveBeenCalledTimes(1)
      expect(ask).not.toHaveBeenCalled()
      expect(append.mock.calls.map(([record]) => record.data.phase)).toEqual([
        'asked',
        'ai-review-started',
        'ai-review-result',
        'decided',
      ])
      expect(append.mock.lastCall?.[0].data).toMatchObject({
        decisionVia: 'devin-ai',
        selectedOptionKind: 'allow_once',
        optionId: 'this-call',
      })
      expect(received).toMatchObject([
        {
          permission: { outcome: 'selected', optionId: 'this-call' },
          call: {
            isError: true,
            content: [{ type: 'text', text: expect.stringContaining('Session policy denies this ticket') }],
          },
        },
      ])
      expect(guard).toHaveBeenCalledOnce()
      expect(body).not.toHaveBeenCalled()
    },
  )

  it.each(['native', 'ptc'] as const)(
    'borrows the exact %s step admission without repeating conditions or restarting a stable directory',
    async (mode) => {
      const f = await fixture(mode)
      const prepared: ToolStep[] = []
      f.ctx.on('system-prompt/assemble', async (_assembly, context, next) => {
        if (context.toolStep !== undefined) prepared.push(context.toolStep)
        return next()
      })
      const executedSets: Array<ToolStep | undefined> = []
      f.ctx.on('tools/pre-execute', async (exec, next) => {
        executedSets.push(exec.toolStep)
        return next()
      })
      let connection: Awaited<ReturnType<typeof f.connect>> | undefined
      let directoryKey: unknown
      let calls = 0
      f.adapter.run = async (options) => {
        calls++
        const admission = f.readAdmission(f.agent)!
        expect(admission.isActive()).toBe(true)
        expect(admission.toolStep).toBe(prepared.at(-1))
        if (connection === undefined) {
          connection = await f.connect(options)
          directoryKey = f.key(f.ctx, f.agent.id, options.tools)
        }
        const { lease, client } = connection
        if (calls === 1 || mode === 'ptc') {
          lease.beginPrompt(options.signal!)
          expect((await client.listTools()).tools.map(({ name }) => name)).toEqual([
            mode === 'ptc' ? 'run_code' : 'conditional',
          ])
          const result = await client.callTool({
            name: mode === 'ptc' ? 'run_code' : 'conditional',
            arguments:
              mode === 'ptc' ? { code: 'probe admitted bindings', description: 'Probe admitted bindings' } : {},
          })
          expect(result.isError, JSON.stringify(result)).not.toBe(true)
          lease.endPrompt({ stopReason: 'end_turn' })
          await lease.drainPrompt?.()
        } else {
          expect(options.tools ?? []).toEqual([])
          expect(f.key(f.ctx, f.agent.id, options.tools)).toBeUndefined()
          lease.beginPrompt(options.signal!)
          // The step no longer admits this tool: the call is refused without reaching the executor.
          expect(await client.callTool({ name: 'conditional', arguments: {} })).toMatchObject({
            isError: true,
            content: [{ type: 'text', text: 'ACP_TEAM_TOOL_UNAVAILABLE' }],
          })
          lease.endPrompt()
          await lease.drainPrompt?.()
        }
        if (mode === 'ptc') expect(f.key(f.ctx, f.agent.id, options.tools)).toBe(directoryKey)
      }
      await f.send()
      expect(calls).toBe(1)
      expect(f.readAdmission(f.agent)?.isActive()).toBe(false)
      expect(f.execute).toHaveBeenCalledOnce()
      f.disable()
      await f.send()
      expect(calls).toBe(2)
      expect(f.execute).toHaveBeenCalledOnce()
      expect(executedSets.every((set) => prepared.includes(set!))).toBe(true)
      if (mode === 'ptc') expect((f.ctx.ptcRuntime as BindingProbeRuntime).visible).toEqual([['conditional'], []])
    },
  )

  it('does not revive a pending approval when native allow narrows, empties and reopens in one Host step', async () => {
    const f = await fixture()
    f.ctx.tools.register(
      defineTool({
        name: 'read',
        description: 'Read a fixture.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => 'read',
      }),
    )
    let body: AbortSignal | undefined
    f.ctx.on('tools/pre-execute', async (exec, next) => {
      body = exec.signal
      return next()
    })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    f.execute.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return 'settled'
    })
    f.adapter.run = async (options) => {
      const { client, lease } = await f.connect(options)
      lease.beginPrompt(options.signal!)
      const permission = {
        sessionId: 'remote',
        toolCall: { toolCallId: 'pending', name: `mcp__${lease.servers[0]!.name}__conditional` },
        options: [{ optionId: 'once', kind: 'allow_once' as const, name: 'Once' }],
      }
      expect((await lease.inspectPermission?.(permission))?.reason).toBe('approval-required')
      const signal = lease.permissionSignal?.(permission)
      expect(signal?.aborted).toBe(false)
      expect(lease.validatePermissionDecision?.(permission)).toBe(true)
      const accepted = client.callTool({ name: 'conditional', arguments: {} })
      await entered.promise
      try {
        expect(body?.aborted).toBe(false)
        f.removeRoot()
        const restricted = f.ctx.use(NativeRoot, { allow: ['read'] })
        await restricted
        const narrowed = await f.connect(options)
        narrowed.lease.beginPrompt(options.signal!)
        expect((await narrowed.client.listTools()).tools.map(({ name }) => name)).toEqual(['read'])
        expect(signal?.aborted).toBe(true)
        expect(body?.aborted).toBe(true)
        expect(lease.validatePermissionDecision?.(permission)).toBe(false)
        narrowed.lease.endPrompt()
        await narrowed.lease.drainPrompt?.()
        await restricted.dispose()
        const empty = f.ctx.use(NativeRoot, { allow: [] })
        await empty
        expect(f.key(f.ctx, f.agent.id, options.tools)).toBeUndefined()
        await empty.dispose()
        await f.ctx.use(NativeRoot)
      } finally {
        release.resolve()
      }
      expect((await accepted).isError).toBe(true)
      expect(lease.validatePermissionDecision?.(permission)).toBe(false)
      expect(lease.needsRefresh?.()).toBe(true)
      expect((await client.callTool({ name: 'conditional', arguments: {} })).isError).toBe(true)
      expect(f.execute).toHaveBeenCalledOnce()
      lease.endPrompt()
      await lease.drainPrompt?.()
      const reopened = await f.connect(options)
      reopened.lease.beginPrompt(options.signal!)
      expect((await reopened.client.listTools()).tools.map(({ name }) => name).sort()).toEqual(['conditional', 'read'])
      reopened.lease.endPrompt()
      await reopened.lease.drainPrompt?.()
    }
    await f.send()
  })

  it('keeps PTC ownership with the live DSH Agent across provider selection, reset and a one-off grant', async () => {
    const f = await fixture('retained')
    f.ctx.llm.registerAdapter(['second-fixture'], f.adapter)
    const runtime = f.ctx.ptcRuntime as RetainedBindingProbe
    const approval = vi.fn(async () => 'allowed-once' as const)
    f.ctx.on('approval/request', approval)
    const providers: string[] = []
    f.adapter.run = async (options) => {
      providers.push(f.agent.model.current()!.provider)
      const { client, lease } = await f.connect(options)
      lease.beginPrompt(options.signal!)
      const run = (extra = {}) =>
        client.callTool({
          name: 'run_code',
          arguments: { code: 'await tools.conditional({})', description: 'Probe', ...extra },
        })
      expect((await run()).isError).not.toBe(true)
      if (providers.length === 2) {
        expect(runtime.release).not.toHaveBeenCalled()
        await f.ptc!.reset(f.agent)
        expect(runtime.release).toHaveBeenCalledWith(f.agent)
        expect(
          (await run({ sandbox_permissions: 'workspace-write', justification: 'Test fixture only' })).isError,
        ).not.toBe(true)
        expect((await run()).isError).not.toBe(true)
      }
      lease.endPrompt({ stopReason: 'end_turn' })
      await lease.drainPrompt?.()
    }
    await f.send()
    f.agent.model.select({ provider: 'second-fixture', model: 'fixture' })
    await f.send()
    expect(providers).toEqual(['bridge-step', 'second-fixture'])
    expect(approval).toHaveBeenCalledOnce()
    expect(runtime.calls.map(({ owner, mode }) => [owner === f.agent, mode])).toEqual([
      [true, 'read-only'],
      [true, 'read-only'],
      [false, 'workspace-write'],
      [true, 'read-only'],
    ])
    expect(runtime.calls[2]?.owner).toBeUndefined()
    expect(f.execute).toHaveBeenCalledTimes(4)
  })

  it('withdraws the old run_code entry and admits its replacement only in the next Host step', async () => {
    const f = await fixture('ptc')
    let oldKey: unknown
    let calls = 0
    f.adapter.run = async (options) => {
      const key = f.key(f.ctx, f.agent.id, options.tools)
      const { client, lease } = await f.connect(options)
      lease.beginPrompt(options.signal!)
      if (calls++ === 0) {
        oldKey = key
        f.removeRoot()
        expect(f.key(f.ctx, f.agent.id, options.tools)).toBeUndefined()
        new PtcToolRegistry(f.ctx, { name: 'run_code' }).mountRoot()
        expect(f.key(f.ctx, f.agent.id, options.tools)).toBeUndefined()
        expect((await client.listTools()).tools).toEqual([])
        expect(
          (await client.callTool({ name: 'run_code', arguments: { code: 'inspect(1)', description: 'Check' } }))
            .isError,
        ).toBe(true)
      } else {
        expect(key).toBeDefined()
        expect(key).not.toBe(oldKey)
        expect(
          (await client.callTool({ name: 'run_code', arguments: { code: 'inspect(1)', description: 'Check' } }))
            .isError,
        ).not.toBe(true)
      }
      lease.endPrompt({ stopReason: 'end_turn' })
      await lease.drainPrompt?.()
    }
    await f.send()
    await f.send()
    expect(f.execute).toHaveBeenCalledOnce()
  })

  it('lets an accepted program settle on its original root after unloading PTC', async () => {
    const f = await fixture('ptc')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    f.execute.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return 'settled'
    })
    f.adapter.run = async (options) => {
      const { client, lease } = await f.connect(options)
      lease.beginPrompt(options.signal!)
      const accepted = client.callTool({ name: 'run_code', arguments: { code: 'inspect(1)', description: 'Check' } })
      await entered.promise
      f.removeRoot()
      await Promise.resolve()
      release.resolve()
      expect((await accepted).isError).not.toBe(true)
      expect((await client.listTools()).tools).toEqual([])
      lease.endPrompt({ stopReason: 'end_turn' })
      await lease.drainPrompt?.()
    }
    await f.send()
  })

  it('drains accepted native work before closing its capability', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    f.execute.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return 'settled'
    })
    let lease: AcpMcpLease | undefined
    f.adapter.run = async (options) => {
      const connection = await f.connect(options)
      lease = connection.lease
      lease.beginPrompt(options.signal!)
      const accepted = connection.client.callTool({ name: 'conditional', arguments: {} })
      await entered.promise
      const closing = lease.close()
      let closed = false
      void closing.then(() => {
        closed = true
      })
      await Promise.resolve()
      expect(closed).toBe(false)
      release.resolve()
      await accepted
      await closing
      expect(f.execute).toHaveBeenCalledOnce()
    }
    await f.send()
    expect(lease?.signal.aborted).toBe(true)
  })

  it('rebinds calls and approval fences when one ACP prompt spans Host steps, retaining its idle directory', async () => {
    const f = await fixture()
    const remotePrompt = new AbortController()
    let connection: Awaited<ReturnType<typeof f.connect>> | undefined
    let priorPermission: Parameters<NonNullable<AcpMcpLease['inspectPermission']>>[0] | undefined
    const sets: Array<ToolStep | undefined> = []
    f.ctx.on('tools/pre-execute', async (exec, next) => {
      sets.push(exec.toolStep)
      return next()
    })
    let segments = 0
    f.adapter.run = async (options) => {
      segments++
      if (connection === undefined) {
        connection = await f.connect(options)
        connection.lease.beginPrompt(remotePrompt.signal)
      } else {
        expect(connection.lease.validatePermissionDecision?.(priorPermission!)).toBe(false)
      }
      const { lease, client } = connection
      const permission = {
        sessionId: 'remote',
        toolCall: { toolCallId: `permission-${segments}`, name: `mcp__${lease.servers[0]!.name}__conditional` },
        options: [{ optionId: 'once', kind: 'allow_once' as const, name: 'Once' }],
      }
      expect((await lease.inspectPermission?.(permission))?.reason).toBe('approval-required')
      expect(lease.validatePermissionDecision?.(permission)).toBe(true)
      priorPermission = permission
      expect((await client.callTool({ name: 'conditional', arguments: {} })).isError).not.toBe(true)
      if (segments === 2) {
        lease.endPrompt({ stopReason: 'end_turn' })
        await lease.drainPrompt?.()
      }
    }
    await f.send()
    const idle = connection!
    expect(idle.lease.validatePermissionDecision?.(priorPermission!)).toBe(false)
    const unregister = f.ctx.tools.register(
      defineTool({
        name: 'unrelated',
        description: 'Unrelated registration.',
        parameters: {},
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
        execute: async () => 'unrelated',
      }),
    )
    expect((await idle.client.listTools()).tools.map(({ name }) => name)).toEqual(['conditional'])
    expect(idle.lease.signal.aborted).toBe(false)
    unregister()
    await f.send()
    expect(segments).toBe(2)
    expect(f.execute).toHaveBeenCalledTimes(2)
    expect(sets).toHaveLength(2)
    expect(sets[0]).not.toBe(sets[1])
  })

  it('keeps an elicitation bound to its captured Host step until its manual reply', async () => {
    const f = await fixture()
    const remotePrompt = new AbortController()
    let connection: Awaited<ReturnType<typeof f.connect>> | undefined
    let approvalSignal: AbortSignal
    let request: CreateElicitationRequest
    let call: { toolCallId: string; _meta: { is_mcp_tool_call: boolean }; rawInput: { server: string; tool: string } }
    let previousAdmission: ReturnType<typeof f.readAdmission>
    f.adapter.run = async (options) => {
      if (connection === undefined) {
        connection = await f.connect(options, 'codex')
        connection.lease.beginPrompt(remotePrompt.signal)
        previousAdmission = f.readAdmission(f.agent)
        request = {
          sessionId: 'remote',
          toolCallId: 'cross-step',
          mode: 'form',
          message: 'Allow this MCP tool?',
          _meta: { codex_approval_kind: 'mcp_tool_call' },
          requestedSchema: {
            type: 'object',
            properties: { persist: { type: 'string', enum: ['once', 'session', 'always'] } },
            required: ['persist'],
          },
        }
        call = {
          toolCallId: 'cross-step',
          _meta: { is_mcp_tool_call: true },
          rawInput: { server: connection.lease.servers[0]!.name, tool: 'conditional' },
        }
        approvalSignal = connection.lease.elicitationSignal!(request, call)!
        expect(connection.lease.validateElicitationDecision!(request, call)).toBe(true)
        return
      }
      expect(f.readAdmission(f.agent)).not.toBe(previousAdmission)
      expect(previousAdmission?.isActive()).toBe(false)
      expect(approvalSignal.aborted).toBe(false)
      expect(connection.lease.validateElicitationDecision!(request, call)).toBe(false)
      // Reading the old question's signal again must never capture the new admission.
      expect(connection.lease.elicitationSignal!(request, call)).toBe(approvalSignal)
      expect(connection.lease.validateElicitationDecision!(request, call)).toBe(false)
      // The unchanged directory and remote prompt can still approve this step's own request.
      const currentRequest = { ...request }
      expect(connection.lease.elicitationSignal!(currentRequest, call)?.aborted).toBe(false)
      expect(connection.lease.validateElicitationDecision!(currentRequest, call)).toBe(true)
      connection.lease.endPrompt({ stopReason: 'end_turn' })
      await connection.lease.drainPrompt?.()
    }
    await f.send()
    await f.send()
  })

  it('retires a pending optional directory without blocking the Agent or reviving stale calls', async () => {
    const f = await fixture()
    let pending: Fiber | undefined
    f.adapter.run = async (options) => {
      // Loader may finish injecting an unavailable service at publication, after enumeration.
      const off = f.ctx.on('internal/plugin', (fiber) => {
        if (fiber.isDisposed || !('tools' in fiber.inject)) return
        pending = fiber
        fiber.setInject([...Object.keys(fiber.inject), 'attachments'])
      })
      const lease = await createDshToolBridge(
        f.ctx,
        f.agent.id,
        { mcpCapabilities: { http: true } },
        undefined,
        options.tools,
        f.readAdmission,
      )
      off()
      expect(lease).toBeUndefined()
      expect(pending?.isDisposed).toBe(true)
      f.ctx.provide('attachments', {} as never)
      const next = await f.connect(options)
      expect((await next.client.listTools()).tools.map(({ name }) => name)).toEqual(['conditional'])
      expect(pending?.isDisposed).toBe(true)
    }
    await f.send()
    expect(f.execute).not.toHaveBeenCalled()
  })

  it('retires the old directory permanently when an injected provider restarts', async () => {
    const f = await fixture()
    const provider = f.ctx.use((ctx) => {
      ctx.provide('attachments', {} as never)
    })
    await provider
    f.adapter.run = async (options) => {
      // Restart just the dependency of the directory, leaving this Agent step active.
      const consumers: Fiber[] = []
      const off = f.ctx.on('internal/plugin', (fiber) => {
        if (fiber.isDisposed || !('tools' in fiber.inject)) return
        consumers.push(fiber)
        fiber.setInject([...Object.keys(fiber.inject), 'attachments'])
      })
      const { lease } = await f.connect(options)
      off()
      expect(consumers).toHaveLength(1)
      await provider.restart()
      await lease.close()
      const owner = consumers[0]!
      await owner.settle()
      expect(lease.signal.aborted).toBe(true)
      expect(owner.isDisposed).toBe(true)
      const next = await f.connect(options)
      expect((await next.client.listTools()).tools.map(({ name }) => name)).toEqual(['conditional'])
    }
    await f.send()
    expect(f.execute).not.toHaveBeenCalled()
  })

  it('keeps the injected tools provider until accepted work has settled on provider unload', async () => {
    const f = await fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let bodySettled = false
    let lease: AcpMcpLease | undefined
    f.execute.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      bodySettled = true
      return 'settled'
    })
    f.adapter.run = async (options) => {
      const connection = await f.connect(options)
      lease = connection.lease
      lease.beginPrompt(options.signal!)
      expect((await connection.client.callTool({ name: 'conditional', arguments: {} })).isError).toBe(true)
    }
    const turn = f.send()
    await entered.promise
    let disposed = false
    const disposing = f.toolsFiber.dispose().then(() => {
      disposed = true
    })
    try {
      await vi.waitFor(() => expect(lease?.signal.aborted).toBe(true))
      expect(disposed).toBe(false)
      expect(bodySettled).toBe(false)
    } finally {
      release.resolve()
    }
    await turn
    await disposing
    expect(bodySettled).toBe(true)
    expect(f.execute).toHaveBeenCalledOnce()
  })

  it.each([
    { closeTransportFirst: false, owner: 'provider' },
    { closeTransportFirst: true, owner: 'provider' },
    { closeTransportFirst: false, owner: 'root' },
    { closeTransportFirst: true, owner: 'root' },
  ] as const)(
    'retains accepted settlement past transport grace ($owner, prior close $closeTransportFirst)',
    async ({ closeTransportFirst, owner }) => {
      const f = await fixture()
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const releaseAdapter = Promise.withResolvers<void>()
      const feedback = createUserMessage({
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'late native settlement' }],
      })
      let bodySettled = false
      let resultSettled = false
      let resourceClosed = false
      f.toolsFiber.ctx.effect(() => () => {
        resourceClosed = true
      })
      let lease: AcpMcpLease | undefined
      f.execute.mockImplementationOnce(async () => {
        entered.resolve()
        await release.promise
        expect(resourceClosed).toBe(false)
        bodySettled = true
        return 'settled after grace'
      })
      f.toolsFiber.ctx.on('tools/post-execute', async (_exec, _result, next) => {
        const decision = await next()
        expect(resourceClosed).toBe(false)
        resultSettled = true
        return { ...decision, additionalContexts: [...(decision.additionalContexts ?? []), feedback] }
      })
      f.adapter.run = async (options) => {
        const connection = await f.connect(options)
        lease = connection.lease
        lease.beginPrompt(options.signal!)
        // The socket may close at its grace deadline while native settlement
        // remains owned by the tools consumer. Transport success is not proof
        // that an accepted native call has finished.
        await connection.client.callTool({ name: 'conditional', arguments: {} }).catch(() => undefined)
        // Keep the native turn available for the final inbox acknowledgement.
        await releaseAdapter.promise
      }
      const turn = f.send()
      await entered.promise
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
      let disposing: Promise<void> | undefined
      let disposed = false
      try {
        if (closeTransportFirst) {
          const transportClosing = lease!.close(1)
          await vi.advanceTimersByTimeAsync(25)
          await transportClosing
          expect(lease!.hasPendingCalls?.()).toBe(true)
        }
        disposing = (owner === 'root' ? f.ctx.fiber.dispose() : f.toolsFiber.dispose()).then(() => {
          disposed = true
        })
        await vi.advanceTimersByTimeAsync(30_000)
        expect(lease!.signal.aborted).toBe(true)
        expect(disposed).toBe(false)
        expect(bodySettled).toBe(false)
        expect(resultSettled).toBe(false)
        expect(resourceClosed).toBe(false)
        expect(lease!.hasPendingCalls?.()).toBe(true)
      } finally {
        release.resolve()
        vi.useRealTimers()
        await lease?.waitForCallsSettled?.()
        releaseAdapter.resolve()
      }
      await turn
      await disposing
      expect(bodySettled).toBe(true)
      expect(resultSettled).toBe(true)
      expect(resourceClosed).toBe(true)
      expect(lease!.hasPendingCalls?.()).toBe(false)
      expect(
        f.agent.session
          .snapshotEvents()
          .flatMap((event) => (event.type === 'agent/inbox/spliced' ? event.data.inserted : []))
          .filter((message) => message.id === feedback.id),
      ).toHaveLength(1)
      expect(f.execute).toHaveBeenCalledOnce()
    },
  )

  it('retains partial-batch feedback and stops dependent calls after an internal executor failure', async () => {
    const f = await fixture()
    const feedback = createUserMessage({
      source: { kind: 'user' },
      content: [{ type: 'text', text: 'settled context' }],
    })
    let failedLease: AcpMcpLease | undefined
    let attempted = false
    f.adapter.run = async (options) => {
      if (attempted) return
      attempted = true
      const { lease, client } = await f.connect(options)
      failedLease = lease
      lease.beginPrompt(options.signal!)
      const execute = vi.spyOn(f.ctx.tools, 'execute').mockImplementationOnce(async () => {
        throw new ToolBatchExecutionError(new Error('internal batch failure'), {
          results: [],
          additionalContexts: [feedback],
          concluded: false,
        })
      })
      try {
        const first = await client.callTool({ name: 'conditional', arguments: {} })
        expect(first).toMatchObject({
          isError: true,
          content: [{ type: 'text', text: 'Tool batch execution failed: internal batch failure' }],
        })
        const second = await client.callTool({ name: 'conditional', arguments: {} })
        expect(second.isError).toBe(true)
        expect(execute).toHaveBeenCalledOnce()
        expect(f.agent.inbox.nextStep.filter((message) => message.id === feedback.id)).toHaveLength(1)
        lease.endPrompt({ stopReason: 'end_turn' })
        await expect(lease.drainPrompt?.()).rejects.toMatchObject({ code: 'ACP_HOST_TOOL_RECONCILIATION_REQUIRED' })
        expect(() => lease.beginPrompt(options.signal!)).toThrow('ACP_HOST_TOOL_RECONCILIATION_REQUIRED')
      } finally {
        execute.mockRestore()
      }
    }
    await f.send()
    expect(failedLease).toBeDefined()
    expect(f.execute).not.toHaveBeenCalled()
  })
})
