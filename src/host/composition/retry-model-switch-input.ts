import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError, type Principal } from '@deepseek-ai/dsh-typert-protocol'
import { acpCanonicalHash16, modeIntentBindingKey, type AcpSidecar } from '../../persistence/sidecar.ts'
import { observedLength } from './observation-events.ts'
import { serviceIdentity } from './service-identity.ts'
import { managedModelRetryNotice, matchesRetryInput, readModelRetry } from './managed-model-resend.ts'
import { permitsManagedModelScope, permitsOrdinaryModelScope } from './managed-model.ts'
import { acpModelSelection } from '../../contract/model-selection.ts'
import { readSessionFacts } from './session-facts.ts'

/** A resend re-admits the original Host message; the Agent checks its model again before dispatch. */
export async function retryModelSwitchInput(
  ctx: Context,
  sidecar: AcpSidecar,
  sessionId: string,
  failureSeq: number,
  principal: Principal | undefined,
  authorized: () => boolean,
  signal: AbortSignal,
  confirmPending?: (profile: string, optionId: string, target: string) => Promise<void>,
  canSwitchNamed?: (provider: string) => boolean,
): Promise<void> {
  const id = SessionId(sessionId)
  const unavailable = () =>
    new RemoteError('session/agent-busy', 'The unsent input is no longer available for retry.', {
      reason: 'STALE_ACP_MODEL_SWITCH',
    })
  const query = ctx.get('sessionQuery', false)
  if (query === undefined) throw unavailable()
  const active = ctx.get('agents', false)?.get(id)
  const attached = ctx.get('sessions', false)?.get(id)
  const allowed = () => {
    signal.throwIfAborted()
    return authorized() && serviceIdentity(ctx.get('sessionQuery', false)) === serviceIdentity(query)
  }
  using observation = await query.observeSession(id, { signal })
  const currentCut = () =>
    allowed() &&
    ctx.get('agents', false)?.get(id) === active &&
    ctx.get('sessions', false)?.get(id) === attached &&
    (attached === undefined
      ? observation.source === 'prepared'
      : observation.source === 'live' && attached.seq === observedLength(observation))
  if (
    observation.header.id !== id ||
    observation.header.origin === 'subagent' ||
    observation.projections?.values.acpExecution?.unsentModelSwitch?.failureSeq !== failureSeq
  )
    throw unavailable()
  const caller = { principal }
  const retry = await readModelRetry(observation, failureSeq, currentCut, caller)
  if (!retry || !currentCut()) throw unavailable()
  const { ticket, input: message } = retry
  if (ticket.committed && (await sidecar.readDispatch(id, ticket.committed.dispatchKey))) throw unavailable()
  if (!currentCut() || !matchesRetryInput(message, ticket, caller)) throw unavailable()
  const controller = ctx.get('sessionController', false)
  const resolved = active === undefined ? await controller?.resolveAgent(id) : { agent: active }
  if (resolved === undefined || 'error' in resolved) throw unavailable()
  const { agent } = resolved
  const session = agent.session
  if (
    !allowed() ||
    (attached && attached !== session) ||
    session.id !== id ||
    session.header.origin === 'subagent' ||
    session.inheritedEventCount !== observation.inheritedEventCount
  )
    throw unavailable()
  // Re-selecting the same model advances the native log without changing the route string.
  const head = attached ? observedLength(observation) : session.seq
  await agent.runMaintenance(async (maintenanceSignal) => {
    const currentOwner = () => {
      maintenanceSignal.throwIfAborted()
      return (
        allowed() &&
        ctx.get('agents', false)?.get(id) === agent &&
        ctx.get('sessions', false)?.get(id) === session &&
        agent.session === session &&
        session.seq === head &&
        matchesRetryInput(message, ticket, caller) &&
        !ctx.get('workspaceRegistry', false)?.archivedSessionIds.includes(id) &&
        !agent.inbox.nextTurn.length &&
        !agent.inbox.nextStep.length &&
        isDeepStrictEqual(readSessionFacts(ctx, session).unsentModelSwitch, { ...ticket, failureSeq })
      )
    }
    if (!currentOwner()) throw unavailable()
    if (!attached) {
      // A cold observation does not own the session that resolveAgent later activates.
      using live = await query.observeSession(id, { signal, projectionMode: 'none' })
      if (live.source !== 'live' || live.header.id !== id || live.inheritedEventCount !== session.inheritedEventCount)
        throw unavailable()
      if (observedLength(live) !== head) throw unavailable()
      const confirmed = await readModelRetry(live, failureSeq, currentOwner, caller)
      if (!currentOwner() || !isDeepStrictEqual(confirmed, retry)) throw unavailable()
    }
    const legacyPreset = () => ctx.get('agentPresets', false)?.composedPreset(agent.ctx) === 'acp-adapter'
    const firstTurnDraft = () =>
      ticket.committed && !agent.session.header.isSeeded && permitsOrdinaryModelScope(ctx, agent)
        ? readSessionFacts(ctx, agent.session).firstTurnOptions
        : undefined
    const currentRoute = () => {
      const selected = agent.model.current()
      if (selected) return selected
      const fallback = ctx.get('agentDefaultModel', false)?.currentSelection()
      return legacyPreset() || firstTurnDraft()?.provider === fallback?.provider ? fallback : undefined
    }
    const current = currentRoute()
    if (current === undefined) throw unavailable()
    const assertCurrent = () => {
      if (!currentOwner()) throw unavailable()
      const next = currentRoute()
      if (next?.provider !== current.provider || next.model !== current.model) throw unavailable()
    }
    if (message.content.some((block) => block.type === 'image')) {
      const info = await ctx.llm.resolveModelInfo(current.provider, current.model)
      assertCurrent()
      if (info.inputModalities !== undefined && !info.inputModalities.includes('image'))
        throw new RemoteError('session/attachment-invalid', 'The selected model does not support images.', {
          reason: 'MODEL_DOES_NOT_SUPPORT_IMAGES',
        })
    }
    const managed = permitsManagedModelScope(ctx, agent, current.model)
    const intent = managed ? await sidecar.readManagedModelIntent(id) : undefined
    const readRetryBinding = async () => {
      const recovery = await sidecar.readRecoveryState(id)
      const lookup = await sidecar.readLatestBinding(id)
      if (
        lookup?.status !== 'ok' ||
        (recovery && (recovery.kind !== 'healthy' || recovery.lastUserAction === 'rebind-blank'))
      )
        throw unavailable()
      const { binding } = lookup
      const bindingKey = modeIntentBindingKey(binding)
      if (
        current.provider !== binding.provider ||
        acpCanonicalHash16(bindingKey) !== ticket.bindingKey ||
        (managed && (!permitsManagedModelScope(ctx, agent, current.model) || intent?.bindingKey !== bindingKey)) ||
        (!managed &&
          !legacyPreset() &&
          !(firstTurnDraft()?.provider === current.provider && binding.committedPromptOrdinal === 0) &&
          !(
            canSwitchNamed?.(current.provider) &&
            acpModelSelection(current.model).kind === 'declared-model' &&
            permitsOrdinaryModelScope(ctx, agent)
          ))
      )
        throw unavailable()
      return binding
    }
    const binding = await readRetryBinding()
    assertCurrent()
    if (intent && !intent.confirmed) {
      if (!confirmPending || !isDeepStrictEqual(await sidecar.readManagedModelIntent(id), intent)) throw unavailable()
      assertCurrent()
      await confirmPending(binding.profileId, intent.optionId, intent.target)
      assertCurrent()
    }
    if (ticket.committed && (await sidecar.readDispatch(id, ticket.committed.dispatchKey))) throw unavailable()
    if (intent) {
      // Confirmation writes a new revision. It may acknowledge only this exact target and binding.
      const latest = await sidecar.readManagedModelIntent(id)
      if (
        !latest?.confirmed ||
        (intent.confirmed ? latest.revision !== intent.revision : latest.revision <= intent.revision) ||
        latest.bindingKey !== intent.bindingKey ||
        latest.optionId !== intent.optionId ||
        latest.target !== intent.target
      )
        throw unavailable()
    }
    // A successful model confirmation or dispatch lookup does not pin the ACP binding.
    await readRetryBinding()
    assertCurrent()
    // This single native insertion consumes the ticket synchronously, before another retry can enter.
    agent.followup(ticket.committed ? managedModelRetryNotice(failureSeq, { agent, retry }) : message)
  })
}
