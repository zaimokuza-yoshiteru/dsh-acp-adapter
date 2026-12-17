import { SessionLogOffset } from '@deepseek-ai/dsh-session'
import { observedLength, readObservedEvents } from '../composition/observation-events.ts'
import { currentProjections } from '../composition/current-projections.ts'
import { selectSessionModel } from '../composition/session-model-selection.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { ModelSelection } from '@deepseek-ai/dsh-agent'
import type { AcpMemberModelSelection, AcpSidecar } from '../../persistence/sidecar.ts'
import { modeIntentBindingKey } from '../../persistence/sidecar.ts'
import type { AcpProfileAdapter } from '../composition/profile-adapter.ts'
import { acpSelectOption } from '../../contract/config-options.ts'
import {
  ACP_CURRENT_CONFIG_MODEL_ID,
  acpDeclaredModelRoute,
  isAcpAgentManagedModel,
} from '../../contract/model-selection.ts'
import type {} from '@deepseek-ai/dsh-session-query'
import { localSubagentIdentity } from '../subagent/tree.ts'
import { requiresAcpModelSwitchExit } from '../../contract/model-transition.ts'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { hasPersistedModelSelection } from './persisted-model-selection.ts'

export interface MemberModelDependencies {
  sidecar: AcpSidecar
  adapterFor(provider: string): AcpProfileAdapter | undefined
}

