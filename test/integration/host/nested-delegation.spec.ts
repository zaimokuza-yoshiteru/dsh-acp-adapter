import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import TeamService from '@deepseek-ai/dsh-agent-team'
import { LlmAdapter, type GenerateOptions } from '@deepseek-ai/dsh-llm'
import { extractTextContent } from '@deepseek-ai/dsh-llm/message'
import { SessionId } from '@deepseek-ai/dsh-session'
import * as jsonl from '@deepseek-ai/dsh-session-persistence-jsonl'
import SubagentRuntime from '@deepseek-ai/dsh-subagent'
import * as controls from '@deepseek-ai/dsh-tool-subagent-control'
import ApprovalService from '@deepseek-ai/dsh-user-approval'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import type { Config } from '../../../src/host/composition/config.ts'
import { installDelegationPolicy } from '../../../src/host/composition/delegation-policy.ts'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import { AcpSessionFacts, acpSessionView } from '../../../src/host/composition/session-facts.ts'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'
import { installStepToolAdmissions } from '../../../src/host/tools/step-tool-admissions.ts'
import { createAcpSidecar } from '../../../src/persistence/sidecar.ts'
import { deliverPermissionResponse } from '../../../src/protocol/v1/permission-response.ts'
import type { AcpPromptOptions, AcpSessionRuntimeOptions } from '../../../src/runtime/session/session-runtime.ts'
import { resolvePromptPermission } from '../../../src/runtime/session/prompt-permission.ts'
import { ledgerFor, seam } from '../../support/profile-adapter.ts'

const manager = SessionId('manager-id')
const worker = SessionId('worker-id')
const blocker = 'HOST_BLOCK'

async function requestApproval(
  runtime: AcpSessionRuntimeOptions,
  review: AcpPromptOptions | undefined,
  signal: AbortSignal,
) {
  const approval = await resolvePromptPermission(
    {
      sessionId: 'fixture',
      toolCall: { toolCallId: 'approval', kind: 'other', name: blocker, title: 'Fixture' },
      options: [
        { kind: 'allow_once', optionId: 'yes', name: 'Allow once' },
        { kind: 'reject_once', optionId: 'no', name: 'Reject once' },
      ],
    },
    {
      review,
      signal,
      snapshots: new Map(),
      reviewedOperations: new WeakMap(),
      handler: runtime.onPermissionRequest!,
      onPermissionCheck: runtime.onPermissionCheck,
      lease: () => undefined,
      agent: () => undefined,
      verifiedCwd: () => undefined,
      isCurrent: () => true,
      rememberFeedback: () => {},
    },
  )
  const delivered = await deliverPermissionResponse(approval, () => true)
  expect(delivered.outcome).toEqual({ outcome: 'selected', optionId: 'no' })
}

