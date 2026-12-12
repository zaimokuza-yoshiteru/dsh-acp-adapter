import type { PermissionOption } from '@agentclientprotocol/sdk'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, onTestFinished, vi } from 'vitest'
import { devinCiRelease } from '../../../scripts/devin-ci-release.ts'
import { installDevinLiveTeamApprovals } from '../../../scripts/devin-live-team-approvals.ts'
import {
  createPermissionAskedAudit,
  createPermissionCheckAudit,
  summarizeRawInputForAudit,
} from '../../../src/domain/policy/events.ts'

type Options = Parameters<typeof installDevinLiveTeamApprovals>[0]
type Agent = ReturnType<typeof actor>
function actor(id: string, cwd: string, parentSession?: string) {
  return { id, options: { provider: 'acp-devin' }, session: { header: { cwd, parentSession } } }
}

function nativeOptions(tool: string, server = 'dsh'): PermissionOption[] {
  return [
    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow' },
    {
      optionId: 'allow_session',
      kind: 'allow_always',
      name: `Yes, allow calling ${tool} on the ${server} MCP server (this session)`,
    },
    {
      optionId: 'allow_always',
      kind: 'allow_always',
      name: `Yes, always allow calling ${tool} on the ${server} MCP server`,
    },
    {
      optionId: 'allow_server_session',
      kind: 'allow_always',
      name: `Yes, allow calling all tools on the ${server} MCP server (this session)`,
    },
    {
      optionId: 'allow_server_always',
      kind: 'allow_always',
      name: `Yes, always allow calling tools on the ${server} MCP server`,
    },
    { optionId: 'switch_bypass', kind: 'allow_always', name: 'Yes, switch to bypass mode' },
    { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
  ]
}

interface Card {
  agent: Agent
  questions: { id: string; question: string; detail: string; options: { label: string }[] }[]
  signal?: AbortSignal
}
type Listener = (card: Card, next: () => Promise<never>) => Promise<unknown>
function fixture(cliVersion: string = devinCiRelease.version) {
  const cwd = mkdtempSync(join(tmpdir(), 'devin-ci-team-approval-'))
  const sidecarPath = join(cwd, 'sidecar.sqlite')
  const db = new DatabaseSync(sidecarPath)
  db.exec(`CREATE TABLE audit(kind TEXT, dsh_session_id TEXT, payload TEXT, time INTEGER DEFAULT 1);
    CREATE TABLE bindings(acp_provider_id TEXT, dsh_session_id TEXT, acp_session_id TEXT);`)
  const agents = new Map<string, Agent>()
  let listener: Listener
  const ctx = {
    agents: { list: () => [...agents.values()], get: (id: string) => agents.get(id) },
    subagents: {
      rootOf: (owner: Agent) => agents.get(owner.session.header.parentSession ?? owner.id),
      namesOf: (owner: Agent) => ({ self: owner.session.header.parentSession ? 'checker' : 'lead' }),
    },
    on(event: string, handler: Listener) {
      expect(event).toBe('user-questions/request')
      listener = handler
      return () => {}
    },
  }
  const onAnswer = vi.fn(),
    onFailure = vi.fn(),
    next = vi.fn(async (): Promise<never> => {
      throw new Error('NO_PROVIDER')
    })
  const assertIsolatedSessionMcp = vi.fn(async (path: string) => {
    expect(path).toBe(cwd)
  })
  const approvals = installDevinLiveTeamApprovals({
    // Prepack runs source tests before the compiled plugin is available.
    hashInput: (input) => summarizeRawInputForAudit(input).hash,
    ctx: ctx as unknown as Options['ctx'],
    sidecarPath,
    cliVersion,
    assertIsolatedSessionMcp,
    onFailure,
    onAnswer,
  })
  onTestFinished(() => {
    approvals.dispose()
    db.close()
    rmSync(cwd, { recursive: true, force: true })
  })
  const audit = (owner: Agent, data: unknown) =>
    db
      .prepare("INSERT INTO audit(kind,dsh_session_id,payload) VALUES('permission',?,?)")
      .run(owner.id, JSON.stringify(data))
  const createTeam = (id: 0 | 1) => {
    const lead = actor(`root-${id}`, cwd),
      member = actor(`child-${id}`, cwd, lead.id)
    for (const owner of [lead, member]) {
      agents.set(owner.id, owner)
      db.prepare('INSERT INTO bindings VALUES(?,?,?)').run('acp-devin', owner.id, `native-${owner.id}`)
    }
    const marker = `CI_${id}_ab12cd34`
    const spawn = {
      name: 'checker',
      description: 'Report the exact marker to the Lead and stop.',
      prompt: `Call send_message exactly once with agent "lead" and message "${marker}". Then stop. Do not call any more tools, send any other messages, or do extra work.`,
    }
    const message = { agent: 'lead' as const, message: marker }
    approvals.register({ role: 'lead', sessionId: lead.id, rootId: lead.id, expectedArgs: spawn })
    const registerMember = () =>
      approvals.register({ role: 'member', sessionId: member.id, rootId: lead.id, expectedArgs: message })
    return { lead, member, spawn, message, registerMember }
  }
  let seq = 0
  const prepare = (owner: Agent, tool: string, rawInput: unknown, options = nativeOptions(tool)) => {
    const requestId = `req-${++seq}`,
      toolCallId = `tool-${seq}`,
      agentSessionId = `native-${owner.id}`
    const asked = createPermissionAskedAudit({
      requestId,
      agentSessionId,
      toolCall: { toolCallId, title: tool, rawInput },
      options,
    })
    const bridge = createPermissionCheckAudit(
      {
        reason: 'approval-required',
        identitySource: 'devin-title',
        structuredIdentityPresent: false,
        titleMatchesCurrentTool: true,
        toolName: tool,
      },
      agentSessionId,
      toolCallId,
    )
    const card: Card = {
      agent: ctx.subagents.rootOf(owner)!,
      questions: [
        {
          id: `acp-permission:${requestId}`,
          question: tool,
          detail: ['```', JSON.stringify({ rawInput }, null, 2), '```'].join('\n'),
          options: options.map(({ name: label }) => ({ label })),
        },
      ],
    }
    return { card, asked, bridge }
  }
  const ask = (card: Card) => listener(card, next)
  const grant = (owner: Agent, tool: string, args: unknown) => {
    const { asked, bridge, card } = prepare(owner, tool, args)
    audit(owner, bridge)
    audit(owner, asked)
    return { card, answer: ask(card) }
  }
  return {
    createTeam,
    prepare,
    audit,
    ask,
    grant,
    dispatch: approvals.assertDispatch,
    db,
    onAnswer,
    onFailure,
    next,
    assertIsolatedSessionMcp,
  }
}

const once = (card: Card) => ({ answers: [{ id: card.questions[0]!.id, selected: ['Allow'] }] })

describe('headless Devin CI native permission questions', () => {
  it('answers only the original Allow choice for one spawn and one direct-child report per independent team', async () => {
    const f = fixture(),
      teams = [f.createTeam(0), f.createTeam(1)]
    const verify = async ({ answer, card }: ReturnType<typeof f.grant>) => expect(await answer).toEqual(once(card))
    await Promise.all(teams.map(({ lead, spawn }) => verify(f.grant(lead, 'subagent', spawn))))
    teams.forEach((team) => team.registerMember())
    await Promise.all(teams.map(({ member, message }) => verify(f.grant(member, 'send_message', message))))
    expect(f.onAnswer).toHaveBeenCalledTimes(4)
    expect(f.onFailure).not.toHaveBeenCalled()
  })

  it('never answers a replay of a previously answered card', async () => {
    const f = fixture()
    const { lead, spawn } = f.createTeam(0)
    const first = f.grant(lead, 'subagent', spawn)
    expect(await first.answer).toEqual(once(first.card))
    await expect(f.ask(first.card)).rejects.toThrow('DUPLICATE_ACTION')
    expect(f.onAnswer).toHaveBeenCalledTimes(1)
  })

  it('stops the fixture if two distinct requests compete for the same grant during the MCP scope check', async () => {
    const f = fixture()
    const { lead, spawn } = f.createTeam(0)
    const first = f.grant(lead, 'subagent', spawn)
    const second = f.grant(lead, 'subagent', spawn)
    const outcomes = await Promise.allSettled([first.answer, second.answer])
    expect(outcomes.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    expect(f.onFailure).toHaveBeenCalledWith('LIVE_TEAM_PERMISSION_DUPLICATE_ACTION')
    expect(f.onAnswer).not.toHaveBeenCalled()
  })

  it('consumes the member reply even if a second request has fresh request and tool call IDs', async () => {
    const f = fixture()
    const team = f.createTeam(0)
    await f.grant(team.lead, 'subagent', team.spawn).answer
    team.registerMember()
    const first = f.grant(team.member, 'send_message', team.message)
    expect(await first.answer).toEqual(once(first.card))
    await expect(f.grant(team.member, 'send_message', team.message).answer).rejects.toThrow('DUPLICATE_ACTION')
    expect(f.onAnswer).toHaveBeenCalledTimes(2)
  })

  type Team = ReturnType<ReturnType<typeof fixture>['createTeam']>
  it.each<[string, (own: Team, other: Team) => unknown]>([
    ['other team prompt', (_own, other) => other.spawn],
    ['extra spawn parameter', (own) => ({ ...own.spawn, model: 'other' })],
    ['MCP wrapper on another server', (own) => ({ server_name: 'other', tool_name: 'subagent', arguments: own.spawn })],
  ])('declines a lead request with %s', async (_reason, argumentsFor) => {
    const f = fixture()
    const a = f.createTeam(0),
      b = f.createTeam(1)
    await expect(f.grant(a.lead, 'subagent', argumentsFor(a, b)).answer).rejects.toThrow('ARGUMENTS_MISMATCH')
    expect(f.onAnswer).not.toHaveBeenCalled()
  })

  it.each<[string, (own: Team, other: Team) => unknown]>([
    ['other team marker', (_own, other) => other.message],
    ['wrong recipient', (own) => ({ ...own.message, agent: 'other' })],
    ['extra parameter', (own) => ({ ...own.message, force: true })],
  ])('declines a member message with %s', async (_reason, argumentsFor) => {
    const f = fixture()
    const a = f.createTeam(0),
      b = f.createTeam(1)
    await f.grant(a.lead, 'subagent', a.spawn).answer
    a.registerMember()
    await expect(f.grant(a.member, 'send_message', argumentsFor(a, b)).answer).rejects.toThrow('ARGUMENTS_MISMATCH')
    expect(f.onAnswer).toHaveBeenCalledTimes(1)
  })

  it('checks member ownership against the live team after registration', async () => {
    const f = fixture()
    const a = f.createTeam(0),
      b = f.createTeam(1)
    await f.grant(a.lead, 'subagent', a.spawn).answer
    a.registerMember()
    a.member.session.header.parentSession = b.lead.id
    await expect(f.grant(a.member, 'send_message', a.message).answer).rejects.toThrow('OWNER_OUT_OF_SCOPE')
    expect(f.onAnswer).toHaveBeenCalledTimes(1)
  })

  type Prepared = ReturnType<ReturnType<typeof fixture>['prepare']>
  type Review = Prepared & { f: ReturnType<typeof fixture>; a: Team; b: Team }
  it.each<[string, (input: Review) => void]>([
    ['unrelated tool call', ({ bridge }) => Object.assign(bridge, { toolCallId: 'foreign-call' })],
    ['unrelated ACP session', ({ bridge, b }) => Object.assign(bridge, { agentSessionId: `native-${b.lead.id}` })],
    ['unknown tool', ({ bridge }) => Object.assign(bridge, { toolName: 'write' })],
    ['unproven tool title', ({ bridge }) => Object.assign(bridge, { titleMatchesCurrentTool: false })],
    [
      'other provider',
      ({ a }) => {
        a.lead.options.provider = 'acp-other'
      },
    ],
    [
      'stale ACP binding',
      ({ f, a }) => {
        f.db.prepare('UPDATE bindings SET acp_session_id=? WHERE dsh_session_id=?').run('different-native', a.lead.id)
      },
    ],
    [
      'another root presenting the card',
      ({ card, b }) => {
        card.agent = b.lead
      },
    ],
    [
      'replacement presenter with the same id',
      ({ card }) => {
        card.agent = { ...card.agent }
      },
    ],
    [
      'changed card labels',
      ({ card }) => {
        card.questions[0]!.options[0]!.label = 'Always allow'
      },
    ],
    [
      'multi-question card',
      ({ card }) => {
        card.questions.push({ ...card.questions[0]!, id: 'unrelated' })
      },
    ],
    [
      'cancelled card',
      ({ card }) => {
        card.signal = AbortSignal.abort()
      },
    ],
    ['altered argument hash', ({ asked }) => Object.assign(asked.toolCall, { rawInputHash: 'ffffffffffffffff' })],
    [
      'already decided question',
      ({ f, a, asked }) => {
        f.audit(a.lead, { phase: 'decided', requestId: asked.requestId })
      },
    ],
  ])('stops on %s rather than forwarding an unverified question', async (_reason, mutate) => {
    const f = fixture(),
      a = f.createTeam(0),
      b = f.createTeam(1)
    const item = f.prepare(a.lead, 'subagent', a.spawn)
    mutate({ ...item, f, a, b })
    f.audit(a.lead, item.bridge)
    f.audit(a.lead, item.asked)
    await expect(f.ask(item.card)).rejects.toThrow()
    expect(f.onFailure).toHaveBeenCalledTimes(1)
    expect(f.onAnswer).not.toHaveBeenCalled()
    expect(f.next).not.toHaveBeenCalled()
  })

  describe.each(['devin-title', 'devin-meta'] as const)('%s question identity', (identitySource) => {
    it.each(['another server', 'unknown option ID', 'persistent choice in place of once', 'two once options'] as const)(
      'declines %s even when displayed options match the audit',
      async (drift) => {
        const f = fixture(),
          a = f.createTeam(0)
        const options = nativeOptions('subagent', drift === 'another server' ? 'other' : 'dsh')
        if (drift === 'unknown option ID') options[2] = { ...options[2]!, optionId: 'unrecognized' }
        if (drift === 'persistent choice in place of once') options[0] = { ...options[0]!, kind: 'allow_always' }
        if (drift === 'two once options') options[2] = { ...options[2]!, kind: 'allow_once' }
        const { card, asked, bridge } = f.prepare(a.lead, 'subagent', a.spawn, options)
        f.audit(a.lead, { ...bridge, identitySource, structuredIdentityPresent: identitySource === 'devin-meta' })
        f.audit(a.lead, asked)
        await expect(f.ask(card)).rejects.toThrow()
        expect(f.onAnswer).not.toHaveBeenCalled()
        expect(f.onFailure).toHaveBeenCalledTimes(1)
      },
    )
  })

  it('rechecks a pending card that gets cancelled while verifying native MCP configuration', async () => {
    const f = fixture(),
      { lead, spawn } = f.createTeam(0),
      abort = new AbortController()
    const { card, asked, bridge } = f.prepare(lead, 'subagent', spawn)
    card.signal = abort.signal
    f.audit(lead, bridge)
    f.audit(lead, asked)
    f.assertIsolatedSessionMcp.mockImplementationOnce(async () => abort.abort())
    await expect(f.ask(card)).rejects.toThrow()
    expect(f.onAnswer).not.toHaveBeenCalled()
  })

  it('declines an otherwise exact question on a different Devin version or unproven MCP isolation', async () => {
    for (const version of ['unknown-version', devinCiRelease.version]) {
      const f = fixture(version),
        { lead, spawn } = f.createTeam(0)
      if (version === devinCiRelease.version)
        f.assertIsolatedSessionMcp.mockRejectedValueOnce(new Error('scope unavailable'))
      await expect(f.grant(lead, 'subagent', spawn).answer).rejects.toThrow()
      expect(f.onAnswer).not.toHaveBeenCalled()
      expect(f.onFailure).toHaveBeenCalledTimes(1)
    }
  })
})

describe('Devin CI dispatch evidence', () => {
  type Question = ReturnType<ReturnType<typeof fixture>['prepare']>
  function pending(prepare?: (question: Question) => void) {
    const f = fixture(),
      { lead, spawn } = f.createTeam(0)
    const question = f.prepare(lead, 'subagent', spawn)
    prepare?.(question)
    const { asked, bridge, card } = question
    f.audit(lead, bridge)
    f.audit(lead, asked)
    const decision = {
      phase: 'decided',
      requestId: asked.requestId,
      agentSessionId: asked.agentSessionId,
      toolCallId: asked.toolCall.toolCallId,
      outcome: 'selected',
      selectedOptionKind: 'allow_once',
      optionId: 'allow_once',
      decisionVia: 'native-question',
    }
    return { f, lead, card, decision, dispatch: () => f.dispatch(lead.id, 'subagent', spawn) }
  }

  // A Devin request can carry only its permissionRule. The bridge verifies the MCP
  // notification with the same call ID, then presents a bare local tool title.
  function correlated({ bridge }: Question) {
    Object.assign(bridge, {
      identitySource: 'devin-meta',
      structuredIdentityPresent: false,
      titleMatchesCurrentTool: true,
    })
  }

  it('answers the correlated Devin question once and admits only its recorded Allow decision', async () => {
    const { f, lead, card, decision, dispatch } = pending(correlated)
    expect(await f.ask(card)).toEqual(once(card))
    f.audit(lead, decision)
    expect(dispatch()).toBe('fixture-allow-once')
    expect(dispatch).toThrow('OUT_OF_SCOPE')
    expect(f.onAnswer).toHaveBeenCalledTimes(1)
  })

  it.each<[string, (question: Question) => void]>([
    ['different bare audit title', ({ asked }) => Object.assign(asked.toolCall, { title: 'send_message' })],
    ['title outside the current catalog', ({ bridge }) => Object.assign(bridge, { titleMatchesCurrentTool: false })],
    ['another agent identity source', ({ bridge }) => Object.assign(bridge, { identitySource: 'claude-meta' })],
    ['different native call ID', ({ bridge }) => Object.assign(bridge, { toolCallId: 'unrelated-native-call' })],
  ])('declines a correlated question and native dispatch with %s', async (_reason, change) => {
    const prepare = (question: Question) => {
      correlated(question)
      change(question)
    }
    const cardAttempt = pending(prepare)
    await expect(cardAttempt.f.ask(cardAttempt.card)).rejects.toThrow()
    expect(cardAttempt.f.onAnswer).not.toHaveBeenCalled()
    // Exercise the execution guard independently of the question handler's failed state.
    const nativeAttempt = pending(prepare)
    nativeAttempt.f.audit(nativeAttempt.lead, nativeAttempt.decision)
    expect(nativeAttempt.dispatch).toThrow()
    expect(nativeAttempt.f.onFailure).toHaveBeenCalledTimes(1)
  })

  it.each([true, false])(
    'distinguishes a fixture answer from an original native answer (fixture=%s)',
    async (answeredByFixture) => {
      const { f, lead, card, decision, dispatch } = pending()
      if (answeredByFixture) expect(await f.ask(card)).toEqual(once(card))
      f.audit(lead, decision)
      expect(dispatch()).toBe(answeredByFixture ? 'fixture-allow-once' : 'native-allow-once')
      expect(f.onAnswer).toHaveBeenCalledTimes(answeredByFixture ? 1 : 0)
      expect(dispatch).toThrow('OUT_OF_SCOPE')
    },
  )

  it.each([
    ['missing decision', undefined],
    ['cancelled', { outcome: 'cancelled' }],
    ['session-wide selection', { optionId: 'allow_session', selectedOptionKind: 'allow_always' }],
    ['same kind but different option ID', { optionId: 'allow_always' }],
    ['different ACP session', { agentSessionId: 'other-native' }],
    ['different tool call', { toolCallId: 'other-call' }],
    ['decision for a different card', { requestId: 'other-question' }],
    ['fixture answer reported as policy', { decisionVia: 'permission-policy' }],
  ] as const)('stops a dispatch on %s even after the question was answered', async (_reason, override) => {
    const { f, lead, card, decision, dispatch } = pending()
    expect(await f.ask(card)).toEqual(once(card))
    if (override) f.audit(lead, { ...decision, ...override })
    expect(dispatch).toThrow()
    expect(f.onFailure).toHaveBeenCalledTimes(1)
  })

  it('records no native question for an exact call with an empty owner ledger, and stops a late card', async () => {
    const f = fixture(),
      { lead, spawn } = f.createTeam(0)
    expect(f.dispatch(lead.id, 'subagent', spawn)).toBe('no-native-question')
    await expect(f.grant(lead, 'subagent', spawn).answer).rejects.toThrow()
    expect(f.onAnswer).not.toHaveBeenCalled()
  })

  it('does not classify an existing question for this tool with a missing input hash as no native question', () => {
    const f = fixture(),
      { lead, spawn } = f.createTeam(0)
    const { asked, bridge } = f.prepare(lead, 'subagent', spawn)
    const { rawInputHash: _missing, ...toolCall } = asked.toolCall
    f.audit(lead, bridge)
    f.audit(lead, { ...asked, toolCall })
    expect(() => f.dispatch(lead.id, 'subagent', spawn)).toThrow()
    expect(f.onAnswer).not.toHaveBeenCalled()
  })

  it('rejects dispatch of a second team’s spawn arguments without any native questions', () => {
    const f = fixture(),
      a = f.createTeam(0),
      b = f.createTeam(1)
    expect(() => f.dispatch(a.lead.id, 'subagent', b.spawn)).toThrow('OUT_OF_SCOPE')
    expect(f.onAnswer).not.toHaveBeenCalled()
  })
})
