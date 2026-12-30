import { memberModeError } from '../../../src/host/composition/delegated-member-mode.ts'
import { forkLiveSession } from '../../support/session.ts'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'
import { pathToFileURL } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { subagentIdentityProjectionDefinition } from '@deepseek-ai/dsh-subagent/src/projection.ts'
import SandboxPolicy from '@deepseek-ai/dsh-sandbox-policy'
import Approval from '@deepseek-ai/dsh-user-approval'
import { AcpSessionFacts } from '../../../src/host/composition/session-facts.ts'
import type { Config } from '../../../src/host/composition/config.ts'
import type { DelegationInteraction } from '../../../src/contract/delegation.ts'
import { installDelegationPolicy } from '../../../src/host/composition/delegation-policy.ts'
import type { AcpNativeUserQuestionService } from '../../../src/domain/policy/elicitation.ts'

const requireDsh = createRequire(import.meta.resolve('@deepseek-ai/dsh/package.json'))
const NativeQuestions = await import(pathToFileURL(requireDsh.resolve('@deepseek-ai/dsh-user-questions')).href)

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function fixture(defaultMode: DelegationInteraction = 'members') {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AcpSessionFacts)
  await ctx.plugin(SandboxPolicy)
  await ctx.plugin(Approval, { policy: 'ask' })
  await ctx.sessionProjections.register(subagentIdentityProjectionDefinition)
  const flush = vi.fn()
  ctx.on('session/flush', flush)
  const live = new Map<string, Agent>()
  const roots = new Map<Agent, Agent>()
  const teams = new Set<Agent>()
  ctx.provide('agents', { get: (id: string) => live.get(id) } as never)
  const sendMessage = vi.fn(async () => 'accepted')
  ctx.provide('subagents', { rootOf: (agent: Agent) => roots.get(agent) ?? agent, sendMessage } as never)
  ctx.provide('agentTeams', { isEnabled: (agent: Agent) => teams.has(agent) } as never)
  await ctx.plugin(NativeQuestions.default)
  const nativeQuestions = ctx.get('userQuestions') as unknown as AcpNativeUserQuestionService
  const approvalCard = vi.fn(async () => 'allowed-once' as const)
  const questionCard = vi.fn(async () => ({ answers: [{ id: 'q', selected: ['answer'] }] }))
  ctx.on('approval/request', approvalCard)
  ctx.on('user-questions/request', questionCard)
  // A root Context allows unchecked service property access. The installed adapter
  // runs in a plugin fiber, including when an ACP request arrives later via a callback.
  await ctx.plugin({
    name: 'managed-delegation-fixture',
    inject: ['sessions', 'sessionProjections'],
    apply(scope: Context) {
      installDelegationPolicy(
        scope,
        { delegationInteraction: { get: () => defaultMode } } as Config,
        (provider) => provider === 'acp-demo',
      )
    },
  })
  const policy = ctx.acpDelegationPolicy
  function agentFor(session: Session, provider: string, root?: Agent) {
    session.append('turn/start', { turn: 1 })
    const agent = {
      id: session.id,
      session,
      ctx,
      status: 'running',
      model: { current: () => ({ provider, model: 'demo' }) },
    } as unknown as Agent
    live.set(agent.id, agent)
    if (root) roots.set(agent, root)
    return agent
  }
  const root = agentFor(await createLiveSession(ctx, { id: SessionId('lead') }), 'acp-demo')
  const child = async (id: string, provider: string) => {
    const session = await createLiveSession(ctx, {
      id: SessionId(id),
      meta: { origin: 'subagent', parentSession: root.id },
    })
    session.append('subagent/descriptor', { version: 3, provider: 'spawn', mode: 'continuable', label: id })
    return agentFor(session, provider, root)
  }
  const approval = (agent: Agent) => ctx.approval.request({ agent, toolName: 'fixture-tool' })
  const question = (agent: Agent) =>
    nativeQuestions.ask({ agent, questions: [{ id: 'q', question: 'Answer?', options: [{ label: 'answer' }] }] })
  return {
    ctx,
    policy,
    root,
    child,
    teams,
    agentFor,
    approval,
    question,
    approvalCard,
    questionCard,
    flush,
    sendMessage,
  }
}

it('intercepts only managed members by default and preserves foreground and unrelated provider answerers', async () => {
  const f = await fixture()
  const member = await f.child('member', 'acp-demo')
  const native = await f.child('native', 'other')
  const previousPrompt = vi.fn()
  const oldRelease = f.policy.observeNativeBlocks(member, previousPrompt)
  const receive = vi.fn()
  const release = f.policy.observeNativeBlocks(member, receive)
  oldRelease()
  expect(await f.approval(member)).toBe('rejected')
  expect(receive).toHaveBeenCalledWith(expect.stringContaining('fixture-tool'))
  expect(previousPrompt).not.toHaveBeenCalled()
  release()
  expect(await f.approval(member)).toBe('rejected')
  expect(receive).toHaveBeenCalledTimes(1)
  await expect(f.question(member)).rejects.toMatchObject({ code: 'DELEGATED_CALLER' })
  expect(f.approvalCard).not.toHaveBeenCalled()
  expect(f.questionCard).not.toHaveBeenCalled()
  for (const ordinary of [native, f.root]) {
    expect(await f.approval(ordinary)).toBe('allowed-once')
  }
  expect(await f.question(f.root)).toEqual({ answers: [{ id: 'q', selected: ['answer'] }] })
})

