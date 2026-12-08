/**
 * Minimal ACP session owner used by the provider adapter.
 *
 * This is deliberately not a DSH Agent or AgentLoop.  It owns one ACP
 * connection and one ACP session for one DSH model route, while the stock DSH
 * loop remains responsible for turns, history, cancellation and UI.
 */
/// <reference types="node" />

import type * as acp from '@agentclientprotocol/sdk'
import { isOpenCodeChildPermission, isOpenCodePeer } from '../../agents/opencode.ts'
import { codexElicitationPolicyAvailable } from '../../agents/codex.ts'
import { devinPermissionIdentity, isDevinMcpRequest } from '../../agents/devin.ts'
import { qwenPermissionIdentity } from '../../agents/qwen.ts'
import { AcpClientConnection, supportsFork } from '../../protocol/v1/connection.ts'
import type { AcpConnectionSpec, AcpSpawnPlanView } from '../process/types.ts'
import type { OpenCodeProjectPermissionLease } from '../process/opencode-project-permissions.ts'
import type { SubprocessSeam } from '../process/subprocess.ts'
import type { AgyPreToolUseInput, AgyPreToolUseReply } from '../process/agy-pre-tool-use.ts'
import { AgyPreToolCalls } from './agy-pre-tool.ts'
import { HOOK_UNAVAILABLE } from '../process/agy-hook-wire.ts'
import { realpath } from 'node:fs/promises'
import { isDeepStrictEqual } from 'node:util'
import { processWarningReporter } from '../process/warnings.ts'
import type { AcpFileSystemHandlers } from '../client-capabilities/filesystem.ts'
import { acpConfigOptionsSnapshot } from '../../protocol/v1/config-options.ts'
import type { AcpSessionNotification, AcpTerminalHandlers } from '../../protocol/v1/types.ts'
import { waitWithin } from '../process/timeout.ts'
import { AcpHostSettlementError } from './mcp-lease.ts'
import type { AcpMcpLease } from './mcp-lease.ts'
import {
  discardPermissionResponse,
  permissionResponseCurrent,
  type AcpPermissionFeedback,
  type DeliveredReviewDecline,
} from '../../domain/policy/permissions.ts'
import type { AcpPermissionCheck } from '../../domain/policy/permission-check.ts'
import type { LiveDiagnosticTrace } from '../../contract/live-diagnostic-trace.ts'
import { AcpClientError } from '../../protocol/v1/errors.ts'
import { performance } from 'node:perf_hooks'
import { generatedContextBlock, type AcpPromptProjection } from '../text-block-boundary.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from '../../contract/config-options.ts'
import { isQwenUserQuestion } from '../../domain/policy/qwen-question.ts'
import { RequestError } from '@agentclientprotocol/sdk'
import type { QwenTurnEndParams, QwenTurnStartParams, QwenTurnStartResult } from '../../protocol/v1/types.ts'
import {
  QwenBackgroundTasks,
  qwenTaskCompletion,
  qwenTaskSnapshots,
  type QwenTaskJobStarter,
} from './qwen-background.ts'

const safeAcpErrorCodes = new Set([
  'ACP_ABORTED',
  'ACP_AUTH_REQUIRED',
  'ACP_BINDING_PERSIST_FAILED',
  'ACP_CRASH',
  'ACP_CONFIG_CHANGE_DURING_PROMPT',
  'ACP_PROTOCOL_ERROR',
  'ACP_RESOURCE_EXHAUSTED',
  'ACP_SPAWN_FAILURE',
  'ACP_TIMEOUT',
  'ACP_STEERING_OUTCOME_UNKNOWN',
  'ACP_STEERING_FAILED',
  'ACP_TEAM_TOOL_FAILED',
  'ACP_HOST_GENERATION_STILL_ACTIVE',
  'ACP_HOST_TOOL_NOT_DISPATCHED',
  'ACP_HOST_FEEDBACK_COMMIT_FAILED',
  'ACP_HOST_TOOL_RECONCILIATION_REQUIRED',
])

function structuredAcpErrorCode(error: unknown): string {
  try {
    if (typeof error !== 'object' || error === null || !('code' in error)) return 'unavailable'
    const code = (error as { readonly code?: unknown }).code
    return typeof code === 'string' && safeAcpErrorCodes.has(code) ? code : 'unavailable'
  } catch {
    return 'unavailable'
  }
}

function structuredJsonRpcCode(error: unknown): number | null {
  try {
    if (typeof error !== 'object' || error === null) return null
    const cause = (error as { readonly cause?: unknown }).cause
    if (typeof cause !== 'object' || cause === null || !('code' in cause)) return null
    const code = (cause as { readonly code?: unknown }).code
    return typeof code === 'number' && Number.isSafeInteger(code) ? code : null
  } catch {
    return null
  }
}

function structuredProviderErrorKind(error: unknown): 'resource_exhausted' | 'unavailable' {
  try {
    if (error instanceof AcpClientError && error.kind === 'resource-exhausted') return 'resource_exhausted'
    if (typeof error !== 'object' || error === null || !('cause' in error)) return 'unavailable'
    const cause = (error as { readonly cause?: unknown }).cause
    if (typeof cause !== 'object' || cause === null || !('data' in cause)) return 'unavailable'
    const data = (cause as { readonly data?: unknown }).data
    return typeof data === 'object' && data !== null && 'errorKind' in data && data.errorKind === 'resource_exhausted'
      ? 'resource_exhausted'
      : 'unavailable'
  } catch {
    return 'unavailable'
  }
}
/** Deliberately protocol-local: runtime restoration does not own persistence. */
export interface AcpRuntimeBindingRef {
  readonly agentSessionId: string
  readonly agent?: { readonly name?: string }
  readonly protocolVersion?: number
  readonly requireFreshConfig?: boolean
  /** Request full history replay when the caller explicitly needs it. */
  readonly requireReplay?: boolean
}

export class AcpRestoreUnsupportedError extends Error {
  constructor() {
    super('ACP agent does not advertise session/resume or session/load')
    this.name = 'AcpRestoreUnsupportedError'
  }
}

function assertBoundAgent(
  binding: AcpRuntimeBindingRef,
  agent: acp.Implementation | null | undefined,
  version: number | undefined,
): void {
  if (
    (binding.protocolVersion !== undefined && binding.protocolVersion !== version) ||
    (binding.agent?.name !== undefined && binding.agent.name !== agent?.name)
  )
    throw new Error('The ACP connection does not match the Agent recorded for this session')
}
export interface AcpRuntimeConfig {
  readonly command: string
  readonly args: readonly string[]
  readonly env: Record<string, string>
}

export interface AcpRuntimeLaunch {
  readonly argv: readonly string[]
  readonly env: Record<string, string>
  readonly spawnPlan: AcpSpawnPlanView
  readonly openCodeProjectPermissions?: OpenCodeProjectPermissionLease
  /** Release per-process customizations. Concurrent shutdown paths share the same result. */
  readonly close?: () => Promise<void>
}

export interface AcpRuntimeContextUsage {
  readonly used: number
  readonly size: number
  readonly cost?: { readonly amount: number; readonly currency: string } | null
}

export interface AcpSessionRuntimeOptions {
  /** Optional observer borrowed from the Host/run owner; the runtime never owns its sink. */
  readonly diagnosticTrace?: LiveDiagnosticTrace
  /** DSH session id used only by the opt-in live-test diagnostic observer. */
  readonly diagnosticDshSessionId?: string
  readonly mcpKey?: () => unknown
  readonly createMcpLease?: (capabilities: acp.AgentCapabilities | undefined) => Promise<AcpMcpLease | undefined>
  readonly profileId: string
  /** Explicit runtime-bound gate for Claude's private draft extension. */
  readonly enableClaudeDraftSubagents?: boolean
  readonly config: AcpRuntimeConfig
  readonly subprocess: SubprocessSeam
  readonly cwd: string
  readonly verifyReviewOrigin?: () => Promise<boolean>
  readonly prepareLaunch: (
    config: AcpRuntimeConfig,
    cwd: string,
    preToolUse?: (input: AgyPreToolUseInput, signal: AbortSignal) => Promise<AgyPreToolUseReply>,
  ) => Promise<AcpRuntimeLaunch>
  /** Optional host capability handlers, created after the native launch environment is known. */
  readonly createFileSystemHandlers?: (context: {
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
  }) => AcpFileSystemHandlers
  readonly createTerminalHandlers?: (context: {
    readonly cwd: string
    readonly env: Readonly<Record<string, string>>
  }) => AcpTerminalHandlers
  /** Replay/load notifications are staging-only; the DSH log remains authoritative. */
  readonly onSessionUpdate?: (notification: AcpSessionNotification) => void
  /** Host-owned approval bridge. The optional signal is the active prompt lifetime. */
  readonly onPermissionRequest?: (
    params: acp.RequestPermissionRequest,
    signal?: AbortSignal,
    onPolicyDenial?: (feedback: AcpPermissionFeedback) => void,
    reviewContext?: AcpPermissionReviewContext,
    verifiedToolName?: string,
  ) => Promise<acp.RequestPermissionResponse>
  readonly onPermissionCheck?: (check: AcpPermissionCheck, request: acp.RequestPermissionRequest) => Promise<void>
  /** A live unattended owner can decline a form or question which requires human input. */
  readonly unattendedQuestionReason?: (hostToolName?: string) => string | undefined
  readonly hasAgyPreToolPolicy?: () => boolean
  readonly onAgyPreToolUse?: (
    sessionId: string,
    call: acp.ToolCallUpdate,
    signal: AbortSignal,
  ) => Promise<AgyPreToolUseReply>
  /** Host-owned form elicitation bridge; URL elicitation is intentionally not advertised. */
  readonly onElicitationRequest?: (
    params: acp.CreateElicitationRequest,
    signal?: AbortSignal,
    hostToolName?: string,
    hostToolCall?: acp.ToolCallUpdate,
    agentTool?: { readonly agentName: string; readonly toolCall: acp.ToolCallUpdate },
    humanQuestionAllowed?: () => boolean,
  ) => Promise<acp.CreateElicitationResponse>
  /** One-shot diagnostic for optional private capability degradation. */
  readonly onCapabilityDegraded?: (message: string) => void
  /** Host-owned structured process warning sink; teardown contains reporting failures. */
  readonly onProcessWarn?: (message: string) => void
  /** Best-effort notification when a terminal ACP response is waiting on Host settlement. */
  readonly onHostSettlementChanged?: () => void
  /** Invalidate the session's live capabilities if its negotiated peer disconnects while idle. */
  readonly onPeerDisconnected?: () => void
  /** Reopen a confirmed-cancelled native session before its next bound prompt. */
  readonly refreshSessionAfterCancelledPrompt?: (agentName: string | undefined) => boolean
  /** Grace period after `session/cancel` before the Agent process is closed. */
  readonly cancelGraceMs?: number
  /** Qwen `ask_user_question` bridge (permission request carrying questions + `answers`). */
  readonly onQwenQuestion?: (
    params: acp.RequestPermissionRequest,
    signal?: AbortSignal,
  ) => Promise<acp.RequestPermissionResponse>
  /** Host job registry seam. Enables Qwen background-task mirroring and adoption of Qwen-initiated turns. */
  readonly qwenTaskJobs?: QwenTaskJobStarter
  /** How long an adopting host call waits for Qwen to announce its turn. */
  readonly agentTurnWaitMs?: number
  /** Internal automatic-turn reporting watchdog seam; never a total execution deadline. */
  readonly unannouncedIdleMs?: number
  /** Internal seam for an automatic turn that no Host call has adopted. */
  readonly agentTurnAdoptionMs?: number
}

export type AcpForkPreDispatchCode = 'ACP_FORK_UNSUPPORTED' | 'ACP_FORK_PRECONDITION_FAILED' | 'ACP_FORK_INTENT_FAILED'

/** A fork failure established before RPC dispatch; matching display text is not such proof. */
export class AcpForkPreDispatchError extends Error {
  readonly code: AcpForkPreDispatchCode

  constructor(code: AcpForkPreDispatchCode, cause?: unknown) {
    const messages: Record<AcpForkPreDispatchCode, string> = {
      ACP_FORK_UNSUPPORTED: 'The ACP Agent does not advertise session/fork',
      ACP_FORK_PRECONDITION_FAILED: 'The ACP Agent no longer matches the parent binding',
      ACP_FORK_INTENT_FAILED: 'The ACP fork intent could not be persisted before dispatch',
    }
    super(messages[code], { cause })
    this.name = 'AcpForkPreDispatchError'
    this.code = code
  }
}

/** The input did not cross the RPC boundary. */
export class AcpPromptNotDispatchedError extends Error {
  readonly code = 'ACP_PROMPT_NOT_DISPATCHED'

  constructor(
    readonly cancelled = false,
    reason?: 'agent-settings' | 'working-location',
  ) {
    super(
      cancelled
        ? 'The ACP prompt was cancelled before it was sent.'
        : reason === 'agent-settings'
          ? 'The Agent settings changed before this request was sent. Review the settings and retry.'
          : reason === 'working-location'
            ? 'The working location selected for this request changed. Restore it before retrying.'
            : 'The ACP connection changed before this request was sent. Retry to continue the original session.',
    )
    this.name = 'AcpPromptNotDispatchedError'
  }
}

/** Detached wire evidence owned by this prompt, before display normalization. */
export interface AcpPermissionReviewContext {
  readonly agent: acp.Implementation | null | undefined
  readonly task: () => string | undefined
  readonly toolCall: acp.ToolCallUpdate
  /** Available only when this business connection passed its source check before spawn. */
  readonly verifiedActorCwd?: string | undefined
  readonly sessionModel?: string | undefined
  readonly humanOnly: boolean
  /** Parent evidence may change independently while the original permission card stays live. */
  readonly intentCurrent?: () => boolean
  readonly current: () => boolean
}

