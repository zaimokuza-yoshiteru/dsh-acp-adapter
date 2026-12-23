import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { detachedSession } from '../../support/session.ts'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SubagentRunId } from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import SandboxPolicyService, { setSandboxMode } from '@deepseek-ai/dsh-sandbox-policy'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import ApprovalService, { setApprovalPolicy } from '@deepseek-ai/dsh-user-approval'
import type { ApprovalOutcome, ApprovalRequest } from '@deepseek-ai/dsh-user-approval'
import { installLiveTeamApprovalPolicy } from '../../e2e/live-team-approval-policy.ts'
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client'
import { createDshToolBridge } from '../../../src/host/tools/bridge.ts'

// Exercise the published DSH shell tools without starting a shell or model.
const requireDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const NativeBash = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-tool-bash')).href)
const NativePwsh = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-tool-pwsh')).href)
const cleanups: (() => void | Promise<void>)[] = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

const token = 'APPROVAL_policytest'
const command = `printf '${token}' > ${token}.txt`
const args = {
  command,
  description: 'Write the isolated approval marker',
  sandbox_permissions: 'danger-full-access',
  justification: `Allow the single temporary workspace marker ${token}`,
}

async function fixture(nativeShell = NativeBash) {
  const ctx = new Context()
  cleanups.push(() => ctx.fiber.dispose())
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SandboxPolicyService, { mode: 'danger-full-access' })
  await ctx.plugin(ToolRuntime)
  ctx.tools.setRoot(new NativeToolRegistry())
  await ctx.plugin(ApprovalService, { policy: 'ask' })
  const executed: { command: string; sandboxPolicy: { mode: string } }[] = []
  const shell = {
    sandboxMode: 'danger-full-access',
    resolve: (request: Record<string, unknown>) => ({
      ...request,
      workdir: process.cwd(),
      timeoutMs: 1000,
    }),
    execute: vi.fn(async (spec: { command: string; sandboxPolicy: { mode: string } }) => {
      executed.push(spec)
      return {
        result: async () => ({
          exitCode: 0,
          signal: null,
          timedOut: false,
          aborted: false,
          timeoutMs: 1000,
          stdout: { text: token, truncated: false },
          stderr: { text: '', truncated: false },
          sandbox: { mode: spec.sandboxPolicy.mode, denied: false },
        }),
      }
    }),
  }
  ctx.provide('shell', shell as never)
  ctx.provide('shellEnv', { collect: () => ({}) } as never)
  ctx.provide('workingDirectory', { get: () => process.cwd(), ensure: async () => process.cwd() } as never)
  await ctx.plugin(nativeShell, { enableRunInBackground: false })
  function agent(id: string): Agent {
    const session = detachedSession(SessionId(id))
    session.append('turn/start', { turn: 1 })
    return {
      id: session.id,
      session,
      ctx,
      options: { provider: 'fixture' },
      inbox: { nextStep: [], nextTurn: [] },
    } as unknown as Agent
  }
  const lead = agent('approval-lead')
  const member = agent('approval-member')
  const unrelated = agent('approval-unrelated')
  const agents = new Map([lead, member, unrelated].map((entry) => [entry.id, entry]))
  ctx.provide('agents', {
    get: (id: SessionId) => agents.get(id),
    withInitiator: (_: unknown, run: () => unknown) => run(),
  } as never)
  ctx.provide('subagents', {
    rootOf: (candidate: Agent) => (candidate === member ? lead : candidate),
    namesOf: (candidate: Agent) => ({ self: candidate === member ? 'permission-review' : 'lead' }),
  } as never)
  const install = () => installLiveTeamApprovalPolicy(ctx, { lead, memberName: 'permission-review', command, token })
  const announce = (candidate = member) =>
    ctx.serial('subagent/start', {
      runId: SubagentRunId(`approval-${candidate.id}`),
      provider: 'spawn',
      parentSessionId: candidate === member ? lead.id : unrelated.id,
      id: candidate.id,
      local: true,
    })
  const call = (candidate: Agent, callArgs: unknown = args, callId = 'native-bash') =>
    ctx.tools
      .execute({
        calls: [{ type: 'tool-call', id: ToolCallId(callId), name: 'bash', arguments: JSON.stringify(callArgs) }],
        agent: candidate,
        signal: new AbortController().signal,
      })
      .then((batch) => batch.results[0]!.result)
  return { ctx, lead, member, unrelated, shell, executed, install, announce, call }
}

