import { afterEach, expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { createScope, scopeTarget } from '@deepseek-ai/dsh-scope'
import { installNamedModelCompaction, NamedModelSteps } from '../../../src/host/composition/named-model-compaction.ts'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'

const roots: Context[] = []
afterEach(async () => {
  for (const root of roots.splice(0)) await root.fiber.dispose()
})

async function arrange(
  position?:
    | 'withdrawn'
    | 'before-stock'
    | 'after-stock'
    | 'stock-inner-veto'
    | 'cancelled'
    | 'once-carrier'
    | 'other-stock'
    | 'wrong-target'
    | 'requires-independent'
    | 'global'
    | 'outer'
    | 'inner'
    | 'outer-veto'
    | 'once-veto'
    | 'inner-short'
    | 'outer-short'
    | 'effort',
) {
  const root = new Context()
  roots.push(root)
  const first = { provider: 'acp-codebuddy', model: 'first' }
  const next = { ...first, model: 'next' }
  const steps = new NamedModelSteps()
  const controller = new AbortController()
  const signal = controller.signal
  const engine = {}
  const agent = {
    model: { current: () => next },
    session: { header: { origin: 'user' }, requestHeader: () => ({ config: first }) },
  } as unknown as Agent
  const scope = createScope(root, agent)
  Object.assign(agent, { ctx: scope.ctx })
  root.provide('agents', { list: () => [agent] })
  root.provide('agentPresets', {
    presetForSession: () => 'standard',
    composedPreset: () => 'standard',
    serviceFor: () => engine,
  })
  const stock = root.use(() => undefined)
  await stock
  // A Loader entry owns these two fields in the real preset (covered in desktop/e2e).
  Object.defineProperty(stock.ctx.fiber, 'entry', { value: { options: { name: '@deepseek-ai/dsh-compaction-basic' } } })
  stock.ctx.provide('compaction', engine)
  const key = `${next.provider}/${next.model}`
  const missing = new LlmError('compaction refused the change', 'MODEL_SWITCH_COMPACTION_FAILED', {
    cause: Object.assign(
      new Error(`compaction-basic: no context capacity for ${key}; configure contextWindow on that adapter model`),
      { targetKey: key },
    ),
  })
  const foreign = vi.fn()
  const carrier = scopeTarget(agent, agent)
  const terminal = vi.fn(async () => ({ kind: 'enter' as const, messages: [] }))
  let decision: unknown

  function registerForeign(prepend = false, global = false) {
    root.on(
      'agent/request',
      async (_payload, inner) => {
        const config = await inner()
        foreign()
        return { ...config, maxTokens: 123 }
      },
      { prepend, global },
    )
  }
  if (position === 'before-stock' || position === 'global')
    root.on(
      'agent/pre-step',
      async (_payload, inner) => {
        const result = await inner()
        foreign()
        return result
      },
      { global: position === 'global' },
    )
  let unregister: (() => void) | undefined
  stock.ctx.on('agent/pre-step', async (_payload, inner) => {
    unregister?.()
    if (position === 'other-stock') throw new Error('different compaction failure')
    if (position === 'wrong-target')
      throw new LlmError('wrong target', 'MODEL_SWITCH_COMPACTION_FAILED', {
        cause: Object.assign(
          new Error('compaction-basic: no context capacity for other; configure contextWindow on that adapter model'),
          { targetKey: 'other' },
        ),
      })
    if (position === 'stock-inner-veto') return inner()
    if (position === 'cancelled') controller.abort(new Error('cancelled switch'))
    throw missing
  })
  if (position === 'withdrawn') {
    unregister = root.on('agent/pre-step', async (_payload, inner) => {
      foreign()
      return inner()
    })
  }
  if (position === 'after-stock' || position === 'stock-inner-veto')
    root.on('agent/pre-step', async (_payload, inner) => {
      const result = await inner()
      foreign()
      if (position === 'stock-inner-veto') throw missing
      return result
    })
  if (position === 'once-carrier')
    root.once(
      'agent/pre-step',
      async function (_payload, inner) {
        expect(this).toBe(carrier)
        const result = await inner()
        foreign()
        return result
      },
      { global: true },
    )
  if (position === 'inner-short') root.on('agent/request', async () => next, { prepend: true })
  if (position === 'effort')
    root.on('agent/request', async (_payload, inner) => ({
      ...(await inner()),
      reasoningEffort: ReasoningEffortId('unexpected'),
    }))
  const confirmed = vi.fn(async () => 'the original binding')
  const refused = vi.fn()
  await root.use((ctx) => {
    const frames = installNamedModelCompaction(
      ctx,
      () => position !== 'requires-independent',
      steps,
      () => true,
    )
    ctx.on('agent/request', async ({ signal }, inner) => {
      const config = await inner()
      const frame = frames.get(signal)
      if (frame) frame.selection = { config, confirm: confirmed, refused }
      return config
    })
  })
  if (position === 'outer') registerForeign(true)
  if (position === 'once-veto')
    root.once(
      'agent/request',
      async (_payload, inner) => {
        await inner()
        throw new Error('one-shot postcondition refused')
      },
      { prepend: true },
    )
  if (position === 'inner') registerForeign()
  if (position === 'outer-veto')
    root.on(
      'agent/request',
      async (_payload, inner) => {
        await inner()
        throw new Error('foreign postcondition refused')
      },
      { prepend: true },
    )
  if (position === 'outer-short') root.on('agent/request', async () => next, { prepend: true })
  const events = agentEvents(root, agent, carrier)
  let prepared: ReturnType<NamedModelSteps['prepare']>
  const prepare = () => (prepared = steps.prepare(next.provider, next.model, signal))
  const run = async () => {
    decision = await events.waterfall(
      'agent/pre-step',
      { turn: 2, step: 1, signal, modelSelection: next, messages: [] },
      terminal,
    )
    const config = await events.waterfall('agent/request', { turn: 2, step: 1, signal }, async () => next)
    prepare()
    return config
  }
  return {
    run,
    terminal,
    decision: () => decision,
    confirmed,
    refused,
    foreign,
    missing,
    next,
    prepare,
    agent,
    first,
    controller,
    receipt: () => prepared,
  }
}

it.each([undefined, 'inner'] as const)(
  'admits the verified switch and retains complete middleware controls (%s)',
  async (position) => {
    const h = await arrange(position)
    await expect(h.run()).resolves.toEqual({ ...h.next, ...(position && { maxTokens: 123 }) })
    expect(h.confirmed).toHaveBeenCalledOnce()
    expect(h.foreign).toHaveBeenCalledTimes(position ? 1 : 0)
    expect(h.prepare).toThrow()
  },
)

it.each(['before-stock', 'after-stock', 'global'] as const)(
  'runs middleware %s and the native terminal exactly once',
  async (position) => {
    const h = await arrange(position)
    await expect(h.run()).resolves.toEqual(h.next)
    expect(h.foreign).toHaveBeenCalledOnce()
    expect(h.confirmed).toHaveBeenCalledOnce()
  },
)

it.each(['stock-inner-veto'] as const)('preserves a %s refusal and the original remote model', async (position) => {
  const h = await arrange(position)
  await expect(h.run()).rejects.toBe(h.missing)
  expect(h.confirmed).not.toHaveBeenCalled()
})

it('skips a downstream listener withdrawn during compaction, like the native waterfall', async () => {
  const h = await arrange('withdrawn')
  await expect(h.run()).resolves.toEqual(h.next)
  expect(h.foreign).not.toHaveBeenCalled()
  expect(h.confirmed).toHaveBeenCalledOnce()
})

it('keeps cancellation authoritative when the stock capacity check is interrupted', async () => {
  const h = await arrange('cancelled')
  await expect(h.run()).rejects.toThrow('cancelled switch')
  expect(h.confirmed).not.toHaveBeenCalled()
})

it('preserves the real scope receiver, global once semantics and the complete terminal decision', async () => {
  const h = await arrange('once-carrier')
  await h.run()
  expect(h.decision()).toBe(await h.terminal.mock.results[0]?.value)
  await h.run()
  expect(h.terminal).toHaveBeenCalledTimes(2)
  expect(h.foreign).toHaveBeenCalledOnce()
})

it.each(['wrong-target', 'other-stock'] as const)(
  'propagates %s compaction errors without admitting input',
  async (position) => {
    const h = await arrange(position)
    await expect(h.run()).rejects.toThrow(position === 'other-stock' ? 'different compaction failure' : 'wrong target')
    expect(h.terminal).not.toHaveBeenCalled()
    expect(h.confirmed).not.toHaveBeenCalled()
  },
)

it('refuses an unsupported in-place switch before native compaction or remote selection', async () => {
  const h = await arrange('requires-independent')
  await expect(h.run()).rejects.toMatchObject({ code: 'ACP_MODEL_SWITCH_UNAVAILABLE' })
  expect(h.terminal).not.toHaveBeenCalled()
  expect(h.confirmed).not.toHaveBeenCalled()
  expect(h.agent.session.requestHeader()?.config).toEqual(h.first)
})

it('allows the actual tool connection to reconfirm only this prepared call on its original binding', async () => {
  const h = await arrange()
  await h.run()
  const receipt = h.receipt()!
  const step = { turn: 2, step: 1 }
  expect(receipt.matches(h.agent.session, step, 'the original binding', h.next)).toBe(true)
  expect(receipt.matches(h.agent.session, step, 'other binding', h.next)).toBe(false)
  expect(receipt.matches({}, step, 'the original binding', h.next)).toBe(false)
  expect(receipt.matches(h.agent.session, { turn: 3, step: 1 }, 'the original binding', h.next)).toBe(false)
  expect(receipt.matches(h.agent.session, step, 'the original binding', h.first)).toBe(false)
  h.controller.abort()
  expect(receipt.matches(h.agent.session, step, 'the original binding', h.next)).toBe(false)
})

it.each(['outer', 'outer-veto', 'once-veto', 'inner-short', 'outer-short', 'effort'] as const)(
  'cannot change the remote model or prepare a call without complete admission (%s)',
  async (position) => {
    const h = await arrange(position)
    await expect(h.run()).rejects.toMatchObject({ code: 'ACP_MODEL_SWITCH_UNAVAILABLE' })
    expect(h.confirmed).not.toHaveBeenCalled()
    expect(h.agent.session.requestHeader()?.config).toEqual(h.first)
    expect(h.prepare).toThrow()
  },
)