// The worker claims success via the native MCP tool. DSH can omit the worker's
// final reply from settlement, so check what the next model request really saw.
it.each([
  { team: false, recipients: ['manager'], gate: 'acp' },
  { team: true, recipients: ['manager', 'manager'], gate: 'acp' },
  { team: true, recipients: ['manager', 'lead'], gate: 'acp' },
  { team: false, recipients: ['lead'], gate: 'acp' },
  { team: true, recipients: ['manager'], gate: 'none' },
  { team: false, recipients: ['manager'], gate: 'native' },
  { team: true, recipients: ['lead'], gate: 'native' },
  { team: true, recipients: ['manager'], gate: 'acp', stop: 'max_tokens' as const, expected: 'max-tokens' },
  { team: false, recipients: ['manager'], gate: 'acp', stop: 'max_turn_requests' as const, expected: 'error' },
  { team: true, recipients: ['manager'], gate: 'acp', stop: 'refusal' as const, expected: 'error' },
  { team: false, recipients: ['manager'], gate: 'acp', stop: 'cancelled' as const, expected: 'aborted' },
])('preserves the worker settlement %o', async ({ team, recipients, gate, stop, expected }) => {
  const denied = gate !== 'none'
  const parentNotified = denied && stop !== 'cancelled'
  const root = mkdtempSync(join(tmpdir(), 'acp-delegation-'))
  const ctx = new Context()
  const sidecar = createAcpSidecar({ root })
  const managerReady = Promise.withResolvers<void>()
  const releaseManager = Promise.withResolvers<void>()
  const signal = AbortSignal.timeout(5000)
  const calls: string[] = []
  let nativeDecision: string | undefined
  const claimed: { to: string; text: string }[] = []
  let adapter: AcpProfileAdapter | undefined
  try {
    await mountAgentLoopTestDependencies(ctx, {
      workingDirectory: true,
      systemPrompt: { includeRuntimeContext: false },
    })
    await ctx.plugin(jsonl, { root: join(root, 'history') })
    const harness = await mountAgentLoopTestHarness(ctx)
    await ctx.plugin(AcpSessionFacts)
    await ctx.plugin(SubagentRuntime, { maxDepth: 2 })
    await ctx.plugin(controls)
    await ctx.plugin(TeamService)
    await ctx.plugin(ApprovalService, { policy: 'ask' })
    ctx.subagents.registerProvider({
      name: 'fixture',
      capabilities: { agentOptions: true, agentPreset: true, depthLimit: true },
      inheritsParentContext: false,
      continuable: true,
    })
    const policy = installDelegationPolicy(ctx, {} as Config, (provider) => provider === 'acp-test')
    const admission = installStepToolAdmissions(ctx)
    // Count consumed messages, not the interim inbox events during a native replacement.
    ctx.on('agent/inbox/claimed', ({ agent, message }) => {
      claimed.push({ to: agent.id, text: extractTextContent(message.content) })
    })
    let tools: GenerateOptions['tools']
    const acp = new AcpProfileAdapter(
      'test',
      () => ({ name: 'Fixture', command: 'unused', args: [], env: {} }),
      seam(),
      (id) => acpSessionView(ctx, ctx.sessions.get(SessionId(id))),
      ledgerFor(sidecar),
      () => ({ listModels: async () => [{ id: 'fixture', name: 'Fixture', provider: 'acp-test' }] }),
      (runtime) => ({
        acpSessionId: 'fixture',
        start: async () => {},
        close: async () => {},
        async prompt(_content, update, sig, onReport, onConclude, onSuccess, options) {
          const lease = await createDshToolBridge(
            ctx,
            worker,
            { mcpCapabilities: { http: true } },
            'devin',
            tools,
            admission,
          )
          if (!lease || !sig) throw new Error('Missing native bridge or prompt')
          const client = new Client({ name: 'nested-delegation', version: '1' })
          try {
            const server = lease.servers[0]!
            if (!('url' in server)) throw new Error('Expected HTTP bridge')
            await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
            lease.beginPrompt(sig, onReport, 1, onConclude, options?.hostBodySignal, onSuccess)
            if (gate === 'native') {
              // DSH pins local children to 'never'. Its denial bypasses approval/request middleware.
              const agent = ctx.agents.get(worker)!
              expect(ctx.approval.overrideOf(agent.session)).toBe('never')
              nativeDecision = await ctx.approval.request({ agent, toolName: blocker, reason: 'PRIVATE_REASON' })
            }
            const message = nativeDecision === 'allowed-once' ? 'AUTHORIZED' : 'WORK_DONE'
            for (const recipient of recipients) {
              const result = await client.callTool({ name: 'send_message', arguments: { agent: recipient, message } })
              expect(result.isError).toBe(false)
            }
            if (gate === 'acp') await requestApproval(runtime, options, sig)
          } finally {
            lease.endPrompt()
            await client.close()
            await lease.close()
          }
          update({
            sessionId: 'fixture',
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'WORK_FINISHED' } },
          })
          return { stopReason: stop ?? 'end_turn' }
        },
      }),
      sidecar,
      undefined,
      (id) => {
        const agent = ctx.agents.get(SessionId(id))!
        return {
          getAgent: () => agent,
          isUnattended: () => policy.unattended(agent),
          observeNativeBlocks: (receive) => policy.observeNativeBlocks(agent, receive),
          recordBlockedReply: (text) => policy.recordBlockedReply(agent, text),
          reportBlockedToLead: (text, sig) => policy.reportBlockedToLead(agent, text, sig),
        }
      },
    )
    adapter = acp
    class Fixture extends LlmAdapter {
      override async resolveModel(provider: string, id: string) {
        return { provider, id, name: id }
      }
      override async *stream(opts: GenerateOptions): ReturnType<LlmAdapter['stream']> {
        if (opts.sessionId === worker) {
          tools = opts.tools
          yield* acp.stream(opts)
          return
        }
        if (opts.sessionId === manager) {
          calls.push(opts.messages.map((m) => extractTextContent(m.content)).join('\n'))
          managerReady.resolve()
          await releaseManager.promise
        }
        const text = 'ok'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
      }
    }
    ctx.llm.registerAdapter(['acp-test'], new Fixture())
    const lead = await harness.create(SessionId('lead-id'), { provider: 'acp-test', model: 'fixture' }, { cwd: root })
    if (team) await ctx.agentTeams.setEnabled(lead, true)
    const start = (parent: Agent, name: string, childId: SessionId) =>
      ctx.subagents.startActivation({
        parent,
        childId,
        name,
        label: name,
        provider: 'fixture',
        delivery: 'parent',
        signal,
        prompt: [{ type: 'text', text: 'Read fixture' }],
      })
    const parent = await start(lead, 'manager', manager)
    await Promise.race([managerReady.promise, parent.result])
    const child = await start(ctx.agents.get(manager)!, 'worker', worker)
    const result = await child.result
    expect(result.stopReason).toBe(expected ?? 'completed')
    if (gate === 'native') expect(nativeDecision).toBe('rejected')
    expect(extractTextContent(result.output).includes(blocker)).toBe(denied)
    releaseManager.resolve()
    expect((await parent.result).stopReason).toBe('completed')
    await ctx.subagents.waitForTreeWork(lead)
    await lead.whenIdle()
    const count = (id: string, token: string) =>
      claimed.filter((row) => row.to === id && row.text.includes(token)).length
    expect(count(manager, 'WORK_DONE')).toBe(recipients.filter((r) => r === 'manager').length)
    expect(count(manager, 'WORK_FINISHED')).toBe(recipients.includes('manager') ? 0 : 1)
    expect(count(lead.id, blocker)).toBe(Number(denied && recipients.includes('lead')))
    expect(count(manager, blocker)).toBe(Number(parentNotified))
    if (stop === 'refusal') expect(count(manager, 'ACP_REFUSAL')).toBe(1)
    if (stop === 'max_turn_requests') expect(count(manager, 'ACP_MAX_TURN_REQUESTS')).toBe(1)
    expect(calls).toHaveLength(2)
    expect(calls[1]).not.toMatch(/AUTHORIZED|PRIVATE_REASON/)
    expect(calls[1]!.split(blocker)).toHaveLength(parentNotified ? 2 : 1)
  } finally {
    releaseManager.resolve()
    await adapter?.close()
    await ctx.fiber.dispose()
    await sidecar.dispose()
    rmSync(root, { recursive: true, force: true })
  }
})
