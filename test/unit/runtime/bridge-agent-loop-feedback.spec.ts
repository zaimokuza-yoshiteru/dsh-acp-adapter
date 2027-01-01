import type {} from '@deepseek-ai/dsh-llm/types'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, LlmAdapter, MessageId, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import type { PostToolDecision } from '@deepseek-ai/dsh-tools'
import AgentRegistry from '@deepseek-ai/dsh-agent'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'

declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'bridge-feedback': { kind: 'bridge-feedback' }
  }
}

const cleanup: Array<() => Promise<unknown> | unknown> = []
const feedbackText = 'feedback from the bridged tool'

afterEach(async () => {
  await Promise.allSettled(
    cleanup
      .splice(0)
      .reverse()
      .map((close) => close()),
  )
})

class ScriptedAdapter extends LlmAdapter {
  readonly requests: GenerateOptions[] = []
  firstResponse = toolCallResponse('native-step-call', 'native_step')
  beforeRequest?: (options: GenerateOptions, index: number) => Promise<void>
  private firstResponseGate: Promise<void> | undefined
  private releaseFirstResponseGate: (() => void) | undefined

  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model })
  }

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const index = this.requests.push(options) - 1
    await this.beforeRequest?.(options, index)
    if (index === 0) await this.firstResponseGate
    if (index === 0 && options.signal?.aborted) throw new Error('request cancelled by test')
    const chunks = index === 0 ? this.firstResponse : textResponse('done')
    for (const chunk of chunks) {
      if (options.signal?.aborted) throw new Error('request cancelled by test')
      yield chunk
    }
  }

  holdFirstResponse(): void {
    this.firstResponseGate = new Promise<void>((resolve) => {
      this.releaseFirstResponseGate = resolve
    })
  }

  releaseFirstResponse(): void {
    this.releaseFirstResponseGate?.()
  }
}

function textResponse(text: string): StreamChunk[] {
  return [
    { type: 'block-start', index: 0, blockType: 'text' },
    { type: 'text-delta', index: 0, text },
    { type: 'block-end', index: 0, block: { type: 'text', text } },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'stop' } },
  ]
}

function toolCallResponse(id: string, name: string): StreamChunk[] {
  const callId = ToolCallId(id)
  return [
    { type: 'block-start', index: 0, blockType: 'tool-call' },
    {
      type: 'block-end',
      index: 0,
      block: { type: 'tool-call', id: callId, name, arguments: '{}' },
    },
    { type: 'usage', usage: { inputTokens: 1, outputTokens: 1 } },
    { type: 'finish', reason: { kind: 'tool-calls' } },
  ]
}

function messageTexts(request: GenerateOptions): string[] {
  return request.messages.flatMap((message) =>
    message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])),
  )
}

function expectFeedbackOnce(request: GenerateOptions): void {
  expect(messageTexts(request).filter((text) => text === feedbackText)).toHaveLength(1)
}