it('reports only rejected native requests observed by the same prompt, including policy-level denials', async () => {
  const f = await fixture()
  const member = await f.child('worker', 'acp-demo')
  member.session.append('approval/policy', { policy: 'never', source: 'delegation' })
  const previous = vi.fn()
  f.policy.observeNativeBlocks(member, previous)
  const late = f.approval(member)
  const receive = vi.fn()
  f.policy.observeNativeBlocks(member, receive)
  expect(await late).toBe('rejected')
  expect(await f.ctx.approval.request({ agent: member, toolName: 'cancelled', signal: AbortSignal.abort() })).toBe(
    'cancelled',
  )
  expect(previous).not.toHaveBeenCalled()
  expect(receive).not.toHaveBeenCalled()
  expect(await f.ctx.approval.request({ agent: member, toolName: 'untrusted argument', reason: 'private text' })).toBe(
    'rejected',
  )
  expect(receive).toHaveBeenCalledTimes(1)
  expect(receive.mock.calls[0]![0]).not.toMatch(/untrusted|private/)
  expect(f.approvalCard).not.toHaveBeenCalled()
})

it('uses only the live root override, saves reset, and keeps inherited history out of an independent fork', async () => {
  const f = await fixture()
  const member = await f.child('member', 'acp-demo')
  await expect(f.policy.write(member.id, 'team')).rejects.toMatchObject({ code: 'ACP_TEAM_LEAD_UNAVAILABLE' })
  expect(await f.policy.write(f.root.id, 'team')).toEqual({ interaction: 'team', defaultInteraction: 'members' })
  expect(f.flush).toHaveBeenCalledWith(f.root.session)
  expect(await f.approval(f.root)).toBe('rejected')
  const fork = f.agentFor(await forkLiveSession(f.ctx, f.root.session, SessionId('fork')), 'acp-demo')
  expect(f.policy.read(fork.id)).toEqual({ interaction: null, defaultInteraction: 'members' })
  expect(await f.approval(fork)).toBe('allowed-once')
  expect(await f.policy.write(f.root.id, 'interactive')).toMatchObject({ interaction: 'interactive' })
  expect(await f.approval(member)).toBe('allowed-once')
  await f.policy.write(f.root.id, null)
  expect(f.ctx.acpSessionFacts.read(f.root.session).delegationInteraction).toBe(null)
  expect(await f.approval(member)).toBe('rejected')
  expect(await f.approval(f.root)).toBe('allowed-once')
})

it('applies the global team setting to active leads while retaining interactive standalone runs', async () => {
  const f = await fixture('team')
  expect(await f.approval(f.root)).toBe('allowed-once')
  f.teams.add(f.root)
  expect(await f.approval(f.root)).toBe('rejected')
  await expect(f.question(f.root)).rejects.toMatchObject({ code: 'ACP_DELEGATED_INPUT_REQUIRED' })
  const nativeLead = f.agentFor(await createLiveSession(f.ctx, { id: SessionId('native-lead') }), 'other')
  f.teams.add(nativeLead)
  expect(await f.approval(nativeLead)).toBe('allowed-once')
})

it('does not acknowledge a superseded session preference while its first save is still flushing', async () => {
  const f = await fixture()
  const first = Promise.withResolvers<void>()
  f.flush.mockImplementationOnce(() => first.promise)
  const older = f.policy.write(f.root.id, 'team')
  expect(await f.policy.write(f.root.id, 'interactive')).toMatchObject({ interaction: 'interactive' })
  first.resolve()
  await expect(older).rejects.toMatchObject({ code: 'ACP_TEAM_SETTING_UNCONFIRMED' })
  expect(f.policy.read(f.root.id).interaction).toBe('interactive')
})

it('delivers an additional Host notice only from a still-owned local child to its live root', async () => {
  const f = await fixture()
  const child = await f.child('child', 'acp-demo')
  const signal = new AbortController().signal
  await f.policy.reportBlockedToLead(child, 'Approval withheld.', signal)
  expect(f.sendMessage).toHaveBeenCalledWith(child, f.root.id, [{ type: 'text', text: 'Approval withheld.' }], {
    signal,
  })
  await f.policy.reportBlockedToLead(child, 'cancelled', AbortSignal.abort())
  await f.policy.reportBlockedToLead(f.root, 'lead', signal)
  const detached = { ...child } as Agent
  await f.policy.reportBlockedToLead(detached, 'stale', signal)
  expect(f.sendMessage).toHaveBeenCalledTimes(1)
})

it.each([
  ['zh-CN', '无法确认成员 Agent 的模式'],
  ['en', 'The delegated Agent mode could not be confirmed'],
  [undefined, 'The delegated Agent mode could not be confirmed'],
] as const)('localizes the delegated member turn failure with a stable code for %s', (locale, text) => {
  const error = memberModeError(locale, 'unconfirmed')
  expect(error.failure.code).toBe('ACP_CONFIG_UNSUPPORTED')
  expect(error.failure.message).toContain(text)
})
