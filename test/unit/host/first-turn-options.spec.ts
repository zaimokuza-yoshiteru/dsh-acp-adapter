import { describe, expect, it, vi } from 'vitest'
import { snapshotJsonValue } from '@deepseek-ai/dsh-util-values'
import {
  confirmFirstTurnOptions,
  discoveredSessionOptions,
  offersFirstTurnOption,
  withPreselection,
} from '../../../src/host/composition/first-turn-options.ts'
import { applySessionFact, initialSessionFacts } from '../../../src/domain/session/session-facts.ts'
import { firstTurnOptionsRecord, type FirstTurnOptions } from '../../../src/domain/session/first-turn-options.ts'

const intent: FirstTurnOptions = { provider: 'acp-demo', generation: 'g1', choices: [{ kind: 'mode', id: 'plan' }] }
const modes = {
  currentModeId: 'ask',
  availableModes: [
    { id: 'ask', name: 'Ask' },
    { id: 'plan', name: 'Plan' },
  ],
}

describe('first Agent settings', () => {
  it('uses the exact probed model controls and rejects missing, removed and inherited options', () => {
    const speed = {
      id: 'speed',
      name: 'Speed',
      category: 'model_config',
      type: 'select' as const,
      currentValue: 'standard',
      options: [
        { value: 'standard', name: 'Standard' },
        { value: 'ultrafast', name: 'Ultrafast' },
      ],
    }
    const luna = {
      ...speed,
      options: [
        { value: 'standard', name: 'Standard' },
        { value: 'fast', name: 'Fast' },
      ],
    }
    const source = { configOptions: [speed], modes, modelConfigOptions: { luna: [luna], flash: [] } }
    const next = discoveredSessionOptions(source, 'luna')
    const fast = { kind: 'config' as const, id: 'speed', value: 'fast' }
    expect(offersFirstTurnOption(next, fast)).toBe(true)
    expect(offersFirstTurnOption(next, { ...fast, value: 'ultrafast' })).toBe(false)
    expect(discoveredSessionOptions(source, 'flash')).toEqual({ configOptions: [], modes })
    expect(discoveredSessionOptions(source, 'unavailable')).toEqual({})
    expect(discoveredSessionOptions(source, 'constructor')).toEqual({})
    expect(
      discoveredSessionOptions({ ...source, configOptions: [{ ...speed, category: 'mode' }] }, 'flash').modes,
    ).toBeUndefined()
    expect(discoveredSessionOptions({ configOptions: [speed] }, 'luna').configOptions).toEqual([speed])
    const view = withPreselection(
      {
        preselection: true,
        sessionId: 's',
        profileId: 'agent',
        freshness: 'stale',
        editable: true,
        configOptions: [speed],
        modes: null,
        currentModeId: null,
        contextUsage: null,
        note: null,
      },
      { ...intent, choices: [{ ...fast, forModel: 'luna' }] },
    )
    expect(view.preselected).toEqual([fast])
    expect(view.configOptions?.[0]?.currentValue).toBe('standard')
  })

  it('retires only model-bound choices on same-provider model changes, preserving modes and effort-only switches', () => {
    const choices = [...intent.choices, { kind: 'config' as const, id: 'speed', value: 'fast', forModel: 'luna' }]
    const event = { type: firstTurnOptionsRecord, seq: 0, ignorable: true, data: { ...intent, choices } }
    const pending = applySessionFact(initialSessionFacts(), event)
    const select = (model: string, seq: number) => ({
      type: 'model/selection',
      seq,
      data: { provider: intent.provider, model, reasoningEffort: 'high' },
    })
    const same = applySessionFact(pending, select('luna', 1))
    expect(same.firstTurnOptions?.choices).toEqual(choices)
    const switched = applySessionFact(same, select('flash', 2))
    expect(switched.firstTurnOptions).toEqual(intent)
    expect(switched.preselectionRevision).toBe(3)
    expect(applySessionFact(switched, select('luna', 3)).firstTurnOptions).toEqual(intent)
  })

  it('keeps legacy mode confirmation and cancellation bound to the first session', async () => {
    const gate = Promise.withResolvers<void>()
    const runtime = {
      modes,
      currentModeId: 'ask',
      setMode: vi.fn(async (value: string) => {
        await gate.promise
        runtime.currentModeId = value
      }),
    }
    const abort = new AbortController()
    const confirming = confirmFirstTurnOptions(runtime, intent, 'g1', abort.signal)
    expect(runtime.setMode).toHaveBeenCalledWith('plan', abort.signal)
    abort.abort()
    gate.resolve()
    await expect(confirming).rejects.toMatchObject({ name: 'AbortError' })
    const verify = await confirmFirstTurnOptions(runtime, intent, 'g1')
    expect(runtime.setMode).toHaveBeenCalledTimes(1)
    runtime.currentModeId = 'ask'
    expect(verify).toThrow()
    await expect(confirmFirstTurnOptions(runtime, intent, 'another-cli')).rejects.toMatchObject({
      code: 'ACP_CONFIG_UNSUPPORTED',
    })
  })

  it('rejects model settings and never copies choices into forks or another Agent', () => {
    const model = {
      id: 'provider-model',
      name: 'Model',
      type: 'select' as const,
      category: 'model',
      currentValue: 'a',
      options: [{ value: 'a', name: 'A' }],
    }
    expect(offersFirstTurnOption({ configOptions: [model] }, { kind: 'config', id: model.id, value: 'a' })).toBe(false)
    const event = { type: firstTurnOptionsRecord, seq: 0, ignorable: true, data: intent }
    const inherited = applySessionFact(initialSessionFacts(1), event)
    expect(inherited.firstTurnOptions).toBeUndefined()
    expect(inherited.preselectionRevision).toBeUndefined()
    const blank = applySessionFact(initialSessionFacts(), event)
    expect(blank.firstTurnOptions).toEqual(intent)
    expect(
      applySessionFact(blank, { type: 'working-directory/change', seq: 1, data: { cwd: '/old' } }).firstTurnOptions,
    ).toEqual(intent)
    for (const change of [
      { type: 'workspace-root/change', seq: 1, data: { cwd: '/new' } },
      { type: 'model/selection', seq: 1, data: { provider: 'acp-other', model: 'a' } },
    ]) {
      const cleared = applySessionFact(blank, change)
      expect(cleared).not.toHaveProperty('firstTurnOptions')
      expect(snapshotJsonValue(cleared)).toEqual(cleared)
    }
  })
})