/** Native selection owns all new choices; the sidecar only imports pending RC.5 intent. */
export function createMemberModels(ctx: Context, { sidecar, adapterFor }: MemberModelDependencies) {
  const llm = ctx.get('llm')
  if (llm === undefined) throw new Error('ACP_TEAM_MODELS_UNAVAILABLE')
  const selectionFor = async (id: string, provider: string, current: () => boolean = () => true) => {
    const binding = await sidecar.readLatestBinding(id as never)
    if (!current()) return undefined
    const saved = await sidecar.readMemberModelSelection(id as never)
    return binding?.status === 'ok' &&
      binding.binding.provider === provider &&
      saved?.bindingKey === modeIntentBindingKey(binding.binding)
      ? saved
      : undefined
  }
  const lifetime = new AbortController()
  let active = true
  ctx.effect(() => () => {
    active = false
    lifetime.abort()
  })
  const nativeKey = (choice: ModelSelection | null | undefined) =>
    choice === undefined
      ? undefined
      : choice === null
        ? 'null'
        : JSON.stringify([choice.provider, choice.model, choice.reasoningEffort ?? null])
  const sessions = ctx.get('sessions')
  const liveCut = (id: string) => {
    const agent = ctx.get('agents', false)?.get(id as never)
    const session = agent?.session ?? sessions?.get(id as never)
    if (session === undefined) return undefined
    const projection = currentProjections(ctx.get('sessionProjections', false), session, [
      'modelSelection',
    ])?.modelSelection
    if (!projection) throw new Error('ACP_TEAM_MODELS_UNAVAILABLE')
    return {
      session,
      sessionSeq: session.seq,
      lastUsed: session.requestHeader()?.config,
      next: agent?.model.current() ?? projection?.next ?? null,
      recorded: projection?.next,
      nativeSelectionKey: nativeKey(projection?.next),
    }
  }
  const currentCut = async (id: string) => {
    const live = liveCut(id)
    if (live !== undefined) return live
    const query = ctx.get('sessionQuery', false)
    if (query === undefined) throw new Error('ACP_TEAM_MODELS_UNAVAILABLE')
    using observation = await query.observeSession(id as never)
    const next = observation.projections?.values.modelSelection?.next
    return {
      session: undefined,
      sessionSeq: observedLength(observation),
      lastUsed: observation.projections?.values.modelSelection?.lastUsed,
      next: next ?? null,
      recorded: next,
      nativeSelectionKey: nativeKey(next),
    }
  }
  const canApply = async (id: string, saved: AcpMemberModelSelection, cut: Awaited<ReturnType<typeof currentCut>>) => {
    if (saved.sessionSeq === undefined) return cut.recorded === null
    if (saved.nativeSelectionKey === undefined || saved.nativeSelectionKey !== cut.nativeSelectionKey) return false
    if (saved.sessionSeq === cut.sessionSeq) return true
    if (saved.sessionSeq > cut.sessionSeq) return false
    const query = ctx.get('sessionQuery', false)
    if (query === undefined) return false
    // Failed cold activation can persist end-seed markers before our listener.
    // Inspect this exceptional suffix through one immutable public observation;
    // any model change, ABA sequence, request or other activity invalidates it.
    using observation = await query.observeSession(id as never)
    if (
      observedLength(observation) !== cut.sessionSeq ||
      nativeKey(observation.projections?.values.modelSelection?.next) !== saved.nativeSelectionKey
    )
      return false
    const suffix = await readObservedEvents(observation, saved.sessionSeq)
    return (
      observation.data.seq === cut.sessionSeq &&
      suffix.every((event) => event.type === 'session/end-seed' && event.data.inherited !== true)
    )
  }
  // Agent creation is awaited before queued input can prepare its first step.
  // Native model ownership restores already-live members on late mount; never
  // retarget an assembling step from system-prompt/assemble or agent/request.
  ctx.on('agent/created', async ({ agent, signal }) => {
    const provider = agent.model.current()?.provider
    if (localSubagentIdentity(ctx, agent) === undefined || provider === undefined || adapterFor(provider) === undefined)
      return
    const selected = agent.model.current()
    const session = agent.session
    const selectedSeq = session.seq
    const owns = () =>
      active && !signal?.aborted && agent.session === session && ctx.get('agents', false)?.get(agent.id) === agent
    const saved = await selectionFor(agent.id, provider, owns)
    if (!owns() || saved === undefined) return
    const cut = await currentCut(agent.id)
    if (!owns() || agent.session.seq !== selectedSeq) return
    const applicable = await canApply(agent.id, saved, cut)
    if (!owns() || agent.session.seq !== selectedSeq || !applicable) return
    if (
      requiresAcpModelSwitchExit(
        cut.lastUsed,
        { provider, model: saved.model },
        (route) => adapterFor(route) !== undefined,
      )
    )
      return
    const current = agent.model.current()
    if (
      current?.provider !== selected?.provider ||
      current?.model !== selected?.model ||
      current?.reasoningEffort !== selected?.reasoningEffort
    )
      return
    const selection = { provider, model: saved.model }
    const before = session.seq
    selectSessionModel(agent, selection)
    // A no-op must be matched to the earlier durable selection. A same-value
    // reselection while reading changes the sequence and invalidates this proof.
    const after = session.seq
    const unchanged = () => owns() && session.seq === after
    let seq: number = before
    if (after === before) {
      const events = await session.readEvents(SessionLogOffset(0), before)
      const prior = events.findLast((event) => event.type === 'model/selection')
      if (events.length !== before || !prior) return
      seq = prior.seq
    }
    if (!unchanged() || !sessions || !(await sessions.flush(session)) || !unchanged()) return
    if ((await hasPersistedModelSelection(ctx, agent, seq, selection)) && unchanged()) {
      await sidecar.clearMemberModelSelection(agent.id, saved)
    }
  })

  const facts = async (id: string, provider: string) => {
    const child = ctx.get('agents', false)?.get(id as never)
    const adapter = adapterFor(provider)
    const snapshot = await adapter?.agentSessionSnapshot(id).catch(() => undefined)
    const reported = acpSelectOption(snapshot?.configOptions, 'model')
    // Session snapshots expose Agent values, whereas member selectors consume
    // Host routes. Opaque option ids do not declare a model selector.
    const reportedModel =
      snapshot === undefined
        ? null
        : reported !== undefined
          ? acpDeclaredModelRoute(reported.currentValue)
          : ACP_CURRENT_CONFIG_MODEL_ID
    const selected = await selectionFor(id, provider)
    const cut = await currentCut(id)
    const currentModel = (cut.lastUsed?.provider === provider ? cut.lastUsed.model : undefined) ?? reportedModel
    const next =
      selected !== undefined && (await canApply(id, selected, cut))
        ? selected.model
        : cut.next?.provider === provider
          ? cut.next.model
          : null
    return {
      currentModel,
      pendingModel: next !== currentModel ? next : null,
      writable: snapshot?.modeWritable === true && child?.status !== 'running',
      ...(cut.lastUsed?.provider === provider ? { unavailableReason: 'model-switch' as const } : {}),
    }
  }

  return {
    facts,
    async catalog(provider: string) {
      return (await llm.listModels(provider))
        .filter((model) => !isAcpAgentManagedModel(model.id))
        .map((model) => ({ id: model.id, name: model.name }))
    },
    async save(id: string, provider: string, model: string, authorize: () => void) {
      const binding = await sidecar.readLatestBinding(id as never)
      if (binding?.status !== 'ok' || binding.binding.provider !== provider) throw new Error('ACP_BINDING_UNAVAILABLE')
      const legacy = await sidecar.readMemberModelSelection(id as never)
      // Catalog and binding reads may yield while a mailbox wakes the member.
      const observed = await currentCut(id)
      authorize()
      // Even a live cut yielded at the await above. A first request can finish
      // and return the member to idle in that gap. Re-read the native owner
      // synchronously before handing ownership to the native member manager.
      const live = liveCut(id)
      const cut = live ?? observed
      if (requiresAcpModelSwitchExit(cut.lastUsed, { provider, model }, (route) => adapterFor(route) !== undefined))
        throw LlmError.fromFailure({
          message:
            'This ACP member cannot change models after its first request. Keep its current model or create an independent session.',
          code: 'ACP_MODEL_SWITCH_UNAVAILABLE',
        })
      if (
        (observed.session !== undefined && observed.session !== live?.session) ||
        cut.sessionSeq !== observed.sessionSeq ||
        cut.nativeSelectionKey !== observed.nativeSelectionKey
      )
        throw new Error('ACP_TEAM_MODEL_SELECTION_CHANGED')
      if (cut.nativeSelectionKey === undefined) throw new Error('ACP_TEAM_MODELS_UNAVAILABLE')
      const manager = ctx.get('subagents', false)
      if (!manager) throw new Error('ACP_TEAM_MODELS_UNAVAILABLE')
      // A resident child's request can start during native route validation.
      // Stop before its next-model event would cross an established ACP binding.
      const started = new AbortController()
      const off = ctx.on('session/event', (session, event) => {
        if (
          session.id === id &&
          event.type === 'request/header' &&
          requiresAcpModelSwitchExit(
            event.data.header.config,
            { provider, model },
            (route) => adapterFor(route) !== undefined,
          )
        )
          started.abort(new Error('ACP_TEAM_MODEL_SELECTION_CHANGED'))
      })
      try {
        await manager.selectModel(
          id as never,
          { provider, model },
          { kind: 'user' },
          AbortSignal.any([lifetime.signal, started.signal]),
        )
      } finally {
        off()
      }
      if (legacy?.bindingKey === modeIntentBindingKey(binding.binding))
        await sidecar.clearMemberModelSelection(id as never, legacy)
    },
  }
}
