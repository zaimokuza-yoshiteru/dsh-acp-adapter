import type { Context } from '@deepseek-ai/cordis'
import { describe, it, expect, vi } from 'vitest'
import { ACP_AGENT_MANAGED_MODEL_ID } from '../../../src/contract/model-selection.ts'
import { readCommittedModelRetry } from '../../../src/host/composition/managed-model-resend.ts'
import { retryModelSwitchInput } from '../../../src/host/composition/retry-model-switch-input.ts'
import { unsentModelSwitchRecord } from '../../../src/domain/session/unsent-model-switch.ts'
import {
  acpCanonicalHash16,
  modeIntentBindingKey,
  type AcpBindingData,
  type AcpSidecar,
} from '../../../src/persistence/sidecar.ts'
import { applySessionFact, initialSessionFacts } from '../../../src/domain/session/session-facts.ts'

function fixture(
  preset = 'standard',
  switchable = true,
  draft?: { readonly provider: string; readonly ordinal?: number; readonly useDefault?: boolean },
  gap = 0,
  named = false,
) {
  const source = { kind: 'user', rpcId: 'desktop-request', principal: { kind: 'acp-resource-test' as const } }
  const input = {
    id: 'original',
    source,
    content: [
      { type: 'text', text: 'before' },
      { type: 'image', attachment: { id: 'durable-image' } },
      { type: 'file', attachment: { id: 'durable-file' } },
      { type: 'text', text: 'after' },
    ],
  }
  const binding = {
    provider: 'acp-test',
    profileId: 'test',
    agentSessionId: 'original-session',
    generation: 1,
    bindingEpoch: 2,
    committedPromptOrdinal: draft?.ordinal ?? 0,
    launchFingerprint: {},
  } as AcpBindingData
  const receipt = {
    turn: 1,
    step: 1,
    messageId: input.id,
    requestId: source.rpcId,
    bindingKey: acpCanonicalHash16(modeIntentBindingKey(binding)),
    ...(named && { modelConfirmation: { provider: 'acp-test', model: 'B' } }),
    ...(draft && { committed: { inputSeq: 0, dispatchKey: 'unsent-input' } }),
  }
  const events = [
    draft ? { type: 'user/message', data: input } : { type: 'agent/inbox/spliced', data: { inserted: [input] } },
    ...Array.from({ length: gap }, () => ({ type: 'test/noop', data: {} })),
    { type: 'turn/start', data: { turn: 1 } },
    { type: 'step/start', data: { turn: 1, step: 1 } },
    { type: unsentModelSwitchRecord, ignorable: true, data: receipt },
    { type: 'step/end', data: { turn: 1, step: 1 } },
    { type: 'turn/end', data: { turn: 1, reason: { kind: 'error' } } },
  ].map((event, seq) => ({ ...event, seq }))
  const fold = (inherited = 0) => events.reduce(applySessionFact, initialSessionFacts(inherited))
  let facts = fold()
  if (draft) facts = { ...facts, firstTurnOptions: { provider: draft.provider, generation: 'g', choices: [] } }
  const view = () => ({ unsentModelSwitch: facts.unsentModelSwitch })
  const readEvents = vi.fn(async (from: number, to: number) => events.slice(from, to))
  const observation = {
    header: { id: 'dsh-session' },
    source: 'live',
    inheritedEventCount: 0,
    cursor: events.length - 1,
    data: { readEvents },
    get projections() {
      return { values: { acpExecution: view() } }
    },
    [Symbol.dispose]: vi.fn(),
  }
  const session = {
    requestHeader: () => ({ config: { provider: 'acp-test', model: 'B' } }),
    id: observation.header.id,
    header: observation.header,
    inheritedEventCount: 0,
    seq: events.length,
  }
  const agent = {
    ctx: {},
    session,
    model: { current: () => (draft?.useDefault ? undefined : { provider: 'acp-test', model: 'B' }) },
    inbox: { nextTurn: [], nextStep: [] },
    runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal),
    followup: vi.fn((_notice: { id: string }) => {
      facts = applySessionFact(facts, { type: 'agent/inbox/spliced', data: { inserted: [input] }, seq: events.length })
    }),
  }
  const info = vi.fn(async () => ({ inputModalities: ['text', 'image'] }))
  const services = {
    agents: { get: (): typeof agent | undefined => agent },
    agentDefaultModel: { currentSelection: () => ({ provider: 'acp-test', model: 'B' }) },
    sessions: { get: (): typeof session | undefined => session },
    sessionController: { resolveAgent: vi.fn(async () => ({ agent })) },
    agentPresets: { composedPreset: () => preset, presetForSession: () => preset },
    acpSessionFacts: { read: () => facts },
    sessionQuery: { observeSession: vi.fn(async () => observation) },
  }
  const ctx = {
    get: (key: keyof typeof services) => services[key],
    llm: { resolveModelInfo: info },
  } as unknown as Context
  const intent = {
    bindingKey: modeIntentBindingKey(binding),
    optionId: 'model',
    target: 'B',
    confirmed: false,
    revision: 1,
  }
  const confirmPending = vi.fn(async () => {})
  const sidecar = {
    hasUncertainDispatch: vi.fn(async () => false),
    readManagedModelIntent: vi.fn(async () => intent),
    readDispatch: vi.fn(async () => undefined),
    readLatestBinding: vi.fn(async () => ({ status: 'ok', binding })),
    readRecoveryState: vi.fn(async () => undefined),
  }
  const authorized = vi.fn(() => true)
  const abort = new AbortController()
  const canConfirm = vi.fn(() => true)
  const verify = vi.fn(async () => {})
  const retry = (seq = 3 + gap, principal: typeof source.principal | undefined = source.principal, checkOnly = false) =>
    retryModelSwitchInput(
      ctx,
      sidecar as unknown as AcpSidecar,
      'dsh-session',
      seq,
      principal,
      authorized,
      abort.signal,
      confirmPending,
      () => switchable,
      named ? { allowed: canConfirm, ...(checkOnly && { verify }) } : undefined,
    )
  const committed = () => readCommittedModelRetry(ctx, session as never, 3 + gap, abort.signal)
  return {
    retry,
    canConfirm,
    verify,
    committed,
    input,
    agent,
    fold,
    observation,
    events,
    readEvents,
    services,
    sidecar,
    binding,
    confirmPending,
    intent,
    authorized,
    info,
    ctx,
    abort,
  }
}

