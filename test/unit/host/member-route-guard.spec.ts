import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { detachedSession, boundSession } from '../../support/session.ts'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { AgentModel, modelSelectionProjectionDefinition, type ModelSelection } from '@deepseek-ai/dsh-agent'
import { createAssistantMessage, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import { type Session, SessionId } from '@deepseek-ai/dsh-session'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { subagentIdentityProjectionDefinition } from '@deepseek-ai/dsh-subagent/src/projection.ts'
import { AcpSessionFacts } from '../../../src/host/composition/session-facts.ts'
import { installMemberRouteGuard } from '../../../src/host/teams/member-route-guard.ts'
import type { AcpBindingRecord, AcpSidecar } from '../../../src/persistence/sidecar.ts'

const original = { provider: 'acp-demo', model: 'first', reasoningEffort: ReasoningEffortId('high') }
const target = { provider: 'elsewhere', model: 'next' }
const contexts: Context[] = []
afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
})

function appendRequest(session: Session, config: ModelSelection, withReply: boolean) {
  session.append('request/header', { reason: session.requestHeader() ? 'change' : 'initial', header: { config } })
  if (!withReply) return
  session.append('turn/start', { turn: 1 })
  session.append('step/start', { turn: 1, step: 1 })
  const message = createAssistantMessage({
    content: [{ type: 'text', text: 'member response' }],
    source: {
      ...config,
      replayState: {
        response: {
          kind: 'dsh-acp',
          version: 1,
          ownerDshSessionId: session.id,
          agentSessionId: 'remote',
          profileId: 'demo',
          profileGeneration: 1,
          bindingEpoch: 1,
          launchFingerprint: 'launch',
          committedPromptOrdinal: 1,
          committedActivitySeq: 1,
        },
      } as never,
    },
  })
  session.append('assistant/message', { turn: 1, step: 1, message, stream: [] }, { surfaceOp: 'append' })
  session.append('step/end', { turn: 1, step: 1 })
  session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
}

