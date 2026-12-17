import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { SessionId } from '@deepseek-ai/dsh-session'
import { RemoteError, type Principal } from '@deepseek-ai/dsh-typert-protocol'
import {
  acpCanonicalHash16,
  modeIntentBindingKey,
  type AcpBindingData,
  type AcpManagedModelIntent,
  type AcpSidecar,
} from '../../persistence/sidecar.ts'
import { observedLength } from './observation-events.ts'
import { serviceIdentity } from './service-identity.ts'
import { managedModelRetryNotice, matchesRetryInput, readModelRetry } from './managed-model-resend.ts'
import { permitsManagedModelScope, permitsOrdinaryModelScope } from './managed-model.ts'
import { acpModelSelection } from '../../contract/model-selection.ts'
import { readSessionFacts } from './session-facts.ts'

interface NamedConfirmation {
  expected?: { provider: string; model: string }
  allowed(): boolean
  verify?: (
    binding: AcpBindingData,
    owner: object,
    target: { provider: string; model: string },
    signal: AbortSignal,
    current: () => boolean,
  ) => Promise<void>
}

// A log record identifies the input, but must never authorize a future model change.
// Reopening the chat, changing the selection or restarting the Host requires another confirmation.
const confirmedInputs = new WeakMap<
  object,
  {
    sidecar: AcpSidecar
    session: object
    head: number
    failureSeq: number
    bindingKey: string
    ordinal: number
  }
>()

