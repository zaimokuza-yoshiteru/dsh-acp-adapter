import { liveProjectionSnapshot } from '../../support/projections.ts'
import { drain, seam } from '../../support/profile-adapter.ts'
import { firstTurnOptionsRecord, type FirstTurnOptions } from '../../../src/domain/session/first-turn-options.ts'
import type { SessionEventLike, SessionLike } from '../../../src/domain/session/session-facts.ts'
import { withSessionFacts } from '../../support/session-facts.ts'
import { describe, expect, it } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { AcpHostContinuity } from '../../../src/host/composition/host-continuity.ts'
import {
  HarnessError,
  LlmError,
  ReasoningEffortId,
  createUserMessage,
  markAgentLoopRequest,
} from '@deepseek-ai/dsh-llm'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import { ProviderRequestId } from '@deepseek-ai/dsh-llm'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import type { AcpAgentConfig } from '../../../src/domain/session/agent-config.ts'
import type { AcpProfileRuntime } from '../../../src/host/composition/profile-adapter.ts'
import { unsentModelSwitchRecord } from '../../../src/domain/session/unsent-model-switch.ts'
import { managedModelRetryNotice } from '../../../src/host/composition/managed-model-resend.ts'
import type { AcpBindingRecord, AcpSidecar } from '../../../src/persistence/sidecar.ts'
import { modeIntentBindingKey } from '../../../src/persistence/sidecar.ts'
import type { DispatchLedgerStore, DispatchRecord } from '../../../src/runtime/session/dispatch-ledger.ts'
import { ACP_CURRENT_CONFIG_MODEL_ID, acpDeclaredModelRoute } from '../../../src/contract/model-selection.ts'

const profile: AcpAgentConfig = { name: 'Test', command: 'agent', args: ['acp'], env: {} }
const message = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
const request = (id: string, extra: Partial<GenerateOptions> = {}): GenerateOptions =>
  markAgentLoopRequest({
    provider: 'acp-test',
    model: 'target-model',
    sessionId: id as never,
    messages: [message],
    ...extra,
  })

class Ledger implements DispatchLedgerStore {
  records: DispatchRecord[] = []
  async begin(record: DispatchRecord): Promise<void> {
    this.records = [record]
  }
  async settle(_sessionId: string, key: string): Promise<void> {
    this.records = this.records.map((record) => (record.key === key ? { ...record, state: 'settled' } : record))
  }
  async read(_sessionId: string, key: string): Promise<DispatchRecord | undefined> {
    return this.records.find((record) => record.key === key)
  }
}

const sidecar = {
  append: async () => undefined,
  readLatestBinding: async () => undefined,
  readModeIntent: async () => undefined,
  readRecoveryState: async () => undefined,
  writeRecoveryState: async () => undefined,
  writeOptionSnapshot: async () => undefined,
} as unknown as AcpSidecar

