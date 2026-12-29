import { z } from 'zod'
import type { AcpTransferLocation } from '../../contract/handoff.ts'
import type { AcpPlanOwner } from '../../contract/identified-plan.ts'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import type { AcpActivityPresentation } from '../policy/activity-presentation.ts'
import { acpReplayPayloadOf, acpReplayPayloadSchema } from './acp-replay-payload.ts'
import type { ModelContextSnapshot } from './model-context-snapshots.ts'
import { isAutoResumeMessage } from '../../contract/message-source.ts'
import { EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER } from '../../contract/external-subagent.ts'
import { firstTurnOptionsForModel, firstTurnOptionsRecord, firstTurnOptionsSchema } from './first-turn-options.ts'
import { delegationInteractionRecord, delegationInteractions } from '../../contract/delegation.ts'
import { unsentModelSwitchRecord, unsentModelSwitchSchema } from './unsent-model-switch.ts'

export interface SessionEventLike {
  readonly type: string
  /** Exact native inherited prefix length; absence must not be inferred as an empty seed. */
  readonly inheritedEventCount?: number
  readonly seq: number
  readonly ignorable?: boolean
  readonly data: unknown
}

const stepSchema = z.object({
  turn: z.number(),
  step: z.number(),
  startSeq: z.number(),
  messageIds: z.array(z.string()),
  directInput: z.object({ id: z.string(), seq: z.number() }).nullable().optional(),
})

/** ACP-only execution facts; the host owns folding, persistence and invalidation. */
export const sessionFactsSchema = z.object({
  ownerSessionId: z.string().optional(),
  latestOwnResumeId: z.string().optional(),
  autoResume: z.object({ messageId: z.string(), delivered: z.literal(true).optional() }).optional(),
  turnOpen: z.boolean(),
  lastTurnSettled: z.boolean(),
  turnSeen: z.boolean(),
  hasSemanticHistory: z.boolean(),
  priorSemanticHistory: z.boolean(),
  /** A completed local turn carried history before any model request was recorded. */
  completedWithoutModel: z.boolean(),
  openSteps: z.array(stepSchema),
  inheritedRemaining: z.number().int().nonnegative(),
  externalSubagent: z.boolean(),
  forkReplay: acpReplayPayloadSchema.nullable(),
  /** This session, not an inherited prefix, committed an ACP-produced answer. */
  acpReplaySeen: z.boolean(),
  /** The only provider this session's own requests were routed to; null before any, '' once they differ. */
  soleRequestProvider: z.string().nullable(),
  /** Sequence of the latest choice made by this session, excluding fork-inherited choices. */
  lastModelSelectionSeq: z.number().int().nonnegative().optional(),
  firstTurnOptions: firstTurnOptionsSchema.optional(),
  delegationInteraction: z.enum(delegationInteractions).nullable().optional(),
  legacyToolEnvironment: z.literal(true).optional(),
  followedEnvironmentId: z.string().min(1).optional(),
  preselectionRevision: z.number().int().positive().optional(),
  unsentModelSwitch: unsentModelSwitchSchema.extend({ failureSeq: z.number().int().nonnegative() }).optional(),
})
export type SessionFacts = z.infer<typeof sessionFactsSchema>

export function initialSessionFacts(inheritedEventCount = 0, ownerSessionId?: string): SessionFacts {
  return {
    ...(ownerSessionId && { ownerSessionId }),
    turnOpen: false,
    lastTurnSettled: false,
    turnSeen: false,
    hasSemanticHistory: false,
    priorSemanticHistory: false,
    completedWithoutModel: false,
    openSteps: [],
    inheritedRemaining: inheritedEventCount,
    externalSubagent: false,
    forkReplay: null,
    acpReplaySeen: false,
    soleRequestProvider: null,
  }
}

/** Cleared choices must be absent for the Host's lossless JSON checkpoint. */
function withFirstTurnOptions(
  state: SessionFacts,
  seq: number,
  options?: SessionFacts['firstTurnOptions'],
): SessionFacts {
  const { firstTurnOptions: _previous, ...rest } = state
  return { ...rest, preselectionRevision: seq + 1, ...(options && { firstTurnOptions: options }) }
}

