import { buildForkCreation } from '@deepseek-ai/dsh-session-data'
import { forkLiveSession } from '../../support/session.ts'
import {
  checkpointRowsOf,
  createLiveSession,
  MemorySessionDataService,
  restoreCheckpoint,
  type CheckpointRows,
  type DecodedSessionLog,
} from '@deepseek-ai/dsh-agent-loop-testkit'
import { afterEach, describe, expect, it, vi } from 'vitest'
import * as nativeTodo from '@deepseek-ai/dsh-tool-todo'
import { Context } from '@deepseek-ai/cordis'
import { createAssistantMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore, { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import type { Session } from '@deepseek-ai/dsh-session'
import SessionQueryEngine from '@deepseek-ai/dsh-session-query'
import { acpCanonicalHash16 } from '../../../src/persistence/sidecar.ts'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import { z } from 'zod'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import { EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER } from '../../../src/contract/external-subagent.ts'
import {
  AcpSessionFacts,
  acpSessionView,
  readSessionFacts,
  sessionFactsReader,
} from '../../../src/host/composition/session-facts.ts'
import { sessionFactsSchema, initialSessionFacts, applySessionFact } from '../../../src/domain/session/session-facts.ts'
import type { AcpReplayPayloadV1 } from '../../../src/domain/session/acp-replay-payload.ts'
import { firstTurnOptionsRecord } from '../../../src/domain/session/first-turn-options.ts'
import { unsentModelSwitchRecord } from '../../../src/domain/session/unsent-model-switch.ts'

const replay = (owner: string, agent = `agent-${owner}`): AcpReplayPayloadV1 => ({
  kind: 'dsh-acp',
  version: 1,
  ownerDshSessionId: owner,
  profileId: 'codex',
  profileGeneration: 2,
  agentSessionId: agent,
  bindingEpoch: 2,
  launchFingerprint: 'fingerprint',
  committedPromptOrdinal: 3,
  committedActivitySeq: 8,
})

const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

async function harness(): Promise<Context> {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AcpSessionFacts)
  return ctx
}

function user(text: string) {
  return createUserMessage({
    content: [{ type: 'text', text }],
    source: { kind: 'user' },
  })
}

function appendUserStep(session: Session, turn: number, step: number, text: string) {
  session.append('turn/start', { turn })
  session.append('step/start', { turn, step })
  return session.append('user/message', user(text), { surfaceOp: 'append' })
}

function appendReplay(
  session: Session,
  turn: number,
  step: number,
  payload: AcpReplayPayloadV1,
  extra: Record<string, unknown> = {},
) {
  const message = createAssistantMessage({
    content: [{ type: 'text', text: 'answer must not enter the projection' }],
    source: {
      provider: 'acp',
      model: 'codex',
      replayState: { response: { ...payload, ...extra } } as never,
    },
  })
  return session.append('assistant/message', { turn, step, message, stream: [] }, { surfaceOp: 'append' })
}

function closeStep(session: Session, turn: number, step: number): void {
  session.append('step/end', { turn, step })
  session.append('turn/end', { turn, reason: { kind: 'completed' } })
}

function decodedLog(session: Session, events = session.snapshotEvents()): DecodedSessionLog {
  return {
    header: session.header,
    inheritedEventCount: session.inheritedEventCount,
    events,
    eventState: 'shared-frozen',
  }
}

function checkpointSeq(rows: CheckpointRows): number {
  const row = rows.acpExecution
  if (row === undefined) throw new Error('missing acpExecution checkpoint')
  return row.seq
}

describe('ACP execution SessionProjection integration', () => {
  it.each(['match', 'wrong session', 'wrong provider', 'wrong anchor', 'no receipt'] as const)(
    'only reports delivery of this continuation from its own ACP receipt (%s)',
    async (scenario) => {
      const ctx = await harness()
      const session = await createLiveSession(ctx, { id: SessionId('resume-owner') })
      const status = () => ctx.sessionProjections.getProjections(session).values.acpExecution?.autoResume
      const source = createUserMessage({
        source: { kind: 'session-auto-resume' } as never,
        content: [{ type: 'text', text: 'private continuation text' }],
      })
      session.append('turn/start', { turn: 2 })
      session.append('step/start', { turn: 2, step: 0 })
      session.append('user/message', source, { surfaceOp: 'append' })
      session.append('request/header', {
        header: { config: { provider: 'acp-codex', model: 'm' } },
        reason: 'initial',
      })
      expect(status()).toEqual({ provider: 'acp-codex', status: 'pending' })
      const pending = checkpointRowsOf(ctx, session)
      expect(JSON.stringify(pending.acpExecution)).not.toContain('private continuation text')
      if (scenario !== 'no receipt')
        appendReplay(session, 2, 0, {
          ...replay(scenario === 'wrong session' ? 'foreign' : session.id),
          profileId: scenario === 'wrong provider' ? 'other' : 'codex',
          activityAnchorMessageId: scenario === 'wrong anchor' ? 'stale' : source.id,
        })
      closeStep(session, 2, 0)
      const expected = { provider: 'acp-codex', status: scenario === 'match' ? 'delivered' : 'unconfirmed' }
      expect(status()).toEqual(expected)
      expect(restoreCheckpoint(ctx, pending, decodedLog(session)).snapshot.values.acpExecution?.autoResume).toEqual(
        expected,
      )
      const fork = await forkLiveSession(ctx, session, SessionId('resume-fork'))
      expect(ctx.sessionProjections.getProjections(fork).values.acpExecution?.autoResume).toBeUndefined()
      appendUserStep(session, 3, 0, 'private continuation text')
      expect(status()).toBeUndefined()
    },
  )

  it('retires the previous receipt when another continuation is queued, canceled or claimed', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('resume-owner') })
    const status = () => ctx.sessionProjections.getProjections(session).values.acpExecution?.autoResume
    const continuation = () =>
      createUserMessage({
        source: { kind: 'session-auto-resume' } as never,
        content: [{ type: 'text', text: 'continue' }],
      })
    const enqueue = (message: UserMessage) =>
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, inserted: [message] })
    const claim = () =>
      session.append('agent/inbox/spliced', { target: 'next-turn', start: 0, removedCount: 1, inserted: [] })
    const first = continuation()
    enqueue(first)
    claim()
    session.append('turn/start', { turn: 2 })
    session.append('step/start', { turn: 2, step: 0 })
    session.append('user/message', first, { surfaceOp: 'append' })
    session.append('request/header', { header: { config: { provider: 'acp-codex', model: 'm' } }, reason: 'initial' })
    appendReplay(session, 2, 0, { ...replay(session.id), activityAnchorMessageId: first.id })
    session.append('step/end', { turn: 2, step: 0 })
    session.append('turn/end', { turn: 2, reason: { kind: 'interrupted' } })
    expect(status()).toEqual({ provider: 'acp-codex', status: 'delivered' })
    const checkpoint = checkpointRowsOf(ctx, session)

    enqueue(continuation())
    expect.soft(status()).toBeUndefined()
    session.append('agent/inbox/spliced', {
      target: 'next-turn',
      start: 0,
      removedCount: 1,
      inserted: [],
      outcome: 'canceled',
    })
    expect.soft(status()).toBeUndefined()
    expect
      .soft(restoreCheckpoint(ctx, checkpoint, decodedLog(session)).snapshot.values.acpExecution?.autoResume)
      .toBeUndefined()

    const next = continuation()
    enqueue(next)
    claim()
    expect.soft(status()).toBeUndefined()
    session.append('turn/start', { turn: 3 })
    session.append('step/start', { turn: 3, step: 0 })
    session.append('user/message', next, { surfaceOp: 'append' })
    expect(status()?.status).toBe('pending')
    appendReplay(session, 3, 0, { ...replay(session.id), activityAnchorMessageId: first.id })
    expect(status()?.status).toBe('pending')
    appendReplay(session, 3, 0, { ...replay(session.id), activityAnchorMessageId: next.id })
    expect(status()?.status).toBe('delivered')
  })

  it('recovers the legacy SSH warning from an older checkpoint without exposing host details', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('legacy-host') })
    const legacy = { cwd: process.cwd(), environment: { id: 'private-ssh', cwd: '/private-directory' } }
    session.append('workspace-root/change', legacy)
    const checkpoint = checkpointRowsOf(ctx, session)
    const old = { acpExecution: { ...checkpoint.acpExecution!, ver: 12, val: initialSessionFacts() } }
    const restored = restoreCheckpoint(ctx, old, decodedLog(session))
    expect(restored.snapshot.values.acpExecution).toEqual({ externalSubagent: false, legacyToolEnvironment: true })
    expect(JSON.stringify(restored.checkpoint.acpExecution)).not.toContain('private-')
    const fork = await forkLiveSession(ctx, session, SessionId('legacy-host-fork'))
    expect(readSessionFacts(ctx, fork).legacyToolEnvironment).toBe(true)
    fork.append('workspace-root/change', { cwd: process.cwd() })
    expect(readSessionFacts(ctx, fork)).not.toHaveProperty('legacyToolEnvironment')
    expect(readSessionFacts(ctx, session).legacyToolEnvironment).toBe(true)
  })

  it('keeps native checkpoints writable after consuming first-turn settings and invalidating a retry', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('persist-cleared-settings') })
    const firstTurn = { provider: 'acp-demo', generation: 'g1', choices: [{ kind: 'mode' as const, id: 'plan' }] }
    appendPluginRecord(session, firstTurnOptionsRecord, firstTurn)
    const initialCheckpoint = checkpointRowsOf(ctx, session)
    appendUserStep(session, 1, 1, 'first')
    const consumed = appendPluginRecord(session, firstTurnOptionsRecord, { ...firstTurn, choices: [], consumed: true })
    appendPluginRecord(session, unsentModelSwitchRecord, {
      turn: 1,
      step: 1,
      requestId: 'request',
      messageId: 'message',
      bindingKey: 'binding',
    })
    closeStep(session, 1, 1)
    const firstCheckpoint = checkpointRowsOf(ctx, session)
    expect(snapshotJsonValue(firstCheckpoint)).toStrictEqual(firstCheckpoint)
    expect(firstCheckpoint.acpExecution?.val).toMatchObject({
      preselectionRevision: consumed + 1,
      unsentModelSwitch: { requestId: 'request' },
    })

    appendUserStep(session, 2, 1, 'continue')
    const checkpoint = checkpointRowsOf(ctx, session)
    expect(snapshotJsonValue(checkpoint)).toStrictEqual(checkpoint)
    expect(checkpoint.acpExecution?.val).not.toHaveProperty('firstTurnOptions')
    expect(checkpoint.acpExecution?.val).not.toHaveProperty('unsentModelSwitch')
    const restored = restoreCheckpoint(ctx, initialCheckpoint, decodedLog(session))
    expect(snapshotJsonValue(restored.checkpoint)).toStrictEqual(checkpoint)
  })

  it.each(['user/message', 'assistant/message', 'tool/call', 'tool/result', 'request/header'])(
    'invalidates a fork marker when the inherited seed later includes %s',
    (type) => {
      const payload = { ...replay('source'), historyForkPoint: { kind: 'cursor' as const, cursorId: 'cursor-a' } }
      let state = applySessionFact(initialSessionFacts(3), {
        seq: 0,
        type: 'assistant/message',
        data: { message: { source: { replayState: { response: payload } } } },
      })
      expect(state.forkReplay).toEqual(payload)
      state = applySessionFact(state, { seq: 1, type, data: { id: 'unrepresented-message' } })
      state = applySessionFact(state, { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
      expect(state.forkReplay).toBeNull()
      expect(state.inheritedRemaining).toBe(0)
    },
  )

  it('preserves an exact marker across native step and turn closing events', () => {
    const payload = { ...replay('source'), historyForkPoint: { kind: 'cursor' as const, cursorId: 'cursor-a' } }
    let state = applySessionFact(initialSessionFacts(3), {
      seq: 0,
      type: 'assistant/message',
      data: { message: { source: { replayState: { response: payload } } } },
    })
    state = applySessionFact(state, { seq: 1, type: 'step/end', data: { turn: 1, step: 0 } })
    state = applySessionFact(state, { seq: 2, type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
    expect(state.forkReplay).toEqual(payload)
    expect(state.inheritedRemaining).toBe(0)
  })

  it('publishes only an own external-record descriptor and restores it from an old checkpoint', async () => {
    const ctx = await harness()
    const parent = await createLiveSession(ctx, { id: SessionId('external-record-parent') })
    parent.append('subagent/descriptor', {
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: 'one-shot',
      provider: EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER,
    })
    appendUserStep(parent, 1, 0, 'private task body')
    expect(ctx.sessionProjections.getProjections(parent).values).toEqual({
      acpExecution: { externalSubagent: true },
      acpPlanDock: null,
    })
    const checkpoint = checkpointRowsOf(ctx, parent)
    const old = { acpExecution: { ...checkpoint.acpExecution!, ver: 1, val: initialSessionFacts() } }
    const restored = restoreCheckpoint(ctx, old, decodedLog(parent))
    expect(restored.checkpoint.acpExecution).toEqual(checkpoint.acpExecution)
    expect(restored.snapshot.values).toEqual({ acpExecution: { externalSubagent: true }, acpPlanDock: null })
    expect(JSON.stringify(restored.snapshot)).not.toContain('private task body')
    expect(JSON.stringify(restored.snapshot)).not.toContain('openSteps')

    const fork = await forkLiveSession(ctx, parent, SessionId('external-record-fork'))
    expect(ctx.sessionProjections.getProjections(fork).values).toEqual({
      acpExecution: { externalSubagent: false },
      acpPlanDock: null,
    })
    fork.append('subagent/descriptor', {
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: 'one-shot',
      provider: EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER,
    })
    expect(ctx.sessionProjections.getProjections(fork).values).toEqual({
      acpExecution: { externalSubagent: true },
      acpPlanDock: null,
    })
    fork.append('subagent/descriptor', { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'one-shot', provider: 'native' })
    expect(ctx.sessionProjections.getProjections(fork).values).toEqual({
      acpExecution: { externalSubagent: false },
      acpPlanDock: null,
    })
  })

  it.each([
    { version: SUBAGENT_DESCRIPTOR_VERSION, mode: 'one-shot', provider: 'native' },
    { version: SUBAGENT_DESCRIPTOR_VERSION + 1, mode: 'one-shot', provider: EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER },
    {
      version: SUBAGENT_DESCRIPTOR_VERSION,
      mode: 'continuable',
      provider: EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER,
      label: 'native continuation',
    },
  ] as const)('does not replace native or unsupported descriptor copy: %j', async (descriptor) => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('non-external-record') })
    session.append('subagent/descriptor', descriptor)
    expect(ctx.sessionProjections.getProjections(session).values).toEqual({
      acpExecution: { externalSubagent: false },
      acpPlanDock: null,
    })
  })

  it('offers the model choice only after an unrouted history completes', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('imported-history') })
    const offered = () => ctx.sessionProjections.getProjections(session).values.acpExecution?.completedWithoutModel
    expect(offered()).toBeUndefined()
    appendUserStep(session, 1, 0, 'first attempt')
    expect(offered()).toBeUndefined()
    session.append('step/end', { turn: 1, step: 0 })
    session.append('turn/end', { turn: 1, reason: { kind: 'error', error: { code: 'OFFLINE', message: 'offline' } } })
    expect(offered()).toBeUndefined()
    appendUserStep(session, 2, 0, 'a completed imported turn')
    expect(offered()).toBeUndefined()
    closeStep(session, 2, 0)
    expect(offered()).toBe(true)
    appendUserStep(session, 3, 0, 'continue')
    expect(offered()).toBeUndefined()
    session.append('request/header', {
      header: { config: { provider: 'native', model: 'm' } },
      reason: 'initial',
    })
    closeStep(session, 3, 0)
    expect(offered()).toBeUndefined()
  })

  it('reads the live directory service without rewriting or falling back to the project header', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('facts-directory'), meta: { cwd: '/project-origin' } })
    const view = acpSessionView(ctx, session)!
    expect(view.workingDirectory).toBeUndefined()
    let directory = '/effective-work'
    const get = vi.fn(() => directory)
    ctx.provide('workingDirectory', { get } as never)
    expect(view.workingDirectory).toBe('/effective-work')
    directory = '/changed-work'
    expect(view.workingDirectory).toBe('/changed-work')
    expect(get).toHaveBeenLastCalledWith(session)
    expect(view.header?.cwd).toBe('/project-origin')
  })

  it('preserves exact zero inherited events in a seeded native Session with an empty inherited prefix', async () => {
    const ctx = await harness()
    const child = await createLiveSession(ctx, {
      id: SessionId('empty-seeded-child'),
      meta: { isSeeded: true },
      seed: [],
      inheritedEventCount: SessionLogOffset(0),
    })
    expect(child.header.isSeeded).toBe(true)
    expect(child.inheritedEventCount).toBe(0)
    const view = acpSessionView(ctx, child)
    expect(view?.header?.isSeeded).toBe(true)
    expect(view?.inheritedEventCount).toBe(0)
  })

  it.each(['standard', 'cordis', 'ptc', 'minimal', 'chat'])(
    'binds first-turn Agent settings to the effective model and live %s session',
    async (preset) => {
      const ctx = await harness()
      const session = await createLiveSession(ctx, { id: SessionId('first-turn-settings') })
      const child = await createLiveSession(ctx, {
        id: SessionId('seeded-child'),
        meta: { isSeeded: true },
        seed: [],
        inheritedEventCount: SessionLogOffset(0),
      })
      const other = await createLiveSession(ctx, { id: SessionId('other-pane') })
      let owner = session
      let composed = preset
      let projected = preset
      let selected: { provider: string } | undefined
      ctx.provide('agents', { get: () => ({ session: owner, ctx, model: { current: () => selected } }) } as never)
      ctx.provide('agentPresets', {
        composedPreset: () => composed,
        presetForSession: () => projected,
      } as never)
      ctx.provide('agentDefaultModel', { currentSelection: () => ({ provider: 'acp-default' }) } as never)
      const accepts = acpSessionView(ctx, session)!.firstTurnAcpRoute!
      expect(accepts('acp-default')).toBe(true)
      selected = { provider: 'acp-selected' }
      expect(accepts('acp-default')).toBe(false)
      expect(accepts('acp-selected')).toBe(true)
      selected = { provider: 'native' }
      expect(accepts('acp-selected')).toBe(false)

      selected = { provider: 'acp-selected' }
      owner = other
      expect(accepts('acp-selected')).toBe(false)
      owner = child
      expect(acpSessionView(ctx, child)!.firstTurnAcpRoute!('acp-selected')).toBe(false)
      owner = await createLiveSession(ctx, { id: SessionId('member'), meta: { origin: 'subagent' } })
      expect(acpSessionView(ctx, owner)!.firstTurnAcpRoute!('acp-selected')).toBe(false)
      owner = session
      composed = 'custom'
      expect(accepts('acp-selected')).toBe(false)
      projected = 'custom'
      expect(accepts('acp-selected')).toBe(false)
      composed = 'acp-adapter'
      projected = 'acp-adapter'
      expect(accepts('acp-selected')).toBe(false)
    },
  )

  it('tracks live append facts without retaining message content', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('facts-live') })
    expect(acpSessionView(ctx, session)?.identity).toBe(session)

    const first = appendUserStep(session, 1, 0, 'first input')
    let facts = readSessionFacts(ctx, session)
    expect(facts).toMatchObject({
      turnOpen: true,
      turnSeen: true,
      hasSemanticHistory: true,
      priorSemanticHistory: false,
      openSteps: [{ turn: 1, step: 0, startSeq: first.seq - 1, messageIds: [first.data.id] }],
    })
    expect(JSON.stringify(facts)).not.toContain('first input')

    closeStep(session, 1, 0)
    session.append('turn/start', { turn: 2 })
    facts = readSessionFacts(ctx, session)
    expect(facts.turnOpen).toBe(true)
    expect(facts.priorSemanticHistory).toBe(true)
    expect(facts.openSteps).toEqual([])
  })

  it('reads one final committed batch through the ACP facade and its turn observer', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('facts-batch') })
    const view = acpSessionView(ctx, session)!
    const current = { id: session.id, session, status: 'running', cancel: vi.fn() }
    ctx.provide('agents', { get: (id: string) => (id === session.id ? current : undefined) } as never)
    const notice = createUserMessage({
      source: { kind: 'runtime-context' } as never,
      content: [{ type: 'text', text: 'Mode: read-only.' }],
    })
    const read = () => ({
      seq: view.seq,
      turnOpen: view.facts.turnOpen,
      openSteps: view.facts.openSteps.length,
      contexts: view.currentModelContextSnapshots!(),
    })
    const observed: ReturnType<typeof read>[] = []
    const starts: ReturnType<typeof read>[] = []
    ctx.on('session/event', (owner, event) => {
      if (owner === session && event.type === 'step/start') starts.push(read())
    })
    const stop = view.watchTurnEnd!(() => {
      observed.push(read())
    })
    const base = session.seq
    const events = session.append([
      ['turn/start', { turn: 1 }],
      ['step/start', { turn: 1, step: 1 }],
      ['user/message', notice, { surfaceOp: 'append' }],
      ['step/end', { turn: 1, step: 1 }],
      ['turn/end', { turn: 1, reason: { kind: 'completed' } }],
    ])
    expect(events.map((event) => event.seq)).toEqual([base, base + 1, base + 2, base + 3, base + 4])
    expect(observed).toEqual([
      {
        seq: base + 5,
        turnOpen: false,
        openSteps: 0,
        contexts: [expect.objectContaining({ source: 'runtime-context', text: 'Mode: read-only.' })],
      },
    ])
    // Even the first step callback sees the future-in-this-batch message and closed step.
    expect(starts).toEqual(observed)
    expect(view.facts).toMatchObject({ turnOpen: false, hasSemanticHistory: true, openSteps: [] })
    expect(view.captureRemoteCancelledTurn!({ turn: 1, step: 1, startSeq: base + 1 })).toBeUndefined()
    expect(current.cancel).not.toHaveBeenCalled()
    stop()
    // The adapter retains its single-record append facade for its own facts.
    view.append!('turn/start', { turn: 2 })
    expect(view.seq).toBe(base + 6)
    expect(view.facts).toMatchObject({ turnOpen: true, priorSemanticHistory: true })
  })

  it('projects current DSH snapshots from the effective surface without older history', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('facts-model-context') })
    const add = (kind: string, text: string) => {
      const message = createUserMessage({
        content: [{ type: 'text', text }],
        source: { kind, ...(kind === 'skill-catalog' ? { form: 'catalog', entries: [] } : {}) } as never,
      })
      session.append('user/message', message, { surfaceOp: 'append' })
    }
    add('skill-catalog', 'Old catalog')
    add('user', 'Earlier native request')
    add('skill-catalog', 'No skills are currently available through the `skill` tool.')
    add('runtime-context', 'Mode: read-only.')

    // This harness has no current Agent/tool entry point, so a retained catalog
    // cannot be treated as current even though it remains on the session surface.
    expect(acpSessionView(ctx, session)?.currentModelContextSnapshots?.()).toEqual([
      expect.objectContaining({ source: 'runtime-context', text: 'Mode: read-only.' }),
    ])
  })

  it('watches only live user and pending-question replies in nextStep', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('facts-steering-sources') })
    const inbox: { nextStep: UserMessage[]; nextTurn: UserMessage[] } = { nextStep: [], nextTurn: [] }
    const agent = { id: session.id, session, inbox }
    ctx.provide('agents', { get: (id: string) => (id === agent.id ? agent : undefined) } as never)
    const listener = vi.fn()
    const stop = acpSessionView(ctx, session)?.watchSteering?.(listener)

    const schedule = createUserMessage({
      content: [{ type: 'text', text: 'scheduled reminder' }],
      source: { kind: 'schedule' } as never,
    })
    agent.inbox.nextStep.push(schedule)
    ctx.emit('agent/inbox/inserted', { agent, message: schedule } as never)
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()

    agent.inbox.nextStep.splice(0)
    const userReply = createUserMessage({
      content: [{ type: 'text', text: 'ordinary reply' }],
      source: { kind: 'user' },
    })
    agent.inbox.nextStep.push(userReply)
    ctx.emit('agent/inbox/inserted', { agent, message: userReply } as never)
    agent.inbox.nextStep.splice(0)
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()

    agent.inbox.nextStep.push(userReply)
    ctx.emit('agent/inbox/inserted', { agent, message: userReply } as never)
    await Promise.resolve()
    expect(listener).toHaveBeenCalledOnce()

    listener.mockClear()
    agent.inbox.nextStep.splice(0)
    const lateReply = createUserMessage({
      content: [{ type: 'text', text: 'answer_to_pending_question' }],
      source: { kind: 'user-question-reply', callId: ToolCallId('same-call-id'), outcome: 'answered' },
    })
    agent.inbox.nextTurn.push(lateReply)
    ctx.emit('agent/inbox/inserted', { agent, message: lateReply } as never)
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()

    agent.inbox.nextTurn.splice(0)
    agent.inbox.nextStep.push(lateReply)
    ctx.emit('agent/inbox/inserted', { agent, message: lateReply } as never)
    await Promise.resolve()
    expect(listener).toHaveBeenCalledOnce()

    listener.mockClear()
    stop?.()
    ctx.emit('agent/inbox/inserted', { agent, message: lateReply } as never)
    await Promise.resolve()
    expect(listener).not.toHaveBeenCalled()
  })

  it('checkpoints and cold-restores the same state over a suffix', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('facts-cold') })
    appendUserStep(session, 1, 0, 'first')
    closeStep(session, 1, 0)
    const checkpoint = checkpointRowsOf(ctx, session)
    const beforeSeq = checkpointSeq(checkpoint)

    appendUserStep(session, 2, 0, 'second')
    const restored = restoreCheckpoint(ctx, checkpoint, decodedLog(session))
    expect(restored.snapshot.meta.acpExecution).toMatchObject({
      registered: true,
      error: false,
      seq: session.seq - 1,
    })
    expect(checkpointSeq(restored.checkpoint)).toBeGreaterThan(beforeSeq)
    expect(restored.checkpoint).toEqual(restoreCheckpoint(ctx, {}, decodedLog(session)).checkpoint)

    expect(restored.snapshot.asOfSeq).toBe(session.seq - 1)
    expect(restored.checkpoint.acpExecution?.seq).toBe(session.seq - 1)
    expect(restored.checkpoint.acpExecution?.val).toEqual(readSessionFacts(ctx, session))
    expect(restored.snapshot.values).toEqual({ acpExecution: { externalSubagent: false }, acpPlanDock: null })
  })

  it.each(['answer', 'turn-end'] as const)(
    'keeps the selected older marker through a native fork at %s',
    async (cut) => {
      const ctx = await harness()
      const parent = await createLiveSession(ctx, { id: SessionId(`historical-source-${cut}`) })
      const first = {
        ...replay(parent.id),
        committedPromptOrdinal: 1,
        historyForkPoint: { kind: 'cursor' as const, cursorId: 'cursor-first' },
      }
      appendUserStep(parent, 1, 0, 'FIRST_INPUT')
      const answer = appendReplay(parent, 1, 0, first)
      closeStep(parent, 1, 0)
      const boundary = cut === 'answer' ? answer.seq : parent.snapshotEvents().at(-1)!.seq
      appendUserStep(parent, 2, 0, 'LATER_INPUT_EXCLUDED')
      appendReplay(parent, 2, 0, {
        ...first,
        committedPromptOrdinal: 2,
        historyForkPoint: { kind: 'cursor', cursorId: 'cursor-second' },
      })
      closeStep(parent, 2, 0)

      const childId = SessionId(`historical-child-${cut}`)
      const { header, options } = buildForkCreation(parent.readonlyView(), childId, { at: boundary })
      const child = await createLiveSession(ctx, { id: childId, meta: header, ...options })
      expect(child.inheritedEventCount).toBe(boundary + 1)
      expect(readSessionFacts(ctx, child).forkReplay).toEqual(first)
      expect(readSessionFacts(ctx, child).inheritedRemaining).toBe(0)
      expect(readSessionFacts(ctx, child).turnOpen).toBe(false)
      expect(JSON.stringify(child.snapshotEvents())).not.toContain('LATER_INPUT_EXCLUDED')
      expect(JSON.stringify(parent.snapshotEvents())).toContain('LATER_INPUT_EXCLUDED')
      expect(parent.snapshotEvents().filter((event) => event.type === 'assistant/message')).toHaveLength(2)
    },
  )

  it('keeps fork replay markers to the inherited prefix and admits only child step ids', async () => {
    const ctx = await harness()
    const parent = await createLiveSession(ctx, { id: SessionId('facts-parent') })
    const choice = { provider: 'acp-demo', model: 'model-a' }
    const parentPick = parent.append('model/selection', choice)
    expect(readSessionFacts(ctx, parent).lastModelSelectionSeq).toBe(parentPick.seq)
    const parentUser = appendUserStep(parent, 1, 0, 'parent input')
    appendReplay(parent, 1, 0, replay('facts-parent'))
    closeStep(parent, 1, 0)
    const inheritedCount = parent.seq
    const child = await forkLiveSession(ctx, parent, SessionId('facts-child'))

    expect(child.inheritedEventCount).toBe(inheritedCount)
    expect(readSessionFacts(ctx, child).inheritedRemaining).toBe(0)
    expect(readSessionFacts(ctx, child).lastModelSelectionSeq).toBeUndefined()
    expect(readSessionFacts(ctx, child).forkReplay).toEqual(replay('facts-parent'))

    const childPick = child.append('model/selection', choice)
    const childUser = appendUserStep(child, 2, 0, 'child input')
    appendReplay(child, 2, 0, replay('facts-child'), { content: 'must not be persisted in facts' })
    let facts = readSessionFacts(ctx, child)
    expect(facts.lastModelSelectionSeq).toBe(childPick.seq)
    expect(facts.forkReplay).toEqual(replay('facts-parent'))
    expect(facts.openSteps.at(-1)?.messageIds).toEqual([childUser.data.id])
    expect(facts.openSteps.at(-1)?.messageIds).not.toContain(parentUser.data.id)
    expect(JSON.stringify(facts)).not.toContain('parent input')
    expect(JSON.stringify(facts)).not.toContain('child input')
    expect(JSON.stringify(facts)).not.toContain('must not be persisted')
  })

  it('refolds from seq zero when a checkpoint watermark is beyond a truncated log', async () => {
    const ctx = await harness()
    const session = await createLiveSession(ctx, { id: SessionId('facts-truncate') })
    appendUserStep(session, 1, 0, 'input')
    closeStep(session, 1, 0)
    const checkpoint = checkpointRowsOf(ctx, session)
    const watermark = checkpointSeq(checkpoint)
    const empty = restoreCheckpoint(ctx, checkpoint, decodedLog(session, []))
    expect(empty.checkpoint.acpExecution?.seq).toBe(-1)
    expect(empty.checkpoint.acpExecution?.val).toEqual(initialSessionFacts(0, session.id))

    const truncated = session.snapshotEvents(SessionLogOffset(0), SessionLogOffset(watermark - 1))
    const restored = restoreCheckpoint(ctx, checkpoint, decodedLog(session, truncated))
    expect(restored.snapshot.asOfSeq).toBe(truncated.at(-1)?.seq)
    expect(restored.checkpoint.acpExecution?.seq).toBe(truncated.at(-1)?.seq)
    const state = sessionFactsSchema.parse(restored.checkpoint.acpExecution?.val)
    expect(state.openSteps).toHaveLength(1)
    expect(state.turnOpen).toBe(true)
  })

  it('lets only the named owner update the occupied native todo dock, including after another writer takes it', async () => {
    const ctx = await harness()
    ctx.provide('tools', { register: () => {} } as never)
    await ctx.plugin(nativeTodo, { allowParallelInProgress: true })
    const session = await createLiveSession(ctx, { id: SessionId('plans-dock') })
    const view = acpSessionView(ctx, session)!
    const dock = () => ctx.sessionProjections.getProjections(session, new Set(['todos', 'acpPlanDock'])).values
    const a = { label: 'A', activityId: 'id-a' }
    const b = { label: 'B', activityId: 'id-b' }
    const entries = (content: string) => [{ content, status: 'pending' as const }]
    view.publishPlan!(entries('First'), a)
    expect(dock()).toMatchObject({ todos: entries('First'), acpPlanDock: a })
    const cut = session.seq
    view.publishPlan!(entries('Independent'), b)
    view.publishPlan!([], b)
    expect(session.seq).toBe(cut)
    view.publishPlan!(entries('Next'), a)
    expect(dock()).toMatchObject({ todos: entries('Next'), acpPlanDock: a })
    // Even identical list content from a host tool has a distinct owner.
    session.append('todo/write', { todos: entries('Next') })
    view.publishPlan!([], a)
    expect(dock()).toMatchObject({ todos: entries('Next'), acpPlanDock: null })
    session.append('turn/start', { turn: 1 })
    expect(dock()).toMatchObject({ todos: null, acpPlanDock: null })
    view.publishPlan!(entries('Independent'), b)
    view.publishPlan!([], b)
    expect(dock()).toMatchObject({ todos: [], acpPlanDock: null })
    view.publishPlan!(entries('Legacy'))
    expect(dock()).toMatchObject({ todos: entries('Legacy'), acpPlanDock: { legacy: true } })
    view.publishPlan!(entries('Different'), b)
    expect(dock().todos).toEqual(entries('Legacy'))
    view.publishPlan!(entries('Update'))
    expect(dock().todos).toEqual(entries('Update'))
    session.append('todo/write', { todos: entries('Update') })
    view.publishPlan!([])
    expect(dock()).toMatchObject({ todos: entries('Update'), acpPlanDock: null })
  })

  it('uses only the compact replay marker shape in checkpoint state', async () => {
    const ctx = await harness()
    const parent = await createLiveSession(ctx, { id: SessionId('facts-schema-parent') })
    appendUserStep(parent, 1, 0, 'input')
    appendReplay(parent, 1, 0, replay('facts-schema-parent'), { content: [{ type: 'text', text: 'full response' }] })
    closeStep(parent, 1, 0)
    const session = await forkLiveSession(ctx, parent, SessionId('facts-schema-child'))

    const facts = readSessionFacts(ctx, session)
    expect(Object.keys(facts.forkReplay ?? {}).sort()).toEqual(Object.keys(replay('facts-schema')).sort())
    expect(facts.forkReplay).toEqual(replay('facts-schema-parent'))
    expect(JSON.stringify(checkpointRowsOf(ctx, session))).not.toContain('full response')
  })
})

