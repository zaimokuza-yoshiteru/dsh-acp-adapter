import { codeBuddyBashFailed, isCodeBuddyConnection } from '../../agents/codebuddy.ts'
/** ACP profile as an ordinary DSH LLM provider route. */
/// <reference types="node" />

import {
  activitiesForNotification,
  activityRawDetail,
  activityStatus,
  isTerminalActivityStatus,
  withExternalDelegations,
  type NormalizedActivity,
} from './notification-activities.ts'
import { ACP_ACTIVITY_RAW_MAX } from '../../persistence/sidecar.ts'
import { sameTransferLocation } from '../../contract/handoff.ts'
import { createCodeBuddyReviewRecorder } from './codebuddy-review.ts'
import { SessionControls, acpSelectValues } from './session-controls.ts'
import type {
  AcpAgentSessionSnapshotView as AgentSessionSnapshotView,
  AcpAgentSessionOptionWrite as AgentSessionOptionWrite,
} from '../../contract/remote.ts'

import fs from 'node:fs'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import type * as acp from '@agentclientprotocol/sdk'
import { RequestError } from '@agentclientprotocol/sdk'
import type { Context } from '@deepseek-ai/cordis'
import type {} from './live-diagnostics.ts'
import { admitEncodedImages } from '@deepseek-ai/dsh-attachment'
import type { AttachmentStore, ImageMediaType } from '@deepseek-ai/dsh-attachment'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  FinishReason,
  GenerateOptions,
  LlmCallConfig,
  ToolSchema,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  ResolvedRetryPolicy,
  StreamChunk,
  UserMessage,
} from '@deepseek-ai/dsh-llm'
import {
  AcpStubAdapter,
  checkedReviewModels,
  reasoningInfoFromConfigOptions,
  supportsNamedModelSwitch,
} from './llm-stub.ts'
import type { AcpProbeCacheEntry } from './llm-stub.ts'
import type { AcpStubAgentConfig } from '../../domain/session/agent-config.ts'
import type { SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import type { AcpLogFields } from '../../domain/observability/logging.ts'
import {
  AcpForkPreDispatchError,
  AcpPromptNotDispatchedError,
  AcpSessionRefreshAbortedError,
  AcpSessionRefreshRetryError,
  AcpRestoreUnsupportedError,
  AcpSessionRuntime,
} from '../../runtime/session/session-runtime.ts'
import type { AcpPendingAgentTurnFailure, AcpRuntimeContextUsage } from '../../runtime/session/session-runtime.ts'
import {
  acpLaunchEnvironment,
  acpLaunchFingerprint,
  acpLaunchFingerprintsCompatible,
  acpSessionLaunchCanContinue,
  profileLaunchIdentityHash,
} from '../../domain/session/launch-fingerprint.ts'
import {
  assertIdleForLaunchReplacement,
  launchRestoreUnavailable,
  type LaunchRestoreOperation,
  type LaunchRestoreResult,
} from './edited-launch.ts'
import {
  permittedContinuation,
  directTextDigest,
  startHistoryContinuation,
  historyControlKey,
} from './history-continuation.ts'
import { prepareAgentLaunch } from './agent-launch.ts'
import { openCodeProjectToolSelection } from './local-profile-file-tools.ts'
import { isAgyPreToolUseCandidate } from '../../runtime/process/agy-pre-tool-use.ts'
import { agyPreToolPolicy } from './agy-pre-tool-policy.ts'
import { buildAcpSpawnPlan } from '../../domain/policy/sandbox.ts'
import { effectiveRuntimeOf, retiredAgentReason } from '../../contract/agent-config.ts'
import {
  isOpenCodeQuestion,
  sameSwitchableAgent,
  sessionCompatibilityOptions,
  supportsAgentManagedModels,
} from '../../agents/compatibility.ts'
import { hostProgramCalls } from '../tools/program-call-receipts.ts'
import type { AcpProgramCalls } from '../../contract/program-calls.ts'
import { captureImDisconnect, imInputKey, isImInput, proveImContinuation } from './im-continuation.ts'
import { isTemporaryDisconnect, originalSessionSetup } from './original-session-setup.ts'
import { DispatchLedger } from '../../runtime/session/dispatch-ledger.ts'
import { managedModelResendSource } from './managed-model-resend.ts'
import {
  managedModelUnavailable,
  managedModelSnapshot,
  verifyManagedDispatch,
  type ManagedDispatchReceipt,
} from './managed-model.ts'
import {
  ManagedModelTurnObservation,
  assertManagedModelImageInput,
  clearManagedModelDeliveryFailure,
  lastConfirmedBindingModel,
  readManagedModelFeedback,
} from './managed-model-feedback.ts'
import { firstTurnOptionsSchema } from '../../domain/session/first-turn-options.ts'
import {
  confirmFirstTurnOptions,
  confirmSessionOptions,
  offersFirstTurnOption,
  preselectionUnavailable,
  updatedPreselection,
  withPreselection,
} from './first-turn-options.ts'
import { captureDelegatedMode, delegatedModeUnavailable, hasDelegatedModePolicy } from './delegated-member-mode.ts'
import { StreamHandoff } from './stream-handoff.ts'
import type { ConfirmedNamedModelSwitch, NamedModelSteps } from './named-model-compaction.ts'
import type { DispatchLedgerStore } from '../../runtime/session/dispatch-ledger.ts'
import { admitCurrentStep } from '../../domain/session/current-step-admission.ts'
import { AcpAdmissionError } from '../../domain/session/current-step-admission.ts'
import type { CurrentStepProof, SessionLike } from '../../domain/session/current-step-admission.ts'
import { ExternalDelegationNormalizer } from '../../domain/subagent/external-delegation.ts'
import {
  EXTERNAL_DELEGATION_PENDING_LIMIT,
  type ExternalDelegationLiveFact,
  type ExternalDelegationObservation,
} from '../../domain/subagent/external-delegation.ts'
import {
  acpCanonicalHash16,
  hasReconnectableDispatch,
  modeIntentBindingKey,
  permitsLaunchVerification,
} from '../../persistence/sidecar.ts'
import { acpOptionsSnapshotOf } from '../../persistence/options-snapshot.ts'
import type { AcpBindingData, AcpFileSystemAuditData, AcpRecoveryState, AcpSidecar } from '../../persistence/sidecar.ts'
import type { AcpSessionForkReason, AcpTerminalAuditData } from '../../domain/policy/events.ts'
import { hostSystemPrompt } from '../../domain/session/host-system-prompt.ts'
import { AcpPromptContentError, prepareAcpPrompt, skillRouteForTools } from '../../domain/session/prompt-content.ts'
import { currentModelContextSnapshots } from '../../domain/session/model-context-snapshots.ts'
import { generatedContextBlock, type AcpPromptProjection } from '../../runtime/text-block-boundary.ts'
import { createAcpFileSystemHandlers } from '../../runtime/client-capabilities/filesystem.ts'
import { createAcpTerminalHandlers } from '../../runtime/client-capabilities/terminal.ts'
import { HostTerminalOutcomes } from './terminal-outcomes.ts'
import { activityHostToolControlOutcome, type AcpHostToolControlOutcome } from '../../contract/tool-control-outcome.ts'
import type { AcpTerminalJobStarter } from '../../runtime/client-capabilities/terminal-job.ts'
import {
  createAcpNativePermissionHandler,
  NO_EXTERNAL_POLICY,
  type AcpNativeApprovalService,
  type AcpNativePermissionBridgeDeps,
} from '../../domain/policy/permissions.ts'
import { createPermissionCheckAudit } from '../../domain/policy/events.ts'
import { permissionCopy } from '../../domain/policy/permission-copy.ts'
import type { AcpPermissionAuditChannel } from '../../domain/policy/permissions.ts'
import { randomUUID } from 'node:crypto'
import { codexElicitationPolicyAvailable } from '../../agents/codex.ts'
import { readExternalPolicyDecision } from '../../contract/permission-policy.ts'
import { createAcpNativeElicitationHandler } from '../../domain/policy/elicitation.ts'
import { createQwenQuestionHandler } from '../../domain/policy/qwen-question.ts'
import { QWEN_TASK_JOB_KIND, type QwenTaskJobStarter } from '../../runtime/session/qwen-background.ts'
import type { AcpPromptOptions, AcpRuntimeBindingRef } from '../../runtime/session/session-runtime.ts'
import type { AcpPermissionReviewContext } from '../../runtime/session/session-runtime.ts'
import { verifyOpenCodeActorOrigin } from '../approval-review/opencode/review-config.ts'
import {
  approvalReviewAgent,
  supportsLocalApprovalReview,
  type ReviewHighRiskAction,
} from '../../contract/approval-review.ts'
import { SessionReviewActivity, type ApprovalReviewConnection } from '../approval-review/session-activity.ts'
import { type ReviewDestination, ApprovalReviewScope } from '../approval-review/scope.ts'
import { approvalReviewInput, type ApprovalReviewIntents } from '../subagent/approval-intent.ts'
import type { AcpNativeQuestionUnavailable, AcpNativeUserQuestionService } from '../../domain/policy/elicitation.ts'
import { acpSelectOption } from '../../contract/config-options.ts'
import {
  acpDeclaredModelRoute,
  acpModelConfigOption,
  acpModelSelection,
  isAcpAgentManagedModel,
  isAcpCurrentConfigModel,
} from '../../contract/model-selection.ts'
import { acpRouteNames } from '../../contract/model-labels.ts'
import { redactSecretText } from '../../contract/redaction.ts'
import { hostLocale } from './host-locale.ts'
import { acpDirectoryForkMessage } from '../../contract/fork-messages.ts'
import { forkReplayMatchesBinding, forkSourceHint, inheritedForkMessage } from './native-fork.ts'
import { AcpClientError, AcpDisconnectedError } from '../../protocol/v1/errors.ts'
import { AcpHostContinuity, ensureHostContinuity } from './host-continuity.ts'
import { AcpHostSettlementError } from '../../runtime/session/mcp-lease.ts'
import { AcpSteeringRequestError, isRetryableAcpSessionLock, supportsFork } from '../../protocol/v1/connection.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'
import { ReplySegments } from './reply-segments.ts'
import { AcpToolCallReducer } from './tool-call-reducer.ts'
import type { AcpToolCallPatch, AcpToolCallSnapshot } from './tool-call-reducer.ts'
import { AcpLocalSettlementError } from './local-settlement.ts'
import type { AcpLocalSettlementStatus } from './local-settlement.ts'

function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

export type AcpLocalSettlementViewStatus = AcpLocalSettlementStatus | 'finishing-tools'

interface BindingSettlementTarget {
  readonly profileId: string
  readonly agentSessionId: string
  readonly generation: number
  readonly bindingEpoch: number
  readonly basePromptOrdinal: number
  readonly targetPromptOrdinal: number
  readonly baseDshCommittedSeq: number
}

interface BindingSettlementCommit extends BindingSettlementTarget {
  readonly dshCommittedSeq: number
}

function directoryForkSettlementKey(agentSessionId: string, generation: number): string {
  return JSON.stringify(['directory-fork', agentSessionId, generation])
}

interface AcpLocalSettlementSink {
  commitDirectoryFork(
    sessionId: string,
    parent: AcpBindingData,
    replacement: AcpBindingData,
    model?: { id: string; value: string },
  ): Promise<void>
  settleDispatch(sessionId: string, key: string): Promise<void>
  clearUndispatchedDispatch(sessionId: string, key: string): Promise<void>
  readDispatch(sessionId: string, key: string): ReturnType<DispatchLedger['read']>
  writeRuntimeSnapshot(sessionId: string, snapshot: ReturnType<typeof acpOptionsSnapshotOf>): Promise<void>
  refreshBindingHead(
    sessionId: string,
    session: SessionLike | undefined,
    target: BindingSettlementCommit,
  ): Promise<AcpBindingData | undefined>
}

type AcpAttachmentStore = Pick<AttachmentStore, 'readImage' | 'imageLimits'> &
  Partial<Pick<AttachmentStore, 'saveImages'>>
/** Prove the child seed ends at the parent's durable ACP binding head. */
function isLatestForkCut(
  session: SessionLike | undefined,
  parentSessionId: string,
  parentBinding: AcpBindingData,
): boolean {
  if (session === undefined || session.facts.inheritedRemaining !== 0) return false
  return forkReplayMatchesBinding(session.facts.forkReplay, parentSessionId, parentBinding)
}

/**
 * Build the model-directory probe with the same native launch environment as
 * a real ACP session.  The profile route is also queried directly by the
 * stock ModelPicker, so it cannot use the old `{ ...profile.env }` shortcut:
 * that shortcut asks the subprocess host to tombstone PATH and makes a CLI
 * appear healthy in Remote health while failing when its model list opens.
 */
function createNativeProfileProbe(
  profileId: string,
  subprocess: SubprocessSeamResolution,
  config: AcpStubAgentConfig,
  log?: (message: string, fields?: AcpLogFields) => void,
): AcpStubAdapter {
  return new AcpStubAdapter({
    agents: () => new Map([[`acp-${profileId}`, config]]),
    subprocess,
    ...(log === undefined
      ? {}
      : {
          onProcessWarn: (provider: string, message: string) =>
            log(message, { acpProvider: provider, operation: 'probe-process', result: 'warning' }),
        }),
    prepareProbe: async ({ config: probeConfig, argv }) => {
      const env = await acpLaunchEnvironment({ config: probeConfig })
      const plan = buildAcpSpawnPlan({
        mode: 'danger-full-access',
        argv,
        env,
      })
      return {
        plan,
        cleanup: () => undefined,
      }
    },
  })
}

function finishReason(stopReason: string, locale?: string): FinishReason {
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  const isChinese = locale !== undefined && /^zh(?:[-_]|$)/i.test(locale)
  if (stopReason === 'refusal')
    return {
      kind: 'error',
      failure: {
        code: 'ACP_REFUSAL',
        message: isChinese
          ? 'ACP 智能体拒绝了此请求。继续对话时，它会跳过本轮内容。'
          : 'The ACP agent declined this request. When you continue, it will skip this turn.',
      },
    }
  if (stopReason === 'max_turn_requests')
    return {
      kind: 'error',
      failure: {
        code: 'ACP_MAX_TURN_REQUESTS',
        message: isChinese ? 'ACP 智能体已达到本轮请求次数上限。' : 'The ACP agent reached its turn request limit.',
      },
    }
  if (stopReason === 'cancelled')
    return { kind: 'aborted', failure: { code: 'ACP_ABORTED', message: 'ACP prompt was cancelled' } }
  return { kind: 'stop' }
}

/** A missing command, workspace or model cannot establish that the Agent lost its session. */
function classifyRestoreFailure(error: unknown, sessionId: string) {
  const rpcError = error instanceof AcpClientError && error.cause instanceof RequestError ? error.cause : undefined
  const message = rpcError?.message ?? (error instanceof Error ? error.message : String(error))
  const absent = /\bsession(?:[ _-]?id)?(?:\s+['"`]?([^'"`\s]+)['"`]?)?[ _-]+(?:not[ _-]?found|does not exist)\b/i.exec(
    message,
  )
  if (
    (absent && (absent[1] === undefined || absent[1] === sessionId)) ||
    /\b(?:unknown[ _-]+session(?:[ _-]?id)?|no session found)\b/i.test(message) ||
    /会话不存在|(?:未找到|找不到)(?:该|此)?会话(?=$|[。：:，、(（\s])/.test(message) ||
    (rpcError?.code === -32002 &&
      typeof rpcError.data === 'object' &&
      rpcError.data !== null &&
      'uri' in rpcError.data &&
      rpcError.data.uri === sessionId)
  )
    return { kind: 'session-lost', cause: 'id-not-found', code: 'ACP_SESSION_NOT_FOUND' } as const
  if (
    /does not advertise session\/(?:load|resume)|cannot restore the (?:saved|original) (?:Agent )?session/i.test(
      message,
    )
  )
    return {
      kind: 'reconciliation-required',
      cause: 'capability-missing',
      code: 'ACP_RECONCILIATION_REQUIRED',
    } as const
  return { kind: 'reconnect-required', cause: 'load-failed', code: 'ACP_RECONNECT_REQUIRED' } as const
}

function retryableRestoreReason(error: unknown): 'disconnect' | 'auth' | 'locked' | undefined {
  if (isTemporaryDisconnect(error)) return 'disconnect'
  if (!(error instanceof AcpClientError)) return
  if (error.kind === 'auth_required') return 'auth'
  if (isRetryableAcpSessionLock(error.cause)) return 'locked'
}

/** Only use during setup, before session/prompt. A later auth error can follow silent remote work. */
function retryableRestoreMessage(error: unknown, locale: string | undefined, unsent: boolean): string | undefined {
  const reason = retryableRestoreReason(error)
  if (!reason) return
  if (locale?.startsWith('zh')) {
    const message = {
      locked: '原会话正被另一个 Agent 客户端使用。关闭该客户端后，可在此聊天再次发送。',
      auth: 'Agent 需要重新登录。登录后，可在此聊天再次发送。',
      disconnect: '连接原 Agent 会话时中断。连接恢复后，可在此聊天再次发送。',
    }[reason]
    return unsent ? `${message}这条消息尚未发送。` : message
  }
  const message = {
    locked: 'Another Agent client has the original session open. Close that client, then send again in this chat.',
    auth: 'The Agent requires sign-in. Sign in, then send again in this chat.',
    disconnect:
      'The connection to the original Agent session was interrupted. Once it is back, send again in this chat.',
  }[reason]
  return unsent ? `${message} This message was not sent.` : message
}

function unsentAfterRestoreFailure(locale: string | undefined, missing: boolean): string {
  if (locale?.startsWith('zh'))
    return missing ? '找不到原 Agent 会话，这条消息尚未发送。' : '未能重连原 Agent 会话，这条消息尚未发送。'
  return missing
    ? 'The original Agent session could not be found. This message was not sent.'
    : 'The original Agent session could not be reconnected. This message was not sent.'
}

class SteeringFailure extends Error {
  constructor(
    override readonly cause: unknown,
    readonly remoteRequestSent: boolean,
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'SteeringFailure'
  }
}

function snapshotProfile(profile: AcpStubAgentConfig | undefined): AcpStubAgentConfig | undefined {
  return profile === undefined ? undefined : { ...profile, args: [...profile.args], env: { ...profile.env } }
}

interface ProfileGeneration {
  readonly id: string
  readonly config: AcpStubAgentConfig
  readonly probe: {
    listModels(provider: string): Promise<readonly LlmModelInfo[]>
    probeSnapshot?(provider: string): AcpProbeCacheEntry | undefined
    invalidateProbe?(provider: string): void
    configOptions?(provider: string): readonly acp.SessionConfigOption[] | undefined
    configOptionsForModel?(provider: string, model: string): readonly acp.SessionConfigOption[] | undefined
  }
}

interface HandoffOwner {
  stream: StreamHandoff
  generation: ProfileGeneration | undefined
  options: GenerateOptions
  toolDirectoryKey: unknown
  waitingForLaunchControls?: boolean
  off?: () => void
}

export interface AcpProfileRuntime {
  /** Negotiate capabilities without creating session/new. */
  initialize?(signal?: AbortSignal): Promise<void>
  start(signal?: AbortSignal): Promise<void>
  /**
   * Fork a parent ACP session; absent means the Agent cannot fork.
   * AcpForkPreDispatchError establishes that no remote fork was dispatched.
   * validateBeforeDispatch runs synchronously after durable intent persistence.
   */
  fork?(
    parentSessionId: string,
    signal?: AbortSignal,
    expected?: { readonly agent?: AcpBindingData['agent']; readonly protocolVersion?: number },
    beforeDispatch?: () => Promise<void>,
    validateBeforeDispatch?: () => void,
  ): Promise<acp.ForkSessionResponse>
  /** Restore an existing binding; absent implementations fail closed. */
  restore?(
    binding: AcpRuntimeBindingRef,
    signal?: AbortSignal,
    onReplay?: (notification: AcpSessionNotification) => void,
  ): Promise<'reused' | 'resumed' | 'loaded'>
  restoreForLaunchEdit?(
    binding: AcpRuntimeBindingRef,
    signal?: AbortSignal,
    beforeRestore?: () => void,
  ): Promise<'resumed' | 'loaded'>
  commitLaunchRestore?(): void
  closeForReplacement?(): Promise<void>
  /** Retire a cancelled vendor process after its response and local settlement complete. */
  retireCancelledSession?(): Promise<void>
  readonly acpSessionId?: string | undefined
  readonly agentInfo?: acp.Implementation | null | undefined
  readonly approvalReviewConnection?: ApprovalReviewConnection | undefined
  readonly agentCapabilities?: acp.AgentCapabilities | undefined
  readonly liveAgentCapabilities?: acp.AgentCapabilities | undefined
  /** Negotiated image input; absent when the owning connection is unavailable. */
  readonly inputImageSupported?: boolean | undefined
  readonly protocolVersion?: number | undefined
  /** Latest ACP session-scoped configuration used for configuration convergence. */
  readonly configOptions?: readonly acp.SessionConfigOption[] | undefined
  readonly currentModeId?: string | undefined
  readonly modes?: acp.SessionModeState | undefined
  readonly contextUsage?: AcpRuntimeContextUsage | undefined
  readonly lastRestoreRefreshedCancelledSession?: boolean | undefined
  /** A failed automatic turn retained by this exact runtime until Host settlement. */
  readonly pendingAgentTurnFailure?: AcpPendingAgentTurnFailure | undefined
  readonly cancelledSessionRefreshPending?: boolean | undefined
  readonly cancelledSessionRefreshBindingId?: string | undefined
  readonly isBusy?: boolean
  hasPendingHostCalls?(): boolean
  toolControlOutcome?(toolCallId: string): AcpHostToolControlOutcome | undefined
  hasUncommittedHostFeedback?(): boolean
  hasRetainedHostFeedback?(): boolean
  waitForHostCallsSettled?(): Promise<void>
  readonly hostSettlementPending?: boolean
  flushHostFeedback?(): Promise<void>
  readonly canSteer?: boolean
  /**
   * Implementations that send steering must call `onDispatch` immediately
   * before the RPC request is handed to the transport. Returning `injected`
   * without calling it is treated as acceptance-unknown; a response-time call
   * is too late to project intervening notifications safely.
   */
  steer?(
    content: acp.ContentBlock[],
    onDispatch?: () => void,
    projection?: AcpPromptProjection,
  ): Promise<'injected' | 'promptRequired'>
  /** ACP session-scoped writes. Implementations must confirm the resulting snapshot. */
  setConfigOption?: AcpSessionRuntime['setConfigOption']
  setMode?: AcpSessionRuntime['setMode']
  prompt(
    content: acp.ContentBlock[],
    onUpdate: (notification: AcpSessionNotification) => void,
    signal?: AbortSignal,
    onTeamReport?: () => void,
    onTurnConcluded?: () => void,
    onSuccessfulToolResult?: () => void,
    options?: AcpPromptOptions,
  ): Promise<acp.PromptResponse>
  close(): Promise<void>
}

/**
 * Separate native Qwen job wake notices from the rest of an admitted step.
 * A mixed step still has to adopt Qwen's already-running turn before sending
 * its other messages; switching straight to session/prompt would overlap it.
 */
export function qwenTaskWakeInput(messages: readonly UserMessage[]): readonly UserMessage[] | undefined {
  const remaining: UserMessage[] = []
  let wake = false
  for (const message of messages) {
    const source = message.source as { readonly kind?: unknown }
    const content = message.content.filter((block) => {
      const notice =
        source.kind === 'tool-jobs' &&
        block.type === 'text' &&
        new RegExp(`^background job ${QWEN_TASK_JOB_KIND}-(?:[0-9a-f]{16}|\\d+)(?:[\\s(]|$)`).test(block.text)
      wake ||= notice
      return !notice
    })
    if (content.length !== 0)
      remaining.push(content.length === message.content.length ? message : { ...message, content })
  }
  return wake ? remaining : undefined
}

/** Only an identical, previously delivered native replacement can be omitted. */
export function qwenTaskFollowupInput(
  messages: readonly UserMessage[],
  snapshots: readonly { readonly source: string; readonly text: string }[],
  contextUnchanged: boolean,
): readonly UserMessage[] {
  if (!contextUnchanged) return messages
  return messages.filter((message) => {
    // Native producers extend MessageSourceMap from their own entry points;
    // they need not be imported into the provider's production dependency graph.
    const source: unknown = message.source
    if (typeof source !== 'object' || source === null || !('kind' in source)) return true
    const kind = source.kind
    if (kind !== 'runtime-context' && kind !== 'skill-catalog') return true
    if (message.content.some((block) => block.type !== 'text')) return true
    const text = message.content.map((block) => (block.type === 'text' ? block.text : '')).join('\n')
    return !snapshots.some((snapshot) => snapshot.source === kind && snapshot.text === text)
  })
}

/** Host-owned DSH user-question seam resolved for the current DSH session. */
export interface AcpNativeQuestionBinding {
  readonly isUnattended?: () => boolean
  readonly observeNativeBlocks?: (receive: (reason: string) => void) => () => void
  readonly reportBlockedToLead?: (text: string, signal: AbortSignal) => Promise<void>
  readonly userQuestions?: AcpNativeUserQuestionService
  readonly permissionQuestions?: import('../../domain/policy/elicitation.ts').AcpPermissionQuestionService
  readonly approval?: AcpNativeApprovalService
  readonly getAgent: () => unknown
  readonly locale?: string
  readonly onUnavailable?: (issue: AcpNativeQuestionUnavailable) => void | Promise<void>
}

/** One independent adapter and runtime per configured ACP profile. */
export class AcpProfileAdapter extends LlmAdapter {
  private approvalReview: ApprovalReviewScope | undefined
  private reviewRequested = false
  private readonly reviewActivity = new SessionReviewActivity((id) => this.controlsChanged?.(id))
  private probeGeneration: ProfileGeneration | undefined
  private readonly discoveryListeners = new Set<() => void>()
  private readonly runtimes = new Map<string, AcpProfileRuntime>()
  private readonly terminalOutcomes = new WeakMap<AcpProfileRuntime, HostTerminalOutcomes>()
  private readonly runtimeOwners = new WeakMap<AcpProfileRuntime, object>()
  private readonly runtimeBindings = new WeakMap<AcpProfileRuntime, AcpBindingData>()
  private readonly replacedBindingKeys = new WeakMap<AcpProfileRuntime, string>()
  private readonly nextGenerations = new Map<string, number>()
  private readonly admittedToolSchemas = new Map<string, readonly ToolSchema[] | undefined>()
  private readonly admittedToolSchemaOwners = new Map<string, object>()
  private readonly sessionControls: SessionControls<AcpProfileRuntime>
  private claudeDraftDegradationReported = false
  private projectionAdmissionClosed = false
  private readonly pendingExternalProjections = new Set<Promise<void>>()
  /** Prompt response handlers can enqueue terminal writes after transport cancellation. */
  private readonly pendingTerminalResponses = new Set<Promise<void>>()
  private readonly pendingRecoveries = new Set<{
    readonly sessionId: string
    readonly owner: object | undefined
    readonly completion: Promise<void>
    retired: boolean
  }>()
  private readonly launchRestores = new Map<string, LaunchRestoreOperation>()
  private readonly retiringRecoveryOwners = new WeakMap<object, number>()
  private readonly ledger: DispatchLedger
  private readonly settlementSink: AcpLocalSettlementSink
  private readonly continuity: AcpHostContinuity
  private readonly ownsContinuity: boolean
  private closing: Promise<void> | undefined
  private settlementOwnerDisposer: (() => Promise<void>) | undefined
  private readonly settlementCloseController = new AbortController()
  private readonly sessionOperationControllers = new Map<
    string,
    Set<{ readonly owner: object | undefined; readonly controller: AbortController }>
  >()
  private readonly handoffs = new Map<string, HandoffOwner>()
  private readonly inMemoryRecoveryRequired = new Map<string, number>()
  private readonly inMemoryRecoveryStates = new Map<string, AcpRecoveryState>()
  private readonly deliveredQwenContexts = new WeakMap<
    AcpProfileRuntime,
    { readonly sessionId?: string; readonly key: string }
  >()
  private readonly deliveredHostInstructions = new WeakMap<AcpProfileRuntime, string>()

  constructor(
    readonly profileId: string,
    private readonly readConfig: () => AcpStubAgentConfig | undefined,
    private readonly subprocess: SubprocessSeamResolution,
    private readonly sessionOf: (sessionId: string) => SessionLike | undefined = () => undefined,
    ledgerStore: DispatchLedgerStore,
    private readonly probeFactory: (config: AcpStubAgentConfig) => ProfileGeneration['probe'] = (config) =>
      createNativeProfileProbe(profileId, subprocess, config, log),
    private readonly runtimeFactory: (
      options: ConstructorParameters<typeof AcpSessionRuntime>[0],
    ) => AcpProfileRuntime = (options) => new AcpSessionRuntime(options),
    private readonly sidecar?: AcpSidecar,
    private readonly attachments?: AcpAttachmentStore,
    private readonly resolveQuestions?: (dshSessionId: string) => AcpNativeQuestionBinding | undefined,
    private readonly projectExternalDelegation?: (
      operation: (
        project: (
          observation: ExternalDelegationObservation,
          context: {
            readonly profileId: string
            readonly bindingGeneration: number
            readonly rootAcpSessionId: string
            readonly parentDshSessionId: string
            readonly parentCwd: string
            readonly parentDelegationDepth?: number
          },
        ) => Promise<string | undefined>,
      ) => Promise<void>,
    ) => Promise<void>,
    private readonly log?: (message: string, fields?: AcpLogFields) => void,
    private readonly terminalJobs?: (sessionId: string) => AcpTerminalJobStarter | undefined,
    private readonly createMcpLease?: (
      sessionId: string,
      capabilities: acp.AgentCapabilities | undefined,
      wireProfile?: string,
      schemas?: readonly ToolSchema[],
    ) => Promise<import('../../runtime/session/mcp-lease.ts').AcpMcpLease | undefined>,
    private readonly mcpKey?: (sessionId: string, schemas?: readonly ToolSchema[]) => unknown,
    private readonly controlsChanged?: (sessionId: string) => void,
    private readonly hostRoot?: Context,
    private readonly qwenTaskJobs?: (sessionId: string) => QwenTaskJobStarter | undefined,
    continuity?: AcpHostContinuity,
    private readonly namedSteps?: NamedModelSteps,
    private readonly reviewIntents?: ApprovalReviewIntents,
  ) {
    super()
    this.ledger = new DispatchLedger(ledgerStore)
    this.ownsContinuity = continuity === undefined && hostRoot === undefined
    this.continuity = continuity ?? (hostRoot === undefined ? new AcpHostContinuity() : ensureHostContinuity(hostRoot))
    this.settlementSink = this.localSettlementSink()
    this.settlementOwnerDisposer = this.continuity.settlements.registerSink(this.profileId, this, this.settlementSink)
    this.probeGeneration = this.generationOfSnapshot(snapshotProfile(readConfig()))
    this.sessionControls = new SessionControls(this.profileId, {
      ...(this.sidecar === undefined
        ? {}
        : {
            storage: {
              readLatestBinding: (id: string) => this.sidecar!.readLatestBinding(id as never),
              readOptionSnapshot: (id: string) => this.sidecar!.readOptionSnapshot(id as never),
              readModeIntent: (id: string) => this.sidecar!.readModeIntent(id as never),
              writeModeIntent: (id: string, intent: import('../../persistence/sidecar.ts').AcpModeIntent) =>
                this.sidecar!.writeModeIntent(id as never, intent),
              clearModeIntent: (id: string, intent: import('../../persistence/sidecar.ts').AcpModeIntent) =>
                this.sidecar!.clearModeIntent(id as never, intent),
            },
          }),
      runtime: (id) => this.runtimeForSession(id),
      owner: (runtime) => this.runtimeOwners.get(runtime),
      sessionOwner: (id) => {
        const session = this.sessionOf(id)
        return session?.identity ?? session
      },
      handoffPending: (id) => this.handoffs.has(id),
      bindingCompatible: async (binding) => {
        const profile = this.readConfig()
        return (
          profile !== undefined &&
          acpLaunchFingerprintsCompatible(binding.launchFingerprint, await this.launchFingerprint(profile))
        )
      },
      recovery: async (id) => this.recoveryStateFallback(id) ?? (await this.sidecar?.readRecoveryState(id as never)),
      restoreCancelledRuntime: (id, runtime) => this.restoreCancelledRuntimeForControl(id, runtime),
      persistSnapshot: (id, runtime) => this.persistRuntimeSnapshot(id, runtime),
      changed: (id) => this.controlsChanged?.(id),
    })
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: `${this.readConfig()?.name ?? this.profileId} · ACP` }
  }

  /** An idle bound connection can establish a missing capability without starting a process. */
  liveReplyForkUnsupported(sessionId: string, owner: object, binding: AcpBindingData): boolean {
    const profile = this.readConfig()
    if (!profile || this.closing || this.retiringRecoveryOwners.has(owner)) return false
    const session = this.sessionOf(sessionId)
    const runtime = this.runtimes.get(`${sessionId}:${profileLaunchIdentityHash(this.profileId, profile)}`)
    if (
      !session ||
      (session.identity ?? session) !== owner ||
      session.facts.turnOpen ||
      !runtime ||
      this.runtimeOwners.get(runtime) !== owner ||
      runtime.isBusy ||
      runtime.hostSettlementPending ||
      runtime.pendingAgentTurnFailure ||
      runtime.cancelledSessionRefreshPending ||
      this.handoffs.has(sessionId) ||
      this.continuity.settlements.status(sessionId) ||
      this.recoveryStateFallback(sessionId)
    )
      return false
    const live = this.runtimeBindings.get(runtime)
    const capabilities = runtime.liveAgentCapabilities
    return (
      live !== undefined &&
      binding.profileId === this.profileId &&
      binding.provider === `acp-${this.profileId}` &&
      modeIntentBindingKey(live) === modeIntentBindingKey(binding) &&
      this.canonicalCwd(session.workingDirectory) === binding.canonicalCwd &&
      runtime.acpSessionId === binding.agentSessionId &&
      runtime.protocolVersion === binding.protocolVersion &&
      runtime.agentInfo?.name === binding.agent.name &&
      runtime.agentInfo?.version === binding.agent.version &&
      capabilities !== undefined &&
      !supportsFork(capabilities)
    )
  }

  /** Directory-changing native tools require a context-preserving ACP handoff. */
  workingDirectoryChangeDenial(sessionId: string, owner: object): string | undefined {
    const session = this.sessionOf(sessionId)
    const generation = this.generationOfSnapshot(snapshotProfile(this.readConfig()))
    const runtime = generation === undefined ? undefined : this.runtimes.get(`${sessionId}:${generation.id}`)
    const ownedRuntime =
      session?.watchWorkingDirectory !== undefined &&
      (session.identity ?? session) === owner &&
      runtime !== undefined &&
      this.runtimeOwners.get(runtime) === owner &&
      this.sidecar !== undefined
        ? runtime
        : undefined
    const capabilities = ownedRuntime?.liveAgentCapabilities
    if (ownedRuntime?.fork !== undefined && supportsFork(capabilities)) return undefined
    return `ACP_WORKING_DIRECTORY_UNSUPPORTED: ${this.directoryForkUnavailable('keepDirectory', capabilities)}`
  }

  private directoryForkUnavailable(
    action: 'keepDirectory' | 'restoreDirectory',
    capabilities?: acp.AgentCapabilities,
  ): string {
    return acpDirectoryForkMessage(
      hostLocale(this.hostRoot),
      action,
      capabilities !== undefined && !supportsFork(capabilities),
    )
  }

  /** Returning to the saved directory needs no fork. Reconnect still verifies the remote session. */
  async canReturnToBoundDirectory(sessionId: string, owner: object, target: string): Promise<boolean> {
    if (!this.sidecar || this.recoveryStateFallback(sessionId)) return false
    const recovery = await this.sidecar.readRecoveryState(sessionId as never)
    if (recovery?.kind !== 'reconciliation-required' || recovery.cause !== 'cwd-changed') return false
    const lookup = await this.sidecar.readLatestBinding(sessionId as never)
    const session = this.sessionOf(sessionId)
    const profile = this.readConfig()
    if (lookup?.status !== 'ok' || !session || (session.identity ?? session) !== owner || !profile) return false
    const binding = lookup.binding
    return (
      !this.recoveryStateFallback(sessionId) &&
      binding.profileId === this.profileId &&
      binding.provider === `acp-${this.profileId}` &&
      recovery.dshSessionId === sessionId &&
      recovery.provider === binding.provider &&
      recovery.acpSessionId === binding.agentSessionId &&
      recovery.generation === binding.generation &&
      binding.canonicalCwd === this.canonicalCwd(target) &&
      acpLaunchFingerprintsCompatible(
        binding.launchFingerprint,
        acpLaunchFingerprint({ profileId: this.profileId, config: profile }),
      )
    )
  }

  /** Display-only: a settled Stop handoff needs Continue, not recovery clicks. */
  async isAutomaticDirectoryHandoff(sessionId: string, state: AcpRecoveryState): Promise<boolean> {
    if (
      state.dshSessionId !== sessionId ||
      state.kind !== 'reconnect-required' ||
      state.cause !== 'cwd-handoff-pending' ||
      state.targetCwd === undefined ||
      this.sidecar === undefined ||
      this.recoveryStateFallback(sessionId) !== undefined
    )
      return false
    try {
      const lookup = await this.sidecar.readLatestBinding(sessionId as never)
      const profile = this.readConfig()
      const session = this.sessionOf(sessionId)
      if (lookup?.status !== 'ok' || profile === undefined || session?.workingDirectory === undefined) return false
      const binding = lookup.binding
      return (
        binding.profileId === this.profileId &&
        binding.provider === `acp-${this.profileId}` &&
        state.provider === binding.provider &&
        state.acpSessionId === binding.agentSessionId &&
        state.generation === binding.generation &&
        state.targetCwd === this.canonicalCwd(session.workingDirectory) &&
        acpLaunchFingerprintsCompatible(
          binding.launchFingerprint,
          acpLaunchFingerprint({ profileId: this.profileId, config: profile }),
        ) &&
        this.recoveryStateFallback(sessionId) === undefined
      )
    } catch {
      // Failed proof retains the real recovery view; it never authorizes a fork.
      return false
    }
  }

  /** A confirmed terminal precedes this operation; never fork an active prompt or start blank. */
  private async forkWorkingDirectory(
    sessionKey: string,
    session: SessionLike,
    binding: AcpBindingData,
    runtimeKey: string,
    runtime: AcpProfileRuntime,
    profile: AcpStubAgentConfig,
    cwd: string,
    signal: AbortSignal,
  ): Promise<AcpBindingData> {
    if (runtime.fork === undefined || !supportsFork(runtime.agentCapabilities))
      await this.blockRecovery(
        sessionKey,
        {
          kind: 'reconciliation-required',
          cause: 'cwd-changed',
          detail: this.directoryForkUnavailable('restoreDirectory', runtime.liveAgentCapabilities),
        },
        binding,
      )
    if (runtime.hasPendingHostCalls?.() || runtime.hasUncommittedHostFeedback?.())
      throw LlmError.fromFailure({
        message: 'Host tool results must settle before changing the ACP directory',
        code: 'ACP_RECOVERY_REQUIRED',
      })
    // A Stop before RPC dispatch leaves a known, retryable handoff rather than
    // turning a completed native cwd change into an unknown remote outcome.
    await this.sidecar!.writeRecoveryState({
      dshSessionId: sessionKey,
      kind: 'reconnect-required',
      cause: 'cwd-handoff-pending',
      targetCwd: cwd,
      provider: binding.provider,
      acpSessionId: binding.agentSessionId,
      generation: binding.generation,
      updatedAt: Date.now(),
      detail: 'The directory change is saved. Its ACP context handoff will finish when you continue.',
    })
    signal.throwIfAborted()
    await this.releaseRuntime(runtimeKey, runtime)
    const next = this.createRuntime(sessionKey, profile, cwd)
    this.runtimes.set(runtimeKey, next)
    this.runtimeOwners.set(next, session.identity ?? session)
    let forkDispatched = false
    let childId: string
    try {
      if (next.fork === undefined) throw new AcpForkPreDispatchError('ACP_FORK_UNSUPPORTED')
      await next.fork(
        binding.agentSessionId,
        signal,
        {
          agent: binding.agent,
          protocolVersion: binding.protocolVersion,
        },
        async () => {
          signal.throwIfAborted()
          if (this.canonicalCwd(session.workingDirectory) !== cwd)
            throw new Error('ACP directory changed again before fork')
          await this.sidecar!.writeRecoveryState({
            dshSessionId: sessionKey,
            kind: 'outcome-unknown',
            cause: 'fork-intent',
            detail: 'ACP directory handoff was dispatched; the new binding is not durable yet.',
            provider: binding.provider,
            acpSessionId: binding.agentSessionId,
            generation: binding.generation,
            updatedAt: Date.now(),
          })
          forkDispatched = true
        },
        () => {
          if (signal.aborted || this.canonicalCwd(session.workingDirectory) !== cwd)
            throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
        },
      )
      if (next.acpSessionId === undefined || next.acpSessionId === binding.agentSessionId)
        throw new Error('ACP fork did not return a new session identity')
      childId = next.acpSessionId
    } catch (error) {
      await this.releaseRuntime(runtimeKey, next)
      const outcomeUnknown = forkDispatched && !(error instanceof AcpForkPreDispatchError)
      return await this.blockRecovery(
        sessionKey,
        {
          kind: outcomeUnknown ? 'outcome-unknown' : signal.aborted ? 'reconnect-required' : 'reconciliation-required',
          cause: outcomeUnknown ? 'fork-intent' : signal.aborted ? 'cwd-handoff-pending' : 'cwd-changed',
          ...(!outcomeUnknown && signal.aborted ? { targetCwd: cwd } : {}),
          detail:
            !signal.aborted && error instanceof AcpForkPreDispatchError && error.code === 'ACP_FORK_UNSUPPORTED'
              ? acpDirectoryForkMessage(hostLocale(this.hostRoot), 'restoreDirectory', next.fork !== undefined)
              : `ACP directory handoff did not complete; no blank session was started. ${error instanceof Error ? error.message : String(error)}`,
        },
        binding,
      )
    }
    // A returned child identity is a confirmed remote outcome, even if Stop or
    // another directory change arrived while the response was in flight.
    const replacement: AcpBindingData = {
      ...binding,
      agentSessionId: childId,
      canonicalCwd: cwd,
      generation: binding.generation + 1,
      bindingEpoch: binding.bindingEpoch + 1,
      establishedAt: Date.now(),
      capabilityHash: acpCanonicalHash16(next.agentCapabilities ?? {}),
    }
    const childModel = acpModelConfigOption(next.configOptions)
    try {
      await this.continuity.settlements.settle(
        sessionKey,
        directoryForkSettlementKey(binding.agentSessionId, binding.generation),
        (sink) =>
          sink.commitDirectoryFork(
            sessionKey,
            binding,
            replacement,
            childModel && { id: childModel.id, value: childModel.currentValue },
          ),
        this,
        () => this.controlsChanged?.(sessionKey),
        this.settlementSink,
        this.profileId,
      )
    } catch (error) {
      throw LlmError.fromFailure(
        {
          code: 'ACP_LOCAL_SETTLEMENT_FAILED',
          message: 'The Agent fork completed. Saving its new session binding failed.',
        },
        { cause: error },
      )
    }
    this.runtimeBindings.set(next, replacement)
    signal.throwIfAborted()
    if (this.canonicalCwd(session.workingDirectory) !== cwd)
      return await this.blockRecovery(
        sessionKey,
        {
          kind: 'reconciliation-required',
          cause: 'cwd-changed',
          detail: 'The working directory changed again during the ACP fork.',
        },
        replacement,
      )
    return replacement
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const generation = this.currentProbeGeneration()
    if (generation === undefined) return []
    // Preserve provider-local failures for the native catalog's error row.
    // An empty success hides the route and can remain cached after recovery.
    const models = await this.readModelCatalog(generation, provider)
    if (
      models.some((model) => isAcpCurrentConfigModel(model.id)) &&
      hostLocale(this.hostRoot)?.toLowerCase().startsWith('zh')
    )
      return models.map((model) => {
        if (isAcpCurrentConfigModel(model.id)) return { ...model, name: acpRouteNames.zh.agentCurrentConfiguration }
        return model
      })
    return models
  }

  /** A composer that opened before the native picker finished discovery receives that same result. */
  subscribeDiscoveryChanges(listener: () => void): () => void {
    this.discoveryListeners.add(listener)
    return () => {
      this.discoveryListeners.delete(listener)
    }
  }

  private async readModelCatalog(generation: ProfileGeneration, provider: string): Promise<readonly LlmModelInfo[]> {
    const before = generation.probe.probeSnapshot?.(provider)
    try {
      return await generation.probe.listModels(provider)
    } finally {
      if (this.probeGeneration === generation && generation.probe.probeSnapshot?.(provider) !== before)
        for (const listener of this.discoveryListeners) listener()
    }
  }

  /** The profile adapter is the single probe cache owner for both ModelPicker and health. */
  probeSnapshot(routeId: string): AcpProbeCacheEntry | undefined {
    return this.currentProbeGeneration()?.probe.probeSnapshot?.(routeId)
  }

  supportsNamedModelSwitch(provider: string): boolean {
    const result = this.probeSnapshot(provider)?.result
    return result?.kind === 'ok' && supportsNamedModelSwitch(result, this.readConfig())
  }

  invalidateProbe(routeId: string): void {
    this.currentProbeGeneration()?.probe.invalidateProbe?.(routeId)
    for (const listener of this.discoveryListeners) listener()
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const generation = this.currentProbeGeneration()
    if (generation === undefined)
      throw LlmError.fromFailure({
        message: `ACP profile "${this.profileId}" is no longer configured`,
        code: 'ACP_UNKNOWN_PROFILE',
      })
    return this.resolveModelForGeneration(provider, model, generation, signal)
  }

  /**
   * ACP advertises connection capabilities, not a per-model modality catalog.
   * Only the exact live caller and confirmed current model can turn that
   * handshake into native image admission. Unknown remains unspecified: a
   * text-only declaration would make DSH erase images before ACP can validate
   * them, including continuations resolved against an earlier model selection.
   */
  private currentInputModalities(
    provider: string,
    model: string,
    generation: ProfileGeneration,
  ): LlmResolvedModelInfo['inputModalities'] {
    if (provider !== `acp-${this.profileId}`) return undefined
    const agents = this.hostRoot?.get('agents', false)
    const agent = agents?.currentInitiator()
    if (agent === undefined || agents?.get(agent.id) !== agent) return undefined
    const sessionId = String(agent.session.id)
    const session = this.sessionOf(sessionId)
    if ((session?.identity ?? session) !== agent.session) return undefined
    const runtime = this.runtimes.get(`${sessionId}:${generation.id}`)
    if (runtime === undefined || this.runtimeOwners.get(runtime) !== agent.session) return undefined
    const route = agent.session.requestHeader()?.config
    if (route?.provider !== provider || route.model !== model) return undefined
    const confirmed = acpModelConfigOption(runtime.configOptions)
    const selection = acpModelSelection(model)
    if (
      (selection.kind === 'declared-model' && confirmed?.currentValue !== selection.value) ||
      runtime.inputImageSupported !== true
    )
      return undefined
    return ['text', 'image']
  }

  /** Capture the current profile generation before model dispatch. */
  override async prepareCall(provider: string, model: string, signal?: AbortSignal) {
    const confirmedSwitch = this.namedSteps?.prepare(provider, model, signal)
    const generation = this.generationOf(snapshotProfile(this.readConfig()))
    if (generation === undefined)
      throw LlmError.fromFailure({
        message: `ACP profile "${this.profileId}" is no longer configured`,
        code: 'ACP_UNKNOWN_PROFILE',
      })
    const resolved = await this.resolveModelForGeneration(provider, model, generation, signal)
    return {
      model: resolved,
      // This closure is the generation boundary: later settings edits cannot
      // change the command, args, or environment used by an already prepared call.
      stream: (options: GenerateOptions): AsyncIterable<StreamChunk> =>
        this.streamWithGeneration(options, generation, confirmedSwitch),
    }
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.streamWithGeneration(options, this.generationOf(snapshotProfile(this.readConfig())))
  }

  private generationOf(profile: AcpStubAgentConfig | undefined): ProfileGeneration | undefined {
    if (profile === undefined) return undefined
    // The runtime key is deliberately secret-free.  Keep the immutable launch
    // config in the generation value, but only expose a canonical fingerprint
    // hash in maps/errors so credentials can never become an index or log.
    const id = profileLaunchIdentityHash(this.profileId, profile)
    if (this.probeGeneration?.id === id) return this.probeGeneration
    const generation = this.generationOfSnapshot(profile)
    this.probeGeneration = generation
    return generation
  }

  /** Resolve the picker/probe catalogue against the latest saved profile.
   * Existing ACP runtimes retain their immutable generation; only catalogue
   * discovery moves to the new launch fingerprint. */
  private currentProbeGeneration(): ProfileGeneration | undefined {
    return this.generationOf(snapshotProfile(this.readConfig()))
  }

  private generationOfSnapshot(profile: AcpStubAgentConfig | undefined): ProfileGeneration | undefined {
    if (profile === undefined) return undefined
    return {
      id: profileLaunchIdentityHash(this.profileId, profile),
      config: profile,
      probe: this.probeFactory(profile),
    }
  }

  private async resolveModelForGeneration(
    provider: string,
    model: string,
    generation: ProfileGeneration,
    signal?: AbortSignal,
  ): Promise<LlmResolvedModelInfo> {
    const models = await this.readModelCatalog(generation, provider)
    if (signal?.aborted) signal.throwIfAborted()
    const found = models.find((entry) => entry.id === model)
    // Reasoning on a managed route belongs to the selected model's live
    // session controls. A provider-wide probe describes a different session.
    const reasoning = isAcpAgentManagedModel(model)
      ? undefined
      : reasoningInfoFromConfigOptions(
          generation.probe.configOptionsForModel === undefined
            ? generation.probe.configOptions?.(provider)
            : generation.probe.configOptionsForModel(provider, model),
        )
    const { inputModalities: _probeModalities, ...identity } = found ?? { provider, id: model, name: model }
    const inputModalities = this.currentInputModalities(provider, model, generation)
    return {
      ...identity,
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(inputModalities === undefined ? {} : { inputModalities }),
    }
  }

  /** Resolve a saved legacy picker choice from its original local receipt, without starting the Agent. */
  async confirmedLegacyModel(sessionId: string, provider: string): Promise<string | undefined> {
    const sidecar = this.sidecar
    const profile = this.readConfig()
    if (
      !sidecar ||
      !profile ||
      provider !== `acp-${this.profileId}` ||
      this.handoffs.has(sessionId) ||
      this.continuity.settlements.status(sessionId) ||
      this.recoveryStateFallback(sessionId)
    )
      return
    const id = sessionId as never
    const [bound, intent, recovery, uncertain, snapshot] = await Promise.all([
      sidecar.readLatestBinding(id),
      sidecar.readManagedModelIntent(id),
      sidecar.readRecoveryState(id),
      sidecar.hasUncertainDispatch(id),
      sidecar.readOptionSnapshot(id),
    ])
    if (
      bound?.status !== 'ok' ||
      !intent?.confirmed ||
      uncertain ||
      (recovery && (recovery.kind !== 'healthy' || recovery.lastUserAction === 'rebind-blank'))
    )
      return
    const binding = bound.binding
    const cwd = this.sessionOf(sessionId)?.workingDirectory
    if (
      binding.profileId !== this.profileId ||
      binding.provider !== provider ||
      !cwd ||
      binding.canonicalCwd !== this.canonicalCwd(cwd) ||
      !supportsAgentManagedModels(binding.agent.name, profile) ||
      intent.bindingKey !== modeIntentBindingKey(binding) ||
      !acpLaunchFingerprintsCompatible(binding.launchFingerprint, await this.launchFingerprint(profile)) ||
      !snapshot?.options.some((option) => option.id === intent.optionId && option.value === intent.target)
    )
      return
    const feedback = await readManagedModelFeedback(sidecar, sessionId, binding)
    if (!feedback.possiblyDelivered) return acpDeclaredModelRoute(intent.target)
  }

  /** Never start a process when a composer subscribes. Only the selected Agent in an eligible blank conversation may borrow discovery choices. */
  firstTurnControls(sessionId: string): AgentSessionSnapshotView | undefined {
    const provider = `acp-${this.profileId}`
    const session = this.sessionOf(sessionId)
    if (
      !session?.firstTurnAcpRoute?.(provider) ||
      session.facts.acpReplaySeen ||
      (session.facts.hasSemanticHistory && session.facts.firstTurnOptions?.provider !== provider)
    )
      return
    const pending = session.facts.firstTurnOptions?.provider === provider ? session.facts.firstTurnOptions : undefined
    const runtime = this.runtimeForSession(sessionId)
    if (runtime && (this.runtimeBindings.get(runtime)?.committedPromptOrdinal ?? 0) > 0) return
    const probe = this.probeSnapshot(provider)?.result
    const source = runtime ?? (probe?.kind === 'ok' ? probe : undefined)
    return withPreselection(
      {
        ...this.sessionControls.liveAgentSessionSnapshot(sessionId, source ?? {}),
        ...this.approvalReviewStatus(sessionId, runtime),
        preselection: true,
        preselectionRevision: session.facts.preselectionRevision ?? 0,
        freshness: 'stale',
        editable: !session.facts.turnOpen && !this.handoffs.has(sessionId) && !this.closing,
      },
      pending,
    )
  }

  /** Store an explicit choice in the native session before acknowledging the click; discovery never auto-selects. */
  setFirstTurnOption(
    sessionId: string,
    choice: AgentSessionOptionWrite | null,
    authorized: () => boolean,
    expectedRevision: number | undefined,
  ): AgentSessionSnapshotView {
    const provider = `acp-${this.profileId}`
    const session = this.sessionOf(sessionId)
    const preview = this.firstTurnControls(sessionId)
    const generation = this.currentProbeGeneration()
    if (!authorized() || !preview?.editable || !generation || !session?.writeFirstTurnOptions)
      throw preselectionUnavailable()
    const probe = generation.probe.probeSnapshot?.(provider)?.result
    const source = this.runtimeForSession(sessionId) ?? (probe?.kind === 'ok' ? probe : undefined)
    const previous = session.facts.firstTurnOptions
    const choices =
      choice === null
        ? []
        : updatedPreselection(
            previous?.generation === generation.id && previous.provider === provider ? previous.choices : [],
            choice,
          )
    const parsed = firstTurnOptionsSchema.safeParse({ provider, generation: generation.id, choices })
    if (!parsed.success || !authorized() || expectedRevision !== (session.facts.preselectionRevision ?? 0))
      throw preselectionUnavailable()
    // A click can outlive the menu that displayed it. Keep the exact intent even if discovery has
    // just changed, so an immediate send still requires the real Agent to confirm the user's choice.
    session.writeFirstTurnOptions(parsed.data)
    if (!choice && previous?.provider === provider) this.sessionControls.forget(sessionId)
    this.controlsChanged?.(sessionId)
    if (choice && !offersFirstTurnOption(source ?? {}, choice)) throw preselectionUnavailable()
    return this.firstTurnControls(sessionId) ?? preview
  }

  /** Session-scoped view used by the existing Remote API. */
  async agentSessionSnapshot(sessionId: string): Promise<AgentSessionSnapshotView> {
    const raw = await this.sessionControls.agentSessionSnapshot(sessionId)
    const session = this.sessionOf(sessionId)
    const pending = session?.facts.firstTurnOptions
    const snapshot = withPreselection(raw, pending?.provider === `acp-${this.profileId}` ? pending : undefined)
    const sidecar = this.sidecar
    const provider = `acp-${this.profileId}`
    const named = session?.committedNamedModel?.(provider) === true
    let view = snapshot
    if (
      sidecar &&
      (named || session?.managedModelRoute?.(provider) || session?.managedModelRoute?.(provider, 'committed'))
    ) {
      view = await managedModelSnapshot(
        snapshot,
        sidecar,
        this.readConfig(),
        async (profile) => this.launchFingerprint(profile),
        this.recoveryStateFallback(sessionId),
        named,
      )
    }
    return { ...view, ...this.approvalReviewStatus(sessionId, this.runtimeForSession(sessionId)) }
  }

  private approvalReviewStatus(sessionId: string, runtime: AcpProfileRuntime | undefined) {
    const connection = runtime?.approvalReviewConnection
    if (!this.reviewRequested || this.closing || !connection) return {}
    const profile = this.readConfig()
    const actor = profile && approvalReviewAgent(this.profileId, profile)
    const model = this.approvalReview?.reviewModel || acpModelConfigOption(runtime.configOptions)?.currentValue
    return {
      approvalReview: this.reviewActivity.snapshot(
        sessionId,
        connection,
        actor,
        this.subprocess.ok &&
          this.subprocess.seam.localExecution === true &&
          supportsLocalApprovalReview(process.platform),
        model,
        this.approvalReview?.reviewerUnavailable === true,
      ),
    }
  }

  /** In-memory fail-closed fallback exposed through the existing recovery snapshot seam. */
  recoveryStateFallback(sessionId: string): AcpRecoveryState | undefined {
    const shared = this.continuity.executionOwners.getRecoveryFallback(sessionId)
    if (shared !== undefined) return shared
    const retained = this.inMemoryRecoveryStates.get(sessionId)
    if (retained !== undefined) return retained
    const updatedAt = this.inMemoryRecoveryRequired.get(sessionId)
    if (updatedAt === undefined) return undefined
    return {
      dshSessionId: sessionId,
      kind: 'outcome-unknown',
      cause: 'load-failed',
      detail: 'ACP steering acceptance could not be confirmed; inspect the Agent session before retrying',
      updatedAt,
    }
  }

  /** A matching in-memory receipt distinguishes a confirmed child from an unanswered fork after restart. */
  isSavingDirectoryFork(sessionId: string, state: AcpRecoveryState): boolean {
    return (
      state.dshSessionId === sessionId &&
      state.kind === 'outcome-unknown' &&
      state.cause === 'fork-intent' &&
      state.provider === `acp-${this.profileId}` &&
      state.acpSessionId !== undefined &&
      state.generation !== undefined &&
      this.continuity.settlements.hasTask(
        sessionId,
        this.profileId,
        directoryForkSettlementKey(state.acpSessionId, state.generation),
      )
    )
  }

  /** Read-only UI state for local writes after a confirmed remote terminal. */
  localSettlementStatus(sessionId: string): AcpLocalSettlementViewStatus | undefined {
    this.continuity.settlements.observe(sessionId, this, () => this.controlsChanged?.(sessionId))
    const localStatus = this.continuity.settlements.status(sessionId)
    if (localStatus !== undefined) return localStatus
    const runtime = this.runtimeForSession(sessionId)
    if (runtime?.hostSettlementPending === true) return 'finishing-tools'
    return undefined
  }

  async setTeamMemberMode(sessionId: string, modeId: string): Promise<AgentSessionSnapshotView> {
    return await this.sessionControls.setTeamMemberMode(sessionId, modeId)
  }

  async setAgentSessionOption(
    sessionId: string,
    request: AgentSessionOptionWrite,
    canSelectModel?: () => boolean,
    requestSignal?: AbortSignal,
  ): Promise<AgentSessionSnapshotView> {
    const provider = `acp-${this.profileId}`
    const session = this.sessionOf(sessionId)
    if (session?.managedModelRoute?.(provider) && request.kind === 'config') {
      const idleAtAdmission = !session.facts.turnOpen
      const handled = await this.sessionControls.serializeSessionControlWrite(sessionId, async (owner) => {
        const sidecar = this.sidecar
        if (!sidecar || !owner) throw managedModelUnavailable()
        const intent = await sidecar.readManagedModelIntent(sessionId as never)
        const active = this.runtimeForSession(sessionId)
        const reasoning = acpSelectOption(active?.configOptions, 'reasoning')
        const isReasoning = reasoning?.id === request.id
        if (!intent || (intent.optionId !== request.id && !isReasoning)) return false
        const authorized = () =>
          canSelectModel?.() === true && this.sessionOf(sessionId)?.managedModelRoute?.(provider) === true
        const lookup = await sidecar.readLatestBinding(sessionId as never)
        if (
          !idleAtAdmission ||
          !authorized() ||
          typeof request.value !== 'string' ||
          !request.value ||
          lookup?.status !== 'ok' ||
          !supportsAgentManagedModels(lookup.binding.agent.name, this.readConfig()) ||
          intent.bindingKey !== modeIntentBindingKey(lookup.binding)
        )
          throw managedModelUnavailable()
        if (isReasoning) {
          if (
            !intent.confirmed ||
            !active ||
            acpModelConfigOption(active.configOptions)?.currentValue !== intent.target ||
            !acpSelectValues(reasoning).has(request.value)
          )
            throw managedModelUnavailable()
          await this.verifyBoundModel(
            sessionId,
            owner,
            lookup.binding,
            {
              provider,
              model: acpDeclaredModelRoute(intent.target),
              reasoningEffort: ReasoningEffortId(request.value),
            },
            requestSignal,
            intent.optionId,
            authorized,
          )
          await this.persistRuntimeSnapshot(sessionId, active)
          return true
        }
        const pending = await sidecar.changeManagedModelIntent(
          sessionId as never,
          { ...intent, target: request.value, confirmed: false },
          intent,
        )
        this.controlsChanged?.(sessionId)
        try {
          await this.verifyBoundModel(
            sessionId,
            owner,
            lookup.binding,
            { provider, model: acpDeclaredModelRoute(request.value) },
            requestSignal,
            intent.optionId,
            authorized,
          )
          if (!authorized()) throw managedModelUnavailable()
          await sidecar.changeManagedModelIntent(sessionId as never, { ...pending, confirmed: true }, pending)
          await clearManagedModelDeliveryFailure(sidecar, sessionId, lookup.binding)
        } finally {
          this.controlsChanged?.(sessionId)
        }
        return true
      })
      if (handled) return await this.agentSessionSnapshot(sessionId)
    }
    return await this.sessionControls.setAgentSessionOption(sessionId, request, requestSignal)
  }

  /** Confirm on the bound ACP session while DSH can still reject the proposed request header. */
  async confirmModelSwitch(
    sessionId: string,
    owner: object,
    binding: AcpBindingData,
    target: LlmCallConfig,
    turnSignal: AbortSignal,
    requireKnownAgent = false,
  ): Promise<string> {
    await this.sessionControls.serializeSessionControlWrite(sessionId, async (controlOwner) => {
      if (controlOwner !== owner) throw managedModelUnavailable()
      const session = this.sessionOf(sessionId)
      if (
        !this.matchesExecutionHost(binding) ||
        (binding.workspaceId !== undefined && binding.workspaceId !== session?.transferLocation?.workspaceId)
      )
        throw managedModelUnavailable()
      const profile = snapshotProfile(this.readConfig())
      if (
        isAcpAgentManagedModel(target.model) &&
        session?.managedModelRoute?.(target.provider, 'committed') &&
        session.managedModelRoute(target.provider)
      ) {
        const disconnected =
          this.recoveryStateFallback(sessionId) ?? (await this.sidecar?.readRecoveryState(sessionId as never))
        if (hasReconnectableDispatch(disconnected)) {
          const intent = await this.sidecar?.readManagedModelIntent(sessionId as never)
          if (
            !profile ||
            !intent?.confirmed ||
            intent.bindingKey !== modeIntentBindingKey(binding) ||
            !supportsAgentManagedModels(binding.agent.name, profile) ||
            !permitsLaunchVerification(disconnected, sessionId, binding, disconnected.disconnectedDispatchKey) ||
            binding.canonicalCwd !== this.canonicalCwd(session.workingDirectory) ||
            (!acpLaunchFingerprintsCompatible(binding.launchFingerprint, this.launchFingerprint(profile)) &&
              (this.executionHost() !== 'local' ||
                !acpSessionLaunchCanContinue(binding.launchFingerprint, this.launchFingerprint(profile))))
          )
            throw managedModelUnavailable()
          // The stable header is already committed. Only dispatch sees the new admitted
          // input and can supersede the lost request. It must verify this intent again.
          turnSignal.throwIfAborted()
          return
        }
      }
      if (profile && !acpLaunchFingerprintsCompatible(binding.launchFingerprint, this.launchFingerprint(profile))) {
        const restored = await this.recoverEditedLaunch(sessionId, binding, profile, { signal: turnSignal })
        if (restored.kind !== 'restored') throw managedModelUnavailable()
        binding = restored.binding
      }
      if (!isAcpAgentManagedModel(target.model))
        return await this.verifyBoundModel(
          sessionId,
          owner,
          binding,
          target,
          turnSignal,
          undefined,
          undefined,
          requireKnownAgent,
        )
      const recovery =
        this.recoveryStateFallback(sessionId) ?? (await this.sidecar?.readRecoveryState(sessionId as never))
      if (recovery?.kind === 'healthy' && recovery.lastUserAction === 'rebind-blank') return
      const intent = await this.sidecar?.readManagedModelIntent(sessionId as never)
      if (!intent && binding.committedPromptOrdinal === 0) return
      const directory = this.canonicalCwd(this.sessionOf(sessionId)?.workingDirectory)
      // Only the dispatch owner can perform the verified ACP directory fork. Its child has a
      // separate receipt; the old session's model must never be used as that receipt.
      if (intent?.bindingKey === modeIntentBindingKey(binding) && directory && directory !== binding.canonicalCwd)
        return
      if (!intent?.confirmed || intent.bindingKey !== modeIntentBindingKey(binding)) throw managedModelUnavailable()
      const eligible = () => this.sessionOf(sessionId)?.managedModelRoute?.(target.provider) === true
      const handoff = this.handoffs.get(sessionId)
      if (handoff?.stream.suspended) {
        // The original transport can still own a live prompt. Reading its snapshot is safe;
        // restoring or writing its model here would race with the suspended prompt.
        const runtime = this.runtimeForSession(sessionId)
        const profile = this.readConfig()
        const source = this.sessionOf(sessionId)
        const actual = acpModelConfigOption(runtime?.configOptions)
        const liveBinding = runtime && this.runtimeBindings.get(runtime)
        turnSignal.throwIfAborted()
        if (
          !eligible() ||
          !runtime ||
          !profile ||
          this.closing ||
          this.retiringRecoveryOwners.has(owner) ||
          (source?.identity ?? source) !== owner ||
          (recovery !== undefined && recovery.kind !== 'healthy') ||
          !liveBinding ||
          modeIntentBindingKey(liveBinding) !== intent.bindingKey ||
          runtime.acpSessionId !== binding.agentSessionId ||
          this.runtimeOwners.get(runtime) !== owner ||
          handoff.generation?.id !== profileLaunchIdentityHash(this.profileId, profile) ||
          handoff.options.provider !== target.provider ||
          handoff.options.model !== target.model ||
          handoff.options.signal?.aborted ||
          actual?.id !== intent.optionId ||
          actual.currentValue !== intent.target ||
          !sameSwitchableAgent(binding.agent.name, runtime.agentInfo?.name, profile)
        )
          throw managedModelUnavailable()
        return
      }
      await this.verifyBoundModel(
        sessionId,
        owner,
        binding,
        { ...target, model: acpDeclaredModelRoute(intent.target) },
        turnSignal,
        intent.optionId,
        eligible,
      )
    })
    return modeIntentBindingKey(binding)
  }

  private async verifyBoundModel(
    sessionId: string,
    owner: object,
    binding: AcpBindingData,
    target: LlmCallConfig,
    turnSignal?: AbortSignal,
    managedOption?: string,
    authorized?: () => boolean,
    requireKnownAgent = false,
  ): Promise<void> {
    const zh = this.resolveQuestions?.(sessionId)?.locale?.toLowerCase().startsWith('zh')
    const unavailable = () =>
      LlmError.fromFailure({
        code: 'ACP_MODEL_SWITCH_UNAVAILABLE',
        message: zh
          ? '无法确认原 ACP 会话，消息尚未发送。请检查连接或选回原模型，然后重新发送。'
          : 'Your message was not sent because the original ACP session could not be verified. Check the connection or select the previous model, then send it again.',
      })
    const lifetime = this.sessionOperationLifetime(sessionId, owner, turnSignal)
    const { signal } = lifetime
    try {
      signal.throwIfAborted()
      const sidecar = this.sidecar
      const profile = snapshotProfile(this.readConfig())
      if (
        sidecar === undefined ||
        profile === undefined ||
        ((managedOption !== undefined || requireKnownAgent) && !supportsAgentManagedModels(binding.agent.name, profile))
      )
        throw unavailable()
      const generation = profileLaunchIdentityHash(this.profileId, profile)
      const runtimeKey = `${sessionId}:${generation}`
      const bindingKey = modeIntentBindingKey(binding)
      const assertCurrent = async () => {
        const latest = await sidecar.readLatestBinding(sessionId as never)
        const recovery = this.recoveryStateFallback(sessionId) ?? (await sidecar.readRecoveryState(sessionId as never))
        const current = this.sessionOf(sessionId)
        const activeProfile = this.readConfig()
        signal.throwIfAborted()
        this.assertNoQuarantinedHostCalls(sessionId)
        if (
          (authorized !== undefined && !authorized()) ||
          this.closing !== undefined ||
          this.retiringRecoveryOwners.has(owner) ||
          [...this.pendingRecoveries].some((operation) => operation.sessionId === sessionId) ||
          this.continuity.settlements.status(sessionId) !== undefined ||
          (this.handoffs.has(sessionId) && !this.handoffs.get(sessionId)?.waitingForLaunchControls) ||
          (current?.identity ?? current) !== owner ||
          this.canonicalCwd(current?.workingDirectory) !== binding.canonicalCwd ||
          (binding.workspaceId !== undefined && binding.workspaceId !== current?.transferLocation?.workspaceId) ||
          activeProfile === undefined ||
          profileLaunchIdentityHash(this.profileId, activeProfile) !== generation ||
          latest?.status !== 'ok' ||
          modeIntentBindingKey(latest.binding) !== bindingKey ||
          (recovery !== undefined && (recovery.kind !== 'healthy' || recovery.lastUserAction === 'rebind-blank'))
        )
          throw unavailable()
      }
      if (
        binding.provider !== target.provider ||
        binding.profileId !== this.profileId ||
        !this.matchesExecutionHost(binding) ||
        !acpLaunchFingerprintsCompatible(binding.launchFingerprint, await this.launchFingerprint(profile))
      )
        throw unavailable()
      await assertCurrent()
      let runtime = this.runtimeForSession(sessionId)
      if (runtime === undefined) {
        runtime = this.createRuntime(sessionId, profile, binding.canonicalCwd)
        this.runtimes.set(runtimeKey, runtime)
        this.runtimeOwners.set(runtime, owner)
      }
      if (
        this.runtimes.get(runtimeKey) !== runtime ||
        this.runtimeOwners.get(runtime) !== owner ||
        runtime.isBusy ||
        runtime.pendingAgentTurnFailure !== undefined ||
        runtime.hostSettlementPending ||
        runtime.hasRetainedHostFeedback?.() ||
        runtime.restore === undefined
      )
        throw unavailable()
      const assertRuntime = async () => {
        await assertCurrent()
        if (this.runtimes.get(runtimeKey) !== runtime || runtime.isBusy) throw unavailable()
      }
      let restored = false
      try {
        // A cold verification has no current request schemas. The dispatch
        // owner will install the admitted tools and refresh its MCP lease.
        // A healthy warm connection retains its existing directory unchanged.
        if (!runtime.acpSessionId) {
          this.admittedToolSchemas.delete(sessionId)
          this.admittedToolSchemaOwners.delete(sessionId)
        }
        await this.restoreBoundSession(sessionId, runtime, binding, signal, { requireFreshConfig: true })
        await assertRuntime()
        if (runtime.acpSessionId !== binding.agentSessionId) throw unavailable()
        if (
          requireKnownAgent &&
          (!sameSwitchableAgent(binding.agent.name, runtime.agentInfo?.name, profile) ||
            runtime.agentCapabilities?.loadSession !== true)
        )
          throw unavailable()
        if (
          managedOption !== undefined &&
          (!sameSwitchableAgent(binding.agent.name, runtime.agentInfo?.name, profile) ||
            acpModelConfigOption(runtime.configOptions)?.id !== managedOption)
        )
          throw unavailable()
        restored = true
        this.runtimeBindings.set(runtime, binding)
        await this.convergeConfig(runtime, { ...target, signal })
        await assertRuntime()
        const selected = acpModelSelection(target.model)
        if (
          selected.kind !== 'declared-model' ||
          acpModelConfigOption(runtime.configOptions ?? [])?.currentValue !== selected.value
        )
          throw unavailable()
      } catch (error) {
        // A negative RPC receipt or an unsupported local choice leaves the
        // live session inspectable. A cancelled/ambiguous write must get a
        // fresh snapshot of the same session before either model can be used.
        const knownRejection =
          restored &&
          error instanceof LlmError &&
          (error.code === 'ACP_CONFIG_UNSUPPORTED' ||
            (error.code === 'ACP_CONFIG_SYNC_FAILED' &&
              error.cause === undefined &&
              acpModelConfigOption(runtime.configOptions ?? []) !== undefined) ||
            (error.cause instanceof AcpClientError && error.cause.cause instanceof RequestError))
        if (!knownRejection || signal.aborted) await this.releaseRuntime(runtimeKey, runtime)
        signal.throwIfAborted()
        if (!restored) throw unavailable()
        throw LlmError.fromFailure(
          {
            code: error instanceof LlmError ? error.code : 'ACP_CONFIG_SYNC_FAILED',
            message: zh
              ? 'Agent 未确认所选模型，消息尚未发送。你可以重新发送，也可以先选回原模型。'
              : 'Your message was not sent because the Agent did not confirm the selected model. Send it again, or select the previous model first.',
          },
          { cause: error },
        )
      }
    } finally {
      lifetime.dispose()
    }
  }

  /** Restore only the saved ID and count replay for audit without appending it to the Host transcript. */
  private async restoreBoundSession(
    sessionId: string,
    runtime: AcpProfileRuntime,
    binding: AcpBindingData,
    signal: AbortSignal | undefined,
    verification?: Pick<AcpRuntimeBindingRef, 'requireFreshConfig'>,
  ): Promise<void> {
    if (runtime.restore === undefined) throw new Error('ACP runtime cannot restore the original session')
    let replayUpdates = 0
    let replayChars = 0
    const method = await runtime.restore(
      verification === undefined ? binding : { ...binding, ...verification },
      signal,
      ({ update }) => {
        replayUpdates++
        if (
          (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') &&
          update.content.type === 'text'
        )
          replayChars += update.content.text.length
      },
    )
    if (method === 'reused' && verification !== undefined) return
    try {
      await this.sidecar?.append(sessionId as never, {
        kind: 'replay-assessment',
        data: {
          status: 'not-compared',
          method,
          detail: `ACP session ${method} (${String(replayUpdates)} staged updates, ${String(replayChars)} text characters)`,
          acpSessionId: binding.agentSessionId,
          generation: binding.generation,
        },
      })
    } catch (error) {
      // Audit storage cannot invalidate an already confirmed cancelled-session refresh.
      if (!runtime.lastRestoreRefreshedCancelledSession) throw error
    }
  }

  private async restoreCancelledRuntimeForControl(sessionId: string, runtime: AcpProfileRuntime): Promise<void> {
    if (runtime.cancelledSessionRefreshPending !== true) return
    if (runtime.restore === undefined || this.sidecar === undefined)
      throw LlmError.fromFailure({
        message: 'The cancelled ACP session cannot be restored for this control change',
        code: 'ACP_BINDING_UNAVAILABLE',
      })
    const lookup = await this.sidecar.readLatestBinding(sessionId as never)
    const profile = this.readConfig()
    if (
      lookup?.status !== 'ok' ||
      lookup.binding.provider !== `acp-${this.profileId}` ||
      lookup.binding.profileId !== this.profileId ||
      lookup.binding.agentSessionId !== runtime.cancelledSessionRefreshBindingId ||
      profile === undefined ||
      !acpLaunchFingerprintsCompatible(lookup.binding.launchFingerprint, await this.launchFingerprint(profile))
    )
      throw LlmError.fromFailure({
        message: 'The original ACP session binding is unavailable for this control change',
        code: 'ACP_BINDING_UNAVAILABLE',
      })
    const binding = lookup.binding
    const recovery = this.recoveryStateFallback(sessionId) ?? (await this.sidecar.readRecoveryState(sessionId as never))
    if (recovery !== undefined && recovery.kind !== 'healthy')
      throw LlmError.fromFailure({
        message: 'The ACP session must be recovered before its controls can be changed',
        code: 'ACP_RECOVERY_REQUIRED',
      })
    const session = this.sessionOf(sessionId)
    const expectedOwner = session?.identity ?? session
    if (expectedOwner !== undefined && this.runtimeOwners.get(runtime) !== expectedOwner)
      throw LlmError.fromFailure({
        message: 'The ACP session owner changed before its controls could be restored',
        code: 'ACP_BINDING_UNAVAILABLE',
      })
    await runtime.restore({ agentSessionId: binding.agentSessionId })
    const latest = await this.sidecar.readLatestBinding(sessionId as never)
    const latestRecovery =
      this.recoveryStateFallback(sessionId) ?? (await this.sidecar.readRecoveryState(sessionId as never))
    if (
      this.runtimeForSession(sessionId) !== runtime ||
      runtime.isBusy === true ||
      (expectedOwner !== undefined && this.runtimeOwners.get(runtime) !== expectedOwner) ||
      (latestRecovery !== undefined && latestRecovery.kind !== 'healthy') ||
      latest?.status !== 'ok' ||
      latest.binding.provider !== binding.provider ||
      latest.binding.agentSessionId !== binding.agentSessionId ||
      latest.binding.generation !== binding.generation ||
      latest.binding.bindingEpoch !== binding.bindingEpoch
    )
      throw LlmError.fromFailure({
        message: 'The ACP session changed while restoring its controls',
        code: 'ACP_SESSION_OPTIONS_READ_ONLY',
      })
  }

  private runtimeForSession(sessionId: string): AcpProfileRuntime | undefined {
    for (const [key, runtime] of this.runtimes) if (key.startsWith(`${sessionId}:`)) return runtime
    return undefined
  }

  private async confirmDelegatedMemberMode(
    sessionId: string,
    session: SessionLike | undefined,
    generation: string,
    runtime: AcpProfileRuntime,
    binding: AcpBindingData,
    onLive: () => void,
    signal?: AbortSignal,
  ): Promise<(() => void) | undefined> {
    const plan = captureDelegatedMode(this.hostRoot, sessionId, session, this.profileId, (agent) => {
      const source = this.runtimes.get(`${agent.id}:${generation}`)
      const bound = source && this.runtimeBindings.get(source)
      if (
        !source?.liveAgentCapabilities ||
        !bound ||
        source.acpSessionId !== bound.agentSessionId ||
        source.pendingAgentTurnFailure ||
        source.cancelledSessionRefreshPending ||
        this.runtimeOwners.get(source) !== agent.session ||
        (agent.id !== sessionId &&
          (!binding.agent.name ||
            bound.agent.name !== binding.agent.name ||
            !acpLaunchFingerprintsCompatible(bound.launchFingerprint, binding.launchFingerprint)))
      )
        return undefined
      return this.sessionControls.confirmedNativeMode(agent.id, source, bound, agent.id === sessionId)
    })
    if (!plan) return undefined
    const assertOwner = () => {
      if (
        !runtime.liveAgentCapabilities ||
        runtime.pendingAgentTurnFailure ||
        runtime.cancelledSessionRefreshPending ||
        !session?.identity ||
        this.runtimeOwners.get(runtime) !== session.identity ||
        this.runtimes.get(`${sessionId}:${generation}`) !== runtime ||
        this.runtimeBindings.get(runtime) !== binding ||
        binding.profileId !== this.profileId ||
        binding.provider !== `acp-${this.profileId}` ||
        runtime.acpSessionId !== binding.agentSessionId
      )
        throw delegatedModeUnavailable()
      plan.verify()
    }
    assertOwner()
    onLive()
    const choice = this.sessionControls.nativeModeChoice(sessionId, runtime, plan.id)
    if (!choice) throw delegatedModeUnavailable()
    const verifySetting = await confirmSessionOptions(runtime, [choice.write], signal)
    const verify = () => {
      assertOwner()
      verifySetting()
      if (!this.sessionControls.nativeModeChoice(sessionId, runtime, plan.id)?.current) throw delegatedModeUnavailable()
    }
    verify()
    return verify
  }

  private async persistRuntimeSnapshot(sessionId: string, runtime: AcpProfileRuntime, strict = false): Promise<void> {
    if (this.runtimeForSession(sessionId) !== runtime) {
      if (strict) throw new Error('ACP runtime changed before its terminal snapshot could be persisted')
      return
    }
    if (!strict) this.controlsChanged?.(sessionId)
    if (this.sidecar === undefined) {
      if (strict) throw new Error('ACP sidecar is unavailable for terminal snapshot persistence')
      return
    }
    try {
      const profile = snapshotProfile(this.readConfig())
      if (profile === undefined) {
        if (strict) throw new Error('ACP profile is unavailable for terminal snapshot persistence')
        return
      }
      await this.sidecar.writeOptionSnapshot(
        sessionId as never,
        acpOptionsSnapshotOf(
          runtime.configOptions,
          runtime.currentModeId,
          profileLaunchIdentityHash(this.profileId, profile),
          Date.now(),
          {
            contextUsage: runtime.contextUsage === undefined ? null : runtime.contextUsage,
            modes:
              runtime.modes === undefined
                ? null
                : {
                    currentModeId: runtime.modes.currentModeId,
                    availableModes: runtime.modes.availableModes.map((mode) => ({
                      id: mode.id,
                      name: mode.name,
                      ...(mode.description === undefined ? {} : { description: mode.description }),
                    })),
                  },
          },
        ),
      )
    } catch (error) {
      if (strict) throw error
      /* last-known presentation is best effort */
    }
  }

  /**
   * Align the stock DSH request with the live ACP session before the durable
   * dispatch WAL. This is intentionally a narrow session-scoped adapter seam:
   * it never changes native routes or DSH permission presets.
   */
  private async convergeConfig(
    runtime: AcpProfileRuntime,
    options: Pick<GenerateOptions, 'model' | 'reasoningEffort' | 'signal'>,
  ): Promise<void> {
    // Legacy embedding fakes without the new runtime property are not an ACP
    // session implementation. Keep their existing contract; the real runtime
    // always declares configOptions, including an explicit undefined value.
    if (!('configOptions' in runtime)) return
    const selection = acpModelSelection(options.model)
    // This host-only route deliberately leaves Agent-owned model configuration
    // untouched, including Agents that do not implement configuration options.
    if (selection.kind === 'current-config' && options.reasoningEffort === undefined) return
    const snapshot = runtime.configOptions
    if (snapshot === undefined)
      throw LlmError.fromFailure({
        message: 'ACP session did not advertise configuration options required by the selected model',
        code: 'ACP_CONFIG_UNSUPPORTED',
      })
    const modelOption = acpModelConfigOption(snapshot)
    // ACP option lists describe values that may be selected now. They do not
    // necessarily repeat a legacy value that an older, resumed session is
    // already using. Treat the Agent-confirmed current value as valid even
    // when it has disappeared from the selectable catalog; only a requested
    // change must still be present in `options`.
    if (
      selection.kind === 'declared-model' &&
      (modelOption === undefined ||
        (modelOption.currentValue !== selection.value && !acpSelectValues(modelOption).has(selection.value)))
    ) {
      throw LlmError.fromFailure({
        message: `ACP session does not allow model "${options.model}"`,
        code: 'ACP_CONFIG_UNSUPPORTED',
      })
    }
    const previousModel = modelOption?.currentValue
    const modelChanged = selection.kind === 'declared-model' && previousModel !== selection.value
    const applyOption = async (
      option: Extract<acp.SessionConfigOption, { type: 'select' }>,
      value: string,
    ): Promise<void> => {
      if (runtime.setConfigOption === undefined)
        throw LlmError.fromFailure({
          message: 'ACP runtime cannot change its model configuration',
          code: 'ACP_CONFIG_UNSUPPORTED',
        })
      try {
        await runtime.setConfigOption(option.id, value, options.signal)
      } catch (error) {
        throw LlmError.fromFailure(
          {
            ...(error instanceof LlmError ? error.failure : {}),
            message: `ACP configuration could not be applied: ${error instanceof Error ? error.message : String(error)}`,
            code: 'ACP_CONFIG_SYNC_FAILED',
          },
          { cause: error },
        )
      }
      if (runtime.configOptions?.find((entry) => entry.id === option.id)?.currentValue !== value) {
        throw LlmError.fromFailure({
          message: `ACP agent did not confirm configuration "${option.id}"`,
          code: 'ACP_CONFIG_SYNC_FAILED',
        })
      }
    }
    if (!modelChanged && options.reasoningEffort === undefined) return
    if (modelChanged && selection.kind === 'declared-model') await applyOption(modelOption!, selection.value)
    if (options.reasoningEffort === undefined) return
    // A model change can change the available reasoning values. Always inspect
    // the confirmed response snapshot rather than the pre-change object.
    const confirmedSnapshot = runtime.configOptions
    if (confirmedSnapshot === undefined)
      throw LlmError.fromFailure({
        message: 'ACP agent did not return a configuration snapshot',
        code: 'ACP_CONFIG_SYNC_FAILED',
      })
    const reasoningOption = acpSelectOption(confirmedSnapshot, 'reasoning')
    try {
      const requestedReasoning = String(options.reasoningEffort)
      if (
        reasoningOption === undefined ||
        (reasoningOption.currentValue !== requestedReasoning &&
          !acpSelectValues(reasoningOption).has(requestedReasoning))
      ) {
        throw LlmError.fromFailure({
          message: `ACP session does not allow reasoning effort "${String(options.reasoningEffort)}"`,
          code: 'ACP_CONFIG_UNSUPPORTED',
        })
      }
      if (reasoningOption.currentValue !== requestedReasoning) {
        await applyOption(reasoningOption, requestedReasoning)
      }
    } catch (error) {
      if (!modelChanged) throw error
      // A model switch may invalidate the requested effort. Restore the
      // previous model before failing closed so a half-applied configuration
      // cannot surprise the next turn.
      try {
        const rollbackOption = acpModelConfigOption(runtime.configOptions)
        if (
          rollbackOption === undefined ||
          previousModel === undefined ||
          !acpSelectValues(rollbackOption).has(previousModel)
        )
          throw new Error('previous model is no longer selectable')
        await applyOption(rollbackOption, previousModel)
      } catch (rollbackError) {
        throw LlmError.fromFailure(
          {
            message: `ACP configuration failed and the previous model could not be restored; inspect the Agent session (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`,
            code: 'ACP_CONFIG_SYNC_FAILED',
          },
          { cause: error },
        )
      }
      throw LlmError.fromFailure(
        {
          ...(error instanceof LlmError ? error.failure : { code: 'ACP_CONFIG_SYNC_FAILED' }),
          message: `ACP reasoning configuration is unavailable for the selected model; the previous model was restored (${error instanceof Error ? error.message : String(error)})`,
        },
        { cause: error },
      )
    }
  }

  private streamWithGeneration(
    options: GenerateOptions,
    generation: ProfileGeneration | undefined,
    confirmedSwitch?: ConfirmedNamedModelSwitch,
  ): AsyncIterable<StreamChunk> {
    const self = this
    return (async function* (): AsyncGenerator<StreamChunk> {
      if (options.purpose !== undefined)
        throw LlmError.fromFailure({
          message: 'ACP does not execute auxiliary title or compaction requests',
          code: 'ACP_AUXILIARY_CALL',
        })
      const key = String(options.sessionId ?? '')
      if (key.length > 0) {
        const session = self.sessionOf(key)
        const sessionOwner = session === undefined ? undefined : (session.identity ?? session)
        const settlementWait = self.sessionOperationLifetime(key, sessionOwner, options.signal)
        const settlementSignal = settlementWait.signal
        try {
          if (settlementSignal.aborted) throw abortReason(settlementSignal)
          const settleExisting = self.continuity.settlements.settlePending(key, self.settlementSink, self.profileId)
          try {
            await awaitWithSignal(settleExisting, settlementSignal)
          } catch (error) {
            if (settlementSignal.aborted) throw abortReason(settlementSignal)
            if (!(error instanceof AcpLocalSettlementError)) throw error
            await self.continuity.settlements.wait(key, settlementSignal)
          }
          if (settlementSignal.aborted) throw abortReason(settlementSignal)
        } finally {
          settlementWait.dispose()
        }
      }
      const sharedFallback = self.continuity.executionOwners.getRecoveryFallback(key)
      if (sharedFallback !== undefined && sharedFallback.kind !== 'healthy')
        throw LlmError.fromFailure({
          message: sharedFallback.detail ?? 'ACP session requires recovery before another prompt',
          code: 'ACP_RECOVERY_REQUIRED',
        })
      try {
        self.continuity.executionOwners.assertQuiescent(key)
      } catch (error) {
        throw LlmError.fromFailure(
          {
            message: 'ACP Host tool execution is still active; recovery must wait for it to settle',
            code: 'ACP_RECOVERY_REQUIRED',
          },
          { cause: error },
        )
      }
      if (self.inMemoryRecoveryRequired.has(key))
        throw LlmError.fromFailure({
          message: 'ACP steering outcome requires explicit recovery before continuing',
          code: 'ACP_RECOVERY_REQUIRED',
        })
      const carry: StreamChunk[] = []
      let owner = self.handoffs.get(key)
      const retire = async (candidate: HandoffOwner, collectRemainder = false): Promise<void> => {
        try {
          await candidate.stream.drain()
          if (collectRemainder) carry.push(...candidate.stream.takeRemainder())
        } finally {
          self.detachHandoffOwner(key, candidate)
        }
      }
      if (owner?.stream.closing) {
        await retire(owner)
        owner = undefined
      }
      if (owner !== undefined) {
        if (!owner.stream.suspended)
          throw LlmError.fromFailure({ message: 'ACP stream is already active', code: 'ACP_PROMPT_ALREADY_ACTIVE' })
        const sameToolDirectory =
          isDeepStrictEqual(owner.options.tools, options.tools) &&
          owner.toolDirectoryKey === self.mcpKey?.(key, options.tools)
        const compatible =
          owner.generation === generation &&
          owner.options.provider === options.provider &&
          owner.options.model === options.model &&
          owner.options.reasoningEffort === options.reasoningEffort &&
          sameToolDirectory &&
          owner.options.signal?.aborted !== true &&
          options.signal?.aborted !== true &&
          options.purpose === undefined
        let resumed = false
        try {
          resumed = compatible && (await owner.stream.resume?.(options)) === true
        } catch (error) {
          const localFailure = error instanceof SteeringFailure && !error.remoteRequestSent
          const remoteRequestSent = !localFailure
          if (remoteRequestSent) {
            const recovery: AcpRecoveryState = {
              dshSessionId: key,
              kind: 'outcome-unknown',
              cause: 'load-failed',
              detail: 'ACP steering acceptance could not be confirmed; inspect the Agent session before retrying',
              provider: options.provider,
              updatedAt: Date.now(),
            }
            try {
              if (self.sidecar === undefined) throw new Error('ACP sidecar is unavailable')
              await self.sidecar.writeRecoveryState(recovery)
            } catch {
              self.rememberRecoveryFallback(recovery)
            }
            await retire(owner).catch(() => undefined)
          }
          throw LlmError.fromFailure(
            { message: error instanceof Error ? error.message : String(error), code: 'ACP_STEERING_FAILED' },
            {
              cause: error,
            },
          )
        }
        if (!resumed) {
          await retire(owner, true)
          owner = undefined
        }
      }
      if (owner === undefined) {
        const stream = new StreamHandoff()
        // Capture admission identity now: resolving both keys after a reload
        // would compare the new registrations to themselves and permit stale steering.
        owner = {
          stream,
          generation,
          options,
          waitingForLaunchControls: true,
          toolDirectoryKey: self.mcpKey?.(key, options.tools),
        }
        const indices = new Map<number, number>()
        for (const chunk of carry) {
          if (chunk.type === 'finish') {
            // Cancellation is expected when replacing an idle/changed route.
            // Provider failures and limits must never become a successful retry.
            if (chunk.reason.kind === 'stop' || chunk.reason.kind === 'aborted') continue
            yield chunk
            return
          }
          if ('index' in chunk) {
            if (!indices.has(chunk.index)) indices.set(chunk.index, indices.size)
            yield { ...chunk, index: indices.get(chunk.index)! }
          } else yield chunk
        }
        stream.attach(self.executionStream(options, generation, stream, indices.size, confirmedSwitch))
        self.handoffs.set(key, owner)
        const captured = owner
        const cleanup = async (abandonSettlementWait = false): Promise<void> => {
          if (self.handoffs.get(key) !== captured || !stream.suspended) return
          try {
            if (abandonSettlementWait) await stream.drainAfterAbandon()
            else await stream.drain()
          } finally {
            self.detachHandoffOwner(key, captured)
          }
        }
        const view = self.sessionOf(key)
        const offEnd = view?.watchTurnEnd?.(() => {
          void cleanup(true).catch(() => {
            try {
              self.log?.('ACP suspended stream cleanup failed')
            } catch {
              /* cleanup diagnostics are best effort */
            }
          })
        })
        const offRoute = view?.watchRouteChange?.(options.provider, () => cleanup(true))
        owner.off = () => {
          try {
            offEnd?.()
          } finally {
            offRoute?.()
          }
        }
      }
      const segment = owner.stream.segment()[Symbol.asyncIterator]()
      try {
        for (;;) {
          const next = await segment.next()
          if (next.done) break
          yield next.value
          if (next.value.type === 'finish') await owner.stream.acknowledgeTerminalFinish()
        }
      } finally {
        try {
          await segment.return?.(undefined)
        } finally {
          if (!owner.stream.suspended) self.detachHandoffOwner(key, owner)
        }
      }
    })()
  }

  private detachHandoffOwner(key: string, owner: HandoffOwner): void {
    try {
      owner.off?.()
    } catch {
      try {
        this.log?.('ACP stream listener cleanup failed')
      } catch {
        /* listener cleanup diagnostics must not block owner retirement */
      }
    } finally {
      if (this.handoffs.get(key) === owner) this.handoffs.delete(key)
    }
  }

  private executionStream(
    options: GenerateOptions,
    generation: ProfileGeneration | undefined,
    handoff: StreamHandoff,
    contentOffset = 0,
    confirmedSwitch?: ConfirmedNamedModelSwitch,
  ): AsyncIterable<StreamChunk> {
    const self = this
    return (async function* (): AsyncGenerator<StreamChunk> {
      if (options.purpose !== undefined) {
        throw LlmError.fromFailure({
          message: 'ACP does not execute auxiliary title or compaction requests',
          code: 'ACP_AUXILIARY_CALL',
        })
      }
      const sessionKey = String(options.sessionId ?? '')
      if (sessionKey.length === 0)
        throw LlmError.fromFailure({ message: 'ACP requires a DSH session id', code: 'ACP_SESSION_UNAVAILABLE' })
      await self.sessionControls.waitForSessionControlWrite(sessionKey, options.signal)
      const opening = self.handoffs.get(sessionKey)
      if (opening?.stream === handoff) opening.waitingForLaunchControls = false
      if (self.sidecar === undefined)
        throw LlmError.fromFailure({
          message: 'ACP sidecar is unavailable; the Agent binding cannot be made durable',
          code: 'ACP_BINDING_UNAVAILABLE',
        })
      const durableSidecar = self.sidecar
      const session = self.sessionOf(sessionKey)
      const managedRoute = isAcpAgentManagedModel(options.model)
      const selection = acpModelSelection(options.model)
      const verifiedNamed =
        selection.kind === 'declared-model' &&
        session?.committedNamedModel?.(options.provider) === true &&
        self.supportsNamedModelSwitch(options.provider)
      if (managedRoute && !session?.managedModelRoute?.(options.provider)) throw managedModelUnavailable()
      let admissionProof: CurrentStepProof | undefined
      let messages: readonly import('@deepseek-ai/dsh-llm').UserMessage[]
      try {
        messages = admitCurrentStep(options, session, (proof) => {
          admissionProof = proof
        })
      } catch (error: unknown) {
        if (error instanceof AcpAdmissionError) throw LlmError.fromFailure({ message: error.message, code: error.code })
        throw error
      }
      // The route ID can survive replacement of the CLI between pre-step and prepareCall.
      // Verify the immutable generation before acquiring a transport or sending any context.
      if (
        messages.some(
          ({ source }) =>
            (source.kind === 'acp-handoff' && source.launchIdentity !== generation?.id) ||
            (source.kind === 'dsh-acp-adapter/agent-task' && source.profileIdentity !== generation?.id),
        )
      )
        throw LlmError.fromFailure({
          message: 'The Agent selected for this request changed.',
          code: 'ACP_PROMPT_NOT_DISPATCHED',
        })
      const launchScopes = messages.flatMap(({ source }) =>
        (source.kind === 'acp-handoff' || source.kind === 'dsh-acp-adapter/agent-task') && source.launchScope
          ? [source.launchScope]
          : [],
      )
      const verifyTransferLocation = (beforeWire = false) => {
        if (launchScopes.some((expected) => !sameTransferLocation(session?.transferLocation, expected))) {
          const error = new AcpPromptNotDispatchedError(false, 'working-location')
          if (beforeWire) throw error
          throw LlmError.fromFailure({ message: error.message, code: error.code }, { cause: error })
        }
      }
      verifyTransferLocation()
      const sessionFacts = session?.facts
      const firstTurnDraft =
        sessionFacts?.firstTurnOptions?.provider === options.provider ? sessionFacts.firstTurnOptions : undefined
      const pendingFirstOptions = firstTurnDraft?.choices.length ? firstTurnDraft : undefined
      const selectionRevision = sessionFacts?.preselectionRevision
      const retries = messages.filter((message) => message.source.kind === managedModelResendSource)
      let originalInputSeq = session?.facts.openSteps.at(-1)?.directInput?.seq
      if (retries.length) {
        const retry = retries[0]!
        if (
          !(managedRoute || verifiedNamed || session?.firstTurnAcpRoute?.(options.provider)) ||
          retries.length !== 1 ||
          retry.source.kind !== managedModelResendSource ||
          messages.some((message) => message.source.kind === 'user')
        )
          throw managedModelUnavailable()
        const recovered = await session?.readCommittedModelRetry?.(retry.source.failureSeq, options.signal)
        const binding = await durableSidecar.readLatestBinding(sessionKey as never)
        if (
          !recovered?.ticket.committed ||
          binding?.status !== 'ok' ||
          recovered.ticket.bindingKey !== acpCanonicalHash16(modeIntentBindingKey(binding.binding)) ||
          (await durableSidecar.readDispatch(sessionKey as never, recovered.ticket.committed.dispatchKey))
        )
          throw managedModelUnavailable()
        originalInputSeq = recovered.ticket.committed.inputSeq
        messages = messages.map((input) => (input.id === retry.id ? recovered.input : input))
      }
      const captureRemoteCancellationHook = (proof: CurrentStepProof | undefined) =>
        proof === undefined
          ? undefined
          : session?.captureRemoteCancelledTurn?.({ turn: proof.turn, step: proof.step, startSeq: proof.startSeq })
      let remoteCancellationHook = captureRemoteCancellationHook(admissionProof)
      // Only admitted model requests may change the native tool directory.
      // Missing schemas are retained as missing and therefore fail closed.
      self.admittedToolSchemas.set(sessionKey, options.tools)
      self.admittedToolSchemaOwners.set(sessionKey, session?.identity ?? session ?? self)
      const profile = generation?.config
      if (profile === undefined || generation === undefined)
        throw LlmError.fromFailure({
          message: `ACP profile "${self.profileId}" is no longer configured`,
          code: 'ACP_UNKNOWN_PROFILE',
        })
      if (!self.subprocess.ok)
        throw LlmError.fromFailure({ message: self.subprocess.message, code: 'ACP_SPAWN_FAILURE' })
      const runtimeKey = `${sessionKey}:${generation.id}`
      const hasIm = messages.some(isImInput)
      const originalImKey = imInputKey(self.hostRoot, sessionKey, messages)
      // A new native user input or a separately receipted IM delivery may restore the exact binding.
      let imProof: Awaited<ReturnType<typeof proveImContinuation>>
      const interruptedBeforeThisInput = async (
        state: AcpRecoveryState | undefined,
        binding: AcpBindingData | undefined,
      ) => {
        if (
          hasReconnectableDispatch(state) &&
          binding &&
          binding.generation === state.generation &&
          binding.agentSessionId === state.acpSessionId &&
          binding.provider === state.provider &&
          self.runtimeForSession(sessionKey)?.pendingAgentTurnFailure === undefined &&
          admissionProof &&
          !retries.length
        ) {
          if (hasIm) {
            if (!state.imDisconnect) return
            imProof ??= await proveImContinuation(
              self.hostRoot,
              sessionKey,
              messages,
              state.imDisconnect,
              options.signal,
            )
            if (!imProof?.(state.imDisconnect)) return
          } else if (!messages.some((message) => message.source.kind === 'user')) return
          return self.ledger.interruptedBefore(
            sessionKey,
            state.disconnectedDispatchKey,
            options.provider,
            admissionProof,
          )
        }
      }
      let verifiedLaunch: AcpBindingData | undefined
      let continuationSource: AcpBindingData | undefined
      if (!self.runtimes.has(runtimeKey) || self.launchRestores.has(sessionKey)) {
        const saved = await durableSidecar.readLatestBinding(sessionKey as never)
        if (
          saved?.status === 'ok' &&
          !self.matchesExecutionHost(saved.binding) &&
          (await durableSidecar.readRecoveryState(sessionKey as never))?.lastUserAction !== 'rebind-blank'
        ) {
          throw launchRestoreUnavailable('The saved ACP session belongs to a different execution host.')
        }
        if (
          saved?.status === 'ok' &&
          !acpLaunchFingerprintsCompatible(saved.binding.launchFingerprint, self.launchFingerprint(profile))
        ) {
          const recovery = await durableSidecar.readRecoveryState(sessionKey as never)
          if (recovery?.lastUserAction !== 'rebind-blank') {
            const disconnectedDispatchKey = await interruptedBeforeThisInput(recovery, saved.binding)
            if (opening) opening.waitingForLaunchControls = true
            const result = await self.recoverEditedLaunch(sessionKey, saved.binding, profile, {
              ...(options.signal && { signal: options.signal }),
              ...(disconnectedDispatchKey && { disconnectedDispatchKey }),
              allowHistoryContinuation: true,
            })
            try {
              await self.sessionControls.waitForSessionControlWrite(sessionKey, options.signal)
              options.signal?.throwIfAborted()
            } catch (error) {
              const candidate = self.runtimes.get(runtimeKey)
              if (result.kind === 'unsupported' && candidate) await self.releaseRuntime(runtimeKey, candidate)
              throw error
            } finally {
              if (opening) opening.waitingForLaunchControls = false
            }
            if (result.kind === 'restored') verifiedLaunch = result.binding
            else continuationSource = result.binding
          }
        }
      }
      const priorGeneration = [...self.runtimes.keys()].find((key) => key.startsWith(`${sessionKey}:`))
      if (priorGeneration !== undefined && priorGeneration !== runtimeKey) {
        // Never silently start a new ACP session after a profile identity edit: doing so would lose
        // the remote context while DSH still shows the old conversation.
        if (self.sidecar !== undefined) {
          const recovery = await self.sidecar.readRecoveryState(sessionKey as never)
          if (
            (recovery && recovery.kind !== 'healthy' && recovery.cause !== 'profile-changed') ||
            (await self.sidecar.hasUncertainDispatch(sessionKey as never))
          )
            throw LlmError.fromFailure({
              message: recovery?.detail ?? 'The previous ACP operation requires recovery.',
              code: 'ACP_RECOVERY_REQUIRED',
            })
          await self.blockRecovery(sessionKey, {
            kind: 'reconciliation-required',
            cause: 'profile-changed',
            detail:
              'The ACP profile changed while this DSH session was active; restore the original profile or explicitly rebind blank',
          })
        }
        throw LlmError.fromFailure({
          message: 'ACP profile changed; recover or start a new DSH session before continuing',
          code: 'ACP_PROFILE_CHANGED',
        })
      }
      const runtimeCwd = self.canonicalCwd(session?.workingDirectory)
      let runtime = self.runtimes.get(runtimeKey) ?? self.createRuntime(sessionKey, profile, runtimeCwd)
      if (self.replacedBindingKeys.has(runtime)) verifiedLaunch ??= self.runtimeBindings.get(runtime)
      const previousOwner = self.runtimeOwners.get(runtime)
      if (
        previousOwner &&
        previousOwner !== (session?.identity ?? session) &&
        hasDelegatedModePolicy(self.hostRoot, session, self.profileId)
      )
        throw delegatedModeUnavailable()
      self.runtimes.set(runtimeKey, runtime)
      if (session !== undefined) self.runtimeOwners.set(runtime, session.identity ?? session)
      let retainHealthyRuntimeAfterNotDispatched = false
      let retainCancelledRuntimeForRefreshRetry = false
      let bindingForModeRestore: AcpBindingData | undefined
      let reconnectLifetime: ReturnType<AcpProfileAdapter['sessionOperationLifetime']> | undefined
      let terminalSettlementLifetime: (() => void) | undefined
      let stopWatchingTerminalOutcomes: (() => void) | undefined
      let stopWatchingNativeBlocks: (() => void) | undefined
      try {
        let validatedPrompt: Awaited<ReturnType<typeof prepareAcpPrompt>>
        let persistedRecovery: AcpRecoveryState | undefined
        let forceBlank = false
        const originalDisconnect = async () => {
          const state = await durableSidecar.readRecoveryState(sessionKey as never)
          if (!hasReconnectableDispatch(state)) return
          const saved = await durableSidecar.readLatestBinding(sessionKey as never)
          if (saved?.status !== 'ok') return
          const key = await interruptedBeforeThisInput(state, saved.binding)
          if (key) return { key, binding: saved.binding, imDisconnect: state.imDisconnect }
        }
        const reconnectSignal = () => {
          reconnectLifetime ??= self.sessionOperationLifetime(sessionKey, session?.identity ?? session, options.signal)
          if (self.runtimes.get(runtimeKey) !== runtime)
            throw new DOMException('ACP session was closed during reconnect', 'AbortError')
          return reconnectLifetime.signal
        }
        const setupOriginal = originalSessionSetup(options.signal, reconnectSignal, () => runtime.close())
        let qwenPromptOptions: AcpPromptOptions = {}
        let qwenContextKey: string | undefined
        let qwenContextWillBeDelivered = true
        let promptSystem: string | undefined
        // Capability negotiation is deliberately before session/new, restore,
        // WAL, or prompt. Invalid/unsupported input therefore cannot create an
        // ACP session or a durable dispatch record.
        try {
          // Only the real runtime exposes the side-effect-free initialize seam.
          // Legacy test/embedding runtimes must not be started here: start() may
          // create session/new, and doing it before fork/restore both duplicates
          // setup and makes a fork look like a blank session.
          // A failed automatic turn already belongs to the saved session. Its
          // buffered answer must enter the ordinary dispatch/attempt settlement,
          // never a newly initialized transport or another session/prompt.
          if (runtime.pendingAgentTurnFailure === undefined && runtime.initialize !== undefined) {
            try {
              await setupOriginal(
                (signal) => runtime.initialize!(signal),
                async () => !!(await originalDisconnect()),
              )
            } catch (error) {
              if (
                options.signal?.aborted ||
                reconnectLifetime?.signal.aborted ||
                self.runtimes.get(runtimeKey) !== runtime
              )
                throw error
              const interrupted = await originalDisconnect()
              if (!interrupted) {
                const hint = retryableRestoreMessage(error, hostLocale(self.hostRoot), true)
                if (!hint || (await durableSidecar.readLatestBinding(sessionKey as never))?.status !== 'ok') throw error
                throw LlmError.fromFailure(
                  {
                    message: hint,
                    code: error instanceof AcpClientError ? error.code : 'ACP_RECONNECT_REQUIRED',
                  },
                  { cause: error },
                )
              }
              await self.blockRecovery(
                sessionKey,
                {
                  kind: 'reconnect-required',
                  cause: 'load-failed',
                  detail: redactSecretText(String(error)).slice(0, 1024),
                  ...(retryableRestoreReason(error) && {
                    disconnectedDispatchKey: interrupted.key,
                    ...(interrupted.imDisconnect && { imDisconnect: interrupted.imDisconnect }),
                  }),
                },
                interrupted.binding,
                'ACP_RECONNECT_REQUIRED',
                retryableRestoreMessage(error, hostLocale(self.hostRoot), true) ??
                  unsentAfterRestoreFailure(hostLocale(self.hostRoot), false),
              )
            }
          }
          persistedRecovery = await durableSidecar.readRecoveryState(sessionKey as never)
          forceBlank = persistedRecovery?.lastUserAction === 'rebind-blank'
          const modelContextSnapshots = session?.currentModelContextSnapshots?.()
          promptSystem = hostSystemPrompt(options)
          const previous =
            runtime.acpSessionId === undefined || self.runtimeBindings.get(runtime)?.historyContinuationSource
              ? await durableSidecar.readLatestBinding(sessionKey as never)
              : undefined
          const live = runtime.liveAgentCapabilities
          const preparingHistory =
            previous?.status === 'ok' &&
            ((previous.binding.committedPromptOrdinal === 0 &&
              previous.binding.historyContinuationSource !== undefined) ||
              (runtime.acpSessionId === undefined &&
                live !== undefined &&
                live.loadSession !== true &&
                live.sessionCapabilities?.resume == null))
          const deliveredSystem =
            forceBlank || preparingHistory ? undefined : self.deliveredHostInstructions.get(runtime)
          // A session that ACP never executed may already hold conversation:
          // another plugin answered this route, or an earlier turn failed
          // before any Agent session existed. Its first Agent session receives
          // that conversation and the host instructions admitted back then.
          // History from before this route was selected is never replayed.
          const facts = session?.facts
          const undeliveredStart =
            !forceBlank &&
            session !== undefined &&
            session.header?.isSeeded !== true &&
            session.header?.parentSession === undefined &&
            facts?.priorSemanticHistory === true &&
            !facts.acpReplaySeen &&
            facts.soleRequestProvider === options.provider &&
            (await durableSidecar.readLatestBinding(sessionKey as never)) === undefined
          const promptOptions = {
            ...(deliveredSystem === promptSystem ? {} : { system: promptSystem }),
            ...(modelContextSnapshots === undefined ? {} : { modelContextSnapshots }),
            ...(forceBlank || preparingHistory || undeliveredStart
              ? { reboundAgentInstructions: options.messages }
              : {}),
            ...(undeliveredStart ? { undeliveredHistory: options.messages } : {}),
            skillRoute: skillRouteForTools(options.tools),
            imageEnabled: runtime.agentCapabilities?.promptCapabilities?.image === true,
            ...(self.attachments === undefined ? {} : { attachments: self.attachments }),
            signal: options.signal ?? new AbortController().signal,
          }
          validatedPrompt = await prepareAcpPrompt(messages, promptOptions)
          const snapshots = modelContextSnapshots ?? currentModelContextSnapshots(messages)
          qwenContextKey = acpCanonicalHash16({
            system: promptSystem,
            skillRoute: promptOptions.skillRoute,
            snapshots: snapshots.map(({ source, text }) => ({ source, text })),
          })
          const wakeInput = qwenTaskWakeInput(messages)
          if (wakeInput !== undefined || runtime.pendingAgentTurnFailure !== undefined) {
            const delivered = self.deliveredQwenContexts.get(runtime)
            const contextUnchanged = delivered?.sessionId === runtime.acpSessionId && delivered?.key === qwenContextKey
            let followup = qwenTaskFollowupInput(wakeInput ?? messages, snapshots, contextUnchanged)
            if (followup.length === 0 && !contextUnchanged) {
              // A native snapshot can change without contributing a new message
              // to this step. Carry its replacement as generated Host context,
              // not as another task-completion notice.
              followup = [
                {
                  ...messages[0]!,
                  content: [
                    {
                      type: 'text',
                      text: generatedContextBlock(
                        'The host context has changed. Apply the current host instructions and context before continuing.',
                      ),
                    },
                  ],
                },
              ]
            }
            qwenContextWillBeDelivered = followup.length !== 0
            const retained = followup.length === 0 ? undefined : await prepareAcpPrompt(followup, promptOptions)
            qwenPromptOptions = {
              adoptAgentTurn: true,
              ...(retained && { followupContent: retained.content, followupProjection: retained.projection }),
            }
          }
        } catch (error: unknown) {
          await self.releaseRuntime(runtimeKey, runtime)
          if (error instanceof AcpPromptContentError)
            throw LlmError.fromFailure({ message: error.message, code: 'ACP_INPUT_NOT_SUPPORTED' })
          throw error
        }
        let prompt = validatedPrompt.content
        let historyNotice = false
        let verifyHistoryTarget: (() => void) | undefined
        const dispatchKey = acpCanonicalHash16({
          provider: options.provider,
          model: options.model,
          generation: generation.id,
          acceptedMessageIds: messages.map((message) => String(message.id)),
        })
        const recordUnsentModelInput = async () => {
          if (
            (managedRoute || verifiedNamed || pendingFirstOptions || retries.length) &&
            admissionProof &&
            originalInputSeq !== undefined &&
            !options.signal?.aborted
          ) {
            const original = messages.find((message) => message.source.kind === 'user')
            const bound = self.runtimeBindings.get(runtime)
            if (
              bound &&
              original?.source.kind === 'user' &&
              'rpcId' in original.source &&
              !(await durableSidecar.readDispatch(sessionKey as never, dispatchKey))
            ) {
              session?.recordUndispatchedModelInput?.({
                turn: admissionProof.turn,
                step: admissionProof.step,
                messageId: original.id,
                requestId: original.source.rpcId,
                bindingKey: acpCanonicalHash16(modeIntentBindingKey(bound)),
                committed: { inputSeq: originalInputSeq, dispatchKey },
              })
            }
          }
        }
        // The anchor is a host-side observability aid, not model input. It is
        // deliberately attempted after the direct-user admission proof and
        // before any ACP prompt; unsupported stock hosts degrade to sidecar
        // evidence and retain the native DSH surface unchanged.
        // The sidecar is the DSH-session ↔ ACP-session binding source of truth.
        // Read it before any ACP prompt and fail closed on a durable recovery
        // gate. A blank session may establish a new binding; an existing binding
        // must restore that exact remote session and never silently create one.
        // A rebind request is a durable, explicit instruction to establish a
        // new blank ACP session on the next turn while retaining the old binding
        // as audit history. This also survives a host restart between clicks.
        const priorBindingForRebind = forceBlank
          ? await self.sidecar?.readLatestBinding(sessionKey as never)
          : undefined
        const existingBinding = forceBlank ? undefined : await durableSidecar.readLatestBinding(sessionKey as never)
        if (existingBinding?.status === 'outdated') {
          await self.blockRecovery(sessionKey, {
            kind: 'reconciliation-required',
            cause: 'binding-outdated',
            detail: 'The ACP binding record is malformed and cannot be used safely',
          })
        }
        let binding: AcpBindingData | undefined = existingBinding?.status === 'ok' ? existingBinding.binding : undefined
        const interruptedDispatchKey = await interruptedBeforeThisInput(persistedRecovery, binding)
        const deferredDirectoryHandoff =
          persistedRecovery?.kind === 'reconnect-required' &&
          persistedRecovery.cause === 'cwd-handoff-pending' &&
          binding !== undefined &&
          persistedRecovery.provider === binding.provider &&
          persistedRecovery.acpSessionId === binding.agentSessionId &&
          persistedRecovery.generation === binding.generation &&
          persistedRecovery.targetCwd === self.canonicalCwd(session?.workingDirectory)
        if (
          interruptedDispatchKey === undefined &&
          persistedRecovery !== undefined &&
          persistedRecovery.kind !== 'healthy' &&
          !forceBlank &&
          !deferredDirectoryHandoff &&
          !(
            persistedRecovery.kind === 'reconciliation-required' &&
            (persistedRecovery.cause === 'capability-missing' ||
              (continuationSource && persistedRecovery.cause === 'profile-changed')) &&
            binding &&
            persistedRecovery.acpSessionId === binding.agentSessionId &&
            persistedRecovery.provider === binding.provider &&
            persistedRecovery.generation === binding.generation &&
            runtime.liveAgentCapabilities !== undefined &&
            runtime.liveAgentCapabilities.loadSession !== true &&
            runtime.liveAgentCapabilities.sessionCapabilities?.resume == null
          )
        ) {
          throw LlmError.fromFailure({
            message:
              persistedRecovery.kind === 'session-lost' ||
              (persistedRecovery.kind === 'reconnect-required' && persistedRecovery.cause === 'load-failed')
                ? unsentAfterRestoreFailure(hostLocale(self.hostRoot), persistedRecovery.kind === 'session-lost')
                : (persistedRecovery.detail ?? 'ACP session requires recovery before another prompt'),
            code: 'ACP_RECOVERY_REQUIRED',
          })
        }
        if (runtime.pendingAgentTurnFailure !== undefined && binding === undefined) {
          await self.blockRecovery(
            sessionKey,
            {
              kind: 'outcome-unknown',
              cause: 'binding-outdated',
              detail: 'The failed ACP automatic turn has no valid saved Agent binding',
              acpSessionId: runtime.pendingAgentTurnFailure.acpSessionId,
            },
            undefined,
            'ACP_RECOVERY_REQUIRED',
          )
        }
        bindingForModeRestore = binding
        if (binding === undefined) self.sessionControls.forget(sessionKey)
        const currentFingerprint = await self.launchFingerprint(profile)
        const canonicalCwd = self.canonicalCwd(session?.workingDirectory)
        if (canonicalCwd !== runtimeCwd) {
          await self.blockRecovery(
            sessionKey,
            {
              kind: 'reconciliation-required',
              cause: 'cwd-changed',
              detail: `The session working directory changed from ${runtimeCwd} to ${canonicalCwd} during ACP setup`,
            },
            binding,
          )
        }
        if (binding !== undefined) {
          if (binding.provider !== options.provider || binding.profileId !== self.profileId) {
            await self.blockRecovery(
              sessionKey,
              {
                kind: 'reconciliation-required',
                cause: 'backend-conflict',
                detail: 'The saved ACP binding belongs to another provider or profile',
              },
              binding,
            )
          }
          if (!self.matchesExecutionHost(binding))
            throw launchRestoreUnavailable('The saved ACP session belongs to a different execution host.')
          if (binding.workspaceId !== undefined && binding.workspaceId !== session?.transferLocation?.workspaceId) {
            await self.blockRecovery(
              sessionKey,
              {
                kind: 'reconciliation-required',
                cause: 'cwd-changed',
                detail: 'The saved ACP session belongs to a different workspace.',
              },
              binding,
            )
          }
          if (
            deferredDirectoryHandoff &&
            session !== undefined &&
            acpLaunchFingerprintsCompatible(binding.launchFingerprint, currentFingerprint)
          ) {
            binding = await self.forkWorkingDirectory(
              sessionKey,
              session,
              binding,
              runtimeKey,
              runtime,
              profile,
              canonicalCwd,
              options.signal ?? new AbortController().signal,
            )
            runtime = self.runtimes.get(runtimeKey)!
            bindingForModeRestore = binding
          }
          if (binding.canonicalCwd !== canonicalCwd) {
            await self.blockRecovery(
              sessionKey,
              {
                kind: 'reconciliation-required',
                cause: 'cwd-changed',
                detail: `The session working directory changed from ${binding.canonicalCwd} to ${canonicalCwd}`,
              },
              binding,
            )
          }
          const editedHistorySource =
            continuationSource !== undefined && acpCanonicalHash16(binding) === acpCanonicalHash16(continuationSource)
          if (!editedHistorySource && !acpLaunchFingerprintsCompatible(binding.launchFingerprint, currentFingerprint)) {
            await self.blockRecovery(
              sessionKey,
              {
                kind: 'reconciliation-required',
                cause: 'profile-changed',
                detail: 'The ACP launch configuration no longer matches the saved session binding',
              },
              binding,
            )
          }
          if (
            runtime.pendingAgentTurnFailure !== undefined &&
            runtime.pendingAgentTurnFailure.acpSessionId !== binding.agentSessionId
          ) {
            await self.blockRecovery(
              sessionKey,
              {
                kind: 'reconciliation-required',
                cause: 'backend-conflict',
                detail: 'The failed ACP automatic turn does not belong to the saved Agent session',
              },
              binding,
            )
          }
          const capabilities = runtime.liveAgentCapabilities
          const coldWithoutRestore =
            editedHistorySource ||
            (runtime.acpSessionId === undefined &&
              capabilities !== undefined &&
              capabilities.loadSession !== true &&
              capabilities.sessionCapabilities?.resume == null)
          const pendingHistory = binding.committedPromptOrdinal === 0 && binding.historyContinuationSource !== undefined
          if (coldWithoutRestore || pendingHistory) {
            const original = binding
            const proof = admissionProof
            const owner = session?.identity ?? session
            const expectedLocation = session?.transferLocation
            const current = () => {
              const live = self.sessionOf(sessionKey)
              return (
                !!session &&
                (live?.identity ?? live) === owner &&
                runtime === self.runtimes.get(runtimeKey) &&
                original.executionHost === 'local' &&
                self.subprocess.ok &&
                self.subprocess.seam?.localExecution === true &&
                self.generationOfSnapshot(snapshotProfile(self.readConfig()))?.id === generation.id &&
                !!expectedLocation &&
                sameTransferLocation(live?.transferLocation, expectedLocation) &&
                original.workspaceId !== undefined &&
                original.workspaceId === expectedLocation.workspaceId &&
                self.canonicalCwd(live?.workingDirectory) === original.canonicalCwd &&
                !options.signal?.aborted
              )
            }
            const context =
              proof &&
              session?.historyContinuationGuard &&
              (await permittedContinuation(
                sessionKey,
                original,
                options.messages,
                proof.acceptedMessageIds,
                proof.startSeq,
                session.historyContinuationGuard,
                hasIm
                  ? async (marker) => {
                      const fence = marker.imDelivery
                      if (!fence) return
                      const verify = await proveImContinuation(
                        self.hostRoot,
                        sessionKey,
                        messages,
                        fence,
                        options.signal,
                      )
                      return verify && (() => verify(fence))
                    }
                  : undefined,
                options.signal,
              ))
            const historyCurrent = context?.current
            if (
              !current() ||
              !context ||
              !historyCurrent?.() ||
              !proof ||
              proof.startSeq < original.dshCommittedSeq ||
              interruptedDispatchKey ||
              retries.length ||
              session?.facts.soleRequestProvider !== options.provider ||
              (!hasIm && !messages.some((m) => m.source.kind === 'user')) ||
              runtime.pendingAgentTurnFailure ||
              runtime.cancelledSessionRefreshPending ||
              runtime.hasPendingHostCalls?.() ||
              runtime.hasRetainedHostFeedback?.() ||
              runtime.hasUncommittedHostFeedback?.() ||
              (await durableSidecar.hasUncertainDispatch(sessionKey as never))
            )
              throw LlmError.fromFailure({
                code: 'ACP_RECONCILIATION_REQUIRED',
                message: hostLocale(self.hostRoot)?.startsWith('zh')
                  ? '原 Agent 会话不支持恢复，无法确认有可向当前目标复用的已完成对话。这条消息尚未发送。'
                  : 'The previous Agent session cannot be restored and no authorized settled conversation is available for this request.',
              })
            verifyHistoryTarget = () => {
              if (!current() || !historyCurrent()) throw new AcpPromptNotDispatchedError(false, 'working-location')
            }
            if (coldWithoutRestore) {
              binding = await startHistoryContinuation({
                runtime,
                source: original,
                sidecar: durableSidecar,
                sessionId: sessionKey,
                editedSource: editedHistorySource,
                locale: hostLocale(self.hostRoot),
                verify: verifyHistoryTarget,
                startSeq: proof.startSeq,
                launch: currentFingerprint,
                signal: options.signal,
              })
              self.sessionControls.advanceBinding(sessionKey, original, binding)
            } else if (runtime.acpSessionId !== binding.agentSessionId) {
              await self.restoreBoundSession(sessionKey, runtime, binding, options.signal)
            }
            const destination = binding
            self.runtimeBindings.set(runtime, destination)
            bindingForModeRestore = destination
            const permissionKey = destination.historyControlKey
            const verifyOwner = verifyHistoryTarget
            verifyHistoryTarget = () => {
              verifyOwner()
              if (
                runtime.acpSessionId !== destination.agentSessionId ||
                self.runtimeBindings.get(runtime) !== destination ||
                !permissionKey ||
                permissionKey !== historyControlKey(runtime)
              )
                throw new AcpPromptNotDispatchedError(false, 'agent-settings')
            }
            // Keep this one-time context outside the suppressible Host prefix. Recompute from the
            // current projection if the draft is rejected before transport dispatch.
            const prefix = validatedPrompt.projection?.prefixLength ?? 0
            prompt = [
              ...prompt.slice(0, prefix),
              { type: 'text', text: generatedContextBlock(context.text) },
              ...prompt.slice(prefix),
            ]
            historyNotice = true
          } else {
            if (typeof runtime.restore !== 'function') {
              await self.blockRecovery(
                sessionKey,
                {
                  kind: 'reconciliation-required',
                  cause: 'capability-missing',
                  detail: 'This ACP runtime cannot restore the saved Agent session',
                },
                binding,
              )
            }
            self.runtimeBindings.set(runtime, binding)
            try {
              const original = binding
              await setupOriginal(
                (signal) =>
                  self.restoreBoundSession(
                    sessionKey,
                    runtime,
                    original,
                    signal,
                    managedRoute ||
                      verifiedNamed ||
                      pendingFirstOptions ||
                      (original.committedPromptOrdinal === 0 &&
                        hasDelegatedModePolicy(self.hostRoot, session, self.profileId))
                      ? { requireFreshConfig: true }
                      : undefined,
                  ),
                () => interruptedDispatchKey !== undefined,
              )
              reconnectLifetime?.signal.throwIfAborted()
              if (interruptedDispatchKey !== undefined && runtime.acpSessionId !== binding.agentSessionId)
                throw new Error('The Agent did not restore the original session ID')
            } catch (error: unknown) {
              const cancelledRefreshPending = runtime.cancelledSessionRefreshPending === true
              if (
                (error instanceof AcpSessionRefreshRetryError || error instanceof AcpSessionRefreshAbortedError) &&
                cancelledRefreshPending
              ) {
                // The previous prompt has a confirmed cancelled terminal and its
                // result is already settled. Keep the original binding/runtime
                // marker so a later user request can retry session/load without
                // creating a recovery gate or dispatching this prompt.
                retainCancelledRuntimeForRefreshRetry = true
                throw LlmError.fromFailure({ message: error.message, code: error.code }, { cause: error })
              }
              if (options.signal?.aborted === true && cancelledRefreshPending) {
                retainCancelledRuntimeForRefreshRetry = true
                throw abortReason(options.signal)
              }
              if (reconnectLifetime?.signal.aborted || self.runtimes.get(runtimeKey) !== runtime) throw error
              await self.releaseRuntime(runtimeKey, runtime)
              const detail = `ACP session restore failed: ${error instanceof Error ? error.message : String(error)}`
              if (interruptedDispatchKey !== undefined && options.signal?.aborted) throw abortReason(options.signal)
              const recovery = classifyRestoreFailure(error, binding.agentSessionId)
              const retryHint =
                recovery.kind === 'reconnect-required'
                  ? retryableRestoreMessage(error, hostLocale(self.hostRoot), true)
                  : undefined
              if (
                retryHint &&
                !interruptedDispatchKey &&
                (!persistedRecovery || persistedRecovery.kind === 'healthy')
              ) {
                // This is pre-prompt setup. Leave the previous binding and all dispatch receipts as they were.
                const auth = error instanceof AcpClientError && error.kind === 'auth_required'
                throw LlmError.fromFailure(
                  {
                    code: auth ? error.code : recovery.code,
                    message: retryHint,
                  },
                  { cause: error },
                )
              }
              await self.blockRecovery(
                sessionKey,
                {
                  kind: recovery.kind,
                  cause: recovery.cause,
                  detail,
                  ...(retryHint &&
                    interruptedDispatchKey && {
                      disconnectedDispatchKey: interruptedDispatchKey,
                      ...(persistedRecovery?.imDisconnect && { imDisconnect: persistedRecovery.imDisconnect }),
                    }),
                },
                binding,
                recovery.code,
                retryHint ??
                  (interruptedDispatchKey === undefined
                    ? undefined
                    : unsentAfterRestoreFailure(hostLocale(self.hostRoot), recovery.kind === 'session-lost')),
              )
            }
          }
        } else {
          let forkOutcome: 'inherited' | 'blank' | undefined
          let forkReason: AcpSessionForkReason | undefined
          let forkParentSessionId: string | undefined
          let forkParentAgentSessionId: string | undefined
          let forkParentBinding: AcpBindingData | undefined
          let forked = false
          const ordinaryFork =
            session?.header?.isSeeded && session.header.parentSession === undefined
              ? await self.sidecar.readNativeFork(sessionKey as never)
              : undefined
          const parentSessionId = session?.header?.parentSession ?? ordinaryFork?.sourceSessionId
          if (
            !forceBlank &&
            session?.header?.isSeeded &&
            (parentSessionId === undefined ||
              (ordinaryFork !== undefined && session.inheritedEventCount !== ordinaryFork.atSeq + 1))
          ) {
            await self.releaseRuntime(runtimeKey, runtime)
            throw LlmError.fromFailure({
              message: forkSourceHint(hostLocale(self.hostRoot)),
              code: 'ACP_FORK_SOURCE_REQUIRED',
            })
          }
          // Explicit blank recovery abandons ACP history; it must not retry the
          // original delegated fork or require that old parent to remain live.
          if (!forceBlank && parentSessionId !== undefined) {
            forkParentSessionId = parentSessionId
            const parentLookup = await self.sidecar.readLatestBinding(parentSessionId as never)
            const parentBinding = parentLookup?.status === 'ok' ? parentLookup.binding : undefined
            forkParentBinding = parentBinding
            forkParentAgentSessionId = parentBinding?.agentSessionId
            if (parentBinding === undefined) {
              forkReason = 'parent-binding-unavailable'
            } else if (parentBinding.provider !== options.provider || parentBinding.profileId !== self.profileId) {
              forkReason = 'parent-binding-mismatch'
            } else if (
              parentBinding.canonicalCwd !== canonicalCwd ||
              !acpLaunchFingerprintsCompatible(parentBinding.launchFingerprint, currentFingerprint)
            ) {
              forkReason = 'parent-binding-mismatch'
            } else {
              const parentRecovery = await self.sidecar.readRecoveryState(parentSessionId as never)
              if (parentRecovery !== undefined && parentRecovery.kind !== 'healthy') {
                forkReason = 'parent-recovery-required'
              } else if (self.sessionOf(parentSessionId) === undefined) {
                forkReason = 'parent-binding-unavailable'
              } else if (self.sessionOf(parentSessionId)?.facts.turnOpen === true) {
                forkReason = 'parent-not-idle'
              } else if (!isLatestForkCut(session, parentSessionId, parentBinding)) {
                forkReason = 'seed-not-latest-semantic-boundary'
              } else if (typeof runtime.fork !== 'function') {
                forkReason = 'candidate-not-available'
              } else {
                const parent = self.sessionOf(parentSessionId)!
                const parentOwner = parent.identity ?? parent
                const parentSeq = parent.seq
                let intentWritten = false
                const assertParentUnchanged = (): void => {
                  const current = self.sessionOf(parentSessionId)
                  if (
                    current === undefined ||
                    (current.identity ?? current) !== parentOwner ||
                    current.seq !== parentSeq ||
                    current.facts.turnOpen ||
                    self.canonicalCwd(current.workingDirectory) !== parentBinding.canonicalCwd ||
                    self.generationOfSnapshot(snapshotProfile(self.readConfig()))?.id !== generation.id
                  )
                    throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
                }
                try {
                  await runtime.fork(
                    parentBinding.agentSessionId,
                    options.signal,
                    { agent: parentBinding.agent, protocolVersion: parentBinding.protocolVersion },
                    async () => {
                      const latest = await durableSidecar.readLatestBinding(parentSessionId as never)
                      const recovery = await durableSidecar.readRecoveryState(parentSessionId as never)
                      if (
                        latest?.status !== 'ok' ||
                        acpCanonicalHash16(latest.binding) !== acpCanonicalHash16(parentBinding) ||
                        (recovery !== undefined && recovery.kind !== 'healthy') ||
                        !isLatestForkCut(session, parentSessionId, latest.binding)
                      )
                        throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
                      assertParentUnchanged()
                      await durableSidecar.writeRecoveryState({
                        dshSessionId: sessionKey as never,
                        kind: 'outcome-unknown',
                        cause: 'fork-intent',
                        detail: 'ACP session/fork was dispatched; its child binding is not durable yet',
                        provider: options.provider,
                        acpSessionId: parentBinding.agentSessionId,
                        generation: parentBinding.generation,
                        updatedAt: Date.now(),
                      })
                      intentWritten = true
                    },
                    assertParentUnchanged,
                  )
                  forked = true
                  forkOutcome = 'inherited'
                  forkReason = 'inherited'
                } catch (error: unknown) {
                  if (intentWritten && error instanceof AcpForkPreDispatchError) {
                    try {
                      await durableSidecar.writeRecoveryState({
                        dshSessionId: sessionKey as never,
                        kind: 'healthy',
                        cause: 'fork-not-dispatched',
                        detail: 'The source changed before dispatch; no remote fork was sent.',
                        updatedAt: Date.now(),
                      })
                    } catch (cleanupError) {
                      await self.releaseRuntime(runtimeKey, runtime)
                      throw LlmError.fromFailure(
                        {
                          message:
                            'The undispatched fork intent could not be cleared; retry recovery before continuing.',
                          code: 'ACP_FORK_INTENT_FAILED',
                        },
                        { cause: cleanupError },
                      )
                    }
                  }
                  if (error instanceof AcpForkPreDispatchError && error.code === 'ACP_FORK_UNSUPPORTED') {
                    forkReason = 'agent-does-not-advertise-fork'
                  } else if (
                    error instanceof AcpForkPreDispatchError &&
                    error.code === 'ACP_FORK_PRECONDITION_FAILED'
                  ) {
                    forkReason = 'parent-binding-mismatch'
                  } else if (error instanceof AcpForkPreDispatchError && error.code === 'ACP_FORK_INTENT_FAILED') {
                    await self.releaseRuntime(runtimeKey, runtime)
                    throw LlmError.fromFailure(
                      {
                        message: 'ACP fork intent could not be persisted; no remote fork was sent',
                        code: 'ACP_FORK_INTENT_FAILED',
                      },
                      { cause: error },
                    )
                  } else {
                    await self.releaseRuntime(runtimeKey, runtime)
                    const detail = `ACP session/fork outcome is unknown: ${error instanceof Error ? error.message : String(error)}`
                    await self.blockRecovery(
                      sessionKey,
                      { kind: 'outcome-unknown', cause: 'load-failed', detail },
                      parentBinding,
                      'ACP_FORK_FAILED',
                    )
                  }
                }
              }
            }
            if (!forked) forkOutcome = 'blank'
          }
          if (!forceBlank && !forked && session?.header?.isSeeded === true && session.inheritedEventCount !== 0) {
            await self.releaseRuntime(runtimeKey, runtime)
            const delegated = session.header.origin === 'subagent'
            throw LlmError.fromFailure({
              message: inheritedForkMessage(hostLocale(self.hostRoot), forkReason, session.header.origin),
              code: delegated ? 'ACP_DELEGATED_FORK_UNAVAILABLE' : 'ACP_FORK_UNAVAILABLE',
            })
          }
          // Runtime startup has no prompt side effect; do it before the WAL so a
          // missing executable/login/session creation does not poison recovery.
          if (!forked) {
            try {
              await runtime.start(options.signal)
            } catch (error: unknown) {
              // Session setup (including MCP capability validation) failed
              // before session/new. Reclaim the initialized connection so an
              // unsupported transport cannot strand a process/runtime entry.
              await self.releaseRuntime(runtimeKey, runtime)
              throw error
            }
          }
          if (self.sidecar !== undefined) {
            const agent = runtime.agentInfo
            const dshHead = Math.max((session?.seq ?? 0) - 1, admissionProof?.startSeq ?? 0)
            const bindingData: AcpBindingData = {
              provider: options.provider,
              agentSessionId:
                runtime.acpSessionId ??
                (() => {
                  throw LlmError.fromFailure({
                    message: 'ACP runtime did not return a session id',
                    code: 'ACP_SESSION_UNAVAILABLE',
                  })
                })(),
              profileId: self.profileId,
              canonicalCwd,
              launchFingerprint: currentFingerprint,
              ...(session?.transferLocation && { workspaceId: session.transferLocation.workspaceId }),
              executionHost: self.executionHost(),
              agent: {
                ...(agent?.name === undefined ? {} : { name: agent.name }),
                ...(agent?.version === undefined ? {} : { version: agent.version }),
              },
              protocolVersion: runtime.protocolVersion ?? 1,
              capabilityHash: acpCanonicalHash16(runtime.agentCapabilities ?? {}),
              configHash: acpCanonicalHash16({
                profileId: self.profileId,
                command: profile.command,
                args: profile.args,
                envKeys: Object.keys(profile.env).sort(),
              }),
              generation:
                self.nextGenerations.get(sessionKey) ?? (forceBlank ? (persistedRecovery?.generation ?? 1) : 1),
              bindingEpoch:
                self.nextGenerations.get(sessionKey) ??
                (forceBlank && priorBindingForRebind?.status === 'ok'
                  ? (priorBindingForRebind.binding.bindingEpoch ?? priorBindingForRebind.binding.generation) + 1
                  : 1),
              committedPromptOrdinal: 0,
              historyBaseSeq:
                forked && forkParentBinding !== undefined
                  ? forkParentBinding.historyBaseSeq
                  : forceBlank && priorBindingForRebind?.status === 'ok'
                    ? priorBindingForRebind.binding.dshCommittedSeq
                    : (admissionProof?.startSeq ?? 0),
              establishedAt: Date.now(),
              dshCommittedSeq:
                forceBlank && priorBindingForRebind?.status === 'ok'
                  ? Math.max(priorBindingForRebind.binding.dshCommittedSeq, dshHead)
                  : dshHead,
            }
            try {
              await self.sidecar.append(sessionKey as never, { kind: 'binding', data: bindingData })
              self.runtimeBindings.set(runtime, bindingData)
              bindingForModeRestore = bindingData
              if (forkOutcome !== undefined && forkReason !== undefined) {
                await self.sidecar.append(sessionKey as never, {
                  kind: 'session-fork',
                  data: {
                    outcome: forkOutcome,
                    reason: forkReason,
                    ...(forkParentSessionId === undefined ? {} : { parentSessionId: forkParentSessionId }),
                    ...(forkParentAgentSessionId === undefined
                      ? {}
                      : { parentAgentSessionId: forkParentAgentSessionId }),
                    ...(forked ? { agentSessionId: bindingData.agentSessionId } : {}),
                  },
                })
              }
              await self.sidecar.writeRecoveryState({
                dshSessionId: sessionKey as never,
                kind: 'healthy',
                provider: options.provider,
                acpSessionId: bindingData.agentSessionId,
                generation: bindingData.generation,
                updatedAt: Date.now(),
              })
              self.nextGenerations.delete(sessionKey)
            } catch (error: unknown) {
              await self.releaseRuntime(runtimeKey, runtime)
              throw LlmError.fromFailure({
                message: `ACP binding could not be persisted; no prompt was sent (${error instanceof Error ? error.message : String(error)})`,
                code: 'ACP_BINDING_PERSIST_FAILED',
              })
            }
          }
        }
        // ACP configuration is session-scoped. Reconcile the stock DSH request
        // only after setup/restore has established the session, but before the
        // dispatch WAL: a rejected or unconfirmed change must cause zero WAL and
        // zero prompt, never a silent request with a different model/effort.
        const restoreSavedMode =
          !pendingFirstOptions && self.sessionControls.needsModeRestore(sessionKey, bindingForModeRestore)
        let managedDispatch: ManagedDispatchReceipt | undefined
        let verifyDispatchModel: (() => void) | undefined
        let verifyFirstOptions: (() => void) | undefined
        let verifyMemberMode: (() => void) | undefined
        try {
          const pendingAutomaticFailure = runtime.pendingAgentTurnFailure !== undefined
          // No configuration write can repair an already failed remote turn.
          // Keep binding/recovery validation above, then consume its retained
          // output and typed failure before any independently admitted input.
          if (!pendingAutomaticFailure) {
            if (!managedRoute) {
              const bound = self.runtimeBindings.get(runtime)
              if (
                verifiedNamed &&
                (!bound ||
                  bound.agentSessionId !== runtime.acpSessionId ||
                  !sameSwitchableAgent(bound.agent.name, runtime.agentInfo?.name, profile) ||
                  (bound.committedPromptOrdinal > 0 &&
                    acpModelConfigOption(runtime.configOptions)?.currentValue !== selection.value &&
                    (!confirmedSwitch?.matches(
                      session?.identity ?? session,
                      admissionProof,
                      modeIntentBindingKey(bound),
                      options,
                    ) ||
                      (confirmedSwitch.kind === 'continuation' &&
                        !(await lastConfirmedBindingModel(durableSidecar, sessionKey, bound, selection.value))))))
              )
                throw managedModelUnavailable()
              await self.convergeConfig(runtime, options)
              if (selection.kind === 'declared-model' && 'configOptions' in runtime) {
                const sessionId = runtime.acpSessionId
                verifyDispatchModel = () => {
                  if (
                    runtime.acpSessionId !== sessionId ||
                    self.runtimeBindings.get(runtime) !== bound ||
                    acpModelConfigOption(runtime.configOptions)?.currentValue !== selection.value
                  )
                    throw new AcpPromptNotDispatchedError()
                }
                if (verifiedNamed && bound)
                  managedDispatch = { binding: bound, target: selection.value, verify: verifyDispatchModel }
              }
            }
            await self.sessionControls.applyMemberMode(sessionKey, runtime)
          }
          if (restoreSavedMode && !pendingAutomaticFailure) {
            // A mode is restored only after the same-bound session was loaded.
            // If it disappeared from the Agent's supported choices, keep the
            // live controls available and send no prompt under a different mode.
            retainHealthyRuntimeAfterNotDispatched = true
            if (!(await self.sessionControls.restoreConfirmedUserMode(sessionKey, runtime, bindingForModeRestore!)))
              throw LlmError.fromFailure({
                message:
                  'The Agent no longer supports the selected mode. Choose a supported mode to continue; no prompt was sent.',
                code: 'ACP_CONFIG_UNSUPPORTED',
              })
          }
          if (managedRoute && !pendingAutomaticFailure) {
            managedDispatch = await verifyManagedDispatch({
              sidecar: durableSidecar,
              sessionId: sessionKey,
              profile,
              runtime,
              bindingOf: (peer) => self.runtimeBindings.get(peer),
              eligible: () => session?.managedModelRoute?.(options.provider) === true,
              apply: (target) => self.convergeConfig(runtime, { ...options, model: acpDeclaredModelRoute(target) }),
              changed: () => self.controlsChanged?.(sessionKey),
            })
            verifyDispatchModel = managedDispatch.verify
          }
          if (pendingFirstOptions) {
            retainHealthyRuntimeAfterNotDispatched = true
            if (
              bindingForModeRestore?.provider !== options.provider ||
              bindingForModeRestore.agentSessionId !== runtime.acpSessionId ||
              bindingForModeRestore.committedPromptOrdinal !== 0 ||
              pendingAutomaticFailure ||
              !session?.firstTurnAcpRoute?.(options.provider)
            )
              throw preselectionUnavailable()
            const verify = await confirmFirstTurnOptions(runtime, pendingFirstOptions, generation.id, options.signal)
            const confirmedBinding = bindingForModeRestore
            verifyFirstOptions = () => {
              try {
                if (
                  runtime.acpSessionId !== confirmedBinding.agentSessionId ||
                  session?.facts.preselectionRevision !== selectionRevision ||
                  !session?.firstTurnAcpRoute?.(options.provider)
                )
                  throw preselectionUnavailable()
                verify()
                self.sessionControls.rememberFirstTurnMode(
                  sessionKey,
                  runtime,
                  pendingFirstOptions.choices,
                  confirmedBinding,
                )
              } catch {
                throw new AcpPromptNotDispatchedError(options.signal?.aborted === true, 'agent-settings')
              }
            }
          }
          if (
            !pendingAutomaticFailure &&
            !forceBlank &&
            bindingForModeRestore?.committedPromptOrdinal === 0 &&
            session?.header?.origin === 'subagent'
          ) {
            verifyMemberMode = await self.confirmDelegatedMemberMode(
              sessionKey,
              session,
              generation.id,
              runtime,
              bindingForModeRestore,
              () => {
                retainHealthyRuntimeAfterNotDispatched = true
              },
              options.signal,
            )
          }
          await self.persistRuntimeSnapshot(sessionKey, runtime)
        } catch (error: unknown) {
          await recordUnsentModelInput()
          if (!restoreSavedMode && !retainHealthyRuntimeAfterNotDispatched)
            await self.releaseRuntime(runtimeKey, runtime)
          if (error instanceof LlmError) throw error
          throw LlmError.fromFailure(
            {
              message: `ACP session configuration could not be applied: ${error instanceof Error ? error.message : String(error)}`,
              code: 'ACP_CONFIG_SYNC_FAILED',
            },
            { cause: error },
          )
        }
        if (managedDispatch) {
          // Keep the verified session and its model choices available when only
          // the attachment is unsupported. The original input is still unsent.
          try {
            assertManagedModelImageInput(
              managedDispatch.binding,
              profile,
              managedDispatch.target,
              runtime.agentCapabilities?.promptCapabilities?.image,
              prompt,
            )
          } catch (error) {
            retainHealthyRuntimeAfterNotDispatched = true
            await recordUnsentModelInput()
            throw error
          }
        }
        const bindingSettlementTarget = await self.readBindingSettlementTarget(sessionKey)
        const imFence = hasIm && interruptedDispatchKey ? persistedRecovery?.imDisconnect : undefined
        const verifyImContinuation = () => {
          if (imFence && !imProof?.(imFence)) throw new AcpPromptNotDispatchedError(options.signal?.aborted === true)
        }
        verifyTransferLocation()
        verifyHistoryTarget?.()
        verifyImContinuation()
        if (reconnectLifetime) {
          reconnectSignal().throwIfAborted()
          reconnectLifetime.dispose()
          reconnectLifetime = undefined
        }
        try {
          await self.ledger.begin(
            {
              key: dispatchKey,
              dshSessionId: sessionKey,
              provider: options.provider,
              model: options.model,
              createdAt: Date.now(),
              ...(admissionProof === undefined
                ? {}
                : {
                    provenance: {
                      ...admissionProof,
                      ...(verifyHistoryTarget &&
                        bindingForModeRestore && {
                          historyBindingKey: acpCanonicalHash16(modeIntentBindingKey(bindingForModeRestore)),
                        }),
                      ...(managedDispatch ? { confirmedAgentModel: managedDispatch.target } : {}),
                    },
                  }),
            },
            interruptedDispatchKey,
          )
        } catch (error: unknown) {
          if (interruptedDispatchKey !== undefined || verifyHistoryTarget) {
            // A competing recovery action may already own the new state.
            throw LlmError.fromFailure(
              {
                message: 'The ACP recovery state changed before the new message was sent.',
                code: 'ACP_RECOVERY_REQUIRED',
              },
              { cause: error },
            )
          }
          // A duplicate/uncertain durable dispatch is a host recovery fact, not
          // a generic provider exception. Persist a stable gate before exposing
          // the error; most importantly, do not cross into ACP prompt.
          try {
            await self.sidecar.writeRecoveryState({
              dshSessionId: sessionKey as never,
              kind: 'outcome-unknown',
              cause: 'load-failed',
              detail: `ACP dispatch was not started because its durable guard rejected the request: ${error instanceof Error ? error.message : String(error)}`,
              provider: options.provider,
              ...(runtime.acpSessionId === undefined ? {} : { acpSessionId: runtime.acpSessionId }),
              updatedAt: Date.now(),
            })
          } catch {
            /* original durable ledger error remains the primary cause */
          }
          await self.releaseRuntime(runtimeKey, runtime)
          throw LlmError.fromFailure({
            message: 'ACP dispatch is blocked by a durable recovery guard; review the session before continuing',
            code: 'ACP_RECOVERY_REQUIRED',
          })
        }
        let localSettlementTask: ((sink: AcpLocalSettlementSink) => Promise<void>) | undefined
        let committedBindingAfterSettle: AcpBindingData | undefined
        const settleKnownRemoteTerminal = (): Promise<AcpBindingData | undefined> => {
          if (localSettlementTask === undefined) {
            const dshCommittedSeq = Math.max(
              Math.max((session?.seq ?? 0) - 1, 0),
              bindingSettlementTarget?.baseDshCommittedSeq ?? 0,
            )
            const bindingCommit: BindingSettlementCommit | undefined =
              bindingSettlementTarget === undefined ? undefined : { ...bindingSettlementTarget, dshCommittedSeq }
            let feedbackFlushed = false
            let ledgerSettled = false
            let runtimeSnapshotPersisted = false
            let bindingHeadRefreshed = bindingCommit === undefined
            let runtimeSnapshotCaptureFailed = false
            let runtimeSnapshot: ReturnType<typeof acpOptionsSnapshotOf> | undefined
            try {
              runtimeSnapshot = acpOptionsSnapshotOf(
                runtime.configOptions,
                runtime.currentModeId,
                profileLaunchIdentityHash(self.profileId, profile),
                Date.now(),
                {
                  contextUsage: runtime.contextUsage === undefined ? null : runtime.contextUsage,
                  modes:
                    runtime.modes === undefined
                      ? null
                      : {
                          currentModeId: runtime.modes.currentModeId,
                          availableModes: runtime.modes.availableModes.map((mode) => ({
                            id: mode.id,
                            name: mode.name,
                            ...(mode.description === undefined ? {} : { description: mode.description }),
                          })),
                        },
                },
              )
            } catch {
              runtimeSnapshotCaptureFailed = true
              self.log?.('ACP_RUNTIME_SNAPSHOT_PROJECTION_FAILED')
            }
            localSettlementTask = async (sink: AcpLocalSettlementSink) => {
              if (!feedbackFlushed) {
                if (runtime.flushHostFeedback !== undefined) await runtime.flushHostFeedback()
                else if (runtime.hostSettlementPending === true)
                  throw new Error('ACP runtime retained Host feedback without a local flush operation')
                feedbackFlushed = true
              }
              if (!ledgerSettled) {
                try {
                  await sink.settleDispatch(sessionKey, dispatchKey)
                } catch (error) {
                  const settled = await sink.readDispatch(sessionKey, dispatchKey)
                  if (settled?.state !== 'settled') throw error
                }
                ledgerSettled = true
              }
              if (!runtimeSnapshotPersisted) {
                // Projection-invalid runtime metadata is a presentation failure,
                // not a failed local write. Preserve the last valid snapshot.
                if (runtimeSnapshotCaptureFailed) runtimeSnapshotPersisted = true
              }
              if (!runtimeSnapshotPersisted) {
                if (runtimeSnapshot === undefined)
                  throw new Error('ACP sidecar is unavailable for terminal snapshot persistence')
                await sink.writeRuntimeSnapshot(sessionKey, runtimeSnapshot)
                runtimeSnapshotPersisted = true
              }
              if (!bindingHeadRefreshed && bindingCommit !== undefined) {
                committedBindingAfterSettle = await sink.refreshBindingHead(sessionKey, session, bindingCommit)
                bindingHeadRefreshed = true
              }
              if (firstTurnDraft) {
                const current = session?.facts
                if (current?.firstTurnOptions && current.preselectionRevision === selectionRevision)
                  session?.writeFirstTurnOptions?.({ ...firstTurnDraft, choices: [], consumed: true })
              }
            }
          }
          const task = localSettlementTask
          if (task === undefined) throw new Error('ACP local settlement task was not initialized')
          return self.continuity.settlements
            .settle(
              sessionKey,
              dispatchKey,
              task,
              self,
              () => self.controlsChanged?.(sessionKey),
              self.settlementSink,
              self.profileId,
            )
            .then(() => committedBindingAfterSettle)
        }
        const queue: StreamChunk[] = []
        let activityFallbackSeq = 0
        let activityWriteTail = Promise.resolve()
        const currentActivities = new Map<string, NormalizedActivity>()
        const externalDelegations: ExternalDelegationObservation[] = []
        const profileKind = effectiveRuntimeOf(self.profileId, profile) ?? self.profileId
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
        let currentAnchor = admissionProof?.anchorMessageId ?? `prompt:${dispatchKey}`
        let activityIndexOffset = 0
        const activityOwners = new Map<string, { anchor: string; offset: number }>()
        const terminalOutcomes = self.terminalOutcomes.get(runtime)
        const withTerminalOutcome = (activity: NormalizedActivity): NormalizedActivity => {
          if (activity.kind !== 'tool' || activity.rawDetail === undefined || terminalOutcomes === undefined)
            return activity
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
        const scheduleActivity = (activity: NormalizedActivity): void => {
          if (typeof durableSidecar.upsertActivity !== 'function') return
          activity = withTerminalOutcome(activity)
          currentActivities.set(activity.activityId, activity)
          let activityOwner = activityOwners.get(activity.activityId)
          if (activityOwner === undefined) {
            activityOwner = { anchor: currentAnchor, offset: activityIndexOffset }
            activityOwners.set(activity.activityId, activityOwner)
          }
          const fallbackAnchor = activityOwner.anchor
          const stableActivityId = `${fallbackAnchor}:${activity.activityId}`
          const rawPosition = activityPositions.get(activity.activityId)
          const position = rawPosition === undefined ? undefined : Math.max(0, rawPosition - activityOwner.offset)
          activityWriteTail = activityWriteTail.then(async () => {
            try {
              await durableSidecar.upsertActivity({
                ...(position === undefined ? {} : { contentIndex: position }),
                dshSessionId: sessionKey,
                ownerDshSessionId: sessionKey,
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
        stopWatchingTerminalOutcomes = terminalOutcomes?.subscribe(() => {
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
        let wake: (() => void) | undefined
        let done = false
        let failure: unknown
        let cancelledRuntimeRetirement: Promise<void> | undefined
        let visibleContentEmitted = false
        const blockedReasons = new Set<string>()
        // ACP has no final-vs-progress text marker. For the observed Devin
        // preamble-only failure, retain ordering evidence rather than guessing
        // from prose. A late terminal patch must not invalidate a reply sent
        // after the tool was first observed.
        let responseObservationSeq = 0
        const lastVisibleResponseByAnchor = new Map<string, number>()
        const toolStartObservations = new Map<string, { anchor: string; seq: number }>()
        const deliveredHostConclusionByAnchor = new Map<string, number>()
        const noteVisibleResponse = (observation: { anchor: string; seq: number }): void => {
          visibleContentEmitted = true
          lastVisibleResponseByAnchor.set(observation.anchor, observation.seq)
        }
        const pushChunk = (chunk: StreamChunk): void => {
          queue.push(chunk)
          wake?.()
          wake = undefined
        }
        const reply = new ReplySegments(contentOffset, pushChunk)
        const emitAgentContent = async (
          content: acp.ContentBlock,
          observation: { anchor: string; seq: number },
          messageId?: string | null,
        ): Promise<void> => {
          if (content.type === 'text') {
            // DSH treats whitespace-only assistant content as non-visible. Keep
            // the same terminal-response rule here so formatting whitespace
            // cannot mask ACP_NO_VISIBLE_RESPONSE.
            if (content.text.trim().length > 0) noteVisibleResponse(observation)
            reply.text(content.text, messageId)
            return
          }
          if (content.type === 'image' && self.attachments?.saveImages !== undefined) {
            try {
              const [attachment] = await admitEncodedImages(self.attachments as AttachmentStore, [
                {
                  mediaType: content.mimeType as ImageMediaType,
                  data: content.data,
                },
              ])
              if (attachment === undefined) throw new Error('attachment store returned no image reference')
              reply.image(attachment)
              noteVisibleResponse(observation)
              return
            } catch {
              // Invalid/unsupported image bytes and storage failures remain
              // visible without exposing the raw base64 payload.
            }
          }
          reply.fallback(content)
          noteVisibleResponse(observation)
        }
        const writeUnsupportedChunkAudit = async (): Promise<void> => {
          const data = reply.degradation
          if (data === undefined || self.sidecar === undefined) return
          try {
            await self.sidecar.append(sessionKey as never, { kind: 'degradation', data })
          } catch {
            /* best effort: audit failure never changes the prompt outcome */
          }
        }
        // Attachment admission is asynchronous while ACP notifications are not.
        // Serialize all assistant chunks through one tail so text/image/text
        // cannot be reordered by image validation or storage latency.
        let contentDeliveryTail = Promise.resolve()
        const scheduleContent = (task: () => void | Promise<void>): void => {
          contentDeliveryTail = contentDeliveryTail.then(async () => {
            await task()
          })
        }
        const toolContentBoundaries = new Map<string, boolean>()
        const managedTurn = managedDispatch
          ? new ManagedModelTurnObservation(managedDispatch.target, managedDispatch.binding.agentSessionId)
          : undefined
        const onUpdate = (notification: AcpSessionNotification): void => {
          const update = notification.update
          if (update.sessionUpdate === 'usage_update' || update.sessionUpdate === 'config_option_update')
            managedTurn?.observe(notification, acpModelConfigOption(runtime.configOptions)?.currentValue)
          const observedAt = Date.now()
          const delegation = delegationNormalizer.acceptNotification(notification, observedAt)
          if (delegation !== undefined) externalDelegations.push(delegation)
          const completedFact = delegation === undefined ? undefined : factFromObservation(delegation, observedAt)
          // Native child notifications are evidence for the projected child,
          // never assistant/tool output of the root DSH turn.
          if (runtime.acpSessionId !== undefined && notification.sessionId !== runtime.acpSessionId) return
          const responseObservation = { anchor: currentAnchor, seq: ++responseObservationSeq }
          if (completedFact !== undefined) rememberExternalFact(completedFact)
          const isToolUpdate = update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update'
          const toolId =
            isToolUpdate && typeof update.toolCallId === 'string'
              ? update.toolCallId
              : `fallback:${String(activityFallbackSeq + 1)}`
          let toolCall: AcpToolCallSnapshot | undefined
          if (isToolUpdate) {
            const program = (update as typeof update & { [hostProgramCalls]?: AcpProgramCalls })[hostProgramCalls]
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
              ...(update.locations === undefined ? {} : { locations: update.locations }),
              ...(update.content === undefined ? {} : { content: update.content }),
            }
            toolCall = toolCallReducer.apply(patch, { externalSignalAborted: options.signal?.aborted === true })
            const terminal = isTerminalActivityStatus(activityStatus(toolCall.status))
            const previousTerminal = toolContentBoundaries.get(toolId)
            if (previousTerminal === undefined || (previousTerminal && !terminal)) {
              // A first-seen terminal patch may be late; only an observed
              // active lifecycle proves where the operation began.
              if (!terminal)
                toolStartObservations.set(toolId, {
                  anchor: activityOwners.get(`tool:${toolId}`)?.anchor ?? responseObservation.anchor,
                  seq: responseObservation.seq,
                })
              // A tool's first observation (or a new active lifecycle after a
              // terminal one) marks its insertion point in the answer stream.
              // A late terminal notification only updates activity state; it
              // must not split answer text that arrived after the tool began.
              scheduleContent(() => reply.breakContent())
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
              scheduleActivity(
                withExternalDelegations({ ...base, status: current.status }, factsForTool(sourceToolCallId)),
              )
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
            const nextChildren = new Map(
              normalized.filter((row) => row.kind !== 'tool').map((row) => [row.activityId, row]),
            )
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
          scheduleContent(() => {
            const plan = normalized.find((activity) => activity.kind === 'plan')?.display?.plan
            if (plan !== undefined) session?.publishPlan?.(plan)
            for (const activity of normalized) {
              if (activity.kind === 'tool' && toolCall !== undefined) toolActivityBases.set(toolId, activity)
              const parentOwner = isToolUpdate ? activityOwners.get(`tool:${toolId}`) : undefined
              if (!activityOwners.has(activity.activityId) && parentOwner !== undefined)
                activityOwners.set(activity.activityId, parentOwner)
              if (!activityPositions.has(activity.activityId)) {
                // A tool's detail rows are nested under its original call;
                // late output must not split an unrelated streaming sentence.
                const parentPosition = isToolUpdate ? activityPositions.get(`tool:${toolId}`) : undefined
                if (parentPosition === undefined) reply.breakContent()
                activityPositions.set(activity.activityId, parentPosition ?? reply.position)
              }
              scheduleActivity(activity)
            }
          })
          if (update.sessionUpdate === 'agent_message_chunk') {
            scheduleContent(async () => {
              await emitAgentContent(update.content, responseObservation, update.messageId)
            })
          } else if (update.sessionUpdate === 'agent_thought_chunk') {
            const thought = update.content
            scheduleContent(() => reply.thought(thought, update.messageId))
          }
        }
        const finishExternalDelegations = (): void => {
          for (const fact of delegationNormalizer.finishPrompt(Date.now())) {
            rememberExternalFact(fact)
            const toolCallId = fact.sourceToolCallId
            const base = toolCallId === undefined ? undefined : toolActivityBases.get(toolCallId)
            const current = base === undefined ? undefined : currentActivities.get(base.activityId)
            if (toolCallId === undefined || base === undefined || current === undefined) continue
            scheduleActivity(withExternalDelegations({ ...base, status: current.status }, factsForTool(toolCallId)))
          }
        }
        // Interrupt only the ACP execution. The native turn remains alive and
        // owns the queued message, its pre-step hooks, and its eventual commit.
        // No second prompt may cross the wire before the first one settles.
        const inputAbort = new AbortController()
        const directoryAbort = new AbortController()
        const hostBodySignal =
          options.signal === undefined ? inputAbort.signal : AbortSignal.any([options.signal, inputAbort.signal])
        const promptSignal = AbortSignal.any([hostBodySignal, directoryAbort.signal])
        const terminalSettlementWait = self.sessionOperationLifetime(
          sessionKey,
          session === undefined ? undefined : (session.identity ?? session),
          options.signal,
        )
        terminalSettlementLifetime = terminalSettlementWait.dispose
        const terminalSettlementClose = new AbortController()
        const terminalSettlementSignal = AbortSignal.any([
          terminalSettlementWait.signal,
          terminalSettlementClose.signal,
        ])
        let interruptedForInput = false
        let changedWorkingDirectory: string | undefined
        let remoteSettled = false
        let steeringInstructionsPending = false
        let hostInstructionOutcome: 'pending' | 'succeeded' | 'failed' = 'pending'
        const updateDeliveredHostInstructions = (): void => {
          if (
            hostInstructionOutcome === 'succeeded' &&
            !steeringInstructionsPending &&
            !promptSignal.aborted &&
            promptSystem !== undefined
          )
            self.deliveredHostInstructions.set(runtime, promptSystem)
          else self.deliveredHostInstructions.delete(runtime)
        }
        let teammateReportEligible = true
        let teammateReportConfirmed = false
        let turnConclusionEligible = true
        let turnConclusionConfirmed = false
        let successfulToolResultEligible = true
        let successfulToolResultConfirmed = false
        handoff.cancel = () => {
          inputAbort.abort(new Error('ACP stream consumer ended'))
        }
        const settlementAbandonReason = new DOMException('ACP stream consumer ended', 'AbortError')
        handoff.abandon = () => {
          terminalSettlementClose.abort(settlementAbandonReason)
        }
        const watchInput = (): (() => void) | undefined =>
          session?.watchSteering?.(() => {
            if (remoteSettled || promptSignal.aborted) return
            if (runtime.canSteer === true && runtime.steer !== undefined) {
              handoff.request()
              return
            }
            interruptedForInput = true
            inputAbort.abort(new Error('ACP interrupted for pending DSH input'))
          })
        let stopWatchingInput = watchInput()
        const stopWatchingDirectory = session?.watchWorkingDirectory?.((cwd) => {
          const changed = self.canonicalCwd(cwd)
          changedWorkingDirectory = changed === canonicalCwd ? undefined : changed
          if (changed === canonicalCwd) return
          interruptedForInput = true
          // A new cwd is never ordinary steering into the old Agent process.
          // The native notice remains queued while cancellation settles.
          if (!remoteSettled && !promptSignal.aborted)
            directoryAbort.abort(new Error('ACP interrupted for a working-directory handoff'))
        })
        const reviewModel = () => acpModelConfigOption(runtime.configOptions)?.currentValue
        const taskInput = (inputs: readonly UserMessage[]) =>
          approvalReviewInput(inputs, reviewModel, () =>
            self.approvalReview?.enabled
              ? self.reviewIntents?.capture(sessionKey, session?.identity ?? session, inputs)
              : undefined,
          )
        let reviewInput = taskInput(messages)
        handoff.resume = async (nextOptions) => {
          let nextProof: CurrentStepProof | undefined
          let nextMessages: readonly UserMessage[]
          let nextPrompt: Awaited<ReturnType<typeof prepareAcpPrompt>>
          let nextSystem: string | undefined
          try {
            nextMessages = admitCurrentStep(nextOptions, session, (proof) => {
              nextProof = proof
            })
            if (nextProof?.turn !== admissionProof?.turn) return false
            const modelContextSnapshots = session?.currentModelContextSnapshots?.()
            nextSystem = hostSystemPrompt(nextOptions)
            nextPrompt = await prepareAcpPrompt(nextMessages, {
              ...(promptSystem === nextSystem ? {} : { system: nextSystem }),
              ...(modelContextSnapshots === undefined ? {} : { modelContextSnapshots }),
              skillRoute: skillRouteForTools(nextOptions.tools),
              imageEnabled: runtime.agentCapabilities?.promptCapabilities?.image === true,
              ...(self.attachments === undefined ? {} : { attachments: self.attachments }),
              signal: promptSignal,
            })
            if (remoteSettled || runtime.canSteer !== true || runtime.steer === undefined) return false
            // Finish notifications already admitted before the steering request.
            // Agents may emit new tools before acknowledging injection, so the
            // request boundary, rather than its response, owns their projection.
            await contentDeliveryTail
            if (remoteSettled) return false
          } catch (error) {
            throw new SteeringFailure(error, false)
          }
          let restoreProjection: (() => void) | undefined
          const applyProjectionAtDispatch = (): void => {
            verifyDispatchModel?.()
            if (managedDispatch) {
              assertManagedModelImageInput(
                managedDispatch.binding,
                profile,
                managedDispatch.target,
                runtime.agentCapabilities?.promptCapabilities?.image,
                nextPrompt.content,
              )
            }
            // The original prompt can still report completed tools while the
            // connection waits to dispatch steering. Save its facts here.
            const previousAnchor = currentAnchor
            const previousReviewInput = reviewInput
            const previousOffset = activityIndexOffset
            const previousReportEligible = teammateReportEligible
            const previousReportConfirmed = teammateReportConfirmed
            const previousTurnConclusionEligible = turnConclusionEligible
            const previousTurnConclusionConfirmed = turnConclusionConfirmed
            const previousSuccessfulToolResultEligible = successfulToolResultEligible
            const previousSuccessfulToolResultConfirmed = successfulToolResultConfirmed
            const previousRemoteCancellationHook = remoteCancellationHook
            const previousSystem = promptSystem
            const restoreSegment = reply.holdSteeringBoundary()
            restoreProjection = (): void => {
              promptSystem = previousSystem
              steeringInstructionsPending = false
              updateDeliveredHostInstructions()
              remoteCancellationHook = previousRemoteCancellationHook
              currentAnchor = previousAnchor
              reviewInput = previousReviewInput
              activityIndexOffset = previousOffset
              teammateReportEligible = previousReportEligible
              teammateReportConfirmed = previousReportConfirmed
              turnConclusionEligible = previousTurnConclusionEligible
              turnConclusionConfirmed = previousTurnConclusionConfirmed
              successfulToolResultEligible = previousSuccessfulToolResultEligible
              successfulToolResultConfirmed = previousSuccessfulToolResultConfirmed
              restoreSegment()
            }
            // Steering may replace Host context again before this provider
            // attempt settles. Do not certify its original context as current.
            self.deliveredQwenContexts.delete(runtime)
            qwenContextKey = undefined
            // Dispatch owns output projection, but only the ACK establishes
            // whether the Agent accepted these replacement instructions.
            steeringInstructionsPending = true
            self.deliveredHostInstructions.delete(runtime)
            remoteCancellationHook = captureRemoteCancellationHook(nextProof)
            currentAnchor = nextProof!.anchorMessageId
            reviewInput = taskInput(nextMessages)
            // A pending pull may contain the old segment's final text. It will
            // occupy a block in the next native reply before injected output.
            activityIndexOffset = Math.min(
              reply.position,
              handoff.pendingIndex ?? reply.position,
              ...queue.flatMap((chunk) => ('index' in chunk ? [chunk.index] : [])),
            )
            teammateReportEligible = false
            teammateReportConfirmed = false
            turnConclusionEligible = false
            turnConclusionConfirmed = false
            successfulToolResultEligible = false
            successfulToolResultConfirmed = false
          }
          let result: 'injected' | 'promptRequired'
          try {
            result = await runtime.steer(nextPrompt.content, applyProjectionAtDispatch, nextPrompt.projection)
          } catch (error) {
            // From the point the RPC is invoked, rejection no longer proves
            // whether the Agent accepted the injected prompt. Only the concrete
            // connection marker can prove it failed before SDK dispatch.
            const remoteRequestSent = !(error instanceof AcpSteeringRequestError) || error.remoteRequestSent
            if (!remoteRequestSent) restoreProjection?.()
            else {
              hostInstructionOutcome = 'failed'
              updateDeliveredHostInstructions()
            }
            throw new SteeringFailure(error, remoteRequestSent)
          }
          if (result === 'injected' && restoreProjection === undefined) {
            hostInstructionOutcome = 'failed'
            updateDeliveredHostInstructions()
            throw new SteeringFailure(new Error('ACP steering runtime did not confirm its dispatch boundary'), true)
          }
          if (result !== 'injected') {
            restoreProjection?.()
            return false
          }
          promptSystem = nextSystem
          steeringInstructionsPending = false
          // The old prompt may have completed while this ACK was in flight.
          // Its settlement never waits for the steering response.
          updateDeliveredHostInstructions()
          // A racing later insertion gets its own native admission boundary.
          stopWatchingInput?.()
          stopWatchingInput = watchInput()
          return true
        }
        // This callback is host-owned evidence from a completed native send_message.
        // Steering a newly admitted request disables the evidence for this prompt.
        const noteDeliveredHostConclusion = (): void => {
          // Callback signatures carry no anchor. Only the original admitted
          // anchor, before steering disables eligibility, is provable here.
          if (admissionProof?.anchorMessageId === currentAnchor)
            deliveredHostConclusionByAnchor.set(currentAnchor, ++responseObservationSeq)
        }
        // Some CLIs clear their connection state as soon as the process exits.
        const originalBinding = self.runtimeBindings.get(runtime)
        const canRestoreOriginal =
          originalBinding !== undefined &&
          originalBinding.agentSessionId === runtime.acpSessionId &&
          (runtime.agentCapabilities?.loadSession === true ||
            runtime.agentCapabilities?.sessionCapabilities?.resume != null)
        let blockedMember: AcpNativeQuestionBinding | undefined
        const onDelegationBlocked = (reason: string): void => {
          if (remoteSettled || promptSignal.aborted) return
          if (blockedReasons.size < 3) blockedReasons.add(reason)
          else if (!blockedReasons.has(reason)) blockedReasons.add(permissionCopy(blockedMember?.locale).unattendedMore)
        }
        try {
          blockedMember = self.resolveQuestions?.(sessionKey)
          stopWatchingNativeBlocks = blockedMember?.observeNativeBlocks?.(onDelegationBlocked)
        } catch {
          // Foreground dispatch can proceed while optional Host presentation services are unavailable.
        }
        const promptResult = runtime.prompt(
          prompt,
          onUpdate,
          promptSignal,
          () => {
            if (teammateReportEligible) {
              teammateReportConfirmed = true
              noteDeliveredHostConclusion()
            }
          },
          () => {
            if (turnConclusionEligible) {
              turnConclusionConfirmed = true
              noteDeliveredHostConclusion()
            }
          },
          () => {
            if (successfulToolResultEligible) {
              successfulToolResultConfirmed = true
            }
          },
          {
            ...qwenPromptOptions,
            onDelegationBlocked,
            onReviewDecline: ({ requestId, toolCallId, reason, alternative }) => {
              scheduleContent(() => {
                const activityId = `review-decline:${requestId}`
                const owner = activityOwners.get(`tool:${toolCallId}`)
                if (owner) activityOwners.set(activityId, owner)
                activityPositions.set(activityId, activityPositions.get(`tool:${toolCallId}`) ?? reply.position)
                scheduleActivity({
                  activityId,
                  kind: 'review-decline',
                  status: 'completed',
                  presentation: reason,
                  ...(alternative && { rawDetail: JSON.stringify({ alternative }) }),
                })
              })
            },
            ...(approvalReviewAgent(self.profileId, profile) !== undefined ? { reviewInput: () => reviewInput } : {}),
            projection: validatedPrompt.projection,
            hostBodySignal,
            ...(verifyDispatchModel ||
            verifyFirstOptions ||
            verifyMemberMode ||
            imFence ||
            launchScopes.length ||
            verifiedLaunch ||
            verifyHistoryTarget
              ? {
                  beforeDispatch: () => {
                    if (verifiedLaunch) {
                      const latest = self.readConfig()
                      if (
                        !latest ||
                        !acpLaunchFingerprintsCompatible(
                          verifiedLaunch.launchFingerprint,
                          self.launchFingerprint(latest),
                        )
                      )
                        throw new AcpPromptNotDispatchedError(false, 'agent-settings')
                    }
                    verifyHistoryTarget?.()
                    verifyTransferLocation(true)
                    verifyImContinuation()
                    verifyDispatchModel?.()
                    verifyFirstOptions?.()
                    try {
                      verifyMemberMode?.()
                    } catch {
                      throw new AcpPromptNotDispatchedError(options.signal?.aborted === true, 'agent-settings')
                    }
                  },
                }
              : {}),
          },
        )
        self.controlsChanged?.(sessionKey)
        const waitForKnownTerminalSettlement = async (): Promise<void> => {
          try {
            await self.continuity.settlements.wait(sessionKey, terminalSettlementSignal)
            if (terminalSettlementSignal.aborted) throw abortReason(terminalSettlementSignal)
          } catch (error) {
            // Record only an error proven to come from this local waiter. A
            // remote prompt can independently reject with the same signal's
            // reason, and must still propagate as a provider failure.
            if (terminalSettlementSignal.aborted && error === abortReason(terminalSettlementSignal))
              handoff.localSettlementAbortReason = error
            throw error
          }
        }
        const settleKnownRemoteTerminalAndWait = async (): Promise<AcpBindingData | undefined> => {
          const settling = settleKnownRemoteTerminal()
          try {
            // Let the first short, foreground local batch finish even when the
            // remote prompt was cancelled. Only a retained background retry is
            // a cancellable wait; a successful known-terminal settle must land
            // before the aborted consumer returns.
            return await settling
          } catch (error) {
            if (!(error instanceof AcpLocalSettlementError)) throw error
            await waitForKnownTerminalSettlement()
            return committedBindingAfterSettle
          }
        }
        const handlePromptResponse = async (
          response: acp.PromptResponse,
          settlementAlreadyComplete = false,
        ): Promise<void> => {
          remoteSettled = true
          stopWatchingInput?.()
          if (
            response.stopReason === 'end_turn' &&
            !promptSignal.aborted &&
            qwenContextWillBeDelivered &&
            qwenContextKey !== undefined
          )
            self.deliveredQwenContexts.set(runtime, {
              ...(runtime.acpSessionId === undefined ? {} : { sessionId: runtime.acpSessionId }),
              key: qwenContextKey,
            })
          else if (response.stopReason !== 'end_turn' || promptSignal.aborted)
            self.deliveredQwenContexts.delete(runtime)
          if (response.stopReason !== 'end_turn' || promptSignal.aborted) {
            hostInstructionOutcome = 'failed'
            updateDeliveredHostInstructions()
          }
          if (response.stopReason === 'cancelled')
            self.sessionControls.markConfirmedUserModeForRestore(sessionKey, runtime)
          const confirmedRemoteCancellation =
            response.stopReason === 'cancelled' &&
            options.signal?.aborted !== true &&
            !promptSignal.aborted &&
            !interruptedForInput
          try {
            await contentDeliveryTail
            finishExternalDelegations()
            if (historyNotice)
              scheduleActivity({
                activityId: 'history-continuation',
                kind: 'other',
                status: 'completed',
                presentation: hostLocale(self.hostRoot)?.startsWith('zh')
                  ? '已建立新的 Agent 会话，根据 DSH 历史继续。'
                  : 'Started a new Agent session with context from DSH history.',
              })
            settleRunningActivities()
            await activityWriteTail
            // Keep the native turn open until the known terminal response has
            // been durably settled. A local write failure waits on its retained
            // task; it never turns the already completed ACP prompt into recovery.
            const committedBinding = settlementAlreadyComplete
              ? committedBindingAfterSettle
              : await settleKnownRemoteTerminalAndWait()
            stopWatchingDirectory?.()
            let continuationBinding = committedBinding
            if (
              changedWorkingDirectory !== undefined &&
              options.signal?.aborted === true &&
              committedBinding !== undefined
            ) {
              const canFork = runtime.fork !== undefined && supportsFork(runtime.agentCapabilities)
              await durableSidecar.writeRecoveryState({
                dshSessionId: sessionKey,
                kind: canFork ? 'reconnect-required' : 'reconciliation-required',
                cause: canFork ? 'cwd-handoff-pending' : 'cwd-changed',
                detail: canFork
                  ? 'The directory change is saved. Its ACP context handoff will finish when you continue.'
                  : self.directoryForkUnavailable('restoreDirectory', runtime.liveAgentCapabilities),
                ...(canFork ? { targetCwd: changedWorkingDirectory } : {}),
                provider: committedBinding.provider,
                acpSessionId: committedBinding.agentSessionId,
                generation: committedBinding.generation,
                updatedAt: Date.now(),
              })
            }
            if (changedWorkingDirectory !== undefined && options.signal?.aborted !== true) {
              if (session === undefined || committedBinding === undefined)
                throw LlmError.fromFailure({
                  message: 'ACP directory handoff has no durable binding',
                  code: 'ACP_BINDING_UNAVAILABLE',
                })
              continuationBinding = await self.forkWorkingDirectory(
                sessionKey,
                session,
                committedBinding,
                runtimeKey,
                runtime,
                profile,
                changedWorkingDirectory,
                terminalSettlementSignal,
              )
            }
            const projectAfterFinish = async (): Promise<void> => {
              if (
                externalDelegations.length === 0 ||
                committedBinding === undefined ||
                self.projectExternalDelegation === undefined
              )
                return
              const binding = committedBinding
              const projectBatch: Parameters<NonNullable<typeof self.projectExternalDelegation>>[0] = async (
                project,
              ) => {
                for (const delegation of externalDelegations) {
                  try {
                    const childSessionId = await project(delegation, {
                      profileId: self.profileId,
                      bindingGeneration: binding.generation,
                      rootAcpSessionId: binding.agentSessionId,
                      parentDshSessionId: sessionKey,
                      // Child transcript metadata retains the immutable parent project.
                      parentCwd: self.canonicalCwd(session?.header?.cwd),
                      ...(session?.header?.delegationDepth === undefined
                        ? {}
                        : { parentDelegationDepth: session.header.delegationDepth }),
                    })
                    if (childSessionId !== undefined) {
                      scheduleActivity({
                        activityId: `delegated-record:${delegation.vendorDelegationKey}`,
                        kind: 'delegated',
                        status: 'completed',
                        presentation: delegation.label,
                        rawDetail: activityRawDetail({
                          projectedChildSessionId: childSessionId,
                          resultCompleteness: delegation.result.completeness,
                          ...(delegation.sourceToolCallId === undefined
                            ? {}
                            : { sourceToolCallId: delegation.sourceToolCallId }),
                        }),
                      })
                    }
                  } catch (error) {
                    scheduleActivity({
                      activityId: `delegated-record:${delegation.vendorDelegationKey}`,
                      kind: 'delegated',
                      status: 'failed',
                      presentation: delegation.label,
                      rawDetail: activityRawDetail({
                        projection: 'unavailable',
                        reason: error instanceof Error ? error.message : String(error),
                        ...(delegation.sourceToolCallId === undefined
                          ? {}
                          : { sourceToolCallId: delegation.sourceToolCallId }),
                      }),
                    })
                  }
                }
                await activityWriteTail
              }
              try {
                await self.projectExternalDelegation(projectBatch)
              } catch (error) {
                // An unavailable owner records the same per-child failure without using persistence.
                await projectBatch(async () => {
                  throw error
                })
              }
            }
            let committedActivitySeq = 0
            if (typeof durableSidecar.activityHead === 'function') {
              try {
                committedActivitySeq = await durableSidecar.activityHead(sessionKey as never)
              } catch {
                // Activity is a presentation partition. A broken activity head
                // must not turn a successfully settled ACP prompt into an
                // outcome-unknown recovery gate.
                try {
                  await durableSidecar.append(sessionKey as never, {
                    kind: 'degradation',
                    data: {
                      code: 'activity-head-unavailable',
                      items: [{ type: 'activity-head', reason: 'activity cursor could not be read at turn finish' }],
                      keptPreviewChars: 0,
                      truncated: false,
                    },
                  })
                } catch {
                  /* best effort diagnostic */
                }
              }
            }
            await writeUnsupportedChunkAudit()
            const receiptAnchor = admissionProof?.anchorMessageId
            const anchored = receiptAnchor !== undefined && receiptAnchor === currentAnchor
            const imDelivery =
              anchored && originalImKey ? captureImDisconnect(self.hostRoot, sessionKey, originalImKey) : undefined
            const userDigest = anchored
              ? directTextDigest(messages.find((message) => message.id === receiptAnchor))
              : undefined
            const replayPayload =
              (response.stopReason === 'cancelled' && !confirmedRemoteCancellation) ||
              continuationBinding === undefined ||
              continuationBinding.agentSessionId.length === 0
                ? undefined
                : {
                    kind: 'dsh-acp' as const,
                    version: 1 as const,
                    ownerDshSessionId: sessionKey,
                    profileId: self.profileId,
                    profileGeneration: continuationBinding.generation,
                    agentSessionId: continuationBinding.agentSessionId,
                    bindingEpoch: continuationBinding.bindingEpoch ?? continuationBinding.generation,
                    launchFingerprint: acpCanonicalHash16(continuationBinding.launchFingerprint),
                    committedPromptOrdinal: continuationBinding.committedPromptOrdinal ?? 0,
                    committedActivitySeq,
                    ...(imDelivery && { imDelivery }),
                    ...(userDigest && { directTextDigest: userDigest }),
                    ...(receiptAnchor !== undefined && { activityAnchorMessageId: receiptAnchor }),
                  }
            let responseLocale: string | undefined
            if (
              response.stopReason === 'refusal' ||
              response.stopReason === 'max_turn_requests' ||
              (response.stopReason === 'end_turn' && (!visibleContentEmitted || profileKind === 'devin'))
            ) {
              try {
                responseLocale = self.resolveQuestions?.(sessionKey)?.locale
              } catch {
                /* locale lookup is presentation-only and cannot change a settled prompt outcome */
              }
            }
            const responseFinish =
              interruptedForInput &&
              options.signal?.aborted !== true &&
              response.stopReason !== 'refusal' &&
              response.stopReason !== 'max_turn_requests'
                ? { kind: 'stop' as const }
                : finishReason(String(response.stopReason), responseLocale)
            // The subagent result uses the last assistant message. Include the Host's observed
            // blocker even if the Agent returns partial work or claims the operation succeeded.
            const delegationBlock = blockedReasons.size ? [...blockedReasons].join('\n') : undefined
            if (
              delegationBlock !== undefined &&
              !interruptedForInput &&
              !options.signal?.aborted &&
              !promptSignal.aborted
            ) {
              reply.text((visibleContentEmitted ? '\n\n' : '') + delegationBlock)
              if (teammateReportConfirmed) {
                try {
                  await blockedMember?.reportBlockedToLead?.(delegationBlock, promptSignal)
                } catch {
                  self.log?.('dsh-acp could not deliver the delegated approval notice to the Lead', {
                    operation: 'permission',
                  })
                }
              }
            }
            // ACP deliberately separates private reasoning from the visible
            // assistant answer.  A successful turn that only emitted
            // agent_thought_chunk is therefore not a usable DSH answer.  Do not
            // promote reasoning to text (or guess a trailing sentence); surface
            // a stable provider error so DSH does not present an apparently
            // successful, answer-less turn.
            const hasCompletedReport =
              response.stopReason === 'end_turn' &&
              teammateReportConfirmed &&
              !promptSignal.aborted &&
              options.signal?.aborted !== true
            const hasConcludedTurnTool =
              response.stopReason === 'end_turn' &&
              turnConclusionConfirmed &&
              !promptSignal.aborted &&
              options.signal?.aborted !== true
            const hasSuccessfulToolResult =
              response.stopReason === 'end_turn' &&
              successfulToolResultConfirmed &&
              !promptSignal.aborted &&
              options.signal?.aborted !== true
            // A failed tool explains an empty reply, but cannot turn it into a
            // successful answer or prove that a permission rule caused it.
            // Use current typed activity state, never words in vendor output.
            const failedTools = [...currentActivities.values()].filter((activity) => {
              if (activity.kind !== 'tool' || activity.status !== 'failed') return false
              const anchor = activityOwners.get(activity.activityId)?.anchor
              if (anchor === undefined || activity.rawDetail === undefined) return true
              try {
                // A Host-proven deferred wait is a control reply, not a tool
                // failure. It still cannot satisfy the visible-answer guard.
                return (
                  activityHostToolControlOutcome(JSON.parse(activity.rawDetail), {
                    ownerDshSessionId: sessionKey,
                    promptAnchorMessageId: anchor,
                    activityId: `${anchor}:${activity.activityId}`,
                    status: activity.status,
                  }) === undefined
                )
              } catch {
                return true
              }
            })
            const hasFailedTool = failedTools.length > 0
            const hasMissingDevinFollowUp =
              visibleContentEmitted &&
              response.stopReason === 'end_turn' &&
              profileKind === 'devin' &&
              failedTools.some((activity) => {
                const owner = activityOwners.get(activity.activityId)?.anchor
                if (owner !== currentAnchor || !activity.activityId.startsWith('tool:')) return false
                const start = toolStartObservations.get(activity.activityId.slice('tool:'.length))
                if (start === undefined || start.anchor !== owner) return false
                return (
                  start.seq > (lastVisibleResponseByAnchor.get(owner) ?? 0) &&
                  start.seq > (deliveredHostConclusionByAnchor.get(owner) ?? 0)
                )
              })
            const isChinese = responseLocale !== undefined && /^zh(?:[-_]|$)/i.test(responseLocale)
            // This records a delivered Host tool result, not completion of the user's broader task.
            const finalReason =
              responseFinish.kind === 'stop' &&
              !visibleContentEmitted &&
              !interruptedForInput &&
              !hasCompletedReport &&
              !hasConcludedTurnTool &&
              !hasSuccessfulToolResult
                ? {
                    kind: 'error' as const,
                    failure: {
                      code: delegationBlock ? 'ACP_DELEGATED_INPUT_REQUIRED' : 'ACP_NO_VISIBLE_RESPONSE',
                      message:
                        delegationBlock ??
                        (hasFailedTool
                          ? isChinese
                            ? '工具调用失败，ACP 智能体结束本轮时未返回可见回复。请查看失败步骤的详情。'
                            : 'A tool call failed, and the ACP agent ended this turn without a visible response. See the failed step for details.'
                          : isChinese
                            ? 'ACP 智能体结束本轮时未返回可见回复。'
                            : 'ACP agent completed without a visible response'),
                    },
                  }
                : responseFinish.kind === 'stop' && !interruptedForInput && hasMissingDevinFollowUp
                  ? {
                      kind: 'error' as const,
                      failure: {
                        code: 'ACP_INCOMPLETE_TOOL_RESPONSE',
                        message: isChinese
                          ? '工具调用失败后，Devin 未返回后续回复。请查看失败步骤的详情。'
                          : 'A tool call failed, and Devin ended this turn without a follow-up response. See the failed step for details.',
                      },
                    }
                  : responseFinish
            // Start the projection transaction before publishing finish so its
            // canonical sidecar payload is already durable if the host exits.
            // The projector then waits at its parent barrier until DSH consumes
            // this finish and durably closes the parent turn. Projection is an
            // additive record and must never delay or rewrite the Agent answer.
            self.startExternalProjection(projectAfterFinish)
            if (response.stopReason === 'cancelled') {
              handoff.afterTerminalFinish(async () => {
                // Only a vendor-initiated cancellation is mirrored into the
                // native AgentLoop. User Stop and normal input steering already
                // own their native cancellation boundary.
                if (
                  confirmedRemoteCancellation &&
                  options.signal?.aborted !== true &&
                  !promptSignal.aborted &&
                  !interruptedForInput
                )
                  remoteCancellationHook?.()
                await cancelledRuntimeRetirement
              })
            }
            // ACP prompt usage has no confirmed cross-Agent accounting contract:
            // counts may be cumulative and input may include cache traffic.
            // DSH usage requires per-attempt, disjoint input/cache buckets. Keep
            // native accounting absent until that translation is provable;
            // Agent context occupancy remains available through usage_update.
            const cancelledModel =
              response.stopReason === 'cancelled' && runtime.cancelledSessionRefreshPending === true
            if (
              managedTurn &&
              committedBinding &&
              (cancelledModel || (response.stopReason === 'end_turn' && finalReason.kind === 'stop'))
            ) {
              try {
                await managedTurn.commit(
                  durableSidecar,
                  sessionKey,
                  committedBinding,
                  acpModelConfigOption(runtime.configOptions)?.currentValue,
                  cancelledModel ? 'cancelled' : 'completed',
                )
                self.controlsChanged?.(sessionKey)
              } catch {
                self.log?.('Failed to save the confirmed ACP model for this session')
              }
            }
            pushChunk({
              type: 'finish',
              reason: finalReason,
              ...(replayPayload === undefined ? {} : { replayState: { response: replayPayload } }),
            })
            if (response.stopReason === 'cancelled') {
              // Retire the vendor process after response settlement. This also
              // runs for native Stop, whose aborted consumer may never request
              // another iterator item to acknowledge the finish callback.
              cancelledRuntimeRetirement = (async () => {
                try {
                  await runtime.retireCancelledSession?.()
                } catch {
                  try {
                    self.log?.('ACP cancelled runtime cleanup failed')
                  } catch {
                    /* cleanup diagnostics cannot change persisted output */
                  }
                }
              })()
            }
            // A raw end_turn can still fail projection or produce an error
            // finish. Reuse requires the complete successful response path as
            // well as an acknowledged instruction replacement.
            if (hostInstructionOutcome !== 'failed')
              hostInstructionOutcome =
                response.stopReason === 'end_turn' && finalReason.kind === 'stop' ? 'succeeded' : 'failed'
            updateDeliveredHostInstructions()
          } catch (error: unknown) {
            hostInstructionOutcome = 'failed'
            updateDeliveredHostInstructions()
            settleRunningActivities()
            await activityWriteTail
            if (changedWorkingDirectory !== undefined && error instanceof LlmError) {
              failure = error
              return
            }
            if (terminalSettlementSignal.aborted) {
              // Even if response projection failed before the first settle
              // call, this confirmed remote terminal still needs a retained
              // local task. Start/retain it without making Stop wait for I/O.
              if (localSettlementTask === undefined) void settleKnownRemoteTerminal().catch(() => undefined)
              retainHealthyRuntimeAfterNotDispatched = true
              failure = abortReason(terminalSettlementSignal)
              return
            }
            let localSettlementFailure: unknown = error instanceof AcpLocalSettlementError ? error : undefined
            try {
              if (localSettlementFailure === undefined) await settleKnownRemoteTerminalAndWait()
              else {
                await waitForKnownTerminalSettlement()
                localSettlementFailure = undefined
              }
            } catch (settlementError) {
              localSettlementFailure = settlementError
            }
            if (terminalSettlementSignal.aborted) {
              if (localSettlementTask === undefined) void settleKnownRemoteTerminal().catch(() => undefined)
              retainHealthyRuntimeAfterNotDispatched = true
              failure = abortReason(terminalSettlementSignal)
              return
            }
            retainHealthyRuntimeAfterNotDispatched = true
            failure =
              localSettlementFailure === undefined
                ? LlmError.fromFailure(
                    {
                      message: 'The ACP Agent completed, but the response could not be projected into the DSH turn.',
                      code: 'ACP_RESPONSE_PROJECTION_FAILED',
                    },
                    { cause: error },
                  )
                : LlmError.fromFailure(
                    {
                      message:
                        localSettlementFailure instanceof Error
                          ? localSettlementFailure.message
                          : 'ACP results are not saved yet; local storage will retry automatically.',
                      code: 'ACP_LOCAL_SETTLEMENT_FAILED',
                    },
                    { cause: localSettlementFailure },
                  )
          } finally {
            done = true
            wake?.()
            wake = undefined
          }
        }
        const prompting = promptResult.then(handlePromptResponse, async (error: unknown) => {
          remoteSettled = true
          self.deliveredQwenContexts.delete(runtime)
          hostInstructionOutcome = 'failed'
          updateDeliveredHostInstructions()
          stopWatchingInput?.()
          stopWatchingDirectory?.()
          const settlementFailure = error instanceof AcpHostSettlementError ? error : undefined
          if (
            settlementFailure?.code === 'ACP_HOST_FEEDBACK_COMMIT_FAILED' &&
            settlementFailure.remoteOutcomeKnown === true
          ) {
            const response = settlementFailure.remoteResponse
            if (response !== undefined) {
              if (response.stopReason === 'cancelled')
                self.sessionControls.markConfirmedUserModeForRestore(sessionKey, runtime)
              try {
                await settleKnownRemoteTerminalAndWait()
                await handlePromptResponse(response, true)
              } catch (settlementError) {
                if (terminalSettlementSignal.aborted) {
                  retainHealthyRuntimeAfterNotDispatched = true
                  failure = abortReason(terminalSettlementSignal)
                  done = true
                  wake?.()
                  wake = undefined
                  return
                }
                await contentDeliveryTail.catch(() => undefined)
                await writeUnsupportedChunkAudit()
                finishExternalDelegations()
                settleRunningActivities()
                await activityWriteTail
                retainHealthyRuntimeAfterNotDispatched = true
                failure = LlmError.fromFailure(
                  {
                    message:
                      settlementError instanceof Error
                        ? settlementError.message
                        : 'ACP results are not saved yet; local storage will retry automatically.',
                    code: 'ACP_LOCAL_SETTLEMENT_FAILED',
                  },
                  { cause: settlementError },
                )
                done = true
                wake?.()
                wake = undefined
              }
              return
            }
            try {
              await settleKnownRemoteTerminal()
              retainHealthyRuntimeAfterNotDispatched = true
              failure = LlmError.fromFailure(
                {
                  message: 'The ACP Agent completed, but its response could not be recovered to finish the turn.',
                  code: 'ACP_HOST_FEEDBACK_COMMIT_FAILED',
                },
                { cause: error },
              )
            } catch (settlementError) {
              retainHealthyRuntimeAfterNotDispatched = true
              failure = LlmError.fromFailure(
                {
                  message:
                    settlementError instanceof Error
                      ? settlementError.message
                      : 'ACP results are not saved yet; local storage will retry automatically.',
                  code: 'ACP_LOCAL_SETTLEMENT_FAILED',
                },
                { cause: settlementError },
              )
            }
            done = true
            wake?.()
            wake = undefined
            return
          }
          await contentDeliveryTail.catch(() => undefined)
          await writeUnsupportedChunkAudit()
          finishExternalDelegations()
          settleRunningActivities()
          await activityWriteTail
          const authRejected = error instanceof AcpClientError && error.kind === 'auth_required'
          if (error instanceof AcpPromptNotDispatchedError && settlementFailure === undefined) {
            try {
              // This input never reached ACP. Remove only its exact guard so
              // the same input can be retried; do not advance the binding's
              // consumed-history head or replace its last runtime snapshot.
              await self.continuity.settlements.settle<AcpLocalSettlementSink>(
                sessionKey,
                dispatchKey,
                (sink) => sink.clearUndispatchedDispatch(sessionKey, dispatchKey),
                self,
                () => self.controlsChanged?.(sessionKey),
                self.settlementSink,
                self.profileId,
              )
              if (error.cancelled) {
                pushChunk({
                  type: 'finish',
                  reason:
                    interruptedForInput && !options.signal?.aborted ? { kind: 'stop' } : finishReason('cancelled'),
                })
              } else {
                await recordUnsentModelInput()
                failure = LlmError.fromFailure({ message: error.message, code: error.code }, { cause: error })
              }
            } catch (settlementError) {
              failure = LlmError.fromFailure(
                {
                  message:
                    settlementError instanceof Error
                      ? settlementError.message
                      : 'ACP results are not saved yet; local storage will retry automatically.',
                  code: 'ACP_LOCAL_SETTLEMENT_FAILED',
                },
                { cause: settlementError },
              )
            }
            // Outer cleanup releases the stale runtime even when its local
            // settlement is retained. The retry owns a fresh exact restore.
            done = true
            wake?.()
            wake = undefined
            return
          }
          if (settlementFailure?.code === 'ACP_HOST_TOOL_NOT_DISPATCHED') {
            try {
              await settleKnownRemoteTerminal()
              retainHealthyRuntimeAfterNotDispatched = true
              failure = LlmError.fromFailure(
                {
                  message: 'The ACP Agent ended its response before the DSH Host tool was dispatched',
                  code: 'ACP_HOST_TOOL_NOT_DISPATCHED',
                },
                { cause: error },
              )
            } catch (settlementError) {
              retainHealthyRuntimeAfterNotDispatched = true
              failure = LlmError.fromFailure(
                {
                  message:
                    settlementError instanceof Error
                      ? settlementError.message
                      : 'ACP results are not saved yet; local storage will retry automatically.',
                  code: 'ACP_LOCAL_SETTLEMENT_FAILED',
                },
                { cause: settlementError },
              )
            }
            done = true
            wake?.()
            wake = undefined
            return
          }
          // The Agent answered this prompt with a JSON-RPC error (rate limit,
          // quota, an internal failure). That is a known failed turn on a live
          // connection, not a lost transport: settle it and keep the session
          // usable instead of demanding recovery. A cancellation error keeps
          // the cancellation path's own handling.
          if (
            settlementFailure === undefined &&
            error instanceof AcpClientError &&
            (error.kind === 'resource-exhausted' || error.kind === 'protocol-error') &&
            error.cause instanceof RequestError &&
            error.cause.code !== -32800
          ) {
            try {
              const committedBinding = await settleKnownRemoteTerminal()
              if (managedTurn && committedBinding) {
                try {
                  await managedTurn.recordFailure(durableSidecar, sessionKey, committedBinding)
                  self.controlsChanged?.(sessionKey)
                } catch {
                  self.log?.('Failed to save the ACP model response failure')
                }
              }
              retainHealthyRuntimeAfterNotDispatched = true
              // DSH shows the message verbatim. The typed cause and the ACP trace retain the RPC details.
              let message = redactSecretText(error.cause.message.trim())
              if (!message || error.kind === 'resource-exhausted') {
                const zh = hostLocale(self.hostRoot)?.toLowerCase().startsWith('zh')
                if (error.kind === 'resource-exhausted') {
                  const limit = zh ? 'Agent 的资源或配额已耗尽。' : 'The Agent reached a resource or usage limit.'
                  message = message ? `${limit} ${message}` : limit
                } else {
                  message = zh ? 'Agent 无法完成本次请求。' : 'The Agent could not complete this request.'
                }
              }
              failure = LlmError.fromFailure({ message, code: error.code }, { cause: error })
            } catch (settlementError) {
              retainHealthyRuntimeAfterNotDispatched = true
              failure = LlmError.fromFailure(
                {
                  message:
                    settlementError instanceof Error
                      ? settlementError.message
                      : 'ACP results are not saved yet; local storage will retry automatically.',
                  code: 'ACP_LOCAL_SETTLEMENT_FAILED',
                },
                { cause: settlementError },
              )
            }
            done = true
            wake?.()
            wake = undefined
            return
          }
          const reconciliationRequired =
            settlementFailure?.code === 'ACP_HOST_TOOL_RECONCILIATION_REQUIRED' ||
            settlementFailure?.code === 'ACP_HOST_FEEDBACK_COMMIT_FAILED'
          const disconnectedBinding =
            error instanceof AcpDisconnectedError &&
            settlementFailure === undefined &&
            !options.signal?.aborted &&
            !qwenPromptOptions.adoptAgentTurn &&
            admissionProof !== undefined &&
            canRestoreOriginal
              ? originalBinding
              : undefined
          const imDisconnect =
            disconnectedBinding && currentAnchor === admissionProof?.anchorMessageId
              ? captureImDisconnect(self.hostRoot, sessionKey, originalImKey)
              : undefined
          const recoveryState: AcpRecoveryState = {
            dshSessionId: sessionKey,
            kind: reconciliationRequired ? 'reconciliation-required' : 'outcome-unknown',
            cause: authRejected ? 'auth-required' : disconnectedBinding ? 'transport-disconnected' : 'load-failed',
            ...(disconnectedBinding
              ? {
                  disconnectedDispatchKey: dispatchKey,
                  ...(imDisconnect && { imDisconnect }),
                  generation: disconnectedBinding.generation,
                  acpSessionId: disconnectedBinding.agentSessionId,
                }
              : runtime.acpSessionId === undefined
                ? {}
                : { acpSessionId: runtime.acpSessionId }),
            detail: authRejected
              ? 'The Agent requested sign-in after the prompt was sent. Its execution outcome is unknown.'
              : settlementFailure?.code === 'ACP_HOST_FEEDBACK_COMMIT_FAILED'
                ? 'The ACP tool feedback commit into the native Agent inbox could not be confirmed; inspect the Agent session before continuing.'
                : reconciliationRequired
                  ? 'A DSH Host tool failed inside the Host before its result was recorded, or was still executing when the ACP Agent ended its response; inspect both sides before continuing.'
                  : 'ACP prompt ended before its remote outcome was confirmed',
            provider: options.provider,
            updatedAt: Date.now(),
          }
          try {
            if (self.sidecar === undefined) throw new Error('ACP sidecar unavailable')
            await self.sidecar?.writeRecoveryState(recoveryState)
          } catch {
            self.rememberRecoveryFallback(
              disconnectedBinding ? { ...recoveryState, cause: 'load-failed' } : recoveryState,
            )
          }
          await self.releaseRuntime(runtimeKey, runtime)
          failure =
            settlementFailure === undefined
              ? error
              : LlmError.fromFailure(
                  {
                    message: recoveryState.detail!,
                    code: reconciliationRequired ? 'ACP_RECONCILIATION_REQUIRED' : 'ACP_RECOVERY_REQUIRED',
                  },
                  { cause: error },
                )
          done = true
          wake?.()
          wake = undefined
        })
        self.pendingTerminalResponses.add(prompting)
        const releasePrompting = () => self.pendingTerminalResponses.delete(prompting)
        void prompting.then(releasePrompting, releasePrompting)
        try {
          while (!done || queue.length > 0) {
            if (queue.length === 0)
              await new Promise<void>((resolve) => {
                wake = resolve
              })
            const chunk = queue.shift()
            if (chunk !== undefined) yield chunk
          }
          if (failure !== undefined) {
            // Agent-loop only persists structured provider codes from LlmError.
            // Preserve the ACP taxonomy at that host boundary instead of letting
            // a classified AcpClientError degrade to UNKNOWN in the turn UI.
            if (failure instanceof AcpClientError && failure.kind !== 'crash') {
              throw LlmError.fromFailure({ message: failure.message, code: failure.code }, { cause: failure })
            }
            throw failure
          }
        } finally {
          stopWatchingInput?.()
          stopWatchingDirectory?.()
          terminalSettlementWait.dispose()
          // AgentLoop closes the iterator as soon as an aborted turn observes a
          // final ACP update. Keep return() pending until the matching prompt has
          // confirmed cancellation and its dispatch record is durably settled;
          // otherwise an immediate next turn can see a false uncertain outcome.
          if (options.signal?.aborted === true) {
            await prompting
            await cancelledRuntimeRetirement
          }
        }
      } catch (error: unknown) {
        terminalSettlementLifetime?.()
        // Setup/read/recovery gates can fail after initialize has spawned the
        // Agent. Existing classified failure paths may already have released it.
        if (!retainHealthyRuntimeAfterNotDispatched && !retainCancelledRuntimeForRefreshRetry)
          await self.releaseRuntime(runtimeKey, runtime)
        // Setup may fail before the prompt's structured-error boundary. The
        // native UNKNOWN fallback flattens the entire diagnostic cause chain.
        if (error instanceof AcpClientError && error.kind === 'crash')
          throw LlmError.fromFailure(
            {
              message:
                error instanceof AcpDisconnectedError && hostLocale(self.hostRoot)?.startsWith('zh')
                  ? 'Agent 连接已中断。'
                  : error.message,
              code: error.code,
            },
            { cause: error },
          )
        throw error
      } finally {
        reconnectLifetime?.dispose()
        stopWatchingTerminalOutcomes?.()
        stopWatchingNativeBlocks?.()
      }
    })()
  }

  private canonicalCwd(cwd: string | undefined): string {
    if (cwd === undefined || cwd.length === 0)
      throw LlmError.fromFailure({
        message: 'ACP requires the DSH session working directory',
        code: 'ACP_SESSION_CWD_UNAVAILABLE',
      })
    try {
      return fs.realpathSync.native(cwd)
    } catch {
      return path.resolve(cwd)
    }
  }

  private executionHost(): 'local' | 'unidentified' {
    return this.subprocess.ok && this.subprocess.seam?.localExecution === true ? 'local' : 'unidentified'
  }

  private matchesExecutionHost(binding: AcpBindingData): boolean {
    return binding.executionHost === undefined || binding.executionHost === this.executionHost()
  }

  private launchFingerprint(profile: AcpStubAgentConfig) {
    return acpLaunchFingerprint({ profileId: this.profileId, config: profile })
  }

  private async blockRecovery(
    sessionId: string,
    state: Omit<AcpRecoveryState, 'dshSessionId' | 'updatedAt'>,
    binding?: { readonly provider?: string; readonly agentSessionId?: string; readonly generation?: number },
    errorCode = 'ACP_RECONCILIATION_REQUIRED',
    userMessage = state.detail ?? 'ACP session requires recovery before another prompt',
  ): Promise<never> {
    const recovery: AcpRecoveryState = {
      dshSessionId: sessionId,
      ...state,
      ...(binding?.provider === undefined ? {} : { provider: binding.provider }),
      ...(binding?.agentSessionId === undefined ? {} : { acpSessionId: binding.agentSessionId }),
      ...(binding?.generation === undefined ? {} : { generation: binding.generation }),
      updatedAt: Date.now(),
    }
    try {
      if (this.sidecar === undefined) throw new Error('ACP sidecar is unavailable')
      await this.sidecar.writeRecoveryState(recovery)
    } catch (error: unknown) {
      this.rememberRecoveryFallback(recovery)
      throw LlmError.fromFailure({
        message: `ACP recovery state could not be persisted: ${error instanceof Error ? error.message : String(error)}`,
        code: 'ACP_RECOVERY_STATE_UNAVAILABLE',
      })
    }
    throw LlmError.fromFailure({
      message: userMessage,
      code: errorCode,
    })
  }

  private async refreshBindingHead(
    sessionId: string,
    session: SessionLike | undefined,
    settlementTarget?: BindingSettlementCommit,
  ): Promise<AcpBindingData | undefined> {
    if (this.sidecar === undefined) {
      if (settlementTarget !== undefined) throw new Error('ACP sidecar is unavailable for terminal binding commit')
      return undefined
    }
    if (session === undefined && settlementTarget === undefined) return undefined
    const current = await this.sidecar.readLatestBinding(sessionId as never)
    if (current?.status !== 'ok') {
      if (settlementTarget !== undefined) throw new Error('ACP binding disappeared before terminal settlement')
      return undefined
    }
    if (settlementTarget !== undefined) {
      const binding = current.binding
      const identityMatches =
        binding.profileId === settlementTarget.profileId &&
        binding.agentSessionId === settlementTarget.agentSessionId &&
        binding.generation === settlementTarget.generation &&
        (binding.bindingEpoch ?? binding.generation) === settlementTarget.bindingEpoch
      if (!identityMatches) throw new Error('ACP binding identity changed before terminal settlement')
      const ordinal = binding.committedPromptOrdinal ?? 0
      if (ordinal === settlementTarget.targetPromptOrdinal) {
        if (binding.dshCommittedSeq < settlementTarget.dshCommittedSeq) {
          const repaired: AcpBindingData = {
            ...binding,
            dshCommittedSeq: settlementTarget.dshCommittedSeq,
          }
          await this.sidecar.append(sessionId as never, { kind: 'binding', data: repaired })
          return repaired
        }
        return binding
      }
      if (ordinal !== settlementTarget.basePromptOrdinal)
        throw new Error('ACP binding prompt ordinal advanced while terminal settlement was pending')
      const next: AcpBindingData = {
        ...binding,
        dshCommittedSeq: Math.max(binding.dshCommittedSeq, settlementTarget.dshCommittedSeq),
        committedPromptOrdinal: settlementTarget.targetPromptOrdinal,
      }
      await this.sidecar.append(sessionId as never, { kind: 'binding', data: next })
      return next
    }
    const head = Math.max((session?.seq ?? 0) - 1, current.binding.dshCommittedSeq)
    const next: AcpBindingData = {
      ...current.binding,
      dshCommittedSeq: Math.max(head, current.binding.dshCommittedSeq),
      committedPromptOrdinal: (current.binding.committedPromptOrdinal ?? 0) + 1,
    }
    await this.sidecar.append(sessionId as never, { kind: 'binding', data: next })
    return next
  }

  private async readBindingSettlementTarget(sessionId: string): Promise<BindingSettlementTarget | undefined> {
    const current = await this.sidecar?.readLatestBinding(sessionId as never)
    if (current?.status !== 'ok') return undefined
    const binding = current.binding
    const basePromptOrdinal = binding.committedPromptOrdinal ?? 0
    return {
      profileId: binding.profileId,
      agentSessionId: binding.agentSessionId,
      generation: binding.generation,
      bindingEpoch: binding.bindingEpoch ?? binding.generation,
      basePromptOrdinal,
      targetPromptOrdinal: basePromptOrdinal + 1,
      baseDshCommittedSeq: binding.dshCommittedSeq,
    }
  }

  private localSettlementSink(): AcpLocalSettlementSink {
    return {
      commitDirectoryFork: async (sessionId, parent, replacement, model) => {
        if (this.sidecar === undefined) throw new Error('ACP sidecar is unavailable for directory fork persistence')
        try {
          await this.sidecar.commitDirectoryFork(sessionId as never, parent, replacement, model)
        } catch (error) {
          // An acknowledged local write can fail on its return path. Accept only the
          // complete child generation and its matching healthy record; a parent intent is still pending.
          const current = await this.sidecar.readLatestBinding(sessionId as never)
          const recovery = await this.sidecar.readRecoveryState(sessionId as never)
          if (
            current?.status !== 'ok' ||
            !isDeepStrictEqual({ ...current.binding, time: 0 }, { ...replacement, time: 0 }) ||
            recovery?.kind !== 'healthy' ||
            recovery.provider !== replacement.provider ||
            recovery.acpSessionId !== replacement.agentSessionId ||
            recovery.generation !== replacement.generation
          )
            throw error
        }
        this.sessionControls.advanceBinding(sessionId, parent, replacement)
      },
      settleDispatch: (sessionId, key) => this.ledger.settle(sessionId, key),
      clearUndispatchedDispatch: async (sessionId, key) => {
        if (this.sidecar === undefined) throw new Error('ACP sidecar is unavailable for undispatched input settlement')
        try {
          await this.sidecar.clearDispatch(sessionId as never, key)
        } catch (error) {
          if ((await this.ledger.read(sessionId, key)) !== undefined) throw error
        }
        if ((await this.ledger.read(sessionId, key)) !== undefined)
          throw new Error('ACP undispatched input guard was not cleared')
      },
      readDispatch: (sessionId, key) => this.ledger.read(sessionId, key),
      writeRuntimeSnapshot: async (sessionId, snapshot) => {
        if (this.sidecar === undefined) throw new Error('ACP sidecar is unavailable for terminal snapshot persistence')
        await this.sidecar.writeOptionSnapshot(sessionId as never, snapshot)
      },
      refreshBindingHead: (sessionId, session, target) => this.refreshBindingHead(sessionId, session, target),
    }
  }

  private sessionOperationLifetime(
    sessionId: string,
    owner: object | undefined,
    requestSignal?: AbortSignal,
  ): { readonly signal: AbortSignal; readonly dispose: () => void } {
    const controller = new AbortController()
    let waiters = this.sessionOperationControllers.get(sessionId)
    if (waiters === undefined) this.sessionOperationControllers.set(sessionId, (waiters = new Set()))
    const entry = { owner, controller }
    waiters.add(entry)
    const signal = AbortSignal.any([
      this.settlementCloseController.signal,
      controller.signal,
      ...(requestSignal ? [requestSignal] : []),
    ])
    return {
      signal,
      dispose: () => {
        waiters.delete(entry)
        if (waiters.size === 0 && this.sessionOperationControllers.get(sessionId) === waiters)
          this.sessionOperationControllers.delete(sessionId)
      },
    }
  }

  /** Explicitly discard only ACP-side continuity; DSH history is untouched. */
  rebindBlank(sessionId: string): Promise<void> {
    return this.runRecoveryOperation(sessionId, (assertCurrent) => this.rebindBlankCurrent(sessionId, assertCurrent))
  }

  private async runRecoveryOperation(
    sessionId: string,
    operation: (assertCurrent: () => void) => Promise<void>,
  ): Promise<void> {
    const session = this.sessionOf(sessionId)
    const owner = session?.identity ?? session
    const completion = Promise.withResolvers<void>()
    const pending = { sessionId, owner, completion: completion.promise, retired: false }
    const assertCurrent = (): void => {
      const current = this.sessionOf(sessionId)
      if (
        this.closing !== undefined ||
        pending.retired ||
        (owner !== undefined && this.retiringRecoveryOwners.has(owner)) ||
        (current?.identity ?? current) !== owner
      )
        throw LlmError.fromFailure({
          message: 'ACP recovery stopped because its session or adapter was closed or replaced.',
          code: 'ACP_RECOVERY_REQUIRED',
        })
    }
    assertCurrent()
    this.pendingRecoveries.add(pending)
    try {
      if (this.continuity.settlements.status(sessionId) !== undefined)
        throw LlmError.fromFailure({
          code: 'ACP_LOCAL_SETTLEMENT_FAILED',
          message: 'Wait for the confirmed ACP result to finish saving before choosing recovery.',
        })
      await this.sessionControls.waitForSessionControlWrite(sessionId)
      assertCurrent()
      await operation(assertCurrent)
    } finally {
      this.pendingRecoveries.delete(pending)
      completion.resolve()
    }
  }

  private async rebindBlankCurrent(sessionId: string, assertCurrent: () => void): Promise<void> {
    const launch = this.launchRestores.get(sessionId)
    if (launch) {
      launch.controller.abort(new DOMException('Original session was explicitly abandoned', 'AbortError'))
      await Promise.allSettled([launch.completion])
      assertCurrent()
    }
    this.assertNoQuarantinedHostCalls(sessionId, true)
    if (this.sidecar === undefined)
      throw LlmError.fromFailure({
        message: 'ACP sidecar is unavailable; the blank rebind cannot be made durable',
        code: 'ACP_BINDING_UNAVAILABLE',
      })
    const binding = await this.sidecar.readLatestBinding(sessionId as never)
    assertCurrent()
    const nextGeneration = binding?.status === 'ok' ? binding.binding.generation + 1 : 1
    this.nextGenerations.set(sessionId, nextGeneration)
    await this.closeSessionRuntime(sessionId)
    assertCurrent()
    this.assertNoQuarantinedHostCalls(sessionId, true)
    // Explicitly abandoning the old Agent context also resolves any
    // dispatch-uncertain guard; no remote prompt is retried automatically.
    const healthyState: AcpRecoveryState = {
      dshSessionId: sessionId as never,
      kind: 'healthy',
      ...(binding?.status === 'ok'
        ? { provider: binding.binding.provider, acpSessionId: binding.binding.agentSessionId }
        : {}),
      generation: nextGeneration,
      lastUserAction: 'rebind-blank',
      updatedAt: Date.now(),
    }
    try {
      await this.sidecar.writeRecoveryState(healthyState, { clearDispatch: true })
      assertCurrent()
    } catch (error) {
      assertCurrent()
      this.rememberRecoveryFallback({
        ...healthyState,
        kind: 'outcome-unknown',
        cause: 'load-failed',
        detail: 'Blank rebind did not complete durably; the previous ACP outcome still requires recovery.',
        updatedAt: Date.now(),
      })
      throw LlmError.fromFailure(
        { message: 'ACP blank rebind could not be completed durably', code: 'ACP_RECOVERY_STATE_UNAVAILABLE' },
        {
          cause: error,
        },
      )
    }
    this.continuity.executionOwners.clear(sessionId)
    this.continuity.executionOwners.clearRecoveryFallback(sessionId)
    this.inMemoryRecoveryRequired.delete(sessionId)
    this.inMemoryRecoveryStates.delete(sessionId)
  }

  /** Restore once on the process that will serve the next turn. Keep it private until binding CAS succeeds. */
  private async recoverEditedLaunch(
    sessionId: string,
    binding: AcpBindingData,
    profile: AcpStubAgentConfig,
    options: {
      readonly signal?: AbortSignal
      readonly assertCurrent?: () => void
      readonly disconnectedDispatchKey?: string
      readonly allowHistoryContinuation?: boolean
    } = {},
  ): Promise<LaunchRestoreResult> {
    const session = this.sessionOf(sessionId)
    const owner = session?.identity ?? session
    const store = this.sidecar
    const fingerprint = await this.launchFingerprint(profile)
    const generation = profileLaunchIdentityHash(this.profileId, profile)
    const targetKey = `${sessionId}:${generation}`
    const bindingKey = modeIntentBindingKey(binding)
    if (!session || !owner || !store || !this.subprocess.ok)
      throw launchRestoreUnavailable('The original ACP session, profile or subprocess host is unavailable.')
    const state = await store.readRecoveryState(sessionId as never)
    if (
      !permitsLaunchVerification(state, sessionId, binding, options.disconnectedDispatchKey) ||
      (!options.disconnectedDispatchKey && (await store.hasUncertainDispatch(sessionId as never)))
    )
      throw LlmError.fromFailure({
        message: state?.detail ?? 'The previous ACP operation requires recovery.',
        code: 'ACP_RECOVERY_REQUIRED',
      })
    if (
      binding.profileId !== this.profileId ||
      binding.provider !== `acp-${this.profileId}` ||
      this.canonicalCwd(session.workingDirectory) !== binding.canonicalCwd ||
      (binding.workspaceId !== undefined && binding.workspaceId !== session.transferLocation?.workspaceId) ||
      !acpSessionLaunchCanContinue(binding.launchFingerprint, fingerprint)
    )
      return await this.blockRecovery(
        sessionId,
        {
          kind: 'reconciliation-required',
          cause: 'profile-changed',
          detail: 'The original ACP session belongs to a different working directory, profile or execution target.',
        },
        binding,
      )

    options.signal?.throwIfAborted()
    options.assertCurrent?.()
    const live = this.runtimes.get(targetKey)
    const restored = live && this.runtimeBindings.get(live)
    if (
      live &&
      restored &&
      this.runtimeOwners.get(live) === owner &&
      this.replacedBindingKeys.get(live) === bindingKey &&
      live.acpSessionId === binding.agentSessionId &&
      acpLaunchFingerprintsCompatible(restored.launchFingerprint, fingerprint)
    ) {
      const latest = await store.readLatestBinding(sessionId as never)
      const currentSession = this.sessionOf(sessionId)
      const currentConfig = this.readConfig()
      options.signal?.throwIfAborted()
      options.assertCurrent?.()
      if (
        latest?.status === 'ok' &&
        modeIntentBindingKey(latest.binding) === modeIntentBindingKey(restored) &&
        this.runtimes.get(targetKey) === live &&
        (currentSession?.identity ?? currentSession) === owner &&
        currentConfig &&
        acpLaunchFingerprintsCompatible(fingerprint, this.launchFingerprint(currentConfig))
      )
        return { kind: 'restored', binding: latest.binding }
      throw launchRestoreUnavailable('The restored ACP session changed before this request could use it.')
    }
    const pending = this.launchRestores.get(sessionId)
    if (pending) {
      if (pending.owner !== owner || pending.bindingKey !== bindingKey || pending.targetKey !== targetKey)
        throw launchRestoreUnavailable('The ACP session or its launch settings changed during recovery.')
      if (options.allowHistoryContinuation) pending.allowHistoryContinuation = true
      const result = await (options.signal ? awaitWithSignal(pending.completion, options.signal) : pending.completion)
      options.assertCurrent?.()
      return result
    }

    const completion = Promise.withResolvers<LaunchRestoreResult>()
    const controller = new AbortController()
    const operation = {
      owner,
      bindingKey,
      targetKey,
      completion: completion.promise,
      controller,
      allowHistoryContinuation: options.allowHistoryContinuation === true,
    }
    this.launchRestores.set(sessionId, operation)
    const lifetime = this.sessionOperationLifetime(
      sessionId,
      owner,
      options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal,
    )
    const assertCurrent = () => {
      lifetime.signal.throwIfAborted()
      options.assertCurrent?.()
      const live = this.sessionOf(sessionId)
      const config = this.readConfig()
      if (
        (live?.identity ?? live) !== owner ||
        this.closing ||
        this.retiringRecoveryOwners.has(owner) ||
        this.canonicalCwd(live?.workingDirectory) !== binding.canonicalCwd ||
        (binding.workspaceId !== undefined && binding.workspaceId !== live?.transferLocation?.workspaceId) ||
        !config ||
        !acpLaunchFingerprintsCompatible(fingerprint, this.launchFingerprint(config)) ||
        this.launchRestores.get(sessionId) !== operation ||
        this.recoveryStateFallback(sessionId) ||
        this.continuity.settlements.status(sessionId)
      )
        throw launchRestoreUnavailable('The ACP session or its launch settings changed during recovery.')
      this.assertNoQuarantinedHostCalls(sessionId)
    }
    const restore = async (): Promise<LaunchRestoreResult> => {
      assertCurrent()
      const latest = await store.readLatestBinding(sessionId as never)
      assertCurrent()
      if (latest?.status !== 'ok' || modeIntentBindingKey(latest.binding) !== bindingKey)
        throw launchRestoreUnavailable('The saved ACP binding changed before recovery.')
      const requireKnownHost = () => {
        if (this.executionHost() !== 'local' || !this.matchesExecutionHost(binding))
          throw launchRestoreUnavailable('The execution host for this changed ACP launch cannot be verified.')
      }
      for (const [key, prior] of this.runtimes) {
        if (!key.startsWith(sessionId + ':')) continue
        if (
          this.runtimeOwners.get(prior) !== owner ||
          (prior.acpSessionId && prior.acpSessionId !== binding.agentSessionId)
        )
          throw launchRestoreUnavailable('The previous ACP process belongs to a different session.')
        await this.preservePendingAgentTurnFailure(key, prior)
        assertCurrent()
        assertIdleForLaunchReplacement(prior)
        requireKnownHost()
        if (!prior.closeForReplacement)
          throw launchRestoreUnavailable('The previous ACP process cannot confirm its exit.')
        await prior.closeForReplacement()
        if (this.runtimes.get(key) === prior) this.runtimes.delete(key)
        assertCurrent()
      }
      requireKnownHost()
      const runtime = this.createRuntime(sessionId, profile, binding.canonicalCwd)
      let retained = false
      try {
        if (!runtime.restoreForLaunchEdit || !runtime.commitLaunchRestore)
          throw launchRestoreUnavailable(
            'The runtime cannot restore an edited launch with host capabilities suspended.',
          )
        let method: 'resumed' | 'loaded'
        try {
          method = await runtime.restoreForLaunchEdit(binding, lifetime.signal, assertCurrent)
        } catch (error) {
          assertCurrent()
          const sender = this.handoffs.get(sessionId)
          if (
            error instanceof AcpRestoreUnsupportedError &&
            operation.allowHistoryContinuation &&
            sender?.generation?.id === generation &&
            !sender.options.signal?.aborted &&
            !options.disconnectedDispatchKey
          ) {
            this.runtimes.set(targetKey, runtime)
            this.runtimeOwners.set(runtime, owner)
            retained = true
            return { kind: 'unsupported', binding }
          }
          const recovery = classifyRestoreFailure(error, binding.agentSessionId)
          // A passive/manual attempt on an Agent without cold restore must leave a healthy
          // binding available for the next newly admitted input's history continuation.
          if (error instanceof AcpRestoreUnsupportedError) throw launchRestoreUnavailable(error.message)
          return await this.blockRecovery(
            sessionId,
            {
              kind: recovery.kind,
              cause: recovery.cause,
              detail: redactSecretText(String(error)).slice(0, 1024),
              ...(options.disconnectedDispatchKey && {
                disconnectedDispatchKey: options.disconnectedDispatchKey,
                ...(state?.imDisconnect && { imDisconnect: state.imDisconnect }),
              }),
            },
            binding,
            recovery.code,
            retryableRestoreMessage(error, hostLocale(this.hostRoot), sender !== undefined),
          )
        }
        assertCurrent()
        if (runtime.acpSessionId !== binding.agentSessionId)
          throw launchRestoreUnavailable('The Agent did not restore the original session ID.')
        const model = acpModelConfigOption(runtime.configOptions)
        const replacement = await store.commitVerifiedLaunch(
          sessionId as never,
          binding,
          fingerprint,
          model && { id: model.id, value: model.currentValue },
          method,
          options.disconnectedDispatchKey,
        )
        assertCurrent()
        runtime.commitLaunchRestore()
        this.runtimes.set(targetKey, runtime)
        this.runtimeOwners.set(runtime, owner)
        this.runtimeBindings.set(runtime, replacement)
        this.replacedBindingKeys.set(runtime, bindingKey)
        retained = true
        await this.persistRuntimeSnapshot(sessionId, runtime)
        return { kind: 'restored', binding: replacement }
      } finally {
        if (!retained) await runtime.close()
      }
    }
    void restore().then(completion.resolve, completion.reject)
    try {
      return await completion.promise
    } finally {
      lifetime.dispose()
      this.launchRestores.delete(sessionId)
    }
  }

  /** Allow a user-selected retry to reuse the original durable ACP binding. */
  async retryOriginal(sessionId: string): Promise<void> {
    const active = this.launchRestores.get(sessionId)
    const profile = this.readConfig()
    const session = this.sessionOf(sessionId)
    if (active) {
      if (
        active.owner !== (session?.identity ?? session) ||
        !profile ||
        active.targetKey !== `${sessionId}:${profileLaunchIdentityHash(this.profileId, profile)}`
      )
        throw launchRestoreUnavailable('The ACP session or its launch settings changed during recovery.')
      if ((await active.completion).kind !== 'restored')
        throw launchRestoreUnavailable('The Agent does not support native session recovery.')
      return
    }
    return this.runRecoveryOperation(sessionId, (assertCurrent) => this.retryOriginalCurrent(sessionId, assertCurrent))
  }

  private async retryOriginalCurrent(sessionId: string, assertCurrent: () => void): Promise<void> {
    this.assertNoQuarantinedHostCalls(sessionId, true)
    if (this.sidecar === undefined)
      throw LlmError.fromFailure({
        message: 'ACP sidecar is unavailable; the original binding cannot be restored',
        code: 'ACP_BINDING_UNAVAILABLE',
      })
    const bindingResult = await this.sidecar.readLatestBinding(sessionId as never)
    assertCurrent()
    if (bindingResult?.status !== 'ok')
      throw LlmError.fromFailure({
        message: 'The original ACP binding is unavailable',
        code: 'ACP_BINDING_UNAVAILABLE',
      })
    const binding = bindingResult.binding
    const profile = snapshotProfile(this.readConfig())
    const session = this.sessionOf(sessionId)
    if (profile === undefined || session === undefined)
      throw LlmError.fromFailure({
        message: 'The original ACP profile or DSH session is unavailable',
        code: 'ACP_RECONCILIATION_REQUIRED',
      })
    const cwd = this.canonicalCwd(session.workingDirectory)
    const fingerprint = await this.launchFingerprint(profile)
    assertCurrent()
    if (!this.matchesExecutionHost(binding))
      throw launchRestoreUnavailable('The saved ACP session belongs to a different execution host.')
    if (binding.workspaceId !== undefined && binding.workspaceId !== session.transferLocation?.workspaceId)
      throw launchRestoreUnavailable('The saved ACP session belongs to a different workspace.')
    const priorRecovery = await this.sidecar.readRecoveryState(sessionId as never)
    assertCurrent()
    if (priorRecovery?.lastUserAction === 'rebind-blank')
      throw launchRestoreUnavailable('The user has already selected a blank Agent binding.')
    if (binding.canonicalCwd === cwd && !acpLaunchFingerprintsCompatible(binding.launchFingerprint, fingerprint)) {
      if (
        this.handoffs.has(sessionId) &&
        !this.launchRestores.has(sessionId) &&
        this.handoffs.get(sessionId)?.generation?.id !== profileLaunchIdentityHash(this.profileId, profile)
      )
        throw LlmError.fromFailure({ message: 'An ACP request is still active.', code: 'ACP_RECOVERY_REQUIRED' })
      const result = await this.recoverEditedLaunch(sessionId, binding, profile, {
        assertCurrent,
        ...(hasReconnectableDispatch(priorRecovery) && {
          disconnectedDispatchKey: priorRecovery.disconnectedDispatchKey,
        }),
      })
      if (result.kind === 'restored') return
      throw launchRestoreUnavailable('The Agent does not support native session recovery.')
    }
    if (binding.canonicalCwd !== cwd || !acpLaunchFingerprintsCompatible(binding.launchFingerprint, fingerprint)) {
      throw LlmError.fromFailure({
        message: 'The original ACP profile and working directory must be restored before retry',
        code: 'ACP_RECONCILIATION_REQUIRED',
      })
    }
    const retired = retiredAgentReason(this.profileId, profile)
    if (retired !== undefined) throw LlmError.fromFailure({ message: retired, code: 'ACP_AGENT_RETIRED' })
    if (!this.subprocess.ok) throw LlmError.fromFailure({ message: this.subprocess.message, code: 'ACP_SPAWN_FAILURE' })
    // Retry only replaces runtimes owned by this DSH session. Other DSH
    // sessions must keep their live Agent processes untouched.
    const pendingKey = await this.sidecar.readUncertainDispatchKey(sessionId as never)
    assertCurrent()
    await this.closeSessionRuntime(sessionId)
    assertCurrent()
    this.assertNoQuarantinedHostCalls(sessionId, true)
    const generation: ProfileGeneration = {
      id: profileLaunchIdentityHash(this.profileId, profile),
      config: profile,
      probe: this.probeFactory(profile),
    }
    const runtimeKey = `${sessionId}:${generation.id}`
    const runtime = this.createRuntime(sessionId, profile, cwd)
    this.runtimes.set(runtimeKey, runtime)
    this.runtimeOwners.set(runtime, session.identity ?? session)
    let verifiedOriginal = false
    try {
      if (typeof runtime.restore !== 'function') throw new Error('ACP runtime cannot restore the original session')
      const method = await runtime.restore(binding)
      assertCurrent()
      if (this.runtimes.get(runtimeKey) !== runtime) throw new Error('ACP session was disposed during recovery')
      if (runtime.acpSessionId !== binding.agentSessionId)
        throw new Error('The Agent did not restore the original session ID')
      verifiedOriginal = true
      await this.sidecar.commitOriginalReconnect(sessionId as never, binding, priorRecovery, pendingKey, method)
      assertCurrent()
      await this.persistRuntimeSnapshot(sessionId, runtime)
      assertCurrent()
      this.continuity.executionOwners.clear(sessionId)
      this.continuity.executionOwners.clearRecoveryFallback(sessionId)
      this.inMemoryRecoveryRequired.delete(sessionId)
      this.inMemoryRecoveryStates.delete(sessionId)
    } catch (error: unknown) {
      await this.releaseRuntime(runtimeKey, runtime)
      // A retired recovery has no authority to overwrite its replacement's
      // durable state, even when the old restore finishes with an error.
      assertCurrent()
      const detail = `ACP retry failed: ${error instanceof Error ? error.message : String(error)}`
      if (verifiedOriginal) throw LlmError.fromFailure({ message: detail, code: 'ACP_RECOVERY_REQUIRED' })
      const recovery = classifyRestoreFailure(error, binding.agentSessionId)
      const previous = retryableRestoreReason(error)
        ? await this.sidecar.readRecoveryState(sessionId as never)
        : undefined
      assertCurrent()
      const recoveryFailure: AcpRecoveryState = {
        dshSessionId: sessionId as never,
        kind: recovery.kind,
        cause: recovery.cause,
        detail,
        provider: binding.provider,
        acpSessionId: binding.agentSessionId,
        generation: binding.generation,
        ...(hasReconnectableDispatch(previous) &&
          previous.provider === binding.provider &&
          previous.generation === binding.generation &&
          previous.acpSessionId === binding.agentSessionId && {
            disconnectedDispatchKey: previous.disconnectedDispatchKey,
            ...(previous.imDisconnect && { imDisconnect: previous.imDisconnect }),
          }),
        updatedAt: Date.now(),
      }
      try {
        await this.sidecar.writeRecoveryState(recoveryFailure)
        assertCurrent()
      } catch {
        assertCurrent()
        this.rememberRecoveryFallback(recoveryFailure)
      }
      throw LlmError.fromFailure({
        message: retryableRestoreMessage(error, hostLocale(this.hostRoot), false) ?? detail,
        code: recovery.kind === 'session-lost' ? recovery.code : 'ACP_RETRY_FAILED',
      })
    }
  }

  private startExternalProjection(operation: () => Promise<void>): void {
    if (this.projectionAdmissionClosed) return
    const completion = Promise.withResolvers<void>()
    this.pendingExternalProjections.add(completion.promise)
    const release = () => {
      this.pendingExternalProjections.delete(completion.promise)
    }
    void completion.promise.then(release, (error) => {
      release()
      try {
        this.log?.(`ACP external subagent projection did not finish: ${String(error)}`)
      } catch {
        /* reporting cannot outlive or reject the owned projection task */
      }
    })
    try {
      void operation().then(completion.resolve, completion.reject)
    } catch (error) {
      completion.reject(error)
    }
  }

  configureApprovalReview(
    enabled: boolean,
    devinModel: string,
    destination?: ReviewDestination,
    highRiskAction: ReviewHighRiskAction = 'ask',
  ): boolean {
    const changed = this.reviewRequested !== enabled
    this.reviewRequested = enabled
    const profile = this.readConfig()
    if (this.closing || !this.subprocess.ok) return changed
    const source = enabled && profile && approvalReviewAgent(this.profileId, profile)
    const model =
      source && destination
        ? destination.model
        : source === 'devin'
          ? devinModel
          : source === 'opencode'
            ? (profile?.openCodeReviewModel ?? '')
            : undefined
    if (model !== undefined)
      this.approvalReview ??= ApprovalReviewScope.forProfile(this.profileId, this.subprocess.seam, (message) =>
        this.log?.(message),
      )
    if (!this.approvalReview?.configure(profile, model, destination, highRiskAction) && !changed) return false
    this.reviewActivity.reset()
    return true
  }

  close(): Promise<void> {
    if (this.closing !== undefined) return this.closing
    const completion = Promise.withResolvers<void>()
    this.closing = completion.promise
    void this.closeOwnedResources().then(completion.resolve, completion.reject)
    return this.closing
  }

  private async closeOwnedResources(): Promise<void> {
    const failures: unknown[] = []
    this.projectionAdmissionClosed = true
    this.settlementCloseController.abort(new DOMException('Adapter closed', 'AbortError'))
    const reviewsClosed = this.approvalReview?.close()
    this.sessionOperationControllers.clear()
    const retireSettlement = this.settlementOwnerDisposer
    this.settlementOwnerDisposer = undefined
    const handoffs = [...this.handoffs.entries()]
    for (const [key, owner] of handoffs) {
      this.detachHandoffOwner(key, owner)
      try {
        owner.stream.cancel?.()
      } catch {
        /* continue retiring the remaining owners */
      }
    }
    this.handoffs.clear()
    this.inMemoryRecoveryRequired.clear()
    await this.sessionControls.close()
    this.admittedToolSchemas.clear()
    this.admittedToolSchemaOwners.clear()
    const keys = [...this.runtimes.keys()]
    const runtimes = [...this.runtimes.entries()]
    this.runtimes.clear()
    for (const key of keys) {
      try {
        this.controlsChanged?.(key.slice(0, key.lastIndexOf(':')))
      } catch (error) {
        failures.push(error)
      }
    }
    const recordFailures = (results: PromiseSettledResult<void>[]): void => {
      for (const result of results) if (result.status === 'rejected') failures.push(result.reason)
    }
    recordFailures(
      await Promise.allSettled(
        runtimes.map(async ([key, runtime]) => {
          try {
            await this.preservePendingAgentTurnFailure(key, runtime, true)
          } finally {
            this.continuity.executionOwners.retain(key.slice(0, key.lastIndexOf(':')), runtime)
            try {
              await runtime.close()
            } finally {
              // Bounded transport teardown is not completion of accepted Host
              // tools. Keep this profile's sink and writer until those finish.
              await runtime.waitForHostCallsSettled?.()
              this.continuity.executionOwners.retain(key.slice(0, key.lastIndexOf(':')), runtime)
            }
          }
        }),
      ),
    )
    while (this.pendingTerminalResponses.size > 0)
      recordFailures(await Promise.allSettled([...this.pendingTerminalResponses]))
    await Promise.allSettled([...this.launchRestores.values()].map((operation) => operation.completion))
    while (this.pendingRecoveries.size > 0)
      await Promise.all([...this.pendingRecoveries].map((operation) => operation.completion))
    recordFailures(
      await Promise.allSettled(
        handoffs
          .map(([, owner]) => owner)
          .filter((owner) => owner.stream.suspended)
          .map((owner) => owner.stream.drain()),
      ),
    )
    while (this.pendingExternalProjections.size > 0) await Promise.allSettled([...this.pendingExternalProjections])
    try {
      await this.continuity.settlements.settleProfile(this.profileId, this)
    } catch (error) {
      failures.push(error)
    } finally {
      if (retireSettlement !== undefined) recordFailures(await Promise.allSettled([retireSettlement()]))
    }
    if (this.ownsContinuity) recordFailures(await Promise.allSettled([this.continuity.close()]))
    if (reviewsClosed) recordFailures(await Promise.allSettled([reviewsClosed]))
    if (failures.length > 0) throw new AggregateError(failures, 'ACP profile cleanup failed')
  }

  private async releaseRuntime(key: string, runtime: AcpProfileRuntime): Promise<void> {
    // An old asynchronous failure must not evict a replacement with the same key.
    if (this.runtimes.get(key) !== runtime) return
    await this.preservePendingAgentTurnFailure(key, runtime)
    if (this.runtimes.get(key) !== runtime) return
    this.continuity.executionOwners.retain(key.slice(0, key.lastIndexOf(':')), runtime)
    this.runtimes.delete(key)
    const sessionId = key.slice(0, key.lastIndexOf(':'))
    if (!this.runtimeForSession(sessionId)) this.reviewActivity.forget(sessionId)
    this.controlsChanged?.(sessionId)
    await runtime.close().catch(() => undefined)
  }

  /** Preserve an unconsumed failure before retiring its only in-memory owner. */
  private async preservePendingAgentTurnFailure(
    key: string,
    runtime: AcpProfileRuntime,
    retiring = false,
  ): Promise<void> {
    const sessionId = key.slice(0, key.lastIndexOf(':'))
    const pending = runtime.pendingAgentTurnFailure
    const expected = this.runtimeBindings.get(runtime)
    if (pending === undefined || expected === undefined || expected.agentSessionId !== pending.acpSessionId) return
    const owner = this.runtimeOwners.get(runtime)
    const stillOwned = (): boolean => {
      const current = this.runtimes.get(key)
      if (retiring) {
        // close() captured this tuple before clearing admission. A replacement
        // runtime in the same adapter revokes that retirement authorization.
        if (current !== undefined || [...this.runtimes.keys()].some((entry) => entry.startsWith(`${sessionId}:`)))
          return false
      } else if (current !== runtime) return false
      const currentSession = this.sessionOf(sessionId)
      return (
        this.runtimeOwners.get(runtime) === owner &&
        this.runtimeBindings.get(runtime) === expected &&
        runtime.pendingAgentTurnFailure === pending &&
        (owner === undefined || currentSession === undefined || owner === (currentSession.identity ?? currentSession))
      )
    }
    if (!stillOwned()) return
    const matches = (binding: AcpBindingData): boolean =>
      binding.profileId === expected.profileId &&
      binding.provider === expected.provider &&
      binding.agentSessionId === expected.agentSessionId &&
      binding.generation === expected.generation &&
      (binding.bindingEpoch ?? binding.generation) === (expected.bindingEpoch ?? expected.generation)
    const recovery: AcpRecoveryState = {
      dshSessionId: sessionId,
      kind: 'outcome-unknown',
      cause: 'load-failed',
      detail: pending.error.message,
      provider: expected.provider,
      acpSessionId: pending.acpSessionId,
      generation: expected.generation,
      updatedAt: Date.now(),
    }
    try {
      if (this.sidecar === undefined) throw new Error('ACP sidecar unavailable')
      const binding = await this.sidecar.readLatestBinding(sessionId as never)
      if (!stillOwned() || binding?.status !== 'ok' || !matches(binding.binding)) return
      const existing = await this.sidecar.readRecoveryState(sessionId as never)
      // Normal failure settlement or another validated recovery gate already
      // owns this session. Retiring a runtime must never overwrite that state.
      if (existing !== undefined && existing.kind !== 'healthy') return
      if (
        existing !== undefined &&
        ((existing.provider !== undefined && existing.provider !== expected.provider) ||
          (existing.acpSessionId !== undefined && existing.acpSessionId !== expected.agentSessionId) ||
          (existing.generation !== undefined && existing.generation !== expected.generation))
      )
        return
      // A read may have yielded while a different binding epoch was published.
      // Verify again immediately before the synchronous durable write boundary.
      const latest = await this.sidecar.readLatestBinding(sessionId as never)
      if (!stillOwned() || latest?.status !== 'ok' || !matches(latest.binding)) return
      await this.sidecar.writeRecoveryState(recovery)
    } catch {
      if (stillOwned()) this.rememberRecoveryFallback(recovery)
    }
  }

  private assertNoQuarantinedHostCalls(sessionId: string, recoveryAction = false): void {
    try {
      this.continuity.executionOwners.assertQuiescent(sessionId, recoveryAction)
    } catch (error) {
      throw LlmError.fromFailure(
        {
          message: 'ACP Host tool execution is still active; wait for it to settle before recovery',
          code: 'ACP_RECOVERY_REQUIRED',
        },
        { cause: error },
      )
    }
  }

  private rememberRecoveryFallback(state: AcpRecoveryState): void {
    this.inMemoryRecoveryRequired.set(state.dshSessionId, state.updatedAt)
    this.inMemoryRecoveryStates.set(state.dshSessionId, state)
    this.continuity.executionOwners.setRecoveryFallback(state)
    try {
      this.controlsChanged?.(state.dshSessionId)
    } catch {
      /* the local gate remains authoritative if a UI subscriber fails */
    }
  }

  /** Release only the disposed host session's runtimes; keep its durable history. */
  async disposeSession(session: { readonly id: string; readonly identity?: object }): Promise<void> {
    const owner = session.identity ?? session
    this.retiringRecoveryOwners.set(owner, (this.retiringRecoveryOwners.get(owner) ?? 0) + 1)
    try {
      await this.disposeSessionResources(session, owner)
    } finally {
      const remaining = this.retiringRecoveryOwners.get(owner)! - 1
      if (remaining === 0) this.retiringRecoveryOwners.delete(owner)
      else this.retiringRecoveryOwners.set(owner, remaining)
    }
  }

  private async disposeSessionResources(
    session: { readonly id: string; readonly identity?: object },
    owner: object,
  ): Promise<void> {
    const recoveries = [...this.pendingRecoveries].filter(
      (operation) => operation.sessionId === session.id && operation.owner === owner,
    )
    for (const operation of recoveries) operation.retired = true
    const waiters = this.sessionOperationControllers.get(session.id)
    if (waiters !== undefined) {
      for (const waiter of [...waiters]) {
        if (waiter.owner === owner) {
          waiter.controller.abort(new DOMException('Session disposed', 'AbortError'))
          waiters.delete(waiter)
        }
      }
      if (waiters.size === 0) this.sessionOperationControllers.delete(session.id)
    }
    const releaseControls = await this.sessionControls.retireSession(session.id, owner)
    try {
      await this.closeSessionRuntime(session.id, owner)
      const launch = this.launchRestores.get(session.id)
      if (launch?.owner === owner) await Promise.allSettled([launch.completion])
      await Promise.all(recoveries.map((operation) => operation.completion))
      if (this.admittedToolSchemaOwners.get(session.id) === owner) {
        this.admittedToolSchemaOwners.delete(session.id)
        this.admittedToolSchemas.delete(session.id)
      }
    } finally {
      releaseControls()
    }
  }

  private async closeSessionRuntime(sessionId: string, owner?: object): Promise<void> {
    const keys = [...this.runtimes.keys()].filter((key) => key.startsWith(`${sessionId}:`))
    const handoff = this.handoffs.get(sessionId)
    if (
      handoff !== undefined &&
      (owner === undefined ||
        keys.some((key) => {
          const runtime = this.runtimes.get(key)
          return runtime !== undefined && this.runtimeOwners.get(runtime) === owner
        }))
    ) {
      handoff.off?.()
      handoff.stream.cancel?.()
      this.handoffs.delete(sessionId)
      // An active consumer owns its outstanding pull, including late setup
      // failure. Only abandoned suspended segments need a replacement consumer.
      if (handoff.stream.suspended)
        void handoff.stream.drain().catch((error) => this.log?.(`ACP disposed stream cleanup: ${String(error)}`))
    }
    await Promise.all(
      keys.map(async (key) => {
        const runtime = this.runtimes.get(key)
        if (runtime === undefined || (owner !== undefined && this.runtimeOwners.get(runtime) !== owner)) return
        await this.releaseRuntime(key, runtime)
      }),
    )
    if (owner === undefined || this.admittedToolSchemaOwners.get(sessionId) === owner) {
      this.admittedToolSchemaOwners.delete(sessionId)
      this.admittedToolSchemas.delete(sessionId)
    }
  }

  /** Build one immutable native launch/capability surface for every lifecycle path. */
  private createRuntime(sessionId: string, profile: AcpStubAgentConfig, cwd: string): AcpProfileRuntime {
    const outcomes = new HostTerminalOutcomes(sessionId, this.profileId)
    const sidecar = this.sidecar
    const recordCodeBuddyReview =
      sidecar &&
      createCodeBuddyReviewRecorder(
        profile,
        (data) => sidecar.append(sessionId as never, { kind: 'permission', data }),
        this.log,
      )
    let runtime: AcpProfileRuntime | undefined
    runtime = this.runtimeFactory({
      ...this.runtimeOptionsFor(sessionId, profile, cwd, outcomes),
      onSessionUpdate: (notification): void => {
        if (
          !runtime ||
          this.runtimeForSession(sessionId) !== runtime ||
          runtime.acpSessionId !== notification.sessionId
        )
          return
        const kind = notification.update.sessionUpdate
        if (kind === 'config_option_update' || kind === 'current_mode_update' || kind === 'usage_update')
          void this.persistRuntimeSnapshot(sessionId, runtime)
        recordCodeBuddyReview?.(runtime.agentInfo?.name, notification)
      },
    })
    this.terminalOutcomes.set(runtime, outcomes)
    return runtime
  }

  private runtimeOptionsFor(
    sessionId: string,
    profile: AcpStubAgentConfig,
    cwd: string,
    terminalOutcomes: HostTerminalOutcomes,
  ): ConstructorParameters<typeof AcpSessionRuntime>[0] {
    const retired = retiredAgentReason(this.profileId, profile)
    if (retired !== undefined) throw LlmError.fromFailure({ message: retired, code: 'ACP_AGENT_RETIRED' })
    if (!this.subprocess.ok) throw LlmError.fromFailure({ message: this.subprocess.message, code: 'ACP_SPAWN_FAILURE' })
    const processSeam = this.subprocess.seam
    const runtime = effectiveRuntimeOf(this.profileId, profile)
    // ACP client-capability operations are external side effects too.  Keep
    // their bounded, secret-free summaries in the existing sidecar so the
    // audit view can distinguish "handler was never entered" from a handler
    // that entered and then failed I/O.  The callbacks intentionally swallow
    // sidecar outages: a completed file/terminal operation is still a fact,
    // and an audit partition outage must not turn it into a false ACP failure.
    const appendFileAudit =
      this.sidecar === undefined
        ? undefined
        : async (event: AcpFileSystemAuditData): Promise<void> => {
            try {
              await this.sidecar!.append(sessionId as never, { kind: 'filesystem', data: event })
            } catch {
              /* best effort after external I/O */
            }
          }
    const appendTerminalAudit = async (event: AcpTerminalAuditData): Promise<void> => {
      try {
        await this.sidecar?.append(sessionId as never, { kind: 'terminal', data: event })
      } catch {
        /* best effort after external process */
      }
    }
    const handlePermission = async (
      params: acp.RequestPermissionRequest,
      signal?: AbortSignal,
      policy?: Pick<AcpNativePermissionBridgeDeps, 'onPolicyDenial' | 'syntheticApproval' | 'verifiedToolName'>,
      context?: AcpPermissionReviewContext,
    ): Promise<acp.RequestPermissionResponse> => {
      const binding = this.resolveQuestions?.(sessionId)
      if (binding === undefined) return { outcome: { outcome: 'cancelled' } }
      const audit: AcpPermissionAuditChannel | undefined =
        this.sidecar === undefined
          ? undefined
          : { append: (record) => this.sidecar!.append(sessionId as never, record) }
      const handle = (
        review: Pick<AcpNativePermissionBridgeDeps, 'riskReviewer' | 'humanReviewOnly'>,
        lifetime?: AbortSignal,
      ) =>
        createAcpNativePermissionHandler({
          ...policy,
          ...review,
          ...(binding.isUnattended && { isUnattended: binding.isUnattended }),
          ...(binding.userQuestions === undefined ? {} : { userQuestions: binding.userQuestions }),
          ...(binding.permissionQuestions === undefined ? {} : { permissionQuestions: binding.permissionQuestions }),
          ...(binding.approval === undefined ? {} : { approval: binding.approval }),
          ...(runtime === undefined ? {} : { permissionProfile: runtime }),
          ...(runtime === 'antigravity' ? { nativeQuestionProfile: 'antigravity' as const } : {}),
          getAgent: binding.getAgent,
          ...((review.riskReviewer || review.humanReviewOnly) && context && { requestCurrent: context.current }),
          ...(binding.locale === undefined ? {} : { locale: binding.locale }),
          ...(audit === undefined ? {} : { audit }),
          log: (message) => this.log?.(message, { operation: 'permission' }),
          ...(binding.onUnavailable === undefined ? {} : { onUnavailable: binding.onUnavailable }),
        })(params, lifetime)
      if (context && signal && this.approvalReview?.enabled) {
        const models =
          runtime === 'devin'
            ? checkedReviewModels('devin', profile, this.probeSnapshot(`acp-${this.profileId}`))
            : undefined
        return this.approvalReview.handle(profile, context, binding.locale, signal, handle, models, (signal) =>
          this.reviewActivity.start(sessionId, signal),
        )
      }
      return handle({}, signal)
    }
    const diagnosticTrace = this.hostRoot?.get('acpLiveDiagnostics', false)
    return {
      profileId: this.profileId,
      diagnosticDshSessionId: sessionId,
      ...(diagnosticTrace === undefined ? {} : { diagnosticTrace }),
      onHostSettlementChanged: () => this.controlsChanged?.(sessionId),
      onPeerDisconnected: () => {
        if (!this.runtimeForSession(sessionId)?.approvalReviewConnection) this.reviewActivity.forget(sessionId)
        this.controlsChanged?.(sessionId)
      },
      ...sessionCompatibilityOptions(runtime, profile),
      ...(this.mcpKey === undefined
        ? {}
        : { mcpKey: () => this.mcpKey!(sessionId, this.admittedToolSchemas.get(sessionId)) }),
      ...(this.createMcpLease === undefined
        ? {}
        : {
            createMcpLease: (capabilities: acp.AgentCapabilities | undefined) =>
              this.createMcpLease!(sessionId, capabilities, runtime, this.admittedToolSchemas.get(sessionId)),
          }),
      ...(this.log === undefined
        ? {}
        : {
            onProcessWarn: (message: string): void => {
              this.log?.(message, {
                dshSessionId: sessionId,
                acpProvider: `acp-${this.profileId}`,
                operation: 'session-process',
                result: 'warning',
              })
            },
            onCapabilityDegraded: (message: string): void => {
              if (this.claudeDraftDegradationReported) return
              this.claudeDraftDegradationReported = true
              this.log?.(message)
            },
          }),
      config: profile,
      subprocess: processSeam,
      ...(this.hostRoot !== undefined &&
      this.sidecar !== undefined &&
      isAgyPreToolUseCandidate([profile.command, ...profile.args])
        ? agyPreToolPolicy(this.hostRoot, sessionId as never, (data) =>
            this.sidecar!.append(sessionId as never, { kind: 'permission', data }),
          )
        : {}),
      cwd,
      ...(approvalReviewAgent(this.profileId, profile) === 'opencode' && processSeam?.localExecution === true
        ? {
            verifyReviewOrigin: async () => {
              if (!this.approvalReview?.enabled) return false
              await verifyOpenCodeActorOrigin(profile, cwd)
              return true
            },
          }
        : {}),
      prepareLaunch: (config, cwd, preToolUse) => {
        const current = this.readConfig()
        const selected =
          openCodeProjectToolSelection(this.profileId, current, this.subprocess, cwd).length > 0 &&
          current !== undefined &&
          profileLaunchIdentityHash(this.profileId, current) === profileLaunchIdentityHash(this.profileId, profile)
        return prepareAgentLaunch(
          runtime,
          config as AcpStubAgentConfig,
          preToolUse === undefined
            ? undefined
            : {
                cwd,
                onPreToolUse: preToolUse,
                resolveExecutable: (command, env) => processSeam.resolveExecutable(command, env),
              },
          selected
            ? { directory: cwd, subprocess: processSeam, signal: this.settlementCloseController.signal }
            : undefined,
        )
      },
      createFileSystemHandlers: () =>
        createAcpFileSystemHandlers({
          profileId: this.profileId,
          ...(appendFileAudit === undefined ? {} : { audit: appendFileAudit }),
        }),
      createTerminalHandlers: ({ cwd: launchCwd, env }) =>
        createAcpTerminalHandlers({
          subprocess: processSeam,
          profileId: this.profileId,
          dshSessionId: sessionId,
          cwd: launchCwd,
          env,
          ...(this.terminalJobs === undefined ? {} : { startJob: this.terminalJobs(sessionId) }),
          audit: appendTerminalAudit,
          onExit: (event) => terminalOutcomes.observe(event),
        }),
      onPermissionRequest: (params, signal, onPolicyDenial, context, verifiedToolName) =>
        handlePermission(
          params,
          signal,
          {
            ...(onPolicyDenial && { onPolicyDenial }),
            ...(verifiedToolName !== undefined && { verifiedToolName }),
          },
          context,
        ),
      onPermissionCheck: async (check, request) => {
        await this.sidecar?.append(sessionId as never, {
          kind: 'permission',
          time: Date.now(),
          data: createPermissionCheckAudit(check, request.sessionId, request.toolCall.toolCallId),
        })
      },
      unattendedQuestionReason: (hostToolName) => {
        const binding = this.resolveQuestions?.(sessionId)
        if (!binding?.isUnattended?.()) return undefined
        const copy = permissionCopy(binding.locale)
        return hostToolName === undefined ? copy.unattendedQuestion : copy.unattendedPermission(hostToolName)
      },
      onQwenQuestion: async (
        params: acp.RequestPermissionRequest,
        signal?: AbortSignal,
      ): Promise<acp.RequestPermissionResponse> => {
        const binding = this.resolveQuestions?.(sessionId)
        if (binding === undefined) return { outcome: { outcome: 'cancelled' } }
        return await createQwenQuestionHandler({
          ...(binding.userQuestions === undefined ? {} : { userQuestions: binding.userQuestions }),
          getAgent: binding.getAgent,
          ...(this.log === undefined ? {} : { log: this.log }),
        })(params, signal)
      },
      ...(this.qwenTaskJobs === undefined
        ? {}
        : (() => {
            const starter = this.qwenTaskJobs(sessionId)
            return starter === undefined ? {} : { qwenTaskJobs: starter }
          })()),
      onElicitationRequest: async (params, signal, hostToolName, hostToolCall, agentTool, humanQuestionAllowed) => {
        const nativeSessionId = (params as { sessionId?: unknown }).sessionId
        const binding = this.resolveQuestions?.(sessionId)
        if (binding?.userQuestions === undefined) return { action: 'cancel' }
        return await createAcpNativeElicitationHandler({
          ...(humanQuestionAllowed && { humanQuestionAllowed }),
          ...(isOpenCodeQuestion(agentTool?.agentName, params, agentTool?.toolCall) ? { openCodeQuestion: true } : {}),
          userQuestions: binding.userQuestions,
          ...(binding.permissionQuestions === undefined ? {} : { permissionQuestions: binding.permissionQuestions }),
          getAgent: binding.getAgent,
          ...(binding.onUnavailable === undefined ? {} : { onUnavailable: binding.onUnavailable }),
          ...(binding.locale === undefined ? {} : { locale: binding.locale }),
          ...(hostToolName === undefined ? {} : { hostToolName }),
          ...(hostToolName === undefined || hostToolCall === undefined || binding.approval === undefined
            ? {}
            : {
                ...(runtime === 'codex' &&
                  typeof nativeSessionId === 'string' &&
                  binding.approval.evaluateElicitation &&
                  codexElicitationPolicyAvailable(agentTool?.agentName, params, hostToolCall) && {
                    evaluateOnce: async (agent: unknown) => {
                      const requestId = `dsh-acp-elicitation-${randomUUID()}`
                      const result = await binding.approval!.evaluateElicitation!({
                        requestId,
                        profile: 'codex',
                        agent,
                        params,
                        toolCall: hostToolCall,
                        dshTool: { name: hostToolName },
                        ...(signal && { signal }),
                      })
                      if (result === NO_EXTERNAL_POLICY) return 'not-applicable' as const
                      const { decision } = readExternalPolicyDecision(result)
                      await this.sidecar?.append(sessionId as never, {
                        kind: 'permission',
                        data: {
                          phase: 'elicitation-policy',
                          requestId,
                          agentSessionId: nativeSessionId,
                          toolCallId: hostToolCall.toolCallId,
                          toolName: hostToolName,
                          decision,
                        },
                      })
                      return decision
                    },
                  }),
                approveDelegatedOnce: async (approvalSignal?: AbortSignal): Promise<boolean> => {
                  const scope = params as { sessionId?: unknown }
                  if (typeof scope.sessionId !== 'string') return false
                  const raw = hostToolCall.rawInput as { arguments?: unknown } | undefined
                  const response = await handlePermission(
                    {
                      sessionId: scope.sessionId,
                      toolCall: {
                        ...hostToolCall,
                        name: hostToolName,
                        title: hostToolName,
                        ...(hostToolName === 'bash' ? { kind: 'execute' as const } : {}),
                        rawInput: raw?.arguments ?? hostToolCall.rawInput,
                      },
                      options: [
                        { optionId: 'once', kind: 'allow_once', name: 'Allow once' },
                        { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
                      ],
                    },
                    approvalSignal,
                    { syntheticApproval: true },
                  )
                  return response.outcome.outcome === 'selected' && response.outcome.optionId === 'once'
                },
              }),
        })(params, signal)
      },
    }
  }
}
