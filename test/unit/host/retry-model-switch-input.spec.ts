import type { Context } from '@deepseek-ai/cordis'
import { describe, it, expect, vi } from 'vitest'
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
  preset = 'acp-adapter',
  switchable = false,
  draft?: { readonly provider: string; readonly ordinal?: number; readonly useDefault?: boolean },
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
    ...(draft && { committed: { inputSeq: 0, dispatchKey: 'unsent-input' } }),
  }
  const events = [
    draft ? { type: 'user/message', data: input } : { type: 'agent/inbox/spliced', data: { inserted: [input] } },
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
  const observation = {
    header: {},
    inheritedEventCount: 0,
    events,
    get projections() {
      return { values: { acpExecution: view() } }
    },
    [Symbol.dispose]() {},
  }
  const session = { header: {} }
  const agent = {
    ctx: {},
    session,
    model: { current: () => (draft?.useDefault ? undefined : { provider: 'acp-test', model: 'B' }) },
    inbox: { nextTurn: [], nextStep: [] },
    runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal),
    followup: vi.fn(() => {
      facts = applySessionFact(facts, { type: 'agent/inbox/spliced', data: { inserted: [input] }, seq: 6 })
    }),
  }
  const info = vi.fn(async () => ({ inputModalities: ['text', 'image'] }))
  const services = {
    agents: { get: () => agent },
    agentDefaultModel: { currentSelection: () => ({ provider: 'acp-test', model: 'B' }) },
    sessions: { get: () => session },
    agentPresets: { composedPreset: () => preset, presetForSession: () => preset },
    acpSessionFacts: { read: () => facts },
    sessionQuery: { observeSession: async () => observation },
  }
  const ctx = {
    get: (key: keyof typeof services) => services[key],
    llm: { resolveModelInfo: info },
  } as unknown as Context
  const sidecar = {
    readDispatch: vi.fn(async () => undefined),
    readLatestBinding: vi.fn(async () => ({ status: 'ok', binding })),
    readRecoveryState: vi.fn(async () => undefined),
  }
  const authorized = vi.fn(() => true)
  const retry = (seq = 3, principal: typeof source.principal | undefined = source.principal) =>
    retryModelSwitchInput(
      ctx,
      sidecar as unknown as AcpSidecar,
      'dsh-session',
      seq,
      principal,
      authorized,
      new AbortController().signal,
      undefined,
      () => switchable,
    )
  return { retry, input, agent, fold, observation, sidecar, authorized, info, ctx }
}

describe('explicit retry of an unsent ACP input', () => {
  it('retries a named model in the original ordinary chat only for a switchable Agent', async () => {
    const unavailable = fixture('standard')
    await expect(unavailable.retry()).rejects.toThrow()
    expect(unavailable.agent.followup).not.toHaveBeenCalled()
    const ordinary = fixture('standard', true)
    await ordinary.retry()
    expect(ordinary.agent.followup).toHaveBeenCalledWith(ordinary.input)
  })
  it.each(['standard', 'cordis', 'ptc', 'minimal'])(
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
    ['custom', { provider: 'acp-test' }],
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
    expect(h.fold(h.observation.events.length).unsentModelSwitch).toBeUndefined()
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