describe('explicit retry of an unsent ACP input', () => {
  const namedTicket = () => fixture('standard', true, { provider: 'acp-test', ordinal: 2 }, 0, true)
  it('confirms a named route without dispatch and authorizes only the admitted live retry', async () => {
    const h = namedTicket()
    await expect(h.retry()).rejects.toMatchObject({ details: { reason: 'MODEL_CONFIRMATION_REQUIRED' } })
    await h.retry(3, undefined, true)
    expect(h.verify).toHaveBeenCalledOnce()
    expect(h.agent.followup).not.toHaveBeenCalled()
    await h.retry()
    const id = h.agent.followup.mock.calls[0]![0].id
    const proof = await readCommittedModelRetry(h.ctx, h.agent.session as never, 3, h.abort.signal, {
      id,
      stage: 'request',
    })
    const key = modeIntentBindingKey(h.binding)
    const check = proof?.confirmedModel
    expect(check?.(key, 2)).toBe(true)
    expect(check?.('different', 2)).toBe(false)
    expect(check?.(key, 3)).toBe(false)
    h.canConfirm.mockReturnValue(false)
    expect(check?.(key, 2)).toBe(false)
    expect(await h.committed()).not.toHaveProperty('confirmedModel')
    await expect(h.retry()).rejects.toThrow()
    expect(h.agent.followup).toHaveBeenCalledOnce()
  })
  it.each(['revoked', 'uncertain', 'changed binding', 'advanced log'] as const)(
    'does not issue a confirmation after %s',
    async (change) => {
      const h = namedTicket()
      h.verify.mockImplementationOnce(async () => {
        if (change === 'revoked') h.canConfirm.mockReturnValue(false)
        if (change === 'uncertain') h.sidecar.hasUncertainDispatch.mockResolvedValue(true)
        if (change === 'advanced log') h.agent.session.seq++
        if (change === 'changed binding')
          h.sidecar.readLatestBinding.mockResolvedValue({ status: 'ok', binding: { ...h.binding, bindingEpoch: 3 } })
      })
      await expect(h.retry(3, undefined, true)).rejects.toThrow()
      expect(h.verify).toHaveBeenCalledOnce()
      expect(h.agent.followup).not.toHaveBeenCalled()
    },
  )

  it('reads only the ticket and committed input, including after the retry notice clears the projection', async () => {
    const h = fixture('standard', false, { provider: 'acp-test' }, 66)
    await h.retry()
    expect(h.readEvents.mock.calls).toEqual([
      [69, 70],
      [0, 1],
    ])
    expect(h.observation.projections.values.acpExecution.unsentModelSwitch).toBeUndefined()
    h.readEvents.mockClear()
    expect((await h.committed())?.input).toBe(h.input)
    expect(h.services.sessionQuery.observeSession).toHaveBeenLastCalledWith('dsh-session', {
      projectionMode: 'none',
      signal: h.abort.signal,
    })
    expect(h.readEvents.mock.calls).toEqual([
      [69, 70],
      [0, 1],
    ])
    expect(h.observation[Symbol.dispose]).toHaveBeenCalledTimes(2)
  })
  it('reuses admission for exactly the live notice, then falls back to durable proof', async () => {
    const h = fixture('standard', false, { provider: 'acp-test' })
    await h.retry()
    const id = h.agent.followup.mock.calls[0]![0].id
    const read = (stage: 'prepare' | 'request', key = id) =>
      readCommittedModelRetry(h.ctx, h.agent.session as never, 3, h.abort.signal, { id: key, stage })
    h.readEvents.mockClear().mockRejectedValue(new Error('cold history unavailable'))
    await expect(read('prepare', 'another-notice')).rejects.toThrow('cold history unavailable')
    const replacement = { ...h.agent }
    const get = vi.spyOn(h.services.agents, 'get').mockReturnValue(replacement)
    await expect(read('prepare')).rejects.toThrow('cold history unavailable')
    get.mockRestore()
    expect((await read('prepare'))?.input).toBe(h.input)
    expect((await read('request'))?.input).toBe(h.input)
    expect(h.readEvents).toHaveBeenCalledTimes(2)
    await expect(read('request')).rejects.toThrow('cold history unavailable')
  })

  it('does not reuse the in-memory input after cancellation or session withdrawal', async () => {
    const h = fixture('standard', false, { provider: 'acp-test' })
    await h.retry()
    const id = h.agent.followup.mock.calls[0]![0].id
    const read = () =>
      readCommittedModelRetry(h.ctx, h.agent.session as never, 3, h.abort.signal, { id, stage: 'prepare' })
    vi.spyOn(h.services.sessions, 'get').mockReturnValue(undefined)
    expect(await read()).toBeUndefined()
    h.abort.abort()
    await expect(read()).rejects.toThrow()
  })

  it('pages backwards only for explicit retries of uncommitted inbox entries', async () => {
    const h = fixture('standard', true, undefined, 66)
    expect(await h.committed()).toBeUndefined()
    expect(h.readEvents.mock.calls).toEqual([[69, 70]])
    h.readEvents.mockClear()
    await h.retry()
    expect(h.readEvents.mock.calls).toEqual([
      [69, 70],
      [37, 69],
      [5, 37],
      [0, 5],
    ])
    expect(h.agent.followup).toHaveBeenCalledWith(h.input)
  })
  it.each(['rpc', 'sequence', 'inherited'] as const)(
    'does not recover a committed input with a mismatched %s',
    async (mismatch) => {
      const h = fixture('standard', false, { provider: 'acp-test' })
      if (mismatch === 'rpc') h.input.source.rpcId = 'another-request'
      if (mismatch === 'sequence') h.events[0]!.seq = 1
      if (mismatch === 'inherited') h.agent.session.inheritedEventCount = h.observation.inheritedEventCount = 1
      expect(await h.committed()).toBeUndefined()
      await expect(h.retry()).rejects.toThrow()
      expect(h.agent.followup).not.toHaveBeenCalled()
      if (mismatch === 'inherited')
        expect(h.readEvents.mock.calls).toEqual([
          [3, 4],
          [3, 4],
        ])
    },
  )
  it.each(['owner', 'position', 'access', 'abort'] as const)(
    'stops before the next read when %s changes while the ticket is loading',
    async (change) => {
      const h = fixture('standard', false, { provider: 'acp-test' })
      h.readEvents.mockImplementationOnce(async (from, to) => {
        if (change === 'owner') h.services.agents.get = () => ({ ...h.agent })
        if (change === 'position') h.agent.session.seq++
        if (change === 'access') h.authorized.mockReturnValue(false)
        if (change === 'abort') h.abort.abort()
        return h.events.slice(from, to)
      })
      await expect(h.retry()).rejects.toThrow()
      expect(h.readEvents.mock.calls).toEqual([[3, 4]])
      expect(h.observation[Symbol.dispose]).toHaveBeenCalledOnce()
      expect(h.info).not.toHaveBeenCalled()
      expect(h.agent.followup).not.toHaveBeenCalled()
    },
  )
  it('rejects an internal notice when its live session detaches during the input read', async () => {
    const h = fixture('standard', false, { provider: 'acp-test' })
    h.readEvents.mockImplementation(async (from, to) => {
      if (from === 0) h.services.sessions.get = () => undefined
      return h.events.slice(from, to)
    })
    expect(await h.committed()).toBeUndefined()
    expect(h.readEvents.mock.calls).toEqual([
      [3, 4],
      [0, 1],
    ])
  })
  it.each([true, false])(
    'rechecks the original message after activating a cold session (changed=%s)',
    async (changed) => {
      const h = fixture('standard', false, { provider: 'acp-test' })
      h.services.agents.get = () => undefined
      h.services.sessions.get = () => undefined
      h.services.sessionQuery.observeSession.mockResolvedValueOnce({ ...h.observation, source: 'prepared' })
      h.services.sessionController.resolveAgent.mockImplementation(async () => {
        h.services.agents.get = () => h.agent
        h.services.sessions.get = () => h.agent.session
        if (changed) h.events[0] = { ...h.events[0]!, data: { ...h.input, content: [] } }
        return { agent: h.agent }
      })
      if (changed) await expect(h.retry()).rejects.toThrow()
      else await h.retry()
      expect(h.readEvents.mock.calls).toEqual([
        [3, 4],
        [0, 1],
        [3, 4],
        [0, 1],
      ])
      expect(h.agent.followup).toHaveBeenCalledTimes(changed ? 0 : 1)
    },
  )
  it('blocks a dispatch recorded while preparing the resend', async () => {
    const h = fixture('standard', false, { provider: 'acp-test' })
    h.sidecar.readDispatch.mockResolvedValueOnce(undefined).mockResolvedValueOnce({} as never)
    await expect(h.retry()).rejects.toThrow()
    expect(h.agent.followup).not.toHaveBeenCalled()
  })
  it.each(['dispatch', 'binding', 'request', 'sender'] as const)(
    'rejects a stale cut or request while reading the sidecar (%s)',
    async (change) => {
      const h = fixture('standard', false, { provider: 'acp-test' })
      if (change === 'dispatch')
        h.sidecar.readDispatch.mockImplementationOnce(async () => {
          h.agent.session.seq++
          return undefined
        })
      else
        h.sidecar.readLatestBinding.mockImplementationOnce(async () => {
          if (change === 'binding') h.agent.session.seq++
          if (change === 'request') h.input.source.rpcId = 'replacement'
          if (change === 'sender') h.input.source.principal = { kind: 'other' } as never
          return h.sidecar.readLatestBinding()
        })
      await expect(h.retry()).rejects.toThrow()
      expect(h.agent.followup).not.toHaveBeenCalled()
    },
  )
  it.each(['recovery read', 'dispatch read', 'unknown outcome', 'blank rebind'] as const)(
    'rejects a changed binding or recovery status immediately before enqueue (%s)',
    async (change) => {
      const h = fixture('standard', false, { provider: 'acp-test' })
      const replaceBinding = async () => {
        h.sidecar.readLatestBinding.mockResolvedValue({
          status: 'ok',
          binding: { ...h.binding, bindingEpoch: h.binding.bindingEpoch + 1 },
        })
        return undefined
      }
      if (change === 'recovery read') h.sidecar.readRecoveryState.mockImplementationOnce(replaceBinding)
      else
        h.sidecar.readDispatch.mockResolvedValueOnce(undefined).mockImplementationOnce(async () => {
          if (change === 'dispatch read') return replaceBinding()
          h.sidecar.readRecoveryState.mockResolvedValue(
            (change === 'unknown outcome'
              ? { kind: 'outcome-unknown' }
              : { kind: 'healthy', lastUserAction: 'rebind-blank' }) as never,
          )
          return undefined
        })
      await expect(h.retry()).rejects.toMatchObject({ code: 'session/agent-busy' })
      expect(h.agent.followup).not.toHaveBeenCalled()
    },
  )
  it.each([
    'confirmed',
    'already confirmed',
    'reselected',
    'superseded',
    'other target',
    'withdrawn',
    'rebound',
  ] as const)('accepts only the expected pending model confirmation (%s)', async (result) => {
    const h = fixture('standard', false, { provider: 'acp-test' })
    h.agent.model.current = () => ({ provider: 'acp-test', model: ACP_AGENT_MANAGED_MODEL_ID })
    h.confirmPending.mockImplementation(async () => {
      h.sidecar.readManagedModelIntent.mockResolvedValue({
        ...h.intent,
        confirmed: true,
        revision: result === 'already confirmed' ? 2 : result === 'superseded' ? 4 : 3,
        target: result === 'other target' ? 'C' : 'B',
      })
      if (result === 'rebound')
        h.sidecar.readLatestBinding.mockResolvedValue({
          status: 'ok',
          binding: { ...h.binding, agentSessionId: 'replacement-session' },
        })
      if (result === 'reselected') h.agent.session.seq++
      if (result === 'withdrawn') h.authorized.mockReturnValue(false)
    })
    const accepted = result === 'confirmed' || result === 'already confirmed'
    if (accepted) await h.retry()
    else await expect(h.retry()).rejects.toThrow()
    expect(h.confirmPending).toHaveBeenCalledWith('test', h.intent)
    expect(h.agent.followup).toHaveBeenCalledTimes(accepted ? 1 : 0)
  })
  it.each(['acp-adapter', 'chat'])(
    'refuses a named-model switch retry in %s, even for a switchable Agent',
    async (preset) => {
      const h = fixture(preset, true)
      await expect(h.retry()).rejects.toThrow()
      expect(h.agent.followup).not.toHaveBeenCalled()
      expect(h.confirmPending).not.toHaveBeenCalled()
    },
  )
  it('retries a named model in the original ordinary chat only for a switchable Agent', async () => {
    const unavailable = fixture('standard', false)
    await expect(unavailable.retry()).rejects.toThrow()
    expect(unavailable.agent.followup).not.toHaveBeenCalled()
    const ordinary = fixture('standard', true)
    await ordinary.retry()
    expect(ordinary.agent.followup).toHaveBeenCalledWith(ordinary.input)
  })
  it.each(['standard', 'cordis', 'ptc', 'minimal', 'chat'])(
    'retries the undispatched first input after correcting an Agent setting in %s',
    async (preset) => {
      const h = fixture(preset, false, { provider: 'acp-test', useDefault: preset === 'standard' })
      await h.retry()
      expect(h.sidecar.readDispatch).toHaveBeenCalledWith('dsh-session', 'unsent-input')
      expect(h.agent.followup).toHaveBeenCalledWith(
        expect.objectContaining({
          source: expect.objectContaining({ failureSeq: 3 }),
          content: [],
        }),
      )
      await expect(h.retry()).rejects.toThrow()
      expect(h.agent.followup).toHaveBeenCalledTimes(1)
    },
  )
  it.each([
    ['standard', { provider: 'acp-other' }],
    ['ptc', { provider: 'acp-other', useDefault: true }],
    ['cordis', { provider: 'acp-test', ordinal: 1 }],
    ['chat', { provider: 'acp-test', ordinal: 1 }],
    ['custom', { provider: 'acp-test' }],
    ['acp-adapter', { provider: 'acp-test', useDefault: true }],
  ] as const)('refuses a first-turn ticket outside its original binding (%s, %j)', async (preset, draft) => {
    const h = fixture(preset, false, draft)
    await expect(h.retry()).rejects.toThrow()
    expect(h.agent.followup).not.toHaveBeenCalled()
  })
  it('reuses exactly the accepted request and its ordered durable blocks once for competing clicks', async () => {
    const h = fixture()
    const results = await Promise.allSettled([h.retry(), h.retry()])
    expect(results.map((x) => x.status).sort()).toEqual(['fulfilled', 'rejected'])
    expect(h.agent.followup).toHaveBeenCalledTimes(1)
    expect(h.agent.followup).toHaveBeenCalledWith(h.input)
    expect(h.info).toHaveBeenCalledWith('acp-test', 'B')
    await expect(h.retry()).rejects.toThrow()
    expect(h.agent.followup).toHaveBeenCalledTimes(1)
  })
  it('never inherits a retry from a fork or accepts a different sequence', async () => {
    const h = fixture()
    expect(h.fold(h.events.length).unsentModelSwitch).toBeUndefined()
    await expect(h.retry(1)).rejects.toThrow()
    h.observation.inheritedEventCount = 4
    await expect(h.retry()).rejects.toThrow()
    expect(h.agent.followup).not.toHaveBeenCalled()
  })
  it('checks the original request principal and rechecks access immediately before delivery', async () => {
    const h = fixture()
    await expect(
      retryModelSwitchInput(
        h.ctx,
        h.sidecar as unknown as AcpSidecar,
        'dsh-session',
        3,
        undefined,
        h.authorized,
        new AbortController().signal,
      ),
    ).rejects.toThrow()
    h.authorized.mockReturnValueOnce(true).mockReturnValueOnce(false)
    await expect(h.retry()).rejects.toThrow()
    expect(h.agent.followup).not.toHaveBeenCalled()
  })
  it('keeps the ticket when the new model rejects images or the bound Agent has changed', async () => {
    const h = fixture()
    h.info.mockResolvedValueOnce({ inputModalities: ['text'] })
    await expect(h.retry()).rejects.toMatchObject({ code: 'session/attachment-invalid' })
    h.sidecar.readLatestBinding.mockImplementationOnce(async () => ({
      status: 'ok',
      binding: { ...(await h.sidecar.readLatestBinding()).binding, agentSessionId: 'replacement' },
    }))
    await expect(h.retry()).rejects.toThrow()
    expect(h.agent.followup).not.toHaveBeenCalled()
    await h.retry()
    expect(h.agent.followup).toHaveBeenCalledTimes(1)
  })
})
