import { readObservedEvents } from '../composition/observation-events.ts'
import type { Context } from '@deepseek-ai/cordis'
import { AsyncLocalStorage } from 'node:async_hooks'
import { isDeepStrictEqual } from 'node:util'
import type {} from '@deepseek-ai/dsh-settings'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import type { AcpHandoffTarget } from '../../contract/handoff.ts'
import { requiresAcpModelSwitchExit } from '../../contract/model-transition.ts'
import { isAcpAgentManagedModel } from '../../contract/model-selection.ts'
import { isSessionOnlyModelSelection, selectSessionModel } from '../composition/session-model-selection.ts'
import {
  changedSession,
  currentHandoffAgent,
  checkHandoffModel,
  handoffSessions,
  handoffWorkspaces,
  mainAgent,
  observeHandoffSession,
} from './destination.ts'

function same(left: unknown, right: AcpHandoffTarget) {
  return (
    !!left &&
    typeof left === 'object' &&
    'provider' in left &&
    left.provider === right.provider &&
    'model' in left &&
    left.model === right.model &&
    ('reasoningEffort' in left ? left.reasoningEffort : undefined) === right.reasoningEffort
  )
}

// Host picker saves and our compensating saves share the same revision sequence.
const restoreDefault = Symbol('restore default model')

interface PickerWrite {
  namespace: string
  initialRevision: number
  previous: object
  previousValue: unknown
  writes: (AcpHandoffTarget | typeof restoreDefault)[]
  awaitingRestore: Map<Session, AcpHandoffTarget>
  restored: Map<Session, () => Promise<void>>
  update: PromiseWithResolvers<void>
}

function knownRevision(write: PickerWrite, revision: number, value: unknown): boolean {
  if (revision === write.initialRevision) return true
  const target = write.writes[revision - write.initialRevision - 1]
  if (target === restoreDefault) return isDeepStrictEqual(value, write.previousValue)
  return target !== undefined && same(value, target)
}

/** The native picker writes the profile preference even for a provisional selection. */
export class HandoffPickerDefault {
  private pending: PickerWrite | undefined
  private closed = false
  private readonly priorChoice = new WeakMap<Session, AcpHandoffTarget>()

  constructor(
    private readonly ctx: Context,
    private readonly owns: (provider: string) => boolean,
    private readonly canSwitchNamedModel: (provider: string) => boolean,
    private readonly confirmedManagedModel?: (id: string, provider: string) => Promise<string | undefined>,
  ) {
    ctx.on('session/event', (session, event) => {
      if (event.type === 'request/header') this.priorChoice.delete(session)
      // Native child and Teams pickers persist the member's selection without changing the profile default.
      if (
        event.type !== 'model/selection' ||
        session.header.origin === 'subagent' ||
        isSessionOnlyModelSelection(session)
      )
        return
      const previous = this.pending
      this.pending = undefined
      const source = session.requestHeader()?.config
      if (!source || (!owns(source.provider) && !owns(event.data.provider))) return
      if (source.provider === event.data.provider && !this.requiresNewSession(session, event.data)) {
        this.priorChoice.set(session, event.data)
        return
      }
      const ns = ctx
        .get('configEditor', false)
        ?.entries()
        .find((entry) => entry.options.name === '@deepseek-ai/dsh-agent-default-model')?.options.id
      if (!ns) return
      const entry = ctx
        .get('settings', false)
        ?.describe({ redactSecrets: true })
        .find((item) => item.ns === ns)
      if (!entry || !entry.user || typeof entry.user !== 'object') return
      const continuing = previous?.namespace === ns && knownRevision(previous, entry.revision, entry.value)
      if (!continuing && same(entry.value, event.data)) return
      const write: PickerWrite = continuing
        ? previous
        : {
            namespace: ns,
            initialRevision: entry.revision,
            previous: entry.user,
            previousValue: entry.value,
            writes: [],
            awaitingRestore: new Map(),
            restored: new Map(),
            update: Promise.withResolvers<void>(),
          }
      // The stock picker serializes profile saves, including those from other windows.
      // Retain the baseline while the profile follows exactly those provisional writes.
      const last = write.writes.at(-1)
      if (!same(last === restoreDefault ? write.previousValue : last, event.data)) write.writes.push(event.data)
      write.update = Promise.withResolvers<void>()
      write.restored.delete(session)
      write.awaitingRestore.set(session, event.data)
      this.pending = write
    })
    ctx.on('settings/document-updated', (ns, revision) => {
      const captured = this.pending
      if (captured?.namespace === ns && revision >= captured.initialRevision + captured.writes.length)
        captured.update.resolve()
    })
    ctx.effect(() => () => {
      this.closed = true
      this.pending = undefined
    })
    ctx.on('session/disposed', (session) => {
      const captured = this.pending
      if (!captured) return
      captured.restored.delete(session)
      const removed = captured.awaitingRestore.delete(session)
      if (captured.awaitingRestore.size) return
      const resume = [...captured.restored.values()].at(-1)
      if (!resume) this.pending = undefined
      else if (removed) void resume().catch(() => this.warnRestore())
    })
  }