/** A resend re-admits the original Host message; the Agent checks its model again before dispatch. */
export async function retryModelSwitchInput(
  ctx: Context,
  sidecar: AcpSidecar,
  sessionId: string,
  failureSeq: number,
  principal: Principal | undefined,
  authorized: () => boolean,
  signal: AbortSignal,
  confirmPending?: (profile: string, intent: AcpManagedModelIntent) => Promise<void>,
  canSwitchNamed?: (provider: string) => boolean,
  confirmation?: NamedConfirmation,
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
    const firstTurnDraft = () =>
      ticket.committed && !agent.session.header.isSeeded && permitsOrdinaryModelScope(ctx, agent)
        ? readSessionFacts(ctx, agent.session).firstTurnOptions
        : undefined
    const currentRoute = () => {
      const selected = agent.model.current()
      if (selected) return selected
      const fallback = ctx.get('agentDefaultModel', false)?.currentSelection()
      return firstTurnDraft()?.provider === fallback?.provider ? fallback : undefined
    }
    const current = currentRoute()
    if (current === undefined) throw unavailable()
    // Another window may have switched the model before this request reached the Host.
    // Without an explicit destination a new ticket can only retry its original route.
    const expected = confirmation?.expected ?? ticket.modelConfirmation
    if (expected && (expected.provider !== current.provider || expected.model !== current.model)) throw unavailable()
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
    const target = ticket.modelConfirmation
    const sameTarget = target && current.provider === target.provider && current.model === target.model
    if (confirmation?.verify && (!sameTarget || !ticket.committed || !confirmation.allowed())) throw unavailable()
    // An older ticket has no reason. Only probe the same owned, healthy binding.
    // The actual pre-dispatch check will classify a legacy failure if it recurs.
    if (
      confirmation &&
      ticket.committed &&
      !managed &&
      !canSwitchNamed?.(current.provider) &&
      permitsOrdinaryModelScope(ctx, agent) &&
      acpModelSelection(current.model).kind === 'declared-model'
    ) {
      const bound = await sidecar.readLatestBinding(id)
      const recovery = await sidecar.readRecoveryState(id)
      assertCurrent()
      if (
        bound?.status !== 'ok' ||
        bound.binding.provider !== current.provider ||
        acpCanonicalHash16(modeIntentBindingKey(bound.binding)) !== ticket.bindingKey ||
        (recovery && (recovery.kind !== 'healthy' || recovery.lastUserAction === 'rebind-blank'))
      )
        throw unavailable()
      if (bound.binding.committedPromptOrdinal > 0) {
        if (await sidecar.hasUncertainDispatch(id)) throw unavailable()
        assertCurrent()
        await ctx.llm.listModels(current.provider)
        assertCurrent()
        if (sameTarget && !canSwitchNamed?.(current.provider))
          throw new RemoteError('session/agent-busy', 'The Agent model catalog is unavailable.', {
            reason: 'MODEL_CONFIRMATION_REQUIRED',
          })
      }
    }
    const binding = await readRetryBinding()
    assertCurrent()
    let confirmedModel: ((key: string, ordinal: number) => boolean) | undefined
    if (sameTarget) {
      const previous = session.requestHeader()?.config
      if (
        !ticket.committed ||
        !confirmation?.allowed() ||
        managed ||
        !permitsOrdinaryModelScope(ctx, agent) ||
        previous?.provider !== target.provider ||
        previous.model !== target.model ||
        !canSwitchNamed?.(current.provider) ||
        binding.committedPromptOrdinal <= 0 ||
        (await sidecar.hasUncertainDispatch(id))
      )
        throw unavailable()
      assertCurrent()
      const key = modeIntentBindingKey(binding)
      const ordinal = binding.committedPromptOrdinal
      if (confirmation.verify) {
        confirmedInputs.delete(agent)
        await confirmation.verify(binding, session, target, AbortSignal.any([signal, maintenanceSignal]), () => {
          assertCurrent()
          return confirmation.allowed() && permitsOrdinaryModelScope(ctx, agent)
        })
        const latest = await readRetryBinding()
        if (
          modeIntentBindingKey(latest) !== key ||
          latest.committedPromptOrdinal !== ordinal ||
          (await sidecar.hasUncertainDispatch(id)) ||
          (await sidecar.readDispatch(id, ticket.committed.dispatchKey)) ||
          !confirmation.allowed()
        )
          throw unavailable()
        assertCurrent()
        confirmedInputs.set(agent, { sidecar, session, head, failureSeq, bindingKey: key, ordinal })
        return
      }
      const proof = confirmedInputs.get(agent)
      if (
        proof?.sidecar !== sidecar ||
        proof.session !== session ||
        proof.head !== head ||
        proof.failureSeq !== failureSeq ||
        proof.bindingKey !== key ||
        proof.ordinal !== ordinal
      )
        throw new RemoteError('session/agent-busy', 'Confirm the model before resending this input.', {
          reason: 'MODEL_CONFIRMATION_REQUIRED',
        })
      confirmedModel = (actualKey, actualOrdinal) =>
        actualKey === key && actualOrdinal === ordinal && confirmation.allowed() && authorized()
    }
    if (intent && !intent.confirmed) {
      if (!confirmPending) throw unavailable()
      await confirmPending(binding.profileId, intent)
      assertCurrent()
    }
    if (ticket.committed && (await sidecar.readDispatch(id, ticket.committed.dispatchKey))) throw unavailable()
    if (intent) {
      // A queued original confirmation advances once. Retrying a failed write also saves a new pending revision.
      const latest = await sidecar.readManagedModelIntent(id)
      if (
        !latest?.confirmed ||
        (intent.confirmed
          ? latest.revision !== intent.revision
          : latest.revision !== intent.revision + 1 && latest.revision !== intent.revision + 2) ||
        latest.bindingKey !== intent.bindingKey ||
        latest.optionId !== intent.optionId ||
        latest.target !== intent.target
      )
        throw unavailable()
    }
    // A successful model confirmation or dispatch lookup does not pin the ACP binding.
    const latestBinding = await readRetryBinding()
    assertCurrent()
    if (confirmedModel && !confirmedModel(modeIntentBindingKey(latestBinding), latestBinding.committedPromptOrdinal))
      throw unavailable()
    confirmedInputs.delete(agent)
    // This single native insertion consumes the ticket synchronously, before another retry can enter.
    agent.followup(
      ticket.committed
        ? managedModelRetryNotice(failureSeq, { agent, retry: confirmedModel ? { ...retry, confirmedModel } : retry })
        : message,
    )
  })
}