/** Options for one `prompt()` call. */
export interface AcpPromptOptions {
  readonly onDelegationBlocked?: (reason: string) => void
  /** A locally committed one-time refusal from this prompt, after all permission reply guards. */
  readonly onReviewDecline?: (decline: DeliveredReviewDecline) => void
  /** Identity changes when the Host admits new steering input in the same ACP prompt. */
  readonly reviewInput?: () => Pick<AcpPermissionReviewContext, 'task'> & {
    model?: () => string | undefined
    capture?: () => Pick<AcpPermissionReviewContext, 'task' | 'current'> | undefined
  }
  /** Recheck the admitted input after local Host work has drained and immediately before SDK dispatch. */
  readonly beforeDispatch?: () => void
  /** Host execution lifetime, distinct from directory/input handoff cancellation. */
  readonly hostBodySignal?: AbortSignal
  /**
   * The host turn was woken by a Qwen background-task notice: run the turn
   * Qwen has started by itself instead of sending `session/prompt`. Falls back
   * to an ordinary prompt when no such turn is announced in time.
   */
  readonly adoptAgentTurn?: boolean
  readonly projection?: AcpPromptProjection | undefined
  readonly followupProjection?: AcpPromptProjection | undefined
  /** Already-admitted non-Qwen input, dispatched after a confirmed adopted terminal response. */
  readonly followupContent?: acp.ContentBlock[]
}

/** An automatic turn must retain uncertainty until an explicit terminal outcome. */
export class AcpAgentTurnOutcomeError extends AcpClientError {
  constructor(readonly reason: 'unrecognized-end-reason' | 'missing-terminal' | 'incomplete-turn') {
    super('protocol-error', 'Qwen automatic turn ended without a recognized terminal outcome')
    this.name = 'AcpAgentTurnOutcomeError'
  }
}

type AgentTurnOutcome = { readonly stopReason: acp.StopReason } | { readonly error: AcpAgentTurnOutcomeError }

/** A failed automatic turn must reach native settlement before this owner can be discarded. */
export interface AcpPendingAgentTurnFailure {
  readonly acpSessionId: string
  readonly turnId: string
  readonly error: AcpAgentTurnOutcomeError
}

/** One Agent-initiated (Qwen `_qwencode/start_turn`) turn. */
interface AgentTurn {
  readonly turnId: string
  readonly sessionId: string
  readonly connection: AcpClientConnection
  readonly taskId?: string
  /** false = inferred from out-of-turn updates (Qwen cron/loop turns carry no start/end markers). */
  readonly announced: boolean
  /** Qwen can report an incomplete response before sending an ordinary end_turn. */
  incomplete: boolean
  readonly buffer: AcpSessionNotification[]
  listener: ((notification: AcpSessionNotification) => void) | undefined
  ended: AgentTurnOutcome | undefined
  readonly endedPromise: Promise<AgentTurnOutcome>
  readonly end: (outcome: AgentTurnOutcome) => void
  /** Activity is meaningful only for this turn's owner, never a terminal outcome. */
  workSeq: number
  workReported: boolean
  workFinished: boolean
  readonly shellTools: Map<string, 'pending' | 'running' | 'settled'>
  idleTimer?: ReturnType<typeof setTimeout> | undefined
  adoptionTimer?: ReturnType<typeof setTimeout> | undefined
}

function isOwnedQwenTurnUpdate(update: AcpSessionNotification['update'], turnId: string): boolean {
  const turn = update._meta?.backgroundTurn
  return typeof turn === 'object' && turn !== null && !Array.isArray(turn) && 'turnId' in turn && turn.turnId === turnId
}

function isIncompleteQwenTurnUpdate(update: AcpSessionNotification['update'], turnId: string): boolean {
  if (update.sessionUpdate !== 'agent_message_chunk') return false
  const meta = update._meta
  if (meta?.source !== 'background_notification_response') return false
  const task = meta.backgroundTask
  return (
    typeof task === 'object' &&
    task !== null &&
    !Array.isArray(task) &&
    'turnId' in task &&
    task.turnId === turnId &&
    'turnComplete' in task &&
    task.turnComplete === true &&
    'partial' in task &&
    task.partial === true
  )
}

/** Updates that describe Agent work (as opposed to session metadata). */
function isTurnContent(update: AcpSessionNotification['update']): boolean {
  const kind = update.sessionUpdate
  if (kind === 'user_message_chunk') {
    const source = (update as { _meta?: { source?: unknown } })._meta?.source
    return source === 'cron' || source === 'loop'
  }
  // Empty chunks are Qwen bookkeeping (usage, per-request lifecycle) that can
  // trail a finished prompt; they never start an automatic turn.
  if (
    (kind === 'agent_message_chunk' || kind === 'agent_thought_chunk') &&
    update.content.type === 'text' &&
    update.content.text === ''
  )
    return false
  return (
    kind === 'agent_message_chunk' ||
    kind === 'agent_thought_chunk' ||
    kind === 'tool_call' ||
    kind === 'tool_call_update' ||
    kind === 'plan'
  )
}

function scheduledTurnLabel(update: AcpSessionNotification['update']): string | undefined {
  if (update.sessionUpdate !== 'user_message_chunk' || update.content.type !== 'text') return undefined
  const source = (update as { _meta?: { source?: unknown } })._meta?.source
  const text = update.content.text.replace(/\s+/g, ' ').trim()
  const short = text.length > 100 ? `${text.slice(0, 99)}…` : text
  return `${source === 'loop' ? 'loop' : 'cron'}: ${short === '' ? 'scheduled prompt' : short}`
}

const POLICY_FEEDBACK_MAX = 16
const AGENT_TURN_BUFFER_MAX = 10_000
/** Upper bound for an Agent-initiated turn's permission request to wait for host adoption. */
const AGENT_TURN_ADOPTION_MAX_MS = 60_000
const ACP_STOP_REASONS = new Set(['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'])
const QWEN_AGENT_NAME = 'qwen-code'

/** Transient failure while refreshing an already-settled, cancelled session. */
export class AcpSessionRefreshRetryError extends Error {
  readonly code = 'ACP_SESSION_REFRESH_FAILED'

  constructor(cause: unknown) {
    super('The cancelled ACP session could not be refreshed before dispatch', { cause })
    this.name = 'AcpSessionRefreshRetryError'
  }
}

/** The runtime was explicitly closed while refreshing a cancelled session. */
export class AcpSessionRefreshAbortedError extends Error {
  readonly code = 'ACP_SESSION_REFRESH_ABORTED'

  constructor(cause?: unknown) {
    super('The cancelled ACP session refresh was cancelled before dispatch', { cause })
    this.name = 'AcpSessionRefreshAbortedError'
  }
}

/** A conforming Agent normally settles cancellation immediately; this only
 * bounds an Agent that ignores `session/cancel`. */
const ACP_CANCEL_SETTLE_GRACE_MS = 5_000

function isAborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true
}

interface RuntimeStartup {
  readonly controller: AbortController
  readonly task: Promise<void>
  connection: AcpClientConnection | undefined
  cleanup: Promise<void> | undefined
}

export function waitForReconnect(signal: AbortSignal | undefined, delayMs: number): Promise<void> {
  if (signal?.aborted === true) return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'))
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, delayMs)
    const onAbort = (): void => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
      reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    if (signal?.aborted === true) onAbort()
  })
}

function isTransientSessionRefreshFailure(error: unknown): boolean {
  return error instanceof AcpClientError && (error.kind === 'crash' || error.kind === 'timeout')
}

/** ACP tool updates are top-level patches. Keep the detached fields that can
 * make a later id-only permission request understandable to the user. */
function mergeToolCallSnapshot(
  previous: acp.ToolCallUpdate | undefined,
  patch: acp.ToolCallUpdate,
): acp.ToolCallUpdate {
  const next: acp.ToolCallUpdate = { ...(previous ?? {}), toolCallId: patch.toolCallId }
  if (patch.kind !== undefined) next.kind = patch.kind
  if (patch.status !== undefined) next.status = patch.status
  // ACP explicitly treats `name: null` as unchanged. A created tool call has
  // a required title, so retain that useful title across nullable updates too.
  if (patch.title !== undefined && patch.title !== null) next.title = patch.title
  if (patch.name !== undefined && patch.name !== null) next.name = patch.name
  if (patch.content !== undefined) next.content = patch.content
  if (patch.locations !== undefined) next.locations = patch.locations
  if (patch.rawInput !== undefined) next.rawInput = patch.rawInput
  if (patch.rawOutput !== undefined) next.rawOutput = patch.rawOutput
  if (patch._meta !== undefined) next._meta = patch._meta
  return structuredClone(next)
}

/** Permission requests may omit details already published for the same opaque call id. */
function permissionToolCall(
  snapshots: ReadonlyMap<string, acp.ToolCallUpdate> | undefined,
  request: acp.ToolCallUpdate,
): acp.ToolCallUpdate {
  const prior = snapshots?.get(request.toolCallId)
  return prior === undefined ? structuredClone(request) : mergeToolCallSnapshot(prior, request)
}

async function raceAbort<T>(pending: Promise<T>, signal: AbortSignal | undefined, onAbort: () => T): Promise<T> {
  if (signal === undefined) return await pending
  let listener: (() => void) | undefined
  const aborted = new Promise<T>((resolve) => {
    listener = () => resolve(onAbort())
    if (signal.aborted) listener()
    else signal.addEventListener('abort', listener, { once: true })
  })
  try {
    return await Promise.race([pending, aborted])
  } finally {
    if (listener !== undefined) signal.removeEventListener('abort', listener)
  }
}

/** A bounded, detached ACP session configuration snapshot. */
/** One reusable ACP connection/session, lazily started on the first prompt. */
export class AcpSessionRuntime {
  private verifiedReviewConnection: AcpClientConnection | undefined
  private connection: AcpClientConnection | undefined
  private mcpLease: AcpMcpLease | undefined
  private mcpKey: unknown
  /** Present from launch verification through durable adoption of this exact transport. */
  private launchRestore:
    { readonly originalId: string; connection?: AcpClientConnection; mayStartReplacement: boolean } | undefined
  private readonly unconfirmedExits = new Set<AcpClientConnection>()
  private sessionId: string | undefined
  private starting: RuntimeStartup | undefined
  /** Keep restore/new initialization behind process teardown. Lease shutdown is
   * allowed its own grace, but must not shorten the subprocess close ladder. */
  private closing: Promise<void> | undefined
  private cancelledRefreshController: AbortController | undefined
  private launch: AcpRuntimeLaunch | undefined
  private preToolPolicyAtLaunch = false
  private replayHandler: ((notification: AcpSessionNotification) => void) | undefined
  private restoringSessionId: string | undefined
  private connectionAbort: AbortController | undefined
  private sessionCreationGeneration = 0
  private sessionCreation:
    | {
        readonly generation: number
        readonly connection: AcpClientConnection
        readonly connectionAbort: AbortController
        readonly updates: Map<string, { configOptions?: acp.SessionConfigOption[]; currentModeId?: string }>
      }
    | undefined
  private promptAbort: AbortController | undefined
  private promptPhaseAbort: AbortController | undefined
  private promptSignal: AbortSignal | undefined
  private configSnapshot: acp.SessionConfigOption[] | undefined
  private currentMode: string | undefined
  private modeSnapshot: acp.SessionModeState | undefined
  private usageSnapshot: AcpRuntimeContextUsage | undefined
  // Receipts are transport-local, including when resume returns the same ACP id.
  private modelProjection: { key: string; confirmed: boolean } | undefined
  // null confirms an absent bridge. A resumed/forked Agent may remember an older one.
  private deliveredMcpInstructions: string | null | undefined
  private promptOrdinal = 0
  private configWrite: Promise<void> = Promise.resolve()
  /** Claim the complete prompt lifecycle, including lazy session setup. This is
   * distinct from promptActive, which gates Agent callbacks only after the
   * session/prompt request has actually been dispatched. */
  private promptClaimed = false
  private hostSettlementPendingValue = false
  private refreshBeforeRestore = false
  private refreshBindingSessionId: string | undefined
  private lastRestoreRefreshedCancelledSessionValue = false
  private promptActive = false
  private activeReview: Pick<AcpPromptOptions, 'reviewInput' | 'onReviewDecline' | 'onDelegationBlocked'> | undefined
  /** One map per active prompt. Tool call ids are only meaningful inside this
   * lifetime for permission enrichment and must never leak into another turn. */
  private promptToolSnapshots: Map<string, acp.ToolCallUpdate> | undefined
  private readonly reviewedOperations = new WeakMap<acp.ToolCallUpdate, acp.ToolCallUpdate>()
  private readonly preToolCalls = new AgyPreToolCalls()
  private readonly cancelGraceMs: number
  private readonly retiredMcpLeases = new Set<AcpMcpLease>()

  constructor(private readonly options: AcpSessionRuntimeOptions) {
    this.cancelGraceMs = options.cancelGraceMs ?? ACP_CANCEL_SETTLE_GRACE_MS
  }

