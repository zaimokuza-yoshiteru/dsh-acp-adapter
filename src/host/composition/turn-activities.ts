import { mcpApprovalFeedback } from './mcp-approval-feedback.ts'
import { identifiedPlanActivity } from './identified-plans.ts'
import { CodexBrowserCompletion, codexGuardianDenial } from '../../agents/codex.ts'
import { codeBuddyBashFailed, isCodeBuddyConnection } from '../../agents/codebuddy.ts'
import {
  EXTERNAL_DELEGATION_PENDING_LIMIT,
  ExternalDelegationNormalizer,
  type ExternalDelegationLiveFact,
  type ExternalDelegationObservation,
} from '../../domain/subagent/external-delegation.ts'
import { ACP_ACTIVITY_RAW_MAX, type AcpSidecar } from '../../persistence/sidecar.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'
import type { AcpPromptOptions } from '../../runtime/session/session-runtime.ts'
import { hostProgramCalls } from '../tools/program-call-receipts.ts'
import { hostFileDiff, type HostFileDiff } from '../tools/file-diff-receipts.ts'
import type { AcpProgramCalls } from '../../contract/program-calls.ts'
import { activityHostToolControlOutcome } from '../../contract/tool-control-outcome.ts'
import { acpModelConfigOption } from '../../contract/model-selection.ts'
import type { ManagedModelTurnObservation } from './managed-model-feedback.ts'
import type { HostTerminalOutcomes } from './terminal-outcomes.ts'
import type { AcpStubAgentConfig } from '../../domain/session/agent-config.ts'
import { AcpToolCallReducer, type AcpToolCallPatch, type AcpToolCallSnapshot } from './tool-call-reducer.ts'
import {
  activitiesForNotification,
  activityStatus,
  withExternalDelegations,
  isTerminalActivityStatus,
  type NormalizedActivity,
} from './notification-activities.ts'
import type { SessionLike } from '../../domain/session/current-step-admission.ts'
import type { AcpProfileRuntime } from './profile-adapter.ts'
import type { ReplySegments } from './reply-segments.ts'
import type * as acp from '@agentclientprotocol/sdk'

type Observation = { anchor: string; seq: number }
export type ApprovalFailure = { kind: 'denied' } | { kind: 'usageLimit'; retryAt: string | undefined }

interface TurnActivityHost {
  sessionId: string
  profile: AcpStubAgentConfig
  profileKind: string
  profileId: string
  runtime: Pick<AcpProfileRuntime, 'acpSessionId' | 'agentInfo' | 'configOptions' | 'toolControlOutcome'>
  storage: Pick<AcpSidecar, 'upsertActivity' | 'applyPlanActivity'>
  terminalOutcomes: HostTerminalOutcomes | undefined
  managedTurn: ManagedModelTurnObservation | undefined
  signal: AbortSignal | undefined
  session: Pick<SessionLike, 'publishPlan'> | undefined
  reply: ReplySegments
  scheduleContent(task: () => void | Promise<void>): void
  emitAgentContent(content: acp.ContentBlock, observation: Observation, messageId?: string | null): Promise<void>
  owner(): { anchor: string; offset: number }
  observe(): Observation
}