describe('ACP execution owner readiness', () => {
  async function ownerHarness() {
    const ctx = new Context()
    contexts.push(ctx)
    await ctx.plugin(SessionStore)
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    return ctx
  }

  it('publishes readers only after registration, including events appended during readiness', async () => {
    const ctx = await ownerHarness()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const register = SessionProjectionRegistry.prototype.register
    const spy = vi.spyOn(SessionProjectionRegistry.prototype, 'register').mockImplementationOnce(
      new Proxy(register, {
        async apply(target, receiver, args) {
          const handle = await Reflect.apply(target, receiver, args)
          entered.resolve()
          await release.promise
          return handle
        },
      }),
    )
    const loading = ctx.plugin(AcpSessionFacts)
    await entered.promise
    expect(ctx.get('acpSessionFacts')).toBeUndefined()
    const session = await createLiveSession(ctx, { id: SessionId('facts-delayed') })
    appendUserStep(session, 1, 1, 'during registration')
    release.resolve()
    await loading
    expect(readSessionFacts(ctx, session)).toMatchObject({ turnOpen: true, hasSemanticHistory: true })
    spy.mockRestore()
  })

  it('keeps an admitted reader current while its unpublished owner drains', async () => {
    const ctx = await ownerHarness()
    const owner = await ctx.plugin(AcpSessionFacts)
    const session = await createLiveSession(ctx, { id: SessionId('facts-draining') })
    const read = sessionFactsReader(ctx)
    const view = acpSessionView(ctx, session)!
    appendUserStep(session, 1, 1, 'admitted work')
    expect(read(session).turnOpen).toBe(true)
    const checkpoint = checkpointRowsOf(ctx, session).acpExecution
    expect(checkpoint).toBeDefined()

    await owner.dispose()
    expect(ctx.get('acpSessionFacts')).toBeUndefined()
    expect(() => sessionFactsReader(ctx)).toThrow('ACP execution facts owner is unavailable')
    expect(ctx.sessionProjections.getProjections(session).values.acpExecution).toBeUndefined()
    expect(checkpointRowsOf(ctx, session).acpExecution).toEqual(checkpoint)
    const fresh = await createLiveSession(ctx, { id: SessionId('facts-after-unload') })
    expect(checkpointRowsOf(ctx, fresh).acpExecution).toBeUndefined()
    closeStep(session, 1, 1)
    // Released units stop automatic folding, but the accepted writer's retained
    // reader must advance its checkpoint before the last durable write.
    expect(checkpointRowsOf(ctx, session).acpExecution).toEqual(checkpoint)
    expect(read(session).turnOpen).toBe(false)
    expect(view.facts.turnOpen).toBe(false)
    expect(checkpointRowsOf(ctx, session).acpExecution?.val).toMatchObject({ turnOpen: false })
    await ctx.plugin(AcpSessionFacts)
    expect(readSessionFacts(ctx, session).turnOpen).toBe(false)
    expect(readSessionFacts(ctx, fresh).hasSemanticHistory).toBe(false)
  })

  it('fails activation on an incompatible projection instead of reading its state', async () => {
    const ctx = await ownerHarness()
    const errors = vi.spyOn(ctx.logger, 'error').mockImplementation(() => {})
    await ctx.sessionProjections.register({
      key: 'acpExecution',
      stateVersion: 99,
      stateSchema: sessionFactsSchema,
      init: () => initialSessionFacts(),
      apply: (state) => state,
      wire: {
        viewSchema: z.object({ externalSubagent: z.boolean() }),
        view: (state) => ({ externalSubagent: state.externalSubagent }),
      },
    })
    const loading = ctx.plugin(AcpSessionFacts)
    await expect(loading.await()).rejects.toThrow('already registered at stateVersion 99')
    expect(ctx.get('acpSessionFacts')).toBeUndefined()
    expect(errors).toHaveBeenCalled()
    errors.mockRestore()
  })

  it('does not publish a service after disposal during registration and supports a fresh replacement', async () => {
    const ctx = await ownerHarness()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const register = SessionProjectionRegistry.prototype.register
    const spy = vi.spyOn(SessionProjectionRegistry.prototype, 'register').mockImplementationOnce(
      new Proxy(register, {
        async apply(target, receiver, args) {
          const handle = await Reflect.apply(target, receiver, args)
          entered.resolve()
          await release.promise
          return handle
        },
      }),
    )
    const loading = ctx.plugin(AcpSessionFacts)
    await entered.promise
    const disposal = loading.dispose()
    release.resolve()
    await disposal
    expect(ctx.get('acpSessionFacts')).toBeUndefined()
    const session = await createLiveSession(ctx, { id: SessionId('facts-replacement') })
    expect(ctx.sessionProjections.getProjections(session).values.acpExecution).toBeUndefined()
    spy.mockRestore()
    await ctx.plugin(AcpSessionFacts)
    appendUserStep(session, 1, 1, 'after replacement')
    expect(readSessionFacts(ctx, session).hasSemanticHistory).toBe(true)
  })
})