  get acpSessionId(): string | undefined {
    return this.sessionId ?? this.agentTurnFailure?.view.acpSessionId
  }
  get pendingAgentTurnFailure(): AcpPendingAgentTurnFailure | undefined {
    return this.agentTurnFailure?.view
  }
  /** Close a vendor process after a cancelled response and its local settlement
   * complete, keeping the same-session refresh marker for the next user input.
   * This is deliberately not a prompt retry. */
  async retireCancelledSession(): Promise<void> {
    if (!this.refreshBeforeRestore || this.refreshBindingSessionId === undefined) return
    await this.close()
  }
  get agentCapabilities(): acp.AgentCapabilities | undefined {
    return (this.connection ?? this.agentTurnFailure?.turn.connection)?.agentCapabilities
  }
  /** Negotiation facts for the current usable connection, excluding retained failed turns. */
  get liveAgentCapabilities(): acp.AgentCapabilities | undefined {
    if (
      this.connection === undefined ||
      !this.connection.isTransportAvailable ||
      this.connectionAbort?.signal.aborted === true ||
      this.mcpLease?.signal.aborted === true ||
      this.mcpLease?.needsRefresh?.() === true ||
      this.mcpKey !== this.options.mcpKey?.()
    )
      return undefined
    // The capability object is optional even in a successful initialize response.
    return this.connection.protocolVersion === undefined ? undefined : (this.connection.agentCapabilities ?? {})
  }
  get inputImageSupported(): boolean | undefined {
    return this.liveAgentCapabilities?.promptCapabilities?.image
  }
  get agentInfo(): acp.Implementation | null | undefined {
    return (this.connection ?? this.agentTurnFailure?.turn.connection)?.agentInfo
  }
  get approvalReviewConnection() {
    const connection = this.connection
    if (!this.sessionId || !connection?.isTransportAvailable || this.connectionAbort?.signal.aborted) return undefined
    return { peer: connection.agentInfo, originVerified: this.verifiedReviewConnection === connection }
  }
  private clearPermissionFeedback(): void {
    this.policyFeedback.length = 0
  }
  get protocolVersion(): number | undefined {
    return (this.connection ?? this.agentTurnFailure?.turn.connection)?.protocolVersion
  }
  /** Latest detached options advertised by this ACP session. */
  get configOptions(): readonly acp.SessionConfigOption[] | undefined {
    return this.configSnapshot
  }
  get currentModeId(): string | undefined {
    return this.currentMode
  }
  /** Complete detached legacy mode state advertised by this ACP session. */
  get modes(): acp.SessionModeState | undefined {
    return this.modeSnapshot
  }
  /** ACP context occupancy/cumulative cost; intentionally not DSH TokenUsage. */
  get contextUsage(): AcpRuntimeContextUsage | undefined {
    return this.usageSnapshot
  }
  get lastRestoreRefreshedCancelledSession(): boolean {
    return this.lastRestoreRefreshedCancelledSessionValue
  }
  get cancelledSessionRefreshPending(): boolean {
    return this.refreshBeforeRestore
  }
  get cancelledSessionRefreshBindingId(): string | undefined {
    return this.refreshBindingSessionId
  }
  get isBusy(): boolean {
    return this.promptClaimed
  }
  get hostSettlementPending(): boolean {
    return this.hostSettlementPendingValue
  }
  toolControlOutcome(toolCallId: string) {
    return this.mcpLease?.toolControlOutcome?.(toolCallId)
  }
  private setHostSettlementPending(pending: boolean): void {
    if (this.hostSettlementPendingValue === pending) return
    this.hostSettlementPendingValue = pending
    try {
      this.options.onHostSettlementChanged?.()
    } catch {
      /* Host settlement notifications are best effort. */
    }
  }
  hasPendingHostCalls(): boolean {
    return (
      this.mcpLease?.hasPendingCalls?.() === true ||
      [...this.retiredMcpLeases].some((lease) => lease.hasPendingCalls?.() === true)
    )
  }
  hasUncommittedHostFeedback(): boolean {
    return (
      this.mcpLease?.hasUncommittedFeedback?.() === true ||
      [...this.retiredMcpLeases].some((lease) => lease.hasUncommittedFeedback?.() === true)
    )
  }
  async flushHostFeedback(): Promise<void> {
    const leases = [this.mcpLease, ...this.retiredMcpLeases].filter(
      (lease): lease is AcpMcpLease => lease !== undefined,
    )
    try {
      for (const lease of leases) await lease.flushHostFeedback?.()
    } finally {
      this.setHostSettlementPending(this.hasPendingHostCalls() || this.hasUncommittedHostFeedback())
    }
  }
  hasRetainedHostFeedback(): boolean {
    return (
      this.mcpLease?.hasRetainedFeedback?.() === true ||
      [...this.retiredMcpLeases].some((lease) => lease.hasRetainedFeedback?.() === true)
    )
  }
  async waitForHostCallsSettled(): Promise<void> {
    const leases = [this.mcpLease, ...this.retiredMcpLeases].filter(
      (lease): lease is AcpMcpLease => lease !== undefined,
    )
    await Promise.all(leases.map((lease) => lease.waitForCallsSettled?.() ?? Promise.resolve()))
    for (const lease of this.retiredMcpLeases) {
      if (lease.hasPendingCalls?.() !== true && lease.hasRetainedFeedback?.() !== true)
        this.retiredMcpLeases.delete(lease)
    }
  }
  private pendingQuestions = 0
  /** Qwen-initiated turns, oldest first; the last one may still be live. */
  private agentTurns: AgentTurn[] = []
  /** Sticky for this owner, including transport teardown; only its Host can settle/discard it. */
  private agentTurnFailure:
    | { readonly view: AcpPendingAgentTurnFailure; readonly turn: AgentTurn; readonly prefix: readonly AgentTurn[] }
    | undefined
  private readonly agentTurnWaiters = new Set<() => void>()
  /** A host prompt() is waiting to adopt an Agent-initiated turn. */
  private awaitingAgentTurn = false
  /** `session/prompt` RPC is on the wire (updates arrive through its listener). */
  private wirePromptActive = false
  /** Ephemeral and bounded to one transport. Never wakes the DSH loop or starts a prompt. */
  private policyFeedback: { sessionId: string; feedback: AcpPermissionFeedback }[] = []
  private qwenTasks: QwenBackgroundTasks | undefined
  get canSteer(): boolean {
    return (
      this.connection?.supportsSteering === true &&
      this.pendingQuestions === 0 &&
      this.mcpLease?.needsRefresh?.() !== true
    )
  }

  private beginModelProjection(content: acp.ContentBlock[], projection?: AcpPromptProjection) {
    const previous = this.modelProjection
    const unchanged = projection !== undefined && previous?.confirmed === true && previous.key === projection.key
    const receipt = projection && { key: projection.key, confirmed: unchanged }
    this.modelProjection = receipt
    return {
      content: unchanged ? content.slice(projection.prefixLength) : content,
      confirm: () => {
        // A later steer or connection close may already have replaced this receipt.
        if (receipt) receipt.confirmed = true
      },
    }
  }

  async steer(
    content: acp.ContentBlock[],
    onDispatch?: () => void,
    projection?: AcpPromptProjection,
  ): Promise<'injected' | 'promptRequired'> {
    if (!this.canSteer || !this.promptActive || this.sessionId === undefined) return 'promptRequired'
    const candidate = this.beginModelProjection(content, projection)
    const result = await this.connection!.steer(this.sessionId, candidate.content, onDispatch)
    if (result === 'injected') candidate.confirm()
    return result
  }