const semanticEventTypes = ['user/message', 'assistant/message', 'tool/call', 'tool/result', 'request/header']

export function isSemanticSessionEvent(event: SessionEventLike): boolean {
  return semanticEventTypes.includes(event.type)
}

/** One committed event; unrelated events retain identity and no transcript is cached. */
export function applySessionFact(previous: SessionFacts, event: SessionEventLike): SessionFacts {
  let state = previous
  if (event.type === 'agent/inbox/spliced' && state.inheritedRemaining === 0) {
    const inputs = (event.data as { inserted?: { id?: unknown }[] } | null)?.inserted
    const latest = Array.isArray(inputs) ? inputs.findLast(isAutoResumeMessage) : undefined
    if (typeof latest?.id === 'string') state = { ...state, latestOwnResumeId: latest.id }
  }
  if (event.type === delegationInteractionRecord && event.ignorable === true && state.inheritedRemaining === 0) {
    const result = sessionFactsSchema.shape.delegationInteraction.safeParse(
      (event.data as { interaction?: unknown } | null)?.interaction,
    )
    if (result.success && result.data !== undefined) return { ...state, delegationInteraction: result.data }
  }
  if (event.type === firstTurnOptionsRecord && event.ignorable === true && !state.inheritedRemaining) {
    const parsed = firstTurnOptionsSchema.safeParse(event.data)
    if (parsed.success) return withFirstTurnOptions(state, event.seq, parsed.data.consumed ? undefined : parsed.data)
  }
  if (
    state.firstTurnOptions &&
    (acpReplayPayloadOf(event) !== undefined ||
      event.type === 'workspace-root/change' ||
      (event.type === 'model/selection' &&
        (event.data as { provider?: string } | null)?.provider !== state.firstTurnOptions.provider))
  )
    state = withFirstTurnOptions(state, event.seq)
  if (state.firstTurnOptions && event.type === 'model/selection') {
    const next = firstTurnOptionsForModel(state.firstTurnOptions, (event.data as { model?: string } | null)?.model)
    if (next !== state.firstTurnOptions) state = withFirstTurnOptions(state, event.seq, next)
  }
  if (
    state.unsentModelSwitch !== undefined &&
    ['turn/start', 'agent/inbox/spliced', 'user/message', 'request/header', 'workspace-root/change'].includes(
      event.type,
    )
  ) {
    const { unsentModelSwitch: _settled, ...rest } = state
    state = rest
  }
  if (event.type === unsentModelSwitchRecord && event.ignorable === true && state.inheritedRemaining === 0) {
    const data = unsentModelSwitchSchema.safeParse(event.data)
    if (
      data.success &&
      state.turnOpen &&
      state.openSteps.some(({ turn, step }) => turn === data.data.turn && step === data.data.step)
    )
      return { ...state, unsentModelSwitch: { ...data.data, failureSeq: event.seq } }
  }
  if (state.inheritedRemaining > 0)
    state = {
      ...state,
      inheritedRemaining: state.inheritedRemaining - 1,
      forkReplay: acpReplayPayloadOf(event) ?? (isSemanticSessionEvent(event) ? null : state.forkReplay),
    }
  if (previous.inheritedRemaining === 0) {
    const resume = state.autoResume
    if (
      resume &&
      (event.type === 'turn/start' ||
        event.type === 'workspace-root/change' ||
        event.type === 'model/selection' ||
        (event.type === 'user/message' &&
          (event.data as { source?: { kind?: string } } | null)?.source?.kind === 'user'))
    ) {
      const { autoResume: _cleared, ...rest } = state
      state = rest
    }
    const marker = !state.acpReplaySeen || resume ? acpReplayPayloadOf(event) : undefined
    if (marker) {
      if (!state.acpReplaySeen) state = { ...state, acpReplaySeen: true }
      if (
        resume &&
        state.turnOpen &&
        marker.ownerDshSessionId === state.ownerSessionId &&
        marker.activityAnchorMessageId === resume.messageId &&
        state.soleRequestProvider === `acp-${marker.profileId}`
      )
        state = { ...state, autoResume: { ...resume, delivered: true } }
    }
  }
  if (event.type === 'request/header' && previous.inheritedRemaining === 0 && state.soleRequestProvider !== '') {
    const header = (event.data as { header?: { config?: { provider?: unknown } } } | null)?.header
    const provider = typeof header?.config?.provider === 'string' ? header.config.provider : ''
    if (state.soleRequestProvider !== provider)
      state = { ...state, soleRequestProvider: state.soleRequestProvider === null ? provider : '' }
  }
  if (event.type === 'model/selection' && previous.inheritedRemaining === 0)
    state = { ...state, lastModelSelectionSeq: event.seq }
  if (event.type === 'turn/start')
    return {
      ...state,
      turnOpen: true,
      turnSeen: true,
      lastTurnSettled: !state.turnOpen && state.lastTurnSettled,
      priorSemanticHistory: state.hasSemanticHistory,
    }
  if (event.type === 'turn/end') {
    const reason = (event.data as { reason?: { kind?: string; reason?: { kind?: string } } } | null)?.reason
    return {
      ...state,
      turnOpen: false,
      // Mirror the optional Host worker's interrupted-turn predicate at dequeue time.
      lastTurnSettled:
        previous.inheritedRemaining === 0 &&
        reason?.kind !== 'interrupted' &&
        !(reason?.kind === 'aborted' && reason.reason?.kind === 'disposed'),
      completedWithoutModel:
        state.completedWithoutModel ||
        (previous.inheritedRemaining === 0 &&
          state.hasSemanticHistory &&
          state.soleRequestProvider === null &&
          reason?.kind === 'completed'),
    }
  }
  const data = typeof event.data === 'object' && event.data !== null ? (event.data as Record<string, unknown>) : {}
  // A session keeps following the recorded environment even when regrouped.
  if (event.type === 'environment/change' && typeof data.id === 'string' && data.id)
    return { ...state, followedEnvironmentId: data.id }
  // Pre-0.3 SSH selections used environment. DSH now reads only host and would
  // otherwise interpret such an event as local. Track only the last selection.
  if (event.type === 'workspace-root/change') {
    if (data.environment != null && data.host === undefined)
      return state.legacyToolEnvironment ? state : { ...state, legacyToolEnvironment: true }
    if (!state.legacyToolEnvironment) return state
    const { legacyToolEnvironment: _cleared, ...rest } = state
    return rest
  }
  if (event.type === 'subagent/descriptor' && previous.inheritedRemaining === 0)
    return {
      ...state,
      externalSubagent:
        data.version === SUBAGENT_DESCRIPTOR_VERSION &&
        data.mode === 'one-shot' &&
        data.provider === EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER,
    }
  if (
    (event.type === 'step/start' || event.type === 'step/end') &&
    typeof data.turn === 'number' &&
    typeof data.step === 'number'
  ) {
    const openSteps = state.openSteps.filter((step) => step.turn !== data.turn || step.step !== data.step)
    if (event.type === 'step/start')
      openSteps.push({ turn: data.turn, step: data.step, startSeq: event.seq, messageIds: [] })
    return { ...state, openSteps }
  }
  if (event.type === 'user/message' && typeof data.id === 'string' && data.id.length > 0) {
    const id = data.id
    const step = state.openSteps.at(-1)
    if (
      previous.inheritedRemaining === 0 &&
      state.turnOpen &&
      step &&
      step.directInput === undefined &&
      isAutoResumeMessage(data)
    )
      state = { ...state, autoResume: { messageId: id } }
    state = {
      ...state,
      openSteps: state.openSteps.map((step) =>
        step.messageIds.includes(id)
          ? step
          : {
              ...step,
              messageIds: [...step.messageIds, id],
              ...((data.source as { kind?: unknown } | undefined)?.kind === 'user'
                ? { directInput: step.directInput === undefined ? { id, seq: event.seq } : null }
                : {}),
            },
      ),
    }
  }
  if (isSemanticSessionEvent(event)) {
    if (!state.hasSemanticHistory)
      state = {
        ...state,
        hasSemanticHistory: true,
        priorSemanticHistory: state.turnSeen ? state.priorSemanticHistory : true,
      }
  }
  return state
}

