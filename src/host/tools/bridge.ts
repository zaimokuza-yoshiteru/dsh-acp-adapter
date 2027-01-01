import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-tools'
import {
  TOOL_ABORTED_BEFORE_DISPATCH,
  ToolBatchExecutionError,
  ToolRegistryUnavailableError,
} from '@deepseek-ai/dsh-tools'
import type { ToolDefinition, ToolExecutionResult, ToolBatchResult } from '@deepseek-ai/dsh-tools'
import { ToolExecutionPipeline } from '@deepseek-ai/dsh-tools/pipeline'
import type { ApprovalReviewIntents } from '../subagent/approval-intent.ts'
import type { ReadStepToolAdmission } from './step-tool-admissions.ts'
import { currentTool } from './current-tool.ts'
import { revisitForgePanel } from './forge-panel.ts'
import { isNativeReadOnlyQuery } from './read-only-tools.ts'
import { nativeToolProvider } from './native-tool-provider.ts'
import { acpWorktreeUnsupported } from '../../contract/fork-messages.ts'
import {
  inspectDshPatch,
  hasDynamicToolHost,
  registersFileTool,
  registerNonFileExecution,
  type ReadNativeFileTools,
} from './native-file-routing.ts'
import { nativeFileToolNames } from '../../contract/delegation.ts'
import { ToolDirectoryOwner } from './tool-directory-owner.ts'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import type * as acp from '@agentclientprotocol/sdk'
import { Server } from '@modelcontextprotocol/server'
import { NodeStreamableHTTPServerTransport } from '@modelcontextprotocol/node'
import { AcpHostSettlementError } from '../../runtime/session/mcp-lease.ts'
import type { AcpMcpLease } from '../../runtime/session/mcp-lease.ts'
import { antigravityToolKind, bridgeToolIdentity } from './bridge-tool-identity.ts'
import { withDshTeamPermissionPresentation } from '../../domain/policy/permissions.ts'
import {
  isAntigravityInteractionCall,
  antigravityCompatibility,
  antigravityPresentationTool,
  antigravityToolIdentity,
} from '../../agents/antigravity.ts'
import { codeBuddyConflictsWithTool, codeBuddyDeferredInput } from '../../agents/codebuddy.ts'
import { codexConflictsWithTool } from '../../agents/codex.ts'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { SessionLogOffset, type Session, type SessionEvent } from '@deepseek-ai/dsh-session'
import { appendPluginRecord, pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { toolFilesRecord } from '../../contract/tool-files.ts'
import { confirmedToolFiles } from './tool-files.ts'
import { FileDiffReceipts, hostFileDiff } from './file-diff-receipts.ts'
import { hostProgramCalls, isProgramTool, ProgramCallReceipts } from './program-call-receipts.ts'
import { hostLocale } from '../composition/host-locale.ts'
import { fileRecoveryNotice, toolNotice } from './tool-notice.ts'
import { toolContent } from './tool-content.ts'
import { generatedContextBlock } from '../../runtime/text-block-boundary.ts'
import { ToolExecutionScheduler } from './tool-execution-scheduler.ts'
import { withFileObservations } from './file-observations.ts'
import { waitWithin } from '../../runtime/process/timeout.ts'
import type {} from '../composition/live-diagnostics.ts'
import type {
  LiveDiagnosticErrorKind,
  LiveDiagnosticTrace,
  LiveDiagnosticTargetRole,
  LiveDiagnosticTool,
} from '../../contract/live-diagnostic-trace.ts'
import { performance } from 'node:perf_hooks'
import { normalizeAntigravityPresentation, resolveAntigravityNativeTool } from './antigravity.ts'
import { bridgeDefinitions, bridgeInstructions } from './bridge-catalog.ts'
export { createDshToolBridgeKey } from './bridge-catalog.ts'
import { DEFERRED_WAIT_TEXT, DeferredWaitReceipts } from './deferred-wait-receipts.ts'
import { redactSecretText } from '../../contract/redaction.ts'
import { createAcpLogger } from '../../domain/observability/logging.ts'
import { uniqueOpenCodeProjectTools } from '../../runtime/process/opencode-project-permissions.ts'
import { toolDiscoveryInstructions } from '../../agents/compatibility.ts'

const TEAM_TOOLS = [
  'subagent',
  'subagent_fork',
  'subagent_oar',
  'send_message',
  'list_agents',
  'wait_agent',
  'interrupt_agent',
  'team_task_create',
  'team_task_list',
  'team_task_get',
  'team_task_update',
] as const
const diagnosticTools = new Set<string>(TEAM_TOOLS)
const diagnosticErrorKinds = new Set<LiveDiagnosticErrorKind>([
  'ACP_PROTOCOL_ERROR',
  'ACP_RESOURCE_EXHAUSTED',
  'ACP_TIMEOUT',
  'ACP_ABORTED',
  'ACP_STEERING_OUTCOME_UNKNOWN',
  'ACP_TEAM_TOOL_FAILED',
  'TEAM_INVALID_ARGUMENT',
  'TEAM_INVALID_TARGET',
  'TEAM_SELF_MESSAGE',
  'TEAM_MAILBOX_FULL',
  'UNKNOWN_TOOL',
  'INVALID_ARGS',
  'TOOL_TIMEOUT',
])
function diagnosticTool(name: string): LiveDiagnosticTool {
  return diagnosticTools.has(name) ? (name as LiveDiagnosticTool) : 'other'
}
function diagnosticErrorKind(
  error: unknown,
  trace: LiveDiagnosticTrace | undefined,
): LiveDiagnosticErrorKind | undefined {
  try {
    if (typeof error !== 'object' || error === null || !('code' in error)) return undefined
    const code = (error as { readonly code?: unknown }).code
    return typeof code === 'string' && diagnosticErrorKinds.has(code as LiveDiagnosticErrorKind)
      ? (code as LiveDiagnosticErrorKind)
      : undefined
  } catch {
    trace?.noteFailure()
    return undefined
  }
}
function diagnosticInboxCounts(agent: NonNullable<ReturnType<typeof bridgeDefinitions>>['agent']) {
  try {
    const sourceCounts = (messages: readonly { readonly source?: { readonly kind?: unknown } }[]) => {
      const counts = { user: 0, 'team-message': 0, system: 0, other: 0 }
      for (const message of messages) {
        const kind = message.source?.kind
        // Keep the diagnostic wire bucket stable across the Host's mailbox → inbox migration.
        if (isPendingPeerMessage(message)) counts['team-message'] += 1
        else if (kind === 'user' || kind === 'system') counts[kind] += 1
        else counts.other += 1
      }
      return counts
    }
    const nextStep = agent.inbox.nextStep
    const nextTurn = agent.inbox.nextTurn
    const nextStepSources = sourceCounts(nextStep)
    const nextTurnSources = sourceCounts(nextTurn)
    return {
      nextStepCount: nextStep.length,
      nextTurnCount: nextTurn.length,
      nextStepTeamMessageCount: nextStepSources['team-message'],
      nextTurnTeamMessageCount: nextTurnSources['team-message'],
      nextStepSourceCounts: nextStepSources,
      nextTurnSourceCounts: nextTurnSources,
    }
  } catch {
    return undefined
  }
}
function hasSourceKind(value: unknown, kind: string): boolean {
  if (typeof value !== 'object' || value === null || !('source' in value)) return false
  const source = (value as { readonly source?: unknown }).source
  return typeof source === 'object' && source !== null && 'kind' in source && source.kind === kind
}
/** Current Agent inbox relay attribution, plus already persisted Team mailbox messages. */
function isPendingPeerMessage(value: unknown): boolean {
  if (hasSourceKind(value, 'team-message')) return true
  if (!hasSourceKind(value, 'agent-message')) return false
  const source = (value as { readonly source: { readonly form?: unknown; readonly senderSessionId?: unknown } }).source
  return source.form === 'relay' && typeof source.senderSessionId === 'string' && source.senderSessionId.length > 0
}
type FeedbackMessage = { readonly id?: unknown; readonly source?: unknown; readonly content?: unknown }
type FeedbackAgent = NonNullable<ReturnType<typeof bridgeDefinitions>>['agent']
type FeedbackBoundary = {
  readonly eventCount?: SessionLogOffset
  readonly existingAccepted: boolean
}
type FeedbackContinuity = {
  readonly sessionId: string
  readonly eventCount: SessionLogOffset
  readonly headerDigest: string
  readonly prefixDigest: string
  readonly lastUserMessage: { readonly id: string; readonly seq: number }
}
type FeedbackAcceptance = 'accepted' | 'missing' | 'unknown'

function toolErrorInfoCode(error: unknown): unknown {
  try {
    if (typeof error !== 'object' || error === null || !('info' in error)) return undefined
    const info = (error as { readonly info?: unknown }).info
    return typeof info === 'object' && info !== null && 'code' in info
      ? (info as { readonly code?: unknown }).code
      : undefined
  } catch {
    return undefined
  }
}

function feedbackMessageKey(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null || !('id' in value)) return undefined
  const message = value as FeedbackMessage
  if (typeof message.id !== 'string' || message.id.length === 0) return undefined
  try {
    const stable = (item: unknown): unknown => {
      if (Array.isArray(item)) return item.map(stable)
      if (item === null || typeof item !== 'object') return item
      return Object.fromEntries(
        Object.entries(item)
          .sort(([left], [right]) => left.localeCompare(right))
          .map(([key, entry]) => [key, stable(entry)]),
      )
    }
    return JSON.stringify(stable({ id: message.id, source: message.source, content: message.content }))
  } catch {
    return undefined
  }
}