describe('live DSH history continuation guard', () => {
  it('requires a completed source turn and the current visible messages through delivery', async () => {
    const ctx = await harness()
    class LiveQuery extends SessionQueryEngine {
      override async searchSessions(): Promise<never> {
        throw new Error('Search is outside this fixture')
      }
      override async searchEvents(): Promise<never> {
        throw new Error('Search is outside this fixture')
      }
    }
    await ctx.plugin(LiveQuery)
    const id = SessionId('source-history')
    const session = await createLiveSession(ctx, { id: id })
    const marker = replay(id)
    const first = appendUserStep(session, 1, 0, 'first retained question')
    const response = appendReplay(session, 1, 0, marker)
    const input = {
      currentIds: ['new-input'],
      stepStartSeq: session.seq,
      replyId: response.data.message.id,
      replyText: 'answer must not enter the projection',
      markerHash: acpCanonicalHash16(marker),
      userId: first.data.id,
    }
    const guard = acpSessionView(ctx, session)!.historyContinuationGuard!
    expect(await guard(input)).toBeUndefined()
    closeStep(session, 1, 0)
    expect(await guard({ ...input, markerHash: 'unrelated' })).toBeUndefined()
    expect(await guard({ ...input, currentIds: [first.data.id] })).toBeUndefined()
    const view = session.readonlyView()
    const read = view.readEvents.bind(view)
    const controller = new AbortController()
    const before = session.seq
    const lookup = vi.spyOn(view, 'readEvents').mockImplementationOnce(async (from, to) => {
      controller.abort()
      return read(from, to)
    })
    expect(await guard(input, controller.signal)).toBeUndefined()
    expect(lookup).toHaveBeenCalledWith(0, before)
    lookup.mockImplementationOnce(async (from, to) => {
      session.append('turn/start', { turn: 2 })
      return read(from, to)
    })
    expect(await guard(input)).toBeUndefined()
    expect(lookup).toHaveBeenLastCalledWith(0, before)
    lookup.mockRestore()
    const check = await guard(input)
    expect(check?.()).toBe(true)
    session.append('user/message', user('replacement'), {
      surfaceOp: { op: 'replace', startSeq: first.seq, endSeq: first.seq },
      sourceEventSeqs: [first.seq],
    })
    expect(check?.()).toBe(false)
    expect(await guard(input)).toBeUndefined()
  })
})
