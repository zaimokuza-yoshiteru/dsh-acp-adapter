import { liveProjectionSnapshot } from '../../support/projections.ts'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { detachedSession, restoreDetachedSession } from '../../support/session.ts'
import { devinPermissionIdentity, isDevinMcpRequest } from '../../../src/agents/devin.ts'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createHmac } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import { Context as CordisContext } from '@deepseek-ai/cordis'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, {
  defineTool,
  RUN_CODE_NAME,
  TOOL_ABORTED_BEFORE_DISPATCH,
  ToolBatchExecutionError,
} from '@deepseek-ai/dsh-tools'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { PtcToolRegistry } from '@deepseek-ai/dsh-tool-registry-ptc'
import { ToolExecutionPipeline, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { fakeToolBatch } from '../../fixtures/tool-batch-testing.ts'
import { PtcRuntime } from '@deepseek-ai/dsh-ptc-runtime'
import type { PtcRunRequest, PtcRunResult } from '@deepseek-ai/dsh-ptc-runtime'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import {
  buildSessionHeader,
  checkSessionLog,
  type SessionEvent,
  type Session,
  SessionId,
  SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import type { RequestPermissionRequest, CreateElicitationRequest } from '@agentclientprotocol/sdk'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio'
import { hostProgramCalls } from '../../../src/host/tools/program-call-receipts.ts'
import { ToolExecutionScheduler } from '../../../src/host/tools/tool-execution-scheduler.ts'
import { createDshToolBridge, createDshToolBridgeKey } from '../../../src/host/tools/bridge.ts'
import { createAcpNativePermissionHandler } from '../../../src/domain/policy/permissions.ts'
import type { AcpNativeUserQuestionService } from '../../../src/domain/policy/elicitation.ts'
import { AcpClientConnection } from '../../../src/protocol/v1/connection.ts'
import { createLiveDiagnosticTrace } from '../../../src/contract/live-diagnostic-trace.ts'
import type { LiveDiagnosticEvent, LiveDiagnosticTrace } from '../../../src/contract/live-diagnostic-trace.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const cleanup: Array<() => Promise<unknown>> = []
const diagnosticRemovers: Array<() => Promise<void>> = []

class BridgeFakePtcRuntime extends PtcRuntime {
  readonly language = 'typescript'
  readonly isolation = 'fake'
  resolve(request: PtcRunRequest) {
    return { ...request, cwd: request.cwd ?? process.cwd(), timeoutMs: request.timeoutMs ?? 120_000 }
  }
  async run(request: PtcRunRequest): Promise<PtcRunResult> {
    if (request.program === 'failed read') await request.bindings[0]!.functions.file_read!({ path: '/missing' })
    if (request.program === 'two reads') {
      const read = request.bindings[0]!.functions.file_read!
      await read({ path: '/first' })
      await read({ path: '/second' })
    }
    return { output: [] }
  }
}

function withInitiator<T>(_agent: unknown, operation: () => T): T {
  return operation()
}

function createFeedbackSession(source: unknown = { kind: 'user' }): Session {
  const session = detachedSession(SessionId('lead'))
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  session.append(
    'user/message',
    createUserMessage({ source: source as never, content: [{ type: 'text', text: 'original prompt' }] }),
    { surfaceOp: 'append' },
  )
  return session
}

function restoreFeedbackSession(
  source: Session,
  events: readonly unknown[] = source.snapshotEvents(),
  header: Session['header'] = source.header,
  eventState: 'detached' | 'shared-frozen' = 'shared-frozen',
): Session {
  const log = checkSessionLog(
    header.id,
    header,
    events as readonly SessionEvent[],
    source.inheritedEventCount,
    eventState,
  )
  return restoreDetachedSession(log)
}

afterEach(async () => {
  for (const remove of diagnosticRemovers.splice(0)) await remove()
  await Promise.allSettled(
    cleanup
      .splice(0)
      .reverse()
      .map((close) => close()),
  )
})

it.each([undefined, 'devin'])(
  'leaves Team creation policy native and scopes shared-catalog discovery for %s',
  async (wireProfile) => {
    const fixture = await setup(wireProfile)
    const instructions = fixture.client.getInstructions() ?? ''
    for (const text of [instructions, fixture.lease.instructions]) {
      expect(text).not.toContain('only fresh context is supported')
      expect(text).not.toContain('explicit user request for a team')
      expect(text).not.toContain('Create teams only when explicitly requested')
    }
    expect(fixture.lease.instructions).toContain('Agent names resolve within the caller’s subagent tree')
    const serverName = fixture.lease.servers[0]!.name
    expect(serverName).toMatch(/^(?:dsh|dshteam_[a-f0-9]{16})$/)
    expect(fixture.lease.instructions).toContain(`Current DSH tools connection: MCP server ${serverName}`)
    expect(fixture.lease.instructions).not.toContain('list only tool names')
    if (wireProfile === 'devin') {
      expect(fixture.lease.instructions).toContain('To discover this server’s tools, use mcp_list_tools')
      expect(fixture.lease.instructions).toContain('built-in grep')
      expect(fixture.lease.instructions).toContain('Never use exec, shell commands or DSH file tools')
      expect(fixture.lease.instructions).toContain('that exact returned file')
      expect(fixture.lease.instructions).toContain('Your native tool permissions still apply')
    } else {
      expect(fixture.lease.instructions).toContain('supported discovery operations')
      expect(fixture.lease.instructions).not.toContain('mcp_list_tools')
      expect(fixture.lease.instructions).not.toContain('Devin')
    }
    expect(fixture.lease.instructions).not.toMatch(/ALL_TOOLS|functions\.exec|tools\.exec/)
  },
)

it('records actual MCP-to-Host execution correlation and isolates a throwing trace sink', async () => {
  const events: LiveDiagnosticEvent[] = []
  const diagnosticTrace = createLiveDiagnosticTrace()
  const remove = diagnosticTrace.install(
    Object.assign(
      (event: LiveDiagnosticEvent) => {
        events.push(event)
      },
      {
        id: (kind: string, value: unknown) =>
          `h:${createHmac('sha256', 'unit-test-key')
            .update(`${kind}:${JSON.stringify(value)}`)
            .digest('hex')
            .slice(0, 24)}`,
        fingerprint: (kind: string, value: unknown) => {
          const canonical = JSON.stringify(value)
          return {
            hmac: `h:${createHmac('sha256', 'unit-test-key').update(`${kind}:${canonical}`).digest('hex').slice(0, 24)}`,
            bytes: Buffer.byteLength(canonical),
            complete: true,
          }
        },
      },
    ),
  )
  diagnosticRemovers.push(remove)
  const fixture = await setup(undefined, [], true, 'teammate', false, undefined, diagnosticTrace)
  fixture.lease.beginPrompt(new AbortController().signal)
  const { tools } = fixture
  expect(events.filter((event) => event.type === 'mcp/tools/list')).toEqual([
    {
      type: 'mcp/tools/list',
      sessionId: expect.stringMatching(/^h:/),
      leaseId: expect.stringMatching(/^h:/),
      toolCount: tools.length,
      catalogBytes: Buffer.byteLength(JSON.stringify(tools)),
    },
  ])
  const result = await fixture.client.callTool({
    name: 'send_message',
    arguments: { agent: 'lead', message: 'private test body' },
  })
  expect(result.isError).not.toBe(true)
  expect(fixture.execute).toHaveBeenCalledTimes(1)
  const secondResult = await fixture.client.callTool({
    name: 'send_message',
    arguments: { agent: 'lead', message: 'private test body' },
  })
  expect(secondResult.isError).not.toBe(true)
  const bridgeEvents = events as unknown as Array<{
    type: string
    hostCallId?: string
    mcpRequestId?: string
    resultStatus?: string
    handlerIsError?: boolean
    clientReceiptStatus?: string
  }>
  const starts = bridgeEvents.filter((event) => event.type === 'host-execute/start')
  const settled = bridgeEvents.filter((event) => event.type === 'host-execute/settled')
  const returned = bridgeEvents.filter((event) => event.type === 'mcp-handler/returned')
  expect(starts).toHaveLength(2)
  expect(starts[0]?.hostCallId).toBeDefined()
  expect(starts[0]?.hostCallId).not.toBe(starts[1]?.hostCallId)
  expect(starts[0]?.mcpRequestId).not.toBe(starts[1]?.mcpRequestId)
  expect(settled).toHaveLength(2)
  expect(returned).toHaveLength(2)
  for (let index = 0; index < starts.length; index++) {
    expect(settled[index]).toMatchObject({ hostCallId: starts[index]?.hostCallId, resultStatus: 'success' })
    expect(returned[index]).toMatchObject({
      hostCallId: starts[index]?.hostCallId,
      handlerIsError: false,
      clientReceiptStatus: 'unavailable',
    })
  }

  await remove()
  const removeThrowing = diagnosticTrace.install(
    Object.assign(
      () => {
        throw new Error('private sink failure')
      },
      {
        id: (kind: string, value: unknown) =>
          `h:${createHmac('sha256', 'unit-test-key')
            .update(`${kind}:${JSON.stringify(value)}`)
            .digest('hex')
            .slice(0, 24)}`,
        fingerprint: (kind: string, value: unknown) => {
          const canonical = JSON.stringify(value)
          return {
            hmac: `h:${createHmac('sha256', 'unit-test-key').update(`${kind}:${canonical}`).digest('hex').slice(0, 24)}`,
            bytes: Buffer.byteLength(canonical),
            complete: true,
          }
        },
      },
    ),
  )
  diagnosticRemovers.push(removeThrowing)
  const thirdResult = await fixture.client.callTool({
    name: 'send_message',
    arguments: { agent: 'lead', message: 'private test body' },
  })
  expect(thirdResult.isError).not.toBe(true)
  expect(fixture.execute).toHaveBeenCalledTimes(3)
})

function createBridgeFixture(
  wireProfile?: string,
  registeredTools: readonly string[] = [],
  hasTeams = true,
  role: 'lead' | 'teammate' = 'lead',
  withSession = false,
  initialSession?: Session,
  diagnosticTrace?: LiveDiagnosticTrace,
) {
  const createInbox = () => ({
    nextStep: [] as ReturnType<typeof createUserMessage>[],
    nextTurn: [] as ReturnType<typeof createUserMessage>[],
  })
  let session = withSession
    ? (initialSession ?? createFeedbackSession())
    : {
        seq: 0,
        readEvents: vi.fn(async () => [] as readonly unknown[]),
        header: { origin: role === 'teammate' ? 'subagent' : undefined },
        isOwnSeq: () => true,
      }
  if (withSession && role === 'teammate') {
    const original = session as Session
    session = detachedSession(original.id, original.snapshotEvents(), {
      ...original.header,
      origin: 'subagent',
      parentSession: SessionId('team-root'),
    })
  }
  const agent = {
    id: 'lead',
    session,
    inbox: createInbox(),
    steer: vi.fn(),
    inject: vi.fn(),
  }
  let currentAgent = agent
  const rootAgent =
    role === 'teammate' ? { id: 'team-root', inbox: createInbox(), steer: vi.fn(), inject: vi.fn() } : agent
  const names = [
    ...registeredTools,
    ...(hasTeams
      ? [
          'subagent',
          'send_message',
          'list_agents',
          'wait_agent',
          'interrupt_agent',
          'team_task_create',
          'team_task_list',
          'team_task_get',
          'team_task_update',
        ]
      : []),
  ]
  const definitions = new Map<string, any>(
    names.map((name) => [
      name,
      {
        name,
        description: name,
        parameters: { type: 'object', properties: {} },
      },
    ]),
  )
  const hidden = new Set<string>()
  const membership = { current: { role, id: 'member-1', root: rootAgent } }
  const execute = vi.fn(async (input) => ({ content: [{ type: 'text' as const, text: input.name }], isError: false }))
  const services: Record<string, unknown> = {
    subagents: {
      rootOf: (value: unknown) =>
        value === agent
          ? membership.current.role === 'lead'
            ? agent
            : membership.current.root
          : value === rootAgent
            ? rootAgent
            : undefined,
      namesOf: (value: unknown) => ({ self: value === rootAgent ? 'lead' : 'worker' }),
    },
    sessionProjections: {
      getProjections: () =>
        liveProjectionSnapshot({
          subagent: { seq: 0, mode: 'continuable' },
          acpExecution: { externalSubagent: false },
        }),
    },
    agentTeams: { isEnabled: () => true },
    agents: {
      get: (id: string) => (id === 'lead' ? agent : id === 'team-root' ? rootAgent : undefined),
      withInitiator,
    },
    tools: {
      getAll: (scope: unknown) =>
        scope === agent ? [...definitions.values()].filter((definition) => !hidden.has(definition.name)) : [],
      get: (name: string, scope: unknown) => (scope === agent && !hidden.has(name) ? definitions.get(name) : undefined),
      execute: fakeToolBatch(execute),
    },
  }
  if (diagnosticTrace !== undefined) services.acpLiveDiagnostics = diagnosticTrace
  if (withSession) services.sessions = { get: (id: string) => (id === 'lead' ? currentAgent.session : undefined) }
  const listeners = new Map<string, (...args: any[]) => void>()
  if (!hasTeams) delete services.subagents
  const getService = (name: string) => services[name]
  const ownership = new CordisContext()
  ownership.provide('tools', services.tools as never)
  cleanup.push(() => ownership.fiber.dispose())
  const rootContext = { get: getService }
  const ctx = {
    get: getService,
    tools: services.tools,
    inject: ownership.inject.bind(ownership),
    root: rootContext,
    on: (name: string, listener: (...args: any[]) => void) => {
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
  } as unknown as Context
  const schemas = [...definitions.values()].map((definition) => ({
    name: definition.name,
    description: definition.description ?? definition.name,
    parameters: definition.parameters,
  }))
  async function openLease(transport: 'stdio' | 'http') {
    const lease = (await createDshToolBridge(
      ctx,
      'lead',
      { mcpCapabilities: { http: transport === 'http' } },
      wireProfile,
      schemas,
    ))!
    cleanup.push(() => lease.close())
    return lease
  }
  return {
    ctx,
    services,
    openLease,
    execute,
    definitions,
    agent,
    session,
    listeners,
    hidden,
    membership,
    replaceCurrentAgent: (replacement: typeof agent) => {
      currentAgent = replacement
      services.agents = {
        get: (id: string) => (id === 'lead' ? currentAgent : id === 'team-root' ? rootAgent : undefined),
        withInitiator,
      }
    },
  }
}

async function setup(...args: Parameters<typeof createBridgeFixture>) {
  return connectBridge(createBridgeFixture(...args))
}

async function connectBridge(fixture: ReturnType<typeof createBridgeFixture>) {
  const lease = await fixture.openLease('http')
  const server = lease.servers[0]!
  if (!('url' in server)) throw new Error('Expected HTTP')
  const client = new Client({ name: 'fixture', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
  cleanup.push(() => client.close())
  const tools = (await client.listTools()).tools
  const name = (tools.find((tool) => tool.name === 'list_agents') ?? tools[0])!.name
  const permission = (toolName?: string): RequestPermissionRequest => ({
    sessionId: 'acp',
    toolCall: {
      toolCallId: 'permission',
      ...(toolName === undefined
        ? {}
        : { name: toolName.startsWith('mcp__') ? toolName : `mcp__${server.name}__${toolName}` }),
    },
    options: [{ optionId: 'yes', kind: 'allow_once', name: 'Allow once' }],
  })
  return { ...fixture, lease, server, client, tools, name, permission }
}

function recordBridgeEvents(events: LiveDiagnosticEvent[]) {
  const trace = createLiveDiagnosticTrace()
  const remove = trace.install(
    Object.assign(
      (event: LiveDiagnosticEvent) => {
        events.push(event)
      },
      {
        id: () => `h:${'a'.repeat(24)}`,
        fingerprint: () => ({ hmac: `h:${'b'.repeat(24)}`, bytes: 0, complete: true }),
      },
    ),
  )
  diagnosticRemovers.push(remove)
  return trace
}

async function rawMcp(server: { url: string }, message: Record<string, unknown>, protocolVersion?: string) {
  return await fetch(server.url, {
    method: 'POST',
    headers: {
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      ...(protocolVersion === undefined ? {} : { 'mcp-protocol-version': protocolVersion }),
    },
    body: JSON.stringify({ jsonrpc: '2.0', ...message }),
  })
}

const livePermissionAgent = { id: 'live-agent' }

describe('session-owned native Teams MCP bridge', () => {
  it.each(['subagent', 'send_message'] as const)(
    'keeps verified %s approval facts readable and its complete task in request details',
    async (tool) => {
      const seed = createFeedbackSession()
      const session = restoreFeedbackSession(seed, seed.snapshotEvents(), { ...seed.header, cwd: '/workspace/shared' })
      const { lease, permission, services } = await setup('devin', [], true, 'lead', true, session)
      const cwd = { current: '/worktrees/feature' }
      services.workingDirectory = { get: () => cwd.current }
      lease.beginPrompt(new AbortController().signal)
      const task = 'Inspect the parser and report every edge case.\n'.repeat(80)
      const rawInput =
        tool === 'subagent'
          ? {
              name: 'parser-reviewer',
              description: 'Review parser',
              prompt: task,
              context: 'fresh',
              model: 'explicit-model',
              unknown_scope: { write: ['/private/target'] },
              cwd: '/unrecognized-argument',
            }
          : { agent: 'lead', message: task, unknown_scope: { write: ['/private/target'] } }
      const request = {
        ...permission(tool),
        toolCall: { ...permission(tool).toolCall, rawInput },
        options: [
          { optionId: 'once', kind: 'allow_once' as const, name: 'Allow once' },
          { optionId: 'session', kind: 'allow_always' as const, name: 'Allow this tool for this session' },
          { optionId: 'deny', kind: 'reject_once' as const, name: 'Reject' },
        ],
      }
      const ask = vi.fn(async ({ questions }: Parameters<AcpNativeUserQuestionService['ask']>[0]) => {
        const question = questions[0]!
        return { answers: [{ id: question.id, selected: [question.options![1]!.label] }] }
      })
      const handler = createAcpNativePermissionHandler({ getAgent: () => livePermissionAgent, userQuestions: { ask } })
      expect(await handler({ ...request, toolCall: lease.presentTool!(request.toolCall) })).toEqual({
        outcome: { outcome: 'selected', optionId: 'session' },
      })
      expect(ask).toHaveBeenCalledOnce()
      const question = ask.mock.calls[0]![0].questions[0]!
      expect(question.question).not.toContain('Inspect the parser')
      expect(question.question).toContain(tool === 'subagent' ? 'parser-reviewer' : 'lead')
      expect(question.question).toContain('unknown_scope')
      expect(question.question).toContain('/private/target')
      if (tool === 'subagent') {
        expect(question.question).not.toContain('Context: fresh')
        expect(question.question).toContain('Model: explicit-model')
        expect(question.question).toContain('Shared workspace: /worktrees/feature')
        expect(question.question).not.toContain('/workspace/shared')
        expect(question.question).toContain('/unrecognized-argument')
        expect(question.question).not.toContain('Directory: /unrecognized-argument')
        cwd.current = '/workspace/shared'
        const chinese = createAcpNativePermissionHandler({
          getAgent: () => livePermissionAgent,
          locale: 'zh',
          userQuestions: { ask },
        })
        await chinese({ ...request, toolCall: lease.presentTool!(request.toolCall) })
        const returned = ask.mock.calls.at(-1)![0].questions[0]!
        expect(returned.question).toContain('共享工作目录: /workspace/shared')
        expect(returned.question).not.toContain('/worktrees/feature')
      }
      expect(question.detail).toContain(JSON.stringify(task).slice(1, -1))
      expect(question.options!.map(({ label }) => label)).toEqual(request.options.map(({ name }) => name))
      expect(request.toolCall.rawInput).toBe(rawInput)
    },
  )

  it.each(['bare-name', 'other-server', 'cached-name', 'inactive-prompt', 'replaced-definition', 'without-teams'])(
    'does not summarize task text from a %s identity',
    async (identity) => {
      const f = await setup('devin', identity === 'without-teams' ? ['subagent'] : [], identity !== 'without-teams')
      const controller = new AbortController()
      f.lease.beginPrompt(controller.signal)
      const original = {
        ...f.permission('subagent').toolCall,
        rawInput: { name: 'worker', prompt: 'Complete task whose full text must stay visible', scope: '/restricted' },
      }
      let call = original
      if (identity === 'bare-name')
        call = {
          ...original,
          name: 'subagent',
          _meta: { dshTeamPresentation: { tool: 'subagent' } },
        } as typeof original
      if (identity === 'other-server') call = { ...original, name: 'mcp__other__subagent' }
      if (identity === 'cached-name') {
        f.lease.presentTool!(original)
        call = { ...original, name: null }
      }
      if (identity === 'inactive-prompt') controller.abort()
      if (identity === 'replaced-definition') f.definitions.set('subagent', { ...f.definitions.get('subagent') })
      const ask = vi.fn(async ({ questions }: Parameters<AcpNativeUserQuestionService['ask']>[0]) => ({
        answers: [{ id: questions[0]!.id, selected: [questions[0]!.options![0]!.label] }],
      }))
      const handler = createAcpNativePermissionHandler({ getAgent: () => livePermissionAgent, userQuestions: { ask } })
      await handler({ ...f.permission(), toolCall: f.lease.presentTool!(call) })
      const question = ask.mock.calls[0]![0].questions[0]!
      expect(question.question).toContain(original.rawInput.prompt)
      expect(question.question).toContain('/restricted')
    },
  )

  it('keeps real ToolRuntime exclusive calls behind pending calls and ahead of later parallel calls', async () => {
    const dsh = new CordisContext()
    await dsh.use(MemorySessionDataService)
    await dsh.use(SessionProjectionRegistry)
    const systemPromptFiber = dsh.use(SystemPrompt, {})
    await systemPromptFiber
    const runtimeFiber = dsh.use(ToolRuntime)
    await runtimeFiber
    dsh.tools.setRoot(new NativeToolRegistry())
    cleanup.push(async () => {
      await runtimeFiber.dispose()
      await systemPromptFiber.dispose()
    })
    const started: string[] = []
    const phases = [
      'first',
      'parallel-peer',
      'exclusive',
      'later',
      'exclusive-for-mutation',
      'mutable-queued',
      'after-mutable',
      'exclusive-old-generation',
      'queued-old-generation',
      'new-generation',
    ]
    const gates = new Map(phases.map((name) => [name, Promise.withResolvers<void>()]))
    const entered = new Map(phases.map((name) => [name, Promise.withResolvers<void>()]))
    let mutableExclusive = false
    dsh.tools.register(
      defineTool({
        name: 'work',
        description: 'Run a gated test operation.',
        parameters: { phase: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value as string }] },
        isConcurrencySafe: (args) => {
          const phase = (args as { phase?: unknown }).phase
          if (phase === 'mutable-queued') return !mutableExclusive
          return typeof phase !== 'string' || !phase.startsWith('exclusive')
        },
        execute: async (args) => {
          const phase = (args as { phase: string }).phase
          started.push(phase)
          entered.get(phase)?.resolve()
          await gates.get(phase)?.promise
          return phase
        },
      }),
    )
    const agent = {
      id: 'scheduled-agent',
      inbox: { nextStep: [] },
      session: { header: { cwd: process.cwd() }, append: vi.fn() },
      steer: vi.fn(),
    }
    const assembly = await dsh.systemPrompt.assemble({ scope: agent as never })
    const bridgeCtx = {
      tools: dsh.tools,
      inject: dsh.inject.bind(dsh),
      on: (name: string, listener: (...args: unknown[]) => void) => dsh.on(name as never, listener as never),
      get: (name: string) => {
        if (name === 'agents') return { get: (id: string) => (id === agent.id ? agent : undefined), withInitiator }
        if (name === 'agentTeams' || name === 'attachments') return undefined
        return dsh.get(name as never)
      },
    } as unknown as Context
    const lease = (await createDshToolBridge(
      bridgeCtx,
      agent.id,
      { mcpCapabilities: { http: true } },
      undefined,
      assembly.tools,
    ))!
    cleanup.push(() => lease.close())
    const server = lease.servers[0]!
    if (!('url' in server)) throw new Error('Expected HTTP')
    const client = new Client({ name: 'execution-mode-barrier', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
    cleanup.push(() => client.close())
    const prompt = new AbortController()
    lease.beginPrompt(prompt.signal)

    const first = client.callTool({ name: 'work', arguments: { phase: 'first' } })
    await entered.get('first')!.promise
    const parallelPeer = client.callTool({ name: 'work', arguments: { phase: 'parallel-peer' } })
    await entered.get('parallel-peer')!.promise
    const exclusive = client.callTool({ name: 'work', arguments: { phase: 'exclusive' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toEqual(['first', 'parallel-peer'])
    const later = client.callTool({ name: 'work', arguments: { phase: 'later' } })
    gates.get('first')!.resolve()
    gates.get('parallel-peer')!.resolve()
    await entered.get('exclusive')!.promise
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started).toEqual(['first', 'parallel-peer', 'exclusive'])
    gates.get('exclusive')!.resolve()
    await entered.get('later')!.promise
    gates.get('later')!.resolve()
    expect(
      (await Promise.all([first, parallelPeer, exclusive, later])).every((result) => result.isError !== true),
    ).toBe(true)

    const exclusiveForMutation = client.callTool({
      name: 'work',
      arguments: { phase: 'exclusive-for-mutation' },
    })
    await entered.get('exclusive-for-mutation')!.promise
    const mutableQueued = client.callTool({ name: 'work', arguments: { phase: 'mutable-queued' } })
    await new Promise((resolve) => setTimeout(resolve, 20))
    mutableExclusive = true
    const afterMutable = client.callTool({ name: 'work', arguments: { phase: 'after-mutable' } })
    gates.get('exclusive-for-mutation')!.resolve()
    await entered.get('mutable-queued')!.promise
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(started.slice(-2)).toEqual(['exclusive-for-mutation', 'mutable-queued'])
    gates.get('mutable-queued')!.resolve()
    await entered.get('after-mutable')!.promise
    gates.get('after-mutable')!.resolve()
    expect(
      (await Promise.all([exclusiveForMutation, mutableQueued, afterMutable])).every((r) => r.isError !== true),
    ).toBe(true)

    prompt.abort()
    lease.endPrompt()
    await lease.drainPrompt?.()
    const oldPrompt = new AbortController()
    lease.beginPrompt(oldPrompt.signal)
    const exclusiveOldGeneration = client.callTool({
      name: 'work',
      arguments: { phase: 'exclusive-old-generation' },
    })
    await entered.get('exclusive-old-generation')!.promise
    const queuedOldGeneration = client.callTool({
      name: 'work',
      arguments: { phase: 'queued-old-generation' },
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    oldPrompt.abort()
    lease.endPrompt()
    gates.get('exclusive-old-generation')!.resolve()
    await exclusiveOldGeneration
    const staleResult = await queuedOldGeneration
    expect(staleResult.isError).toBe(true)
    await lease.drainPrompt?.()
    const newPrompt = new AbortController()
    lease.beginPrompt(newPrompt.signal)
    const newGeneration = client.callTool({ name: 'work', arguments: { phase: 'new-generation' } })
    await entered.get('new-generation')!.promise
    expect(started.slice(-2)).toEqual(['exclusive-old-generation', 'new-generation'])
    gates.get('new-generation')!.resolve()
    expect((await newGeneration).isError).not.toBe(true)
    newPrompt.abort()
    lease.endPrompt()
    expect(
      new ToolExecutionPipeline(dsh, dsh.tools).executionMode({
        callId: 'mode-check' as never,
        name: 'work',
        arguments: { phase: 'exclusive' },
        agent: agent as never,
        signal: new AbortController().signal,
      }),
    ).toEqual({ kind: 'exclusive' })
  })

  it('reports terminal evidence only after real successful concludesTurn execution', async () => {
    const dsh = new CordisContext()
    await dsh.use(MemorySessionDataService)
    await dsh.use(SessionProjectionRegistry)
    const systemPromptFiber = dsh.use(SystemPrompt, {})
    await systemPromptFiber
    const runtimeFiber = dsh.use(ToolRuntime)
    await runtimeFiber
    dsh.tools.setRoot(new NativeToolRegistry())
    cleanup.push(async () => {
      await runtimeFiber.dispose()
      await systemPromptFiber.dispose()
    })
    dsh.tools.register(
      defineTool({
        name: 'structured_output',
        description: 'Return structured output.',
        parameters: { value: { type: 'string', required: true } },
        output: { schema: { type: 'string' }, render: () => [] },
        execute: async (_args, exec) => {
          exec.concludeTurn()
          return 'captured'
        },
      }),
    )
    const agent = {
      id: 'terminal-agent',
      inbox: { nextStep: [] },
      session: { header: { cwd: process.cwd() }, append: vi.fn() },
      steer: vi.fn(),
    }
    const assembly = await dsh.systemPrompt.assemble({ scope: agent as never })
    const bridgeCtx = {
      tools: dsh.tools,
      inject: dsh.inject.bind(dsh),
      on: (name: string, listener: (...args: unknown[]) => void) => dsh.on(name as never, listener as never),
      get: (name: string) => {
        if (name === 'agents') return { get: (id: string) => (id === agent.id ? agent : undefined), withInitiator }
        if (name === 'agentTeams' || name === 'attachments') return undefined
        return dsh.get(name as never)
      },
    } as unknown as Context
    const lease = (await createDshToolBridge(
      bridgeCtx,
      agent.id,
      { mcpCapabilities: { http: true } },
      undefined,
      assembly.tools,
    ))!
    cleanup.push(() => lease.close())
    const server = lease.servers[0]!
    if (!('url' in server)) throw new Error('Expected HTTP')
    const client = new Client({ name: 'concludes-turn-evidence', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
    cleanup.push(() => client.close())
    const onTurnConcluded = vi.fn()
    const prompt = new AbortController()
    lease.beginPrompt(prompt.signal, undefined, undefined, onTurnConcluded)
    const result = await client.callTool({ name: 'structured_output', arguments: { value: 'ok' } })
    expect(result.isError).not.toBe(true)
    expect(onTurnConcluded).toHaveBeenCalledOnce()
    prompt.abort()
    lease.endPrompt()
  })

  it('preserves an explicit turn conclusion across later tool results after a yield', async () => {
    const { lease, agent, execute, client } = await setup()
    const onTurnConcluded = vi.fn()
    lease.beginPrompt(new AbortController().signal, undefined, undefined, onTurnConcluded)
    agent.inbox.nextStep.push(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'pending' }] }),
    )
    const call = () => client.callTool({ name: 'list_agents', arguments: {} })
    expect(JSON.stringify(await call())).toContain('End this ACP response now')
    execute.mockImplementationOnce(async () => ({
      content: [{ type: 'text', text: 'finished' }],
      isError: false,
      concludesTurn: true,
    }))
    const concluded = JSON.stringify(await call())
    expect(concluded).toContain('This DSH tool requests the end of the current turn')
    expect(concluded).not.toContain('DSH has queued input')
    expect(onTurnConcluded).toHaveBeenCalledOnce()
    agent.inbox.nextStep.splice(0)
    expect(JSON.stringify(await call())).not.toContain('Continue any unfinished work')
  })

  it('reports only successfully returned prompt-scoped Host tool results as completion evidence', async () => {
    const fixture = await setup()
    cleanup.push(() => fixture.lease.close())
    const prompt = new AbortController()
    const onSuccessfulToolResult = vi.fn()
    fixture.lease.beginPrompt(prompt.signal, undefined, undefined, undefined, undefined, onSuccessfulToolResult)
    fixture.execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'successful result' }],
      isError: false,
    } as never)
    fixture.execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'failed result' }],
      isError: true,
    } as never)

    const successful = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    expect(successful.isError).not.toBe(true)
    expect(onSuccessfulToolResult).toHaveBeenCalledOnce()

    const failed = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    expect(failed.isError).toBe(true)
    expect(onSuccessfulToolResult).toHaveBeenCalledOnce()
    prompt.abort()
    fixture.lease.endPrompt()
  })

  it('does not report a successful Host result after its prompt generation has ended', async () => {
    const fixture = await setup()
    cleanup.push(() => fixture.lease.close())
    const prompt = new AbortController()
    const onSuccessfulToolResult = vi.fn()
    fixture.lease.beginPrompt(prompt.signal, undefined, undefined, undefined, undefined, onSuccessfulToolResult)
    type ToolResult = Awaited<ReturnType<typeof fixture.execute>>
    let settle!: (result: ToolResult) => void
    fixture.execute.mockImplementationOnce(
      () =>
        new Promise<ToolResult>((resolve) => {
          settle = resolve
        }),
    )
    const call = fixture.client.callTool({ name: 'list_agents', arguments: {} })
    await vi.waitFor(() => expect(fixture.execute).toHaveBeenCalledOnce())

    fixture.lease.endPrompt({ stopReason: 'end_turn' })
    settle({ content: [{ type: 'text', text: 'late result' }], isError: false } as ToolResult)
    await expect(call).resolves.toMatchObject({ isError: false })
    expect(onSuccessfulToolResult).not.toHaveBeenCalled()
  })

  it('waits for dispatched Host execution after end_turn and preserves ordinary Stop', async () => {
    const run = async (
      stopReason: 'end_turn' | 'stop',
      result: { content: Array<{ type: 'text'; text: string }>; isError: boolean; error?: unknown },
      externallyAborted = false,
      stopAfterTerminal = false,
    ) => {
      const fixture = await setup()
      const promptSignal = new AbortController()
      fixture.lease.beginPrompt(promptSignal.signal)
      type ToolResult = Awaited<ReturnType<typeof fixture.execute>>
      let settle!: (value: ToolResult) => void
      fixture.execute.mockImplementationOnce(
        () =>
          new Promise<ToolResult>((resolve) => {
            settle = resolve
          }),
      )
      const call = fixture.client.callTool({ name: 'list_agents', arguments: {} })
      await vi.waitFor(() => expect(fixture.execute).toHaveBeenCalledOnce())
      if (externallyAborted) promptSignal.abort(new Error('user stop'))
      fixture.lease.endPrompt({ stopReason, externallyAborted })
      if (stopReason === 'end_turn' && !externallyAborted)
        expect(fixture.execute.mock.calls[0]?.[0].signal.aborted).toBe(false)
      if (stopAfterTerminal) promptSignal.abort(new Error('user stop while draining'))
      if (externallyAborted || stopAfterTerminal) expect(fixture.execute.mock.calls[0]?.[0].signal.aborted).toBe(true)
      settle(result)
      await call
      return fixture.lease.drainPrompt?.()
    }

    await expect(
      run('end_turn', {
        content: [{ type: 'text', text: 'not dispatched' }],
        isError: true,
        error: { info: { code: TOOL_ABORTED_BEFORE_DISPATCH } },
      }),
    ).rejects.toMatchObject({ code: 'ACP_HOST_TOOL_NOT_DISPATCHED' })
    await expect(
      run('end_turn', { content: [{ type: 'text', text: 'executed' }], isError: false }),
    ).resolves.toBeUndefined()
    await expect(
      run(
        'stop',
        {
          content: [{ type: 'text', text: 'cancelled before dispatch' }],
          isError: true,
          error: { info: { code: TOOL_ABORTED_BEFORE_DISPATCH } },
        },
        true,
      ),
    ).resolves.toBeUndefined()
    await expect(
      run(
        'end_turn',
        {
          content: [{ type: 'text', text: 'cancelled while draining' }],
          isError: true,
          error: { info: { code: TOOL_ABORTED_BEFORE_DISPATCH } },
        },
        false,
        true,
      ),
    ).resolves.toBeUndefined()
  })

  it('reports a naturally cancelled queued call as not dispatched after the running call settles', async ({
    onTestFinished,
  }) => {
    const fixture = await setup()
    fixture.lease.beginPrompt(new AbortController().signal)
    type ToolResult = Awaited<ReturnType<typeof fixture.execute>>
    let settleRunning!: (value: ToolResult) => void
    fixture.execute.mockImplementationOnce(
      () =>
        new Promise<ToolResult>((resolve) => {
          settleRunning = resolve
        }),
    )

    const running = fixture.client.callTool({ name: 'list_agents', arguments: {} })
    await vi.waitFor(() => expect(fixture.execute).toHaveBeenCalledOnce())
    const acquire = vi.spyOn(ToolExecutionScheduler.prototype, 'acquire')
    onTestFinished(() => {
      acquire.mockRestore()
    })
    const queued = fixture.client.callTool({ name: 'list_agents', arguments: {} })
    await vi.waitFor(() => expect(acquire).toHaveBeenCalledOnce())

    fixture.lease.endPrompt({ stopReason: 'end_turn' })
    const queuedResult = await queued
    expect(queuedResult.isError).toBe(true)
    expect(fixture.execute).toHaveBeenCalledOnce()
    settleRunning({ content: [{ type: 'text', text: 'running call completed' }], isError: false } as ToolResult)

    await expect(running).resolves.toMatchObject({ isError: false })
    await expect(fixture.lease.drainPrompt?.()).rejects.toMatchObject({
      code: 'ACP_HOST_TOOL_NOT_DISPATCHED',
    })
    expect(() => fixture.lease.beginPrompt(new AbortController().signal)).not.toThrow()
    fixture.lease.endPrompt()
    await expect(fixture.lease.drainPrompt?.()).resolves.toBeUndefined()
  })

  it('does not abort an already-dispatched Host body when the ACP prompt ends naturally', async () => {
    const fixture = await setup()
    const prompt = new AbortController()
    fixture.lease.beginPrompt(prompt.signal)
    type ToolResult = Awaited<ReturnType<typeof fixture.execute>>
    let settle!: (value: ToolResult) => void
    fixture.execute.mockImplementationOnce(
      () =>
        new Promise<ToolResult>((resolve) => {
          settle = resolve
        }),
    )

    const call = fixture.client.callTool({ name: 'list_agents', arguments: {} })
    await vi.waitFor(() => expect(fixture.execute).toHaveBeenCalledOnce())
    fixture.lease.endPrompt({ stopReason: 'end_turn' })
    expect(fixture.execute.mock.calls[0]?.[0].signal.aborted).toBe(false)
    settle({ content: [{ type: 'text', text: 'completed after terminal response' }], isError: false } as ToolResult)

    await expect(call).resolves.toMatchObject({ isError: false })
    await expect(fixture.lease.drainPrompt?.()).resolves.toBeUndefined()
  })

  it('returns repeat-tool feedback immediately without exposing the original reminder context', async () => {
    const { lease, client, execute, agent } = await setup()
    lease.beginPrompt(new AbortController().signal)
    const reminder = createUserMessage({
      source: { kind: 'repeat-tool-reminder' } as never,
      content: [{ type: 'text', text: 'PRIVATE_REPEAT_REMINDER_BODY' }],
    })
    agent.inject.mockImplementationOnce((message) => agent.inbox.nextStep.push(message))
    execute.mockImplementationOnce(
      async () =>
        ({
          content: [{ type: 'text', text: 'tool result' }],
          isError: false,
          additionalContexts: [reminder],
        }) as never,
    )

    const result = await client.callTool({ name: 'list_agents', arguments: {} })
    const returnedText = result.content.map((item) => ('text' in item ? item.text : '')).join('')

    expect(agent.inject).toHaveBeenCalledWith(reminder)
    expect(agent.steer).not.toHaveBeenCalled()
    expect(returnedText).toContain('tool result\n\nDSH has queued feedback because this tool was repeated')
    expect(returnedText).toContain('Stop repeating the tool call')
    expect(returnedText).toContain('end this ACP response now')
    expect(returnedText).not.toContain('PRIVATE_REPEAT_REMINDER_BODY')
    agent.inbox.nextStep.splice(0)
    const next = await client.callTool({ name: 'list_agents', arguments: {} })
    expect(JSON.stringify(next)).toContain('Continue any unfinished work')
  })

  it.each([false, true])(
    'keeps the success of a dispatched peer while another feedback receipt is unresolved (peer feedback=%s)',
    async (withFeedback) => {
      const f = await setup(undefined, [], true, 'lead', true)
      for (const name of ['list_agents', 'subagent']) f.definitions.get(name).isConcurrencySafe = () => true
      const note = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
      const pending = note('uncertain')
      const peerNote = note('peer')
      const releasePeer = Promise.withResolvers<void>()
      const releaseRead = Promise.withResolvers<void>()
      const peerStarted = Promise.withResolvers<void>()
      const session = f.session as Session
      const read = session.readEvents.bind(session)
      const lookup = vi.spyOn(session, 'readEvents').mockImplementationOnce(async (from, to) => {
        await releaseRead.promise
        return read(from, to)
      })
      f.execute.mockImplementation(async ({ name }) => {
        if (name === 'subagent') {
          peerStarted.resolve()
          await releasePeer.promise
        }
        return {
          content: [{ type: 'text' as const, text: name + ' succeeded' }],
          isError: false,
          additionalContexts: name === 'list_agents' ? [pending] : withFeedback ? [peerNote] : [],
        }
      })
      f.agent.inject.mockImplementationOnce(() => {
        session.append('user/message', pending, { surfaceOp: 'append' })
        throw new Error('observer failed after commit')
      })
      f.lease.beginPrompt(new AbortController().signal)
      const peer = f.client.callTool({ name: 'subagent', arguments: {} })
      await peerStarted.promise
      const owner = f.client.callTool({ name: 'list_agents', arguments: {} })
      try {
        await vi.waitFor(() => expect(lookup).toHaveBeenCalledOnce())
        releasePeer.resolve()
        const result = await peer
        expect(result.isError).not.toBe(true)
        expect(result.content).toContainEqual({ type: 'text', text: 'subagent succeeded' })
        expect(f.lease.hasRetainedFeedback?.()).toBe(true)
      } finally {
        releasePeer.resolve()
        releaseRead.resolve()
        await Promise.allSettled([owner, peer])
      }
      expect((await owner).isError).not.toBe(true)
      expect(f.agent.inject.mock.calls).toEqual(withFeedback ? [[pending], [peerNote]] : [[pending]])
      expect(f.execute).toHaveBeenCalledTimes(2)
      expect(f.lease.hasRetainedFeedback?.()).toBe(false)
    },
  )

  it('retains feedback without retry when acceptance cannot be proven', async () => {
    const fixture = await setup()
    vi.spyOn(fixture.session, 'readEvents').mockImplementation(async () => {
      throw new Error('The Session acceptance evidence is unavailable')
    })
    fixture.lease.beginPrompt(new AbortController().signal)
    const context = createUserMessage({
      source: { kind: 'test' } as never,
      content: [{ type: 'text', text: 'retained feedback' }],
    })
    fixture.agent.inject.mockImplementationOnce(() => {
      throw new Error('inject failed but this Agent exposes no acceptance evidence')
    })
    fixture.execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'tool result' }],
      isError: false,
      additionalContexts: [context],
    } as never)

    const result = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    expect(result.isError).toBe(true)
    expect(fixture.agent.inject).toHaveBeenCalledOnce()
    const executionCountAfterFailure = fixture.execute.mock.calls.length
    expect(() => fixture.lease.beginPrompt(new AbortController().signal)).toThrowError(
      expect.objectContaining({ code: 'ACP_HOST_GENERATION_STILL_ACTIVE' }),
    )
    const rejectedFollowup = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    expect(rejectedFollowup.isError).toBe(true)
    expect(fixture.execute).toHaveBeenCalledTimes(executionCountAfterFailure)
    fixture.lease.endPrompt({ stopReason: 'end_turn' })
    await expect(fixture.lease.drainPrompt?.()).rejects.toMatchObject({
      code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
      remoteOutcomeKnown: true,
    })
    expect(fixture.lease.hasUncommittedFeedback?.()).toBe(true)
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(true)
    await expect(fixture.lease.flushHostFeedback?.()).rejects.toMatchObject({
      code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
    })
    expect(fixture.agent.inject).toHaveBeenCalledOnce()
    expect(fixture.lease.hasUncommittedFeedback?.()).toBe(true)
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(true)
  })

  it.each([false, true])(
    'retains later batch feedback in order until the first delivery is known (committed=%s)',
    async (committed) => {
      const fixture = await setup(undefined, [], true, 'lead', true)
      const session = fixture.session as Session
      const item = (text: string) => createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
      const first = item('first')
      const second = item('second')
      const deliveries: unknown[] = []
      fixture.lease.beginPrompt(new AbortController().signal)
      vi.spyOn(session, 'readEvents').mockRejectedValueOnce(new Error('temporary read failure'))
      fixture.agent.inject
        .mockImplementationOnce(() => {
          if (committed) {
            session.append('user/message', first, { surfaceOp: 'append' })
            deliveries.push(first)
          }
          throw new Error('uncertain first delivery')
        })
        .mockImplementation((message) => {
          deliveries.push(message)
        })
      fixture.execute.mockResolvedValueOnce({
        content: [],
        isError: false,
        additionalContexts: [first, second, second],
      } as never)
      const result = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
      expect(result.isError).toBe(true)
      expect(deliveries).toEqual(committed ? [first] : [])
      expect(fixture.lease.hasRetainedFeedback?.()).toBe(true)
      await Promise.all([fixture.lease.flushHostFeedback!(), fixture.lease.flushHostFeedback!()])
      await fixture.lease.flushHostFeedback!()
      expect(deliveries).toEqual([first, second])
      expect(fixture.lease.hasRetainedFeedback?.()).toBe(false)
      expect(fixture.execute).toHaveBeenCalledOnce()
    },
  )

  it('publishes the shared recovery before a history reader can synchronously reenter flush', async () => {
    const fixture = await setup(undefined, [], true, 'lead', true)
    const session = fixture.session as Session
    const read = session.readEvents.bind(session)
    let nested: Promise<void> | undefined
    const observed = vi.spyOn(session, 'readEvents').mockImplementationOnce((from, to) => {
      nested = fixture.lease.flushHostFeedback!()
      return read(from, to)
    })
    fixture.lease.beginPrompt(new AbortController().signal)
    fixture.agent.inject.mockImplementationOnce(() => {
      throw new Error('failed before commit')
    })
    const context = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'one' }] })
    fixture.execute.mockResolvedValueOnce({ content: [], isError: false, additionalContexts: [context] } as never)
    const result = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    await nested
    expect(result.isError).not.toBe(true)
    expect(observed).toHaveBeenCalledOnce()
    expect(fixture.agent.inject).toHaveBeenCalledTimes(2)
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(false)
  })

  it.each(['inbox', 'history', 'spliced', 'replaced', 'registry', 'short', 'wrong-seq'] as const)(
    'rechecks a failed inject after an asynchronous feedback read (%s)',
    async (scenario) => {
      const fixture = await setup(undefined, [], true, 'lead', true)
      const session = fixture.session as Session
      const context = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'held' }] })
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const read = session.readEvents.bind(session)
      const baseline = session.seq
      const observe = vi.spyOn(session, 'readEvents').mockImplementationOnce(async (from, to) => {
        const events = await read(from, to)
        entered.resolve()
        await release.promise
        if (scenario === 'short') return []
        if (scenario === 'wrong-seq') return [events[0]!, events[0]!]
        return events
      })
      fixture.lease.beginPrompt(new AbortController().signal)
      fixture.agent.inject.mockImplementationOnce(() => {
        if (scenario === 'short' || scenario === 'wrong-seq') {
          session.append('step/end', { turn: 1, step: 1 })
          session.append('step/start', { turn: 1, step: 2 })
        }
        if (scenario === 'spliced')
          session.append('agent/inbox/spliced', { target: 'next-step', start: 0, inserted: [context] })
        throw new Error('uncertain inject')
      })
      const followup = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'next' }] })
      const additionalContexts = scenario === 'replaced' ? [context, followup] : [context]
      fixture.execute.mockResolvedValueOnce({ content: [], isError: false, additionalContexts } as never)
      const response = fixture.client.callTool({ name: 'list_agents', arguments: {} })
      const replacement = { ...fixture.agent, inject: vi.fn() }
      try {
        await Promise.race([entered.promise, response])
        expect(observe).toHaveBeenCalledWith(baseline, session.seq)
        if (scenario === 'inbox') fixture.agent.inbox.nextTurn.push(context)
        if (scenario === 'history') session.append('user/message', context, { surfaceOp: 'append' })
        if (scenario === 'replaced') fixture.replaceCurrentAgent(replacement)
        if (scenario === 'registry') delete fixture.services.sessions
      } finally {
        release.resolve()
      }
      const result = await response
      expect(fixture.agent.inject).toHaveBeenCalledOnce()
      expect(replacement.inject).not.toHaveBeenCalled()
      if (scenario === 'inbox' || scenario === 'spliced') expect(result.isError).not.toBe(true)
      else {
        expect(result.isError).toBe(true)
        expect(fixture.lease.hasRetainedFeedback?.()).toBe(true)
        if (scenario === 'registry') {
          await expect(fixture.lease.flushHostFeedback!()).rejects.toMatchObject({
            code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
          })
          expect(fixture.agent.inject).toHaveBeenCalledOnce()
          fixture.services.sessions = { get: () => session }
        }
        await fixture.lease.flushHostFeedback!()
      }
      expect(replacement.inject.mock.calls).toEqual(scenario === 'replaced' ? [[context], [followup]] : [])
      expect(fixture.agent.inject).toHaveBeenCalledTimes(['short', 'wrong-seq', 'registry'].includes(scenario) ? 2 : 1)
      expect(fixture.lease.hasRetainedFeedback?.()).toBe(false)
      expect(fixture.execute).toHaveBeenCalledOnce()
    },
  )

  it.each(['same', 'replaced'] as const)(
    'joins concurrent feedback flushes and revalidates the restored owner after reading (%s)',
    async (scenario) => {
      const fixture = await setup(undefined, [], true, 'lead', true)
      const context = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'pending' }] })
      fixture.lease.beginPrompt(new AbortController().signal)
      fixture.agent.inject.mockImplementation(() => {
        throw new Error('offline')
      })
      fixture.execute.mockResolvedValueOnce({ content: [], isError: false, additionalContexts: [context] } as never)
      await fixture.client.callTool({ name: 'list_agents', arguments: {} })
      expect(fixture.lease.hasRetainedFeedback?.()).toBe(true)
      const session = restoreFeedbackSession(fixture.session as Session)
      const target = { ...fixture.agent, session, inject: vi.fn() }
      fixture.replaceCurrentAgent(target)
      const entered = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const read = session.readEvents.bind(session)
      const observe = vi.spyOn(session, 'readEvents').mockImplementationOnce(async (from, to) => {
        const events = await read(from, to)
        entered.resolve()
        await release.promise
        return events
      })
      const other = { ...target, inject: vi.fn() }
      const both = Promise.allSettled([fixture.lease.flushHostFeedback!(), fixture.lease.flushHostFeedback!()])
      try {
        await Promise.race([entered.promise, both])
        expect(observe).toHaveBeenCalledOnce()
        if (scenario === 'replaced') fixture.replaceCurrentAgent(other)
      } finally {
        release.resolve()
      }
      const status = scenario === 'same' ? 'fulfilled' : 'rejected'
      expect((await both).map((result) => result.status)).toEqual([status, status])
      expect(fixture.lease.hasRetainedFeedback?.()).toBe(scenario === 'replaced')
      expect(target.inject).toHaveBeenCalledTimes(scenario === 'same' ? 1 : 0)
      expect(other.inject).not.toHaveBeenCalled()
      if (scenario === 'replaced') {
        await fixture.lease.flushHostFeedback!()
        expect(other.inject).toHaveBeenCalledExactlyOnceWith(context)
      }
      expect(fixture.execute).toHaveBeenCalledOnce()
    },
  )

  it('retries retained feedback through an Agent restored from the same native Session prefix', async () => {
    const fixture = await setup(undefined, [], true, 'lead', true)
    fixture.lease.beginPrompt(new AbortController().signal)
    const context = createUserMessage({
      source: { kind: 'test' } as never,
      content: [{ type: 'text', text: 'retained feedback for the same session' }],
    })
    fixture.agent.inject.mockImplementation(() => {
      throw new Error('transient inject failure')
    })
    fixture.execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'tool result' }],
      isError: false,
      additionalContexts: [context],
    } as never)

    const result = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    expect(result.isError).toBe(true)
    const replacement = {
      id: 'lead',
      session: restoreFeedbackSession(fixture.session as Session),
      inbox: { nextStep: [], nextTurn: [] },
      steer: vi.fn(),
      inject: vi.fn(),
    }
    fixture.replaceCurrentAgent(replacement as never)

    await fixture.lease.flushHostFeedback?.()
    expect(replacement.inject).toHaveBeenCalledWith(context)
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(false)
  })

  it('retries continuity proof from the original append-only Session after one snapshot read fails', async () => {
    const fixture = await setup(undefined, [], true, 'lead', true)
    const originalSession = fixture.session as Session
    const nativeRead = originalSession.readEvents.bind(originalSession)
    let failBaselineReadOnce = true
    vi.spyOn(originalSession, 'readEvents').mockImplementation(
      async (from = SessionLogOffset(0), to = originalSession.seq) => {
        if (from === SessionLogOffset(0) && to === SessionLogOffset(3) && failBaselineReadOnce) {
          failBaselineReadOnce = false
          throw new Error('temporary native snapshot read failure')
        }
        return nativeRead(from, to)
      },
    )
    fixture.lease.beginPrompt(new AbortController().signal)
    const context = createUserMessage({
      source: { kind: 'test' } as never,
      content: [{ type: 'text', text: 'retained feedback after temporary proof failure' }],
    })
    fixture.agent.inject.mockImplementation(() => {
      throw new Error('inject remains unconfirmed')
    })
    fixture.execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'tool result' }],
      isError: false,
      additionalContexts: [context],
    } as never)

    const result = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    expect(result.isError).toBe(true)
    expect(fixture.agent.inject).toHaveBeenCalledTimes(2)
    fixture.lease.endPrompt({ stopReason: 'end_turn' })
    await expect(fixture.lease.drainPrompt?.()).rejects.toMatchObject({
      code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
    })

    const replacement = {
      id: 'lead',
      session: restoreFeedbackSession(originalSession),
      inbox: { nextStep: [], nextTurn: [] },
      steer: vi.fn(),
      inject: vi.fn(),
    }
    fixture.replaceCurrentAgent(replacement as never)
    await fixture.lease.flushHostFeedback?.()

    expect(replacement.inject).toHaveBeenCalledWith(context)
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(false)
  })

  it('does not reinject feedback already present in a restored native Session', async () => {
    const fixture = await setup(undefined, [], true, 'lead', true)
    const originalSession = fixture.session as Session
    fixture.lease.beginPrompt(new AbortController().signal)
    const context = createUserMessage({
      source: { kind: 'test' } as never,
      content: [{ type: 'text', text: 'commit before observer failure' }],
    })
    const nativeRead = originalSession.readEvents.bind(originalSession)
    const originalBoundary = originalSession.seq
    vi.spyOn(originalSession, 'readEvents').mockImplementation(
      async (from = SessionLogOffset(0), to = originalSession.seq) => {
        if (from === originalBoundary && to > from) return []
        return nativeRead(from, to)
      },
    )
    fixture.agent.inject.mockImplementationOnce(() => {
      originalSession.append('user/message', context as never, { surfaceOp: 'append' })
      throw new Error('post-commit observer failed')
    })
    fixture.execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'tool result' }],
      isError: false,
      additionalContexts: [context],
    } as never)

    const result = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    expect(result.isError).toBe(true)
    expect(fixture.agent.inject).toHaveBeenCalledOnce()
    fixture.lease.endPrompt({ stopReason: 'end_turn' })
    await expect(fixture.lease.drainPrompt?.()).rejects.toMatchObject({
      code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
    })

    const replacement = {
      id: 'lead',
      session: restoreFeedbackSession(originalSession),
      inbox: { nextStep: [], nextTurn: [] },
      steer: vi.fn(),
      inject: vi.fn(),
    }
    fixture.replaceCurrentAgent(replacement as never)
    await fixture.lease.flushHostFeedback?.()

    expect(replacement.inject).not.toHaveBeenCalled()
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(false)
  })

  it.each(['prefix', 'header'] as const)(
    'rejects a same-id same-sequence restored Session with a different %s',
    async (difference) => {
      const fixture = await setup(undefined, [], true, 'lead', true)
      const originalSession = fixture.session as Session
      fixture.lease.beginPrompt(new AbortController().signal)
      const context = createUserMessage({
        source: { kind: 'test' } as never,
        content: [{ type: 'text', text: 'retained feedback across restart' }],
      })
      fixture.agent.inject.mockImplementation(() => {
        throw new Error('inject remains unconfirmed')
      })
      fixture.execute.mockResolvedValueOnce({
        content: [{ type: 'text', text: 'tool result' }],
        isError: false,
        additionalContexts: [context],
      } as never)

      const result = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
      expect(result.isError).toBe(true)
      fixture.lease.endPrompt({ stopReason: 'end_turn' })
      await expect(fixture.lease.drainPrompt?.()).rejects.toMatchObject({
        code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
      })

      const events = originalSession.snapshotEvents().map((event) => structuredClone(event))
      let header = originalSession.header
      if (difference === 'prefix') {
        const openingIndex = events.findIndex((event) => event.type === 'turn/start')
        const opening = events[openingIndex] as SessionEvent<'turn/start'>
        events[openingIndex] = { ...opening, time: opening.time + 1 }
      } else header = { ...originalSession.header, cwd: '/different-native-session-header' }
      const differentSession = restoreFeedbackSession(originalSession, events, header, 'detached')
      expect(differentSession.id).toBe(originalSession.id)
      expect(differentSession.seq).toBe(originalSession.seq + 1)
      const replacement = {
        id: 'lead',
        session: differentSession,
        inbox: { nextStep: [], nextTurn: [] },
        steer: vi.fn(),
        inject: vi.fn(),
      }
      fixture.replaceCurrentAgent(replacement as never)

      await expect(fixture.lease.flushHostFeedback?.()).rejects.toMatchObject({
        code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
      })
      expect(replacement.inject).not.toHaveBeenCalled()
      expect(fixture.lease.hasRetainedFeedback?.()).toBe(true)
    },
  )

  it('hashes own __proto__ JSON fields when validating restored session history', async () => {
    const leftSource = JSON.parse('{"kind":"user","metadata":{"__proto__":{"marker":"left"}}}')
    const rightSource = JSON.parse('{"kind":"user","metadata":{"__proto__":{"marker":"right"}}}')
    const originalSession = createFeedbackSession(leftSource)
    const fixture = await setup(undefined, [], true, 'lead', true, originalSession)
    fixture.lease.beginPrompt(new AbortController().signal)
    const context = createUserMessage({
      source: { kind: 'test' } as never,
      content: [{ type: 'text', text: 'retained feedback with JSON extension' }],
    })
    fixture.agent.inject.mockImplementation(() => {
      throw new Error('inject remains unconfirmed')
    })
    fixture.execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'tool result' }],
      isError: false,
      additionalContexts: [context],
    } as never)
    const result = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    expect(result.isError).toBe(true)
    fixture.lease.endPrompt({ stopReason: 'end_turn' })
    await expect(fixture.lease.drainPrompt?.()).rejects.toMatchObject({
      code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
    })

    const events = originalSession.snapshotEvents().map((event) => structuredClone(event))
    const userEventIndex = events.findLastIndex((event) => event.type === 'user/message')
    const userEvent = events[userEventIndex] as SessionEvent<'user/message'>
    events[userEventIndex] = { ...userEvent, data: { ...userEvent.data, source: rightSource as never } }
    const differentSession = restoreFeedbackSession(originalSession, events, originalSession.header, 'detached')
    expect(differentSession.id).toBe(originalSession.id)
    expect(differentSession.seq).toBe(originalSession.seq + 1)
    const replacement = {
      id: 'lead',
      session: differentSession,
      inbox: { nextStep: [], nextTurn: [] },
      steer: vi.fn(),
      inject: vi.fn(),
    }
    fixture.replaceCurrentAgent(replacement as never)
    await expect(fixture.lease.flushHostFeedback?.()).rejects.toMatchObject({
      code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
    })
    expect(replacement.inject).not.toHaveBeenCalled()
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(true)
  })

  it('never sends retained feedback to an Agent with a different native Session', async () => {
    const fixture = await setup(undefined, [], true, 'lead', true)
    fixture.lease.beginPrompt(new AbortController().signal)
    const context = createUserMessage({
      source: { kind: 'test' } as never,
      content: [{ type: 'text', text: 'retained feedback for the original session' }],
    })
    fixture.agent.inject.mockImplementation(() => {
      throw new Error('transient inject failure')
    })
    fixture.execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'tool result' }],
      isError: false,
      additionalContexts: [context],
    } as never)

    const result = await fixture.client.callTool({ name: 'list_agents', arguments: {} })
    expect(result.isError).toBe(true)
    const replacement = {
      id: 'lead',
      session: { seq: 0, readEvents: vi.fn(async () => []) },
      inbox: { nextStep: [], nextTurn: [] },
      steer: vi.fn(),
      inject: vi.fn(),
    }
    fixture.replaceCurrentAgent(replacement as never)

    await expect(fixture.lease.flushHostFeedback?.()).rejects.toMatchObject({
      code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
    })
    expect(replacement.inject).not.toHaveBeenCalled()
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(true)
  })

  it.each([{ kind: 'team-message' }, { kind: 'agent-message', form: 'relay', senderSessionId: 'teammate' }])(
    'defers wait_agent before Host execution when a peer message is queued (%j)',
    async (source) => {
      const events: LiveDiagnosticEvent[] = []
      const diagnosticTrace = recordBridgeEvents(events)
      const { lease, client, execute, agent } = await setup(
        undefined,
        [],
        true,
        'lead',
        false,
        undefined,
        diagnosticTrace,
      )
      lease.beginPrompt(new AbortController().signal)
      const queuedReply = createUserMessage({
        source: source as never,
        content: [{ type: 'text', text: 'PRIVATE_QUEUED_TEAM_REPLY' }],
      })
      agent.inbox.nextStep.push(queuedReply)

      const result = await client.callTool({ name: 'wait_agent', arguments: { timeout_ms: 60_000 } })
      const returnedText = result.content.map((item) => ('text' in item ? item.text : '')).join('\n')

      expect(result.isError).toBe(true)
      expect(returnedText).toContain('A Team message is already queued for this caller')
      expect(returnedText).toContain('DSH did not execute wait_agent')
      expect(returnedText).toContain('End this ACP response now')
      expect(returnedText).not.toContain('no-active-peer')
      expect(returnedText).not.toContain('PRIVATE_QUEUED_TEAM_REPLY')
      expect(execute).not.toHaveBeenCalled()
      expect(agent.inbox.nextStep).toEqual([queuedReply])
      expect(
        events.filter((event) => event.type === 'host-execute/start' || event.type === 'host-execute/settled'),
      ).toEqual([])
      expect(events.map((event) => event.type)).not.toContain('team-message/receipt')
      expect(events.find((event) => event.type === 'mcp-handler/returned')).toMatchObject({
        type: 'mcp-handler/returned',
        tool: 'wait_agent',
        resultStatus: 'error',
        handlerIsError: true,
        inboxSnapshotStage: 'before-host-call',
        nextStepTeamMessageCount: 1,
      })
      expect(events.find((event) => event.type === 'mcp-handler/returned')).not.toHaveProperty('hostCallId')
      agent.inbox.nextStep.splice(0)
      const calls = await Promise.all([
        client.callTool({ name: 'list_agents', arguments: {} }),
        client.callTool({ name: 'team_task_list', arguments: {} }),
      ])
      expect(calls.map((call) => call.isError)).toEqual([false, false])
      expect(calls.filter((call) => JSON.stringify(call).includes('Continue any unfinished work'))).toHaveLength(1)
    },
  )

  it.each([
    { kind: 'agent-message', form: 'notice', senderSessionId: 'teammate' },
    { kind: 'agent-message', form: 'relay' },
    { kind: 'agent-message', form: 'relay', senderSessionId: '' },
    { kind: 'subagent-settled', form: 'notice', senderSessionId: 'teammate' },
  ])('does not treat unrelated or incomplete Agent sources as pending peer messages (%j)', async (source) => {
    const { lease, client, execute, agent } = await setup()
    lease.beginPrompt(new AbortController().signal)
    agent.inbox.nextStep.push(
      createUserMessage({
        source: source as never,
        content: [{ type: 'text', text: 'not a peer relay' }],
      }),
    )
    const result = await client.callTool({ name: 'wait_agent', arguments: { timeout_ms: 1 } })
    expect(result.isError).not.toBe(true)
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('executes wait_agent normally when no Team message is queued', async () => {
    const { lease, client, execute } = await setup()
    lease.beginPrompt(new AbortController().signal)

    const result = await client.callTool({ name: 'wait_agent', arguments: { timeout_ms: 1 } })

    expect(result.isError).not.toBe(true)
    expect(execute).toHaveBeenCalledTimes(1)
    expect(execute.mock.calls[0]?.[0]).toMatchObject({ name: 'wait_agent' })
  })

  it('accepts the legacy initialize revision over Node Streamable HTTP', async () => {
    const { server, lease } = await setup()
    lease.beginPrompt(new AbortController().signal)
    const response = await fetch(server.url, {
      method: 'POST',
      headers: { accept: 'application/json, text/event-stream', 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'initialize',
        params: {
          protocolVersion: '2025-03-26',
          capabilities: {},
          clientInfo: { name: 'legacy-wire-fixture', version: '1' },
        },
      }),
    })
    expect(response.status).toBe(200)
    expect(response.headers.get('content-type')).toContain('application/json')
    expect(await response.json()).toMatchObject({ result: { protocolVersion: '2025-03-26' } })
    const listed = await rawMcp(server, { id: 2, method: 'tools/list', params: {} }, '2025-03-26')
    expect(await listed.json()).toMatchObject({
      result: { tools: expect.arrayContaining([expect.objectContaining({ name: 'list_agents' })]) },
    })
    const called = await rawMcp(
      server,
      { id: 3, method: 'tools/call', params: { name: 'list_agents', arguments: {} } },
      '2025-03-26',
    )
    expect(await called.json()).toMatchObject({
      result: { isError: false, content: [{ type: 'text', text: 'list_agents' }] },
    })
  })
  it('requires approval for advertised tools and restricts native execution to current registrations', async () => {
    const { ctx, client, lease, name, permission, tools, execute, definitions } = await setup(
      undefined,
      ['project_lookup'],
      false,
    )
    expect(tools).toHaveLength(1)
    expect(name).toBe('project_lookup')
    lease.beginPrompt(new AbortController().signal)
    const inspected = await lease.inspectPermission!(permission(name))
    expect(inspected).toMatchObject({ reason: 'approval-required', toolName: name })
    expect(inspected.response).toBeUndefined()
    await client.callTool({ name, arguments: { query: 'test' } })
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'project_lookup', arguments: { query: 'test' } }),
    )
    expect((await client.callTool({ name: 'bash' })).isError).toBe(true)
    const dshToolBridgeKey = createDshToolBridgeKey()
    const schemas = [{ name: 'project_lookup', description: 'project_lookup', parameters: { type: 'object' } }]
    const key = dshToolBridgeKey(ctx, 'lead', schemas)
    expect(dshToolBridgeKey(ctx, 'lead', schemas)).toBe(key)
    definitions.set('project_lookup', { name: 'project_lookup' })
    expect(dshToolBridgeKey(ctx, 'lead', schemas)).not.toBe(key)
    execute.mockClear()
    expect(await client.callTool({ name })).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'ACP_TEAM_TOOL_UNAVAILABLE' }],
    })
    expect(execute).not.toHaveBeenCalled()
  })
  it('discovers added tools on reconnection and revokes a removed or restricted capability', async () => {
    const { ctx, lease, client, name, hidden, definitions, listeners } = await setup(undefined, ['present'], false)
    const dshToolBridgeKey = createDshToolBridgeKey()
    const beforeSchemas = [{ name: 'present', description: 'present', parameters: { type: 'object', properties: {} } }]
    const before = dshToolBridgeKey(ctx, 'lead', beforeSchemas)
    definitions.set('new_plugin', { name: 'new_plugin', description: 'New plugin', parameters: { type: 'object' } })
    const nextSchemas = [
      ...beforeSchemas,
      { name: 'new_plugin', description: 'New plugin', parameters: { type: 'object' } },
    ]
    expect(dshToolBridgeKey(ctx, 'lead', nextSchemas)).not.toBe(before)
    // New tools join the next connection; the current advertised capability stays stable.
    expect((await client.listTools()).tools).toHaveLength(1)
    const next = (await createDshToolBridge(ctx, 'lead', { mcpCapabilities: { http: true } }, undefined, nextSchemas))!
    cleanup.push(() => next.close())
    const nextServer = next.servers[0]!
    if (!('url' in nextServer)) throw new Error('Expected HTTP')
    const nextClient = new Client({ name: 'next', version: '1' })
    await nextClient.connect(new StreamableHTTPClientTransport(new URL(nextServer.url)))
    cleanup.push(() => nextClient.close())
    expect((await nextClient.listTools()).tools.map((tool) => tool.name)).toEqual(['new_plugin', 'present'])
    hidden.add('present')
    listeners.get('tools/change')!()
    // The newer connection keeps its remaining tool; the older one advertised nothing else.
    expect(next.signal.aborted).toBe(false)
    expect((await nextClient.listTools()).tools.map((tool) => tool.name)).toEqual(['new_plugin'])
    lease.beginPrompt(new AbortController().signal)
    expect(await client.callTool({ name })).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'ACP_TEAM_TOOL_UNAVAILABLE' }],
    })
  })

  it.each([undefined, 'antigravity'])(
    'classifies unrelated native %s permissions independently from a closed bridge',
    async (wireProfile) => {
      const fixture = await setup(wireProfile, ['present'], false)
      fixture.lease.beginPrompt(new AbortController().signal)
      await fixture.lease.close()
      const native = {
        ...fixture.permission(),
        toolCall: {
          toolCallId: 'native-command',
          kind: 'execute' as const,
          title: 'Run command',
          rawInput: { CommandLine: 'printf native', Cwd: '/workspace' },
        },
      }
      expect(await fixture.lease.inspectPermission!(native)).toMatchObject({ reason: 'identity-unmatched' })
      const owned =
        wireProfile === 'antigravity'
          ? {
              ...native,
              toolCall: { ...native.toolCall, _meta: { mcp: { server: fixture.server.name, tool: 'present' } } },
            }
          : fixture.permission('present')
      expect(await fixture.lease.inspectPermission!(owned)).toMatchObject({ reason: 'inactive-connection' })
    },
  )

  it.each(['tool-restriction', 'definition-replacement', 'resync'] as const)(
    'keeps the connection on %s, refusing only the changed tool and cancelling only revoked work',
    async (cause) => {
      const fixture = await setup(undefined, ['present', 'todo_write'], false)
      fixture.lease.beginPrompt(new AbortController().signal)
      const started = Promise.withResolvers<AbortSignal>()
      const released = Promise.withResolvers<void>()
      fixture.execute.mockImplementationOnce(async (input) => {
        started.resolve(input.signal)
        await released.promise
        return { content: [{ type: 'text', text: 'accepted call settled' }], isError: false }
      })
      const call = fixture.client.callTool({ name: 'present', arguments: {} })
      const bodySignal = await started.promise
      if (cause === 'tool-restriction') {
        fixture.hidden.add('present')
        fixture.listeners.get('tools/change')!()
      } else if (cause === 'definition-replacement') {
        fixture.definitions.set('present', { ...fixture.definitions.get('present') })
        fixture.listeners.get('tools/change')!()
      } else {
        // An MCP client resync withdraws a registration and publishes a new object, notifying each time.
        fixture.hidden.add('present')
        fixture.listeners.get('tools/change')!()
        fixture.hidden.delete('present')
        fixture.definitions.set('present', { ...fixture.definitions.get('present') })
        fixture.listeners.get('tools/change')!()
      }
      await Promise.resolve()
      expect(fixture.lease.signal.aborted).toBe(false)
      // A revoked tool's accepted call is cancelled; a republished one keeps running.
      expect(bodySignal.aborted).toBe(cause === 'tool-restriction')
      released.resolve()
      expect(await call).toMatchObject({ content: [{ type: 'text', text: 'accepted call settled' }] })
      // The changed tool is unavailable for the rest of this connection and cannot be approved.
      expect(await fixture.client.callTool({ name: 'present', arguments: {} })).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'ACP_TEAM_TOOL_UNAVAILABLE' }],
      })
      expect(await fixture.lease.inspectPermission!(fixture.permission('present'))).toMatchObject({
        reason: 'invalid-tool-name',
        toolName: 'present',
        response: { outcome: { outcome: 'cancelled' } },
      })
      expect(fixture.execute).toHaveBeenCalledOnce()
      // Unrelated tools keep working and remain approvable; their accepted calls are never cancelled.
      const other = Promise.withResolvers<AbortSignal>()
      const otherReleased = Promise.withResolvers<void>()
      fixture.execute.mockImplementationOnce(async (input) => {
        other.resolve(input.signal)
        await otherReleased.promise
        return { content: [{ type: 'text', text: 'other settled' }], isError: false }
      })
      const otherCall = fixture.client.callTool({ name: 'todo_write', arguments: {} })
      const otherSignal = await other.promise
      fixture.listeners.get('tools/change')!()
      await Promise.resolve()
      expect(otherSignal.aborted).toBe(false)
      otherReleased.resolve()
      expect((await otherCall).isError).not.toBe(true)
      expect((await fixture.client.callTool({ name: 'todo_write', arguments: {} })).isError).not.toBe(true)
      expect(await fixture.lease.inspectPermission!(fixture.permission('todo_write'))).toMatchObject({
        reason: 'approval-required',
      })
      expect((await fixture.client.listTools()).tools.map((tool) => tool.name)).toEqual(['todo_write'])
    },
  )

  it('never revives a withdrawn advertised owner when the same registration returns', async () => {
    const fixture = await setup(undefined, ['present', 'other'], false)
    fixture.lease.beginPrompt(new AbortController().signal)
    const request = fixture.permission('present')
    expect(await fixture.lease.inspectPermission!(request)).toMatchObject({ reason: 'approval-required' })
    const targetSignal = fixture.lease.permissionSignal!(request)!
    const registration = fixture.definitions.get('present')
    fixture.hidden.add('present')
    fixture.listeners.get('tools/change')!()
    fixture.hidden.delete('present')
    fixture.listeners.get('tools/change')!()

    expect(fixture.definitions.get('present')).toBe(registration)
    expect(targetSignal.aborted).toBe(true)
    expect(fixture.lease.validatePermissionDecision!(request)).toBe(false)
    expect(fixture.lease.needsRefresh!()).toBe(true)
    expect(fixture.lease.signal.aborted).toBe(false)
    expect((await fixture.client.listTools()).tools.map((tool) => tool.name)).toEqual(['other'])
    expect(await fixture.client.callTool({ name: 'present', arguments: {} })).toMatchObject({ isError: true })
    expect((await fixture.client.callTool({ name: 'other', arguments: {} })).isError).not.toBe(true)
    expect(fixture.execute).toHaveBeenCalledOnce()
  })

  it('keeps an empty withdrawn directory connected without admitting its old tools', async () => {
    const fixture = await setup('antigravity', ['present'], false)
    fixture.lease.beginPrompt(new AbortController().signal)
    fixture.hidden.add('present')
    fixture.listeners.get('tools/change')!()
    expect(fixture.lease.signal.aborted).toBe(false)
    expect((await fixture.client.listTools()).tools).toEqual([])
    expect(await fixture.client.callTool({ name: 'present' })).toMatchObject({ isError: true })
  })

  it.each([['present'], ['present', 'todo_write']])(
    'drains accepted work through a complete %j resync and admits replacements only on a fresh connection',
    async (...names: string[]) => {
      const f = await setup(undefined, names, false)
      const key = createDshToolBridgeKey()
      const schemas = [...f.definitions.values()]
      const before = key(f.ctx, 'lead', schemas)
      f.lease.beginPrompt(new AbortController().signal)
      const started = Promise.withResolvers<AbortSignal>()
      const released = Promise.withResolvers<void>()
      f.execute.mockImplementationOnce(async (input) => {
        started.resolve(input.signal)
        await released.promise
        return { content: [{ type: 'text', text: 'accepted before resync' }], isError: false }
      })
      const accepted = f.client.callTool({ name: 'present', arguments: {} })
      const body = await started.promise
      try {
        for (const name of names) {
          f.hidden.add(name)
          f.listeners.get('tools/change')!()
        }
        for (const name of names) {
          f.hidden.delete(name)
          f.definitions.set(name, { ...f.definitions.get(name) })
          f.listeners.get('tools/change')!()
        }
        await Promise.resolve()
        expect(f.lease.signal.aborted).toBe(false)
        expect(body.aborted).toBe(false)
        expect(f.lease.hasPendingCalls!()).toBe(true)
        expect((await f.client.listTools()).tools).toEqual([])
        expect(key(f.ctx, 'lead', schemas)).not.toBe(before)
      } finally {
        released.resolve()
      }
      expect(await accepted).toMatchObject({ content: [{ type: 'text', text: 'accepted before resync' }] })
      expect(await f.client.callTool({ name: 'present' })).toMatchObject({
        isError: true,
        content: [{ type: 'text', text: 'ACP_TEAM_TOOL_UNAVAILABLE' }],
      })
      expect(await f.lease.inspectPermission!(f.permission('present'))).toMatchObject({ reason: 'invalid-tool-name' })
      f.lease.endPrompt({ stopReason: 'end_turn' })
      await f.lease.drainPrompt!()
      const next = (await createDshToolBridge(f.ctx, 'lead', { mcpCapabilities: { http: true } }, undefined, schemas))!
      cleanup.push(() => next.close())
      const server = next.servers[0]!
      if (!('url' in server)) throw new Error('Expected HTTP')
      const client = new Client({ name: 'refreshed-directory', version: '1' })
      cleanup.push(() => client.close())
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
      next.beginPrompt(new AbortController().signal)
      expect((await client.callTool({ name: 'present' })).isError).not.toBe(true)
      expect(f.execute).toHaveBeenCalledTimes(2)
    },
  )

  it('requires a fresh directory after a restriction is lifted with the same definition and schema', async () => {
    const f = await setup(undefined, ['present'], false)
    const key = createDshToolBridgeKey()
    const schemas = [...f.definitions.values()]
    const before = key(f.ctx, 'lead', schemas)
    f.lease.beginPrompt(new AbortController().signal)
    expect(f.lease.needsRefresh!()).toBe(false)
    f.hidden.add('present')
    f.listeners.get('tools/change')!()
    f.hidden.delete('present')
    f.listeners.get('tools/change')!()
    expect(key(f.ctx, 'lead', schemas)).toBe(before)
    expect(f.lease.signal.aborted).toBe(false)
    expect(f.lease.needsRefresh!()).toBe(true)
    expect((await f.client.callTool({ name: 'present' })).isError).toBe(true)
    f.lease.endPrompt({ stopReason: 'end_turn' })
    await f.lease.drainPrompt!()
    const next = (await createDshToolBridge(f.ctx, 'lead', { mcpCapabilities: { http: true } }, undefined, schemas))!
    cleanup.push(() => next.close())
    expect(next.needsRefresh!()).toBe(false)
    next.beginPrompt(new AbortController().signal)
    expect(
      await next.inspectPermission!({
        ...f.permission(),
        toolCall: { toolCallId: 'new-directory', name: `mcp__${next.servers[0]!.name}__present` },
      }),
    ).toMatchObject({ reason: 'approval-required' })
  })

  it.each(['tools', 'agents'] as const)(
    'closes the transport when the owning %s service disappears',
    async (service) => {
      const f = await setup(undefined, ['present'], false)
      f.lease.beginPrompt(new AbortController().signal)
      delete f.services[service]
      f.listeners.get('internal/service')!(service)
      expect(f.lease.signal.aborted).toBe(true)
    },
  )

  it('redacts and bounds batch diagnostics without serializing arbitrary cause properties', async () => {
    const f = await setup(undefined, ['present'], false)
    const warn = vi.fn()
    Object.assign(f.ctx, { logger: { warn, error: vi.fn() } })
    const cause = Object.assign(new Error(`Authorization: Bearer audit_secret_123\n${'x'.repeat(2000)}`), {
      request: { env: { API_KEY: 'audit_env_secret_456' }, prompt: 'private prompt must not enter diagnostics' },
    })
    f.execute.mockRejectedValueOnce(
      new ToolBatchExecutionError(cause, { results: [], additionalContexts: [], concluded: false }),
    )
    f.lease.beginPrompt(new AbortController().signal)
    const result = await f.client.callTool({ name: 'present', arguments: {} })
    expect(result).toMatchObject({ isError: true })
    const content = result.content as Array<{ type: string; text: string }>
    expect(content[0]!.text).toContain('Tool batch execution failed: Authorization:')
    expect(content[0]!.text.length).toBeLessThanOrEqual(1000)
    expect(warn).toHaveBeenCalledOnce()
    expect(warn.mock.calls[0]).toHaveLength(1)
    const logged = warn.mock.calls[0]![0] as string
    expect(logged).toContain('operation=tool-execute result=batch-failed')
    expect(logged.length).toBeLessThan(1200)
    for (const text of [content[0]!.text, logged]) {
      expect(text).not.toContain('audit_secret_123')
      expect(text).not.toContain('audit_env_secret_456')
      expect(text).not.toContain('private prompt')
      expect(text).not.toContain('\n')
    }
  })

  it.each(['teams-unload'] as const)(
    'cancels immediately on %s while delivering an admitted MCP call response before transport closure',
    async (cause) => {
      const fixture = await setup('antigravity', ['present'], true)
      fixture.lease.beginPrompt(new AbortController().signal)
      const started = Promise.withResolvers<AbortSignal>()
      const released = Promise.withResolvers<void>()
      fixture.execute.mockImplementationOnce(async (input) => {
        started.resolve(input.signal)
        await released.promise
        return { content: [{ type: 'text', text: 'Host observed cancellation' }], isError: true }
      })
      const call = fixture.client.callTool({ name: 'present', arguments: {} })
      const observedCall = call.then(
        (result) => ({ result }),
        (error: unknown) => ({ error }),
      )
      const bodySignal = await started.promise
      expect(cause).toBe('teams-unload')
      delete fixture.services.subagents
      fixture.listeners.get('internal/service')!('subagents')
      expect.soft(fixture.lease.signal.aborted).toBe(true)
      expect.soft(bodySignal.aborted).toBe(true)
      let closed = false
      const closing = fixture.lease.close().then(() => {
        closed = true
      })
      expect(closed).toBe(false)
      released.resolve()
      expect(await observedCall).toMatchObject({
        result: { isError: true, content: [{ type: 'text', text: 'Host observed cancellation' }] },
      })
      await closing
      expect(closed).toBe(true)
      expect(fixture.execute).toHaveBeenCalledOnce()
      await expect(fixture.client.callTool({ name: 'present', arguments: {} })).rejects.toThrow()
      expect(fixture.execute).toHaveBeenCalledOnce()
    },
  )

  it('does not expose global tools hidden from this agent or team tools to non-members', async () => {
    const { ctx, definitions, hidden, services } = await setup(undefined, ['present', 'subagent'], false)
    hidden.add('present')
    expect(await createDshToolBridge(ctx, 'lead', {})).toBeUndefined()
    expect(definitions.has('present')).toBe(true)
    expect((services.tools as { getAll(scope?: unknown): unknown[] }).getAll()).toEqual([])
  })
  it('leaves a same-name custom spawn tool unchanged outside a native Team', async () => {
    const { client, lease, tools, execute } = await setup(undefined, ['subagent'], false)
    const spawn = tools.find((tool) => tool.name === 'subagent')!
    expect(spawn.inputSchema.properties).toEqual({})
    expect(spawn.inputSchema.additionalProperties).toBeUndefined()
    lease.beginPrompt(new AbortController().signal)
    const args = { name: 'custom', provider: 'custom-provider', model: 'custom-model', context: 'fork' }
    expect((await client.callTool({ name: 'subagent', arguments: args })).isError).not.toBe(true)
    expect(execute).toHaveBeenCalledWith(expect.objectContaining({ name: 'subagent', arguments: args }))
  })
  it('publishes only model-visible schemas and invalidates the key when those schemas change', async () => {
    const fixture = await setup(undefined, ['file_read', 'file_write'], false)
    const dshToolBridgeKey = createDshToolBridgeKey()
    const readSchema = { name: 'file_read', description: 'Visible read', parameters: { type: 'object' } }
    const firstKey = dshToolBridgeKey(fixture.ctx, 'lead', [readSchema])
    expect(dshToolBridgeKey(fixture.ctx, 'lead', [readSchema])).toBe(firstKey)
    expect(dshToolBridgeKey(fixture.ctx, 'lead', [{ ...readSchema, description: 'Changed schema' }])).not.toBe(firstKey)
    expect(dshToolBridgeKey(fixture.ctx, 'lead', undefined)).toBeUndefined()
    const lease = (await createDshToolBridge(fixture.ctx, 'lead', { mcpCapabilities: { http: true } }, undefined, [
      readSchema,
    ]))!
    cleanup.push(() => lease.close())
    const server = lease.servers[0]!
    if (!('url' in server)) throw new Error('Expected HTTP')
    const client = new Client({ name: 'visible-schema', version: '1' })
    await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
    cleanup.push(() => client.close())
    expect((await client.listTools()).tools.map(({ name, description }) => ({ name, description }))).toEqual([
      { name: 'file_read', description: 'Visible read' },
    ])
  })
  it.each(['native', 'ptc'] as const)(
    'uses official assembled %s schemas as the bridge directory and preserves ToolRuntime execution limits',
    async (mode) => {
      const dsh = new CordisContext()
      await dsh.use(MemorySessionDataService)
      await dsh.use(SessionProjectionRegistry)
      const systemPromptFiber = dsh.use(SystemPrompt, {})
      await systemPromptFiber
      const ptcFiber = mode === 'native' ? undefined : dsh.use(BridgeFakePtcRuntime)
      if (ptcFiber) await ptcFiber
      const runtimeFiber = dsh.use(ToolRuntime)
      await runtimeFiber
      if (mode === 'native') dsh.tools.setRoot(new NativeToolRegistry())
      else new PtcToolRegistry(dsh, { name: 'run_code' }).mountRoot()
      dsh.provide('workingDirectory', { ensure: async () => process.cwd() } as never)
      cleanup.push(async () => {
        await runtimeFiber.dispose()
        await ptcFiber?.dispose()
        await systemPromptFiber.dispose()
      })
      const runtime = dsh.tools
      let executions = 0
      dsh.tools.register(
        defineTool({
          name: 'file_read',
          description: 'Read a file.',
          parameters: { path: { type: 'string', required: true } },
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          execute: ({ path }) => {
            executions += 1
            if (path === '/missing') throw new Error('Missing test file')
            return Promise.resolve('read')
          },
        }),
      )
      const agent = {
        id: 'assembled-agent',
        inbox: { nextStep: [] },
        ctx: dsh,
        session: detachedSession(
          SessionId('assembled-agent'),
          undefined,
          buildSessionHeader(SessionId('assembled-agent'), { cwd: process.cwd() }),
        ),
        steer: vi.fn(),
      }
      const assembly = await dsh.systemPrompt.assemble({ scope: agent as never })
      const expected = mode === 'native' ? ['file_read'] : [RUN_CODE_NAME]
      expect(assembly.tools.map((schema) => schema.name).sort()).toEqual([...expected].sort())
      const bridgeCtx = {
        tools: dsh.tools,
        inject: dsh.inject.bind(dsh),
        on: (name: string, listener: (...args: unknown[]) => void) => dsh.on(name as never, listener as never),
        get: (name: string) => {
          if (name === 'agents') return { get: (id: string) => (id === agent.id ? agent : undefined), withInitiator }
          if (name === 'agentTeams' || name === 'attachments') return undefined
          return dsh.get(name as never)
        },
      } as unknown as Context
      const admission = {
        agent: agent as never,
        toolStep: ToolStep.capture(runtime, agent as never),
        signal: new AbortController().signal,
        turn: 1,
        step: 1,
        isActive: () => true,
      }
      const lease = (await createDshToolBridge(
        bridgeCtx,
        agent.id,
        { mcpCapabilities: { http: true } },
        undefined,
        assembly.tools,
        () => admission,
      ))!
      cleanup.push(() => lease.close())
      const server = lease.servers[0]!
      if (!('url' in server)) throw new Error('Expected HTTP')
      const client = new Client({ name: `official-${mode}`, version: '1' })
      await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
      cleanup.push(() => client.close())
      const listed = (await client.listTools()).tools.map((schema) => schema.name).sort()
      expect(listed).toEqual([...expected].sort())
      const instructions = client.getInstructions() ?? ''
      expect(instructions).toContain('listed names and schemas for DSH tools and skills')
      expect(instructions).toContain('Never invoke DSH skills through native skill tools')
      expect(lease.instructions).toContain('listed names and schemas for DSH tools and skills')
      expect(lease.instructions).toContain('Never invoke DSH skills through native skill tools')
      if (mode === 'native') {
        expect(instructions).toContain('this connection has no skill loader')
        expect(lease.instructions).toContain('this connection has no skill loader')
      } else {
        expect(instructions).toContain(`through "${RUN_CODE_NAME}"`)
        expect(instructions).toContain('only if declared in the host SDK')
        expect(lease.instructions).toContain(`through "${RUN_CODE_NAME}"`)
        expect(lease.instructions).toContain('only if declared in the host SDK')
      }
      lease.beginPrompt(new AbortController().signal)
      const result = await runtime.execute({
        signal: new AbortController().signal,
        calls: [
          {
            type: 'tool-call',
            id: ToolCallId(`bridge-${mode}`),
            name: 'file_read',
            arguments: JSON.stringify({ path: '/tmp/file' }),
          },
        ],
        agent: agent as never,
      })
      if (mode === 'ptc') {
        expect(result.results[0]?.result.isError).toBe(true)
        expect(executions).toBe(0)
        const firstLog = Promise.withResolvers<void>()
        let logCount = 0
        dsh.on('tools/ptc-dispatch-log', async (_dispatch, next) => {
          if (++logCount === 1) await firstLog.promise
          return next()
        })
        const pending = client.callTool({
          name: RUN_CODE_NAME,
          arguments: { code: 'two reads', description: 'Read two test files' },
        })
        try {
          await vi.waitFor(() =>
            expect(agent.session.snapshotEvents().some((e) => e.type === 'tool/ptc-dispatch')).toBe(true),
          )
        } finally {
          firstLog.resolve()
        }
        const reply = await pending
        expect(reply, JSON.stringify(reply)).toMatchObject({ isError: false })
        const events = await agent.session.readEvents()
        const settled = events.filter((event) => event.type === 'tool/ptc-dispatch')
        const started = events.filter((event) => event.type === 'tool/ptc-dispatch-start')
        expect(started).toHaveLength(2)
        expect(settled.map((e) => e.data.subCallId)).toEqual(started.map((e) => e.data.subCallId).reverse())
        expect(executions).toBe(2)
        const claim = (id: string, output: unknown) =>
          Reflect.get(lease.presentTool!({ toolCallId: id, status: 'completed', rawOutput: output }), hostProgramCalls)
        // An unqualified or foreign identity must survive a status-only frame.
        for (const name of ['cua_run_code', 'mcp__foreign__run_code', 'bash']) {
          lease.presentTool!({ toolCallId: name, name })
          expect(claim(name, reply)).toBeUndefined()
        }
        const envelope = (toolCallId: string, server: string, tool: string) =>
          lease.presentTool!({ toolCallId, rawInput: { server, tool, arguments: {} } })
        envelope('foreign', 'other-server', RUN_CODE_NAME)
        expect(claim('foreign', reply)).toBeUndefined()
        envelope('other-program', server.name, 'cua_run_code')
        expect(claim('other-program', reply)).toBeUndefined()
        envelope('call-1', server.name, RUN_CODE_NAME)
        expect(claim('call-1', reply)).toEqual({
          rootCallId: settled[0]!.data.rootCallId,
          calls: settled.toReversed().map(({ data, seq, time }) => ({
            parentCallId: data.parentCallId,
            callId: data.subCallId,
            name: 'file_read',
            seq,
            time,
            isError: false,
          })),
        })
        const renamed = lease.presentTool!({ toolCallId: 'call-1', name: 'cua_run_code' })
        expect(Reflect.get(renamed, hostProgramCalls)).toBeNull()
        expect(claim('call-1', reply)).toBeUndefined()
        expect(claim('call-2', reply)).toBeUndefined()
        expect(claim('call-2', { _meta: { 'zaimokuza.dsh/program-call': 'unissued' } })).toBeUndefined()
        expect(events.filter((event) => event.type === 'tool/result')).toHaveLength(0)
        const failed = await client.callTool({
          name: RUN_CODE_NAME,
          arguments: { code: 'failed read', description: 'Read missing test file' },
        })
        expect(failed.isError).toBe(true)
        expect(claim('call-1', failed)).toBeUndefined()
        expect(claim('call-error', failed)).toMatchObject({ calls: [{ name: 'file_read', isError: true }] })
        expect(executions).toBe(3)
        const changed = await client.callTool({
          name: RUN_CODE_NAME,
          arguments: { code: 'two reads', description: 'Check delayed identity' },
        })
        expect(claim('changed', changed)).toMatchObject({ calls: expect.any(Array) })
        expect(Reflect.get(envelope('changed', server.name, RUN_CODE_NAME), hostProgramCalls)).toBeUndefined()
        expect(Reflect.get(envelope('changed', 'foreign', 'bash'), hostProgramCalls)).toBeNull()
        expect(claim('changed', changed)).toBeUndefined()
        expect(claim('call-error', failed)).toBeDefined()
        lease.endPrompt({ stopReason: 'end_turn' })
        expect(claim('call-error', failed)).toBeUndefined()
        lease.beginPrompt(new AbortController().signal)
        expect(claim('call-error', failed)).toBeUndefined()
      } else {
        expect(result.results[0]?.result.isError).toBe(false)
        expect(executions).toBe(1)
        const mcpResult = await client.callTool({ name: 'file_read', arguments: { path: '/tmp/file' } })
        expect(mcpResult, JSON.stringify(mcpResult)).toMatchObject({ isError: false })
        expect(executions).toBe(2)
      }
    },
  )

  it('routes DSH skill-catalog entries through the listed skill tool and reports a missing entry point', async () => {
    const fixture = createBridgeFixture(undefined, ['skill'], false)
    fixture.definitions.get('skill').parameters.properties.name = { type: 'string' }
    const withSkill = await connectBridge(fixture)
    const skillInstructions = withSkill.client.getInstructions() ?? ''
    expect(skillInstructions).toContain('Load DSH catalog skills with the listed "skill" tool')
    expect(skillInstructions).toContain('listed names and schemas')
    expect(skillInstructions).toContain('Never invoke DSH skills through native skill tools')
    expect(withSkill.lease.instructions).toContain('Load DSH catalog skills with the listed "skill" tool')

    const shadowed = await setup(undefined, ['skill'], false)
    expect(shadowed.tools.map((tool) => tool.name)).toEqual(['skill'])
    expect(shadowed.client.getInstructions()).toContain('this connection has no skill loader')
    const withoutSkill = await setup(undefined, ['file_read'], false)
    const missingInstructions = withoutSkill.client.getInstructions() ?? ''
    expect(missingInstructions).toContain('this connection has no skill loader')
    expect(withoutSkill.lease.instructions).toContain('this connection has no skill loader')
  })

  it('stays absent without a tool runtime or a live session', async () => {
    const ctx = { get: () => undefined } as unknown as Context
    expect(await createDshToolBridge(ctx, 'lead', {})).toBeUndefined()
    const fixture = await setup()
    expect(await createDshToolBridge(fixture.ctx, 'another', {})).toBeUndefined()
  })
  it('exports native schemas unchanged and leaves route and fork validation to the admitted tool', async () => {
    const { lease, client, tools, name, execute, agent } = await setup()
    expect(tools).toHaveLength(9)
    expect((await client.callTool({ name })).isError).toBe(true)
    lease.beginPrompt(new AbortController().signal)
    expect((await client.callTool({ name })).content).toEqual([{ type: 'text', text: 'list_agents' }])
    expect(execute.mock.calls[0]![0].agent).toBe(agent)
    expect((await client.callTool({ name: 'bash', arguments: { command: 'echo no' } })).isError).toBe(true)
    const spawn = tools.find((tool) => tool.name === 'subagent')!
    const arguments_ = { name: 'reviewer', provider: 'acp-other', model: 'other' }
    expect(spawn.inputSchema).toEqual({ type: 'object', properties: {} })
    expect((await client.callTool({ name: spawn.name, arguments: arguments_ })).isError).not.toBe(true)
    expect(execute).toHaveBeenLastCalledWith(expect.objectContaining({ name: 'subagent', arguments: arguments_ }))
  })

  it('keeps admitted tree tools live when Team task mode is disabled', async () => {
    const { lease, client, services, listeners, name } = await setup()
    lease.beginPrompt(new AbortController().signal)
    services.agentTeams = { isEnabled: () => false }
    listeners.get('internal/service')!('agentTeams')
    expect(lease.signal.aborted).toBe(false)
    expect((await client.callTool({ name })).isError).not.toBe(true)
  })

  it('correlates actual Codex deferred replies without executing wait or consuming queued messages', async () => {
    const { lease, client, execute, agent, server } = await setup('codex')
    const controller = new AbortController()
    lease.beginPrompt(controller.signal)
    const reply = createUserMessage({
      source: { kind: 'agent-message', form: 'relay', senderSessionId: 'member' } as never,
      content: [{ type: 'text', text: 'private queued reply' }],
    })
    agent.inbox.nextStep.push(reply)
    const result = await client.callTool({ name: 'wait_agent', arguments: { timeout_ms: 1 } })
    expect(result.isError).toBe(true)
    expect(result._meta?.['zaimokuza.dsh/acp-control']).toEqual(expect.any(String))
    const rawOutput = { result: { ...result, structuredContent: null }, error: null }
    const call = {
      toolCallId: 'deferred',
      status: 'failed' as const,
      _meta: { is_mcp_tool_call: true },
      rawInput: { server: server.name, tool: 'wait_agent', arguments: { timeout_ms: 1 } },
      rawOutput,
    }
    // Output alone, bare names, and foreign servers never establish ownership.
    lease.presentTool!({ toolCallId: 'bare', name: 'wait_agent', rawOutput })
    lease.presentTool!({ ...call, toolCallId: 'foreign', rawInput: { ...call.rawInput, server: 'foreign' } })
    expect(lease.toolControlOutcome?.('bare')).toBeUndefined()
    expect(lease.toolControlOutcome?.('foreign')).toBeUndefined()
    const presented = lease.presentTool!(call)
    expect(presented.status).toBe('failed')
    expect(presented.rawOutput).toEqual(rawOutput)
    expect(lease.toolControlOutcome?.('deferred')).toMatchObject({
      dshSessionId: 'lead',
      executed: false,
      toolCallId: 'deferred',
    })
    lease.presentTool!({ ...call, toolCallId: 'replay' })
    expect(lease.toolControlOutcome?.('replay')).toBeUndefined()
    // A repeated sparse ACP update retains ownership but changed failure output revokes it.
    lease.presentTool!({ toolCallId: 'deferred', rawOutput })
    expect(lease.toolControlOutcome?.('deferred')).toBeDefined()
    lease.presentTool!({
      toolCallId: 'deferred',
      content: [{ type: 'content', content: { type: 'text', text: 'Actual new failure detail' } }],
    })
    expect(lease.toolControlOutcome?.('deferred')).toBeUndefined()
    lease.presentTool!({ toolCallId: 'deferred', rawOutput })
    expect(lease.toolControlOutcome?.('deferred')).toBeUndefined()
    lease.presentTool!({ ...call, content: [] })
    expect(lease.toolControlOutcome?.('deferred')).toBeDefined()
    lease.presentTool!({ toolCallId: 'deferred', rawInput: { server: 'foreign', tool: 'wait_agent' }, rawOutput })
    expect(lease.toolControlOutcome?.('deferred')).toBeUndefined()
    lease.presentTool!(call)
    expect(lease.toolControlOutcome?.('deferred')).toBeDefined()
    lease.presentTool!({ toolCallId: 'deferred', rawOutput: { error: 'real failure' } })
    expect(lease.toolControlOutcome?.('deferred')).toBeUndefined()
    lease.presentTool!(call)
    expect(lease.toolControlOutcome?.('deferred')).toBeDefined()
    lease.presentTool!({ ...call, rawInput: { ...call.rawInput, server: 'foreign' } })
    expect(lease.toolControlOutcome?.('deferred')).toBeUndefined()
    lease.presentTool!(call)
    controller.abort()
    expect(lease.toolControlOutcome?.('deferred')).toBeUndefined()
    lease.endPrompt()
    lease.beginPrompt(new AbortController().signal)
    lease.presentTool!(call)
    expect(lease.toolControlOutcome?.('deferred')).toBeUndefined()
    expect(execute).not.toHaveBeenCalled()
    expect(agent.inbox.nextStep).toEqual([reply])
  })
  it('recognizes live bridge identities without granting permission from names or titles', async () => {
    const { lease, server, name, permission } = await setup()
    expect((await lease.inspectPermission!(permission(name))).response).toBeUndefined()
    lease.beginPrompt(new AbortController().signal)
    expect((await lease.inspectPermission!(permission(`mcp__${server.name}__${name}`))).response).toBeUndefined()
    expect(
      (
        await lease.inspectPermission!({
          ...permission(),
          toolCall: { toolCallId: 'devin', _meta: { 'cognition.ai/toolName': `mcp__${server.name}__${name}` } },
        })
      ).response?.outcome,
    ).toBeUndefined()
    expect(
      (await lease.inspectPermission!({ ...permission(), toolCall: { toolCallId: 'bare', name: 'list_agents' } }))
        .response,
    ).toBeUndefined()
    const raw = { toolCallId: 'display', name: `mcp__${server.name}__${name}`, title: name }
    expect(lease.presentTool!(raw).title).toBe('list_agents')
    expect(raw.title).toBe(name)
    expect(lease.presentTool!({ toolCallId: 'display', title: 'Updated transport label' }).title).toBe('list_agents')
    expect(
      (
        await lease.inspectPermission!({
          ...permission(),
          toolCall: { toolCallId: 'fake', title: name, rawInput: { command: name } },
        })
      ).response,
    ).toBeUndefined()
    const other = await setup()
    expect((await other.lease.inspectPermission!(permission(name))).response).toBeUndefined()
    lease.endPrompt()
    expect((await lease.inspectPermission!(permission(name))).response).toBeUndefined()
  })
  it('correlates Devin’s permission rule with its active MCP event and rechecks it on delivery', async () => {
    const { lease, permission } = await setup('devin', ['read'], false)
    lease.beginPrompt(new AbortController().signal)
    const peer = { name: 'affogato', title: 'Devin Agent', version: '3000.16.16' }
    const rule = 'mcp__dsh__read'
    const previous = {
      toolCallId: 'call1',
      title: 'Calling read from dsh',
      _meta: {
        'cognition.ai/toolName': rule,
        'cognition.ai/eventType': 'mcp_tool_call',
        'cognition.ai/inferenceToolName': rule,
      },
    }
    const wire = { toolCallId: 'call1', _meta: { 'cognition.ai/permissionRule': rule } }
    expect(isDevinMcpRequest(peer, wire)).toBe(true)
    expect(
      isDevinMcpRequest(peer, {
        toolCallId: 'native-write',
        name: 'Write',
        _meta: { 'cognition.ai/permissionRule': 'Write(README.md)' },
      }),
    ).toBe(false)
    const request = { ...permission(), toolCall: { ...wire, title: previous.title } }
    const identity = devinPermissionIdentity(peer, previous, wire)
    expect(await lease.inspectPermission!(request, identity)).toMatchObject({
      verifiedToolName: 'read',
      identitySource: 'devin-meta',
    })
    expect(lease.validatePermissionDecision!(request, identity)).toBe(true)
    const mismatch = { ...request, toolCall: { ...wire, title: 'Calling write from dsh' } }
    expect((await lease.inspectPermission!(mismatch, identity)).verifiedToolName).toBeUndefined()
    for (const invalid of [
      devinPermissionIdentity(peer, { ...previous, status: 'completed' }, wire),
      devinPermissionIdentity(peer, undefined, wire),
      devinPermissionIdentity(peer, { ...previous, toolCallId: 'other' }, wire),
      devinPermissionIdentity(peer, previous, {
        ...wire,
        _meta: { 'cognition.ai/permissionRule': 'mcp__foreign__read' },
      }),
      devinPermissionIdentity(peer, previous, {
        ...wire,
        _meta: { ...wire._meta, 'cognition.ai/inferenceToolName': 'mcp__other__read' },
      }),
    ]) {
      expect(lease.validatePermissionDecision!(request, invalid)).toBe(false)
      expect((await lease.inspectPermission!({ ...request }, invalid)).verifiedToolName).toBeUndefined()
    }
    expect(devinPermissionIdentity({ ...peer, name: 'other' }, previous, wire)).toBeUndefined()
    expect(devinPermissionIdentity({ ...peer, title: 'Other Agent' }, previous, wire)).toBeUndefined()
    expect((await lease.inspectPermission!(request)).verifiedToolName).toBeUndefined()
  })

  it('requires a qualified ACP name for a generic peer and revokes it with the advertised tool', async () => {
    const { lease, server, permission, definitions, listeners } = await setup(undefined, ['project_build_receipt'])
    const name = 'project_build_receipt'
    const qualified = `mcp__${server.name}__${name}`
    lease.beginPrompt(new AbortController().signal)
    const call = { toolCallId: 'generic-call', _meta: { toolName: qualified } }
    const request = { ...permission(), toolCall: { ...call, name: qualified } }
    for (const toolCall of [
      call,
      { ...call, title: qualified },
      { ...call, name },
      { toolCallId: 'bare-title', title: name },
      { toolCallId: 'qualified-title', title: qualified },
    ]) {
      const check = await lease.inspectPermission!({ ...request, toolCall })
      expect(check.reason).toBe('identity-unmatched')
      expect(check.verifiedToolName).toBeUndefined()
      expect(check.response).toBeUndefined()
    }
    expect(await lease.inspectPermission!(request)).toMatchObject({
      reason: 'approval-required',
      verifiedToolName: name,
      identitySource: 'name',
    })
    expect(lease.permissionSignal!(request)?.aborted).toBe(false)
    expect(lease.validatePermissionDecision!(request)).toBe(true)
    definitions.delete(name)
    listeners.get('tools/change')!()
    expect(lease.permissionSignal!(request)?.aborted).toBe(true)
    expect(lease.validatePermissionDecision!(request)).toBe(false)
  })
  it('recognizes only CodeBuddy deferred inputs bound to this live bridge and presents their native tool', async () => {
    const { lease, server, tools, permission } = await setup('codebuddy', ['project_lookup'])
    lease.beginPrompt(new AbortController().signal)
    const nativeName = tools.find((tool) => tool.name === 'project_lookup')!.name
    const input = { query: 'known project' }
    const wrapped: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'deferred-valid',
        name: 'DeferExecuteTool',
        rawInput: { toolName: `mcp__${server.name}__${nativeName}`, params: input },
      },
    }
    expect(await lease.inspectPermission!(wrapped)).toMatchObject({
      reason: 'approval-required',
      toolName: nativeName,
      identitySource: 'codebuddy-deferred-input',
      structuredIdentityPresent: true,
    })
    expect((await lease.inspectPermission!(wrapped)).response).toBeUndefined()
    expect(lease.presentTool!(wrapped.toolCall)).toEqual({
      ...wrapped.toolCall,
      name: nativeName,
      title: nativeName,
      rawInput: input,
    })
    expect(wrapped.toolCall.rawInput).toEqual({ toolName: `mcp__${server.name}__${nativeName}`, params: input })

    const noName = {
      ...wrapped,
      toolCall: {
        toolCallId: 'deferred-no-name',
        rawInput: { toolName: `mcp__${server.name}__${nativeName}`, params: input },
      },
    }
    expect(await lease.inspectPermission!(noName)).toMatchObject({ reason: 'approval-required' })
    const qualifiedName = {
      ...wrapped,
      toolCall: {
        toolCallId: 'deferred-qualified-name',
        name: `mcp__${server.name}__${nativeName}`,
        rawInput: { toolName: `mcp__${server.name}__${nativeName}`, params: input },
      },
    }
    expect(await lease.inspectPermission!(qualifiedName)).toMatchObject({ reason: 'approval-required' })
    const directQualifiedName = {
      ...permission(`mcp__${server.name}__${nativeName}`),
      toolCall: { toolCallId: 'direct-qualified', name: `mcp__${server.name}__${nativeName}` },
    }
    expect(await lease.inspectPermission!(directQualifiedName)).toMatchObject({
      reason: 'approval-required',
      toolName: nativeName,
      identitySource: 'name',
    })
    const codexMetadataOnly = {
      ...permission(),
      toolCall: {
        toolCallId: 'codex-shape-only',
        rawInput: { server: server.name, tool: nativeName },
        _meta: { is_mcp_tool_call: true },
      },
    }
    expect(await lease.inspectPermission!(codexMetadataOnly)).toMatchObject({ reason: 'identity-unmatched' })
  })

  it('delegates CodeBuddy requests and rejects invalid or stale DSH tool identities', async () => {
    const ask = await setup('codebuddy', ['project_lookup'], false, 'lead')
    ask.lease.beginPrompt(new AbortController().signal)
    const name = ask.tools.find((tool) => tool.name === 'project_lookup')!.name
    const deferred = (serverName: string, params: unknown = {}) => ({
      ...ask.permission(),
      toolCall: {
        toolCallId: 'deferred',
        name: 'DeferExecuteTool',
        rawInput: { toolName: `mcp__${serverName}__${name}`, params },
      },
    })
    const valid = deferred(ask.server.name)
    expect(await ask.lease.inspectPermission!(valid)).toMatchObject({
      reason: 'approval-required',
      toolName: name,
      identitySource: 'codebuddy-deferred-input',
    })
    expect((await ask.lease.inspectPermission!(valid)).response).toBeUndefined()

    const generic = await setup(undefined, ['project_lookup'], false)
    generic.lease.beginPrompt(new AbortController().signal)
    const genericWrapper = {
      ...generic.permission(),
      toolCall: {
        toolCallId: 'generic-wrapper',
        name: 'DeferExecuteTool',
        rawInput: { toolName: `mcp__${generic.server.name}__${name}`, params: {} },
      },
    }
    expect(await generic.lease.inspectPermission!(genericWrapper)).toMatchObject({ reason: 'identity-unmatched' })
    expect((await generic.lease.inspectPermission!(genericWrapper)).response).toBeUndefined()

    expect(await ask.lease.inspectPermission!(deferred('another_server'))).toMatchObject({
      reason: 'identity-unmatched',
    })
    expect(await ask.lease.inspectPermission!(deferred(ask.server.name, null))).toMatchObject({
      reason: 'identity-unmatched',
    })
    const conflict = deferred(ask.server.name) as RequestPermissionRequest
    conflict.toolCall._meta = { claudeCode: { toolName: 'mcp__other__project_lookup' } }
    expect(await ask.lease.inspectPermission!(conflict)).toMatchObject({ reason: 'identity-unmatched' })
    const nameConflict = {
      ...valid,
      toolCall: {
        ...valid.toolCall,
        name: 'mcp__other__project_lookup',
      },
    }
    expect(await ask.lease.inspectPermission!(nameConflict)).toMatchObject({ reason: 'identity-unmatched' })
    const codexMetaConflict = {
      ...valid,
      toolCall: {
        ...valid.toolCall,
        _meta: { is_mcp_tool_call: true },
        rawInput: {
          toolName: `mcp__${ask.server.name}__${name}`,
          params: {},
          server: 'other',
          tool: name,
        },
      },
    }
    expect(await ask.lease.inspectPermission!(codexMetaConflict)).toMatchObject({ reason: 'identity-unmatched' })

    const unknown = {
      ...ask.permission(),
      toolCall: {
        toolCallId: 'deferred-unknown',
        name: 'DeferExecuteTool',
        rawInput: { toolName: `mcp__${ask.server.name}__not_registered`, params: {} },
      },
    }
    expect(await ask.lease.inspectPermission!(unknown)).toMatchObject({ reason: 'invalid-tool-name' })
    expect(
      (
        await ask.lease.inspectPermission!({
          ...unknown,
          options: [
            { optionId: 'allow-id', kind: 'allow_once', name: 'Allow once' },
            { optionId: 'reject-id', kind: 'reject_once', name: 'Reject once' },
          ],
        })
      ).response,
    ).toEqual({ outcome: { outcome: 'selected', optionId: 'reject-id' } })

    ask.lease.endPrompt()
    expect(await ask.lease.inspectPermission!(valid)).toMatchObject({ reason: 'inactive-prompt' })
    expect((await ask.lease.inspectPermission!(valid)).response).toBeUndefined()
  })
  it('uses identical native names while binding each connection to its own caller', async () => {
    const one = await setup('devin'),
      two = await setup('devin')
    expect(one.server.name).toBe('dsh')
    expect(two.server.name).toBe('dsh')
    expect(one.name).toBe('list_agents')
    expect(two.name).toBe(one.name)
    for (const fixture of [one, two]) {
      fixture.lease.beginPrompt(new AbortController().signal)
      expect((await fixture.lease.inspectPermission!(fixture.permission('send_message'))).response).toBeUndefined()
      await fixture.client.callTool({ name: 'send_message', arguments: { agent: 'lead', message: 'hello' } })
      expect(fixture.execute.mock.calls[0]![0].agent).toBe(fixture.agent)
    }
    expect(one.agent).not.toBe(two.agent)
    await one.lease.close()
    expect((await one.lease.inspectPermission!(one.permission('send_message'))).response).toBeUndefined()
    expect(
      (await two.client.callTool({ name: 'send_message', arguments: { agent: 'lead', message: 'still alive' } }))
        .isError,
    ).toBe(false)
  })
  it.each([
    ['name', 'once'],
    ['meta', 'once'],
    ['title', 'once'],
    ['name', 'multiple'],
    ['meta', 'multiple'],
    ['title', 'multiple'],
  ] as const)('delegates Devin permission requests for %s identity and %s choices', async (identity, choices) => {
    const { lease, permission, execute } = await setup('devin', ['file_write'], false)
    lease.beginPrompt(new AbortController().signal)
    const request: RequestPermissionRequest = {
      ...permission('file_write'),
      toolCall: {
        toolCallId: 'devin-policy-ask',
        ...(identity === 'name'
          ? { name: 'mcp__dsh__file_write' }
          : identity === 'meta'
            ? { _meta: { 'cognition.ai/toolName': 'mcp__dsh__file_write' } }
            : { name: 'file_write', title: 'Calling file_write from dsh' }),
        rawInput: { path: '/workspace/target.txt', content: 'pending approval' },
      },
      options: [
        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
        ...(choices === 'multiple'
          ? ([
              { optionId: 'allow_session', name: 'Allow for this session', kind: 'allow_always' },
              { optionId: 'allow_always', name: 'Always allow this tool', kind: 'allow_always' },
              { optionId: 'allow_server_session', name: 'Allow this server for this session', kind: 'allow_always' },
              { optionId: 'allow_server_always', name: 'Always allow this server', kind: 'allow_always' },
              { optionId: 'switch_bypass', name: 'Switch to bypass mode', kind: 'allow_always' },
            ] as const)
          : []),
        { optionId: 'reject_once', name: 'Reject once', kind: 'reject_once' },
      ],
    }
    const original = structuredClone(request)
    const inspected = await lease.inspectPermission!(request)
    expect(inspected).toMatchObject({
      reason: 'approval-required',
      toolName: 'file_write',
      identitySource: identity === 'name' ? 'name' : identity === 'meta' ? 'devin-meta' : 'devin-title',
    })
    expect(inspected.verifiedToolName).toBe(identity === 'title' ? undefined : 'file_write')
    expect(inspected.response).toBeUndefined()
    expect(lease.validatePermissionDecision!(request)).toBe(true)
    expect(lease.permissionSignal!(request)?.aborted).toBe(false)
    expect(request).toEqual(original)
    expect(execute).not.toHaveBeenCalled()
  })
  it('preserves a native DSH execution denial for Devin without retrying or changing authority', async () => {
    const { lease, client, execute, agent } = await setup('devin', ['file_write'], false)
    lease.beginPrompt(new AbortController().signal)
    execute.mockResolvedValueOnce({
      content: [{ type: 'text', text: 'Native policy denied this write' }],
      isError: true,
    })
    const result = await client.callTool({ name: 'file_write', arguments: { path: '/workspace/target.txt' } })
    expect(result).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'Native policy denied this write' }],
    })
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'file_write',
        arguments: { path: '/workspace/target.txt' },
        agent,
      }),
    )
  })
  it('reports only a successful nonempty teammate message to its own lead during the same prompt', async () => {
    const { lease, client, execute } = await setup('devin', [], true, 'teammate')
    const report = vi.fn()
    lease.beginPrompt(new AbortController().signal, report)
    await client.callTool({ name: 'send_message', arguments: { agent: 'lead', message: 'Done' } })
    expect(report).toHaveBeenCalledTimes(1)
    await client.callTool({ name: 'send_message', arguments: { agent: 'peer', message: 'Done' } })
    await client.callTool({ name: 'send_message', arguments: { agent: 'lead', message: '   ' } })
    execute.mockResolvedValueOnce({ content: [{ type: 'text', text: 'failed' }], isError: true })
    await client.callTool({ name: 'send_message', arguments: { agent: 'lead', message: 'Not queued' } })
    expect(report).toHaveBeenCalledTimes(1)

    const lead = await setup('devin')
    const leadReport = vi.fn()
    lead.lease.beginPrompt(new AbortController().signal, leadReport)
    await lead.client.callTool({ name: 'send_message', arguments: { agent: 'lead', message: 'Done' } })
    expect(leadReport).not.toHaveBeenCalled()

    const changing = await setup('devin', [], true, 'teammate')
    const changingReport = vi.fn()
    changing.lease.beginPrompt(new AbortController().signal, changingReport)
    changing.execute.mockImplementationOnce(async () => {
      changing.membership.current.role = 'lead'
      return { content: [{ type: 'text', text: 'queued' }], isError: false }
    })
    await changing.client.callTool({ name: 'send_message', arguments: { agent: 'lead', message: 'Done' } })
    expect(changingReport).not.toHaveBeenCalled()

    let release!: (result: { content: Array<{ type: 'text'; text: string }>; isError: boolean }) => void
    let started!: () => void
    const executionStarted = new Promise<void>((resolve) => {
      started = resolve
    })
    execute.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = resolve
          started()
        }),
    )
    const prompt = new AbortController()
    const oldPromptReport = vi.fn()
    lease.endPrompt()
    lease.beginPrompt(prompt.signal, oldPromptReport)
    const late = client.callTool({ name: 'send_message', arguments: { agent: 'lead', message: 'Late completion' } })
    await executionStarted
    lease.endPrompt()
    const nextReport = vi.fn()
    expect(() => lease.beginPrompt(prompt.signal, nextReport)).toThrowError(
      expect.objectContaining({ code: 'ACP_HOST_GENERATION_STILL_ACTIVE' }),
    )
    release({ content: [{ type: 'text', text: 'queued' }], isError: false })
    await late.catch(() => undefined)
    await lease.drainPrompt?.()
    lease.beginPrompt(prompt.signal, nextReport)
    expect(oldPromptReport).not.toHaveBeenCalled()
    expect(nextReport).not.toHaveBeenCalled()
  })
  it('withholds policy provenance when a qualified Codex name conflicts with its MCP envelope', async () => {
    const { lease, permission, server } = await setup('codex', ['present'])
    lease.beginPrompt(new AbortController().signal)
    const request = permission('present')
    const name = `mcp__${server.name}__present`
    const inspect = (serverName: string, mcp: boolean) =>
      lease.inspectPermission!({
        ...request,
        toolCall: {
          toolCallId: 'codex-mcp',
          name,
          rawInput: { server: serverName, tool: 'present' },
          _meta: { is_mcp_tool_call: mcp },
        },
      })
    expect((await inspect(server.name, true)).verifiedToolName).toBe('present')
    expect((await inspect('another-server', true)).verifiedToolName).toBeUndefined()
    expect((await inspect(server.name, false)).verifiedToolName).toBeUndefined()
  })
  it('requires the CodeBuddy native identity to agree with a deferred or qualified DSH call', async () => {
    const { lease, permission, server } = await setup('codebuddy', ['present'])
    lease.beginPrompt(new AbortController().signal)
    const qualified = `mcp__${server.name}__present`
    const direct = { toolCallId: 'direct', name: qualified }
    const deferred = { toolCallId: 'deferred', rawInput: { toolName: qualified, params: {} } }
    const check = async (toolCall: RequestPermissionRequest['toolCall'], native: string) => {
      const result = await lease.inspectPermission!({
        ...permission(),
        toolCall: { ...toolCall, _meta: { 'codebuddy.ai/toolName': native } },
      })
      return result.verifiedToolName
    }
    expect(await check(direct, qualified)).toBe('present')
    expect(await check(deferred, 'DeferExecuteTool')).toBe('present')
    expect(await check(direct, 'DeferExecuteTool')).toBeUndefined()
    expect(await check(direct, 'mcp__another_server__present')).toBeUndefined()
    expect(await check(deferred, 'Write')).toBeUndefined()
  })
  it('recognizes exact Devin MCP labels but never repairs malformed tool names into approval authority', async () => {
    const { lease, tools, permission, client, execute } = await setup('devin', ['bash', 'jira_get_issue'])
    lease.beginPrompt(new AbortController().signal)
    const wait = tools.find((tool) => tool.name === 'wait_agent')!.name
    const shell = tools.find((tool) => tool.name === 'bash')!.name
    const request = (title: string) => ({ ...permission(), toolCall: { toolCallId: title, title } })
    expect((await lease.inspectPermission!(request(`Calling ${wait} from dsh`))).response).toBeUndefined()
    expect((await lease.inspectPermission!(request(`Calling ${shell} from dsh`))).response).toBeUndefined()
    expect(await lease.inspectPermission!(request(`Calling ${wait} from dsh`))).toMatchObject({
      reason: 'approval-required',
      toolName: 'wait_agent',
      identitySource: 'devin-title',
    })
    expect(await lease.inspectPermission!(request(`Calling ${shell} from dsh`))).toMatchObject({
      reason: 'approval-required',
      toolName: 'bash',
    })
    const masked: RequestPermissionRequest = request(`Calling ${wait} from dsh`)
    masked.toolCall.name = 'unmatched-structured-name'
    expect(await lease.inspectPermission!(masked)).toMatchObject({
      reason: 'identity-unmatched',
      identitySource: 'name',
      structuredIdentityPresent: true,
      titleMatchesCurrentTool: true,
    })
    expect((await lease.inspectPermission!(masked)).response).toBeUndefined()
    const kanbanName = 'jira_get_issue'
    const kanbanCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: { toolCallId: 'kanban-bare-name', name: kanbanName, title: `Calling ${kanbanName} from dsh` },
    }
    expect(await lease.inspectPermission!(kanbanCall)).toMatchObject({
      reason: 'approval-required',
      toolName: kanbanName,
      identitySource: 'devin-title',
      structuredIdentityPresent: true,
    })
    expect((await lease.inspectPermission!(kanbanCall)).response).toBeUndefined()
    expect(
      await lease.inspectPermission!({ ...kanbanCall, toolCall: { toolCallId: 'bare-only', name: kanbanName } }),
    ).toMatchObject({ reason: 'identity-unmatched', identitySource: 'name' })
    expect(
      await lease.inspectPermission!({
        ...kanbanCall,
        toolCall: { ...kanbanCall.toolCall, toolCallId: 'name-conflict', name: 'bash' },
      }),
    ).toMatchObject({ reason: 'identity-unmatched', identitySource: 'name' })
    expect(
      await lease.inspectPermission!({
        ...kanbanCall,
        toolCall: {
          ...kanbanCall.toolCall,
          toolCallId: 'other-mcp',
          name: 'mcp__other__jira_get_issue',
        },
      }),
    ).toMatchObject({ reason: 'identity-unmatched', identitySource: 'name' })
    expect(
      await lease.inspectPermission!({
        ...kanbanCall,
        toolCall: {
          ...kanbanCall.toolCall,
          toolCallId: 'conflicting-devin-meta',
          _meta: { 'cognition.ai/toolName': 'mcp__other__jira_get_issue' },
        },
      }),
    ).toMatchObject({ reason: 'identity-unmatched', identitySource: 'devin-meta' })
    expect(
      await lease.inspectPermission!({
        ...kanbanCall,
        toolCall: {
          ...kanbanCall.toolCall,
          toolCallId: 'conflicting-claude-meta',
          _meta: { claudeCode: { toolName: 'mcp__other__jira_get_issue' } },
        },
      }),
    ).toMatchObject({ reason: 'identity-unmatched', identitySource: 'claude-meta' })
    const ask = await setup('devin', ['jira_get_issue'], false, 'lead')
    ask.lease.beginPrompt(new AbortController().signal)
    const askRequest: RequestPermissionRequest = {
      ...ask.permission(),
      toolCall: { toolCallId: 'kanban-ask', name: kanbanName, title: `Calling ${kanbanName} from dsh` },
    }
    expect(await ask.lease.inspectPermission!(askRequest)).toMatchObject({
      reason: 'approval-required',
      toolName: kanbanName,
      identitySource: 'devin-title',
    })
    expect((await ask.lease.inspectPermission!(askRequest)).response).toBeUndefined()
    expect(await lease.inspectPermission!({ ...request(`Calling ${wait} from dsh`), options: [] })).toMatchObject({
      reason: 'approval-required',
    })
    const raw = {
      toolCallId: 'bash',
      title: `Calling ${shell} from dsh`,
      rawInput: { command: 'sleep 20', description: 'Wait for teammates' },
    }
    expect(lease.presentTool!(raw)).toEqual({ ...raw, title: 'bash', name: 'bash', kind: 'execute' })
    expect(raw.title).toContain(shell)
    const malformed = `${wait}<arg_key>arguments</arg_key><arg_value>{"timeout_ms": 60000}`
    expect((await lease.inspectPermission!(request(`Calling ${malformed} from dsh`))).response).toEqual({
      outcome: { outcome: 'cancelled' },
    })
    expect((await client.callTool({ name: malformed, arguments: {} })).isError).toBe(true)
    expect(execute).not.toHaveBeenCalled()
    for (const title of [`Calling ${wait} from other`, `Calling ${wait} from dsh\nextra`]) {
      expect((await lease.inspectPermission!(request(title))).response).toBeUndefined()
    }
    const other = await setup('codex')
    other.lease.beginPrompt(new AbortController().signal)
    expect((await other.lease.inspectPermission!(request(`Calling ${wait} from dsh`))).response).toBeUndefined()
    lease.endPrompt()
    expect((await lease.inspectPermission!(request(`Calling ${wait} from dsh`))).response).toBeUndefined()
  })
  it('rejects invalid Devin names owned by this connection without executing or repairing them', async () => {
    const { lease, tools, permission, execute } = await setup('devin', ['bash'])
    lease.beginPrompt(new AbortController().signal)
    const wait = tools.find((tool) => tool.name === 'wait_agent')!.name
    const malformed = `${wait}<arg_key>arguments</arg_key><arg_value>{"timeout_ms":60000}`
    const options: RequestPermissionRequest['options'] = [
      { optionId: 'persist-reject', kind: 'reject_always', name: 'Reject always' },
      { optionId: 'no', kind: 'reject_once', name: 'Reject once' },
      ...permission().options,
    ]
    for (const toolCall of [
      { toolCallId: 'meta', _meta: { 'cognition.ai/toolName': `mcp__dsh__${malformed}` }, rawInput: {} },
      { toolCallId: 'name', name: `mcp__dsh__${malformed}` },
      { toolCallId: 'title', title: `Calling ${malformed} from dsh` },
      { toolCallId: 'unknown', name: 'mcp__dsh__nonexistent' },
    ]) {
      const request = { ...permission(), toolCall, options }
      expect(await lease.inspectPermission!(request)).toMatchObject({ reason: 'invalid-tool-name' })
      expect((await lease.inspectPermission!(request)).response).toEqual({
        outcome: { outcome: 'selected', optionId: 'no' },
      })
      const ambiguous = { ...request, options: [...options, { ...options[2]!, optionId: 'no' }] }
      expect((await lease.inspectPermission!(ambiguous)).response).toEqual({ outcome: { outcome: 'cancelled' } })
      expect((await lease.inspectPermission!({ ...request, options: [options[0]!, options[2]!] })).response).toEqual({
        outcome: { outcome: 'cancelled' },
      })
    }
    expect(execute).not.toHaveBeenCalled()
    expect((await lease.inspectPermission!({ ...permission(wait), options })).response).toBeUndefined()
    expect(
      (await lease.inspectPermission!(permission(tools.find((tool) => tool.name === 'bash')!.name))).response,
    ).toBeUndefined()
  })
  it('does not classify another connection or conflicting structured identity as its own invalid tool', async () => {
    const one = await setup('devin'),
      two = await setup('codex'),
      generic = await setup()
    for (const item of [one, two, generic]) item.lease.beginPrompt(new AbortController().signal)
    const invalid = `${one.name}<arg_key>arguments</arg_key>`
    expect((await two.lease.inspectPermission!(one.permission(invalid))).response).toBeUndefined()
    expect((await one.lease.inspectPermission!(one.permission(`mcp__other__${invalid}`))).response).toBeUndefined()
    expect(
      (
        await one.lease.inspectPermission!({
          ...one.permission('unknown'),
          toolCall: {
            toolCallId: 'conflict',
            name: 'unknown',
            title: `Calling ${invalid} from dsh`,
          },
        })
      ).response,
    ).toBeUndefined()
    expect(await generic.lease.inspectPermission!(generic.permission(`${generic.name}<arg_key>`))).toMatchObject({
      reason: 'invalid-tool-name',
    })
    one.lease.endPrompt()
    expect((await one.lease.inspectPermission!(one.permission(invalid))).response).toBeUndefined()
  })
  it('rejects hostile origins and capabilities after feature removal or tool replacement', async () => {
    const { lease, server, definitions, name, client, services } = await setup()
    lease.beginPrompt(new AbortController().signal)
    expect((await fetch(server.url, { headers: { Origin: 'https://example.com' } })).status).toBe(403)
    definitions.set('list_agents', {})
    expect(await client.callTool({ name })).toMatchObject({
      isError: true,
      content: [{ type: 'text', text: 'ACP_TEAM_TOOL_UNAVAILABLE' }],
    })
    expect(lease.signal.aborted).toBe(false)
    delete services.subagents
    expect((await fetch(server.url)).status).toBe(403)
  })
  it('propagates prompt cancellation to native execution and revokes coordination permission', async () => {
    const { lease, execute, client, name, permission } = await setup()
    const abort = new AbortController()
    lease.beginPrompt(abort.signal)
    execute.mockImplementationOnce(
      async (input) =>
        await new Promise((resolve) => {
          input.signal.addEventListener(
            'abort',
            () => resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: false }),
            { once: true },
          )
        }),
    )
    const pending = client.callTool({ name })
    await vi.waitFor(() => expect(execute).toHaveBeenCalled())
    abort.abort()
    expect((await pending).content).toEqual([{ type: 'text', text: 'cancelled' }])
    expect((await lease.inspectPermission!(permission(name))).response).toBeUndefined()
  })
  it('propagates an HTTP client cancellation into native tool execution', async () => {
    const { lease, execute, client, name } = await setup()
    lease.beginPrompt(new AbortController().signal)
    let receivedAbort!: (signal: AbortSignal) => void
    const executionStarted = new Promise<AbortSignal>((resolve) => {
      receivedAbort = resolve
    })
    execute.mockImplementationOnce(
      async (input) =>
        await new Promise((resolve) => {
          receivedAbort(input.signal)
          input.signal.addEventListener(
            'abort',
            () => resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: false }),
            { once: true },
          )
        }),
    )
    const controller = new AbortController()
    const pending = client.callTool({ name }, { signal: controller.signal })
    const signal = await executionStarted
    controller.abort()
    await expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
  })
  it('matches legacy cancellation IDs, rejects duplicate active IDs, and isolates leases', async () => {
    const first = await setup(undefined, ['file_read'], false)
    const second = await setup(undefined, ['file_read'], false)
    first.lease.beginPrompt(new AbortController().signal)
    second.lease.beginPrompt(new AbortController().signal)
    const firstSignal = new Promise<AbortSignal>((resolve) => {
      first.execute.mockImplementationOnce(
        async (input) =>
          await new Promise((done) => {
            resolve(input.signal)
            input.signal.addEventListener('abort', () => done({ content: [], isError: true }), { once: true })
          }),
      )
    })
    const secondSignal = new Promise<AbortSignal>((resolve) => {
      second.execute.mockImplementationOnce(
        async (input) =>
          await new Promise((done) => {
            resolve(input.signal)
            input.signal.addEventListener('abort', () => done({ content: [], isError: true }), { once: true })
          }),
      )
    })
    const call = (server: typeof first.server) =>
      rawMcp(
        server,
        {
          id: 'shared-id',
          method: 'tools/call',
          params: { name: 'file_read', arguments: { path: '/tmp/file' } },
        },
        '2025-03-26',
      )
    const pendingFirst = call(first.server)
    const pendingSecond = call(second.server)
    const [firstAbort, secondAbort] = await Promise.all([firstSignal, secondSignal])
    const duplicate = await call(first.server)
    expect(await duplicate.json()).toMatchObject({
      result: {
        isError: true,
        content: [{ type: 'text', text: 'ACP_TEAM_REQUEST_ID_COLLISION' }],
      },
    })
    expect(first.execute).toHaveBeenCalledTimes(1)
    await rawMcp(first.server, { method: 'notifications/cancelled', params: { requestId: 'unknown-id' } }, '2025-03-26')
    expect(firstAbort.aborted).toBe(false)
    await rawMcp(first.server, { method: 'notifications/cancelled', params: { requestId: 'shared-id' } }, '2025-03-26')
    await vi.waitFor(() => expect(firstAbort.aborted).toBe(true))
    expect(secondAbort.aborted).toBe(false)
    await rawMcp(second.server, { method: 'notifications/cancelled', params: { requestId: 'shared-id' } }, '2025-03-26')
    const [firstResult, secondResult] = await Promise.all([pendingFirst, pendingSecond])
    expect(await firstResult.json()).toMatchObject({ result: { isError: true } })
    expect(await secondResult.json()).toMatchObject({ result: { isError: true } })
    await vi.waitFor(() => expect(secondAbort.aborted).toBe(true))
    await rawMcp(first.server, { method: 'notifications/cancelled', params: { requestId: 'shared-id' } }, '2025-03-26')
    const reused = await call(first.server)
    expect(await reused.json()).toMatchObject({
      result: { isError: false, content: [{ type: 'text', text: 'file_read' }] },
    })
    expect(first.execute).toHaveBeenCalledTimes(2)
  })
  it('forwards cancellation through the stdio session proxy into native execution', async () => {
    const { openLease, execute } = createBridgeFixture()
    const lease = await openLease('stdio')
    lease.beginPrompt(new AbortController().signal)
    const server = lease.servers[0]!
    if (!('command' in server)) throw new Error('Expected stdio')
    const env = Object.fromEntries(server.env.map(({ name, value }) => [name, value]))
    expect(env.ELECTRON_RUN_AS_NODE).toBe('1')
    const transport = new StdioClientTransport({
      command: server.command,
      // This unit suite loads the TypeScript entry. The emitted command targets its built .js file.
      args: server.args.map((arg) => arg.replace(/team-mcp-stdio\.js$/, 'team-mcp-stdio.ts')),
      env,
      stderr: 'pipe',
    })
    const client = new Client({ name: 'stdio-cancellation-fixture', version: '1' })
    cleanup.push(async () => {
      await client.close()
      await transport.close()
    })
    await client.connect(transport)
    const name = 'list_agents'
    expect((await client.listTools()).tools.map((tool) => tool.name)).toContain(name)
    let receiveAbort!: (signal: AbortSignal) => void
    const executionStarted = new Promise<AbortSignal>((resolve) => {
      receiveAbort = resolve
    })
    execute.mockImplementationOnce(
      async (input) =>
        await new Promise((resolve) => {
          receiveAbort(input.signal)
          input.signal.addEventListener(
            'abort',
            () => resolve({ content: [{ type: 'text', text: 'cancelled' }], isError: false }),
            { once: true },
          )
        }),
    )
    const controller = new AbortController()
    const pending = client.callTool({ name }, { signal: controller.signal })
    const signal = await executionStarted
    controller.abort()
    await expect(pending).rejects.toThrow()
    await vi.waitFor(() => expect(signal.aborted).toBe(true))
  })
  it('releases the capability immediately when its native member or subagent runtime is disposed', async () => {
    const first = await setup()
    first.listeners.get('agent/disposed')!({ agent: first.agent })
    expect(first.lease.signal.aborted).toBe(true)
    await first.lease.close()
    await expect(fetch(first.server.url)).rejects.toThrow()
    const second = await setup()
    delete second.services.subagents
    second.listeners.get('internal/service')!('subagents')
    expect(second.lease.signal.aborted).toBe(true)
    expect(second.listeners.size).toBe(0)
  })
  it('presents a verified host tool name without granting approval or losing extra request context', async () => {
    const { lease, name, server, definitions } = await setup('codex', ['glob'], false, 'lead')
    const call = {
      toolCallId: 'display',
      rawInput: { server: server.name, tool: name },
      _meta: { is_mcp_tool_call: true },
    }
    const request: CreateElicitationRequest = {
      sessionId: 'acp',
      toolCallId: 'display',
      mode: 'form',
      message: `Allow the ${server.name} MCP server to run tool "${name}"?`,
      _meta: { codex_approval_kind: 'mcp_tool_call' },
      requestedSchema: {
        type: 'object',
        properties: { persist: { type: 'string', enum: ['once', 'session', 'always'] } },
      },
    }
    expect(lease.elicitationToolName!(request, call)).toBeUndefined()
    lease.beginPrompt(new AbortController().signal)
    expect(lease.elicitationToolName!(request, call)).toBe('glob')
    expect(
      lease.elicitationToolName!({ ...request, message: request.message + ' Additional scope!' }, call),
    ).toBeUndefined()
    expect(lease.elicitationToolName!(request, { ...call, toolCallId: 'other' })).toBeUndefined()
    expect(lease.elicitationToolName!(request, { ...call, rawInput: { server: 'other', tool: name } })).toBeUndefined()
    expect(lease.elicitationToolName!({ ...request, _meta: {} }, call)).toBeUndefined()
    expect(lease.elicitationToolName!(request, { ...call, name: 'mcp__another__glob' })).toBeUndefined()
    expect(
      lease.elicitationToolName!(request, { ...call, _meta: { ...call._meta, mcp: { server: 'other', tool: name } } }),
    ).toBeUndefined()
    definitions.delete('glob')
    expect(lease.elicitationToolName!(request, call)).toBeUndefined()
  })

  it.each(['antigravity', 'claude', 'codex', 'devin', 'codebuddy', 'opencode'])(
    'advertises live tools with eager hints only for %s when appropriate',
    async (profile) => {
      const { tools, client, listeners, hidden } = await setup(profile, ['apply_patch', 'read', 'todo_write'], false)
      expect(tools).toHaveLength(3)
      for (const tool of tools) {
        if (profile === 'antigravity') expect(tool._meta).toEqual({ 'antigravity/alwaysLoad': true })
        else expect(tool).not.toHaveProperty('_meta')
      }
      hidden.add('read')
      listeners.get('tools/change')!()
      expect((await client.listTools()).tools).toEqual(tools.filter((tool) => tool.name !== 'read'))
    },
  )

  it('leaves large Antigravity catalogs discoverable without forcing them into each turn', async () => {
    const names = Array.from({ length: 400 }, (_, i) => 'custom_workspace_tool_' + i)
    const { tools } = await setup('antigravity', names, false)
    expect(tools.map((tool) => tool.name).sort()).toEqual(names.sort())
    expect(tools.every((tool) => !tool._meta)).toBe(true)
  })

  it.each([32_768, 32_769])('measures %i UTF-8 bytes before Antigravity hints and after filtering', async (bytes) => {
    const events: LiveDiagnosticEvent[] = []
    const names = ['read', ...Array.from({ length: 22 }, (_, i) => 'custom_tool_' + i)]
    const f = createBridgeFixture('antigravity', names, false, 'lead', false, undefined, recordBridgeEvents(events))
    const parameters = f.definitions.get('read').parameters
    parameters.description = '界'
    const bare = [...f.definitions.values()].map(({ name, description, parameters }) => ({
      name,
      description,
      inputSchema: parameters,
    }))
    parameters.description += 'x'.repeat(bytes - Buffer.byteLength(JSON.stringify(bare)))
    const { tools, client } = await connectBridge(f)
    expect(tools).toHaveLength(23)
    const hinted = tools.filter((tool) => tool._meta?.['antigravity/alwaysLoad'] === true)
    expect(hinted).toHaveLength(bytes === 32_768 ? 23 : 0)
    expect(events.filter((event) => event.type === 'mcp/tools/list')).toEqual([
      {
        type: 'mcp/tools/list',
        sessionId: expect.stringMatching(/^h:/),
        leaseId: expect.stringMatching(/^h:/),
        toolCount: 23,
        schemaBytes: bytes,
        catalogBytes: Buffer.byteLength(JSON.stringify(tools)),
        eagerHintCount: hinted.length,
      },
    ])
    f.hidden.add('read')
    f.listeners.get('tools/change')!()
    const filtered = (await client.listTools()).tools
    expect(filtered).toHaveLength(22)
    expect(filtered.every((tool) => tool._meta?.['antigravity/alwaysLoad'] === true)).toBe(true)
    expect(events.at(-1)).toMatchObject({
      type: 'mcp/tools/list',
      toolCount: 22,
      eagerHintCount: 22,
      schemaBytes: Buffer.byteLength(JSON.stringify(bare.slice(1))),
      catalogBytes: Buffer.byteLength(JSON.stringify(filtered)),
    })
  })

  it('keeps an Antigravity dispatcher revocable without trusting its argument names as identity', async () => {
    const f = await setup('antigravity', ['read_image'], false)
    f.lease.beginPrompt(new AbortController().signal)
    const request = {
      ...f.permission(),
      toolCall: {
        toolCallId: 'dispatcher',
        name: 'call_mcp_tool',
        title: 'Run call_mcp_tool',
        rawInput: { ServerName: f.server.name, ToolName: 'read_image', Arguments: { path: 'test.png' } },
      },
    }
    const check = await f.lease.inspectPermission!(request)
    expect(check.reason).toBe('identity-unmatched')
    expect(check.verifiedToolName).toBeUndefined()
    const signal = f.lease.permissionSignal!(request)
    expect(signal?.aborted).toBe(false)
    f.hidden.add('read_image')
    f.listeners.get('tools/change')!()
    expect(signal?.aborted).toBe(true)
    expect(f.lease.validatePermissionDecision!(request)).toBe(false)
  })

  it('binds verified Antigravity lazy call_mcp_tool wrappers and unwraps arguments', async () => {
    const f = await setup('antigravity', ['web_fetch', 'memory_search', 'pwsh', 'apply_patch'], false)
    f.lease.beginPrompt(new AbortController().signal)

    const fetchCall = {
      toolCallId: 'agy-deferred-fetch',
      name: 'call_mcp_tool',
      title: 'MCP Tool web_fetch',
      kind: 'execute' as const,
      _meta: { antigravity: { autoReview: { escalated: true } } },
      rawInput: {
        ServerName: f.server.name,
        ToolName: 'web_fetch',
        Arguments: { url: 'https://example.com/report.html' },
      },
    }
    const fetchReq = { ...f.permission(), toolCall: fetchCall }
    expect(await f.lease.inspectPermission!(fetchReq)).toMatchObject({
      reason: 'approval-required',
      toolName: 'web_fetch',
      verifiedToolName: 'web_fetch',
      identitySource: 'antigravity-deferred-input',
      structuredIdentityPresent: true,
    })
    expect(f.lease.presentTool!(fetchCall)).toMatchObject({
      name: 'web_fetch',
      kind: 'fetch',
      rawInput: { url: 'https://example.com/report.html' },
    })

    const memCall = {
      toolCallId: 'agy-deferred-mem',
      name: 'call_mcp_tool',
      title: 'MCP Tool memory_search',
      kind: 'execute' as const,
      rawInput: {
        ServerName: f.server.name,
        ToolName: 'memory_search',
        Arguments: { query: 'test', scope: 'workspace' },
      },
    }
    expect(await f.lease.inspectPermission!({ ...f.permission(), toolCall: memCall })).toMatchObject({
      reason: 'approval-required',
      verifiedToolName: 'memory_search',
      identitySource: 'antigravity-deferred-input',
    })
    expect(f.lease.presentTool!(memCall)).toMatchObject({
      name: 'memory_search',
      kind: 'other',
      rawInput: { query: 'test', scope: 'workspace' },
    })

    const pwshCall = {
      toolCallId: 'agy-deferred-pwsh',
      name: 'call_mcp_tool',
      title: 'MCP Tool pwsh',
      kind: 'execute' as const,
      rawInput: {
        ServerName: f.server.name,
        ToolName: 'pwsh',
        Arguments: { command: 'git status' },
      },
    }
    expect(await f.lease.inspectPermission!({ ...f.permission(), toolCall: pwshCall })).toMatchObject({
      reason: 'approval-required',
      verifiedToolName: 'pwsh',
      identitySource: 'antigravity-deferred-input',
    })
    expect(f.lease.presentTool!(pwshCall)).toMatchObject({
      name: 'pwsh',
      kind: 'execute',
      rawInput: { command: 'git status' },
    })

    const patchCall = {
      toolCallId: 'agy-deferred-patch',
      name: 'call_mcp_tool',
      title: 'MCP Tool apply_patch',
      kind: 'edit' as const,
      rawInput: {
        ServerName: f.server.name,
        ToolName: 'apply_patch',
        Arguments: { input: '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch' },
      },
    }
    expect(f.lease.inspectPatch!(patchCall)).toMatchObject({
      arguments: { input: '*** Begin Patch\n*** Add File: a.txt\n+hi\n*** End Patch' },
    })

    // Conflicting, extra-field, bad-title, and bad-metadata wrappers stay unverified and fenced
    const baseDeferred = {
      toolCallId: 'agy-deferred-bad',
      name: 'call_mcp_tool',
      title: 'MCP Tool web_fetch',
      kind: 'execute' as const,
      rawInput: { ServerName: f.server.name, ToolName: 'web_fetch', Arguments: { url: 'https://example.com' } },
    }
    for (const bad of [
      { ...baseDeferred, name: `mcp_${f.server.name}_pwsh` },
      { ...baseDeferred, title: 'Run call_mcp_tool' },
      { ...baseDeferred, rawInput: { ToolName: 'web_fetch', Arguments: {} } },
      { ...baseDeferred, rawInput: { ...baseDeferred.rawInput, extra: true } },
      { ...baseDeferred, rawInput: { ServerName: f.server.name, ToolName: 'web_fetch', Arguments: null } },
      { ...baseDeferred, _meta: { mcp: { server: 'foreign', tool: 'web_fetch' } } },
      { ...baseDeferred, _meta: { antigravity: { server: 'foreign' } } },
      { ...baseDeferred, _meta: { is_mcp_tool_call: false } },
      { ...baseDeferred, _meta: { claudeCode: { toolName: 'web_fetch' } } },
    ]) {
      const req = { ...f.permission(), toolCall: bad }
      const check = await f.lease.inspectPermission!(req)
      expect(check.verifiedToolName, JSON.stringify(bad)).toBeUndefined()
      expect(f.lease.permissionSignal!(req)).toBeDefined()
    }

    const foreignReq = {
      ...f.permission(),
      toolCall: {
        ...baseDeferred,
        toolCallId: 'agy-deferred-foreign',
        rawInput: { ServerName: 'other_server', ToolName: 'web_fetch', Arguments: {} },
      },
    }
    expect(await f.lease.inspectPermission!(foreignReq)).toMatchObject({ reason: 'identity-unmatched' })
    expect(f.lease.permissionSignal!(foreignReq)).toBeUndefined()

    f.hidden.add('web_fetch')
    f.listeners.get('tools/change')!()
    expect(f.lease.permissionSignal!(fetchReq)?.aborted).toBe(true)
    expect(f.lease.validatePermissionDecision!(fetchReq)).toBe(false)
    expect(await f.lease.inspectPermission!(fetchReq)).toMatchObject({ reason: 'invalid-tool-name' })
  })

  it('isolates lazy Antigravity wrappers from direct identity, stale labels and other connections', async () => {
    const f = await setup('antigravity', ['web_fetch', 'read'], false)
    f.lease.beginPrompt(new AbortController().signal)
    const rawInput = { ServerName: f.server.name, ToolName: 'web_fetch', Arguments: { url: 'https://example.com' } }
    const call = { toolCallId: 'lazy', title: 'MCP Tool web_fetch', kind: 'execute' as const, rawInput }
    const valid = { ...f.permission(), toolCall: call }
    expect(await f.lease.inspectPermission!(valid)).toMatchObject({ verifiedToolName: 'web_fetch' })
    expect(f.lease.presentTool!(call)).toMatchObject({ name: 'web_fetch', kind: 'fetch', rawInput: rawInput.Arguments })
    const direct = `mcp_${f.server.name}_web_fetch`
    for (const change of [
      { name: direct, title: `Run ${direct}` },
      { _meta: { mcp: { server: f.server.name, tool: 'web_fetch' } }, title: 'MCP Tool read' },
      { _meta: { antigravity: { ServerName: 'another' } } },
      { _meta: { antigravity: { ToolName: 'read' } } },
      { rawInput: { ...rawInput, approvalContext: 'retain' } },
    ]) {
      const toolCall = { ...call, ...change }
      const request = { ...f.permission(), toolCall }
      expect((await f.lease.inspectPermission!(request)).verifiedToolName, JSON.stringify(change)).toBeUndefined()
      expect(f.lease.permissionSignal!(request)?.aborted).toBe(false)
      expect(f.lease.presentTool!(toolCall)).toMatchObject(toolCall)
    }
    const conflict = { ...f.permission(), toolCall: { ...call, title: 'MCP Tool read' } }
    expect((await f.lease.inspectPermission!(conflict)).verifiedToolName).toBeUndefined()
    const foreign = { ...f.permission(), toolCall: { ...call, rawInput: { ...rawInput, ServerName: 'other' } } }
    expect(await f.lease.inspectPermission!(foreign)).toMatchObject({ reason: 'identity-unmatched' })
    expect(f.lease.permissionSignal!(foreign)).toBeUndefined()
    expect(f.lease.presentTool!(foreign.toolCall).name).toBeUndefined()
    expect(f.lease.presentTool!({ toolCallId: call.toolCallId, status: 'completed' }).name).toBeUndefined()
    const mixed = {
      ...f.permission(),
      toolCall: {
        toolCallId: 'mixed',
        title: 'MCP Tool read',
        _meta: { mcp: { server: f.server.name, tool: 'web_fetch' } },
      },
    }
    expect((await f.lease.inspectPermission!(mixed)).verifiedToolName).toBeUndefined()
    f.hidden.add('read')
    f.listeners.get('tools/change')!()
    expect(f.lease.permissionSignal!(mixed)?.aborted).toBe(true)
    expect(f.lease.permissionSignal!(conflict)?.aborted).toBe(true)
    expect(f.lease.validatePermissionDecision!(conflict)).toBe(false)
    expect(f.lease.validatePermissionDecision!(valid)).toBe(true)
  })

  it('binds Antigravity direct requests to this live server, exact tool, and matching title', async () => {
    const f = await setup('antigravity', ['read', 'read_image', 'apply_patch'], false)
    f.lease.beginPrompt(new AbortController().signal)
    const name = `mcp_${f.server.name}_read_image`
    const call = { toolCallId: 'agy-direct', name, title: `Run ${name}`, rawInput: { path: 'file.png' } }
    const req = { ...f.permission(), toolCall: call }
    expect(await f.lease.inspectPermission!(req)).toMatchObject({
      reason: 'approval-required',
      verifiedToolName: 'read_image',
      identitySource: 'name',
      titleMatchesCurrentTool: true,
    })
    expect(f.lease.presentTool!(call)).toMatchObject({ name: 'read_image', rawInput: { path: 'file.png' } })
    expect(f.lease.validatePermissionDecision!(req)).toBe(true)
    const withMeta = { ...req, toolCall: { ...call, _meta: { mcp: { server: f.server.name, tool: 'read_image' } } } }
    expect(await f.lease.inspectPermission!(withMeta)).toMatchObject({
      verifiedToolName: 'read_image',
      identitySource: 'antigravity-meta',
    })
    const flagged = { ...req, toolCall: { ...call, _meta: { is_mcp_tool_call: true } } }
    expect(await f.lease.inspectPermission!(flagged)).toMatchObject({ verifiedToolName: 'read_image' })
    const unknown = name + '_other'
    expect(
      await f.lease.inspectPermission!({ ...req, toolCall: { ...call, name: unknown, title: `Run ${unknown}` } }),
    ).toMatchObject({ reason: 'invalid-tool-name' })
    f.hidden.add('read_image')
    f.listeners.get('tools/change')!()
    expect(f.lease.permissionSignal!(req)?.aborted).toBe(true)
    expect(f.lease.validatePermissionDecision!(req)).toBe(false)
    expect(await f.lease.inspectPermission!(req)).toMatchObject({ reason: 'invalid-tool-name' })
  })

  it('fences contradictory Claude server evidence without claiming unrelated native calls', async () => {
    const f = await setup('claude', ['apply_patch'], false)
    f.lease.beginPrompt(new AbortController().signal)
    const request = (toolName: string, server: string) => ({
      ...f.permission(),
      toolCall: { toolCallId: 'claude-bridge', _meta: { claudeCode: { toolName, mcpServer: { name: server } } } },
    })
    const name = `mcp__${f.server.name}__apply_patch`
    expect(await f.lease.inspectPermission!(request(name, f.server.name))).toMatchObject({
      verifiedToolName: 'apply_patch',
    })
    const conflict = request(name, 'foreign')
    const native = request('mcp__foreign__apply_patch', 'foreign')
    for (const req of [conflict, native])
      expect(await f.lease.inspectPermission!(req)).toMatchObject({ reason: 'identity-unmatched' })
    expect(f.lease.permissionSignal!(native)).toBeUndefined()
    expect(f.lease.permissionSignal!(conflict)?.aborted).toBe(false)
    f.hidden.add('apply_patch')
    f.listeners.get('tools/change')!()
    expect(f.lease.permissionSignal!(conflict)?.aborted).toBe(true)
  })

  it('withdraws an ambiguous approval when either advertised target is revoked', async () => {
    const f = await setup('antigravity', ['read', 'apply_patch'], false)
    f.lease.beginPrompt(new AbortController().signal)
    const name = `mcp_${f.server.name}_read`
    const req = {
      ...f.permission(),
      toolCall: {
        toolCallId: 'contradictory',
        name,
        title: `Run ${name}`,
        _meta: { mcp: { server: f.server.name, tool: 'apply_patch' } },
      },
    }
    expect(await f.lease.inspectPermission!(req)).toMatchObject({ reason: 'identity-unmatched' })
    expect(f.lease.permissionSignal!(req)?.aborted).toBe(false)
    f.hidden.add('apply_patch')
    f.listeners.get('tools/change')!()
    expect(f.lease.permissionSignal!(req)?.aborted).toBe(true)
    expect(f.lease.validatePermissionDecision!(req)).toBe(false)
  })

  it('keeps conflicting Antigravity direct claims and title-only calls unverified', async () => {
    const f = await setup('antigravity', ['read', 'apply_patch'], false)
    f.lease.beginPrompt(new AbortController().signal)
    const name = `mcp_${f.server.name}_apply_patch`
    const call = { toolCallId: 'unverified', name, title: `Run ${name}` }
    const titleOnly = { ...f.permission(), toolCall: { toolCallId: 'title', title: call.title } }
    expect(await f.lease.inspectPermission!(titleOnly)).toMatchObject({
      reason: 'identity-unmatched',
      titleMatchesCurrentTool: true,
    })
    expect(f.lease.presentTool!(titleOnly.toolCall).name).toBeUndefined()
    const meta = { mcp: { server: f.server.name, tool: 'apply_patch' } }
    for (const change of [
      { title: null },
      { title: `Run mcp_${f.server.name}_read` },
      { name: 'read' },
      { name: 'mcp_foreign_apply_patch' },
      { _meta: { mcp: null } },
      { _meta: { is_mcp_tool_call: false } },
      { _meta: { mcp: { server: 'foreign', tool: 'apply_patch' } } },
      { _meta: { mcp: { server: f.server.name, tool: 'read' } } },
      { _meta: { claudeCode: { toolName: 'read' } } },
      { _meta: { 'cognition.ai/toolName': 'read' } },
      { _meta: meta, title: `Run mcp_${f.server.name}_read` },
      {
        _meta: {
          ...meta,
          claudeCode: { toolName: `mcp__${f.server.name}__apply_patch`, mcpServer: { name: 'foreign' } },
        },
      },
      { name: 'apply_patch', _meta: { ...meta, 'codebuddy.ai/toolName': 'read' } },
      { name: 'apply_patch', _meta: meta, title: `${f.server.name}_read` },
      { rawInput: { serverName: 'foreign', toolName: 'read', arguments: {} } },
      { rawInput: { server: 'foreign', tool: 'read', arguments: {} } },
      { rawInput: { ServerName: f.server.name, ToolName: 'read', Arguments: {} } },
      { _meta: { 'codebuddy.ai/toolName': 'read' } },
    ]) {
      const req = { ...f.permission(), toolCall: { ...call, ...change } }
      const check = await f.lease.inspectPermission!(req)
      expect(check, JSON.stringify(change)).toMatchObject({ reason: 'identity-unmatched' })
      expect(check.verifiedToolName).toBeUndefined()
      expect(f.lease.permissionSignal!(req)).toBeDefined()
    }
    f.hidden.add('apply_patch')
    f.listeners.get('tools/change')!()
    expect(f.lease.permissionSignal!(titleOnly)?.aborted).toBe(true)
    const other = await setup('claude', ['read'], false)
    other.lease.beginPrompt(new AbortController().signal)
    const foreign = `mcp_${other.server.name}_read`
    expect(
      await other.lease.inspectPermission!({
        ...other.permission(),
        toolCall: { ...call, name: foreign, title: `Run ${foreign}` },
      }),
    ).toMatchObject({ reason: 'identity-unmatched' })
  })

  it('keeps DSH tools admitted and separates native presentation from DSH permission', async () => {
    const retained = [
      'read',
      'bash',
      'glob',
      'web_fetch',
      'web_search',
      'job_list',
      'job_output',
      'job_kill',
      'ask_user_question',
    ]
    const { ctx, lease, server, tools, permission } = await setup('antigravity', retained)
    lease.beginPrompt(new AbortController().signal)
    expect(tools.map((tool) => tool.name)).toEqual(expect.arrayContaining(retained))

    // Native execute details affect presentation only.
    const nativeBashCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-native-bash-1',
        title: 'git status',
        kind: 'execute',
        rawInput: { CommandLine: 'git status', Cwd: '/workspace' },
      },
    }
    expect(await lease.inspectPermission!(nativeBashCall)).toMatchObject({ reason: 'identity-unmatched' })
    expect((await lease.inspectPermission!(nativeBashCall)).response).toBeUndefined()
    expect(lease.validatePermissionDecision!(nativeBashCall)).toBe(false)

    const foreignMcpCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-foreign-mcp-native-shaped',
        name: 'mcp__foreign__delete_file',
        kind: 'execute',
        rawInput: { command: 'synthetic-action' },
        _meta: { is_mcp_tool_call: true, mcp: { server: 'foreign', tool: 'delete_file' } },
      },
    }
    expect(await lease.inspectPermission!(foreignMcpCall)).toMatchObject({ reason: 'identity-unmatched' })
    expect((await lease.inspectPermission!(foreignMcpCall)).response).toBeUndefined()

    const unknownOwnMcpCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-unknown-own-mcp',
        name: `${server.name}_unknown_tool`,
        kind: 'execute',
        rawInput: { CommandLine: 'synthetic-action' },
        _meta: { is_mcp_tool_call: true, mcp: { server: server.name, tool: 'unknown_tool' } },
      },
    }
    expect(await lease.inspectPermission!(unknownOwnMcpCall)).toMatchObject({
      reason: 'invalid-tool-name',
      response: { outcome: { outcome: 'cancelled' } },
    })
    const presentedBash = lease.presentTool!(nativeBashCall.toolCall)
    expect(presentedBash).toMatchObject({
      title: 'git status',
      name: 'bash',
      kind: 'execute',
      rawInput: {
        CommandLine: 'git status',
        Cwd: '/workspace',
        command: 'git status',
        cwd: '/workspace',
      },
    })

    // Output and content normalization for bash
    const bashResult = lease.presentTool!({
      ...nativeBashCall.toolCall,
      rawOutput: {
        combinedOutput: 'On branch main\n',
        exitCode: 0,
      },
    })
    expect(bashResult).toMatchObject({
      name: 'bash',
      kind: 'execute',
      rawOutput: {
        combinedOutput: 'On branch main\n',
        formatted_output: 'On branch main\n',
        exitCode: 0,
        exit_code: 0,
      },
      content: [{ type: 'content', content: { type: 'text', text: 'On branch main\n' } }],
    })

    // Native read (view_file) with AbsolutePath
    const nativeReadCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-native-read-1',
        title: 'view_file',
        kind: 'read',
        rawInput: { AbsolutePath: '/workspace/src/index.ts' },
      },
    }
    expect(await lease.inspectPermission!(nativeReadCall)).toMatchObject({ reason: 'identity-unmatched' })
    expect((await lease.inspectPermission!(nativeReadCall)).response).toBeUndefined()
    expect(lease.validatePermissionDecision!(nativeReadCall)).toBe(false)
    const presentedRead = lease.presentTool!(nativeReadCall.toolCall)
    expect(presentedRead).toMatchObject({
      name: 'read',
      kind: 'read',
      rawInput: {
        AbsolutePath: '/workspace/src/index.ts',
        path: '/workspace/src/index.ts',
        file_path: '/workspace/src/index.ts',
      },
    })

    // Retryable provider errors remain visible as evidence.
    const retryErrorRead = lease.presentTool!({
      ...nativeReadCall.toolCall,
      rawOutput:
        'Encountered retryable error from model provider: Agent execution terminated due to error. ("Error 503...")',
    })
    expect(retryErrorRead.rawOutput).toContain('Encountered retryable error from model provider')

    // Native edit (write_to_file) with TargetFile
    const nativeEditCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-native-edit-1',
        title: 'write_to_file',
        kind: 'edit',
        rawInput: { TargetFile: '/workspace/src/index.ts', CodeContent: 'test' },
      },
    }
    expect(await lease.inspectPermission!(nativeEditCall)).toMatchObject({ reason: 'identity-unmatched' })
    expect((await lease.inspectPermission!(nativeEditCall)).response).toBeUndefined()
    expect(lease.validatePermissionDecision!(nativeEditCall)).toBe(false)
    const presentedEdit = lease.presentTool!(nativeEditCall.toolCall)
    expect(presentedEdit).toMatchObject({
      name: 'edit',
      kind: 'edit',
      rawInput: {
        TargetFile: '/workspace/src/index.ts',
        path: '/workspace/src/index.ts',
        file_path: '/workspace/src/index.ts',
      },
    })

    // Preserved MCP tool: glob
    const globName = tools.find((tool) => tool.name === 'glob')!.name
    const mcpGlobCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-glob-1',
        title: `${server.name}_${globName}`,
        kind: 'other',
        _meta: {
          mcp: { tool: globName, server: server.name },
          is_mcp_tool_call: true,
        },
      },
    }
    expect(await lease.inspectPermission!(mcpGlobCall)).toMatchObject({
      reason: 'approval-required',
      toolName: globName,
      identitySource: 'antigravity-meta',
      structuredIdentityPresent: true,
      titleMatchesCurrentTool: true,
    })
    expect((await lease.inspectPermission!(mcpGlobCall)).response).toBeUndefined()

    const fullyQualifiedMcpGlob: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-glob-qualified',
        name: `mcp__${server.name}__${globName}`,
        title: `${server.name}_${globName}`,
        kind: 'other',
        _meta: {
          is_mcp_tool_call: true,
          server: server.name,
          serverName: server.name,
          tool: globName,
          toolName: globName,
          mcp: { server: server.name, serverName: server.name, tool: globName, toolName: globName },
        },
      },
    }
    expect(await lease.inspectPermission!(fullyQualifiedMcpGlob)).toMatchObject({
      reason: 'approval-required',
      toolName: globName,
      identitySource: 'antigravity-meta',
    })

    const conflictingMetadata = [
      { is_mcp_tool_call: false, mcp: { server: server.name, tool: globName } },
      { server: 'dshteam_foreign', mcp: { server: server.name, tool: globName } },
      { tool: 'read', mcp: { server: server.name, tool: globName } },
      { mcp: { server: server.name, serverName: 'dshteam_foreign', tool: globName } },
      { mcp: { server: server.name, tool: globName, toolName: 'read' } },
      { 'cognition.ai/toolName': 'mcp__dshteam_foreign__glob', mcp: { server: server.name, tool: globName } },
    ]
    for (const [index, metadata] of conflictingMetadata.entries()) {
      const conflict: RequestPermissionRequest = {
        ...permission(),
        toolCall: {
          toolCallId: `agy-meta-conflict-${index}`,
          title: `${server.name}_${globName}`,
          kind: 'other',
          _meta: metadata,
        },
      }
      expect(await lease.inspectPermission!(conflict)).toMatchObject({ reason: 'identity-unmatched' })
      expect((await lease.inspectPermission!(conflict)).response).toBeUndefined()
      // The conflicting title remains manual, but its advertised target can still be revoked.
      expect(lease.validatePermissionDecision!(conflict)).toBe(true)
      expect(lease.permissionSignal!(conflict)?.aborted).toBe(false)
    }

    const conflictingName: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-meta-name-conflict',
        name: `mcp__${server.name}__read`,
        title: `${server.name}_${globName}`,
        kind: 'other',
        _meta: { mcp: { server: server.name, tool: globName } },
      },
    }
    expect(await lease.inspectPermission!(conflictingName)).toMatchObject({ reason: 'identity-unmatched' })

    // Rejects foreign server in metadata
    const foreignCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-foreign',
        title: `dshteam_foreign_${globName}`,
        _meta: {
          mcp: { tool: globName, server: 'dshteam_foreign' },
          is_mcp_tool_call: true,
        },
      },
    }
    expect(await lease.inspectPermission!(foreignCall)).toMatchObject({
      reason: 'identity-unmatched',
    })

    // Antigravity native questions use request_permission, not an inferred
    // host-tool identity from an elicitation form.
    expect(lease.elicitationToolName!({ mode: 'form', toolCallId: 'agy-glob-1' } as never, mcpGlobCall.toolCall)).toBe(
      undefined,
    )

    const interactionWithOwnToolTitle = {
      toolCallId: 'interaction_30c0e13e',
      status: 'pending' as const,
      title: `${server.name}_${globName}`,
      rawInput: {},
    }
    expect(lease.presentTool!(interactionWithOwnToolTitle)).toEqual(interactionWithOwnToolTitle)
    const interactionPermission: RequestPermissionRequest = {
      ...permission(),
      toolCall: interactionWithOwnToolTitle,
    }
    expect(await lease.inspectPermission!(interactionPermission)).toMatchObject({ reason: 'identity-unmatched' })
    expect((await lease.inspectPermission!(interactionPermission)).response).toBeUndefined()
    expect(
      lease.elicitationToolName!(
        { mode: 'form', toolCallId: interactionWithOwnToolTitle.toolCallId } as never,
        {
          ...interactionWithOwnToolTitle,
          _meta: { mcp: { server: server.name, tool: globName } },
        } as never,
      ),
    ).toBeUndefined()

    for (const invalidMeta of [null, 'invalid', undefined]) {
      const invalidMetaCall: RequestPermissionRequest = {
        ...permission(),
        toolCall: {
          toolCallId: `agy-invalid-meta-${String(invalidMeta)}`,
          title: `${server.name}_glob`,
          kind: 'other',
          _meta: invalidMeta === undefined ? { is_mcp_tool_call: true } : { mcp: invalidMeta },
        },
      }
      expect(await lease.inspectPermission!(invalidMetaCall)).toMatchObject({ reason: 'identity-unmatched' })
      expect((await lease.inspectPermission!(invalidMetaCall)).response).toBeUndefined()
    }

    // Normalizes extended tool kinds
    const presentationOnlyTitle = {
      toolCallId: 'agy-glob',
      title: `${server.name}_glob`,
      kind: 'other' as const,
    }
    expect(await lease.inspectPermission!({ ...permission(), toolCall: presentationOnlyTitle })).toMatchObject({
      reason: 'identity-unmatched',
      titleMatchesCurrentTool: true,
    })
    expect(
      (await lease.inspectPermission!({ ...permission(), toolCall: presentationOnlyTitle })).response,
    ).toBeUndefined()
    expect(lease.validatePermissionDecision!({ ...permission(), toolCall: presentationOnlyTitle })).toBe(false)
    expect(lease.presentTool!(presentationOnlyTitle)).toMatchObject({
      name: 'glob',
      title: 'glob',
      kind: 'search',
    })
    expect(tools.map((tool) => tool.name)).not.toContain('ask_question')
    const askAlias = { toolCallId: 'agy-ask-alias', title: `${server.name}_ask_question`, kind: 'other' as const }
    expect(lease.presentTool!(askAlias)).toEqual(askAlias)
    const askAliasPermission: RequestPermissionRequest = {
      ...permission(),
      toolCall: { ...askAlias, toolCallId: 'agy-ask-alias-permission' },
    }
    expect(await lease.inspectPermission!(askAliasPermission)).toMatchObject({
      reason: 'identity-unmatched',
    })
    const askUserTool = tools.find((tool) => tool.name === 'ask_user_question')!
    const dshAskUserCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-dsh-ask-user',
        name: `mcp__${server.name}__${askUserTool.name}`,
        kind: 'other',
        _meta: { is_mcp_tool_call: true, mcp: { server: server.name, tool: askUserTool.name } },
      },
    }
    expect(await lease.inspectPermission!(dshAskUserCall)).toMatchObject({
      reason: 'approval-required',
      toolName: 'ask_user_question',
    })
    expect(lease.presentTool!(dshAskUserCall.toolCall)).toMatchObject({
      name: 'ask_user_question',
      title: 'ask_user_question',
    })
    expect(
      lease.presentTool!({
        toolCallId: 'agy-native-ask',
        name: 'ask_question',
        rawInput: { questions: [{ question: 'Continue?', options: ['Yes', 'No'] }] },
      }),
    ).toMatchObject({
      name: 'ask_question',
      title: 'ask_question',
    })
    expect(
      lease.presentTool!({
        toolCallId: 'agy-native-ask-out',
        name: 'ask_question',
        rawOutput: { answers: [{ id: 'q1', selected: ['Yes'] }] },
      }),
    ).toMatchObject({
      name: 'ask_question',
      content: [{ type: 'content', content: { type: 'text', text: 'A1: Yes' } }],
    })

    // Native ask_question is outside this DSH MCP lease and cannot receive a bridge decision.
    const nativeAskCall: RequestPermissionRequest = {
      ...permission(),
      toolCall: {
        toolCallId: 'agy-native-ask-perm',
        name: 'ask_question',
        rawInput: { questions: [{ question: 'Continue?', options: ['Yes', 'No'] }] },
      },
    }
    expect(await lease.inspectPermission!(nativeAskCall)).toMatchObject({ reason: 'identity-unmatched' })
    expect(lease.validatePermissionDecision!(nativeAskCall)).toBe(false)

    // Verify DSH tool bridge key stability for Antigravity wireProfile
    const agySchemas = [
      { name: 'ask_user_question', description: 'ask_user_question', parameters: { type: 'object' } },
      { name: 'read', description: 'read', parameters: { type: 'object' } },
      { name: 'glob', description: 'glob', parameters: { type: 'object' } },
    ]
    const dshToolBridgeKey = createDshToolBridgeKey()
    const agyKey = dshToolBridgeKey(ctx, 'lead', agySchemas)
    expect(dshToolBridgeKey(ctx, 'lead', agySchemas)).toBe(agyKey)
  })

  it('distinguishes Antigravity direct calls from title-only calls after SDK decoding', async () => {
    const { lease, server } = await setup('antigravity', ['glob'], false)
    const lifetime = new AbortController()
    lease.beginPrompt(lifetime.signal)
    const subprocess = await sharedTestSubprocess()
    const observed: Array<{
      meta: unknown
      inspection: unknown
    }> = []
    const script = `
let buffer = '';
let promptId;
const send = (message) => process.stdout.write(JSON.stringify(message) + '\\n');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\\n')) >= 0) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    if (!line.trim()) continue;
    const message = JSON.parse(line);
    if (message.method === 'initialize') {
      send({ jsonrpc: '2.0', id: message.id, result: { protocolVersion: 1, agentInfo: { name: 'agy-malformed-meta', version: '1' }, agentCapabilities: {} } });
    } else if (message.method === 'session/new') {
      send({ jsonrpc: '2.0', id: message.id, result: { sessionId: 'agy-malformed-session' } });
    } else if (message.method === 'session/prompt') {
      promptId = message.id;
      send({
        jsonrpc: '2.0',
        id: 41,
        method: 'session/request_permission',
        params: {
          sessionId: 'agy-malformed-session',
          toolCall: {
            toolCallId: 'agy-malformed-meta',
            title: ${JSON.stringify(`${server.name}_glob`)},
            kind: 'other',
            rawInput: { arguments: {} },
            _meta: [],
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        },
      });
    } else if (message.id === 41) {
      const name = ${JSON.stringify(`mcp_${server.name}_glob`)};
      send({jsonrpc:'2.0',id:42,method:'session/request_permission',params:{
        sessionId:'agy-malformed-session',
        toolCall:{toolCallId:'agy-direct',name,title:'Run '+name,kind:'other',rawInput:{pattern:'*.ts'}},
        options:[{optionId:'deny',name:'Deny',kind:'reject_once'}],
      }});
    } else if (message.id === 42) {
      const stopReason = message.result?.outcome?.outcome === 'selected' ? 'end_turn' : 'cancelled';
      send({ jsonrpc: '2.0', id: promptId, result: { stopReason } });
    }
  }
});
setInterval(() => {}, 1 << 30);
`
    const connection = new AcpClientConnection(
      {
        argv: [process.execPath, '-e', script],
        cwd: process.cwd(),
        env: {},
        subprocess: subprocess.seam,
      },
      {
        onPermissionRequest: async (request) => {
          const inspection = await lease.inspectPermission!(request)
          observed.push({ meta: request.toolCall._meta, inspection })
          return inspection?.response ?? { outcome: { outcome: 'cancelled' } }
        },
      },
    )
    cleanup.push(() => connection.close())

    await connection.initialize()
    const session = await connection.newSession()
    const result = await connection.prompt(session.sessionId, [{ type: 'text', text: 'exercise parser' }])
    expect(result.stopReason).toBe('cancelled')
    expect(observed).toMatchObject([
      {
        meta: undefined,
        inspection: { reason: 'identity-unmatched' },
      },
      { meta: undefined, inspection: { reason: 'approval-required', verifiedToolName: 'glob' } },
    ])
  }, 15_000)

  it('delegates native and bridged Antigravity requests to approval', async () => {
    const ask = await setup('antigravity', ['glob'], true, 'lead')
    ask.lease.beginPrompt(new AbortController().signal)

    // Native execute is left to the native ACP permission handler.
    const nativeBashAsk: RequestPermissionRequest = {
      ...ask.permission(),
      toolCall: {
        toolCallId: 'agy-native-bash-ask',
        title: 'git status',
        kind: 'execute',
        rawInput: { CommandLine: 'git status' },
      },
    }
    expect(await ask.lease.inspectPermission!(nativeBashAsk)).toMatchObject({ reason: 'identity-unmatched' })
    expect((await ask.lease.inspectPermission!(nativeBashAsk)).response).toBeUndefined()

    // Advertised MCP tool
    const globName = ask.tools.find((tool) => tool.name === 'glob')!.name
    const mcpGlobAsk: RequestPermissionRequest = {
      ...ask.permission(),
      toolCall: {
        toolCallId: 'agy-glob-ask',
        title: `${ask.server.name}_${globName}`,
        kind: 'other',
        _meta: {
          mcp: { tool: globName, server: ask.server.name },
          is_mcp_tool_call: true,
        },
      },
    }
    expect(await ask.lease.inspectPermission!(mcpGlobAsk)).toMatchObject({
      reason: 'approval-required',
      toolName: globName,
      identitySource: 'antigravity-meta',
    })
    expect((await ask.lease.inspectPermission!(mcpGlobAsk)).response).toBeUndefined()
  })

  it('keeps Antigravity metadata and presentation rules scoped to Antigravity', async () => {
    const devin = await setup('devin', ['glob', 'write'], false)
    devin.lease.beginPrompt(new AbortController().signal)

    const foreignProtocolMeta: RequestPermissionRequest = {
      ...devin.permission(),
      toolCall: {
        toolCallId: 'devin-unknown-mcp-meta',
        kind: 'other',
        _meta: { is_mcp_tool_call: true, mcp: { server: devin.server.name, tool: 'glob' } },
      },
    }
    expect(await devin.lease.inspectPermission!(foreignProtocolMeta)).toMatchObject({ reason: 'identity-unmatched' })

    const originalRawInput = { path: '/workspace/a.ts', extra: 'preserve' }
    const presented = devin.lease.presentTool!({
      toolCallId: 'devin-write-presentation',
      name: `mcp__${devin.server.name}__write`,
      kind: 'other',
      rawInput: originalRawInput,
      rawOutput: 'original output',
    })
    expect(presented).toMatchObject({
      name: 'write',
      title: 'write',
      kind: 'other',
      rawInput: originalRawInput,
      rawOutput: 'original output',
    })
  })
})