function canonicalJson(value: unknown): string | undefined {
  const ancestors = new WeakSet<object>()
  const normalize = (item: unknown): unknown => {
    if (item === null || typeof item === 'string' || typeof item === 'boolean') return item
    if (typeof item === 'number' && Number.isFinite(item)) return item
    if (typeof item !== 'object') throw new TypeError('non-JSON value')
    if (ancestors.has(item)) throw new TypeError('cyclic value')
    ancestors.add(item)
    try {
      if (Array.isArray(item)) {
        const output: unknown[] = []
        for (let index = 0; index < item.length; index++) {
          if (!Object.hasOwn(item, index)) throw new TypeError('sparse array')
          output.push(normalize(item[index]))
        }
        return output
      }
      const prototype = Reflect.getPrototypeOf(item)
      if (prototype !== Object.prototype && prototype !== null) throw new TypeError('non-plain object')
      const output = Object.create(null) as Record<string, unknown>
      for (const key of Object.keys(item).sort()) output[key] = normalize((item as Record<string, unknown>)[key])
      return output
    } finally {
      ancestors.delete(item)
    }
  }
  try {
    const json = JSON.stringify(normalize(value))
    return typeof json === 'string' ? json : undefined
  } catch {
    return undefined
  }
}

function digest(value: unknown): string | undefined {
  const json = canonicalJson(value)
  return json === undefined ? undefined : createHash('sha256').update(json, 'utf8').digest('hex')
}

/** readEvents fixes its end when the read starts. A gap can never prove non-delivery. */
async function feedbackRange(
  session: Session,
  from: SessionLogOffset | undefined,
  end: SessionLogOffset,
): Promise<readonly SessionEvent[] | undefined> {
  if (from === undefined || !Number.isSafeInteger(end) || end < from) return undefined
  try {
    const events = await session.readEvents(from, end)
    if (!Array.isArray(events) || events.length !== end - from) return undefined
    for (let i = 0; i < events.length; i++) {
      if (events[i]?.seq !== from + i) return undefined
    }
    return events
  } catch {
    return undefined
  }
}

/** Capture immutable continuity evidence only when an inject failure needs retention. */
async function feedbackContinuityOf(
  session: Session,
  eventCount: SessionLogOffset | undefined,
): Promise<FeedbackContinuity | undefined> {
  if (eventCount === undefined) return undefined
  try {
    if (
      typeof session.id !== 'string' ||
      session.id.length === 0 ||
      session.header?.id !== session.id ||
      !Number.isSafeInteger(session.seq) ||
      session.seq < eventCount
    )
      return undefined
    const headerDigest = digest(session.header)
    if (headerDigest === undefined) return undefined
    const prefix = await feedbackRange(session, SessionLogOffset(0), eventCount)
    if (!prefix) return undefined
    let lastUserMessage: FeedbackContinuity['lastUserMessage'] | undefined
    for (const event of prefix) {
      if (event.type !== 'user/message') continue
      const id = event.data.id
      if (typeof id !== 'string' || id.length === 0) return undefined
      lastUserMessage = { id, seq: event.seq }
    }
    if (lastUserMessage === undefined) return undefined
    const prefixDigest = digest(prefix)
    if (prefixDigest === undefined) return undefined
    return {
      sessionId: session.id,
      eventCount,
      headerDigest,
      prefixDigest,
      lastUserMessage,
    }
  } catch {
    return undefined
  }
}

async function matchesFeedbackContinuity(session: Session, expected: FeedbackContinuity | undefined): Promise<boolean> {
  if (expected === undefined) return false
  const actual = await feedbackContinuityOf(session, expected.eventCount)
  return (
    actual !== undefined &&
    actual.sessionId === expected.sessionId &&
    actual.eventCount === expected.eventCount &&
    actual.headerDigest === expected.headerDigest &&
    actual.prefixDigest === expected.prefixDigest &&
    actual.lastUserMessage.id === expected.lastUserMessage.id &&
    actual.lastUserMessage.seq === expected.lastUserMessage.seq
  )
}

function eventContainsFeedback(event: unknown, key: string): boolean {
  if (typeof event !== 'object' || event === null || !('type' in event) || !('data' in event)) return false
  const entry = event as { readonly type?: unknown; readonly data?: unknown }
  if (entry.type === 'user/message') return feedbackMessageKey(entry.data) === key
  if (entry.type !== 'agent/inbox/spliced' || typeof entry.data !== 'object' || entry.data === null) return false
  const inserted = (entry.data as { readonly inserted?: unknown }).inserted
  return Array.isArray(inserted) && inserted.some((message) => feedbackMessageKey(message) === key)
}