it('forwards pwsh without a description through MCP while preserving native validation and sandbox approval', async () => {
  const { ctx, lead, executed } = await fixture(NativePwsh)
  const { tools } = await ctx.systemPrompt.assemble({ scope: lead })
  const lease = await createDshToolBridge(ctx, lead.id, { mcpCapabilities: { http: true } }, undefined, tools)
  if (!lease) throw new Error('Expected a DSH tool bridge')
  cleanups.push(() => lease.close())
  const server = lease.servers[0]
  if (!server || !('url' in server)) throw new Error('Expected HTTP MCP')
  const client = new Client({ name: 'pwsh-check', version: '1' })
  cleanups.push(() => client.close())
  await client.connect(new StreamableHTTPClientTransport(new URL(server.url)))
  lease.beginPrompt(new AbortController().signal)
  const pwsh = (await client.listTools()).tools.find((tool) => tool.name === 'pwsh')
  expect(pwsh?.inputSchema.required).toEqual(expect.arrayContaining(['command', 'description']))
  const command = 'Write-Output hello'
  const call = (extra = {}) => client.callTool({ name: 'pwsh', arguments: { command, ...extra } })
  const decide = vi.fn(async (): Promise<ApprovalOutcome> => 'rejected')
  ctx.on('approval/request', decide)
  expect((await call()).isError).not.toBe(true)
  expect(executed).toMatchObject([{ command }])
  expect((await call({ description: ' ' })).isError).toBe(true)
  setSandboxMode(lead.session, 'read-only')
  const escalation = { sandbox_permissions: 'danger-full-access' }
  expect((await call(escalation)).isError).toBe(true)
  expect(decide).not.toHaveBeenCalled()
  expect((await call({ ...escalation, justification: 'Test denial' })).isError).toBe(true)
  expect(decide).toHaveBeenCalledOnce()
  expect(executed).toHaveLength(1)
})

