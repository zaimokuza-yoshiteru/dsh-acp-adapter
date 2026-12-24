import { Context, type Events } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection, PreStepDecision } from '@deepseek-ai/dsh-agent'
import { LlmError, type LlmCallConfig } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-compaction'
import type {} from '@deepseek-ai/cordis-plugin-loader'
import {
  isAcpSessionModelSwitch,
  requiresAcpModelSwitchExit,
  supportsAcpSessionControls,
} from '../../contract/model-transition.ts'
import { acpModelSelection } from '../../contract/model-selection.ts'
import { serviceIdentity } from './service-identity.ts'

interface AdmittedSwitch {
  readonly agent: Agent
  readonly turn: number
  readonly step: number
  selection?: { config: LlmCallConfig; confirm: () => Promise<string>; refused: () => void }
}

export interface ConfirmedNamedModelSwitch {
  readonly kind: 'switch' | 'continuation'
  matches(
    owner: object | undefined,
    step: { turn: number; step: number } | undefined,
    bindingKey: string,
    config: Pick<LlmCallConfig, 'provider' | 'model' | 'reasoningEffort'>,
  ): boolean
}

function unavailable() {
  return LlmError.fromFailure({
    code: 'ACP_MODEL_SWITCH_UNAVAILABLE',
    message: 'The model change could not be verified for this request. Keep the previous model or open a new session.',
  })
}

function sameChoice(a: LlmCallConfig, b: ModelSelection) {
  return a.provider === b.provider && a.model === b.model && a.reasoningEffort === b.reasoningEffort
}

/** The native prepareCall follows the complete waterfall and precedes header commit.
 * It can only check a receipt; a nested prepare call can never change the remote model. */
export class NamedModelSteps {
  private readonly bySignal = new WeakMap<
    AbortSignal,
    {
      agent: Agent
      turn: number
      step: number
      target: Readonly<ModelSelection>
      kind: ConfirmedNamedModelSwitch['kind']
      bindingKey?: string
      consumed: boolean
    }
  >()

  begin(
    signal: AbortSignal,
    agent: Agent,
    turn: number,
    step: number,
    target: Readonly<ModelSelection> | undefined,
    kind: ConfirmedNamedModelSwitch['kind'],
  ) {
    if (target) this.bySignal.set(signal, { agent, turn, step, target, kind, consumed: false })
    else this.bySignal.delete(signal)
  }

  get(signal: AbortSignal) {
    return this.bySignal.get(signal)
  }

  prepare(provider: string, model: string, signal: AbortSignal | undefined): ConfirmedNamedModelSwitch | undefined {
    if (!signal) return
    const frame = this.bySignal.get(signal)
    if (!frame || frame.target.provider !== provider || frame.target.model !== model) return
    signal.throwIfAborted()
    const previous = frame.agent.session.requestHeader()?.config
    if (
      frame.kind === 'switch' &&
      (!frame.bindingKey || (frame.consumed && (!previous || !sameChoice(previous, frame.target))))
    )
      throw unavailable()
    frame.consumed = true
    return {
      kind: frame.kind,
      matches: (owner, step, key, config) =>
        !signal.aborted &&
        this.bySignal.get(signal) === frame &&
        owner === frame.agent.session &&
        step?.turn === frame.turn &&
        step.step === frame.step &&
        (frame.kind === 'continuation' || key === frame.bindingKey) &&
        config.provider === provider &&
        config.model === model &&
        (frame.target.reasoningEffort === undefined || config.reasoningEffort === frame.target.reasoningEffort),
    }
  }
}

type StepPayload = Parameters<Events['agent/pre-step']>[0]
type StepListener = Events['agent/pre-step']
type StepHook = { readonly callback: StepListener; readonly removed?: boolean }

/** A native pre-step failure precedes both input admission and the stock listener's next().
 * Preserve each other listener and the AgentLoop's real terminal (which projects runtime context).
 * Refusals after next(), cancellations and every other compaction error remain authoritative. */