const session = () =>
  withSessionFacts({
    header: { cwd: '/workspace' },
    inheritedEventCount: 0,
    snapshotEvents: () => [
      { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
      { type: 'user/message', seq: 2, data: message },
    ],
  })

function runtimeFor(
  calls: Array<[string, string | boolean]>,
  configOptions: AcpProfileRuntime['configOptions'],
  promptCount: { value: number },
  behavior: { throwOnSet?: boolean; confirm?: boolean; reasoningAfterModel?: string[]; failRollback?: boolean } = {},
): AcpProfileRuntime {
  let currentOptions = configOptions
  const runtime: AcpProfileRuntime = {
    acpSessionId: 'agent-session',
    get configOptions() {
      return currentOptions
    },
    initialize: async () => undefined,
    start: async () => undefined,
    setConfigOption: async (id, value, signal) => {
      signal?.throwIfAborted()
      if (behavior.throwOnSet || (behavior.failRollback && id === 'model' && value === 'old-model'))
        throw new Error('set_config_option failed')
      calls.push([id, value])
      if (behavior.confirm === false) return
      currentOptions = currentOptions?.map((option) => {
        if (option.id !== id) return option
        return option.type === 'select'
          ? { ...option, currentValue: String(value) }
          : { ...option, currentValue: Boolean(value) }
      })
      if (id === 'model' && behavior.reasoningAfterModel !== undefined) {
        currentOptions = currentOptions?.map((option) =>
          option.id !== 'thinking' || option.type !== 'select'
            ? option
            : {
                ...option,
                currentValue: behavior.reasoningAfterModel![0]!,
                options: behavior.reasoningAfterModel!.map((item) => ({ value: item, name: item })),
              },
        )
      }
    },
    prompt: async () => {
      promptCount.value += 1
      return { stopReason: 'end_turn' } as never
    },
    close: async () => undefined,
  }
  return runtime
}

function options(): NonNullable<AcpProfileRuntime['configOptions']> {
  return [
    {
      id: 'model',
      name: 'Model',
      type: 'select',
      category: 'model',
      currentValue: 'old-model',
      options: [
        { value: 'old-model', name: 'Old' },
        { value: 'target-model', name: 'Target' },
      ],
    },
    {
      id: 'thinking',
      name: 'Thinking',
      type: 'select',
      category: 'thought_level',
      currentValue: 'low',
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

describe('ACP M6a session configuration convergence', () => {
  it.each([
    'profile',
    'inherit',
    'cross-provider',
    'different-agent',
    'parent-unselected',
    'child-override',
    'missing',
    'wrong-ack',
    'owner-change',
    'repeat',
    'off',
  ] as const)('checks a delegated permission mode before the member session/prompt (%s)', async (scenario) => {
    const childHeader = { cwd: '/workspace', origin: 'subagent', parentSession: 'parent' }
    let parentProvider = 'acp-test'
    const agent = (id: string, header: typeof childHeader | { cwd: string }) => ({
      id,
      session: { header, requestHeader: () => ({ config: { provider: 'acp-test' } }), isOwnSeq: () => true },
      model: { current: () => ({ provider: id === 'parent' ? parentProvider : 'acp-test' }) },
    })
    const parent = agent('parent', { cwd: '/workspace' })
    const child = agent('child', childHeader)
    let liveChild = child
    const history: SessionEventLike[] = [
      { type: 'step/start', seq: 1, data: { turn: 1, step: 0 } },
      { type: 'user/message', seq: 2, data: message },
    ]
    const hostSession = (owner: typeof parent) =>
      withSessionFacts({
        identity: owner.session,
        header: owner.session.header,
        inheritedEventCount: 0,
        snapshotEvents: () => history,
      })
    const host = { child: hostSession(child), parent: hostSession(parent) }
    let configuredMode = scenario === 'missing' ? 'undocumented' : 'plan'
    const services = {
      agents: { get: (id: string) => (id === 'child' ? liveChild : parent) },
      subagents: { rootOf: () => parent },
      sessionProjections: {
        getProjections: () =>
          liveProjectionSnapshot({ acpExecution: { externalSubagent: false }, subagent: { seq: 0 } }),
      },
      acpDelegationPolicy: {
        modeFor: () => ({
          followParent: [
            'inherit',
            'cross-provider',
            'different-agent',
            'parent-unselected',
            'child-override',
          ].includes(scenario),
          ...(scenario !== 'off' && { modeId: configuredMode }),
        }),
      },
    }
    const ctx = { get: (key: keyof typeof services) => services[key] } as unknown as Context
    const continuity = new AcpHostContinuity()
    const ledger = new Ledger()
    const bindings = new Map<string, AcpBindingRecord>()
    const store = {
      ...sidecar,
      append: async (...[id, entry]: Parameters<AcpSidecar['append']>) => {
        if (entry.kind === 'binding') bindings.set(id, { ...entry.data, time: 1 })
      },
      readLatestBinding: async (id: string) => {
        const binding = bindings.get(id)
        return binding && { status: 'ok' as const, binding }
      },
      readModeIntent: async (id: string) => {
        const binding = bindings.get(id)
        return scenario === 'child-override' && id === 'child' && binding
          ? { modeId: 'ask', bindingKey: modeIntentBindingKey(binding) }
          : undefined
      },
      clearModeIntent: async () => {},
      readDispatch: async (id: string, key: string) => ledger.read(id, key),
      hasUncertainDispatch: async (id: string) =>
        ledger.records.some((record) => record.dshSessionId === id && record.state === 'dispatch-uncertain'),
      clearDispatch: async (_id: string, key?: string) => {
        ledger.records = ledger.records.filter((record) => record.key !== key)
      },
    }
    const mode = {
      type: 'select' as const,
      category: 'mode',
      id: 'work-style',
      name: 'Workflow',
      currentValue: 'ask',
      options: ['ask', 'plan', 'review'].map((value) => ({ value, name: value })),
    }
    const childWrites: Array<[string, string | boolean]> = []
    const sent = { value: 0 }
    const parentRuntime = runtimeFor([], [mode], { value: 0 })
    const childRuntime = runtimeFor(childWrites, [...options(), mode], sent, { confirm: scenario !== 'wrong-ack' })
    for (const [id, runtime] of [
      ['parent', parentRuntime],
      ['child', childRuntime],
    ] as const) {
      Object.assign(runtime, {
        acpSessionId: id + '-acp',
        agentInfo: { name: id === 'child' && scenario === 'different-agent' ? 'Other' : 'Demo', version: '1' },
        liveAgentCapabilities: {},
      })
    }
    const prompt = childRuntime.prompt.bind(childRuntime)
    childRuntime.prompt = async (...args) => {
      if (scenario === 'owner-change') liveChild = { ...child }
      args[6]?.beforeDispatch?.()
      return prompt(...args)
    }
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      (id) => host[id as keyof typeof host],
      ledger,
      undefined,
      (opts) => (opts.diagnosticDshSessionId === 'parent' ? parentRuntime : childRuntime),
      store,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      ctx,
      continuity,
    )
    try {
      if (services.acpDelegationPolicy.modeFor().followParent) {
        await drain(adapter.stream(request('parent', { model: ACP_CURRENT_CONFIG_MODEL_ID })))
        if (scenario === 'parent-unselected') await parentRuntime.setConfigOption!(mode.id, 'review')
        else await adapter.setAgentSessionOption('parent', { kind: 'config', id: mode.id, value: 'review' })
        if (scenario === 'cross-provider') parentProvider = 'acp-other'
      }
      const running = drain(adapter.stream(request('child', { model: ACP_CURRENT_CONFIG_MODEL_ID })))
      if (['missing', 'wrong-ack', 'owner-change'].includes(scenario)) {
        await expect(running).rejects.toMatchObject({
          code:
            scenario === 'missing'
              ? 'ACP_CONFIG_UNSUPPORTED'
              : scenario === 'wrong-ack'
                ? 'ACP_CONFIG_SYNC_FAILED'
                : 'ACP_PROMPT_NOT_DISPATCHED',
        })
        expect(sent.value).toBe(0)
      } else {
        await running
        expect(sent.value).toBe(1)
        expect(childWrites).toEqual(
          ['off', 'child-override'].includes(scenario) ? [] : [[mode.id, scenario === 'inherit' ? 'review' : 'plan']],
        )
        expect(childRuntime.configOptions?.find((o) => o.id === 'model')?.currentValue).toBe('old-model')
        if (scenario === 'repeat') {
          expect(bindings.get('child')?.committedPromptOrdinal).toBe(1)
          configuredMode = 'removed-mode'
          childRuntime.restore = async () => 'reused'
          const next = createUserMessage({
            source: { kind: 'user' },
            content: [{ type: 'text', text: 'another task' }],
          })
          history.push(
            { type: 'turn/end', seq: 3, data: { reason: { kind: 'completed' } } },
            { type: 'turn/start', seq: 4, data: { turn: 2 } },
            { type: 'step/start', seq: 5, data: { turn: 2, step: 0 } },
            { type: 'user/message', seq: 6, data: next },
          )
          await drain(adapter.stream(request('child', { model: ACP_CURRENT_CONFIG_MODEL_ID, messages: [next] })))
          expect(sent.value).toBe(2)
          expect(childWrites).toEqual([[mode.id, 'plan']])
        }
      }
    } finally {
      await adapter.close()
      await continuity.close()
    }
  })
  it.each([
    { id: 'kimi', config: profile },
    { id: 'saved-agent', config: { ...profile, runtime: 'kimi' as const } },
  ])('keeps a retired configuration unavailable before creating a runtime ($id)', async ({ id, config }) => {
    let created = false
    const ledger = new Ledger()
    const live = session()
    const adapter = new AcpProfileAdapter(
      id,
      () => config,
      seam(),
      () => live,
      ledger,
      undefined,
      () => {
        created = true
        throw new Error('retired runtime must never be created')
      },
      sidecar,
    )
    try {
      await expect(drain(adapter.stream(request('retired-session', { provider: `acp-${id}` })))).rejects.toMatchObject({
        code: 'ACP_AGENT_RETIRED',
      })
      expect(created).toBe(false)
      expect(ledger.records).toEqual([])
    } finally {
      await adapter.close()
    }
  })

  it.each([undefined, []].map((initial) => ({ initial })))(
    'starts an Agent without model options using its current configuration ($initial)',
    async ({ initial }) => {
      const calls: Array<[string, string | boolean]> = []
      const promptCount = { value: 0 }
      const ledger = new Ledger()
      const live = session()
      const adapter = new AcpProfileAdapter(
        'test',
        () => profile,
        seam(),
        () => live,
        ledger,
        undefined,
        () => runtimeFor(calls, initial, promptCount),
        sidecar,
      )
      await drain(adapter.stream(request('session-default', { model: ACP_CURRENT_CONFIG_MODEL_ID })))
      expect(promptCount.value).toBe(1)
      expect(calls).toEqual([])
      expect(ledger.records[0]).toMatchObject({ model: ACP_CURRENT_CONFIG_MODEL_ID, state: 'settled' })
    },
  )

  it.each([undefined, 'vendor-choice'])(
    'keeps an uncategorized or unknown-category model id editable (%s)',
    async (category) => {
      const calls: Array<[string, string | boolean]> = []
      const promptCount = { value: 0 }
      const initial = [
        {
          id: 'model',
          name: 'Vendor choice',
          type: 'select' as const,
          ...(category === undefined ? {} : { category }),
          currentValue: 'one',
          options: [
            { value: 'one', name: 'One' },
            { value: 'two', name: 'Two' },
          ],
        },
      ]
      const live = session()
      const adapter = new AcpProfileAdapter(
        'test',
        () => profile,
        seam(),
        () => live,
        new Ledger(),
        undefined,
        () => runtimeFor(calls, initial, promptCount),
        sidecar,
      )
      await drain(adapter.stream(request('session-generic-option', { model: ACP_CURRENT_CONFIG_MODEL_ID })))
      expect(calls).toEqual([])
      await adapter.setAgentSessionOption('session-generic-option', { kind: 'config', id: 'model', value: 'two' })
      expect(calls).toEqual([['model', 'two']])
      expect(promptCount.value).toBe(1)
    },
  )

  it('decodes a declared model in the reserved namespace before calling the Agent', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const initial = options().map((option) =>
      option.id !== 'model' || option.type !== 'select'
        ? option
        : {
            ...option,
            options: [
              ...option.options.flatMap((entry) => ('options' in entry ? entry.options : [entry])),
              { value: ACP_CURRENT_CONFIG_MODEL_ID, name: 'Actual model' },
            ],
          },
    )
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      new Ledger(),
      undefined,
      () => runtimeFor(calls, initial, promptCount),
      sidecar,
    )
    await drain(
      adapter.stream(request('session-reserved-model', { model: acpDeclaredModelRoute(ACP_CURRENT_CONFIG_MODEL_ID) })),
    )
    expect(calls).toEqual([['model', ACP_CURRENT_CONFIG_MODEL_ID]])
    expect(promptCount.value).toBe(1)
  })

  it('does not silently turn an unavailable explicit model request into the default route', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const ledger = new Ledger()
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      ledger,
      undefined,
      () => runtimeFor(calls, undefined, promptCount),
      sidecar,
    )
    await expect(drain(adapter.stream(request('session-missing-explicit-model')))).rejects.toMatchObject({
      code: 'ACP_CONFIG_UNSUPPORTED',
    })
    expect(promptCount.value).toBe(0)
    expect(calls).toEqual([])
    expect(ledger.records).toEqual([])
  })

  it('exposes Agent-owned controls and context usage without duplicating model controls', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const initial = [
      ...options(),
      { id: 'auto_compact', name: 'Auto compact', type: 'boolean' as const, category: 'behavior', currentValue: true },
    ]
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      new Ledger(),
      undefined,
      () => {
        const runtime = runtimeFor(calls, initial, promptCount)
        Object.assign(runtime, {
          modes: {
            currentModeId: 'code',
            availableModes: [
              { id: 'code', name: 'Code' },
              { id: 'plan', name: 'Plan' },
            ],
          },
          contextUsage: { used: 25, size: 100, cost: { amount: 0.2, currency: 'USD' } },
          isBusy: false,
        })
        return runtime
      },
      sidecar,
    )
    await drain(adapter.stream(request('session-controls')))
    const snapshot = await adapter.agentSessionSnapshot('session-controls')
    expect(snapshot.freshness).toBe('live')
    expect(snapshot.contextUsage).toMatchObject({
      used: 25,
      size: 100,
      percent: 25,
      cost: { amount: 0.2, currency: 'USD' },
    })
    expect(snapshot.modes?.map((mode) => mode.id)).toEqual(['code', 'plan'])
    expect(snapshot.configOptions?.some((option) => option.id === 'model')).toBe(true)
    expect(snapshot.configOptions?.some((option) => option.id === 'auto_compact')).toBe(true)
    const changed = await adapter.setAgentSessionOption('session-controls', {
      kind: 'config',
      id: 'auto_compact',
      value: false,
    })
    expect(changed.configOptions?.find((option) => option.id === 'auto_compact')?.currentValue).toBe(false)
    expect(calls).not.toContainEqual(['model', false])
  })

  it.each([
    'confirm',
    'peer-cancelled',
    'withdraw',
    'stale-click',
    'wrong-ack',
    'drift',
    'lost-peer',
    'replaced-peer',
    'missing-session',
    'outdated-binding',
    'no-sidecar',
    'preset-changed',
  ] as const)('gates the first ACP prompt on the settings of its real session (%s)', async (outcome) => {
    const events: SessionEventLike[] = []
    let supportsPreselection = false
    const hostMessage = createUserMessage({
      content: message.content,
      source: { kind: 'user', rpcId: 'first-request' as never },
    })
    let unsent: Parameters<NonNullable<SessionLike['recordUndispatchedModelInput']>>[0] | undefined
    const input = withSessionFacts({
      header: { cwd: '/workspace' },
      inheritedEventCount: 0,
      firstTurnAcpRoute: (provider: string) => supportsPreselection && provider === 'acp-test',
      snapshotEvents: () => events,
      recordUndispatchedModelInput: (
        ticket: Parameters<NonNullable<SessionLike['recordUndispatchedModelInput']>>[0],
      ) => {
        unsent = ticket
        events.push({ seq: events.length, type: unsentModelSwitchRecord, ignorable: true, data: ticket })
      },
      readCommittedModelRetry: async () => unsent && { ticket: unsent, input: hostMessage },
      writeFirstTurnOptions: (data: FirstTurnOptions) =>
        events.push({ seq: events.length, type: firstTurnOptionsRecord, ignorable: true, data }),
    })
    const mode = {
      type: 'select' as const,
      id: 'workflow',
      category: 'mode',
      name: 'Work mode',
      currentValue: 'ask',
      options: [
        { value: 'ask', name: 'Ask' },
        { value: 'plan', name: 'Plan' },
      ],
    }
    const active = ['withdraw', 'stale-click'].includes(outcome) ? { ...mode, options: mode.options.slice(0, 1) } : mode
    let discovered = mode
    const calls: Array<[string, string | boolean]> = []
    const prompted = { value: 0 }
    const runtime = runtimeFor(calls, [active], prompted, { confirm: outcome !== 'wrong-ack' })
    if (outcome === 'missing-session') Object.assign(runtime, { acpSessionId: undefined })
    const original = runtime.prompt.bind(runtime)
    runtime.prompt = async (...args) => {
      if (outcome === 'drift') await runtime.setConfigOption!('workflow', 'ask')
      if (outcome === 'lost-peer' || outcome === 'replaced-peer')
        Object.assign(runtime, { acpSessionId: outcome === 'lost-peer' ? undefined : 'another-session' })
      args[6]?.beforeDispatch?.()
      const reply = await original(...args)
      return outcome === 'peer-cancelled' ? { stopReason: 'cancelled' } : reply
    }
    const ledger = new Ledger()
    let binding: AcpBindingRecord | undefined
    const store = {
      ...sidecar,
      append: async (...[, entry]: Parameters<AcpSidecar['append']>) => {
        if (entry.kind === 'binding') binding = { ...entry.data, time: 1 }
      },
      readLatestBinding: async () =>
        outcome === 'outdated-binding'
          ? { status: 'outdated' as const }
          : binding && { status: 'ok' as const, binding },
      readDispatch: (_id: unknown, key: string) => ledger.read('first', key),
      clearDispatch: async (_id: unknown, key?: string) => {
        ledger.records = ledger.records.filter((record) => record.key !== key)
      },
    }
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => input,
      ledger,
      () => ({
        listModels: async () => [],
        probeSnapshot: () => ({
          key: 'test',
          at: 1,
          result: {
            kind: 'ok',
            models: [],
            configOptions: [discovered],
            authMethods: [],
            agentInfo: null,
            agentCapabilities: {},
            cleanup: { close: 'done', delete: 'done' },
            capabilityHash: 'test',
            protocolVersion: 1,
          },
        }),
      }),
      () => runtime,
      outcome === 'no-sidecar' ? undefined : store,
    )
    const choice = { kind: 'config' as const, id: 'workflow', value: 'plan' }
    expect(adapter.firstTurnControls('first')).toBeUndefined()
    expect(() => adapter.setFirstTurnOption('first', choice, () => true, 0)).toThrow()
    supportsPreselection = true
    expect(() => adapter.setFirstTurnOption('first', choice, () => false, 0)).toThrow()
    if (outcome === 'stale-click') {
      discovered = active
      expect(() => adapter.setFirstTurnOption('first', choice, () => true, 0)).toThrow()
    } else {
      expect(adapter.setFirstTurnOption('first', choice, () => true, 0)).toMatchObject({
        preselection: true,
        preselected: [choice],
      })
    }
    if (outcome === 'confirm') {
      const revision = input.facts.preselectionRevision!
      const cleared = adapter.setFirstTurnOption('first', null, () => true, revision)
      expect(cleared.preselectionRevision).toBeGreaterThan(revision)
      expect(cleared.preselected).toBeUndefined()
      const beforeLateWrites = events.length
      expect(() => adapter.setFirstTurnOption('first', choice, () => true, 0)).toThrow()
      expect(() => adapter.setFirstTurnOption('first', null, () => true, revision)).toThrow()
      let checks = 0
      expect(() =>
        adapter.setFirstTurnOption('first', choice, () => ++checks === 1, cleared.preselectionRevision),
      ).toThrow()
      expect(events).toHaveLength(beforeLateWrites)
      expect(input.facts.firstTurnOptions?.choices).toEqual([])
      adapter.setFirstTurnOption('first', choice, () => true, cleared.preselectionRevision)
    }
    if (outcome === 'preset-changed') supportsPreselection = false
    expect(calls).toEqual([])
    events.push(
      { type: 'turn/start', seq: events.length, data: { turn: 1 } },
      { type: 'step/start', seq: events.length + 1, data: { turn: 1, step: 1 } },
      { type: 'user/message', seq: events.length + 2, data: hostMessage },
    )
    const actual = drain(
      adapter.stream(request('first', { model: ACP_CURRENT_CONFIG_MODEL_ID, messages: [hostMessage] })),
    )
    if (outcome === 'confirm' || outcome === 'peer-cancelled') {
      await actual
      expect(calls).toEqual([['workflow', 'plan']])
      expect(prompted.value).toBe(1)
      expect(input.facts.firstTurnOptions).toBeUndefined()
      if (outcome === 'peer-cancelled') {
        events.push({ type: 'turn/end', seq: events.length, data: { reason: { kind: 'cancelled' } } })
        await adapter.disposeSession({ id: 'first', identity: input })
        expect(adapter.firstTurnControls('first')).toBeUndefined()
        expect(() =>
          adapter.setFirstTurnOption('first', choice, () => true, input.facts.preselectionRevision),
        ).toThrow()
      }
    } else {
      await expect(actual).rejects.toMatchObject({
        code: {
          withdraw: 'ACP_CONFIG_UNSUPPORTED',
          'stale-click': 'ACP_CONFIG_UNSUPPORTED',
          'wrong-ack': 'ACP_CONFIG_SYNC_FAILED',
          drift: 'ACP_PROMPT_NOT_DISPATCHED',
          'lost-peer': 'ACP_PROMPT_NOT_DISPATCHED',
          'replaced-peer': 'ACP_PROMPT_NOT_DISPATCHED',
          'missing-session': 'ACP_SESSION_UNAVAILABLE',
          'no-sidecar': 'ACP_BINDING_UNAVAILABLE',
          'outdated-binding': 'ACP_RECONCILIATION_REQUIRED',
          'preset-changed': 'ACP_CONFIG_UNSUPPORTED',
        }[outcome],
      })
      expect(prompted.value).toBe(0)
      expect(ledger.records).toEqual([])
      expect(input.facts.firstTurnOptions?.choices).toEqual([choice])
      events.push({ type: 'turn/end', seq: events.length, data: { reason: { kind: 'failed' } } })
      supportsPreselection = true
      const revision = input.facts.preselectionRevision
      expect(revision).toBeGreaterThan(0)
      expect(() => adapter.setFirstTurnOption('first', null, () => true, 0)).toThrow()
      expect(input.facts.firstTurnOptions?.choices).toEqual([choice])
      adapter.setFirstTurnOption('first', null, () => true, revision)
      expect(input.facts.preselectionRevision).toBeGreaterThan(revision!)
      expect(() => adapter.setFirstTurnOption('first', choice, () => true, revision)).toThrow()
      expect(input.facts.firstTurnOptions?.choices).toEqual([])
      expect(adapter.firstTurnControls('first')).toMatchObject({
        preselection: true,
        preselectionRevision: input.facts.preselectionRevision,
      })
      expect(adapter.firstTurnControls('first')?.preselected).toBeUndefined()
      if (outcome === 'withdraw') {
        expect(unsent?.committed).toMatchObject({ inputSeq: 3 })
        const notice = managedModelRetryNotice(input.facts.unsentModelSwitch!.failureSeq)
        runtime.restore = async () => 'reused'
        events.push(
          { type: 'turn/start', seq: events.length, data: { turn: 2 } },
          { type: 'step/start', seq: events.length + 1, data: { turn: 2, step: 1 } },
          { type: 'user/message', seq: events.length + 2, data: notice },
        )
        // A notice itself has no principal. Older tickets can still name a LiveShare viewer's input.
        const read = input.readCommittedModelRetry
        input.readCommittedModelRetry = async () =>
          unsent && {
            ticket: unsent,
            input: { ...hostMessage, source: { ...hostMessage.source, principal: { kind: 'share-viewer' } } as never },
          }
        await expect(
          drain(adapter.stream(request('first', { model: ACP_CURRENT_CONFIG_MODEL_ID, messages: [notice] }))),
        ).rejects.toMatchObject({ code: 'ACP_LIVESHARE_VIEWER_UNSUPPORTED' })
        expect(prompted.value).toBe(0)
        expect(ledger.records).toEqual([])
        input.readCommittedModelRetry = read
        await drain(adapter.stream(request('first', { model: ACP_CURRENT_CONFIG_MODEL_ID, messages: [notice] })))
        expect(prompted.value).toBe(1)
        expect(ledger.records).toHaveLength(1)
        await expect(
          drain(adapter.stream(request('first', { model: ACP_CURRENT_CONFIG_MODEL_ID, messages: [notice] }))),
        ).rejects.toMatchObject({ code: 'ACP_MODEL_SWITCH_UNAVAILABLE' })
        expect(prompted.value).toBe(1)
        expect(events.filter((event) => event.type === 'user/message' && event.data === hostMessage)).toHaveLength(1)
      }
    }
    await adapter.close()
  })

  it('converges model and reasoning before prompt', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      new Ledger(),
      undefined,
      () => runtimeFor(calls, options(), promptCount),
      sidecar,
    )
    await drain(adapter.stream(request('session-a', { reasoningEffort: ReasoningEffortId('high') })))
    expect(calls).toEqual([
      ['model', 'target-model'],
      ['thinking', 'high'],
    ])
    expect(promptCount.value).toBe(1)
  })

  it('does not issue RPC for already selected values', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const initial = options().map((option) =>
      option.type !== 'select' ? option : { ...option, currentValue: option.id === 'model' ? 'target-model' : 'high' },
    )
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      new Ledger(),
      undefined,
      () => runtimeFor(calls, initial, promptCount),
      sidecar,
    )
    await drain(adapter.stream(request('session-b', { reasoningEffort: ReasoningEffortId('high') })))
    expect(calls).toEqual([])
    expect(promptCount.value).toBe(1)
  })

  it('keeps the first message unsent when the named model changes after confirmation', async () => {
    const runtime = runtimeFor([], options(), { value: 0 })
    const send = runtime.prompt.bind(runtime)
    let sent = false
    runtime.prompt = async (...args) => {
      await runtime.setConfigOption!('model', 'old-model')
      args[6]?.beforeDispatch?.()
      sent = true
      return send(...args)
    }
    const live = session()
    const ledger = new Ledger()
    const store = {
      ...sidecar,
      clearDispatch: async (_session: unknown, key?: string) => {
        ledger.records = ledger.records.filter((record) => record.key !== key)
      },
    }
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      ledger,
      undefined,
      () => runtime,
      store,
    )
    await expect(drain(adapter.stream(request('named-drift')))).rejects.toMatchObject({
      code: 'ACP_PROMPT_NOT_DISPATCHED',
    })
    expect(sent).toBe(false)
    expect(ledger.records).toEqual([])
    await adapter.close()
  })

  it('accepts Agent-confirmed legacy values that are no longer selectable after restore', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const initial = options().map((option) =>
      option.type !== 'select'
        ? option
        : option.id === 'model'
          ? { ...option, currentValue: 'target-model', options: [{ value: 'old-model', name: 'Old' }] }
          : { ...option, currentValue: 'high', options: [{ value: 'low', name: 'Low' }] },
    )
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      new Ledger(),
      undefined,
      () => runtimeFor(calls, initial, promptCount),
      sidecar,
    )
    await drain(adapter.stream(request('session-legacy-current', { reasoningEffort: ReasoningEffortId('high') })))
    expect(calls).toEqual([])
    expect(promptCount.value).toBe(1)
  })

  it('rejects a requested reasoning value absent from the live choices', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const resumed = options().map((option) =>
      option.type !== 'select'
        ? option
        : option.id === 'model'
          ? { ...option, currentValue: 'target-model' }
          : { ...option, currentValue: 'on', options: [{ value: 'on', name: 'Thinking On' }] },
    )
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      new Ledger(),
      undefined,
      () => runtimeFor(calls, resumed, promptCount),
      sidecar,
    )
    await expect(
      drain(adapter.stream(request('session-generic-resume', { reasoningEffort: ReasoningEffortId('high') }))),
    ).rejects.toMatchObject({ code: 'ACP_CONFIG_UNSUPPORTED' })
    expect(calls).toEqual([])
    expect(promptCount.value).toBe(0)
  })

  it('fails closed before WAL and prompt for an unavailable target', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const ledger = new Ledger()
    const initial = options().map((option) =>
      option.id === 'model' && option.type === 'select' ? { ...option, currentValue: 'target-model' } : option,
    )
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      ledger,
      undefined,
      () => runtimeFor(calls, initial, promptCount),
      sidecar,
    )
    await expect(
      drain(adapter.stream(request('session-c', { reasoningEffort: ReasoningEffortId('xhigh') }))),
    ).rejects.toMatchObject({ code: 'ACP_CONFIG_UNSUPPORTED' })
    expect(calls).toEqual([])
    expect(promptCount.value).toBe(0)
    expect(ledger.records).toEqual([])
  })

  it.each([
    ['RPC failure', { throwOnSet: true }],
    ['unconfirmed response', { confirm: false }],
  ])('fails closed before WAL and prompt for %s', async (_label, behavior) => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const ledger = new Ledger()
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      ledger,
      undefined,
      () => runtimeFor(calls, options(), promptCount, behavior),
      sidecar,
    )
    await expect(
      drain(adapter.stream(request(`session-${_label}`, { reasoningEffort: ReasoningEffortId('high') }))),
    ).rejects.toMatchObject({ code: 'ACP_CONFIG_SYNC_FAILED' })
    expect(promptCount.value).toBe(0)
    expect(ledger.records).toEqual([])
  })

  it('honors abort while converging and does not enter WAL', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const ledger = new Ledger()
    const controller = new AbortController()
    controller.abort()
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      ledger,
      undefined,
      () => runtimeFor(calls, options(), promptCount),
      sidecar,
    )
    await expect(
      drain(
        adapter.stream(
          request('session-abort', { reasoningEffort: ReasoningEffortId('high'), signal: controller.signal }),
        ),
      ),
    ).rejects.toThrow()
    expect(promptCount.value).toBe(0)
    expect(ledger.records).toEqual([])
  })

  it('uses the reasoning values returned after a model switch', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      new Ledger(),
      undefined,
      () => runtimeFor(calls, options(), promptCount, { reasoningAfterModel: ['low', 'ultra'] }),
      sidecar,
    )
    await drain(adapter.stream(request('session-model-dependent', { reasoningEffort: ReasoningEffortId('ultra') })))
    expect(calls).toEqual([
      ['model', 'target-model'],
      ['thinking', 'ultra'],
    ])
    expect(promptCount.value).toBe(1)
  })

  it('rolls back the model when the requested reasoning value is unavailable', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const ledger = new Ledger()
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      ledger,
      undefined,
      () => runtimeFor(calls, options(), promptCount, { reasoningAfterModel: ['low', 'ultra'] }),
      sidecar,
    )
    await expect(
      drain(adapter.stream(request('session-rollback', { reasoningEffort: ReasoningEffortId('xhigh') }))),
    ).rejects.toMatchObject({ code: 'ACP_CONFIG_UNSUPPORTED' })
    expect(calls).toEqual([
      ['model', 'target-model'],
      ['model', 'old-model'],
    ])
    expect(promptCount.value).toBe(0)
    expect(ledger.records).toEqual([])
  })

  it('fails clearly when a rejected reasoning change also prevents rollback', async () => {
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const ledger = new Ledger()
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      ledger,
      undefined,
      () => runtimeFor(calls, options(), promptCount, { reasoningAfterModel: ['low', 'ultra'], failRollback: true }),
      sidecar,
    )
    await expect(
      drain(adapter.stream(request('session-rollback-failed', { reasoningEffort: ReasoningEffortId('xhigh') }))),
    ).rejects.toThrow('previous model could not be restored')
    expect(calls).toEqual([['model', 'target-model']])
    expect(promptCount.value).toBe(0)
    expect(ledger.records).toEqual([])
  })

  it('preserves provider facts and the cause chain when a reasoning failure restores the previous model', async () => {
    const cause = new Error('remote configuration request failed')
    const nativeFailure = LlmError.fromFailure(
      {
        message: 'configuration rate limit',
        code: 'RATE_LIMIT',
        status: 429,
        providerRetryAfterMs: 250,
        requestId: ProviderRequestId('configuration-request'),
      },
      { cause },
    )
    const calls: Array<[string, string | boolean]> = []
    const promptCount = { value: 0 }
    const ledger = new Ledger()
    const runtime = runtimeFor(calls, options(), promptCount)
    const setConfigOption = runtime.setConfigOption!
    runtime.setConfigOption = async (id, value, signal) => {
      if (id === 'thinking') throw nativeFailure
      await setConfigOption(id, value, signal)
    }
    const live = session()
    const adapter = new AcpProfileAdapter(
      'test',
      () => profile,
      seam(),
      () => live,
      ledger,
      undefined,
      () => runtime,
      sidecar,
    )
    try {
      const error = await drain(
        adapter.stream(
          request('session-rollback-facts', {
            reasoningEffort: ReasoningEffortId('high'),
          }),
        ),
      ).catch((error: unknown) => error)
      expect(error).toBeInstanceOf(LlmError)
      expect(error).toBeInstanceOf(HarnessError)
      if (!(error instanceof LlmError)) throw new Error('expected the public LLM error boundary')
      expect(error.failure).toEqual({
        ...nativeFailure.failure,
        code: 'ACP_CONFIG_SYNC_FAILED',
        message: expect.stringContaining('previous model was restored'),
      })
      expect(Object.isFrozen(error.failure)).toBe(true)
      expect(error.cause).toBeInstanceOf(LlmError)
      if (!(error.cause instanceof LlmError)) throw new Error('expected the configuration failure cause')
      expect(error.cause.cause).toBe(nativeFailure)
      expect(nativeFailure.cause).toBe(cause)
      expect(calls).toEqual([
        ['model', 'target-model'],
        ['model', 'old-model'],
      ])
      expect(promptCount.value).toBe(0)
      expect(ledger.records).toEqual([])
    } finally {
      await adapter.close()
    }
  })
})