async function harness(
  options: {
    history?: 'empty' | 'own' | 'no-reply' | 'inherited' | 'inherited-with-own-native-header'
    member?: 'primary' | 'one-shot' | 'continuable'
    route?: ModelSelection
    owns?: boolean
  } = {},
) {
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(SessionStore)
  await ctx.plugin(MemorySessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(AcpSessionFacts)
  const projection = await ctx.sessionProjections.register(modelSelectionProjectionDefinition)
  await ctx.sessionProjections.register(subagentIdentityProjectionDefinition)
  const route = options.route ?? original
  const parent = boundSession(ctx, SessionId('parent'))
  const empty = boundSession(ctx, SessionId('member'))
  const seeded = options.history?.startsWith('inherited') === true
  if (seeded) appendRequest(parent, route, true)
  const session =
    options.member === 'primary'
      ? empty
      : boundSession(
          ctx,
          empty.id,
          parent.snapshotEvents(),
          {
            ...empty.header,
            origin: 'subagent',
            parentSession: parent.id,
            ...(seeded ? { isSeeded: true } : {}),
          },
          parent.seq,
        )
  if (options.member !== 'primary') {
    session.append('subagent/descriptor', {
      version: 3,
      mode: options.member ?? 'continuable',
      provider: 'spawn',
      label: 'child',
    })
  }
  if (options.history !== 'empty' && (!seeded || options.history === 'inherited-with-own-native-header')) {
    appendRequest(session, route, !seeded && options.history !== 'no-reply')
  }
  const model = new AgentModel(projection.readerFor(session), session, route)
  model.select(target)
  const agent = { id: session.id, session, model }
  const get = vi.fn(() => session)
  let persisted = session.snapshotEvents()
  const flush = vi.fn(async () => {
    persisted = session.snapshotEvents()
    return true
  })
  const read = vi.fn(async (seq: number, limit: number): Promise<{ events: readonly unknown[] }> => ({
    events: persisted.slice(seq, seq + limit),
  }))
  const stored = { header: { ...session.header }, read, [Symbol.asyncDispose]: vi.fn(async () => {}) }
  const open = vi.fn(async () => stored)
  const on = vi.fn()
  const readLatestBinding = vi.fn<AcpSidecar['readLatestBinding']>(async () => undefined)
  const owns = vi.fn(() => options.owns ?? true)
  installMemberRouteGuard(
    {
      on,
      sessionProjections: ctx.sessionProjections,
      get: (name: string) =>
        name === 'sessions' ? { get, flush } : name === 'sessionPersistence' ? { open } : ctx.get(name, false),
    } as unknown as Context,
    { readLatestBinding },
    owns,
  )
  const next = vi.fn(async () => 'passed')
  const run = () =>
    on.mock.calls[0]![1]({ agent, modelSelection: model.current(), signal: new AbortController().signal }, next)
  return { model, session, get, flush, read, stored, open, readLatestBinding, next, run }
}

const failure = (message: RegExp) => ({ code: 'ACP_MODEL_SWITCH_UNAVAILABLE', message: expect.stringMatching(message) })
const boundTo = (provider: string) => ({ status: 'ok' as const, binding: { provider } as AcpBindingRecord })

describe('pre-step route guard for an established ACP teammate', () => {
  it('does not forward input when member ownership cannot be checked', async () => {
    const h = await harness()
    vi.spyOn(SessionProjectionRegistry.prototype, 'getProjections').mockReturnValueOnce({
      error: 'unavailable',
    } as never)
    await expect(h.run()).rejects.toMatchObject(failure(/verify the member/))
    expect(h.next).not.toHaveBeenCalled()
    expect(h.flush).not.toHaveBeenCalled()
  })

  it('blocks the input and confirms restoration of the exact selection from the persisted member log', async () => {
    const h = await harness()
    const seq = h.session.seq
    await expect(h.run()).rejects.toMatchObject(failure(/was restored/))
    expect(h.next).not.toHaveBeenCalled()
    expect(h.readLatestBinding).not.toHaveBeenCalled()
    expect(h.read).toHaveBeenCalledWith(seq, 1)
    expect(h.stored[Symbol.asyncDispose]).toHaveBeenCalledOnce()
    expect(h.model.current()).toEqual(original)
    expect(h.session.snapshotEvents().slice(seq)).toMatchObject([{ seq, type: 'model/selection', data: original }])
  })

  it.each([
    'flush failed',
    'missing row',
    'wrong sequence',
    'different member header',
    'wrong event',
    'different effort',
  ])('does not claim restoration on %s', async (fault) => {
    const h = await harness()
    const seq = h.session.seq
    if (fault === 'flush failed') h.flush.mockResolvedValueOnce(false)
    if (fault === 'missing row') h.read.mockResolvedValueOnce({ events: [] })
    if (fault === 'wrong sequence')
      h.read.mockResolvedValueOnce({ events: [{ seq: seq - 1, type: 'model/selection', data: original }] })
    if (fault === 'different member header') h.stored.header.parentSession = SessionId('unrelated-parent')
    if (fault === 'wrong event')
      h.read.mockResolvedValueOnce({ events: [{ seq, type: 'request/header', data: original }] })
    if (fault === 'different effort')
      h.read.mockResolvedValueOnce({
        events: [{ seq, type: 'model/selection', data: { ...original, reasoningEffort: 'low' } }],
      })
    await expect(h.run()).rejects.toMatchObject(failure(/Check that/))
    expect(h.next).not.toHaveBeenCalled()
    if (fault === 'flush failed') expect(h.open).not.toHaveBeenCalled()
  })

  it('preserves a newer choice made while looking up the original member binding', async () => {
    const h = await harness({ history: 'no-reply' })
    const binding = Promise.withResolvers<ReturnType<typeof boundTo>>()
    h.readLatestBinding.mockReturnValueOnce(binding.promise)
    const running = h.run()
    expect(h.readLatestBinding).toHaveBeenCalledWith(h.session.id)
    const newer = { ...target, reasoningEffort: ReasoningEffortId('low') }
    h.model.select(newer)
    binding.resolve(boundTo(original.provider))
    await expect(running).rejects.toMatchObject(failure(/Check that/))
    expect(h.flush).not.toHaveBeenCalled()
    expect(h.model.current()).toEqual(newer)
    expect(h.next).not.toHaveBeenCalled()
  })

  it.each(['owner', 'selection'])('rechecks the live %s after durable readback', async (race) => {
    const h = await harness()
    const seq = h.session.seq
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    h.read.mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return { events: [{ seq, type: 'model/selection', data: original }] }
    })
    const running = h.run()
    await entered.promise
    if (race === 'owner') h.get.mockReturnValue(detachedSession(h.session.id))
    else h.model.select({ ...original, reasoningEffort: ReasoningEffortId('low') })
    release.resolve()
    await expect(running).rejects.toMatchObject(failure(/Check that/))
    expect(h.next).not.toHaveBeenCalled()
  })

  it.each([
    ['native primary', { member: 'primary' }],
    ['one-shot child', { member: 'one-shot' }],
    ['new native member with no fixed route', { history: 'empty' }],
    ['native provider', { route: { provider: 'deepseek', model: 'native' }, history: 'no-reply' }],
    ['third-party ACP-looking provider', { history: 'no-reply', owns: false }],
    ['inherited ACP reply and request', { history: 'inherited' }],
    [
      'inherited ACP reply with own same-named third-party request',
      { history: 'inherited-with-own-native-header', owns: false },
    ],
  ] as const)('leaves the %s to its native owner', async (_label, options) => {
    const h = await harness(options)
    h.readLatestBinding.mockResolvedValue(boundTo('acp-other'))
    await expect(h.run()).resolves.toBe('passed')
    expect(h.model.current()).toEqual(target)
    expect(h.flush).not.toHaveBeenCalled()
  })

  it('allows a member to continue on its established route with a new reasoning effort', async () => {
    const h = await harness()
    const selected = { ...original, reasoningEffort: ReasoningEffortId('low') }
    h.model.select(selected)
    await expect(h.run()).resolves.toBe('passed')
    expect(h.model.current()).toEqual(selected)
    expect(h.readLatestBinding).not.toHaveBeenCalled()
    expect(h.flush).not.toHaveBeenCalled()
  })

  it.each(['own', 'no-reply'] as const)(
    'guards a removed Agent using its own %s history or exact binding',
    async (history) => {
      const h = await harness({ history, owns: false })
      h.readLatestBinding.mockResolvedValue(boundTo(original.provider))
      h.model.select(original)
      await expect(h.run()).rejects.toMatchObject(failure(/Restore this member/))
      if (history === 'no-reply') expect(h.readLatestBinding).toHaveBeenCalledWith(h.session.id)
      expect(h.next).not.toHaveBeenCalled()
      expect(h.flush).not.toHaveBeenCalled()
    },
  )
})