async function createHarness(sessionId: string, ctx = new Context()) {
  cleanup.push(() => ctx.fiber.dispose())
  await ctx.use(LlmRuntime)
  await ctx.use(SessionStore)
  await ctx.use(MemorySessionDataService)
  await ctx.use(SessionProjectionRegistry)
  await ctx.use(SystemPrompt, {})
  await ctx.use(ToolRuntime)
  await ctx.use(AgentRegistry)
  await ctx.use(AgentLoop)
  ctx.tools.setRoot(new NativeToolRegistry())
  const bridgeExecutionEntered = Promise.withResolvers<void>()
  let bridgeGate: Promise<void> | undefined
  let releaseBridgeExecution: (() => void) | undefined
  const bridgedExecute = vi.fn(async () => {
    bridgeExecutionEntered.resolve()
    await bridgeGate
    return 'host tool completed'
  })
  let feedbackMessageId: MessageId | undefined
  ctx.tools.register(
    defineTool({
      name: 'bridge_feedback',
      description: 'A local test tool exposed over the bridge.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      execute: bridgedExecute,
    }),
  )
  ctx.tools.register(
    defineTool({
      name: 'native_step',
      description: 'Continue the native agent loop.',
      parameters: {},
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute() {
        return 'native step completed'
      },
    }),
  )
  cleanup.push(
    ctx.on('tools/post-execute', async (exec): Promise<PostToolDecision> =>
      exec.name === 'bridge_feedback'
        ? (() => {
            const message = createUserMessage({
              content: [{ type: 'text', text: feedbackText }],
              source: { kind: 'bridge-feedback' },
            })
            feedbackMessageId = message.id
            return {
              kind: 'accept',
              additionalContexts: [message],
            }
          })()
        : { kind: 'accept' },
    ),
  )

  const adapter = new ScriptedAdapter()
  ctx.llm.registerAdapter(['bridge-feedback-test'], adapter)
  const { agent } = await ctx.agents.create({
    sessionId: SessionId(sessionId),
    agentOptions: {
      provider: 'bridge-feedback-test',
      model: 'scripted',
    },
  })
  ctx.tools.register(
    defineTool({
      name: 'consume_feedback',
      description: 'Deliver the pending feedback in the tool result.',
      parameters: { message_id: { type: 'string', required: true } },
      output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
      async execute(args) {
        const message = agent.inbox.nextStep.find((item) => item.id === args.message_id)
        if (!agent.inbox.remove(MessageId(args.message_id))) throw new Error('Feedback was already removed')
        return message?.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('') ?? ''
      },
    }),
  )
  const assembly = await ctx.systemPrompt.assemble({ scope: agent })
  const lease = (await createDshToolBridge(
    ctx as never,
    agent.id,
    { mcpCapabilities: { http: true } },
    undefined,
    assembly.tools,
  ))!
  cleanup.push(() => lease.close())

  const server = lease.servers[0]
  if (!server || !('url' in server)) throw new Error('Expected a local HTTP MCP server')
  const client = new Client({ name: 'bridge-agent-loop-feedback-test', version: '1' })
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
  cleanup.push(() => client.close())

  const invokeBridgeTool = async () => {
    return await client.callTool({ name: 'bridge_feedback', arguments: {} })
  }

  const holdBridgeExecution = () => {
    bridgeGate = new Promise<void>((resolve) => {
      releaseBridgeExecution = resolve
    })
  }

  const beginBridgePrompt = (signal: AbortSignal) => lease.beginPrompt(signal)
  return {
    ctx,
    client,
    agent: agent as Agent,
    adapter,
    bridgedExecute,
    invokeBridgeTool,
    beginBridgePrompt,
    lease,
    bridgeExecutionEntered: bridgeExecutionEntered.promise,
    get feedbackMessageId() {
      return feedbackMessageId
    },
    holdBridgeExecution,
    releaseBridgeExecution: () => releaseBridgeExecution?.(),
  }
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

describe('real AgentLoop and HTTP bridge feedback handoff', () => {
  it.each([false, true])(
    'refreshes guidance after consuming a queued user requirement, remaining=%s',
    async (remaining) => {
      const fixture = await createHarness('user-queue-' + remaining)
      const { adapter, agent, client, lease } = fixture
      adapter.firstResponse = textResponse('continued the original task')
      const queued = (text: string) =>
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text }] })
      const requirement = queued('Add a regression test')
      const pending = queued('Check the mobile layout')
      const steps: {
        tool: string
        nextStep: number
        nextTurn: number
        guidance: string
        consumedRequirement: boolean
      }[] = []
      const invoke = async (tool: string, args: Record<string, string> = {}) => {
        const result = await client.callTool({ name: tool, arguments: args })
        expect(result.isError).not.toBe(true)
        const text = JSON.stringify(result.content)
        const guidance = text.includes('DSH has queued input')
          ? 'yield'
          : text.includes('DSH no longer has queued input')
            ? 'continue'
            : 'none'
        steps.push({
          tool,
          nextStep: agent.inbox.nextStep.length,
          nextTurn: agent.inbox.nextTurn.length,
          guidance,
          consumedRequirement: text.includes('Add a regression test'),
        })
      }
      adapter.beforeRequest = async (options, index) => {
        fixture.beginBridgePrompt(options.signal!)
        if (index === 0) {
          agent.inject(requirement)
          if (remaining) agent.inject(pending)
          await invoke('native_step')
          await invoke('consume_feedback', { message_id: requirement.id })
          await invoke('native_step')
        }
        lease.endPrompt({ stopReason: 'end_turn' })
        await lease.drainPrompt!()
      }
      send(agent, 'Review the patch')
      await agent.whenIdle()
      expect(steps.map((step) => step.guidance)).toEqual(
        remaining ? ['yield', 'yield', 'yield'] : ['yield', 'continue', 'none'],
      )
      expect(steps.map((step) => step.nextStep)).toEqual(remaining ? [2, 1, 1] : [1, 0, 0])
      expect(steps.map((step) => step.nextTurn)).toEqual([0, 0, 0])
      expect(steps.map((step) => step.consumedRequirement)).toEqual([false, true, false])
      expect(adapter.requests).toHaveLength(remaining ? 2 : 1)
      expect(adapter.requests.flatMap(messageTexts)).not.toContain('Add a regression test')
      if (remaining) expect(messageTexts(adapter.requests[1]!)).toContain('Check the mobile layout')
      expect([agent.inbox.nextStep, agent.inbox.nextTurn]).toEqual([[], []])
      const evidence = process.env.DSH_E2E_EVIDENCE_DIR
      if (evidence) {
        mkdirSync(evidence, { recursive: true })
        writeFileSync(
          join(evidence, 'queue-' + (remaining ? 'pending' : 'drained') + '.json'),
          JSON.stringify({ remaining, steps, requests: adapter.requests.length, finalInbox: 0 }, null, 2),
        )
      }
    },
  )

  it.each([false, true])(
    'refreshes the handoff after a native tool consumes feedback, remaining=%s',
    async (remaining) => {
      const fixture = await createHarness(`bridge-yield-consumed-${remaining}`)
      fixture.adapter.firstResponse = textResponse('continued unfinished work')
      const responses: string[] = []
      fixture.adapter.beforeRequest = async (request, index) => {
        fixture.beginBridgePrompt(request.signal!)
        if (index === 0) {
          responses.push(JSON.stringify(await fixture.invokeBridgeTool()))
          if (remaining)
            fixture.agent.inject(
              createUserMessage({ content: [{ type: 'text', text: 'another input' }], source: { kind: 'user' } }),
            )
          responses.push(
            JSON.stringify(
              await fixture.client.callTool({
                name: 'consume_feedback',
                arguments: { message_id: fixture.feedbackMessageId },
              }),
            ),
          )
        }
        responses.push(JSON.stringify(await fixture.client.callTool({ name: 'native_step', arguments: {} })))
        fixture.lease.endPrompt({ stopReason: 'end_turn' })
        await fixture.lease.drainPrompt!()
      }

      send(fixture.agent, 'continue after collecting feedback')
      await fixture.agent.whenIdle()
      expect(responses[0]).toContain('End this ACP response now')
      expect(responses[1]).toContain(feedbackText)
      expect(responses[1]).toContain(remaining ? 'End this ACP response now' : 'Continue any unfinished work')
      expect(responses[2]).not.toContain('Continue any unfinished work')
      expect(responses[2]?.includes('End this ACP response now')).toBe(remaining)
      expect(fixture.adapter.requests).toHaveLength(remaining ? 2 : 1)
      expect([fixture.agent.inbox.nextStep, fixture.agent.inbox.nextTurn]).toEqual([[], []])
      if (remaining) {
        expect(messageTexts(fixture.adapter.requests[1]!)).toContain('another input')
        // A yield was still outstanding in the old prompt when DSH claimed the last input.
        expect(responses[3]).toContain('native step completed')
        expect(responses[3]).not.toContain('Continue any unfinished work')
      }
    },
  )

  it('accepts feedback when the native inject observer throws after inbox append', async () => {
    const fixture = await createHarness('bridge-feedback-observer-throws-after-append')
    fixture.adapter.beforeRequest = async (request, index) => {
      if (index === 0) fixture.beginBridgePrompt(request.signal!)
      if (index === 0) await fixture.invokeBridgeTool()
    }
    const originalInject = fixture.agent.inject.bind(fixture.agent)
    const inject = vi.spyOn(fixture.agent, 'inject').mockImplementation((message) => {
      originalInject(message)
      if ((message as { source?: { kind?: string } }).source?.kind === 'bridge-feedback')
        throw new Error('observer rejected after append')
    })

    send(fixture.agent, 'continue after accepted feedback')
    await fixture.agent.whenIdle()

    expect(fixture.adapter.requests).toHaveLength(2)
    expectFeedbackOnce(fixture.adapter.requests[1]!)
    expect(inject).toHaveBeenCalledOnce()
    expect(fixture.lease.hasUncommittedFeedback?.()).toBe(false)
    const events = fixture.agent.session.snapshotEvents()
    expect(
      events.filter((event) => event.type === 'user/message' && event.data.id === fixture.feedbackMessageId),
    ).toHaveLength(1)
    expect(
      events
        .flatMap((event) => (event.type === 'agent/inbox/spliced' ? event.data.inserted : []))
        .filter((message) => message.id === fixture.feedbackMessageId),
    ).toHaveLength(1)
    fixture.lease.endPrompt()
    await fixture.lease.drainPrompt?.()
  })

  it('retries a provably unaccepted context once with the same id and does not duplicate feedback', async () => {
    const fixture = await createHarness('bridge-feedback-retries-same-context')
    fixture.adapter.beforeRequest = async (request, index) => {
      if (index === 0) fixture.beginBridgePrompt(request.signal!)
      if (index === 0) await fixture.invokeBridgeTool()
    }
    const injectedIds: string[] = []
    fixture.ctx.on('session/before-append', (session, event) => {
      if (session !== fixture.agent.session || event.type !== 'agent/inbox/spliced') return
      const feedback = event.data.inserted.find((row) => row.id === fixture.feedbackMessageId)
      if (!feedback) return
      injectedIds.push(feedback.id)
      if (injectedIds.length === 1) return new Error('reject the first inbox append')
    })

    send(fixture.agent, 'continue after local retry')
    await fixture.agent.whenIdle()

    expect(fixture.adapter.requests).toHaveLength(2)
    expectFeedbackOnce(fixture.adapter.requests[1]!)
    expect(fixture.bridgedExecute).toHaveBeenCalledOnce()
    expect(injectedIds).toEqual([fixture.feedbackMessageId, fixture.feedbackMessageId])
    expect(fixture.lease.hasUncommittedFeedback?.()).toBe(false)
    expect(
      fixture.agent.session
        .snapshotEvents()
        .filter((event) => event.type === 'user/message' && event.data.id === fixture.feedbackMessageId),
    ).toHaveLength(1)
    fixture.lease.endPrompt()
    await fixture.lease.drainPrompt?.()
  })

  it('keeps vetoed feedback in its isolation realm when the transport closes before the retry', async () => {
    const root = new Context()
    const foreignLookup = vi.fn()
    root.provide('agents', { get: foreignLookup } as never)
    const fixture = await createHarness('bridge-feedback-isolated', root.isolate('agents').isolate('sessions'))
    const allow = fixture.ctx.on('session/before-append', (session, event) => {
      if (session !== fixture.agent.session || event.type !== 'agent/inbox/spliced') return
      if (event.data.inserted.some((message) => message.id === fixture.feedbackMessageId))
        return new Error('feedback unavailable')
    })
    fixture.adapter.beforeRequest = async (request, index) => {
      if (index !== 0) return
      fixture.beginBridgePrompt(request.signal!)
      await fixture.invokeBridgeTool()
    }
    send(fixture.agent, 'keep feedback local')
    await fixture.agent.whenIdle()
    fixture.lease.endPrompt({ stopReason: 'end_turn' })
    await expect(fixture.lease.drainPrompt?.()).rejects.toMatchObject({ code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED' })
    await fixture.lease.close()
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(true)
    allow()
    await fixture.lease.flushHostFeedback?.()
    expect(fixture.lease.hasRetainedFeedback?.()).toBe(false)
    expect(fixture.bridgedExecute).toHaveBeenCalledOnce()
    expect(foreignLookup).not.toHaveBeenCalled()
    expect(fixture.agent.inbox.nextStep.filter((message) => message.id === fixture.feedbackMessageId)).toHaveLength(1)
  })

  it('admits active bridge additionalContexts in the same turn next native step exactly once', async () => {
    const fixture = await createHarness('bridge-feedback-active-turn')
    fixture.adapter.beforeRequest = async (request, index) => {
      if (index === 0) fixture.beginBridgePrompt(request.signal!)
      if (index === 0) await fixture.invokeBridgeTool()
    }

    send(fixture.agent, 'start native work')
    await fixture.agent.whenIdle()

    expect(fixture.adapter.requests).toHaveLength(2)
    expect(messageTexts(fixture.adapter.requests[0]!).filter((text) => text === feedbackText)).toHaveLength(0)
    expectFeedbackOnce(fixture.adapter.requests[1]!)
    expect(fixture.bridgedExecute).toHaveBeenCalledOnce()
    const events = fixture.agent.session.snapshotEvents()
    expect(events.filter((event) => event.type === 'turn/start')).toHaveLength(1)
    const feedbackEvents = events.filter(
      (event) => event.type === 'user/message' && event.data.source.kind === 'bridge-feedback',
    )
    expect(feedbackEvents).toHaveLength(1)
    expect(fixture.feedbackMessageId).toBeDefined()
    expect(feedbackEvents[0]).toMatchObject({ data: { id: fixture.feedbackMessageId } })
    const feedbackIndex = events.findIndex(
      (event) => event.type === 'user/message' && event.data.source.kind === 'bridge-feedback',
    )
    const admittedStep = events.slice(0, feedbackIndex).findLast((event) => event.type === 'step/start')
    expect(admittedStep).toMatchObject({ data: { turn: 1, step: 2 } })
    fixture.lease.endPrompt()
  })

  it('keeps feedback arriving after default cancellation without waking until a user message', async () => {
    const fixture = await createHarness('bridge-feedback-stop')
    fixture.holdBridgeExecution()
    let pendingBridgeCall: Promise<unknown> | undefined
    fixture.adapter.beforeRequest = async (request, index) => {
      if (index !== 0) return
      fixture.beginBridgePrompt(request.signal!)
      pendingBridgeCall = fixture.invokeBridgeTool().catch(() => undefined)
      await fixture.bridgeExecutionEntered
      fixture.agent.cancel({ kind: 'user' })
    }

    send(fixture.agent, 'stop after tool feedback')
    await fixture.agent.whenIdle()

    expect(fixture.adapter.requests).toHaveLength(1)
    expect(fixture.agent.session.snapshotEvents().findLast((event) => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
    fixture.releaseBridgeExecution()
    await pendingBridgeCall
    expect(fixture.agent.inbox.nextStep).toHaveLength(1)
    expect(fixture.adapter.requests).toHaveLength(1)
    fixture.lease.endPrompt()

    send(fixture.agent, 'consume the queued feedback')
    await fixture.agent.whenIdle()

    expect(fixture.adapter.requests).toHaveLength(2)
    expectFeedbackOnce(fixture.adapter.requests[1]!)
    expect(messageTexts(fixture.adapter.requests[1]!)).toContain('consume the queued feedback')
    expect(fixture.bridgedExecute).toHaveBeenCalledOnce()
  })

  it('keeps late feedback through keepInbox cancellation and waits for an explicit user message', async () => {
    const fixture = await createHarness('bridge-feedback-keep-inbox')
    fixture.adapter.holdFirstResponse()
    fixture.holdBridgeExecution()
    let pendingBridgeCall: Promise<unknown> | undefined
    const cancelReached = Promise.withResolvers<void>()
    fixture.adapter.beforeRequest = async (request, index) => {
      if (index !== 0) return
      fixture.beginBridgePrompt(request.signal!)
      pendingBridgeCall = fixture.invokeBridgeTool().catch(() => undefined)
      await fixture.bridgeExecutionEntered
      fixture.agent.cancel({ kind: 'user' }, { keepInbox: true })
      cancelReached.resolve()
    }

    send(fixture.agent, 'cancel after tool feedback')
    await cancelReached.promise
    expect(fixture.agent.status).toBe('running')
    fixture.releaseBridgeExecution()
    if (pendingBridgeCall === undefined) throw new Error('Expected an active bridge call')
    await pendingBridgeCall
    expect(fixture.agent.status).toBe('running')
    fixture.adapter.releaseFirstResponse()
    await fixture.agent.whenIdle()

    expect(fixture.adapter.requests).toHaveLength(1)
    expect(fixture.agent.session.snapshotEvents().findLast((event) => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'aborted', reason: { kind: 'user' } } },
    })
    expect(fixture.agent.inbox.nextStep).toHaveLength(1)
    expect(fixture.adapter.requests).toHaveLength(1)
    fixture.lease.endPrompt()

    send(fixture.agent, 'consume feedback after cancellation')
    await fixture.agent.whenIdle()

    expect(fixture.adapter.requests).toHaveLength(2)
    expectFeedbackOnce(fixture.adapter.requests[1]!)
    expect(messageTexts(fixture.adapter.requests[1]!)).toContain('consume feedback after cancellation')
    expect(fixture.bridgedExecute).toHaveBeenCalledOnce()
  })
})