/** Live read face backed by native Session and projection services, not a log copy. */
export interface SessionLike {
  /** Current external tool execution location. Read again at transport dispatch. */
  readonly transferLocation?: AcpTransferLocation | undefined
  /** Validate completed, visible source messages against the live DSH surface; recheck before delivery. */
  historyContinuationGuard?(
    reply: {
      replyId: string
      replyText: string
      markerHash: string
      userId?: string
      currentIds: readonly string[]
      stepStartSeq: number
    },
    signal?: AbortSignal,
  ): Promise<(() => boolean) | undefined>
  firstTurnAcpRoute?(provider: string): boolean
  firstTurnAcpModel?(provider: string): string | undefined
  writeFirstTurnOptions?(options: z.infer<typeof firstTurnOptionsSchema>): void
  readCommittedModelRetry?(
    failureSeq: number,
    signal?: AbortSignal,
    noticeId?: string,
  ): Promise<
    | {
        input: import('@deepseek-ai/dsh-llm').UserMessage
        ticket: z.infer<typeof unsentModelSwitchSchema>
        confirmedModel?: (bindingKey: string, ordinal: number) => boolean
      }
    | undefined
  >
  recordUndispatchedModelInput?(ticket: z.infer<typeof unsentModelSwitchSchema>): void
  /** Verify both the native selection and the composed stock main-conversation scope. */
  managedModelRoute?(provider: string, source?: 'selected' | 'committed'): boolean
  /** A stored named route is independent of a new native picker selection. */
  committedNamedModel?(provider: string): boolean
  /** Observe committed directory changes without treating them as user steering. */
  watchWorkingDirectory?(listener: (cwd: string) => void): () => void
  /** Observe pending next-step user input without claiming or copying the inbox. */
  watchSteering?(listener: () => void): () => void
  /** Release a suspended execution if native admission ends its owning turn. */
  watchTurnEnd?(listener: () => void): () => void
  watchRouteChange?(provider: string, listener: () => Promise<void>): () => void
  /** Capture a native Agent cancellation action for the exact admitted DSH step.
   * ACP uses it only after a confirmed remote `cancelled` response and after
   * the partial response has crossed the stream consumer boundary. */
  captureRemoteCancelledTurn?(scope: {
    readonly turn: number
    readonly step: number
    readonly startSeq: number
  }): (() => boolean) | undefined
  planReplayAnchor?(profileId: string, agentSessionId: string): string | undefined
  /** Publish an observed Agent plan through the optional native todo projection. */
  publishPlan?(plan: NonNullable<AcpActivityPresentation['plan']>, owner?: AcpPlanOwner): void
  /** Original host object used to match disposal, even when this read face is recreated. */
  readonly identity?: object
  /** Effective execution directory owned by DSH's workingDirectory service.
   * Missing directory state must fail closed; header.cwd is the immutable project origin. */
  readonly workingDirectory?: string | undefined
  readonly header?: {
    readonly id?: string
    readonly cwd?: string
    readonly parentSession?: string
    readonly origin?: string
    readonly isSeeded?: boolean
    readonly delegationDepth?: number
  }
  /** Exact native inherited prefix length; absence must not be inferred as an empty seed. */
  readonly inheritedEventCount?: number
  readonly seq: number
  readonly facts: SessionFacts
  /** Current effective DSH model-facing snapshots, without replaying ordinary history. */
  currentModelContextSnapshots?(): readonly ModelContextSnapshot[]
  append?(type: string, data: unknown): unknown
}