/** Reduce sparse ACP notifications into DSH rows in the same order as the streamed answer. */
export function turnActivities(host: TurnActivityHost) {
  const {
    sessionId,
    profile,
    profileKind,
    runtime,
    storage,
    terminalOutcomes,
    managedTurn,
    session,
    reply,
    scheduleContent,
    emitAgentContent,
  } = host
  let activityFallbackSeq = 0
  let activityWriteTail = Promise.resolve()
  const currentActivities = new Map<string, NormalizedActivity>()
  const visiblePlanAnchors = new Map<string, string>()
  const externalDelegations: ExternalDelegationObservation[] = []
  const delegationNormalizer = new ExternalDelegationNormalizer(profileKind)
  const externalFactsByTool = new Map<string, Map<string, ExternalDelegationLiveFact>>()
  const toolActivityBases = new Map<string, NormalizedActivity>()
  let externalFactCount = 0
  const rememberExternalFact = (fact: ExternalDelegationLiveFact): void => {
    const toolCallId = fact.sourceToolCallId
    if (toolCallId === undefined) return
    let facts = externalFactsByTool.get(toolCallId)
    if (facts === undefined) {
      if (externalFactCount >= EXTERNAL_DELEGATION_PENDING_LIMIT) return
      facts = new Map()
      externalFactsByTool.set(toolCallId, facts)
    }
    if (!facts.has(fact.vendorDelegationKey)) {
      if (externalFactCount >= EXTERNAL_DELEGATION_PENDING_LIMIT) return
      externalFactCount += 1
    }
    facts.set(fact.vendorDelegationKey, fact)
  }
  const factsForTool = (toolCallId: string): readonly ExternalDelegationLiveFact[] => [
    ...(externalFactsByTool.get(toolCallId)?.values() ?? []),
  ]
  const factFromObservation = (
    observation: ExternalDelegationObservation,
    observedAt: number,
  ): ExternalDelegationLiveFact | undefined => {
    if (observation.sourceToolCallId === undefined) return undefined
    return {
      profileKind: observation.profileKind,
      vendorDelegationKey: observation.vendorDelegationKey,
      ...(observation.vendorChildId === undefined ? {} : { vendorChildId: observation.vendorChildId }),
      sourceToolCallId: observation.sourceToolCallId,
      label: observation.label,
      status: observation.status,
      observedStartedAt: observation.timing.observedStartedAt,
      observedAt,
    }
  }
  const toolChildren = new Map<string, Map<string, NormalizedActivity>>()
  // Tool ids are session-scoped, while sparse patch state belongs to this
  // one prompt projection.  Never carry a partially observed call into a
  // later DSH turn, even if an Agent reuses its id.
  const toolCallReducer = new AcpToolCallReducer()
  const activityPositions = new Map<string, number>()
  const activityOwners = new Map<string, { anchor: string; offset: number }>()
  const withTerminalOutcome = (activity: NormalizedActivity): NormalizedActivity => {
    if (activity.kind !== 'tool' || activity.rawDetail === undefined || terminalOutcomes === undefined) return activity
    try {
      const detail = JSON.parse(activity.rawDetail) as Record<string, unknown>
      const outcome = terminalOutcomes.resolve(runtime.acpSessionId, detail.content)
      if (outcome === undefined) return activity
      const rawDetail = JSON.stringify({ ...detail, hostTerminalOutcome: outcome })
      return rawDetail === activity.rawDetail || rawDetail.length > ACP_ACTIVITY_RAW_MAX
        ? activity
        : { ...activity, rawDetail }
    } catch {
      return activity
    }
  }
  const scheduleActivity = (activity: NormalizedActivity, owner = host.owner()): void => {
    if (typeof storage.upsertActivity !== 'function') return
    activity = withTerminalOutcome(activity)
    currentActivities.set(activity.activityId, activity)
    let activityOwner = activityOwners.get(activity.activityId)
    if (activityOwner === undefined) {
      activityOwner = owner
      activityOwners.set(activity.activityId, activityOwner)
    }
    const fallbackAnchor = activityOwner.anchor
    const stableActivityId = `${fallbackAnchor}:${activity.activityId}`
    const rawPosition = activityPositions.get(activity.activityId)
    const position = rawPosition === undefined ? undefined : Math.max(0, rawPosition - activityOwner.offset)
    activityWriteTail = activityWriteTail.then(async () => {
      try {
        await storage.upsertActivity({
          ...(position === undefined ? {} : { contentIndex: position }),
          dshSessionId: sessionId,
          ownerDshSessionId: sessionId,
          promptAnchorMessageId: fallbackAnchor,
          // Tool ids are only unique within an ACP turn. Prefixing with
          // the DSH turn anchor prevents a later turn from replacing an
          // earlier row while preserving the vendor id in the suffix.
          activityId: stableActivityId,
          time: Date.now(),
          kind: activity.kind,
          ...(activity.display === undefined ? {} : { display: activity.display }),
          status: activity.status,
          presentation: activity.presentation,
          ...(activity.rawDetail === undefined ? {} : { rawDetail: activity.rawDetail }),
        })
      } catch {
        // Activity detail is a presentation aid. A malformed/overlarge
        // detail must not block the ACP turn; binding and dispatch WAL
        // failures remain fail-closed above.
      }
    })
    activityFallbackSeq += 1
  }
  // Terminal exits may precede the tool's terminal reference or arrive
  // after it. Subscribe only while this exact prompt owns its projection.
  const stopWatchingTerminalOutcomes = terminalOutcomes?.subscribe(() => {
    for (const activity of currentActivities.values()) {
      const enriched = withTerminalOutcome(activity)
      if (enriched !== activity) scheduleActivity(enriched)
    }
  })
  const settleRunningActivities = (): void => {
    // A prompt terminal (including cancellation) does not establish that
    // an Agent-owned tool stopped. Preserve reported tool terminals and
    // leave missing results explicit instead of inferring execution exit.
    for (const activity of currentActivities.values()) {
      if (activity.kind !== 'plan' && !isTerminalActivityStatus(activity.status))
        scheduleActivity({ ...activity, status: 'unfinished' })
    }
  }
  const toolStartObservations = new Map<string, { anchor: string; seq: number }>()
  const isCodexPeer = () => profileKind === 'codex' && runtime.agentInfo?.name === '@agentclientprotocol/codex-acp'
  const limitGroups = new Map<string, number>()
  const reviewDenial = (anchor: string, call: AcpToolCallSnapshot | undefined) => {
    const threadId = runtime.acpSessionId
    if (!call || !threadId || !isCodexPeer() || toolStartObservations.get(call.callId)?.anchor !== anchor) return
    return codexGuardianDenial(threadId, call)
  }
  const toolContentBoundaries = new Map<string, boolean>()
  let codexMessage:
    | {
        messageId: string | undefined
        observation: Observation
        filter: CodexBrowserCompletion
      }
    | undefined
  // Mutate the filter only on the content queue, including when the journal
  // has to decide asynchronously whether a plan starts a new row.
  const flushMessage = async (literal = false): Promise<void> => {
    if (!codexMessage) return
    const { filter, observation, messageId } = codexMessage
    codexMessage = undefined
    const text = filter.finish(literal)
    if (text) await emitAgentContent({ type: 'text', text }, observation, messageId)
  }
  const breakMessage = async (): Promise<void> => {
    if (codexMessage) await flushMessage()
    reply.breakContent()
  }
  // The queue itself holds post-dispatch notifications. The old candidate
  // remains untouched until the request is accepted, declined or uncertain.
  type Decision = 'injected' | 'promptRequired' | 'unknown'
  let pending: ((decision: Decision) => void) | undefined
  let uncertain = false
  const approvals = mcpApprovalFeedback(
    () => runtime.acpSessionId,
    () => (pending || uncertain ? undefined : host.owner().anchor),
  )
  const beginSteering = (codex: boolean) => {
    if (!codex) {
      const restore = reply.holdSteeringBoundary()
      return (decision: Decision) => {
        if (decision === 'promptRequired') restore()
      }
    }
    const gate = Promise.withResolvers<Decision>()
    pending = gate.resolve
    scheduleContent(async () => {
      const restore = reply.holdSteeringBoundary()
      const decision = await gate.promise
      if (decision === 'promptRequired') return restore()
      uncertain = decision === 'unknown'
      await flushMessage(uncertain)
      reply.breakContent()
    })
    return (decision: Decision) => {
      if (pending !== gate.resolve) return
      pending = undefined
      gate.resolve(decision)
    }
  }
  const finishMessage = (): void => {
    pending?.('unknown')
    pending = undefined
    if (profileKind === 'codex') scheduleContent(() => flushMessage())
  }
  const onUpdate = (notification: AcpSessionNotification): void => {
    const update = notification.update
    if (runtime.acpSessionId !== undefined && notification.sessionId !== runtime.acpSessionId) {
      // Child output belongs to a previously announced native child. Its
      // session-scoped tool ids, usage and settings never update the parent.
      if (profileKind === 'claude' && update.sessionUpdate === 'agent_message_chunk')
        delegationNormalizer.acceptNotification(notification, Date.now())
      return
    }
    if (update.sessionUpdate === 'usage_update' || update.sessionUpdate === 'config_option_update')
      managedTurn?.observe(notification, acpModelConfigOption(runtime.configOptions)?.currentValue)
    const observedAt = Date.now()
    const delegation = delegationNormalizer.acceptNotification(notification, observedAt)
    if (delegation !== undefined) externalDelegations.push(delegation)
    const completedFact = delegation === undefined ? undefined : factFromObservation(delegation, observedAt)
    // Only notifications behind the dispatch gate have a tentative owner.
    // Earlier notifications must keep their snapshot even if queued work lags.
    let owner = pending ? undefined : host.owner()
    if (update.sessionUpdate === 'plan_update' || update.sessionUpdate === 'plan_removed') {
      scheduleContent(() => {
        const { anchor, offset } = owner ?? host.owner()
        const row = identifiedPlanActivity(host.profileId, sessionId, notification, anchor)
        if (!row) return
        // Only a new row uses this position. Replacements keep their original
        // anchor and must leave any partial message intact.
        const position =
          update.sessionUpdate === 'plan_update' && codexMessage?.filter.hasPendingText
            ? reply.positionAfterText(codexMessage.messageId)
            : reply.position
        const contentIndex = Math.max(0, position - offset)
        activityWriteTail = activityWriteTail
          .then(async () => {
            // Each frame replaces the whole plan. A failed, empty or removed replacement cannot
            // certify the previous contents as this prompt's answer.
            visiblePlanAnchors.delete(row.activityId)
            const saved = await storage.applyPlanActivity({ ...row, contentIndex })
            if (!saved) return
            if (saved.inserted === true && update.sessionUpdate === 'plan_update') await breakMessage()
            const { display, promptAnchorMessageId } = saved.activity
            if (
              notification.sessionId === runtime.acpSessionId &&
              promptAnchorMessageId === anchor &&
              (display?.planMarkdown?.trim() || display?.plan?.some((item) => item.content.trim()))
            )
              visiblePlanAnchors.set(row.activityId, anchor)
            session?.publishPlan?.(
              saved.activity.display?.plan?.map(({ content, status }) => ({ content, status })) ?? [],
              {
                activityId: saved.activity.activityId,
                label: saved.activity.presentation,
              },
            )
          })
          .catch(() => {
            /* Presentation writes must not interrupt the Agent's turn. */
          })
        return activityWriteTail
      })
      return
    }
    const responseObservation = host.observe()
    if (!owner) {
      // Preserve receipt order while resolving the anchor after ACK or rollback.
      scheduleContent(() => {
        owner = host.owner()
        responseObservation.anchor = owner.anchor
      })
    }
    if (completedFact !== undefined) rememberExternalFact(completedFact)
    const isToolUpdate = update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
    const toolId =
      isToolUpdate && typeof update.toolCallId === 'string'
        ? update.toolCallId
        : `fallback:${String(activityFallbackSeq + 1)}`
    let toolCall: AcpToolCallSnapshot | undefined
    if (isToolUpdate) {
      const program = (update as typeof update & { [hostProgramCalls]?: AcpProgramCalls | null })[hostProgramCalls]
      const file = (update as typeof update & { [hostFileDiff]?: HostFileDiff | null })[hostFileDiff]
      const patch: AcpToolCallPatch = {
        callId: toolId,
        ...(update.title === undefined ? {} : { title: update.title }),
        ...(update.name === undefined ? {} : { name: update.name }),
        ...(update.kind === undefined ? {} : { kind: update.kind }),
        ...(update.status === undefined
          ? {}
          : {
              status:
                isCodeBuddyConnection(profile, runtime.agentInfo?.name) && codeBuddyBashFailed(update)
                  ? 'failed'
                  : update.status,
            }),
        ...(update.rawInput === undefined ? {} : { rawInput: update.rawInput }),
        ...(update.rawOutput === undefined ? {} : { rawOutput: update.rawOutput }),
        ...(program !== undefined || update.rawOutput !== undefined ? { hostProgramCalls: program ?? null } : {}),
        ...(file !== undefined || update.rawOutput !== undefined ? { hostFileDiff: file ?? null } : {}),
        ...(update.locations === undefined ? {} : { locations: update.locations }),
        ...(update.content === undefined ? {} : { content: update.content }),
      }
      toolCall = toolCallReducer.apply(patch, { externalSignalAborted: host.signal?.aborted === true })
      const terminal = isTerminalActivityStatus(activityStatus(toolCall.status))
      const previousTerminal = toolContentBoundaries.get(toolId)
      if (previousTerminal === undefined || (previousTerminal && !terminal)) {
        // Only a new lifecycle splits the stream. A first-seen terminal patch
        // has an insertion point but cannot prove when the operation began.
        scheduleContent(() => {
          if (!terminal)
            toolStartObservations.set(toolId, {
              anchor: activityOwners.get(`tool:${toolId}`)?.anchor ?? responseObservation.anchor,
              seq: responseObservation.seq,
            })
          return breakMessage()
        })
      }
      toolContentBoundaries.set(toolId, terminal)
    }
    if (toolCall !== undefined) {
      const terminal = activityStatus(toolCall.status)
      if (terminal === 'completed' || terminal === 'failed' || terminal === 'cancelled') {
        for (const fact of delegationNormalizer.resolveToolCall(toolId, terminal, observedAt))
          rememberExternalFact(fact)
      } else {
        for (const fact of delegationNormalizer.liveForToolCall(toolId)) rememberExternalFact(fact)
      }
    }
    if (toolCall === undefined && completedFact?.sourceToolCallId !== undefined) {
      const sourceToolCallId = completedFact.sourceToolCallId
      scheduleContent(() => {
        const base = toolActivityBases.get(sourceToolCallId)
        const current = base === undefined ? undefined : currentActivities.get(base.activityId)
        if (base === undefined || current === undefined) return
        scheduleActivity(withExternalDelegations({ ...base, status: current.status }, factsForTool(sourceToolCallId)))
      })
    }
    const externalFacts = toolCall === undefined ? [] : factsForTool(toolId)
    const claudeMeta = notification.update._meta?.claudeCode
    const claudeTool =
      profileKind === 'claude' &&
      runtime.agentInfo?.name === '@agentclientprotocol/claude-agent-acp' &&
      typeof claudeMeta === 'object' &&
      claudeMeta !== null &&
      'toolName' in claudeMeta
        ? claudeMeta.toolName
        : undefined
    const toolSource =
      (claudeTool === 'Bash' || claudeTool === 'Edit' || claudeTool === 'Write') &&
      toolCall?.kind === (claudeTool === 'Bash' ? 'execute' : 'edit') &&
      (toolCall?.name == null || toolCall.name === claudeTool)
        ? (`claude:${claudeTool}` as const)
        : undefined
    const normalized = activitiesForNotification(
      notification,
      `${String(notification.sessionId)}:${String(activityFallbackSeq + 1)}`,
      toolCall,
      externalFacts,
      toolSource,
      isToolUpdate ? runtime.toolControlOutcome?.(toolId) : undefined,
    )
    if (toolCall !== undefined) {
      // Child ids include the content slot and kind. Replacing its kind or
      // removing a slot settles the old row before the new rows are written.
      const nextChildren = new Map(normalized.filter((row) => row.kind !== 'tool').map((row) => [row.activityId, row]))
      const status = activityStatus(toolCall.status)
      for (const previous of toolChildren.get(toolId)?.values() ?? []) {
        if (!nextChildren.has(previous.activityId) && !isTerminalActivityStatus(previous.status)) {
          scheduleContent(() =>
            scheduleActivity({ ...previous, status: isTerminalActivityStatus(status) ? status : 'completed' }),
          )
        }
      }
      toolChildren.set(toolId, nextChildren)
    }
    scheduleContent(async () => {
      const plan = normalized.find((activity) => activity.kind === 'plan')?.display?.plan
      if (plan !== undefined) session?.publishPlan?.(plan)
      for (let activity of normalized) {
        if (activity.kind === 'tool' && toolCall !== undefined) {
          // Use only the authenticated peer's paired review records. A live hint
          // cannot settle a turn, send a second prompt or grant any permission.
          const failure = activity.status === 'failed' && reviewDenial(responseObservation.anchor, toolCall)
          if (failure && failure.limit) {
            const group = limitGroups.get(failure.turnId) ?? limitGroups.size + 1
            limitGroups.set(failure.turnId, group)
            activity = {
              ...activity,
              display: { ...activity.display, codexReviewLimit: { group, retryAt: failure.retryAt } },
            }
          }
          const originalOwner = activityOwners.get(activity.activityId)
          if (activity.status === 'failed' && (!originalOwner || originalOwner.anchor === responseObservation.anchor)) {
            const mcpApproval = approvals.forFailure(toolCall, responseObservation.anchor)
            if (mcpApproval) activity = { ...activity, display: { ...activity.display, mcpApproval } }
          }
          toolActivityBases.set(toolId, activity)
        }
        const parentOwner = isToolUpdate ? activityOwners.get(`tool:${toolId}`) : undefined
        if (!activityOwners.has(activity.activityId) && parentOwner !== undefined)
          activityOwners.set(activity.activityId, parentOwner)
        if (!activityPositions.has(activity.activityId)) {
          // A tool's detail rows are nested under its original call;
          // late output must not split an unrelated streaming sentence.
          const parentPosition = isToolUpdate ? activityPositions.get(`tool:${toolId}`) : undefined
          if (parentPosition === undefined && !isToolUpdate) await breakMessage()
          activityPositions.set(activity.activityId, parentPosition ?? reply.position)
        }
        scheduleActivity(activity, owner)
      }
    })
    if (update.sessionUpdate === 'agent_message_chunk') {
      const { content, messageId } = update
      if (isCodexPeer() && notification.sessionId === runtime.acpSessionId && content.type === 'text') {
        scheduleContent(async () => {
          if (uncertain) return emitAgentContent(content, responseObservation, messageId)
          // Match ReplySegments.delta: omitted ids continue the last known message.
          if (
            codexMessage !== undefined &&
            messageId != null &&
            codexMessage.messageId !== undefined &&
            codexMessage.messageId !== messageId
          ) {
            // The previous id might have occurred only on filtered text.
            await breakMessage()
          }
          const id = messageId ?? codexMessage?.messageId
          const filter = codexMessage?.filter ?? new CodexBrowserCompletion()
          codexMessage = { messageId: id, observation: responseObservation, filter }
          const text = filter.push(content.text)
          if (text) await emitAgentContent({ ...content, text }, responseObservation, id)
        })
      } else {
        scheduleContent(async () => {
          if (codexMessage) await flushMessage()
          await emitAgentContent(content, responseObservation, messageId)
        })
      }
    } else if (update.sessionUpdate === 'agent_thought_chunk') {
      const thought = update.content
      scheduleContent(async () => {
        if (codexMessage) await flushMessage()
        reply.thought(thought, update.messageId)
      })
    }
  }
  const finishExternalDelegations = (): void => {
    const refreshed = new Set<string>()
    for (const fact of delegationNormalizer.finishPrompt(Date.now())) {
      const toolCallId = fact.sourceToolCallId
      if (toolCallId === undefined) continue
      const previous = externalFactsByTool.get(toolCallId)?.get(fact.vendorDelegationKey)
      rememberExternalFact(fact)
      // A terminal tool already marked all pending children unfinished. Refresh that row once,
      // but preserve every visible transition and its revision when the tool is still running.
      if (refreshed.has(toolCallId) && previous?.status === fact.status && previous.label === fact.label) continue
      refreshed.add(toolCallId)
      const base = toolActivityBases.get(toolCallId)
      const current = base === undefined ? undefined : currentActivities.get(base.activityId)
      if (base === undefined || current === undefined) continue
      scheduleActivity(withExternalDelegations({ ...base, status: current.status }, factsForTool(toolCallId)))
    }
  }

  const reviewReply: NonNullable<AcpPromptOptions['onReviewReply']> = ({
    requestId,
    toolCallId,
    judgment,
    scope,
    reply: decision,
    operation,
    detail,
    reason,
    alternative,
  }) => {
    scheduleContent(() => {
      const activityId = `review-decision:${requestId}`
      const owner = activityOwners.get(`tool:${toolCallId}`)
      if (owner && !activityOwners.has(activityId)) activityOwners.set(activityId, owner)
      if (!activityPositions.has(activityId))
        activityPositions.set(activityId, activityPositions.get(`tool:${toolCallId}`) ?? reply.position)
      scheduleActivity({
        activityId,
        kind: 'review-decision',
        status: decision === 'withdrawn' ? 'cancelled' : 'completed',
        presentation: decision,
        rawDetail: JSON.stringify({ judgment, scope, operation, detail, reason, alternative }),
      })
    })
  }
  function failedTools() {
    return [...currentActivities.values()].filter((activity) => {
      if (activity.kind !== 'tool' || activity.status !== 'failed') return false
      const anchor = activityOwners.get(activity.activityId)?.anchor
      if (anchor === undefined || activity.rawDetail === undefined) return true
      try {
        // A Host-proven deferred wait is a control reply, not a tool failure.
        return (
          activityHostToolControlOutcome(JSON.parse(activity.rawDetail), {
            ownerDshSessionId: sessionId,
            promptAnchorMessageId: anchor,
            activityId: `${anchor}:${activity.activityId}`,
            status: activity.status,
          }) === undefined
        )
      } catch {
        return true
      }
    })
  }
  return {
    onUpdate,
    isCodexPeer,
    beginSteering,
    finishMessage,
    reviewReply,
    observePermission: approvals.observe,
    failedTools,
    approvalFailure(anchor: string, failures?: readonly NormalizedActivity[]): ApprovalFailure | undefined {
      // The activity map already coalesces duplicate patches by call ID.
      const deniedTurns = new Map<string, { count: number; limit: boolean; retryAt: string | undefined }>()
      for (const { activityId } of failures ?? failedTools()) {
        if (!activityId.startsWith('tool:') || activityOwners.get(activityId)?.anchor !== anchor) continue
        const id = activityId.slice('tool:'.length)
        const denial = reviewDenial(anchor, toolCallReducer.get(id))
        if (!denial) continue
        const previous = deniedTurns.get(denial.turnId)
        deniedTurns.set(denial.turnId, {
          count: (previous?.count ?? 0) + 1,
          limit: denial.limit && (previous?.limit ?? true),
          retryAt: !previous || previous.retryAt === denial.retryAt ? denial.retryAt : undefined,
        })
      }
      // Only attribute a cause when independent reviews in one turn agree.
      for (const turn of deniedTurns.values()) {
        if (turn.count < 2) continue
        if (deniedTurns.size === 1 && turn.limit) return { kind: 'usageLimit', retryAt: turn.retryAt }
        return { kind: 'denied' }
      }
    },
    scheduleActivity,
    stopWatchingTerminalOutcomes,
    finishExternalDelegations,
    settleRunningActivities,
    externalDelegations,
    hasVisiblePlan: (anchor: string) => [...visiblePlanAnchors.values()].includes(anchor),
    ownerOf: (id: string) => activityOwners.get(id)?.anchor,
    toolStart: (id: string) => toolStartObservations.get(id),
    written: () => activityWriteTail,
  }
}