  async start(signal?: AbortSignal): Promise<void> {
    const candidate = this.launchRestore
    if (candidate) {
      // A peer without native restore may create a replacement on the same gated connection.
      if (
        !candidate.mayStartReplacement ||
        !candidate.connection ||
        candidate.connection !== this.connection ||
        this.connectionNeedsRefresh()
      )
        throw new Error('ACP launch restore has not been committed')
    } else {
      await this.initialize(signal)
    }
    if (this.agentTurnFailure !== undefined) return
    if (this.sessionId !== undefined) return
    const starting = this.starting ?? this.beginStartup((owner) => this.createSession(owner, signal))
    try {
      await starting.task
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  /** Initialize and negotiate capabilities without creating session/new. */
  async initialize(signal?: AbortSignal): Promise<void> {
    // Retain failed automatic output for the normal Host/WAL settlement path.
    // A closed transport here must never create a new session or replay its wake.
    if (this.agentTurnFailure !== undefined) return
    if (this.closing !== undefined) await this.closing
    // An Agent that exited while idle leaves a connection object whose
    // transport is gone. Replace it here, before any prompt is claimed, so the
    // next input restores the saved session instead of failing as a crash.
    if (this.connectionNeedsRefresh()) await this.close()
    if (this.connection !== undefined) return
    const starting = this.starting ?? this.beginStartup((owner) => this.createConnection(owner, signal))
    try {
      await starting.task
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  private connectionNeedsRefresh(): boolean {
    return (
      this.connection !== undefined &&
      (this.connection.isClosed ||
        this.connection.isTransportAvailable === false ||
        this.mcpLease?.signal.aborted === true ||
        this.mcpLease?.needsRefresh?.() === true ||
        this.preToolPolicyAtLaunch !== (this.options.hasAgyPreToolPolicy?.() === true) ||
        this.mcpKey !== this.options.mcpKey?.())
    )
  }

  private beginStartup(operation: (owner: RuntimeStartup) => Promise<void>): RuntimeStartup {
    const completion = Promise.withResolvers<void>()
    const owner: RuntimeStartup = {
      controller: new AbortController(),
      task: completion.promise,
      connection: undefined,
      cleanup: undefined,
    }
    this.starting = owner
    void operation(owner).then(completion.resolve, completion.reject)
    return owner
  }

  /** Negotiate and restore on the runtime that will own the next turn.
   * Host callbacks and prompt delivery stay gated until the sidecar commits the binding. */
  async restoreForLaunchEdit(
    binding: AcpRuntimeBindingRef,
    signal?: AbortSignal,
    beforeRestore?: () => void,
  ): Promise<'resumed' | 'loaded'> {
    if (
      this.launchRestore ||
      this.sessionId ||
      this.promptClaimed ||
      this.agentTurnFailure ||
      this.refreshBeforeRestore
    )
      throw new Error('ACP launch restore needs an unbound runtime')
    this.launchRestore = { originalId: binding.agentSessionId, mayStartReplacement: false }
    const result = await this.restoreCold(binding, signal, undefined, beforeRestore)
    signal?.throwIfAborted()
    this.assertLaunchRestoreCurrent()
    return result
  }

  commitLaunchRestore(): void {
    this.assertLaunchRestoreCurrent()
    this.launchRestore = undefined
  }

  private assertLaunchRestoreCurrent(): void {
    const candidate = this.launchRestore
    if (
      !candidate?.connection ||
      candidate.connection !== this.connection ||
      this.closing !== undefined ||
      this.connectionAbort?.signal.aborted ||
      this.connectionNeedsRefresh() ||
      this.sessionId === undefined ||
      (candidate.mayStartReplacement
        ? this.sessionId === candidate.originalId
        : this.sessionId !== candidate.originalId)
    )
      throw new Error('ACP candidate no longer owns the restored session')
  }

  /**
   * Restore an already-bound ACP session. `session/resume` is preferred because
   * it does not replay presentation history. `session/load` is an explicit
   * staging path: notifications are forwarded to the caller but never written
   * to DSH history by this runtime.
   */
  async restore(
    binding: AcpRuntimeBindingRef,
    signal?: AbortSignal,
    onReplay?: (notification: AcpSessionNotification) => void,
  ): Promise<'reused' | 'resumed' | 'loaded'> {
    if (this.launchRestore) throw new Error('ACP launch restore has not been committed')
    this.lastRestoreRefreshedCancelledSessionValue = false
    if (this.promptClaimed) throw new Error('ACP_PROMPT_ALREADY_ACTIVE')
    if (this.agentTurnFailure !== undefined) {
      if (binding.agentSessionId !== this.agentTurnFailure.view.acpSessionId)
        throw new Error('ACP binding session id does not match the failed automatic turn')
      // Failure presentation only: prompt() consumes its prefix/error without RPC.
      return 'reused'
    }
    if (this.refreshBeforeRestore) {
      if (this.refreshBindingSessionId !== binding.agentSessionId)
        throw new Error('ACP binding session id does not match the cancelled runtime session')
      return await this.refreshCancelledSession(binding, signal, onReplay)
    }
    if (this.closing !== undefined) await this.closing
    // A closed transport cannot own a reusable in-memory session, even if the
    // remote session id is still cached. Clear local state before deciding
    // whether this binding can be reused; the caller's durable recovery guard
    // remains responsible for authorizing a resume after an unknown outcome.
    if (this.connection?.isClosed === true || this.connection?.isTransportAvailable === false) await this.close()
    if (this.sessionId !== undefined) {
      if (this.sessionId !== binding.agentSessionId)
        throw new Error('ACP binding session id does not match the active runtime')
      assertBoundAgent(binding, this.agentInfo, this.protocolVersion)
      return 'reused'
    }
    return await this.restoreCold(binding, signal, onReplay)
  }

  private async waitForCancelledSessionSettlement(): Promise<void> {
    if (this.promptClaimed) throw new AcpHostSettlementError('ACP_HOST_GENERATION_STILL_ACTIVE')
    if (this.hasPendingHostCalls()) throw new AcpHostSettlementError('ACP_HOST_GENERATION_STILL_ACTIVE')
    await this.flushHostFeedback()
    if (this.promptClaimed || this.hasPendingHostCalls() || this.hasUncommittedHostFeedback())
      throw new AcpHostSettlementError('ACP_HOST_GENERATION_STILL_ACTIVE')
  }

  private async refreshCancelledSession(
    binding: AcpRuntimeBindingRef,
    signal?: AbortSignal,
    onReplay?: (notification: AcpSessionNotification) => void,
  ): Promise<'resumed' | 'loaded'> {
    const refreshController = new AbortController()
    this.cancelledRefreshController = refreshController
    const refreshSignal =
      signal === undefined ? refreshController.signal : AbortSignal.any([signal, refreshController.signal])
    const retryDelaysMs = [100, 300] as const
    try {
      await this.waitForCancelledSessionSettlement()
      if (refreshSignal.aborted) throw new AcpSessionRefreshAbortedError(refreshSignal.reason)
      for (let attempt = 0; ; attempt += 1) {
        if (refreshSignal.aborted) throw new AcpSessionRefreshAbortedError(refreshSignal.reason)
        try {
          await this.closeForCancelledRefresh(refreshController)
          const restored = await this.restoreCold(binding, refreshSignal, onReplay)
          if (refreshSignal.aborted) throw new AcpSessionRefreshAbortedError(refreshSignal.reason)
          this.refreshBeforeRestore = false
          this.refreshBindingSessionId = undefined
          this.lastRestoreRefreshedCancelledSessionValue = true
          return restored
        } catch (error) {
          if (refreshSignal.aborted) throw new AcpSessionRefreshAbortedError(refreshSignal.reason ?? error)
          if (!isTransientSessionRefreshFailure(error) || attempt >= retryDelaysMs.length) {
            if (attempt >= retryDelaysMs.length && isTransientSessionRefreshFailure(error))
              throw new AcpSessionRefreshRetryError(error)
            throw error
          }
          try {
            await waitForReconnect(refreshSignal, retryDelaysMs[attempt]!)
          } catch (waitError) {
            if (refreshSignal.aborted) throw new AcpSessionRefreshAbortedError(refreshSignal.reason ?? waitError)
            throw waitError
          }
        }
      }
    } finally {
      if (this.cancelledRefreshController === refreshController) this.cancelledRefreshController = undefined
    }
  }

  private async closeForCancelledRefresh(owner: AbortController): Promise<void> {
    await this.closeInternal(owner)
  }

  private async restoreCold(
    binding: AcpRuntimeBindingRef,
    signal?: AbortSignal,
    onReplay?: (notification: AcpSessionNotification) => void,
    beforeRestore?: () => void,
  ): Promise<'resumed' | 'loaded'> {
    await this.initialize(signal)
    const connection = this.connection
    if (connection === undefined) throw new Error('ACP connection is not started')
    assertBoundAgent(binding, connection.agentInfo, connection.protocolVersion)
    if (this.launchRestore) this.launchRestore.connection = connection
    const caps = connection.agentCapabilities
    const mcpServers = this.mcpLease?.servers ?? []
    const rpcOptions = signal === undefined ? {} : { signal }
    this.replayHandler = onReplay
    this.restoringSessionId = binding.agentSessionId
    // A cancelled runtime may retain its last controls for passive display.
    // Only this load's response or same-session updates can confirm a switch.
    if (binding.requireFreshConfig) {
      this.configSnapshot = undefined
      this.modeSnapshot = undefined
      this.currentMode = undefined
    }
    try {
      beforeRestore?.()
      if (!binding.requireReplay && caps?.sessionCapabilities?.resume != null) {
        const response = await connection.resumeSession(
          binding.agentSessionId,
          { cwd: this.options.cwd, mcpServers },
          rpcOptions,
        )
        this.acceptRestoredSession(binding.agentSessionId, response)
        return 'resumed'
      }
      if (caps?.loadSession !== true) {
        if (caps?.sessionCapabilities?.resume != null) throw new Error('ACP agent does not support the required replay')
        if (this.launchRestore) this.launchRestore.mayStartReplacement = true
        throw new AcpRestoreUnsupportedError()
      }
      const response = await connection.loadSession(
        binding.agentSessionId,
        { cwd: this.options.cwd, mcpServers },
        rpcOptions,
      )
      this.acceptRestoredSession(binding.agentSessionId, response)
      return 'loaded'
    } finally {
      this.replayHandler = undefined
      this.restoringSessionId = undefined
    }
  }

  private acceptRestoredSession(id: string, response: acp.LoadSessionResponse | acp.ResumeSessionResponse): void {
    // ACP permits an empty result. A peer that explicitly returns a contradictory ID cannot own this binding.
    if ('sessionId' in response && response.sessionId !== id)
      throw new Error('ACP restore response does not match the requested session ID')
    this.applySessionSnapshot(response)
    this.sessionId = id
  }

  /**
   * Create a child ACP session from an already-bound parent. This is kept
   * separate from start(): a successful fork owns the returned child id and
   * must never first create an unrelated session/new.
   * AcpForkPreDispatchError proves no fork RPC was sent; every other failure
   * retains an unknown remote outcome. The runtime owns intent-error wrapping.
   * The final synchronous validator runs after intent persistence and directly
   * before dispatch; it must throw AcpForkPreDispatchError for a known refusal.
   */
  async fork(
    parentSessionId: string,
    signal?: AbortSignal,
    expected?: {
      readonly agent?: { readonly name?: string; readonly version?: string }
      readonly protocolVersion?: number
    },
    beforeDispatch?: () => Promise<void>,
    validateBeforeDispatch?: () => void,
  ): Promise<acp.ForkSessionResponse> {
    if (this.agentTurnFailure !== undefined) throw this.agentTurnFailure.view.error
    if (this.sessionId !== undefined) throw new Error('ACP runtime already owns a session')
    await this.initialize(signal)
    const connection = this.connection
    if (connection === undefined) throw new Error('ACP connection is not started')
    const mcpServers = this.mcpLease?.servers ?? []
    try {
      if (expected?.protocolVersion !== undefined && connection.protocolVersion !== expected.protocolVersion)
        throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
      if (expected?.agent?.name !== undefined && connection.agentInfo?.name !== expected.agent.name)
        throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
      if (expected?.agent?.version !== undefined && connection.agentInfo?.version !== expected.agent.version)
        throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
      if (!supportsFork(connection.agentCapabilities)) throw new AcpForkPreDispatchError('ACP_FORK_UNSUPPORTED')
      try {
        await beforeDispatch?.()
      } catch (error) {
        if (error instanceof AcpForkPreDispatchError) throw error
        throw new AcpForkPreDispatchError('ACP_FORK_INTENT_FAILED', error)
      }
      validateBeforeDispatch?.()
      const response = await connection.forkSession(
        parentSessionId,
        { cwd: this.options.cwd, mcpServers },
        signal === undefined ? {} : { signal },
      )
      if (
        typeof response.sessionId !== 'string' ||
        response.sessionId.length === 0 ||
        response.sessionId === parentSessionId
      ) {
        throw new Error('ACP_FORK_INVALID_RESPONSE')
      }
      this.applySessionSnapshot(response)
      this.sessionId = response.sessionId
      return response
    } catch (error) {
      await this.close().catch(() => undefined)
      throw error
    }
  }

  async prompt(
    content: acp.ContentBlock[],
    onUpdate: (notification: AcpSessionNotification) => void,
    signal?: AbortSignal,
    onTeamReport?: () => void,
    onTurnConcluded?: () => void,
    onSuccessfulToolResult?: () => void,
    promptOptions: AcpPromptOptions = {},
  ): Promise<acp.PromptResponse> {
    if (this.launchRestore) throw new AcpPromptNotDispatchedError()
    if (this.promptClaimed) throw new Error('ACP_PROMPT_ALREADY_ACTIVE')
    // Claim synchronously before the asynchronous local feedback flush. Without
    // this ordering, two callers can both pass the initial check and dispatch
    // overlapping RPC prompts while they await the same retained feedback.
    this.promptClaimed = true
    const promptAbort = new AbortController()
    this.promptAbort = promptAbort
    const setupSignal = signal === undefined ? promptAbort.signal : AbortSignal.any([signal, promptAbort.signal])
    const cancelBeforeDispatch = (): acp.PromptResponse => {
      // A Qwen wake can adopt a remote turn that already owns this input boundary.
      if (promptOptions.adoptAgentTurn === true) return { stopReason: 'cancelled' }
      throw new AcpPromptNotDispatchedError(true)
    }
    try {
      this.throwPendingAgentTurnFailure(onUpdate)
      await this.flushHostFeedback()
      if (this.hasPendingHostCalls() || this.hasUncommittedHostFeedback())
        throw new AcpHostSettlementError('ACP_HOST_GENERATION_STILL_ACTIVE')
      // A turn cancelled before dispatch has no remote outcome to reconcile.
      if (isAborted(signal)) return cancelBeforeDispatch()
      // Claim the prompt first, preventing further UI writes, then finish any
      // already admitted setting changes before sending this turn.
      await this.configWrite
      if (setupSignal.aborted) return cancelBeforeDispatch()
      this.throwPendingAgentTurnFailure(onUpdate)
      // The Host may already have restored a binding and written its WAL.
      // Let it retire this transport and retry that exact binding instead of
      // initialize() aborting our setup and disguising non-dispatch as a crash.
      // Automatic turns already belong to the Agent, even before adoption.
      if (promptOptions.adoptAgentTurn !== true && this.agentTurns.length === 0 && this.connectionNeedsRefresh())
        throw new AcpPromptNotDispatchedError()
      await this.start(setupSignal)
      this.throwPendingAgentTurnFailure(onUpdate)
      const connection = this.connection
      const sessionId = this.sessionId
      if (connection === undefined || sessionId === undefined) throw new Error('ACP session is not started')
      if (isAborted(signal)) return cancelBeforeDispatch()
      // A turn woken by a Qwen background/cron notice runs the turn Qwen has
      // already started instead of dispatching a new session/prompt.
      const adoptedTurn = promptOptions.adoptAgentTurn === true ? await this.nextAgentTurn(setupSignal) : undefined
      this.throwPendingAgentTurnFailure(onUpdate)
      if (isAborted(signal)) return cancelBeforeDispatch()
      const promptToolSnapshots =
        adoptedTurn === undefined ? new Map<string, acp.ToolCallUpdate>() : (this.promptToolSnapshots ?? new Map())
      if (adoptedTurn === undefined) this.promptToolSnapshots?.clear()
      this.promptToolSnapshots = promptToolSnapshots
      this.activeReview = promptOptions
      this.promptActive = true
      this.promptAbort = promptAbort
      let phaseAbort = new AbortController()
      this.promptPhaseAbort = phaseAbort
      this.promptSignal = signal
      const diagnosticsEnabled = this.options.diagnosticTrace?.enabled() === true
      const promptOrdinal = diagnosticsEnabled ? ++this.promptOrdinal : undefined
      const promptStartedAt = diagnosticsEnabled ? performance.now() : 0
      const diagnosticLeaseId = diagnosticsEnabled ? this.mcpLease?.diagnosticLeaseId : undefined
      const diagnosticSessionId = diagnosticsEnabled
        ? (this.options.diagnosticTrace?.id('dsh-session', this.options.diagnosticDshSessionId) ?? 'unavailable')
        : 'unavailable'
      const diagnosticAcpSessionId = diagnosticsEnabled
        ? (this.options.diagnosticTrace?.id('acp-session', sessionId) ?? 'unavailable')
        : undefined
      if (diagnosticsEnabled)
        this.options.diagnosticTrace?.emit({
          type: 'adapter-prompt/start',
          sessionId: diagnosticSessionId,
          ...(diagnosticAcpSessionId === undefined ? {} : { acpSessionId: diagnosticAcpSessionId }),
          promptOrdinal: promptOrdinal!,
          ...(diagnosticLeaseId === undefined ? {} : { leaseId: diagnosticLeaseId }),
        })
      const beginLease = (): void =>
        this.mcpLease?.beginPrompt(
          this.permissionSignal() ?? promptAbort.signal,
          onTeamReport,
          promptOrdinal,
          onTurnConcluded,
          // Natural prompt completion aborts setup/permission work but must not
          // cancel an already-dispatched Host body. When ACP has no external
          // Stop signal, provide a distinct live signal until lease shutdown.
          promptOptions.hostBodySignal ?? signal ?? new AbortController().signal,
          onSuccessfulToolResult,
        )
      beginLease()
      // Do not pass the turn signal into the RPC budget layer: abandoning an
      // in-flight JSON-RPC request poisons the connection. ACP cancellation is a
      // protocol notification followed by a bounded wait for this same prompt.
      const deliver = (notification: AcpSessionNotification): void => {
        const update = notification.update
        // Permission snapshots retain the original wire identity; only the presentation callback is normalized.
        const presented =
          notification.sessionId === sessionId &&
          (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
            ? this.mcpLease?.presentTool?.(update)
            : undefined
        onUpdate(
          presented === undefined
            ? notification
            : { ...notification, update: { ...update, ...presented } as typeof update },
        )
      }
      let remoteTurnMayHaveStarted = adoptedTurn !== undefined
      const wirePrompt = async (
        wireContent: acp.ContentBlock[],
        projection?: AcpPromptProjection,
      ): Promise<acp.PromptResponse> => {
        remoteTurnMayHaveStarted = false
        this.wirePromptActive = true
        try {
          const context: acp.ContentBlock[] = []
          const instructions = this.mcpLease?.instructions ?? null
          const instructionsChanged = this.deliveredMcpInstructions !== instructions
          if (instructionsChanged)
            context.push({
              type: 'text',
              text: generatedContextBlock(
                instructions ??
                  'Discard earlier DSH tool connection instructions. There are no current DSH connection instructions.',
              ),
            })
          const candidate = this.beginModelProjection(wireContent, projection)
          const blocks = [...context, ...candidate.content]
          const response = await connection.prompt(
            sessionId,
            blocks,
            (notification) => {
              // Qwen's discrete "background task completed" line is task state,
              // not part of the assistant answer.
              if (connection.agentInfo?.name === QWEN_AGENT_NAME && qwenTaskCompletion(notification) !== undefined)
                return
              // Qwen drains its cron queue before answering session/prompt: from
              // the echoed scheduled prompt on, the stream belongs to that turn.
              if (notification.sessionId === sessionId && this.liveAgentTurn()?.announced === false) return
              deliver(notification)
            },
            {
              beforeDispatchSignal: setupSignal,
              beforeDispatch: () => {
                promptOptions.beforeDispatch?.()
                // Host work has drained. Resolve ownership and consume the pending reasons
                // here so a rejected local admission leaves them for the real next prompt.
                if (
                  setupSignal.aborted ||
                  connection.isClosed ||
                  this.connection !== connection ||
                  this.sessionId !== sessionId
                )
                  throw new AcpPromptNotDispatchedError()
                const reasons = this.policyFeedback
                  .filter((note) => note.sessionId === sessionId && note.feedback.isCurrentOwner())
                  .map((note): acp.ContentBlock => ({
                    type: 'text',
                    text: generatedContextBlock(note.feedback.text),
                  }))
                blocks.splice(context.length, 0, ...reasons)
                this.clearPermissionFeedback()
                remoteTurnMayHaveStarted = true
                if (instructionsChanged) this.deliveredMcpInstructions = undefined
              },
            },
          )
          if (response.stopReason === 'end_turn' && !setupSignal.aborted && this.connection === connection) {
            candidate.confirm()
            this.deliveredMcpInstructions = instructions
          } else this.modelProjection = undefined
          return response
        } catch (error) {
          this.modelProjection = undefined
          if (!remoteTurnMayHaveStarted && setupSignal.aborted) return cancelBeforeDispatch()
          throw error
        } finally {
          this.wirePromptActive = false
        }
      }
      const prompting = (async (): Promise<acp.PromptResponse> => {
        if (adoptedTurn === undefined) return await wirePrompt(content, promptOptions.projection)
        const response = await this.adoptAgentTurn(connection, adoptedTurn, deliver)
        await connection.drainAgentTurnHostOperations(sessionId)
        const followup = promptOptions.followupContent
        if (followup === undefined || setupSignal.aborted) return response
        if (connection.isClosed)
          throw new AcpClientError('crash', 'ACP automatic turn connection closed before follow-up')
        // Close and drain the adopted capability generation before admitting
        // retained input. Native FS and MCP bodies cannot spill into its tools.
        this.mcpLease?.endPrompt({ stopReason: response.stopReason, remoteOutcomeKnown: true })
        phaseAbort.abort(new Error('ACP adopted turn ended'))
        await this.mcpLease?.drainPrompt?.()
        await this.flushHostFeedback()
        if (this.hasPendingHostCalls() || this.hasUncommittedHostFeedback())
          throw new AcpHostSettlementError('ACP_HOST_GENERATION_STILL_ACTIVE')
        if (setupSignal.aborted) return { stopReason: 'cancelled' }
        this.releaseAgentTurn(connection, sessionId, adoptedTurn)
        promptToolSnapshots.clear()
        phaseAbort = new AbortController()
        this.promptPhaseAbort = phaseAbort
        beginLease()
        // This is independently admitted input, not a retry of the automatic
        // turn. Its own response determines whether that input completed.
        return await wirePrompt(followup, promptOptions.followupProjection)
      })()
      let settled = false
      void prompting.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        },
      )
      const onAbort = (): void => {
        if (settled || !remoteTurnMayHaveStarted) return
        void connection.cancel(sessionId).catch(() => undefined)
        void waitWithin(prompting, this.cancelGraceMs).then(
          (response) => {
            if (response !== undefined || settled || this.connection !== connection || connection.isClosed) return
            // The remote outcome is now unknown. Closing the connection rejects
            // the still-pending prompt, allowing the adapter's existing recovery
            // guard to take over instead of hanging the DSH turn indefinitely.
            void connection.close().catch(() => undefined)
          },
          () => {
            /* prompt failed inside the grace period; no escalation needed */
          },
        )
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      if (isAborted(signal)) onAbort()
      let promptResponse: acp.PromptResponse | undefined
      let promptError: unknown
      try {
        promptResponse = await prompting
        return promptResponse
      } catch (error) {
        promptError = error
        throw error
      } finally {
        this.wirePromptActive = false
        signal?.removeEventListener('abort', onAbort)
        if (adoptedTurn !== undefined) this.releaseAgentTurn(connection, sessionId, adoptedTurn)
        void this.ensureQwenTasks()?.refresh()
        // Permission requests are scoped to this prompt, not merely to the
        // process connection. Natural completion must cancel an unresolved host
        // question just as Stop does, before another turn can begin.
        const externallyAborted = isAborted(signal)
        if (
          this.connection === connection &&
          (externallyAborted ||
            (promptResponse === undefined && remoteTurnMayHaveStarted) ||
            promptResponse?.stopReason === 'cancelled')
        )
          this.clearPermissionFeedback()
        this.mcpLease?.endPrompt({
          ...(promptResponse === undefined ? {} : { stopReason: promptResponse.stopReason }),
          externallyAborted,
          remoteOutcomeKnown: promptResponse !== undefined,
        })
        this.setHostSettlementPending(
          promptResponse !== undefined && (this.hasPendingHostCalls() || this.hasUncommittedHostFeedback()),
        )
        promptAbort.abort(new Error('ACP prompt lifetime ended'))
        let drainError: unknown
        if (
          remoteTurnMayHaveStarted &&
          promptResponse?.stopReason === 'cancelled' &&
          this.options.refreshSessionAfterCancelledPrompt?.(connection.agentInfo?.name)
        ) {
          this.refreshBeforeRestore = true
          this.refreshBindingSessionId = sessionId
        }
        if (this.mcpLease?.drainPrompt !== undefined) {
          try {
            await this.mcpLease.drainPrompt()
          } catch (error) {
            drainError = error
          }
        }
        this.setHostSettlementPending(this.hasPendingHostCalls() || this.hasUncommittedHostFeedback())
        const feedbackCommitFailure =
          drainError instanceof AcpHostSettlementError &&
          drainError.code === 'ACP_HOST_FEEDBACK_COMMIT_FAILED' &&
          promptResponse === undefined
        if (
          drainError instanceof AcpHostSettlementError &&
          drainError.code === 'ACP_HOST_FEEDBACK_COMMIT_FAILED' &&
          promptResponse !== undefined
        ) {
          drainError = new AcpHostSettlementError('ACP_HOST_FEEDBACK_COMMIT_FAILED', {
            remoteOutcomeKnown: true,
            remoteResponse: promptResponse,
          })
        }
        const structuredFailureError =
          feedbackCommitFailure && promptError !== undefined ? promptError : (drainError ?? promptError)
        const structuredFailure =
          diagnosticsEnabled && structuredFailureError !== undefined
            ? this.options.diagnosticTrace?.collect(() => ({
                operation: 'session/prompt' as const,
                errorCode: structuredAcpErrorCode(structuredFailureError),
                providerErrorKind: structuredProviderErrorKind(structuredFailureError),
                jsonRpcCode: structuredJsonRpcCode(structuredFailureError),
              }))
            : undefined
        if (diagnosticsEnabled)
          this.options.diagnosticTrace?.emit({
            type: 'adapter-prompt/end',
            sessionId: diagnosticSessionId,
            ...(diagnosticAcpSessionId === undefined ? {} : { acpSessionId: diagnosticAcpSessionId }),
            promptOrdinal: promptOrdinal!,
            ...(diagnosticLeaseId === undefined ? {} : { leaseId: diagnosticLeaseId }),
            durationMs: Math.max(0, Math.round(performance.now() - promptStartedAt)),
            stopReason:
              promptResponse?.stopReason === 'end_turn' ||
              promptResponse?.stopReason === 'max_tokens' ||
              promptResponse?.stopReason === 'cancelled' ||
              promptResponse?.stopReason === 'refusal' ||
              promptResponse?.stopReason === 'max_turn_requests'
                ? promptResponse.stopReason
                : 'unknown',
            ...(structuredFailure ?? {}),
          })
        if (this.promptAbort === promptAbort) {
          promptToolSnapshots.clear()
          if (this.promptToolSnapshots === promptToolSnapshots) this.promptToolSnapshots = undefined
          this.activeReview = undefined
          this.promptAbort = undefined
          phaseAbort.abort(new Error('ACP prompt phase ended'))
          if (this.promptPhaseAbort === phaseAbort) this.promptPhaseAbort = undefined
          this.promptSignal = undefined
          this.promptActive = false
        }
        if (drainError !== undefined && !(feedbackCommitFailure && promptError !== undefined)) throw drainError
      }
    } finally {
      promptAbort.abort(new Error('ACP prompt lifetime ended'))
      if (this.promptAbort === promptAbort) this.promptAbort = undefined
      this.promptClaimed = false
    }
  }

  /** A caller can withdraw a queued change while leaving an already dispatched reply with the session owner. */
  async setConfigOption(
    configId: string,
    value: string | boolean,
    signal?: AbortSignal,
    beforeDispatchSignal?: AbortSignal,
  ): Promise<void> {
    if (this.agentTurnFailure !== undefined) throw this.agentTurnFailure.view.error
    if (this.promptClaimed) throw new Error('ACP_CONFIG_CHANGE_DURING_PROMPT')
    const connection = this.connection
    const sessionId = this.sessionId
    if (connection === undefined || sessionId === undefined) throw new Error('ACP session is not started')
    const run = this.configWrite.then(async () => {
      beforeDispatchSignal?.throwIfAborted()
      signal?.throwIfAborted()
      if (connection !== this.connection || sessionId !== this.sessionId)
        throw new Error('ACP configuration connection changed')
      const response = await connection.setConfigOption(
        sessionId,
        configId,
        value,
        signal === undefined ? {} : { signal },
      )
      if (connection !== this.connection || sessionId !== this.sessionId)
        throw new Error('ACP configuration connection changed')
      this.configSnapshot = acpConfigOptionsSnapshot(response.configOptions)
    })
    this.configWrite = run.catch(() => undefined)
    await run
  }

  /** Set a legacy ACP mode for this runtime's session. */
  async setMode(modeId: string, signal?: AbortSignal, beforeDispatchSignal?: AbortSignal): Promise<void> {
    if (this.agentTurnFailure !== undefined) throw this.agentTurnFailure.view.error
    if (this.promptClaimed) throw new Error('ACP_CONFIG_CHANGE_DURING_PROMPT')
    const connection = this.connection
    const sessionId = this.sessionId
    if (connection === undefined || sessionId === undefined) throw new Error('ACP session is not started')
    const run = this.configWrite.then(async () => {
      beforeDispatchSignal?.throwIfAborted()
      signal?.throwIfAborted()
      if (connection !== this.connection || sessionId !== this.sessionId)
        throw new Error('ACP configuration connection changed')
      await connection.setMode(sessionId, modeId, signal === undefined ? {} : { signal })
      if (connection !== this.connection || sessionId !== this.sessionId)
        throw new Error('ACP configuration connection changed')
      this.currentMode = modeId
    })
    this.configWrite = run.catch(() => undefined)
    await run
  }

  /** Wait for positive managed-range exit evidence before giving an exclusive native ID to another process. */
  async closeForReplacement(): Promise<void> {
    await this.configWrite
    if (
      this.promptClaimed ||
      this.agentTurnFailure ||
      this.agentTurns.length > 0 ||
      (this.connection?.isTransportAvailable && this.qwenTasks?.hasPendingWork) ||
      this.pendingQuestions > 0 ||
      this.hostSettlementPendingValue ||
      this.hasPendingHostCalls() ||
      this.hasRetainedHostFeedback() ||
      this.hasUncommittedHostFeedback()
    )
      throw new AcpHostSettlementError('ACP_HOST_GENERATION_STILL_ACTIVE')
    const previouslyClosed = [...this.unconfirmedExits]
    await this.close()
    for (const connection of previouslyClosed) {
      if (await connection.confirmExit()) this.unconfirmedExits.delete(connection)
    }
    if (this.unconfirmedExits.size) throw new Error('ACP previous process exit was not confirmed')
  }

  /** Cancel initialization and await acquired resources and late setup cleanup before reuse. */
  close(): Promise<void> {
    return this.closeInternal()
  }

  private closeInternal(refreshOwner?: AbortController): Promise<void> {
    this.sessionCreationGeneration += 1
    this.sessionCreation?.updates.clear()
    this.sessionCreation = undefined
    if (this.cancelledRefreshController !== undefined && this.cancelledRefreshController !== refreshOwner)
      this.cancelledRefreshController.abort(new Error('ACP session runtime closed during cancelled-session refresh'))
    if (this.closing !== undefined) return this.closing

    // Capture one generation before signalling it. A concurrent restore waits
    // for this promise, and cleanup below only clears fields still owned by
    // this generation.
    const starting = this.starting
    const connection = this.connection ?? starting?.connection
    const lease = this.mcpLease
    const launch = this.launch
    const connectionAbort = this.connectionAbort
    const completion = Promise.withResolvers<void>()
    const closing = completion.promise
    this.closing = closing
    const operation = (async () => {
      starting?.controller.abort(new Error('ACP session runtime closed during setup'))
      const closeResources = (): Promise<void> => this.closeResources(connection, lease, launch, connectionAbort)
      const cleanup = starting === undefined ? closeResources() : (starting.cleanup ??= closeResources())
      // Startup owns resources that may still be acquired after cancellation,
      // such as a pending MCP lease. Its failure cleanup must settle as well.
      const [closed] = await Promise.allSettled([cleanup, starting?.task])
      if (closed.status === 'rejected') throw closed.reason
    })()
    void operation.then(completion.resolve, completion.reject)
    void closing.then(
      () => {
        if (this.closing === closing) this.closing = undefined
      },
      () => {
        if (this.closing === closing) this.closing = undefined
      },
    )
    return closing
  }

  private async closeResources(
    connection: AcpClientConnection | undefined,
    lease: AcpMcpLease | undefined,
    launch: AcpRuntimeLaunch | undefined,
    connectionAbort: AbortController | undefined,
  ): Promise<void> {
    this.clearPermissionFeedback()
    this.modelProjection = undefined
    this.deliveredMcpInstructions = undefined
    this.promptAbort?.abort(new Error('ACP session runtime closed'))
    for (const turn of this.agentTurns) turn.end({ error: new AcpAgentTurnOutcomeError('missing-terminal') })
    this.agentTurns = []
    this.notifyAgentTurnWaiters()
    const qwenTasks = this.qwenTasks
    qwenTasks?.beginClose()
    this.promptToolSnapshots?.clear()
    this.promptToolSnapshots = undefined
    this.activeReview = undefined
    connectionAbort?.abort()

    // MCP teardown is bounded independently. The subprocess owns a separate
    // bounded EOF/terminate ladder; wrapping both in cancelGraceMs could
    // abandon that ladder and let restore spawn while the old child lives.
    const leaseClose =
      lease === undefined
        ? Promise.resolve(undefined)
        : waitWithin(
            Promise.resolve().then(() => lease.close(this.cancelGraceMs)),
            this.cancelGraceMs,
          )
    const connectionClose = connection?.close()
    const results = await Promise.allSettled([leaseClose, connectionClose, launch?.close?.()])
    // A close request does not prove the Agent's private work has stopped.
    // Release native job waiters only after cleanup reports its actual result.
    if (connection && !connection.isCleanupConfirmed) this.unconfirmedExits.add(connection)
    qwenTasks?.close(connection?.isCleanupConfirmed === true)
    if (this.qwenTasks === qwenTasks) this.qwenTasks = undefined

    if (lease?.hasPendingCalls?.() === true || lease?.hasRetainedFeedback?.() === true) {
      this.retiredMcpLeases.add(lease)
      const settled = lease.waitForCallsSettled?.()
      if (settled !== undefined)
        void settled.then(
          () => {
            if (lease.hasPendingCalls?.() !== true && lease.hasRetainedFeedback?.() !== true)
              this.retiredMcpLeases.delete(lease)
          },
          () => {
            /* keep the lease reachable when settlement cannot be observed */
          },
        )
    }

    if (this.connection === connection && this.mcpLease === lease && this.launch === launch) {
      this.connection = undefined
      this.verifiedReviewConnection = undefined
      this.mcpLease = undefined
      this.sessionId = undefined
      this.launch = undefined
      // A confirmed cancelled response keeps the same durable ACP binding for
      // the next explicit user action. Preserve its last-known controls while
      // the process is retired so a passive UI refresh can still render them;
      // the next prompt/control write must restore the binding before use.
      if (!this.refreshBeforeRestore && this.agentTurnFailure === undefined) {
        this.configSnapshot = undefined
        this.currentMode = undefined
        this.modeSnapshot = undefined
        this.usageSnapshot = undefined
      }
    }
    if (this.connectionAbort === connectionAbort) this.connectionAbort = undefined

    const errors: unknown[] = []
    for (const result of results) if (result.status === 'rejected') errors.push(result.reason)
    if (errors.length > 0) throw new AggregateError(errors, 'ACP runtime cleanup failed')
  }

  private async createSession(starting: RuntimeStartup, signal?: AbortSignal): Promise<void> {
    const connection = this.connection
    if (connection === undefined) throw new Error('ACP connection is not started')
    starting.connection = connection
    const connectionAbort = this.connectionAbort
    if (connectionAbort === undefined) throw new Error('ACP connection is not active')
    const setupSignal = AbortSignal.any([
      starting.controller.signal,
      connectionAbort.signal,
      ...(signal === undefined ? [] : [signal]),
    ])
    setupSignal.throwIfAborted()
    const generation = ++this.sessionCreationGeneration
    const creation = {
      generation,
      connection,
      connectionAbort,
      updates: new Map<string, { configOptions?: acp.SessionConfigOption[]; currentModeId?: string }>(),
    }
    this.sessionCreation = creation
    try {
      const session = await connection.newSession(
        { cwd: this.options.cwd, mcpServers: this.mcpLease?.servers ?? [] },
        { signal: setupSignal },
      )
      setupSignal.throwIfAborted()
      connectionAbort.signal.throwIfAborted()
      if (
        generation !== this.sessionCreationGeneration ||
        this.connection !== connection ||
        this.connectionAbort !== connectionAbort
      )
        throw new Error('ACP session creation generation changed')
      if (this.launchRestore?.mayStartReplacement && session.sessionId === this.launchRestore.originalId)
        throw new Error('ACP replacement returned the previous native session ID')
      const staged = creation.updates.get(session.sessionId)
      if (staged?.configOptions !== undefined) this.configSnapshot = staged.configOptions
      if (staged?.currentModeId !== undefined) this.currentMode = staged.currentModeId
      this.applySessionSnapshot(session)
      this.sessionId = session.sessionId
      this.deliveredMcpInstructions = null
    } catch (error) {
      if (this.connection === connection && this.connectionAbort === connectionAbort)
        await (starting.cleanup ??= this.closeResources(connection, this.mcpLease, this.launch, connectionAbort)).catch(
          () => undefined,
        )
      throw error
    } finally {
      if (this.sessionCreation === creation) {
        creation.updates.clear()
        this.sessionCreation = undefined
      }
    }
  }

  private stageSessionCreationUpdate(
    connection: AcpClientConnection,
    connectionAbort: AbortController,
    notification: AcpSessionNotification,
  ): void {
    const creation = this.sessionCreation
    if (
      creation === undefined ||
      creation.connection !== connection ||
      creation.connectionAbort !== connectionAbort ||
      creation.generation !== this.sessionCreationGeneration ||
      connectionAbort.signal.aborted
    )
      return
    const update = notification.update
    if (update.sessionUpdate !== 'config_option_update' && update.sessionUpdate !== 'current_mode_update') return
    let staged = creation.updates.get(notification.sessionId)
    if (staged === undefined) {
      if (creation.updates.size >= 32) return
      staged = {}
    }
    if (update.sessionUpdate === 'config_option_update') {
      const configOptions = acpConfigOptionsSnapshot(update.configOptions)
      if (configOptions !== undefined) staged.configOptions = configOptions
    } else {
      if (update.currentModeId.length > ACP_CONFIG_IDENTIFIER_MAX) return
      staged.currentModeId = update.currentModeId
    }
    creation.updates.set(notification.sessionId, staged)
  }

  private async createConnection(starting: RuntimeStartup, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    // Teardown can arrive while prepareLaunch/initialize is still pending.
    // Own its cancellation before awaiting either, so a disposed session cannot
    // publish a newly initialized child after close() has returned.
    const connectionAbort = starting.controller
    this.connectionAbort = connectionAbort
    const setupSignal =
      signal === undefined ? connectionAbort.signal : AbortSignal.any([signal, connectionAbort.signal])
    const policyAtLaunch = this.options.hasAgyPreToolPolicy?.() === true
    const launch = await this.options.prepareLaunch(
      this.options.config,
      this.options.cwd,
      policyAtLaunch
        ? (input, transportSignal) =>
            this.handleAgyPreToolUse(input, AbortSignal.any([connectionAbort.signal, transportSignal]))
        : undefined,
    )
    try {
      setupSignal.throwIfAborted()
      this.launch = launch
      this.preToolPolicyAtLaunch = policyAtLaunch
      await this.startPreparedConnection(starting, setupSignal, launch)
    } catch (error) {
      if (this.launch === launch) this.launch = undefined
      // A concurrent close can precede prepareLaunch acquiring its resources.
      // The startup owner still releases them before close() can finish.
      await launch.close?.()
      throw error
    }
  }

  private async startPreparedConnection(
    starting: RuntimeStartup,
    setupSignal: AbortSignal,
    launch: AcpRuntimeLaunch,
  ): Promise<void> {
    const connectionAbort = starting.controller
    const spec: AcpConnectionSpec = {
      argv: [...launch.argv],
      cwd: this.options.cwd,
      env: launch.env,
      spawnPlan: launch.spawnPlan,
      subprocess: this.options.subprocess,
    }
    // Enabling review mid-session cannot certify capabilities that an earlier process may have loaded.
    const verifiedOrigin = await this.options.verifyReviewOrigin?.().catch(() => false)
    setupSignal.throwIfAborted()
    const fileSystemHandlers = this.options.createFileSystemHandlers?.({ cwd: this.options.cwd, env: launch.env })
    const terminalHandlers = this.options.createTerminalHandlers?.({ cwd: this.options.cwd, env: launch.env })
    const connection = new AcpClientConnection(spec, {
      hostOperationsAllowed: () => this.launchRestore === undefined && !connectionAbort.signal.aborted,
      ...(this.options.onProcessWarn === undefined ? {} : { onProcessWarn: this.options.onProcessWarn }),
      ...(this.options.enableClaudeDraftSubagents === true ? { enableClaudeDraftSubagents: true } : {}),
      ...(this.options.onCapabilityDegraded === undefined
        ? {}
        : { onCapabilityDegraded: this.options.onCapabilityDegraded }),
      ...(fileSystemHandlers === undefined ? {} : { fileSystemHandlers }),
      ...(terminalHandlers === undefined ? {} : { terminalHandlers }),
      ...(this.options.onPermissionRequest === undefined
        ? {}
        : {
            onPermissionRequest: async (
              params: acp.RequestPermissionRequest,
            ): Promise<acp.RequestPermissionResponse> => {
              this.pendingQuestions += 1
              try {
                return await this.handlePermissionRequest(params)
              } finally {
                this.pendingQuestions -= 1
              }
            },
          }),
      ...(this.options.onElicitationRequest === undefined
        ? {}
        : {
            onElicitationRequest: async (
              params: acp.CreateElicitationRequest,
            ): Promise<acp.CreateElicitationResponse> => {
              let signal = this.permissionSignal()
              if (!this.promptActive || isAborted(signal)) return { action: 'cancel' }
              const scope = params as { sessionId?: unknown; toolCallId?: unknown }
              const toolCall =
                scope.sessionId !== this.sessionId || typeof scope.toolCallId !== 'string'
                  ? undefined
                  : this.promptToolSnapshots?.get(scope.toolCallId)
              this.pendingQuestions += 1
              try {
                const lease = this.mcpLease
                const targetSignal = lease?.elicitationSignal?.(params, toolCall)
                if (targetSignal !== undefined)
                  signal = AbortSignal.any(signal === undefined ? [targetSignal] : [signal, targetSignal])
                const hostToolName = lease?.elicitationToolName?.(params, toolCall)
                const decisionCurrent = () =>
                  !isAborted(signal) &&
                  lease === this.mcpLease &&
                  (hostToolName === undefined ||
                    (toolCall !== undefined && this.promptToolSnapshots?.get(toolCall.toolCallId) === toolCall)) &&
                  lease?.signal.aborted !== true &&
                  lease?.validateElicitationDecision?.(params, toolCall) !== false
                if (!decisionCurrent()) return { action: 'cancel' }
                const policyForm =
                  hostToolName !== undefined &&
                  toolCall !== undefined &&
                  codexElicitationPolicyAvailable(connection.agentInfo?.name, params, toolCall)
                if (!policyForm && this.declineUnattendedQuestion(hostToolName)) return { action: 'cancel' }
                const response = await raceAbort(
                  this.options.onElicitationRequest!(
                    params,
                    signal,
                    hostToolName,
                    hostToolName === undefined ? undefined : toolCall,
                    connection.agentInfo != null && toolCall !== undefined
                      ? { agentName: connection.agentInfo.name, toolCall }
                      : undefined,
                    policyForm ? () => !this.declineUnattendedQuestion(hostToolName) : undefined,
                  ),
                  signal,
                  () => ({ action: 'cancel' as const }),
                )
                return decisionCurrent() ? response : { action: 'cancel' }
              } finally {
                this.pendingQuestions -= 1
              }
            },
          }),
      ...(this.options.qwenTaskJobs === undefined
        ? {}
        : {
            onQwenTurnStart: (params: QwenTurnStartParams) => this.startAgentTurn(params),
            onQwenTurnEnd: (params: QwenTurnEndParams) => {
              this.endAgentTurn(params)
            },
            onQwenActiveWork: () => this.updateAgentTurnWork(),
          }),
      onSessionUpdate: (notification) => {
        if (connectionAbort.signal.aborted) return
        this.stageSessionCreationUpdate(connection, connectionAbort, notification)
        if (this.launchRestore) {
          const kind = notification.update.sessionUpdate
          if (kind === 'current_mode_update' || kind === 'config_option_update' || kind === 'usage_update')
            this.applyUpdate(notification)
          return
        }
        this.routeAgentTurnUpdate(notification)
        this.applyUpdate(notification)
        this.replayHandler?.(notification)
        this.options.onSessionUpdate?.(notification)
      },
    })
    starting.connection = connection
    if (launch.close !== undefined) {
      const closeLaunch = launch.close
      const report = processWarningReporter(this.options.onProcessWarn)
      void connection.failed
        .catch(closeLaunch)
        .catch(() => report('Failed to release ACP process customizations after disconnect'))
    }
    try {
      await connection.initialize({ signal: setupSignal })
      setupSignal.throwIfAborted()
      this.mcpKey = this.options.mcpKey?.()
      this.mcpLease = await this.options.createMcpLease?.(connection.agentCapabilities)
      const permissions = launch.openCodeProjectPermissions
      const bridge = this.mcpLease
      if (permissions && bridge && isOpenCodePeer(connection.agentInfo?.name)) {
        // This connection binds its new private lease once. Failed publication
        // leaves it unbound. Keep the plugin entry available for native lazy
        // loading until the normal process-close hook releases the workspace.
        try {
          const [server] = bridge.servers
          const tools = bridge.openCodeProjectToolNames?.()
          if (
            bridge.servers.length === 1 &&
            server &&
            'type' in server &&
            server.type === 'http' &&
            !server.headers.length &&
            tools?.length
          ) {
            await permissions.bind({ serverName: server.name, url: server.url, tools })
          }
        } catch {
          processWarningReporter(this.options.onProcessWarn)(
            'OpenCode project tool permissions unavailable. Continuing with native permissions.',
          )
        }
      }
      setupSignal.throwIfAborted()
      this.connection = connection
      this.verifiedReviewConnection = verifiedOrigin ? connection : undefined
      this.connectionAbort = connectionAbort
      if (this.options.onPeerDisconnected) {
        void connection.failed
          .catch(() => {
            if (this.connection === connection) this.options.onPeerDisconnected?.()
          })
          .catch(() =>
            processWarningReporter(this.options.onProcessWarn)('Failed to notify session controls of disconnect'),
          )
      }
    } catch (error) {
      await connection.close().catch(() => undefined)
      if (!connection.isCleanupConfirmed) this.unconfirmedExits.add(connection)
      await this.mcpLease?.close().catch(() => undefined)
      this.mcpLease = undefined
      this.launch = undefined
      throw error
    }
  }

  private applySessionSnapshot(snapshot: {
    readonly configOptions?: readonly acp.SessionConfigOption[] | null
    readonly modes?: acp.SessionModeState | null
  }): void {
    if (snapshot.configOptions !== undefined && snapshot.configOptions !== null)
      this.configSnapshot = acpConfigOptionsSnapshot(snapshot.configOptions)
    if (
      snapshot.modes?.currentModeId !== undefined &&
      snapshot.modes.currentModeId.length <= ACP_CONFIG_IDENTIFIER_MAX
    ) {
      this.currentMode = snapshot.modes.currentModeId
      this.modeSnapshot = structuredClone(snapshot.modes)
    }
  }

  private applyUpdate(notification: AcpSessionNotification): void {
    // Claude's negotiated child-session updates share this connection. They
    // are forwarded to the external-subagent projector, but never own the
    // parent's model, mode, usage or permission snapshots.
    if (notification.sessionId !== (this.sessionId ?? this.restoringSessionId)) return
    const update = notification.update
    const diagnosticsEnabled = this.options.diagnosticTrace?.enabled() === true
    const diagnosticSessionId = diagnosticsEnabled
      ? (this.options.diagnosticTrace?.id('dsh-session', this.options.diagnosticDshSessionId) ?? 'unavailable')
      : 'unavailable'
    const diagnosticAcpSessionId = diagnosticsEnabled
      ? (this.options.diagnosticTrace?.id('acp-session', notification.sessionId) ?? 'unavailable')
      : undefined
    if (diagnosticsEnabled && (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')) {
      const toolNames = new Set([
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
      ])
      const rawToolName = (update as { readonly name?: unknown }).name
      const rawStatus = update.status
      this.options.diagnosticTrace?.emit({
        type: 'acp-tool/update',
        sessionId: diagnosticSessionId,
        ...(diagnosticAcpSessionId === undefined ? {} : { acpSessionId: diagnosticAcpSessionId }),
        ...(this.mcpLease?.diagnosticLeaseId === undefined ? {} : { leaseId: this.mcpLease.diagnosticLeaseId }),
        ...(this.promptActive ? { adapterPromptOrdinal: this.promptOrdinal } : {}),
        providerToolCallId: this.options.diagnosticTrace?.id('acp-tool-call', update.toolCallId) ?? 'unavailable',
        tool: typeof rawToolName === 'string' && toolNames.has(rawToolName) ? (rawToolName as never) : 'other',
        providerToolStatus:
          rawStatus === 'pending' || rawStatus === 'in_progress' || rawStatus === 'completed' || rawStatus === 'failed'
            ? rawStatus
            : 'unknown',
      })
    }
    if (diagnosticsEnabled && update.sessionUpdate === 'usage_update') {
      this.options.diagnosticTrace?.emit({
        type: 'acp-usage/update',
        sessionId: diagnosticSessionId,
        ...(diagnosticAcpSessionId === undefined ? {} : { acpSessionId: diagnosticAcpSessionId }),
        ...(this.promptActive ? { adapterPromptOrdinal: this.promptOrdinal } : {}),
        contextUsed: update.used,
        contextSize: update.size,
      })
    }
    if (
      (this.promptActive || this.liveAgentTurn() !== undefined) &&
      notification.sessionId === this.sessionId &&
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
    ) {
      // Keep permission enrichment prompt- and session-scoped. Agents stream
      // tool arguments before requesting permission, so the map is cleared at
      // every turn boundary and can never authorize data from another turn.
      const snapshots = this.promptToolSnapshots
      if (snapshots !== undefined) {
        const prior = snapshots.get(update.toolCallId)
        const next = mergeToolCallSnapshot(prior, update)
        snapshots.set(update.toolCallId, next)
        const reviewed = prior && this.reviewedOperations.get(prior)
        if (reviewed && update.status !== 'completed' && update.status !== 'failed') {
          // Compare the patch to the actual permission payload. It may have overridden
          // streamed arguments. Once an operation changes, a later reversal cannot revive it.
          const patched = mergeToolCallSnapshot(reviewed, update)
          if (
            (['kind', 'name', 'title', 'rawInput', 'content', 'locations', '_meta'] as const).every((key) =>
              isDeepStrictEqual(reviewed[key], patched[key]),
            )
          )
            this.reviewedOperations.set(next, reviewed)
        }
      }
    }
    if (update.sessionUpdate === 'config_option_update')
      this.configSnapshot = acpConfigOptionsSnapshot(update.configOptions)
    if (update.sessionUpdate === 'current_mode_update') {
      if (update.currentModeId.length <= ACP_CONFIG_IDENTIFIER_MAX) {
        this.currentMode = update.currentModeId
        if (this.modeSnapshot !== undefined)
          this.modeSnapshot = { ...this.modeSnapshot, currentModeId: update.currentModeId }
      }
    }
    if (update.sessionUpdate === 'usage_update') {
      const cost = update.cost
      this.usageSnapshot = {
        used: update.used,
        size: update.size,
        ...(cost === undefined
          ? {}
          : { cost: cost === null ? null : { amount: cost.amount, currency: cost.currency } }),
      }
    }
  }

  private ensureQwenTasks(): QwenBackgroundTasks | undefined {
    if (this.qwenTasks !== undefined) return this.qwenTasks
    const startJob = this.options.qwenTaskJobs
    const connection = this.connection
    const sessionId = this.sessionId
    if (
      startJob === undefined ||
      connection === undefined ||
      sessionId === undefined ||
      connection.agentInfo?.name !== QWEN_AGENT_NAME
    )
      return undefined
    this.qwenTasks = new QwenBackgroundTasks({
      startJob,
      log: (message) => console.warn(`dsh-acp: ${message}`),
      listTasks: async () => {
        if (connection !== this.connection || connection.isClosed) return undefined
        return qwenTaskSnapshots(await connection.extRequest('qwen/status/session/tasks', { sessionId }))
      },
      cancelTask: async (taskId, taskKind) => {
        if (connection !== this.connection || connection.isClosed) throw new Error('Qwen connection is unavailable')
        return await connection.extRequest('qwen/control/session/task/cancel', { sessionId, taskId, taskKind })
      },
    })
    return this.qwenTasks
  }

  private notifyAgentTurnWaiters(): void {
    for (const wake of [...this.agentTurnWaiters]) wake()
  }

  /** Resolve on the next Agent-turn state change or after `ms`. */
  private agentTurnChange(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined
      const wake = (): void => {
        if (timer !== undefined) clearTimeout(timer)
        this.agentTurnWaiters.delete(wake)
        signal?.removeEventListener('abort', wake)
        resolve()
      }
      timer = setTimeout(wake, Math.max(1, ms))
      this.agentTurnWaiters.add(wake)
      signal?.addEventListener('abort', wake, { once: true })
    })
  }

  private liveAgentTurn(): AgentTurn | undefined {
    const last = this.agentTurns.at(-1)
    return last !== undefined && last.ended === undefined ? last : undefined
  }

  private startAgentTurn(params: QwenTurnStartParams): QwenTurnStartResult {
    const notFound = (): never => {
      throw RequestError.methodNotFound('_qwencode/start_turn')
    }
    if (params.sessionId !== this.sessionId) return { accepted: false }
    if (this.agentTurnFailure !== undefined) return { accepted: false }
    // Only background notification turns are adopted; others keep Qwen's own fallback.
    if (params.source !== 'background_notification') return notFound()
    // A host prompt owns the session; Qwen retries the notification after it.
    if (this.promptClaimed && !this.awaitingAgentTurn) return { accepted: false }
    if (this.liveAgentTurn() !== undefined) return { accepted: false }
    const tasks = this.ensureQwenTasks()
    if (tasks === undefined) return notFound()
    const turn = this.createAgentTurn(params.turnId, true, params.taskId)
    // A host call already waiting adopts it directly; otherwise the task's
    // native job settles unawaited and DSH wakes the idle agent.
    if (!this.awaitingAgentTurn && !tasks.wake(params)) return notFound()
    this.agentTurns.push(turn)
    this.armAgentTurnWatchdog(turn)
    this.armAgentTurnAdoptionWatchdog(turn)
    this.promptToolSnapshots ??= new Map()
    this.connection?.setAgentTurnActive(params.sessionId, true)
    this.notifyAgentTurnWaiters()
    return { accepted: true }
  }

  private createAgentTurn(turnId: string, announced: boolean, taskId?: string): AgentTurn {
    const connection = this.connection
    const sessionId = this.sessionId
    if (connection === undefined || sessionId === undefined) throw new Error('ACP automatic turn has no owner')
    let resolveEnded!: (outcome: AgentTurnOutcome) => void
    const endedPromise = new Promise<AgentTurnOutcome>((resolve) => {
      resolveEnded = resolve
    })
    const turn: AgentTurn = {
      turnId,
      sessionId,
      connection,
      ...(taskId === undefined ? {} : { taskId }),
      announced,
      incomplete: false,
      buffer: [],
      listener: undefined,
      ended: undefined,
      endedPromise,
      workSeq: this.connection?.qwenActiveWorkSnapshot?.seq ?? 0,
      workReported: false,
      workFinished: false,
      shellTools: new Map(),
      end: (outcome) => {
        if (turn.ended !== undefined) return
        turn.ended = outcome
        if (turn.idleTimer !== undefined) clearTimeout(turn.idleTimer)
        if (turn.adoptionTimer !== undefined) clearTimeout(turn.adoptionTimer)
        resolveEnded(outcome)
      },
    }
    return turn
  }

  private endAgentTurn(params: QwenTurnEndParams): void {
    if (params.sessionId !== this.sessionId) return
    const turn = this.agentTurns.find((candidate) => candidate.turnId === params.turnId)
    if (turn === undefined) return
    if (params.reason === 'end_turn' && turn.incomplete) {
      this.finishAgentTurn(turn, { error: new AcpAgentTurnOutcomeError('incomplete-turn') })
      return
    }
    this.finishAgentTurn(
      turn,
      params.reason !== undefined && ACP_STOP_REASONS.has(params.reason)
        ? { stopReason: params.reason as acp.StopReason }
        : { error: new AcpAgentTurnOutcomeError('unrecognized-end-reason') },
    )
  }

  private finishAgentTurn(turn: AgentTurn, outcome: AgentTurnOutcome): void {
    if (turn.ended !== undefined) return
    turn.end(outcome)
    if ('error' in outcome && this.agentTurnFailure === undefined)
      this.agentTurnFailure = {
        view: { acpSessionId: turn.sessionId, turnId: turn.turnId, error: outcome.error },
        turn,
        // Earlier fast-ended turns may also still be waiting for the Host.
        // Preserve their ordered prefix rather than losing it on transport close.
        prefix: this.agentTurns.filter((candidate) => candidate.listener === undefined || candidate === turn),
      }
    const sessionId = this.sessionId
    if (sessionId !== undefined && this.liveAgentTurn() === undefined)
      this.connection?.setAgentTurnActive(sessionId, false)
    if (turn.listener === undefined) {
      // Not adopted yet: keep a bounded record for the woken host turn only.
      const stale = setTimeout(() => {
        if (turn.listener === undefined) this.agentTurns = this.agentTurns.filter((candidate) => candidate !== turn)
      }, 120_000)
      stale.unref?.()
    }
    this.notifyAgentTurnWaiters()
  }

  private routeAgentTurnUpdate(notification: AcpSessionNotification): void {
    if (
      this.agentTurnFailure !== undefined ||
      notification.sessionId !== this.sessionId ||
      this.connection?.isClosed === true ||
      this.connection?.agentInfo?.name !== QWEN_AGENT_NAME
    )
      return
    const completion = qwenTaskCompletion(notification)
    if (completion !== undefined) {
      this.ensureQwenTasks()?.complete(completion, this.wirePromptActive)
      return
    }
    let turn = this.liveAgentTurn()
    if (this.wirePromptActive && turn?.announced !== false && scheduledTurnLabel(notification.update) === undefined)
      return
    if (turn === undefined) {
      // Qwen runs cron/loop turns (and announced turns it fell back on) with
      // no start/end markers. Adopt them like a background turn instead of
      // dropping their output and failing their approvals. A scheduled echo
      // may arrive while the finishing prompt is still on the wire.
      if (this.promptClaimed && !this.awaitingAgentTurn && scheduledTurnLabel(notification.update) === undefined) return
      if (!isTurnContent(notification.update)) return
      turn = this.startUnannouncedTurn(notification)
      if (turn === undefined) return
    }
    // A cancellation can carry the same marker. Latch it without settling so
    // the explicit terminal receipt retains its own non-success semantics.
    if (turn.announced && isIncompleteQwenTurnUpdate(notification.update, turn.turnId)) turn.incomplete = true
    if (!turn.announced || isOwnedQwenTurnUpdate(notification.update, turn.turnId)) {
      this.trackAgentTurnUpdate(turn, notification.update)
    }
    if (turn.listener !== undefined) turn.listener(notification)
    else if (turn.buffer.length < AGENT_TURN_BUFFER_MAX) turn.buffer.push(notification)
  }

  private unannouncedSeq = 0

  private startUnannouncedTurn(notification: AcpSessionNotification): AgentTurn | undefined {
    const tasks = this.ensureQwenTasks()
    const sessionId = this.sessionId
    if (tasks === undefined || sessionId === undefined) return undefined
    this.unannouncedSeq += 1
    const turn = this.createAgentTurn(`unannounced:${String(this.unannouncedSeq)}`, false)
    if (
      !this.awaitingAgentTurn &&
      !tasks.wake({ label: scheduledTurnLabel(notification.update) ?? 'Qwen automatic turn' })
    )
      return undefined
    this.agentTurns.push(turn)
    this.armAgentTurnAdoptionWatchdog(turn)
    this.promptToolSnapshots ??= new Map()
    this.connection?.setAgentTurnActive(sessionId, true)
    this.notifyAgentTurnWaiters()
    return turn
  }

  /** Request/usage markers end model rounds, not the tool/Stop-hook work after them. */
  private trackAgentTurnUpdate(turn: AgentTurn, update: AcpSessionNotification['update']): void {
    if (turn.workFinished) return
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      const known = turn.shellTools.get(update.toolCallId)
      const shell = update.kind === 'execute' || update._meta?.toolName === 'run_shell_command' || known !== undefined
      if (shell && known !== 'settled') {
        const status = update.status
        turn.shellTools.set(
          update.toolCallId,
          status === 'completed' || status === 'failed'
            ? 'settled'
            : status === 'in_progress'
              ? 'running'
              : (known ?? 'pending'),
        )
      }
    }
    this.armAgentTurnWatchdog(turn)
  }

  private ownsAgentTurn(turn: AgentTurn): boolean {
    return this.connection === turn.connection && this.sessionId === turn.sessionId && turn.ended === undefined
  }

  private agentTurnHasHostWork(turn: AgentTurn): boolean {
    return (
      this.pendingQuestions > 0 ||
      this.hasPendingHostCalls() ||
      turn.connection.hasPendingAgentTurnHostOperations(turn.sessionId)
    )
  }

  private failAgentTurnReporting(turn: AgentTurn): void {
    if (!this.ownsAgentTurn(turn)) return
    this.finishAgentTurn(turn, { error: new AcpAgentTurnOutcomeError('missing-terminal') })
    // Capture this generation; an old timer may never close a replacement connection.
    void turn.connection.close().catch(() => undefined)
  }

  private armAgentTurnAdoptionWatchdog(turn: AgentTurn): void {
    if (turn.adoptionTimer !== undefined) clearTimeout(turn.adoptionTimer)
    turn.adoptionTimer = setTimeout(() => {
      if (!this.ownsAgentTurn(turn) || turn.listener !== undefined) return
      if (this.agentTurnHasHostWork(turn) || this.promptActive || this.awaitingAgentTurn)
        this.armAgentTurnAdoptionWatchdog(turn)
      else this.failAgentTurnReporting(turn)
    }, this.options.agentTurnAdoptionMs ?? AGENT_TURN_ADOPTION_MAX_MS)
    turn.adoptionTimer.unref?.()
  }

  private armAgentTurnWatchdog(turn: AgentTurn): void {
    if (turn.idleTimer !== undefined) clearTimeout(turn.idleTimer)
    const interval = turn.connection.qwenActiveWorkIntervalMs
    turn.idleTimer = setTimeout(
      () => {
        if (!this.ownsAgentTurn(turn)) return
        // An unanswered human question can legitimately remain open. Missing
        // reporting otherwise makes the outcome unknown, never end_turn.
        if (this.agentTurnHasHostWork(turn)) this.armAgentTurnWatchdog(turn)
        else this.failAgentTurnReporting(turn)
      },
      this.options.unannouncedIdleMs ??
        (interval === undefined || (turn.announced && !turn.workReported) ? 180_000 : interval * 3),
    )
    turn.idleTimer.unref?.()
  }

  private updateAgentTurnWork(): void {
    const turn = this.liveAgentTurn()
    const snapshot = this.connection?.qwenActiveWorkSnapshot
    const interval = this.connection?.qwenActiveWorkIntervalMs
    if (turn === undefined || snapshot === undefined || interval === undefined || snapshot.seq <= turn.workSeq) return
    turn.workSeq = snapshot.seq
    const session = snapshot.sessions.find((candidate) => candidate.sessionId === turn.sessionId)
    if (turn.workFinished) return
    if (turn.announced && session?.finishedBackgroundTurnId === turn.turnId) {
      // An explicit finished execution is not a stop reason. Give its ordered
      // terminal receipt a reporting window; missing receipt stays unknown.
      turn.workFinished = true
      turn.workReported = true
      this.armAgentTurnWatchdog(turn)
      return
    }
    const active =
      session?.holds.some(
        (hold) =>
          (!turn.announced && hold.category === 'session' && hold.id === 'session:active-turn') ||
          (turn.announced && hold.category === 'notification' && hold.id === turn.taskId) ||
          (turn.announced &&
            hold.category === 'shell' &&
            hold.id === 'background-shells' &&
            [...turn.shellTools.values()].includes('running')),
      ) === true
    if (active) {
      turn.workReported = true
      this.armAgentTurnWatchdog(turn)
      return
    }
    // Even a fresh active -> idle transition says nothing about success, failure,
    // or cancellation. Keep waiting for an explicit terminal outcome; if it never
    // arrives, the watchdog preserves uncertainty instead of admitting follow-up.
  }

  private async waitForAdoption(): Promise<void> {
    const deadline = Date.now() + AGENT_TURN_ADOPTION_MAX_MS
    while (
      !this.promptActive &&
      this.liveAgentTurn() !== undefined &&
      Date.now() < deadline &&
      this.connection?.isClosed !== true
    ) {
      await this.agentTurnChange(Math.min(1_000, deadline - Date.now()))
    }
  }

  /** Oldest unadopted Agent turn, waiting briefly for Qwen's announcement. */
  private async nextAgentTurn(signal: AbortSignal): Promise<AgentTurn | undefined> {
    const pick = (): AgentTurn | undefined => this.agentTurns.find((turn) => turn.listener === undefined)
    const deadline = Date.now() + (this.options.agentTurnWaitMs ?? 5_000)
    this.awaitingAgentTurn = true
    try {
      let turn = pick()
      while (turn === undefined && !signal.aborted && Date.now() < deadline && this.connection?.isClosed !== true) {
        await this.agentTurnChange(deadline - Date.now(), signal)
        turn = pick()
      }
      return turn
    } finally {
      this.awaitingAgentTurn = false
    }
  }

  /** Present an Agent-initiated turn as the current prompt until it ends. */
  private adoptAgentTurn(
    connection: AcpClientConnection,
    turn: AgentTurn,
    deliver: (notification: AcpSessionNotification) => void,
  ): Promise<acp.PromptResponse> {
    if (turn.adoptionTimer !== undefined) clearTimeout(turn.adoptionTimer)
    for (const notification of turn.buffer.splice(0)) deliver(notification)
    turn.listener = deliver
    this.notifyAgentTurnWaiters()
    return Promise.race([turn.endedPromise, connection.failed]).then((outcome) => {
      if ('error' in outcome) throw outcome.error
      return { stopReason: outcome.stopReason }
    })
  }

  private releaseAgentTurn(connection: AcpClientConnection, sessionId: string, turn: AgentTurn): void {
    if (turn.idleTimer !== undefined) clearTimeout(turn.idleTimer)
    if (turn.adoptionTimer !== undefined) clearTimeout(turn.adoptionTimer)
    turn.listener = () => undefined
    this.agentTurns = this.agentTurns.filter((candidate) => candidate !== turn)
    if (this.liveAgentTurn() === undefined) connection.setAgentTurnActive(sessionId, false)
  }

  private throwPendingAgentTurnFailure(deliver: (notification: AcpSessionNotification) => void): void {
    const failed = this.agentTurnFailure
    if (failed === undefined) return
    for (const turn of failed.prefix) {
      for (const notification of turn.buffer.splice(0)) deliver(notification)
      turn.listener = () => undefined
    }
    this.agentTurns = this.agentTurns.filter((turn) => !failed.prefix.includes(turn))
    throw failed.view.error
  }

  private permissionSignal(): AbortSignal | undefined {
    const connectionSignal = this.connectionAbort?.signal
    const promptLifetimeSignal = this.promptAbort?.signal
    const promptSignal = this.promptSignal
    const signals = [connectionSignal, promptLifetimeSignal, this.promptPhaseAbort?.signal, promptSignal].filter(
      (signal): signal is AbortSignal => signal !== undefined,
    )
    if (signals.length === 0) return undefined
    if (signals.length === 1) return signals[0]
    return AbortSignal.any(signals)
  }

  private async handleAgyPreToolUse(
    input: AgyPreToolUseInput,
    transportSignal: AbortSignal,
  ): Promise<AgyPreToolUseReply> {
    const info = this.connection?.agentInfo
    const snapshots = this.promptToolSnapshots
    const evaluate = this.options.onAgyPreToolUse
    if (input.toolName !== 'run_command') return { decision: 'delegate' }
    // Only the verified executable receives this endpoint. Correlate its call, not its display version.
    if (!evaluate || info?.name !== 'Antigravity ACP Server') return HOOK_UNAVAILABLE
    const promptSignal = this.permissionSignal()
    if (!this.promptActive || !snapshots || !promptSignal || input.sessionId !== this.sessionId || !input.cwd)
      return HOOK_UNAVAILABLE
    const signal = AbortSignal.any([promptSignal, transportSignal])
    if (input.cwd !== this.options.cwd) {
      try {
        if ((await realpath(input.cwd)) !== (await realpath(this.options.cwd))) return HOOK_UNAVAILABLE
      } catch {
        return HOOK_UNAVAILABLE
      }
    }
    return this.preToolCalls.decide(input, snapshots, signal, evaluate)
  }

  private declineUnattendedQuestion(hostToolName?: string): boolean {
    const reason = this.options.unattendedQuestionReason?.(hostToolName)
    if (reason === undefined) return false
    this.activeReview?.onDelegationBlocked?.(reason)
    return true
  }

  private async handlePermissionRequest(params: acp.RequestPermissionRequest): Promise<acp.RequestPermissionResponse> {
    const cancelled = (): acp.RequestPermissionResponse => ({ outcome: { outcome: 'cancelled' } })
    // A Qwen-initiated turn may ask before the woken host turn has adopted it.
    if (!this.promptActive && params.sessionId === this.sessionId && this.liveAgentTurn() !== undefined)
      await this.waitForAdoption()
    if (!this.promptActive || this.sessionId === undefined || params.sessionId !== this.sessionId) return cancelled()
    const handler = this.options.onPermissionRequest
    if (handler === undefined) return cancelled()
    const signal = this.permissionSignal()
    if (isAborted(signal)) return cancelled()
    if (this.connection?.agentInfo?.name === QWEN_AGENT_NAME && isQwenUserQuestion(params)) {
      if (this.declineUnattendedQuestion()) return cancelled()
      // User questions need an actual answer, even when AI approval is enabled.
      const ask = this.options.onQwenQuestion
      if (ask === undefined) return cancelled()
      return await raceAbort(ask(params, signal), signal, cancelled)
    }
    const snapshots = this.promptToolSnapshots
    const request = {
      ...params,
      toolCall: permissionToolCall(snapshots, params.toolCall),
    }
    const review = this.activeReview
    const input = review?.reviewInput?.()
    if (input && snapshots && request.toolCall.status !== 'completed' && request.toolCall.status !== 'failed') {
      const previous = snapshots.get(request.toolCall.toolCallId) ?? { toolCallId: request.toolCall.toolCallId }
      snapshots.set(request.toolCall.toolCallId, previous)
      this.reviewedOperations.set(previous, request.toolCall)
    }
    const lease = this.mcpLease
    const currentPeerIdentity = () => {
      const previous = snapshots?.get(params.toolCall.toolCallId)
      const peer = this.connection?.agentInfo
      return (
        devinPermissionIdentity(peer, previous, params.toolCall) ??
        qwenPermissionIdentity(peer?.name, previous, params.toolCall)
      )
    }
    const inspectPromise = Promise.resolve(lease?.inspectPermission?.(request, currentPeerIdentity()))
    const targetSignal = lease?.permissionSignal?.(request)
    const inspectionSignal =
      targetSignal === undefined
        ? signal
        : AbortSignal.any(signal === undefined ? [targetSignal] : [signal, targetSignal])
    let inspected: Awaited<typeof inspectPromise>
    if (inspectionSignal === undefined) inspected = await inspectPromise
    else {
      const abortToken = Symbol('permission-abort')
      let onAbort: (() => void) | undefined
      const aborted = new Promise<typeof abortToken>((resolve) => {
        onAbort = () => resolve(abortToken)
        if (isAborted(inspectionSignal)) onAbort()
        else inspectionSignal.addEventListener('abort', onAbort, { once: true })
      })
      try {
        const result = await Promise.race([inspectPromise, aborted])
        if (result === abortToken) return cancelled()
        inspected = result
      } finally {
        if (onAbort !== undefined) inspectionSignal.removeEventListener('abort', onAbort)
      }
    }
    if (this.options.onPermissionCheck !== undefined) {
      // Audit stores only the bounded decision facts, never capability names or addresses.
      try {
        await this.options.onPermissionCheck(inspected ?? { reason: 'bridge-unavailable' }, request)
      } catch {
        return cancelled()
      }
    }
    // A matching DSH title alone does not establish identity, but it
    // is ambiguous ownership and must retain the bridge's revocation fence.
    const ownedByBridge = inspected?.reason !== 'identity-unmatched' || inspected.titleMatchesCurrentTool === true
    const decisionRevoked = () =>
      (targetSignal !== undefined || inspected?.reason === 'approval-required') &&
      lease?.validatePermissionDecision?.(request, currentPeerIdentity()) === false
    if (
      isAborted(inspectionSignal) ||
      inspected?.reason === 'inactive-connection' ||
      inspected?.reason === 'inactive-prompt' ||
      (ownedByBridge && (lease !== this.mcpLease || lease?.signal.aborted)) ||
      decisionRevoked()
    )
      return cancelled()
    // Reuse the checked identity and revocation decision recorded in the audit.
    if (inspected?.reason === 'invalid-tool-name') return inspected.response ?? cancelled()
    // Resolve bridge decisions against the original wire identity first; normalize
    // only the request shown by the native approval surface.
    // Native Agent permissions outlive an unrelated MCP bridge. A permission
    // for this bridge instead remains revocable while the user is answering;
    // a late answer cannot authorize a retired capability.
    const approvalSignal =
      ownedByBridge && lease !== undefined
        ? AbortSignal.any(inspectionSignal === undefined ? [lease.signal] : [inspectionSignal, lease.signal])
        : inspectionSignal
    const verifiedToolName =
      inspected?.reason === 'approval-required' && targetSignal !== undefined ? inspected.verifiedToolName : undefined
    const sessionModel = input?.model?.()
    const intent = input?.capture?.()
    let denial: AcpPermissionFeedback | undefined
    const pending = handler(
      { ...request, toolCall: lease?.presentTool?.(request.toolCall) ?? request.toolCall },
      approvalSignal,
      (feedback) => {
        denial = feedback
      },
      input && {
        task: intent?.task ?? input.task,
        ...(intent && { intentCurrent: intent.current }),
        sessionModel,
        verifiedActorCwd:
          this.verifiedReviewConnection && this.connection === this.verifiedReviewConnection
            ? this.options.cwd
            : undefined,
        agent: this.connection?.agentInfo,
        toolCall: request.toolCall,
        current: () => {
          if (
            !this.promptActive ||
            this.promptToolSnapshots !== snapshots ||
            this.activeReview?.reviewInput?.() !== input
          )
            return false
          if (isOpenCodePeer(this.connection?.agentInfo?.name) && sessionModel !== input.model?.()) return false
          const latest = snapshots?.get(request.toolCall.toolCallId)
          return latest !== undefined && this.reviewedOperations.get(latest) === request.toolCall
        },
        humanOnly:
          isOpenCodeChildPermission(
            this.connection?.agentInfo?.name,
            params._meta,
            params.toolCall._meta,
            request.toolCall._meta,
            snapshots?.get(request.toolCall.toolCallId)?._meta,
          ) ||
          (verifiedToolName === undefined && isDevinMcpRequest(this.connection?.agentInfo, request.toolCall)) ||
          (inspected !== undefined &&
            (inspected.reason === 'identity-unmatched'
              ? inspected.titleMatchesCurrentTool === true
              : !verifiedToolName)),
      },
      verifiedToolName,
    )
    // Recheck after the race, even when the answer resolved in the same microtask as cancellation.
    const response = await raceAbort(pending, approvalSignal, cancelled)
    if (
      isAborted(approvalSignal) ||
      (ownedByBridge && lease !== this.mcpLease) ||
      decisionRevoked() ||
      !permissionResponseCurrent(response)
    ) {
      // If cancellation won the race, the review scope still owns any outstanding audit write.
      // A selected answer that arrives after this point must also carry its withdrawal.
      if (response.outcome.outcome === 'cancelled') void pending.then(discardPermissionResponse).catch(() => {})
      return discardPermissionResponse(response)
    }
    if (
      denial !== undefined &&
      denial.isCurrentOwner() &&
      (denial.selectedOptionId === undefined ||
        (response.outcome.outcome === 'selected' && response.outcome.optionId === denial.selectedOptionId))
    ) {
      // Keep only recent context if an Agent makes many denied calls in one turn.
      if (this.policyFeedback.length === POLICY_FEEDBACK_MAX) this.policyFeedback.shift()
      this.policyFeedback.push({ sessionId: request.sessionId, feedback: denial })
      if (denial.unattended) review?.onDelegationBlocked?.(denial.text)
      if (denial.reviewDecline) {
        try {
          review?.onReviewDecline?.(denial.reviewDecline)
        } catch {
          // Presentation is additive; a closed view cannot change an audited permission reply.
        }
      }
    }
    return response
  }
}