function inboxContainsFeedback(agent: FeedbackAgent, key: string): boolean | undefined {
  try {
    return [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some((message) => feedbackMessageKey(message) === key)
  } catch {
    return undefined
  }
}

function feedbackBoundary(agent: FeedbackAgent, context: unknown): FeedbackBoundary {
  const key = feedbackMessageKey(context)
  if (key !== undefined && inboxContainsFeedback(agent, key) === true) return { existingAccepted: true }
  try {
    const eventCount = agent.session.seq
    if (typeof eventCount === 'number' && Number.isSafeInteger(eventCount) && eventCount >= 0)
      return { eventCount, existingAccepted: false }
  } catch {
    /* An unavailable sequence boundary makes missing acceptance unprovable. */
  }
  return { existingAccepted: false }
}

/** Decide synchronously at the point of delivery, after checking ownership again. */
function observeFeedbackAcceptance(
  agent: FeedbackAgent,
  key: string,
  end: SessionLogOffset,
  delta: readonly SessionEvent[] | undefined,
): FeedbackAcceptance {
  const queued = inboxContainsFeedback(agent, key)
  if (queued || delta?.some((event) => eventContainsFeedback(event, key))) return 'accepted'
  if (queued === undefined || !delta || agent.session.seq !== end) return 'unknown'
  return 'missing'
}

const TOOL_FAILURE_DETAIL_MAX = 1_000

/** Report a batch failure by its cause; the wrapper message alone cannot be diagnosed. */
function toolFailureText(error: unknown): string {
  if (!(error instanceof Error)) return 'ACP_TEAM_TOOL_FAILED'
  const safe = (value: string) =>
    redactSecretText(value)
      .replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
      .slice(0, TOOL_FAILURE_DETAIL_MAX)
  if (!(error instanceof ToolBatchExecutionError)) return safe(error.message)
  const cause = error.cause
  const detail = cause instanceof Error ? cause.message : typeof cause === 'string' ? cause : ''
  return safe(detail.length === 0 ? error.message : `${error.message}: ${detail}`)
}

/** Publish current root entries from the model request. A production lease borrows the Host step. */
export async function createDshToolBridge(
  ctx: Context,
  sessionId: string,
  capabilities: acp.AgentCapabilities | undefined,
  wireProfile?: string,
  schemas?: readonly ToolSchema[],
  readAdmission?: ReadStepToolAdmission,
  reviewIntents?: ApprovalReviewIntents,
  readNativeFileTools?: ReadNativeFileTools,
  readOpenCodeProjectTools?: () => readonly string[],
  readAllowUnobservedRestoredWrites?: () => boolean,
): Promise<AcpMcpLease | undefined> {
  const trace = ctx.get('acpLiveDiagnostics')
  const liveDiagnosticTraceEnabled = () => trace?.enabled() === true
  const liveDiagnosticId = (kind: string, value: unknown) => trace?.id(kind, value)
  const liveDiagnosticFingerprint = (kind: string, value: unknown) => trace?.fingerprint(kind, value)
  const collectLiveDiagnostic = <T>(factory: () => T): T | undefined => trace?.collect(factory)
  const emitLiveDiagnostic = (event: Parameters<LiveDiagnosticTrace['emit']>[0]) => trace?.emit(event)
  const agents = ctx.get('agents')
  const bridge = bridgeDefinitions(
    ctx,
    sessionId,
    schemas,
    readAdmission,
    readNativeFileTools,
    readOpenCodeProjectTools,
  )
  if (bridge === undefined || agents === undefined) return undefined
  const { tools, agent, teamContext, definitions, visible } = bridge
  const hasTeams = teamContext !== undefined
  const lifetime = new AbortController()
  // OpenCode grants the MCP action by name before DSH resolves the target for each call.
  const localProjectTools = bridge.readProjectTools().filter((name) => {
    const tool = definitions.get(name)
    return tool && !hasDynamicToolHost(tool)
  })
  const projectGrants = uniqueOpenCodeProjectTools(localProjectTools, definitions)
  // Agents can retain the MCP catalog for the lifetime of this connection.
  // Bind each hint to its exact owner and implementation, never just the name.
  const readOnlyQueries = new Map(
    [...definitions.values()]
      .filter((definition) => isNativeReadOnlyQuery(ctx, agent, definition))
      .map((definition) => [definition, definition.execute] as const),
  )
  const directory = new ToolDirectoryOwner({
    readOnlyQueries,
    agent,
    tools,
    definitions,
    lifetime: lifetime.signal,
    ...(projectGrants.size > 0 && {
      isProjectGrantWithdrawn: (name: string) => projectGrants.has(name) && !bridge.readProjectTools().includes(name),
    }),
    ...(readNativeFileTools && {
      isRoutedToAgent: (definition: ToolDefinition) => {
        const name = nativeFileToolNames.find((candidate) => candidate === definition.name)
        if (name === undefined) return false
        const selected = readNativeFileTools()
        if (!selected?.includes(name)) return false
        // A reader's route depends on which writers are actually delegated.
        return bridge.readRoutes(selected).routed.has(name)
      },
    }),
    ...(readAdmission === undefined ? {} : { readAdmission }),
    // Cordis service lookup proxies do not establish actual owner identity.
    isConnectionAvailable: () =>
      ctx.get('tools') !== undefined &&
      ctx.get('agents')?.get(sessionId as never) === agent &&
      (teamContext?.isLive() ?? true),
  })
  const programCallReceipts = new ProgramCallReceipts()
  const deferredWaitReceipts = new DeferredWaitReceipts(sessionId)
  const identifiedWaitCalls = new Set<string>()
  const waitCallsWithOtherContent = new Set<string>()
  const diagnosticLeaseId = liveDiagnosticTraceEnabled()
    ? (liveDiagnosticId('mcp-lease', randomUUID()) ?? 'unavailable')
    : undefined
  let leasePromptOrdinal = 0
  let adapterPromptOrdinal: number | undefined
  let onTeamReport: (() => void) | undefined
  let onTurnConcluded: (() => void) | undefined
  let onSuccessfulToolResult: (() => void) | undefined
  type PromptExecution = {
    readonly generation: number
    readonly calls: Set<ToolCallRecord>
    readonly terminalCalls: Set<ToolCallRecord>
    readonly notices: Set<string>
    readonly queueAbort: AbortController
    readonly bodySignal?: AbortSignal
    batchFailed: boolean
    accepting: boolean
    remoteOutcomeKnown: boolean
    externallyAborted: boolean
    handoff: 'none' | 'yield' | 'concluded'
  }
  type PendingFeedback = {
    readonly context: unknown
    readonly scope: PromptExecution
    readonly key: string
    /** Original complete-log boundary, reused for retries without rescanning history. */
    readonly boundary: FeedbackBoundary
    /** The first Session object remains the only permissible source of a continuity baseline. */
    readonly baselineSession: Session
    recovery: Promise<void> | undefined
    continuity: FeedbackContinuity | undefined
  }
  type ToolCallRecord = {
    promise?: Promise<unknown>
    abortedBeforeDispatch?: boolean
  }
  let promptExecution: PromptExecution | undefined
  const drainingPrompts = new Set<PromptExecution>()
  const pendingFeedback = new Map<string, PendingFeedback>()
  let feedbackIdentity = 0
  let seenRequestIds: Set<string | number> | undefined = liveDiagnosticTraceEnabled() ? new Set() : undefined
  let requestHistoryTruncated = false
  let previousArgsByTool: Map<string, string | undefined> | undefined = liveDiagnosticTraceEnabled()
    ? new Map()
    : undefined
  const isHostContext = ctx[Context.root] !== undefined
  let serviceContext = ctx
  // A Host without a Session store may rely on the Agent registry alone.
  // Withdrawing an existing store must not silently weaken that check.
  const requireSessionOwner = serviceContext.get('sessions') !== undefined
  const currentFeedbackAgent = () => {
    const registry = serviceContext.get('agents') ?? (isHostContext ? undefined : agents)
    const target = registry?.get(sessionId as never)
    const sessions = serviceContext.get('sessions')
    if (target?.id !== sessionId) return
    if (sessions ? sessions.get(sessionId as never) !== target.session : requireSessionOwner) return
    return target
  }
  const updateFeedbackScope = (scope: PromptExecution) => {
    const unsettled = [...pendingFeedback.values()].some((entry) => entry.scope === scope)
    if (
      !unsettled &&
      !scope.batchFailed &&
      promptExecution === scope &&
      !scope.remoteOutcomeKnown &&
      !scope.externallyAborted
    )
      scope.accepting = true
    if (scope.calls.size === 0 && !unsettled && !scope.batchFailed) drainingPrompts.delete(scope)
  }

  // Initial recovery and later flushes share the same proof and a single retry.
  // A different owner may receive retained feedback only on an explicit flush.
  const recoverFeedback = async (pending: PendingFeedback, initial: boolean) => {
    const { key, context, boundary, baselineSession } = pending
    try {
      const target = currentFeedbackAgent()
      if (!target || feedbackMessageKey(context) !== key) return
      const session = target.session
      if (initial && (target !== agent || session !== baselineSession)) return
      const current = () =>
        pendingFeedback.get(key) === pending && currentFeedbackAgent() === target && target.session === session
      if (session !== baselineSession) {
        pending.continuity ??= await feedbackContinuityOf(baselineSession, boundary.eventCount)
        if (!(await matchesFeedbackContinuity(session, pending.continuity)) || !current()) return
      }
      for (let attempt = 0; attempt <= 1; attempt++) {
        if (inboxContainsFeedback(target, key)) {
          pendingFeedback.delete(key)
          return
        }
        const end = session.seq
        const delta = await feedbackRange(session, boundary.eventCount, end)
        if (!current()) return
        const acceptance = observeFeedbackAcceptance(target, key, end, delta)
        if (acceptance === 'accepted') {
          pendingFeedback.delete(key)
          return
        }
        if (acceptance !== 'missing' || attempt !== 0) return
        try {
          target.inject(context as never)
          if (current()) pendingFeedback.delete(key)
          return
        } catch {
          // An observer may have thrown after commit. Look again without reinjecting.
          if (!current()) return
        }
      }
    } catch {
      // Registry withdrawal or unreadable Session state leaves delivery unconfirmed.
    } finally {
      if (initial && pendingFeedback.get(key) === pending)
        pending.continuity = await feedbackContinuityOf(baselineSession, boundary.eventCount)
    }
  }

  const retryFeedback = (pending: PendingFeedback, initial = false) => {
    // Publish the promise before a provider can synchronously re-enter flush.
    pending.recovery ??= Promise.resolve()
      .then(() => recoverFeedback(pending, initial))
      .finally(() => {
        pending.recovery = undefined
        updateFeedbackScope(pending.scope)
      })
    return pending.recovery
  }

  const injectFeedback = async (contexts: readonly unknown[], scope: PromptExecution) => {
    const baselineSession = agent.session
    let retained: PendingFeedback | undefined
    for (const context of contexts) {
      const boundary = feedbackBoundary(agent, context)
      if (boundary.existingAccepted) continue
      const key = feedbackMessageKey(context) ?? `local-feedback-${++feedbackIdentity}`
      // A missing acknowledgement blocks the rest of this batch. Reuse its
      // original log cut and let flush process the retained messages in order.
      if (retained) {
        if (!pendingFeedback.has(key)) pendingFeedback.set(key, { ...retained, key, context, recovery: undefined })
        continue
      }
      const previous = pendingFeedback.get(key)
      if (previous) {
        await previous.recovery
        retained = pendingFeedback.get(key)
        continue
      }
      try {
        // Recovery for a previous context may have yielded to a replacement Agent.
        if (currentFeedbackAgent() === agent && agent.session === baselineSession) {
          agent.inject(context as never)
          continue
        }
      } catch {
        // The observer may have failed before or after the native append.
      }
      const pending: PendingFeedback = {
        key,
        context,
        scope,
        boundary,
        baselineSession,
        continuity: undefined,
        recovery: undefined,
      }
      pendingFeedback.set(key, pending)
      scope.accepting = false
      await retryFeedback(pending, true)
      retained = pendingFeedback.get(key)
    }
    // Pending feedback gates the whole prompt, but only this call's own
    // receipt can turn its already-executed tool result into an error.
    return retained === undefined
  }
  const nonce = randomBytes(8).toString('hex')
  const serverName = wireProfile === 'devin' ? 'dsh' : `dshteam_${nonce}`
  const fileDiffReceipts = new FileDiffReceipts(serverName)
  const path = `/${randomBytes(32).toString('hex')}`
  // The connection owns caller identity. Keep native tool names intact so
  // upstream prompts, descriptions and plugin instructions share one contract.
  const scopedInstructions =
    bridgeInstructions(definitions, bridge.preferred.has('read')) +
    (bridge.routed.size === 0
      ? ''
      : ` For this workspace, the user selected Agent-native file operations for ${[...bridge.routed].sort().join(', ')}. Use an available native equivalent under its existing permissions. Respect explicit approval requirements and report unavailable operations.`)
  const presented = new Map<string, string>()
  const presentTeam = (result: acp.ToolCallUpdate, definition?: ToolDefinition): acp.ToolCallUpdate => {
    if (
      !teamContext ||
      !definition ||
      (definition.name !== 'subagent' &&
        definition.name !== 'subagent_fork' &&
        definition.name !== 'subagent_oar' &&
        definition.name !== 'send_message') ||
      !directory.isLive() ||
      !directory.isDefinitionLive(definition) ||
      !directory.prompt ||
      directory.prompt.aborted
    )
      return result
    // The native delegation tools inherit the parent's directory; none accepts a cwd argument.
    const workspace = definition.name === 'send_message' ? undefined : ctx.get('workingDirectory')?.get(agent.session)
    return withDshTeamPermissionPresentation(result, { tool: definition.name, ...(workspace && { workspace }) })
  }
  const { identityOf, definitionOf, elicitationTarget, inspectPermission } = bridgeToolIdentity(
    wireProfile,
    serverName,
    definitions,
    directory,
    presentTeam,
  )
  const sessions = new Set<Server>()
  const calls = new Set<Promise<unknown>>()
  const waitForAcceptedCalls = async (): Promise<void> => {
    while (calls.size > 0) await Promise.allSettled([...calls])
  }
  // MCP GET streams can stay open indefinitely. Only admitted POST response
  // tails carry a request result that must drain before transport disposal.
  const responseTails = new Set<Promise<void>>()
  const executionScheduler = new ToolExecutionScheduler()
  // Legacy cancellation is a separate stateless HTTP request handled by another Server instance.
  // Keep only active lease-local calls here so that notification can reach the executing request.
  const activeCalls = new Map<string | number, AbortController>()
  // Accepted calls by tool, so withdrawing one tool cancels its own work and nothing else.
  const callsByTool = new Map<string, Set<AbortController>>()
  // A replacement withdraws and republishes a name in one synchronous burst;
  // judge after it settles. A name still absent then was revoked (restricted,
  // or its provider removed) and its accepted calls must not keep running.
  const cancelWithdrawnToolCalls = (): void => {
    queueMicrotask(() => {
      if (lifetime.signal.aborted) return
      for (const [name, running] of callsByTool) {
        try {
          if (tools.get(name, agent) !== undefined) continue
        } catch (error) {
          // Root removal retires the directory, but the Host keeps an accepted batch's root.
          if (error instanceof ToolRegistryUnavailableError) return
          throw error
        }
        for (const cancellation of running) cancellation.abort(new Error('DSH tool withdrawn'))
      }
    })
  }
  let retirePipelineConsumer: (() => Promise<void>) | undefined
  let pipelineOwnerClosing = false
  let pipeline: ToolExecutionPipeline | undefined
  // An accepted call may still need the original inbox while its providers are
  // unloading. Cordis keeps these dependencies readable by this consumer until
  // settlement. Standalone bridges provide their own lookup outside Cordis.
  const dependencies = ['tools']
  if (isHostContext) {
    dependencies.push('agents')
    if (requireSessionOwner) dependencies.push('sessions')
  }
  const pipelineOwner = ctx.inject(dependencies, (child) => {
    if (isHostContext) serviceContext = child
    pipeline = new ToolExecutionPipeline(child, {
      get: (name, scope, step) => {
        const tool = currentTool(tools, name, scope)
        return tool && (step === undefined || step.declares(tool)) ? tool : undefined
      },
    })
    child.effect(() => async () => {
      pipelineOwnerClosing = true
      // A provider restart only deactivates consumers. Permanently detach this
      // lease so Cordis cannot reattach it. Its own disposer waits for us.
      if (!child.fiber.isDisposed) void child.fiber.dispose().catch((error) => ctx.logger.error(error))
      lifetime.abort(new Error('DSH tools provider unloaded'))
      try {
        await retirePipelineConsumer?.()
      } finally {
        // Transport grace is not a bound on accepted native execution. Keep
        // this actual tools consumer alive through result/feedback settlement.
        await waitForAcceptedCalls()
        // Later retries resolve in the original isolation realm, never in a different root registry.
        serviceContext = ctx
      }
    })
  })
  // The optional tools provider can be withdrawn between enumeration and injection.
  // Retire a pending consumer so a later provider cannot revive this stale lease.
  const activation = await pipelineOwner.settle()
  const executionPipeline = pipeline
  if (!('value' in activation) || !pipelineOwner.isReady || !executionPipeline || pipelineOwnerClosing) {
    await pipelineOwner.dispose()
    if ('reason' in activation) throw activation.reason
    return undefined
  }
  const http = createServer((request, response) => {
    if (
      !directory.isLive(false) ||
      request.url !== path ||
      request.headers.origin !== undefined ||
      request.headers.host !== `127.0.0.1:${port}`
    ) {
      response.writeHead(403).end()
      return
    }
    if (request.method === 'POST') {
      let resolve!: () => void
      const tail = new Promise<void>((done) => {
        resolve = done
      })
      responseTails.add(tail)
      const settled = (): void => {
        response.off('finish', settled)
        response.off('close', settled)
        responseTails.delete(tail)
        resolve()
      }
      response.once('finish', settled)
      response.once('close', settled)
    }
    const server = new Server(
      { name: 'DSH tools', version: '1.0.0' },
      {
        capabilities: { tools: {} },
        instructions: scopedInstructions,
      },
    )
    sessions.add(server)
    server.setNotificationHandler('notifications/cancelled', async (notification) => {
      const requestId = notification.params.requestId
      if (requestId !== undefined) activeCalls.get(requestId)?.abort()
    })
    server.setRequestHandler('tools/list', async () => {
      const available = [...definitions]
        .filter(([, definition]) => directory.isDefinitionLive(definition, false))
        .map(([name, definition]) => ({
          name,
          ...(readOnlyQueries.has(definition) && { annotations: { readOnlyHint: true } }),
          description: visible.get(name)!.description,
          inputSchema: {
            ...visible.get(name)!.parameters,
            type: 'object' as const,
          },
        }))
      // Request direct discovery only after visibility filtering. Large catalogs
      // remain available in full via the Agent's on-demand discovery.
      const schemaBytes = wireProfile === 'antigravity' ? Buffer.byteLength(JSON.stringify(available)) : undefined
      const eager = schemaBytes !== undefined && schemaBytes <= antigravityCompatibility.eagerCatalogBytes
      const tools = eager
        ? available.map((tool) => ({ ...tool, _meta: { 'antigravity/alwaysLoad': true } }))
        : available
      if (liveDiagnosticTraceEnabled()) {
        collectLiveDiagnostic(() =>
          emitLiveDiagnostic({
            type: 'mcp/tools/list',
            sessionId: liveDiagnosticId('dsh-session', sessionId) ?? 'unavailable',
            leaseId: diagnosticLeaseId ?? 'unavailable',
            toolCount: tools.length,
            catalogBytes: !eager && schemaBytes !== undefined ? schemaBytes : Buffer.byteLength(JSON.stringify(tools)),
            ...(schemaBytes !== undefined && { schemaBytes, eagerHintCount: eager ? tools.length : 0 }),
          }),
        )
      }
      return { tools }
    })
    server.setRequestHandler('tools/call', async (request, context) => {
      const requestId = context.mcpReq.id
      let diagnosticHandlerBase:
        | {
            sessionId: string
            leaseId: string
            leasePromptOrdinal: number
            adapterPromptOrdinal?: number
            mcpRequestId: string
            hostCallId?: string
            tool: LiveDiagnosticTool
          }
        | undefined
      if (requestId === undefined)
        return { isError: true, content: [{ type: 'text' as const, text: 'ACP_TEAM_REQUEST_ID_MISSING' }] }
      if (activeCalls.has(requestId)) {
        if (liveDiagnosticTraceEnabled()) {
          emitLiveDiagnostic({
            type: 'mcp/tool/rejected',
            sessionId: liveDiagnosticId('dsh-session', sessionId) ?? 'unavailable',
            leaseId: diagnosticLeaseId ?? 'unavailable',
            leasePromptOrdinal,
            mcpRequestId: liveDiagnosticId('mcp-request', requestId) ?? 'unavailable',
            tool: diagnosticTool(request.params.name),
            argsHmac: 'unavailable',
            argsBytes: null,
            argsFingerprintComplete: false,
            inboxCountStatus: 'unavailable',
            mcpRequestIdScope: 'lease-local',
            mcpRequestHistoryTruncated: requestHistoryTruncated,
            sameArgsAsPreviousToolCall: 'unavailable',
            idReusedWithinLease: true,
            transportRetryRelation: 'unavailable',
            rejectionReason: 'request-id-collision',
          })
        }
        return {
          isError: true,
          content: [{ type: 'text' as const, text: 'ACP_TEAM_REQUEST_ID_COLLISION' }],
        }
      }
      const cancellation = new AbortController()
      activeCalls.set(requestId, cancellation)
      const callPrompt = promptExecution
      if (callPrompt === undefined || !callPrompt.accepting) {
        activeCalls.delete(requestId)
        return { isError: true, content: [{ type: 'text' as const, text: 'ACP_TEAM_PROMPT_INACTIVE' }] }
      }
      const callAdmission = readAdmission?.(agent)
      const sameAdmission = () =>
        readAdmission === undefined || (readAdmission(agent) === callAdmission && callAdmission?.isActive() === true)
      const callRecord: ToolCallRecord = {}
      callPrompt.calls.add(callRecord)
      const call = (async () => {
        const definition = definitions.get(request.params.name)
        if (!directory.isLive() || !sameAdmission() || directory.prompt === undefined || directory.prompt.aborted)
          throw new Error('ACP_TEAM_PROMPT_INACTIVE')
        if (definition === undefined || !directory.isDefinitionLive(definition))
          throw new Error('ACP_TEAM_TOOL_UNAVAILABLE')
        const deferUnknown =
          bridge.noFileReader &&
          ['write', 'edit', 'apply_patch'].includes(definition.name) &&
          readAllowUnobservedRestoredWrites?.() === true
            ? () =>
                sameAdmission() &&
                directory.isDefinitionLive(definition) &&
                readAllowUnobservedRestoredWrites() === true
            : undefined
        const running = callsByTool.get(definition.name) ?? new Set()
        callsByTool.set(definition.name, running.add(cancellation))
        const args = request.params.arguments ?? {}
        const membership = definition.name === 'send_message' ? teamContext?.membership() : undefined
        const membershipRole = membership?.role
        const membershipId = membership?.id
        const membershipRoot = membership?.root
        const executedPrompt = directory.prompt
        const executedGeneration = directory.generation
        const hostCallId = `acp-team-${randomUUID()}`
        const dispatchSignal = AbortSignal.any([
          lifetime.signal,
          executedPrompt,
          callPrompt.queueAbort.signal,
          context.mcpReq.signal,
          cancellation.signal,
        ])
        const bodySignal = AbortSignal.any([
          lifetime.signal,
          ...(callPrompt.bodySignal === undefined ? [] : [callPrompt.bodySignal]),
          context.mcpReq.signal,
          cancellation.signal,
        ])
        let releaseExecution: (() => void) | undefined
        try {
          const diagnosticEnabled = liveDiagnosticTraceEnabled()
          const diagnosticSessionId = diagnosticEnabled
            ? (liveDiagnosticId('dsh-session', sessionId) ?? 'unavailable')
            : 'unavailable'
          const diagnosticMcpRequestId = diagnosticEnabled
            ? (liveDiagnosticId('mcp-request', requestId) ?? 'unavailable')
            : 'unavailable'
          const diagnosticHostCallId = diagnosticEnabled
            ? (liveDiagnosticId('host-call', hostCallId) ?? 'unavailable')
            : 'unavailable'
          const diagnosticArgs = diagnosticEnabled ? liveDiagnosticFingerprint('mcp-tool-arguments', args) : undefined
          const rawMessage =
            diagnosticEnabled && definition.name === 'send_message'
              ? collectLiveDiagnostic(() => args.message)
              : undefined
          const diagnosticBody =
            diagnosticEnabled && typeof rawMessage === 'string'
              ? liveDiagnosticFingerprint('team-message-body', rawMessage)
              : undefined
          const idReusedWithinLease =
            diagnosticEnabled && !requestHistoryTruncated ? (seenRequestIds?.has(requestId) ?? false) : undefined
          if (diagnosticEnabled) {
            seenRequestIds ??= new Set()
            seenRequestIds.add(requestId)
            if (seenRequestIds.size > 4096) {
              const first = seenRequestIds.values().next().value
              if (first !== undefined) seenRequestIds.delete(first)
              requestHistoryTruncated = true
            }
          }
          if (diagnosticEnabled) previousArgsByTool ??= new Map()
          const argsFingerprint =
            diagnosticArgs?.complete === true && /^h:[a-f0-9]{24}$/.test(diagnosticArgs.hmac)
              ? diagnosticArgs.hmac
              : undefined
          const previousFingerprint = previousArgsByTool?.get(definition.name)
          const sameArgsAsPreviousToolCall: 'same' | 'different' | 'unavailable' =
            argsFingerprint === undefined
              ? 'unavailable'
              : previousFingerprint === undefined
                ? 'unavailable'
                : previousFingerprint === argsFingerprint
                  ? 'same'
                  : 'different'
          if (diagnosticEnabled) previousArgsByTool?.set(definition.name, argsFingerprint)
          let diagnosticTargetRole: LiveDiagnosticTargetRole | undefined
          if (diagnosticEnabled && definition.name === 'send_message') {
            try {
              diagnosticTargetRole = teamContext?.isLeadReference(args.agent) === true ? 'lead' : 'unknown'
            } catch {
              diagnosticTargetRole = 'unknown'
            }
          }
          releaseExecution = await executionScheduler.acquire(
            () =>
              executionPipeline.executionMode({
                callId: hostCallId as never,
                name: definition.name,
                arguments: args,
                agent,
                ...(callAdmission === undefined ? {} : { toolStep: callAdmission.toolStep }),
                signal: dispatchSignal,
              }).kind,
            dispatchSignal,
          )
          if (
            releaseExecution === undefined ||
            dispatchSignal.aborted ||
            !callPrompt.accepting ||
            directory.prompt !== executedPrompt ||
            directory.generation !== executedGeneration ||
            !sameAdmission() ||
            !directory.isLive()
          ) {
            // The request was admitted to this prompt but never crossed the
            // Host ToolRuntime boundary. A natural terminal must report this
            // known non-execution rather than treating it as settled success.
            callRecord.abortedBeforeDispatch = true
            throw new Error('ACP_TEAM_PROMPT_INACTIVE')
          }
          if (!directory.isDefinitionLive(definition)) {
            // Replaced or revoked while queued: a known non-execution of this tool only.
            callRecord.abortedBeforeDispatch = true
            throw new Error('ACP_TEAM_TOOL_UNAVAILABLE')
          }
          const inboxCounts = diagnosticEnabled ? diagnosticInboxCounts(agent) : undefined
          const diagnosticBase =
            diagnosticEnabled && diagnosticLeaseId !== undefined && diagnosticArgs !== undefined
              ? {
                  sessionId: diagnosticSessionId,
                  leaseId: diagnosticLeaseId,
                  leasePromptOrdinal,
                  ...(adapterPromptOrdinal === undefined ? {} : { adapterPromptOrdinal }),
                  mcpRequestId: diagnosticMcpRequestId,
                  hostCallId: diagnosticHostCallId,
                  tool: diagnosticTool(definition.name),
                  ...(diagnosticTargetRole === undefined ? {} : { targetRole: diagnosticTargetRole }),
                  argsHmac: diagnosticArgs.hmac,
                  argsBytes: diagnosticArgs.bytes,
                  argsFingerprintComplete: diagnosticArgs.complete,
                  ...(diagnosticBody === undefined
                    ? {}
                    : {
                        bodyHmac: diagnosticBody.hmac,
                        bodyBytes: diagnosticBody.bytes,
                        bodyFingerprintComplete: diagnosticBody.complete,
                      }),
                  ...(inboxCounts ?? {}),
                  inboxCountStatus: inboxCounts === undefined ? ('unavailable' as const) : ('available' as const),
                  inboxSnapshotStage:
                    inboxCounts === undefined ? ('unavailable' as const) : ('before-host-call' as const),
                  mcpRequestIdScope: 'lease-local' as const,
                  mcpRequestIdStatus: 'available' as const,
                  modelToolCallIdStatus: 'unavailable' as const,
                  clientReceiptStatus: 'unavailable' as const,
                  transportRetryRelation: 'unavailable' as const,
                  ...(idReusedWithinLease === undefined ? {} : { idReusedWithinLease }),
                  mcpRequestHistoryTruncated: requestHistoryTruncated,
                  sameArgsAsPreviousToolCall,
                }
              : undefined
          if (diagnosticBase !== undefined) diagnosticHandlerBase = diagnosticBase
          const queuedTeamMessage = definition.name === 'wait_agent' && agent.inbox.nextStep.some(isPendingPeerMessage)
          if (queuedTeamMessage) {
            if (callPrompt.handoff !== 'concluded') callPrompt.handoff = 'yield'
            const text = DEFERRED_WAIT_TEXT
            if (diagnosticEnabled && diagnosticBase !== undefined) {
              // This is an MCP-level deferred error, not a Host call; omit hostCallId and host-execute events.
              const { hostCallId: notExecutedHostCall, ...withoutHostCall } = diagnosticBase
              void notExecutedHostCall
              const queuedCounts = collectLiveDiagnostic(() => diagnosticInboxCounts(agent))
              emitLiveDiagnostic({
                type: 'mcp-handler/returned',
                ...withoutHostCall,
                ...(queuedCounts ?? {}),
                inboxCountStatus: queuedCounts === undefined ? 'unavailable' : 'available',
                inboxSnapshotStage: queuedCounts === undefined ? 'unavailable' : 'before-host-call',
                resultStatus: 'error',
                handlerIsError: true,
              })
            }
            const receipt = wireProfile === 'codex' ? deferredWaitReceipts.issue() : undefined
            return {
              isError: true,
              content: [{ type: 'text' as const, text }],
              ...(receipt === undefined ? {} : { _meta: receipt }),
            }
          }
          const dispatchStartedAt = performance.now()
          let cancellationObserved = false
          const onDispatchAbort = (): void => {
            if (!diagnosticEnabled || diagnosticBase === undefined || cancellationObserved) return
            cancellationObserved = true
            emitLiveDiagnostic({
              type: 'mcp/tool/cancelled',
              ...diagnosticBase,
              durationMs: Math.max(0, Math.round(performance.now() - dispatchStartedAt)),
              resultStatus: 'cancelled',
            })
          }
          if (diagnosticEnabled && diagnosticBase !== undefined) {
            emitLiveDiagnostic({ type: 'host-execute/start', ...diagnosticBase })
            bodySignal.addEventListener('abort', onDispatchAbort, { once: true })
            if (bodySignal.aborted) onDispatchAbort()
          }
          // Only the Host program scope can produce DSH PTC child events.
          const programTool = isProgramTool(definition.name) ? definition.name : undefined
          const programStart = programTool && callAdmission ? agent.session.seq : undefined
          const finishProgram =
            programTool && callAdmission
              ? reviewIntents?.beginProgram(agent.session, callAdmission.turn, hostCallId)
              : undefined
          const finishSpawn =
            definition.name === 'subagent' && callAdmission
              ? reviewIntents?.beginSpawn(agent.session, callAdmission.turn, agent.session.seq, args.prompt)
              : undefined
          let accepted = false
          let spawnMeta: unknown
          let result: ToolExecutionResult
          let batch: ToolBatchResult
          // An approval can outlive the MCP directory it came from. Recheck
          // only this announced query when DSH is ready to dispatch it.
          const stopChecking = readOnlyQueries.has(definition)
            ? registerNonFileExecution(ctx, async (exec, next) => {
                if (exec.callId === hostCallId && (!sameAdmission() || !directory.isDefinitionLive(definition)))
                  throw new AcpHostSettlementError('ACP_HOST_TOOL_NOT_DISPATCHED')
                return next()
              })
            : undefined
          try {
            batch = await withFileObservations(
              ctx,
              agent.session,
              hostCallId,
              definition.name,
              args,
              () =>
                agents.withInitiator(agent, () =>
                  tools.execute({
                    calls: [
                      {
                        type: 'tool-call',
                        id: hostCallId as never,
                        name: definition.name,
                        arguments: JSON.stringify(args),
                      },
                    ],
                    agent,
                    ...(callAdmission === undefined ? {} : { toolStep: callAdmission.toolStep }),
                    signal: bodySignal,
                  }),
                ),
              deferUnknown,
            )
            if (batch.results.length !== 1 || batch.results[0]?.callId !== hostCallId) {
              throw new ToolBatchExecutionError(new Error('ACP_HOST_TOOL_RESULT_MISMATCH'), batch)
            }
            result = batch.results[0].result
            if (!result.isError && !bodySignal.aborted && sameAdmission() && directory.isDefinitionLive(definition)) {
              spawnMeta = result.meta
              accepted =
                !dispatchSignal.aborted &&
                directory.prompt === executedPrompt &&
                directory.generation === executedGeneration
              if (callAdmission && directory.prompt === executedPrompt)
                revisitForgePanel(ctx, agent, definition, args.command, result, bodySignal)
            }
            if (toolErrorInfoCode(result.error) === TOOL_ABORTED_BEFORE_DISPATCH)
              callRecord.abortedBeforeDispatch = true
            if (diagnosticEnabled && diagnosticBase !== undefined) {
              const diagnosticOutcome = collectLiveDiagnostic(() => ({
                hostResultIsError: result.isError === true,
                errorKind: diagnosticErrorKind(result.error, trace),
              }))
              emitLiveDiagnostic({
                type: 'host-execute/settled',
                ...diagnosticBase,
                durationMs: Math.max(0, Math.round(performance.now() - dispatchStartedAt)),
                ...(diagnosticOutcome === undefined
                  ? { resultStatus: 'unknown' as const }
                  : {
                      resultStatus: diagnosticOutcome.hostResultIsError ? ('error' as const) : ('success' as const),
                      hostResultIsError: diagnosticOutcome.hostResultIsError,
                      ...(diagnosticOutcome.errorKind === undefined ? {} : { errorKind: diagnosticOutcome.errorKind }),
                    }),
              })
            }
          } catch (error) {
            if (error instanceof ToolBatchExecutionError) {
              // The wrapper's message is fixed; only its cause names the failure.
              try {
                if (ctx.logger !== undefined)
                  createAcpLogger(ctx.logger).warn(`dsh-acp: ${toolFailureText(error)}`, {
                    dshSessionId: sessionId,
                    operation: 'tool-execute',
                    result: 'batch-failed',
                  })
              } catch {
                // Logging cannot change the settlement of an accepted call.
              }
              callPrompt.batchFailed = true
              callPrompt.accepting = false
              callPrompt.queueAbort.abort(error)
              await injectFeedback(error.partial.additionalContexts, callPrompt)
            }
            if (diagnosticEnabled && diagnosticBase !== undefined) {
              const errorKind = collectLiveDiagnostic(() => diagnosticErrorKind(error, trace))
              emitLiveDiagnostic({
                type: 'host-execute/settled',
                ...diagnosticBase,
                durationMs: Math.max(0, Math.round(performance.now() - dispatchStartedAt)),
                resultStatus: 'error',
                ...(errorKind === undefined ? {} : { errorKind }),
              })
            }
            throw error
          } finally {
            stopChecking?.()
            finishSpawn?.(accepted, spawnMeta)
            finishProgram?.(accepted)
            bodySignal.removeEventListener('abort', onDispatchAbort)
          }
          const additionalContexts = batch.additionalContexts
          if (additionalContexts.length > 0 && !(await injectFeedback(additionalContexts, callPrompt)))
            throw new AcpHostSettlementError('ACP_HOST_FEEDBACK_COMMIT_FAILED', {
              remoteOutcomeKnown: callPrompt.remoteOutcomeKnown,
            })
          const content = await toolContent(
            result.content,
            bodySignal,
            capabilities?.promptCapabilities?.image === true,
            ctx.get('attachments'),
          )
          if (
            result.isError &&
            !bodySignal.aborted &&
            !dispatchSignal.aborted &&
            promptExecution === callPrompt &&
            sameAdmission()
          ) {
            try {
              const zh = hostLocale(ctx)?.toLowerCase().startsWith('zh') === true
              const notice =
                toolNotice(result.error, zh) ??
                fileRecoveryNotice(definition.name, result.error, zh, (name) => {
                  const reader = definitions.get(name)
                  return reader !== undefined && directory.isDefinitionLive(reader)
                })
              if (notice) {
                const text = 'code' in notice ? `[${notice.code}] ${notice.text}` : notice.text
                content.push({ type: 'text', text })
                if ('code' in notice && !callPrompt.notices.has(text) && currentFeedbackAgent() === agent) {
                  callPrompt.notices.add(text)
                  ctx.emit('api-session/error', agent.id, text)
                }
              }
            } catch {
              // Optional presentation must not replace the original tool failure.
            }
          }
          if (
            result.isError !== true &&
            executedPrompt !== undefined &&
            !executedPrompt.aborted &&
            !bodySignal.aborted &&
            !context.mcpReq.signal.aborted &&
            !cancellation.signal.aborted &&
            directory.prompt === executedPrompt &&
            directory.generation === executedGeneration &&
            sameAdmission() &&
            directory.isLive()
          )
            onSuccessfulToolResult?.()
          const currentMembership = teamContext?.membership()
          if (
            definition.name === 'send_message' &&
            teamContext?.isLeadReference(args.agent) === true &&
            typeof args.message === 'string' &&
            args.message.trim().length > 0 &&
            result.isError !== true &&
            membershipRole === 'teammate' &&
            currentMembership?.role === 'teammate' &&
            currentMembership.id === membershipId &&
            currentMembership.root === membershipRoot &&
            executedPrompt !== undefined &&
            !executedPrompt.aborted &&
            !context.mcpReq.signal.aborted &&
            !cancellation.signal.aborted &&
            directory.prompt === executedPrompt &&
            directory.generation === executedGeneration &&
            sameAdmission() &&
            directory.isLive()
          ) {
            onTeamReport?.()
          }
          if (
            result.isError !== true &&
            batch.concluded &&
            executedPrompt !== undefined &&
            !executedPrompt.aborted &&
            !context.mcpReq.signal.aborted &&
            !cancellation.signal.aborted &&
            directory.prompt === executedPrompt &&
            directory.generation === executedGeneration &&
            sameAdmission() &&
            directory.isLive()
          )
            onTurnConcluded?.()
          // A tool can fold queued input into its result. Read the native inbox at return time,
          // after async content conversion, and only retract guidance issued by this prompt.
          const nextStep = agent.inbox.nextStep
          const shouldYield = !batch.concluded && callPrompt.handoff !== 'concluded' && nextStep.length > 0
          const repeatToolReminderPending =
            shouldYield &&
            additionalContexts.some(
              (context) =>
                hasSourceKind(context, 'repeat-tool-reminder') && nextStep.some((message) => message.id === context.id),
            )
          if (batch.concluded) {
            callPrompt.handoff = 'concluded'
            content.push({
              type: 'text',
              text: generatedContextBlock(
                'This DSH tool requests the end of the current turn. Finish this ACP response now without further tool calls.',
              ),
            })
          } else if (shouldYield) {
            callPrompt.handoff = 'yield'
            content.push({
              type: 'text',
              text: generatedContextBlock(
                repeatToolReminderPending
                  ? 'DSH has queued feedback because this tool was repeated. Stop repeating the tool call and end this ACP response now so DSH can deliver the pending feedback. Then continue based on that feedback.'
                  : 'DSH has queued input for your next step. End this ACP response now with a brief progress update, without a final answer; DSH will deliver the pending input and continue the turn.',
              ),
            })
          } else if (callPrompt.handoff === 'yield') {
            callPrompt.handoff = 'none'
            content.push({
              type: 'text',
              text: generatedContextBlock(
                'DSH no longer has queued input for this step. Continue any unfinished work in this ACP response.',
              ),
            })
          }
          if (diagnosticEnabled && diagnosticBase !== undefined)
            collectLiveDiagnostic(() => {
              const returnInbox = diagnosticInboxCounts(agent)
              let repeatReminderContextCount = 0
              for (const additionalContext of additionalContexts) {
                if (hasSourceKind(additionalContext, 'repeat-tool-reminder')) repeatReminderContextCount += 1
              }
              const handlerIsError = result.isError === true
              emitLiveDiagnostic({
                type: 'mcp-handler/returned',
                ...diagnosticBase,
                ...(returnInbox ?? {}),
                inboxCountStatus: returnInbox === undefined ? ('unavailable' as const) : ('available' as const),
                inboxSnapshotStage: returnInbox === undefined ? ('unavailable' as const) : ('handler-return' as const),
                additionalContextsCount: additionalContexts.length,
                repeatReminderContextCount,
                pendingYieldAppended: shouldYield && !repeatToolReminderPending,
                concludesTurnReminderAppended: batch.concluded,
                durationMs: Math.max(0, Math.round(performance.now() - dispatchStartedAt)),
                handlerIsError,
                resultStatus: handlerIsError ? 'error' : 'success',
              })
            })
          // PTC already committed its children to the DSH session. Writing a root
          // tool/result here would also insert an unmatched tool response into
          // model history. Send only an opaque receipt, and let the existing
          // ACP display row own these children if the peer echoes the receipt.
          const programEvents =
            programStart === undefined ? undefined : await agent.session.readEvents(programStart).catch(() => undefined)
          let fileMeta: Record<string, string> | undefined
          if (
            callAdmission &&
            directory.prompt === executedPrompt &&
            sameAdmission() &&
            (programEvents || ['write', 'edit', 'apply_patch'].includes(definition.name)) &&
            !bodySignal.aborted &&
            directory.isDefinitionLive(definition) &&
            !hasDynamicToolHost(definition) &&
            agent.session.header.origin !== 'subagent' &&
            !agent.session.header.delegationDepth
          ) {
            try {
              const workspace = ctx.get('workingDirectory')?.get(agent.session)
              const files =
                workspace &&
                confirmedToolFiles(callAdmission.turn, workspace, definition.name, result, hostCallId, programEvents)
              if (files) appendPluginRecord(agent.session, toolFilesRecord, files)
              const name = definition.name
              if (
                workspace &&
                files &&
                !executedPrompt.aborted &&
                result.isError === false &&
                (name === 'edit' || name === 'write') &&
                nativeToolProvider(ctx, agent, definition, '@deepseek-ai/dsh-tool-fs', (owner) =>
                  registersFileTool(owner, name),
                )
              )
                fileMeta = fileDiffReceipts.issue(workspace, name, args, result.meta, content, result.value)
            } catch {
              // A display failure must never invite a retry of a committed write.
            }
          }
          const programMeta =
            programTool && programEvents && directory.prompt === executedPrompt && sameAdmission()
              ? programCallReceipts.issue(programTool, hostCallId, programEvents)
              : undefined
          const responseMeta = programMeta ?? fileMeta
          return { content, isError: result.isError, ...(responseMeta && { _meta: responseMeta }) }
        } finally {
          releaseExecution?.()
        }
      })()
      callRecord.promise = call
      calls.add(call)
      try {
        return await call
      } catch (error) {
        if (liveDiagnosticTraceEnabled() && diagnosticHandlerBase !== undefined) {
          const errorKind = diagnosticErrorKind(error, trace)
          emitLiveDiagnostic({
            type: 'mcp-handler/returned',
            ...diagnosticHandlerBase,
            resultStatus: 'error',
            handlerIsError: true,
            ...(errorKind === undefined ? {} : { errorKind }),
          })
        }
        return {
          isError: true,
          content: [{ type: 'text' as const, text: toolFailureText(error) }],
        }
      } finally {
        calls.delete(call)
        callPrompt.calls.delete(callRecord)
        if (activeCalls.get(requestId) === cancellation) activeCalls.delete(requestId)
        callsByTool.get(request.params.name)?.delete(cancellation)
      }
    })
    const transport = new NodeStreamableHTTPServerTransport({ enableJsonResponse: true })
    response.on('close', () => {
      sessions.delete(server)
      void server.close().catch(() => undefined)
    })
    void server
      .connect(transport)
      .then(() => transport.handleRequest(request, response))
      .catch(() => {
        if (!response.headersSent) response.writeHead(500).end()
        else response.end()
      })
  })
  let port = 0
  await new Promise<void>((resolve, reject) => {
    http.once('error', reject)
    http.listen(0, '127.0.0.1', () => {
      http.off('error', reject)
      const address = http.address()
      if (address === null || typeof address === 'string') return reject(new Error('ACP_TEAM_LISTEN_FAILED'))
      port = address.port
      resolve()
    })
  }).catch(async (error) => {
    await pipelineOwner.dispose()
    throw error
  })
  const url = `http://127.0.0.1:${port}${path}`
  const servers: acp.McpServer[] =
    capabilities?.mcpCapabilities?.http === true
      ? [{ type: 'http', name: serverName, url, headers: [] }]
      : [
          {
            name: serverName,
            command: process.execPath,
            args: [fileURLToPath(new URL('../../runtime/session/team-mcp-stdio.js', import.meta.url))],
            env: [
              { name: 'DSH_ACP_TEAM_MCP_URL', value: url },
              { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
            ],
          },
        ]
  let closing: Promise<void> | undefined
  const listeners: Array<() => unknown> = []
  const lease: AcpMcpLease = {
    signal: lifetime.signal,
    ...(projectGrants.size > 0 && {
      openCodeProjectToolNames: () =>
        [...projectGrants].filter((name) => directory.isDefinitionLive(definitions.get(name)!, false)),
    }),
    needsRefresh: () => {
      if (directory.needsRefresh()) return true
      if (readNativeFileTools === undefined) return false
      const current = bridge.readRoutes().preferred
      return current.size !== bridge.preferred.size || [...bridge.preferred].some((name) => !current.has(name))
    },
    instructions: `Current DSH tools connection: MCP server ${serverName}. ${toolDiscoveryInstructions(wireProfile)} ${scopedInstructions} Keep this address and caller identity within this session.${hasTeams ? ' Agent names resolve within the caller’s subagent tree.' : ''} To yield, give a brief progress update and end your response to receive pending DSH messages.`,
    servers,
    ...(diagnosticLeaseId === undefined ? {} : { diagnosticLeaseId }),
    beginPrompt(signal, reportCallback, promptOrdinal, concludedCallback, bodySignal, successfulToolResultCallback) {
      if ([...drainingPrompts].some((scope) => scope.batchFailed))
        throw new AcpHostSettlementError('ACP_HOST_TOOL_RECONCILIATION_REQUIRED')
      if (promptExecution?.accepting === true || calls.size > 0 || pendingFeedback.size > 0)
        throw new AcpHostSettlementError('ACP_HOST_GENERATION_STILL_ACTIVE')
      directory.beginPrompt(signal)
      onTeamReport = reportCallback
      onTurnConcluded = concludedCallback
      onSuccessfulToolResult = successfulToolResultCallback
      if (liveDiagnosticTraceEnabled()) leasePromptOrdinal++
      adapterPromptOrdinal = promptOrdinal
      presented.clear()
      programCallReceipts.clear()
      fileDiffReceipts.clear()
      deferredWaitReceipts.clear()
      identifiedWaitCalls.clear()
      waitCallsWithOtherContent.clear()
      promptExecution = {
        generation: directory.generation,
        calls: new Set(),
        terminalCalls: new Set(),
        notices: new Set(),
        queueAbort: new AbortController(),
        bodySignal: bodySignal ?? signal,
        batchFailed: false,
        accepting: true,
        remoteOutcomeKnown: false,
        externallyAborted: false,
        handoff: 'none',
      }
    },
    endPrompt(options) {
      directory.endPrompt()
      const ended = promptExecution
      if (ended !== undefined) {
        ended.accepting = false
        ended.externallyAborted = options?.externallyAborted === true
        ended.remoteOutcomeKnown = options?.remoteOutcomeKnown === true || options?.stopReason !== undefined
        if (ended.remoteOutcomeKnown) for (const call of ended.calls) ended.terminalCalls.add(call)
        ended.queueAbort.abort(new Error('ACP prompt ended'))
        drainingPrompts.add(ended)
      }
      promptExecution = undefined
      onTeamReport = undefined
      onTurnConcluded = undefined
      onSuccessfulToolResult = undefined
      adapterPromptOrdinal = undefined
      presented.clear()
      programCallReceipts.clear()
      fileDiffReceipts.clear()
    },
    async drainPrompt() {
      const pending = [...drainingPrompts]
      await Promise.all(
        pending.map(async (scope) => {
          while (scope.calls.size > 0)
            await Promise.allSettled(
              [...scope.calls].flatMap((call) => (call.promise === undefined ? [] : [call.promise])),
            )
          if (scope.batchFailed)
            throw new AcpHostSettlementError('ACP_HOST_TOOL_RECONCILIATION_REQUIRED', {
              remoteOutcomeKnown: scope.remoteOutcomeKnown,
            })
          if ([...pendingFeedback.values()].some((entry) => entry.scope === scope))
            throw new AcpHostSettlementError('ACP_HOST_FEEDBACK_COMMIT_FAILED', {
              remoteOutcomeKnown: scope.remoteOutcomeKnown,
            })
          if (
            scope.remoteOutcomeKnown &&
            !scope.externallyAborted &&
            scope.bodySignal?.aborted !== true &&
            [...scope.terminalCalls].some((call) => call.abortedBeforeDispatch === true)
          ) {
            drainingPrompts.delete(scope)
            throw new AcpHostSettlementError('ACP_HOST_TOOL_NOT_DISPATCHED')
          }
          drainingPrompts.delete(scope)
        }),
      )
    },
    async flushHostFeedback() {
      for (const [key, pending] of [...pendingFeedback]) {
        if (pendingFeedback.get(key) !== pending) continue
        await retryFeedback(pending)
        if (pendingFeedback.has(key))
          throw new AcpHostSettlementError('ACP_HOST_FEEDBACK_COMMIT_FAILED', {
            remoteOutcomeKnown: pending.scope.remoteOutcomeKnown,
          })
      }
    },
    hasPendingCalls() {
      return calls.size > 0
    },
    hasUncommittedFeedback() {
      return pendingFeedback.size > 0
    },
    hasRetainedFeedback() {
      return pendingFeedback.size > 0
    },
    waitForCallsSettled: waitForAcceptedCalls,
    presentTool(call) {
      if (wireProfile === 'antigravity' && isAntigravityInteractionCall(call)) return call
      const identity = identityOf(call)
      const previousName = presented.get(call.toolCallId)
      const reportedTool = identity.tool ?? (identity.source === 'name' ? call.name : undefined)
      // A status-only update may echo a receipt. An explicit or previously
      // resolved identity must agree with the Host program that issued it.
      // The activity renderer also reads unmarked MCP envelopes. They may
      // contradict a receipt, but must never establish permission identity.
      const input = plainToolRecord(call.rawInput)
      const displayed = typeof input?.tool === 'string' && plainToolRecord(input.arguments) ? input.tool : undefined
      const conflict =
        (displayed !== undefined &&
          (input?.server !== serverName || (reportedTool !== undefined && displayed !== reportedTool))) ||
        (identity.source !== undefined && !reportedTool) ||
        (previousName !== undefined && reportedTool !== undefined && reportedTool !== previousName)
      if ('sessionUpdate' in call) {
        const file = fileDiffReceipts.claim(
          call.toolCallId,
          call.rawOutput,
          conflict ? null : (reportedTool ?? displayed ?? previousName),
          (name) => {
            const definition = definitions.get(name)
            return (
              !!definition &&
              !!directory.prompt &&
              !directory.prompt.aborted &&
              directory.isLive() &&
              directory.isDefinitionLive(definition)
            )
          },
        )
        if (file !== undefined) call = Object.assign({ ...call }, { [hostFileDiff]: file })
      }
      const receipt = programCallReceipts.claim(
        call.toolCallId,
        call.rawOutput,
        conflict ? null : (reportedTool ?? displayed ?? previousName),
      )
      if (receipt === null) {
        presented.delete(call.toolCallId)
        call = Object.assign({ ...call }, { [hostProgramCalls]: null })
      } else if (receipt !== undefined) {
        const { toolName, program } = receipt
        presented.set(call.toolCallId, toolName)
        return Object.assign({ ...call, name: toolName, title: toolName }, { [hostProgramCalls]: program })
      }
      const deferred = wireProfile === 'codebuddy' ? codeBuddyDeferredInput(call, serverName) : undefined
      const acceptedDeferred =
        deferred?.tool !== undefined &&
        identity.source === 'codebuddy-deferred-input' &&
        identity.tool === deferred.tool
      const agyDeferred = identity.source === 'antigravity-deferred-input'
      const wrapperCall = deferred !== undefined || agyDeferred
      const definition = identity.tool === undefined ? undefined : definitions.get(identity.tool)
      if (agyDeferred && !definition) {
        // Do not label a malformed or foreign dispatch as a local shell command.
        presented.delete(call.toolCallId)
        return call
      }
      if (wireProfile === 'codex') {
        // Nonempty ACP content may contain new diagnostics independent of the
        // prior rawOutput. Never hide it behind a remembered control receipt.
        if (call.content != null) {
          if (call.content.length > 0) waitCallsWithOtherContent.add(call.toolCallId)
          else waitCallsWithOtherContent.delete(call.toolCallId)
        }
        if (codexConflictsWithTool(call, serverName, 'wait_agent')) {
          identifiedWaitCalls.delete(call.toolCallId)
          deferredWaitReceipts.revoke(call.toolCallId)
        } else if (
          definition?.name === 'wait_agent' &&
          directory.isLive() &&
          directory.isDefinitionLive(definition) &&
          directory.prompt !== undefined &&
          !directory.prompt.aborted
        ) {
          identifiedWaitCalls.add(call.toolCallId)
        } else if (identity.source !== undefined && !(identity.source === 'name' && call.name === 'wait_agent')) {
          identifiedWaitCalls.delete(call.toolCallId)
          deferredWaitReceipts.revoke(call.toolCallId)
        }
        if (
          call.rawOutput !== undefined &&
          directory.isLive() &&
          directory.prompt !== undefined &&
          !directory.prompt.aborted &&
          identifiedWaitCalls.has(call.toolCallId)
        ) {
          deferredWaitReceipts.observe(call.toolCallId, call.rawOutput)
        }
        if (waitCallsWithOtherContent.has(call.toolCallId)) deferredWaitReceipts.revoke(call.toolCallId)
      }
      let name = definition?.name ?? (wrapperCall ? undefined : presented.get(call.toolCallId))
      if (name === undefined && wireProfile === 'antigravity') {
        const tool = antigravityPresentationTool(call, serverName)
        name = (tool !== undefined && definitions.has(tool) ? tool : undefined) ?? resolveAntigravityNativeTool(call)
      }
      if (name === undefined) return call
      presented.set(call.toolCallId, name)

      if (wireProfile !== 'antigravity') {
        return presentTeam(
          {
            ...call,
            ...(acceptedDeferred && deferred.params !== undefined ? { rawInput: deferred.params } : {}),
            title: name,
            name,
            ...(name === 'bash' ? { kind: 'execute' as const } : {}),
          },
          definition,
        )
      }

      const { rawInput, rawOutput, content, title } = normalizeAntigravityPresentation(
        identity.args ?? call.rawInput,
        call.rawOutput,
        call.content,
        name,
      )
      const kind = antigravityToolKind(name, agyDeferred, call.kind)

      // Same tool title as the native host. Transport capability names stay out of the conversation row.
      return presentTeam(
        {
          ...call,
          rawInput,
          rawOutput,
          ...(content !== undefined ? { content } : {}),
          title: typeof title === 'string' && title.trim() ? title : name,
          name,
          ...(kind !== undefined && { kind }),
        },
        definition,
      )
    },
    toolControlOutcome(toolCallId) {
      return directory.isLive() && directory.prompt !== undefined && !directory.prompt.aborted
        ? deferredWaitReceipts.outcome(toolCallId)
        : undefined
    },
    inspectPermission,
    worktreeRefusal(name, call) {
      const definition = definitions.get(name)
      if (
        !definition ||
        codeBuddyConflictsWithTool(call, serverName, name) ||
        codexConflictsWithTool(call, serverName, name) ||
        (call._meta && Object.hasOwn(call._meta, 'mcp') && antigravityToolIdentity(call, serverName).tool !== name) ||
        !nativeToolProvider(ctx, agent, definition, '@deepseek-ai/dsh-experimental-tool-worktree')
      )
        return
      return {
        text: `DSH blocked ${name} before approval. ${acpWorktreeUnsupported.en}`,
        isCurrentOwner: () => ctx.get('agents')?.get(agent.id) === agent,
        notify() {
          ctx.emit('api-session/error', agent.id, `${acpWorktreeUnsupported.en} (ACP_WORKTREE_FORK_REQUIRED)`)
        },
      }
    },
    inspectPatch(call, verifiedArguments) {
      // The permission path already supplies verified arguments. Standalone
      // inspections must establish the same envelope before unwrapping it.
      const agy =
        !verifiedArguments && (wireProfile === 'antigravity' || call._meta?.mcp !== undefined)
          ? antigravityToolIdentity(call, serverName)
          : undefined
      if (
        codeBuddyConflictsWithTool(call, serverName, 'apply_patch') ||
        codexConflictsWithTool(call, serverName, 'apply_patch') ||
        (call._meta && Object.hasOwn(call._meta, 'mcp') && agy?.tool !== 'apply_patch') ||
        (agy?.source === 'antigravity-deferred-input' && agy.tool !== 'apply_patch')
      )
        return { ambiguous: true }
      const wrapped = verifiedArguments ?? (wireProfile === 'antigravity' ? agy?.args : undefined)
      const result = inspectDshPatch(ctx, agent, definitions.get('apply_patch'), wrapped ?? call.rawInput)
      if (result && 'ambiguous' in result) return result
      if (result && 'error' in result)
        return {
          denial: {
            text: 'DSH rejected the previous apply_patch request. ' + result.error,
            isCurrentOwner: () => ctx.get('agents')?.get(agent.id) === agent,
          },
        }
      if (result || wrapped) return { ...(wrapped && { arguments: wrapped }), ...result }
    },
    permissionSignal(request) {
      return directory.permissionSignal(request)
    },
    validatePermissionDecision(request, peerIdentity) {
      return directory.validatePermission(request, () => definitionOf(request.toolCall, peerIdentity))
    },
    elicitationSignal(request, toolCall) {
      const existing = directory.permissionSignal(request)
      if (existing !== undefined) return existing
      const target = elicitationTarget(request, toolCall)
      const captured = directory.capturePrompt()
      return target === undefined || captured.signal === undefined
        ? undefined
        : directory.capturePermission(request, captured, target)
    },
    validateElicitationDecision(request, toolCall) {
      if (directory.permissionSignal(request) === undefined) return undefined
      return directory.validatePermission(request, () => elicitationTarget(request, toolCall))
    },
    elicitationToolName(request, toolCall) {
      if (!directory.isLive() || directory.prompt === undefined || directory.prompt.aborted) return undefined
      const definition = elicitationTarget(request, toolCall)
      if (definition === undefined || !directory.isDefinitionLive(definition)) return undefined
      // Only the plain, exact Agent question can be relabelled without losing extra context.
      return request.message === `Allow the ${serverName} MCP server to run tool "${definition.name}"?`
        ? definition.name
        : undefined
    },
    close(graceMs = 5_000) {
      closing ??= (async () => {
        lifetime.abort(new Error('ACP DSH tools connection closed'))
        deferredWaitReceipts.clear()
        identifiedWaitCalls.clear()
        waitCallsWithOtherContent.clear()
        for (const dispose of listeners.splice(0)) dispose()
        if (promptExecution !== undefined) {
          promptExecution.accepting = false
          drainingPrompts.add(promptExecution)
          promptExecution = undefined
        }
        directory.endPrompt()
        presented.clear()
        programCallReceipts.clear()
        fileDiffReceipts.clear()
        // Revoke execution and stop admission immediately, but keep admitted
        // HTTP responses alive until their handlers have delivered settlement.
        // Destroying sockets first loses the cancellation/result tail even
        // when the native tool has already observed the revoked lifetime.
        const closed = new Promise<void>((resolve) => {
          http.close(() => resolve())
        })
        await waitWithin(Promise.allSettled([...responseTails]), graceMs)
        http.closeAllConnections()
        await waitWithin(closed, graceMs)
        await waitWithin(Promise.allSettled([...sessions].map((server) => server.close())), graceMs)
        await waitWithin(waitForAcceptedCalls(), graceMs)
      })()
      return closing.then(async () => {
        // Owner-triggered close must not await its own disposer. Ordinary
        // transport close stays bounded. Cordis retains this consumer's
        // committed tools dependency until its accepted-call drain completes,
        // even when provider withdrawal starts after consumer disposal.
        if (pipelineOwnerClosing) return
        const retirement = pipelineOwner.dispose()
        if (calls.size === 0) return await retirement
        void retirement.catch((error) => ctx.logger.error(error))
      })
    },
  }
  retirePipelineConsumer = () => lease.close()
  if (pipelineOwnerClosing) {
    await lease.close()
    return undefined
  }
  const refreshDirectory = (): void => {
    if (!directory.isLive(false)) {
      void lease.close()
      return
    }
    // Revocation is sticky for this advertised owner. Even an empty directory
    // keeps the transport alive for accepted responses and native Agent work.
    // A later prompt must resolve a fresh directory; never bind names in place.
    directory.revokeStaleTools()
    cancelWithdrawnToolCalls()
  }
  listeners.push(ctx.on('tools/change', refreshDirectory))
  if (projectGrants.size > 0)
    listeners.push(
      ctx.on('session/event', (session, event) => {
        // Revocation need not change the selected host. Switch and parameter
        // policies do not emit tools/change when the allowed list changes.
        if (session !== agent.session) return
        if (
          event.type === 'workspace-root/change' ||
          pluginRecordOf(event)?.type === 'plugin:exec-host-policy/allowed-hosts'
        )
          refreshDirectory()
      }),
    )
  if (readNativeFileTools !== undefined || projectGrants.size > 0)
    listeners.push(ctx.on('loader/volatile-update', refreshDirectory))
  listeners.push(
    ctx.on('agent/disposed', ({ agent: disposed }) => {
      if (disposed === agent) void lease.close()
    }),
  )
  listeners.push(
    ctx.on('internal/service', (name) => {
      if (!['subagents', 'agents', 'tools'].includes(name)) return
      refreshDirectory()
    }),
  )
  return lease
}