async function withExternalContext(
  carrier: ThisParameterType<StepListener>,
  payload: StepPayload,
  hooks: readonly StepHook[],
  stock: number,
  terminal: () => Promise<PreStepDecision>,
  index = 0,
): Promise<PreStepDecision> {
  // Match Cordis waterfall when a plugin is unloaded while an earlier listener awaits.
  while (hooks[index]?.removed) index++
  const hook = hooks[index]
  if (!hook) return terminal()
  let entered = false
  const next = () => {
    if (entered) throw new Error('next() called multiple times')
    entered = true
    return withExternalContext(carrier, payload, hooks, stock, terminal, index + 1)
  }
  try {
    return await Reflect.apply(hook.callback, carrier, [payload, next])
  } catch (error) {
    const target = `${payload.modelSelection.provider}/${payload.modelSelection.model}`
    if (
      index !== stock ||
      entered ||
      !(error instanceof LlmError) ||
      error.code !== 'MODEL_SWITCH_COMPACTION_FAILED' ||
      !(error.cause instanceof Error) ||
      Reflect.get(error.cause, 'targetKey') !== target ||
      error.cause.message !==
        `compaction-basic: no context capacity for ${target}; configure contextWindow on that adapter model`
    )
      throw error
    payload.signal.throwIfAborted()
    return next()
  }
}