  /** Set the model on a newly created main session without changing the profile default. */
  async selectBlank(sessionId: string, target: AcpHandoffTarget, authorize: () => void) {
    const agent = await mainAgent(this.ctx, sessionId)
    if (agent.status !== 'idle') throw changedSession()
    const sessions = handoffSessions(this.ctx)
    const initialSeq = agent.session.seq
    await agent.runMaintenance(async (signal) => {
      const selected = await checkHandoffModel(this.ctx, target)
      using observed = await observeHandoffSession(this.ctx, agent.id, signal)
      const events = await readObservedEvents(observed)
      signal.throwIfAborted()
      authorize()
      if (
        this.closed ||
        agent.session.seq !== initialSeq ||
        !currentHandoffAgent(this.ctx, agent, observed) ||
        handoffWorkspaces(this.ctx)?.archivedSessionIds.includes(agent.id) ||
        agent.session.header.isSeeded ||
        agent.session.requestHeader() ||
        agent.inbox.nextTurn.length ||
        agent.inbox.nextStep.length ||
        events.some((event) => event.type === 'turn/start')
      )
        throw changedSession()
      selectSessionModel(agent, selected)
      await sessions.flush(agent.session)
    })
  }

  private requiresNewSession(session: Session, target: AcpHandoffTarget) {
    return requiresAcpModelSwitchExit(
      session.requestHeader()?.config,
      target,
      this.owns,
      this.ctx.get('agentPresets', false)?.presetForSession(session),
      this.canSwitchNamedModel(target.provider),
    )
  }

  async restore(sessionId: string, source: AcpHandoffTarget, target: AcpHandoffTarget, authorize: () => void) {
    const id = SessionId(sessionId)
    const agent = this.ctx.get('agents', false)?.get(id)
    if (!agent || agent.session.header.origin === 'subagent') throw changedSession()
    const current = agent.model.current()
    if (same(current, source)) return
    if (!same(current, target)) throw changedSession()
    const { session } = agent
    const selectionRevision = () =>
      this.ctx.get('acpSessionFacts', false)?.read(session).lastModelSelectionSeq ?? session.seq
    const initialRevision = selectionRevision()
    const checkOwner = () => {
      authorize()
      if (
        this.closed ||
        !currentHandoffAgent(this.ctx, agent) ||
        handoffWorkspaces(this.ctx)?.archivedSessionIds.includes(id)
      )
        throw changedSession()
    }
    const sameAgent = source.provider === target.provider
    const header = session.requestHeader()
    const used = header?.config
    if (sameAgent) {
      // Only undo an actual rejected switch, to the last used model or an
      // observed in-session choice. A legacy alias needs its bound Agent's receipt.
      if (!used || !this.requiresNewSession(session, target) || source.model === target.model) throw changedSession()
      const effort = header?.adapterDefaults?.reasoningEffort ? undefined : used.reasoningEffort
      if (
        (used.model !== source.model || source.reasoningEffort !== effort) &&
        !same(this.priorChoice.get(session), source)
      ) {
        if (
          !isAcpAgentManagedModel(used.model) ||
          source.reasoningEffort !== undefined ||
          (await this.confirmedManagedModel?.(sessionId, source.provider)) !== source.model
        )
          throw changedSession()
        checkOwner()
      }
    }
    const selected = await checkHandoffModel(this.ctx, source)
    checkOwner()
    if (
      selectionRevision() !== initialRevision ||
      !same(agent.model.current(), target) ||
      (sameAgent &&
        (session.requestHeader()?.config.model !== used?.model || !this.requiresNewSession(session, target)))
    )
      throw changedSession()
    selectSessionModel(agent, selected)
    const captured = this.pending
    if (captured && same(captured.awaitingRestore.get(agent.session), target)) {
      captured.awaitingRestore.delete(agent.session)
      // A sibling can close instead of restoring. Its teardown must use a surviving
      // caller's authorization and async context, never the Loader's transaction.
      const restoredRevision = selectionRevision()
      const resume = AsyncLocalStorage.bind(() =>
        this.finishRestore(captured, session, () => {
          checkOwner()
          if (selectionRevision() !== restoredRevision || !same(agent.model.current(), source)) throw changedSession()
        }),
      )
      captured.restored.set(agent.session, resume)
      await resume()
    }
  }

  private async finishRestore(captured: PickerWrite, session: Session, authorize: () => void) {
    const owner = captured.restored.get(session)
    if (!owner || this.pending !== captured || captured.awaitingRestore.size) return
    const update = captured.update
    await this.compensate(captured, authorize)
    if (this.pending !== captured || captured.update !== update) return
    // The settings event fires inside the native picker's HMR transaction and can only wake the waiter.
    void update.promise
      .then(() => {
        if (captured.update === update && captured.restored.get(session) === owner)
          return this.compensate(captured, authorize)
      })
      .catch(() => this.warnRestore())
  }

  private warnRestore() {
    this.ctx.logger.warn('Unable to restore the model preference after a provisional selection.')
  }

  private async compensate(captured: PickerWrite, authorize: () => void) {
    if (this.pending !== captured || captured.awaitingRestore.size) return
    const settings = this.ctx.get('settings', false)
    const current = settings?.describe({ redactSecrets: true }).find((item) => item.ns === captured.namespace)
    if (this.pending !== captured || !settings || !current) return
    const expectedRevision = captured.initialRevision + captured.writes.length
    const matches = knownRevision(captured, current.revision, current.value)
    if (!matches) {
      this.pending = undefined
      return
    }
    if (current.revision < expectedRevision || captured.writes.at(-1) === restoreDefault) return
    const restoredLength = captured.writes.push(restoreDefault)
    try {
      authorize()
      // Keep the baseline visible to later picks while the Host serializes this revision-checked save.
      await settings.replace(captured.namespace, captured.previous, current.revision)
      if (this.pending === captured && captured.writes.length === restoredLength) this.pending = undefined
    } catch (error) {
      if (this.pending === captured) this.pending = undefined
      if (!(error instanceof Error && 'code' in error && error.code === 'SETTINGS_CONFLICT')) throw error
    }
  }
}