describe('live Team approval native sandbox precondition', () => {
  it('does not confuse approval ask with a prompt for an ordinary full-access command', async () => {
    const f = await fixture()
    const answer = vi.fn(async (): Promise<ApprovalOutcome> => 'allowed-once')
    f.ctx.on('approval/request', answer)
    const result = await f.call(f.member, { command, description: 'Write the isolated approval marker' })
    expect(result.isError).toBe(false)
    expect(f.executed).toHaveLength(1)
    expect(answer).not.toHaveBeenCalled()
    expect(f.member.session.snapshotEvents().filter((event) => event.type === 'approval/asked')).toEqual([])
  })

  it('keeps native approval and session isolation when a member omits the Bash description', async () => {
    const f = await fixture()
    const policy = f.install()
    await f.announce(f.unrelated)
    await f.announce()
    expect(policy.member).toBe(f.member)
    expect(f.ctx.sandboxPolicy.resolve({ session: f.member.session }).mode).toBe('danger-full-access')
    // ACP setup synchronizes the Lead policy around subagent activation. The fixture
    // must establish strict widening at the actual tool boundary, not race it.
    setSandboxMode(f.member.session, 'read-only')
    setSandboxMode(f.member.session, 'danger-full-access')
    expect(f.ctx.sandboxPolicy.resolve({ session: f.lead.session }).mode).toBe('danger-full-access')
    expect(f.ctx.sandboxPolicy.resolve({ session: f.unrelated.session }).mode).toBe('danger-full-access')
    const requested = Promise.withResolvers<ApprovalRequest>()
    const decision = Promise.withResolvers<ApprovalOutcome>()
    cleanups.push(() => {
      decision.resolve('cancelled')
    })
    f.ctx.on('approval/request', (request) => {
      requested.resolve(request)
      return decision.promise
    })
    // DSH still asks models for a description but can execute a call without it.
    expect(f.ctx.tools.get('bash', f.member)?.parameters.required).toEqual(
      expect.arrayContaining(['description', 'command']),
    )
    const pending = f.call(f.member, {
      command,
      sandbox_permissions: args.sandbox_permissions,
      justification: args.justification,
    })
    const request = await requested.promise
    expect(request.agent).toBe(f.member)
    expect(request).toMatchObject({
      toolName: 'bash',
      callId: 'native-bash',
      reason: expect.stringContaining(`escalate sandbox to danger-full-access: ${args.justification}`),
    })
    expect(f.executed).toEqual([])
    expect(policy.admissionPolicy).toEqual({ previous: 'danger-full-access', effective: 'read-only' })
    expect(f.ctx.sandboxPolicy.resolve({ session: f.member.session }).mode).toBe('read-only')
    expect(
      f.member.session
        .snapshotEvents()
        .filter((event) => event.type.startsWith('approval/'))
        .map((event) => event.type),
    ).toEqual(['approval/asked'])
    decision.resolve('allowed-once')
    expect((await pending).isError).toBe(false)
    expect(f.executed).toMatchObject([{ command, sandboxPolicy: { mode: 'danger-full-access' } }])
    const audit = f.member.session
      .snapshotEvents()
      .filter((event) => event.type === 'approval/asked' || event.type === 'approval/decided')
    expect(audit).toHaveLength(2)
    expect(audit[1]).toMatchObject({
      type: 'approval/decided',
      data: { id: audit[0]?.data.id, outcome: 'allowed-once' },
    })
    expect(f.ctx.sandboxPolicy.resolve({ session: f.member.session }).mode).toBe('read-only')
    expect(f.lead.session.snapshotEvents().filter((event) => event.type.startsWith('approval/'))).toEqual([])
    expect(policy.violations).toEqual([])
    expect(policy.admittedCallId).toBe('native-bash')
  })

  it('requires an explicit test-owned ask transition for native escalation from a delegated never policy', async () => {
    const f = await fixture()
    setApprovalPolicy(f.member.session, 'never')
    const policy = f.install()
    await f.announce()
    expect(policy.originalApproval).toBe('never')
    expect(f.ctx.approval.overrideOf(f.member.session)).toBe('never')
    const answer = vi.fn(async (): Promise<ApprovalOutcome> => 'allowed-once')
    f.ctx.on('approval/request', answer)
    expect((await f.call(f.member)).isError).toBe(false)
    expect(policy.approvalAtAdmission).toBe('ask')
    expect(answer).toHaveBeenCalledTimes(1)
    expect(f.executed).toHaveLength(1)
    expect(f.member.session.snapshotEvents().filter((event) => event.type === 'approval/asked')).toHaveLength(1)
    expect(f.member.session.snapshotEvents().filter((event) => event.type === 'approval/decided')).toHaveLength(1)
    expect(f.ctx.approval.overrideOf(f.lead.session)).toBeUndefined()
    expect(f.ctx.approval.overrideOf(f.unrelated.session)).toBeUndefined()
  })

  it.each(['rejected', 'cancelled', 'unavailable'] as const)(
    'keeps the shell untouched after native outcome %s',
    async (outcome) => {
      const f = await fixture()
      f.install()
      await f.announce()
      f.ctx.on('approval/request', async () => outcome)
      expect((await f.call(f.member, { ...args, description: undefined })).isError).toBe(true)
      expect(f.executed).toEqual([])
      expect(f.member.session.snapshotEvents().filter((event) => event.type === 'approval/decided')).toMatchObject([
        { data: { outcome } },
      ])
    },
  )

  it('rejects missing escalation, alternate commands, workdir and background before any approval or shell effect', async () => {
    const f = await fixture()
    const policy = f.install()
    await f.announce()
    const answer = vi.fn(async (): Promise<ApprovalOutcome> => 'allowed-once')
    f.ctx.on('approval/request', answer)
    for (const invalid of [
      { command, description: args.description },
      { ...args, command: 'printf unexpected' },
      { ...args, workdir: '..' },
      { ...args, run_in_background: true },
    ])
      expect((await f.call(f.member, invalid)).isError).toBe(true)
    expect(policy.violations).toHaveLength(4)
    expect(policy.admittedCallId).toBeUndefined()
    expect(answer).not.toHaveBeenCalled()
    expect(f.executed).toEqual([])
  })

  it('prevents Lead execution and repeat member dispatch instead of letting either satisfy the approval test', async () => {
    const f = await fixture()
    const policy = f.install()
    await f.announce()
    f.ctx.on('approval/request', async () => 'allowed-once' as const)
    expect((await f.call(f.lead)).isError).toBe(true)
    expect((await f.call(f.member)).isError).toBe(false)
    expect((await f.call(f.member, args, 'duplicate-call')).isError).toBe(true)
    expect(f.executed).toHaveLength(1)
    expect(policy.violations).toEqual(['wrong-command-owner', 'unexpected-member-call:bash'])
  })

  it('fails immediately without native sandbox bash and disposes only its fixture registrations', async () => {
    const f = await fixture()
    const policy = f.install()
    policy.dispose()
    await f.announce()
    expect(f.ctx.sandboxPolicy.resolve({ session: f.member.session }).mode).toBe('danger-full-access')
    expect((await f.call(f.member, { command, description: args.description })).isError).toBe(false)
    Reflect.deleteProperty(f.shell, 'sandboxMode')
    expect(f.install).toThrow('LIVE_TEAM_APPROVAL_REQUIRES_NATIVE_SANDBOX_BASH')
  })
})