export function installNamedModelCompaction(
  inner: Context,
  canSwitch: (provider: string) => boolean,
  steps: NamedModelSteps,
  ownsProvider: (provider: string) => boolean,
): WeakMap<AbortSignal, AdmittedSwitch> {
  const admitted = new WeakMap<AbortSignal, AdmittedSwitch>()
  inner.inject(['agents', 'agentPresets'], (ctx) => {
    const subscriptions = new Map<Agent, () => void>()
    const preStepOwner = Symbol('ACP named model pre-step')
    // Cordis dispatch() returns bound functions without their owners.
    // Its published Hook records retain both. Read without modifying registrations,
    // including global listeners which bypass the scope filter. If this pinned
    // representation changes, the stock waterfall runs without adjustment.
    const hooksFor = (carrier: object, name: 'agent/request' | 'agent/pre-step') => {
      const hooks = ctx.events._hooks?.[name]
      const filter = Reflect.get(carrier, Context.filter)
      if (
        !Array.isArray(hooks) ||
        typeof filter !== 'function' ||
        hooks.some((hook) => !hook?.ctx?.fiber || typeof hook.callback !== 'function')
      )
        return undefined
      return hooks.filter((hook) => hook.global || Reflect.apply(filter, carrier, [hook.ctx]))
    }
    const orderOf = (carrier: object, agent: Agent) => {
      const hooks = hooksFor(carrier, 'agent/request')
      return {
        outermost:
          hooks?.[0]?.ctx.fiber === agent.ctx.fiber &&
          hooks.filter((hook) => hook.ctx.fiber === agent.ctx.fiber).length === 1,
      }
    }
    const preSteps = new WeakMap<
      object,
      {
        carrier: object
        tail: StepHook[]
        stock: number
        terminal: () => Promise<PreStepDecision>
      }
    >()
    const switchable = (agent: Agent, target: Readonly<ModelSelection>) => {
      const preset = ctx.agentPresets.presetForSession(agent.session)
      return (
        ownsProvider(target.provider) &&
        preset === ctx.agentPresets.composedPreset(agent.ctx) &&
        isAcpSessionModelSwitch(agent.session.requestHeader()?.config, target, preset, canSwitch(target.provider))
      )
    }
    // Cordis snapshots the listener chain immediately after this notification, before
    // a once() listener can remove itself and continue through its stored next().
    const originalOrder = new WeakMap<object, { carrier: object; order: ReturnType<typeof orderOf> }>()
    ctx.on('internal/dispatch', (mode, name, args, carrier) => {
      if (
        mode !== 'waterfall' ||
        (name !== 'agent/request' && name !== 'agent/pre-step') ||
        !carrier ||
        typeof carrier !== 'object' ||
        typeof Reflect.get(carrier, Context.filter) !== 'function'
      )
        return
      const payload = args[0] as { agent: Agent; signal: AbortSignal; turn: number; step: number } | undefined
      if (!payload || !subscriptions.has(payload.agent)) return
      if (name === 'agent/pre-step') {
        const step = payload as StepPayload
        const terminal = args[1]
        if (typeof terminal !== 'function' || !switchable(step.agent, step.modelSelection)) return
        const hooks = hooksFor(carrier, name)
        const owners = hooks?.map((hook) => hook.ctx)
        const self = owners?.findIndex((owner) => Reflect.get(owner, preStepOwner) === step.agent) ?? -1
        const engine = ctx.agentPresets.serviceFor(step.agent, 'compaction')
        if (!owners || !hooks || self < 0 || !engine) return
        const engineIdentity = serviceIdentity(engine)
        const matches = owners.flatMap((owner, i) =>
          owner.fiber.entry?.options.name === '@deepseek-ai/dsh-compaction-basic' &&
          [...owner.fiber.provisions].some((impl) => impl.name === 'compaction' && impl.value === engineIdentity)
            ? [i]
            : [],
        )
        if (matches.length !== 1 || matches[0]! <= self) return
        preSteps.set(step, {
          carrier,
          tail: hooks.slice(self + 1),
          stock: matches[0]! - self - 1,
          terminal: terminal as () => Promise<PreStepDecision>,
        })
        return
      }
      const frame = steps.get(payload.signal)
      if (
        !frame ||
        frame.kind !== 'switch' ||
        frame.agent !== payload.agent ||
        frame.turn !== payload.turn ||
        frame.step !== payload.step
      )
        return
      originalOrder.set(payload, { carrier, order: orderOf(carrier, payload.agent) })
    })
    const attach = (agent: Agent) => {
      if (subscriptions.has(agent) || agent.session.header.origin === 'subagent') return
      const stopStep = agent.ctx.extend({ [preStepOwner]: agent }).on(
        'agent/pre-step',
        function (payload, next) {
          const { modelSelection: target, signal, turn, step } = payload
          const previous = agent.session.requestHeader()?.config
          const preset = ctx.agentPresets.presetForSession(agent.session)
          const switching = switchable(agent, target)
          // Discovery can finish in prepareCall. Capture the existing route now, but
          // never authorize a switch until the dispatch connection verifies the Agent.
          const continuation =
            previous?.provider === target.provider &&
            previous.model === target.model &&
            acpModelSelection(target.model).kind === 'declared-model' &&
            ownsProvider(target.provider) &&
            preset === ctx.agentPresets.composedPreset(agent.ctx) &&
            supportsAcpSessionControls(preset)
          steps.begin(
            signal,
            agent,
            turn,
            step,
            switching || continuation ? target : undefined,
            continuation ? 'continuation' : 'switch',
          )
          // DSH checks context capacity before admitting input. For a known
          // same-provider switch that this Agent cannot confirm, preserve the
          // actionable ACP refusal before the host can start pricing or pruning.
          if (!switching && requiresAcpModelSwitchExit(previous, target, ownsProvider)) {
            signal.throwIfAborted()
            throw unavailable()
          }
          const captured = preSteps.get(payload)
          if (switching && captured?.carrier === this) {
            preSteps.delete(payload)
            const now = hooksFor(this, 'agent/pre-step')
            const self = now?.findIndex((hook) => Reflect.get(hook.ctx, preStepOwner) === agent) ?? -1
            const tail = now?.slice(self + 1)
            if (
              self >= 0 &&
              tail?.length === captured.tail.length &&
              tail.every((hook, index) => hook === captured.tail[index])
            )
              return withExternalContext(this, payload, captured.tail, captured.stock, captured.terminal)
          }
          return next()
        },
        { prepend: true },
      )
      const stop = agent.ctx.on(
        'agent/request',
        async function (payload, next) {
          const previous = agent.session.requestHeader()?.config
          const frame = steps.get(payload.signal)
          if (
            !frame ||
            frame.kind !== 'switch' ||
            frame.agent !== agent ||
            frame.step !== payload.step ||
            frame.turn !== payload.turn ||
            !previous ||
            (frame.consumed && previous.provider === frame.target.provider && previous.model === frame.target.model)
          )
            return next()
          const target = frame.target
          const observed = originalOrder.get(payload)
          const initial = observed?.carrier === this ? observed.order : undefined
          const order = () => orderOf(this, agent)
          const admission: AdmittedSwitch = { agent, turn: payload.turn, step: payload.step }
          admitted.set(payload.signal, admission)
          try {
            let config: LlmCallConfig
            try {
              config = await next()
            } catch (error) {
              admission.selection?.refused()
              throw error
            }
            if (
              !initial?.outermost ||
              !order().outermost ||
              !admission.selection ||
              !sameChoice(config, target) ||
              !sameChoice(admission.selection.config, target) ||
              steps.get(payload.signal) !== frame
            ) {
              admission.selection?.refused()
              throw unavailable()
            }
            payload.signal.throwIfAborted()
            const confirmedKey = await admission.selection.confirm()
            payload.signal.throwIfAborted()
            frame.bindingKey = confirmedKey
            return config
          } finally {
            admitted.delete(payload.signal)
          }
        },
        { prepend: true },
      )
      subscriptions.set(agent, () => {
        stopStep()
        stop()
      })
    }
    ctx.on('agent/created', ({ agent }) => {
      attach(agent)
    })
    ctx.on('agent/disposed', ({ agent }) => {
      subscriptions.get(agent)?.()
      subscriptions.delete(agent)
    })
    for (const agent of ctx.agents.list()) attach(agent)
    ctx.effect(() => () => {
      for (const stop of subscriptions.values()) stop()
      subscriptions.clear()
    })
  })
  return admitted
}
