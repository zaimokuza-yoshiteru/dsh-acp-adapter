/** ACP profile as an ordinary DSH LLM provider route. */
/// <reference types="node" />

import { stagePlanReplay } from './identified-plans.ts'
import { turnActivities, type ApprovalFailure } from './turn-activities.ts'
import {
  ProfileStreamDispatch,
  assertConversationRequest,
  waitForBindingSettlement,
  SteeringFailure,
  abortReason,
  awaitWithSignal,
  type HandoffOwner,
} from './profile-stream-dispatch.ts'
import {
  ProfileModelCatalog,
  createNativeProfileProbe,
  convergeConfig,
  snapshotProfile,
  type ProfileGeneration,
} from './profile-models.ts'
import {
  ProfileRecovery,
  classifyRestoreFailure,
  retryableRestoreReason,
  retryableRestoreMessage,
  unsentAfterRestoreFailure,
} from './profile-recovery.ts'
import {
  profileBindingSettlement,
  terminalBindingSettlement,
  runtimeControlsSnapshot,
  directoryForkSettlementKey,
  type AcpLocalSettlementSink,
} from './profile-binding-settlement.ts'
import { profilePermissionHandlers, type AcpNativeQuestionBinding } from './profile-permissions.ts'

import { activityRawDetail } from './notification-activities.ts'
import { sameTransferLocation } from '../../contract/handoff.ts'
import { hasLocalToolHost } from '../handoff/execution-host.ts'
import { createCodeBuddyReviewRecorder } from './codebuddy-review.ts'
import { SessionControls, acpSelectValues } from './session-controls.ts'
import type { CanWriteSessionOption } from '../../remote/dependencies.ts'
import type {
  AcpAgentSessionSnapshotView as AgentSessionSnapshotView,
  AcpAgentSessionOptionWrite as AgentSessionOptionWrite,
} from '../../contract/remote.ts'

import fs from 'node:fs'
import path from 'node:path'
import type * as acp from '@agentclientprotocol/sdk/unstable'
import { RequestError } from '@agentclientprotocol/sdk/unstable'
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
import { checkedReviewModels } from './llm-stub.ts'
import type { AcpProbeCacheEntry } from './llm-stub.ts'
import type { AcpStubAgentConfig } from '../../domain/session/agent-config.ts'
import type { SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import type { AcpLogFields } from '../../domain/observability/logging.ts'
import {
  AcpForkPreDispatchError,
  antigravityPreDispatchError,
  AcpForkHistoryUnverifiedError,
  AcpPromptNotDispatchedError,
  AcpSessionRefreshAbortedError,
  AcpSessionRefreshRetryError,
  AcpRestoreUnsupportedError,
  AcpSessionRuntime,
} from '../../runtime/session/session-runtime.ts'
import type { AcpRuntimeContextUsage } from '../../runtime/session/session-runtime.ts'
import {
  acpLaunchFingerprint,
  acpLaunchFingerprintsCompatible,
  acpSessionLaunchCanContinue,
  requiresNativeWindowsRestore,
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
import { acpProbeConfigKey, effectiveRuntimeOf, retiredAgentReason } from '../../contract/agent-config.ts'
import {
  sameSwitchableAgent,
  sessionCompatibilityOptions,
  supportsAgentManagedModels,
} from '../../agents/compatibility.ts'
import { captureImDisconnect, imInputKey, isImInput, proveImContinuation } from './im-continuation.ts'
import { originalSessionSetup } from './original-session-setup.ts'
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
import { firstTurnOptionsForModel, firstTurnOptionsSchema } from '../../domain/session/first-turn-options.ts'
import {
  confirmFirstTurnOptions,
  discoveredSessionOptions,
  confirmSessionOptions,
  offersFirstTurnOption,
  preselectionUnavailable,
  updatedPreselection,
  withPreselection,
} from './first-turn-options.ts'
import {
  captureDelegatedMode,
  delegatedModeUnavailable,
  memberModeError,
  hasDelegatedModePolicy,
} from './delegated-member-mode.ts'
import { StreamHandoff } from './stream-handoff.ts'
import type { ConfirmedNamedModelSwitch, NamedModelSteps } from './named-model-compaction.ts'
import type { DispatchLedgerStore } from '../../runtime/session/dispatch-ledger.ts'
import { isAutoResumeMessage } from '../../contract/message-source.ts'
import { admitCurrentStep } from '../../domain/session/current-step-admission.ts'
import { admitAcpInput } from './session-reference-guard.ts'
import { AcpAdmissionError } from '../../domain/session/current-step-admission.ts'
import type { CurrentStepProof, SessionLike } from '../../domain/session/current-step-admission.ts'
import { type ExternalDelegationObservation } from '../../domain/subagent/external-delegation.ts'
import {
  acpCanonicalHash16,
  hasReconnectableDispatch,
  modeIntentBindingKey,
  permitsLaunchVerification,
} from '../../persistence/sidecar.ts'
import type {
  AcpBindingData,
  AcpFileSystemAuditData,
  AcpManagedModelIntent,
  AcpRecoveryState,
  AcpSidecar,
} from '../../persistence/sidecar.ts'
import type { AcpSessionForkReason, AcpTerminalAuditData } from '../../domain/policy/events.ts'
import { hostSystemPrompt } from '../../domain/session/host-system-prompt.ts'
import { AcpPromptContentError, prepareAcpPrompt, skillRouteForTools } from '../../domain/session/prompt-content.ts'
import { generatedContextBlock, type AcpPromptProjection } from '../../runtime/text-block-boundary.ts'
import { createAcpFileSystemFactory } from '../../runtime/client-capabilities/filesystem.ts'
import { beginFileSession, localFileObservations } from '../tools/file-observations.ts'
import { createAcpTerminalHandlers } from '../../runtime/client-capabilities/terminal.ts'
import { HostTerminalOutcomes } from './terminal-outcomes.ts'
import type { AcpHostToolControlOutcome } from '../../contract/tool-control-outcome.ts'
import type { AcpTerminalJobStarter } from '../../runtime/client-capabilities/terminal-job.ts'
import { permissionCopy } from '../../domain/policy/permission-copy.ts'
import type { AcpPromptOptions, AcpRuntimeBindingRef } from '../../runtime/session/session-runtime.ts'
import { verifyOpenCodeActorOrigin } from '../approval-review/opencode/review-config.ts'
import {
  approvalActor,
  approvalReviewAgent,
  supportsLocalApprovalReview,
  type ReviewHighRiskAction,
} from '../../contract/approval-review.ts'
import { SessionReviewActivity, type ApprovalReviewConnection } from '../approval-review/session-activity.ts'
import { type ReviewDestination, ApprovalReviewScope } from '../approval-review/scope.ts'
import { approvalReviewInput, type ApprovalReviewIntents } from '../subagent/approval-intent.ts'
import { acpSelectOption, normalizeAcpConfigOptionKey } from '../../contract/config-options.ts'
import {
  acpDeclaredModelRoute,
  acpModelConfigOption,
  acpModelSelection,
  isAcpAgentManagedModel,
} from '../../contract/model-selection.ts'
import { redactSecretText } from '../../contract/redaction.ts'
import { hostLocale } from './host-locale.ts'
import { acpDirectoryForkMessage } from '../../contract/fork-messages.ts'
import { forkReplayMatchesBinding, forkSourceHint, inheritedForkMessage } from './native-fork.ts'
import { AcpClientError, AcpDisconnectedError } from '../../protocol/v1/errors.ts'
import {
  checkCodexUsage,
  codexClockCopy,
  codexDenied,
  codexMissingMetadata,
  codexReviewLimit,
} from '../../contract/codex-failure.ts'
import { localizedFailure, disconnectedAfterSend } from '../../contract/turn-failure.ts'
import { codeBuddyRefusalFailure, requestFailureMessage, signInFailureHint } from '../../protocol/v1/request-error.ts'
import { isCodeBuddyConnection } from '../../agents/codebuddy.ts'
import { antigravityVerificationNotice } from '../../agents/antigravity.ts'
import { codexMetadataWarnings, codexUsageRetryClock } from '../../agents/codex.ts'
import { AcpHostContinuity, ensureHostContinuity } from './host-continuity.ts'
import { AcpHostSettlementError } from '../../runtime/session/mcp-lease.ts'
import { AcpSteeringRequestError, supportsFork } from '../../protocol/v1/connection.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'
import type { AcpHistoryForkPoint } from '../../contract/fork-point.ts'
import { isDeepStrictEqual } from 'node:util'
import { antigravityCandidate, antigravityPeer, type AntigravityIdentity } from '../../agents/antigravity.ts'
import { readAntigravityHistory } from '../../runtime/session/session-runtime.ts'
import { replayPoint } from '../../domain/session/acp-replay-payload.ts'
import { ForkGrants, requireForkState, type ForkAuthority, type PreparedFork } from './antigravity-fork-grants.ts'
import { AntigravityProofError, resolveAntigravityCut } from './antigravity-legacy-fork.ts'
import { ReplySegments } from './reply-segments.ts'
import { AcpLocalSettlementError } from './local-settlement.ts'
import type { AcpLocalSettlementStatus } from './local-settlement.ts'

export type AcpLocalSettlementViewStatus = AcpLocalSettlementStatus | 'finishing-tools'

type AcpAttachmentStore = Pick<AttachmentStore, 'readImage' | 'imageLimits'> &
  Partial<Pick<AttachmentStore, 'saveImages'>>
/** Prove the seed ends at a committed binding boundary, with an explicit position for older history. */
function isExactForkCut(
  session: SessionLike | undefined,
  parentSessionId: string,
  parentBinding: AcpBindingData,
  proof?: PreparedFork,
): boolean {
  if (session === undefined || session.facts.inheritedRemaining !== 0) return false
  const marker = session.facts.forkReplay
  if (proof) {
    return (
      proof.current() &&
      proof.source === parentSessionId &&
      proof.at + 1 === session.inheritedEventCount &&
      isDeepStrictEqual(proof.binding, parentBinding) &&
      isDeepStrictEqual(marker, proof.cut.marker)
    )
  }
  return forkReplayMatchesBinding(marker, parentSessionId, parentBinding)
}

function approvalFailureMessage(zh: boolean, failure: ApprovalFailure | undefined): string | undefined {
  if (!failure) return
  if (failure.kind === 'denied') return localizedFailure(codexDenied, zh)
  const action = failure.retryAt ? codexClockCopy(failure.retryAt) : checkCodexUsage
  return localizedFailure(codexReviewLimit, zh) + (zh ? '' : ' ') + localizedFailure(action, zh)
}

function emptyResponseMessage(isChinese: boolean, hasFailedTool: boolean): string {
  if (hasFailedTool)
    return isChinese
      ? '工具调用失败，ACP 智能体结束本轮时未返回可见回复。请查看失败步骤的详情。'
      : 'A tool call failed, and the ACP agent ended this turn without a visible response. See the failed step for details.'
  return isChinese ? 'ACP 智能体结束本轮时未返回可见回复。' : 'ACP agent completed without a visible response'
}

function finishReason(stopReason: string, locale?: string, codeBuddyResponse?: acp.PromptResponse): FinishReason {
  if (stopReason === 'end_turn') return { kind: 'stop' }
  if (stopReason === 'max_tokens') return { kind: 'max-tokens' }
  const isChinese = locale !== undefined && /^zh(?:[-_]|$)/i.test(locale)
  if (stopReason === 'refusal')
    return {
      kind: 'error',
      failure: (codeBuddyResponse && codeBuddyRefusalFailure(codeBuddyResponse, isChinese)) ?? {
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
  return {
    kind: 'error',
    failure: {
      code: 'ACP_PROTOCOL_ERROR',
      message: isChinese
        ? '无法识别 Agent 返回的结束状态。请先核对已完成的操作，再决定是否继续。'
        : 'The Agent returned an unrecognized stop reason. Check which actions finished before continuing.',
    },
  }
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
    expected?: {
      readonly agent?: AcpBindingData['agent']
      readonly protocolVersion?: number
      readonly antigravity?: AntigravityIdentity
    },
    beforeDispatch?: () => Promise<void>,
    validateBeforeDispatch?: () => void,
    historyForkPoint?: AcpHistoryForkPoint,
    readSourcePrefix?: (messageId: string) => Promise<string | undefined>,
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
    onReplay?: (notification: AcpSessionNotification) => void,
  ): Promise<'resumed' | 'loaded'>
  commitLaunchRestore?(): void
  closeForReplacement?(): Promise<void>
  /** Retire a cancelled vendor process after its response and local settlement complete. */
  retireCancelledSession?(): Promise<void>
  readonly acpSessionId?: string | undefined
  readonly nativeCommands?: AcpSessionRuntime['nativeCommands']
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
  readonly historyForkPoint?: AcpHistoryForkPoint | undefined
  readCodexForkPrefix?: AcpSessionRuntime['readCodexForkPrefix']
  isHistoryForkPointAvailable?(point: AcpHistoryForkPoint): boolean
  readonly lastRestoreRefreshedCancelledSession?: boolean | undefined
  readonly cancelledSessionRefreshPending?: boolean | undefined
  readonly idleNativeProcessExited?: boolean
  readonly cancelledSessionRefreshBindingId?: string | undefined
  readonly isBusy?: boolean
  readonly diagnosticWaitStage?: AcpSessionRuntime['diagnosticWaitStage']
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

export type { AcpNativeQuestionBinding } from './profile-permissions.ts'

// A local tool startup race says nothing about the original Agent session.
// Never replace its recovery record with a failed load for this condition.
function toolsUnavailable(error: unknown): error is AcpPromptNotDispatchedError {
  return error instanceof AcpPromptNotDispatchedError && error.reason === 'tools-unavailable'
}

function toolStartupFailure(error: AcpPromptNotDispatchedError, root?: Context) {
  const message = hostLocale(root)?.startsWith('zh')
    ? 'DSH 工具暂时不可用，这次请求尚未发送。请在工具恢复后重试。'
    : error.message
  return LlmError.fromFailure({ code: error.code, message }, { cause: error })
}

/** One independent adapter and runtime per configured ACP profile. */
export class AcpProfileAdapter extends LlmAdapter {
  private approvalReview: ApprovalReviewScope | undefined
  private reviewRequested = false
  private readonly reviewActivity = new SessionReviewActivity((id) => this.controlsChanged?.(id))
  private readonly models: ProfileModelCatalog
  private readonly runtimes = new Map<string, AcpProfileRuntime>()
  private readonly terminalOutcomes = new WeakMap<AcpProfileRuntime, HostTerminalOutcomes>()
  private readonly runtimeOwners = new WeakMap<AcpProfileRuntime, object>()
  private readonly runtimeBindings = new WeakMap<AcpProfileRuntime, AcpBindingData>()
  private readonly replacedBindingKeys = new WeakMap<AcpProfileRuntime, string>()
  private readonly nextGenerations = new Map<string, number>()
  private readonly admittedToolSchemas = new Map<string, readonly ToolSchema[] | undefined>()
  private readonly admittedToolSchemaOwners = new Map<string, object>()
  private readonly sessionControls: SessionControls<AcpProfileRuntime>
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
  private readonly settlementSink: ReturnType<typeof profileBindingSettlement>
  private readonly continuity: AcpHostContinuity
  private readonly ownsContinuity: boolean
  private closing: Promise<void> | undefined
  private settlementOwnerDisposer: (() => Promise<void>) | undefined
  private readonly settlementCloseController = new AbortController()
  private readonly sessionOperationControllers = new Map<
    string,
    Set<{ readonly owner: object | undefined; readonly controller: AbortController }>
  >()
  private readonly dispatch: ProfileStreamDispatch
  private readonly handoffs = new Map<string, HandoffOwner>()
  private readonly recovery: ProfileRecovery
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
    continuity?: AcpHostContinuity,
    private readonly namedSteps?: NamedModelSteps,
    private readonly reviewIntents?: ApprovalReviewIntents,
  ) {
    super()
    this.ledger = new DispatchLedger(ledgerStore)
    this.ownsContinuity = continuity === undefined && hostRoot === undefined
    this.continuity = continuity ?? (hostRoot === undefined ? new AcpHostContinuity() : ensureHostContinuity(hostRoot))
    this.recovery = new ProfileRecovery(sidecar, this.continuity.executionOwners, controlsChanged, this.sessionOf, log)
    this.settlementSink = profileBindingSettlement(sidecar, this.ledger, (id, parent, replacement) =>
      this.sessionControls.advanceBinding(id, parent, replacement),
    )
    this.dispatch = new ProfileStreamDispatch(this.handoffs, this.recovery, {
      root: this.hostRoot,
      session: sessionOf,
      settle: (id, owner, signal) => {
        const lifetime = this.sessionOperationLifetime(id, owner, signal)
        return waitForBindingSettlement(
          this.continuity.settlements,
          this.settlementSink,
          profileId,
          id,
          lifetime.signal,
        ).finally(lifetime.dispose)
      },
      mcpKey,
      log,
      execute: (options, generation, handoff, offset, confirmedSwitch) =>
        this.executionStream(options, generation, handoff, offset, confirmedSwitch),
    })
    this.settlementOwnerDisposer = this.continuity.settlements.registerSink(this.profileId, this, this.settlementSink)
    this.models = new ProfileModelCatalog(
      profileId,
      readConfig,
      probeFactory,
      () => hostLocale(this.hostRoot),
      (provider, model, generation) => this.currentInputModalities(provider, model, generation),
      (profile) => this.launchIdentity(profile),
      (provider) => {
        if (!this.closing) this.hostRoot?.emit('llm/models-updated', provider)
      },
    )
    this.sessionControls = new SessionControls(this.profileId, {
      locale: () => hostLocale(this.hostRoot),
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
      runtime: (id) => {
        const runtime = this.runtimeForSession(id)
        return runtime?.idleNativeProcessExited ? undefined : runtime
      },
      owner: (runtime) => this.runtimeOwners.get(runtime),
      sessionOwner: (id) => {
        const session = this.sessionOf(id)
        return session?.identity ?? session
      },
      handoffPending: (id) => this.handoffs.has(id),
      running: (id) => this.sessionOf(id)?.facts.turnOpen === true,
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

  readonly forkGrants = new ForkGrants()

  async prepareAntigravity(
    source: string,
    at: number,
    b: AcpBindingData,
    owner: object,
    seq: number,
    readEvents: () => Promise<import('@deepseek-ai/dsh-session-query').SessionLogSnapshot['events']>,
    authority: ForkAuthority,
  ) {
    const sidecar = this.sidecar,
      profile = this.readConfig()
    requireForkState(
      sidecar &&
        profile &&
        this.matchesExecutionHost(b) &&
        b.profileId === this.profileId &&
        b.provider === 'acp-' + this.profileId &&
        seq <= 100000,
    )
    const identity = {
      descriptorId: b.launchFingerprint.descriptorId,
      runtime: effectiveRuntimeOf(this.profileId, profile),
      agent: b.agent,
      protocolVersion: b.protocolVersion,
    }
    requireForkState(antigravityCandidate(identity))
    const generation = this.models.generationOfSnapshot(snapshotProfile(profile))?.id
    requireForkState(generation !== undefined)
    const current = () => {
      try {
        authority.authorize()
        const session = this.sessionOf(source),
          cfg = this.readConfig()
        if (
          !session ||
          !cfg ||
          this.closing ||
          this.settlementCloseController.signal.aborted ||
          this.retiringRecoveryOwners.has(owner) ||
          this.models.generationOfSnapshot(snapshotProfile(cfg))?.id !== generation ||
          effectiveRuntimeOf(this.profileId, cfg) !== 'antigravity' ||
          (session.identity ?? session) !== owner ||
          session.seq !== seq ||
          session.facts.turnOpen ||
          this.canonicalCwd(session.workingDirectory) !== b.canonicalCwd ||
          !acpLaunchFingerprintsCompatible(b.launchFingerprint, this.launchFingerprint(cfg)) ||
          this.handoffs.has(source) ||
          this.continuity.settlements.status(source) ||
          this.recoveryStateFallback(source)
        )
          return false
        const state = this.liveForkStatus(source, owner, b)
        return state === false || state === 'cold'
      } catch {
        return false
      }
    }
    const recheck = async () => {
      requireForkState(current())
      const id = source as never
      const latest = await sidecar.readLatestBinding(id),
        recovery = await sidecar.readRecoveryState(id)
      requireForkState(
        latest?.status === 'ok' &&
          isDeepStrictEqual(latest.binding, b) &&
          (!recovery || recovery.kind === 'healthy') &&
          !(await sidecar.hasUncertainDispatch(id)) &&
          current(),
      )
    }
    const read = async (signal?: AbortSignal) => {
      await recheck()
      const events = await readEvents()
      requireForkState(events.length === seq && current())
      signal?.throwIfAborted()
      const options = this.runtimeOptionsFor(
        source,
        profile,
        b.canonicalCwd,
        new HostTerminalOutcomes(source, this.profileId),
      )
      const turns = await readAntigravityHistory(
        options,
        identity,
        b.agentSessionId,
        signal
          ? AbortSignal.any([signal, this.settlementCloseController.signal])
          : this.settlementCloseController.signal,
      )
      const result = await resolveAntigravityCut(sidecar, source, b, events, at, turns).catch((error) => {
        if (error instanceof AntigravityProofError)
          throw new AcpForkPreDispatchError('ACP_FORK_POINT_UNSUPPORTED', error)
        throw error
      })
      await recheck()
      return result
    }
    const verifiedRead = (signal?: AbortSignal) =>
      read(signal).catch((error) => {
        throw antigravityPreDispatchError(error)
      })
    const cut = await verifiedRead()
    const reload = async (signal?: AbortSignal) => {
      if (!isDeepStrictEqual(cut, await verifiedRead(signal)))
        throw new AcpForkPreDispatchError('ACP_FORK_POINT_UNSUPPORTED')
      signal?.throwIfAborted()
      return cut.prefix
    }
    return { source, at, owner, seq, binding: b, cut, authority, current, recheck, reload }
  }

  /** A negative capability is authoritative only on the exact idle transport. */
  liveReplyForkUnsupported(sessionId: string, owner: object, binding: AcpBindingData, point?: AcpHistoryForkPoint) {
    return this.liveForkStatus(sessionId, owner, binding, point) === true
  }
  liveForkStatus(
    sessionId: string,
    owner: object,
    binding: AcpBindingData,
    point?: AcpHistoryForkPoint,
  ): boolean | 'cold' | 'busy' {
    const profile = this.readConfig()
    if (!profile || this.closing || this.retiringRecoveryOwners.has(owner)) return 'busy'
    const session = this.sessionOf(sessionId)
    const runtime = this.runtimes.get(`${sessionId}:${this.launchIdentity(profile)}`)
    if (!session || (session.identity ?? session) !== owner || session.facts.turnOpen) return 'busy'
    if (!runtime) return 'cold'
    if (
      this.runtimeOwners.get(runtime) !== owner ||
      runtime.isBusy ||
      runtime.hostSettlementPending ||
      runtime.cancelledSessionRefreshPending ||
      this.handoffs.has(sessionId) ||
      this.continuity.settlements.status(sessionId) ||
      this.recoveryStateFallback(sessionId)
    )
      return 'busy'
    const live = this.runtimeBindings.get(runtime)
    const capabilities = runtime.liveAgentCapabilities
    if (!live || !capabilities) return 'cold'
    if (!(
      live !== undefined &&
      binding.profileId === this.profileId &&
      binding.provider === `acp-${this.profileId}` &&
      modeIntentBindingKey(live) === modeIntentBindingKey(binding) &&
      this.canonicalCwd(session.workingDirectory) === binding.canonicalCwd &&
      runtime.acpSessionId === binding.agentSessionId &&
      runtime.protocolVersion === binding.protocolVersion &&
      runtime.agentInfo?.name === binding.agent.name &&
      runtime.agentInfo?.version === binding.agent.version
    ))
      return 'busy'
    return (
      !supportsFork(capabilities) || (point !== undefined && runtime.isHistoryForkPointAvailable?.(point) === false)
    )
  }

  /** Directory-changing native tools require a context-preserving ACP handoff. */
  workingDirectoryChangeDenial(sessionId: string, owner: object): string | undefined {
    const session = this.sessionOf(sessionId)
    const generation = this.models.generationOfSnapshot(snapshotProfile(this.readConfig()))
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
      acpLaunchFingerprintsCompatible(binding.launchFingerprint, this.launchFingerprint(profile))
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
        acpLaunchFingerprintsCompatible(binding.launchFingerprint, this.launchFingerprint(profile)) &&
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
      await this.recovery.block(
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
      // The original turn may already have finished. Only the handoff is
      // pending, and its saved destination is still valid for Continue.
      if (!forkDispatched && error instanceof AcpForkPreDispatchError && toolsUnavailable(error.cause)) {
        signal.throwIfAborted()
        throw LlmError.fromFailure(
          {
            code: 'ACP_RECOVERY_REQUIRED',
            message: hostLocale(this.hostRoot)?.startsWith('zh')
              ? 'DSH 工具暂时不可用。新目录已保存，工具恢复后继续即可完成会话交接。'
              : 'DSH tools are temporarily unavailable. The new directory was saved. Continue when the tools are ready to finish the handoff.',
          },
          { cause: error },
        )
      }
      const outcomeUnknown = forkDispatched && !(error instanceof AcpForkPreDispatchError)
      return await this.recovery.block(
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
      return await this.recovery.block(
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

  preferModel(provider: string, model: string): void {
    if (!this.closing) this.models.currentProbeGeneration()?.probe.preferModel?.(provider, model)
  }

  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const current = this.hostRoot?.get('agentDefaultModel')?.currentSelection()
    if (current?.provider === provider && !this.probeSnapshot(provider)) this.preferModel(provider, current.model)
    return this.models.listModels(provider)
  }

  subscribeDiscoveryChanges(listener: () => void): () => void {
    return this.models.subscribeDiscoveryChanges(listener)
  }

  probeInFlight(routeId: string, key: string): boolean {
    return this.models.currentProbeGeneration()?.probe.probeInFlight?.(routeId, key) ?? false
  }

  probeSnapshot(routeId: string): AcpProbeCacheEntry | undefined {
    return this.models.probeSnapshot(routeId)
  }

  supportsNamedModelSwitch(provider: string): boolean {
    return this.models.supportsNamedModelSwitch(provider)
  }

  invalidateProbe(routeId: string): void {
    this.models.invalidateProbe(routeId)
  }

  override resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    return this.models.resolveModel(provider, model, signal)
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
    const agents = this.hostRoot?.get('agents')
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
    const generation = this.models.generationOf(snapshotProfile(this.readConfig()))
    if (generation === undefined)
      throw LlmError.fromFailure({
        message: `ACP profile "${this.profileId}" is no longer configured`,
        code: 'ACP_UNKNOWN_PROFILE',
      })
    generation.probe.preferModel?.(provider, model)
    const resolved = await this.models.resolveModelForGeneration(provider, model, generation, signal)
    return {
      model: resolved,
      // This closure is the generation boundary: later settings edits cannot
      // change the command, args, or environment used by an already prepared call.
      stream: (options: GenerateOptions): AsyncIterable<StreamChunk> =>
        this.dispatch.stream(options, generation, confirmedSwitch),
    }
  }

  override stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return this.dispatch.stream(options, this.models.generationOf(snapshotProfile(this.readConfig())))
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
    const session = this.sessionOf(sessionId)
    const cwd = session?.workingDirectory
    if (
      binding.profileId !== this.profileId ||
      binding.provider !== provider ||
      !this.matchesExecutionHost(binding) ||
      (binding.workspaceId !== undefined && binding.workspaceId !== session?.transferLocation?.workspaceId) ||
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

  /** The actual command list lives only on the transport that owns the committed binding. */
  private nativeCommandView(sessionId: string): Pick<AgentSessionSnapshotView, 'nativeCommands'> {
    const profile = this.readConfig()
    const session = this.sessionOf(sessionId)
    if (!profile || !session || this.closing) return {}
    const owner = session.identity ?? session
    const runtime = this.runtimes.get(`${sessionId}:${this.launchIdentity(profile)}`)
    if (!runtime || this.runtimeOwners.get(runtime) !== owner || this.retiringRecoveryOwners.has(owner)) return {}
    const binding = this.runtimeBindings.get(runtime)
    if (!binding || runtime.acpSessionId !== binding.agentSessionId) return {}
    const nativeCommands = runtime.nativeCommands
    return nativeCommands === undefined ? {} : { nativeCommands }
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
    const model = session.firstTurnAcpModel?.(provider)
    const pending =
      session.facts.firstTurnOptions?.provider === provider
        ? firstTurnOptionsForModel(session.facts.firstTurnOptions, model)
        : undefined
    const runtime = this.runtimeForSession(sessionId)
    if (runtime && (this.runtimeBindings.get(runtime)?.committedPromptOrdinal ?? 0) > 0) return
    const probe = this.probeSnapshot(provider)?.result
    const source = runtime ?? (probe?.kind === 'ok' ? discoveredSessionOptions(probe, model) : undefined)
    return withPreselection(
      {
        ...this.sessionControls.liveAgentSessionSnapshot(sessionId, source ?? {}),
        ...this.nativeCommandView(sessionId),
        ...this.approvalReviewStatus(sessionId, runtime),
        preselection: true,
        preselectionRevision: Math.max(
          session.facts.preselectionRevision ?? 0,
          (session.facts.lastModelSelectionSeq ?? -1) + 1,
        ),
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
    const generation = this.models.currentProbeGeneration()
    if (!authorized() || !preview?.editable || !generation || !session?.writeFirstTurnOptions)
      throw preselectionUnavailable()
    const probe = generation.probe.probeSnapshot?.(provider)?.result
    const model = session.firstTurnAcpModel?.(provider)
    const source =
      this.runtimeForSession(sessionId) ?? (probe?.kind === 'ok' ? discoveredSessionOptions(probe, model) : undefined)
    const option = choice?.kind === 'config' && source?.configOptions?.find((entry) => entry.id === choice.id)
    const scoped = model && option && normalizeAcpConfigOptionKey(option.category ?? '') === 'model_config'
    const previous = session.facts.firstTurnOptions
    const choices =
      choice === null
        ? []
        : updatedPreselection(
            previous?.generation === generation.id && previous.provider === provider
              ? firstTurnOptionsForModel(previous, model).choices
              : [],
            scoped && choice.kind === 'config' ? { ...choice, forModel: model } : choice,
          )
    const parsed = firstTurnOptionsSchema.safeParse({ provider, generation: generation.id, choices })
    if (!parsed.success || !authorized() || expectedRevision !== preview.preselectionRevision)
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
    return {
      ...view,
      ...this.approvalReviewStatus(sessionId, this.runtimeForSession(sessionId)),
      ...this.nativeCommandView(sessionId),
    }
  }

  private approvalReviewStatus(sessionId: string, runtime: AcpProfileRuntime | undefined) {
    const connection = runtime?.approvalReviewConnection
    if (!this.reviewRequested || this.closing || !connection) return {}
    const profile = this.readConfig()
    const actor = profile && approvalActor(this.profileId, profile)
    const model = this.approvalReview?.reviewModel || acpModelConfigOption(runtime.configOptions)?.currentValue
    const view = this.reviewActivity.snapshot(
      sessionId,
      connection,
      actor,
      this.subprocess.ok &&
        this.subprocess.seam.localExecution === true &&
        supportsLocalApprovalReview(process.platform),
      model,
      this.approvalReview?.reviewerUnavailable === true,
      this.approvalReview?.actor === 'claude',
    )
    const historyRevision = this.reviewActivity.historyRevision(sessionId)
    return { approvalReview: historyRevision === undefined ? view : { ...view, historyRevision } }
  }

  recoveryStateFallback(sessionId: string): AcpRecoveryState | undefined {
    return this.recovery.fallback(sessionId)
  }

  ownsActiveDispatch(sessionId: string): boolean {
    return this.handoffs.has(sessionId) || this.runtimeForSession(sessionId)?.isBusy === true
  }

  diagnosticWaitStage(sessionId: string) {
    const session = this.sessionOf(sessionId)
    const profile = this.readConfig()
    if (!session || !profile) return
    const runtime = this.runtimes.get(`${sessionId}:${this.launchIdentity(profile)}`)
    if (runtime && this.runtimeOwners.get(runtime) === (session.identity ?? session)) return runtime.diagnosticWaitStage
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

  async setTeamMemberMode(
    sessionId: string,
    modeId: string,
    authorize?: () => void,
  ): Promise<AgentSessionSnapshotView> {
    return {
      ...(await this.sessionControls.setTeamMemberMode(sessionId, modeId, { authorize })),
      ...this.nativeCommandView(sessionId),
    }
  }

  async setAgentSessionOption(
    sessionId: string,
    request: AgentSessionOptionWrite,
    canWrite?: CanWriteSessionOption,
    requestSignal?: AbortSignal,
    retry?: AcpManagedModelIntent,
  ): Promise<AgentSessionSnapshotView> {
    const provider = `acp-${this.profileId}`
    const session = this.sessionOf(sessionId)
    if (session?.managedModelRoute?.(provider) && request.kind === 'config') {
      const idleAtAdmission = !session.facts.turnOpen
      const handled = await this.sessionControls.serializeSessionControlWrite(sessionId, async (owner) => {
        requestSignal?.throwIfAborted()
        const sidecar = this.sidecar
        if (!sidecar || !owner) throw managedModelUnavailable()
        const intent = await sidecar.readManagedModelIntent(sessionId as never)
        const active = this.runtimeForSession(sessionId)
        const reasoning = acpSelectOption(active?.configOptions, 'reasoning')
        const isReasoning = reasoning?.id === request.id
        // Another picker write can finish while this retry waits in the control queue.
        // Only the original pending write or its immediate confirmation still belongs to this retry.
        if (
          retry &&
          (retry.confirmed ||
            isReasoning ||
            request.id !== retry.optionId ||
            request.value !== retry.target ||
            intent?.bindingKey !== retry.bindingKey ||
            intent.optionId !== retry.optionId ||
            intent.target !== retry.target ||
            intent.revision !== retry.revision + (intent.confirmed ? 1 : 0))
        )
          throw managedModelUnavailable()
        if (!intent || (intent.optionId !== request.id && !isReasoning)) return false
        const authorized = () => {
          if (canWrite?.('model') !== true) return false
          const current = this.sessionOf(sessionId)
          return (current?.identity ?? current) === owner && current?.managedModelRoute?.(provider) === true
        }
        const lookup = await sidecar.readLatestBinding(sessionId as never)
        // The pending selection is durable even when the Agent has not yet been contacted.
        requestSignal?.throwIfAborted()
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
        if (retry && intent.confirmed) return true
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
      // Ordinary controls enter a second queue. Never adopt a replacement
      // session that appeared while we were identifying the model option.
      this.sessionControls.assertSessionOwner(sessionId, session.identity ?? session)
    }
    if (retry) throw managedModelUnavailable()
    const authorize = () => {
      if (canWrite && !canWrite('option')) throw new AcpClientError('aborted', 'The session setting cannot be changed')
    }
    return {
      ...(await this.sessionControls.setAgentSessionOption(sessionId, request, requestSignal, authorize)),
      ...this.nativeCommandView(sessionId),
    }
  }

  /** A separate, explicit model write. No prompt, new binding or fallback session is permitted. */
  async confirmUnsentModel(
    sessionId: string,
    owner: object,
    binding: AcpBindingData,
    target: LlmCallConfig,
    signal: AbortSignal,
    current: () => boolean,
  ): Promise<void> {
    await this.sessionControls.serializeSessionControlWrite(sessionId, async (controlOwner) => {
      if (controlOwner !== owner || !current() || !this.supportsNamedModelSwitch(target.provider))
        throw managedModelUnavailable()
      await this.verifyBoundModel(sessionId, owner, binding, target, signal, undefined, current, true)
    })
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
          handoff.generation?.id !== this.launchIdentity(profile) ||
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
      const generation = this.launchIdentity(profile)
      const runtimeKey = `${sessionId}:${generation}`
      const bindingKey = modeIntentBindingKey(binding)
      const assertCurrent = async () => {
        const latest = await sidecar.readLatestBinding(sessionId as never)
        const recovery = this.recoveryStateFallback(sessionId) ?? (await sidecar.readRecoveryState(sessionId as never))
        const current = this.sessionOf(sessionId)
        const activeProfile = this.readConfig()
        signal.throwIfAborted()
        this.recovery.assertHostIdle(sessionId)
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
          this.launchIdentity(activeProfile) !== generation ||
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
        await this.recovery.restoreBinding(sessionId, runtime, binding, signal, { requireFreshConfig: true })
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
        await convergeConfig(runtime, { ...target, signal }, () => {
          if (authorized && !authorized()) throw unavailable()
        })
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
        // A failed explicit confirmation must not pin a missing or stale picker snapshot.
        if (!knownRejection || signal.aborted || (requireKnownAgent && authorized))
          await this.releaseRuntime(runtimeKey, runtime)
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

  /** Refresh controls on the saved native session. Apply its staged plans after the binding is revalidated. */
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
    const plans = stagePlanReplay(sessionId, binding, this.sidecar, session)
    const method = await runtime.restore({ agentSessionId: binding.agentSessionId }, undefined, plans.observe)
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
    if (method === 'loaded') await plans.commit(this.log)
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
        runtime.cancelledSessionRefreshPending ||
        !session?.identity ||
        this.runtimeOwners.get(runtime) !== session.identity ||
        this.runtimes.get(`${sessionId}:${generation}`) !== runtime ||
        this.runtimeBindings.get(runtime) !== binding ||
        binding.profileId !== this.profileId ||
        binding.provider !== `acp-${this.profileId}` ||
        runtime.acpSessionId !== binding.agentSessionId
      )
        throw delegatedModeUnavailable(hostLocale(this.hostRoot))
      plan.verify()
    }
    assertOwner()
    onLive()
    const choice = this.sessionControls.nativeModeChoice(sessionId, runtime, plan.id)
    if (!choice) throw delegatedModeUnavailable(hostLocale(this.hostRoot))
    const verifySetting = await confirmSessionOptions(runtime, [choice.write], signal)
    const verify = () => {
      assertOwner()
      verifySetting()
      if (!this.sessionControls.nativeModeChoice(sessionId, runtime, plan.id)?.current)
        throw delegatedModeUnavailable(hostLocale(this.hostRoot))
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
        runtimeControlsSnapshot(runtime, this.launchIdentity(profile)),
      )
    } catch (error) {
      if (strict) throw error
      /* last-known presentation is best effort */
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
      assertConversationRequest(options, self.hostRoot)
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
      let references = admitAcpInput(self.hostRoot, sessionKey, messages)
      // After a crash the dispatch guard can be the only durable evidence.
      // A Host restart instruction cannot authorize reconnect or a new session.
      // The ledger still checks for races atomically at the send boundary.
      if (messages.some(isAutoResumeMessage) && (await durableSidecar.blockUnconfirmedAutoResume(sessionKey as never)))
        throw LlmError.fromFailure({
          code: 'ACP_RECOVERY_REQUIRED',
          message: hostLocale(self.hostRoot)?.startsWith('zh')
            ? '上次请求的结果尚未确认。自动继续已暂停，请先核对上次操作。'
            : 'Automatic continuation paused. Check the outcome of the previous ACP request.',
        })
      // Our previous stream and its local settlement have drained at admission.
      // A crash may have left a send guard without a recovery row. Do not start
      // an Agent or overwrite that evidence with a generic load failure.
      const prior = await durableSidecar.readRecoveryState(sessionKey as never, 'idle')
      if (
        prior?.kind === 'outcome-unknown' &&
        prior.cause === 'dispatch-unconfirmed' &&
        !hasReconnectableDispatch(prior)
      )
        throw LlmError.fromFailure({
          code: 'ACP_RECOVERY_REQUIRED',
          message: hostLocale(self.hostRoot)?.startsWith('zh')
            ? '上次操作可能已经执行。请先核对结果，再重新连接原会话。本条消息尚未发送。'
            : 'The last action may have completed. Check the result and reconnect the original session. This message was not sent.',
        })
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
      const transferring = messages.some(
        ({ source }) =>
          source.kind === 'dsh-acp-adapter/agent-task' || (source.kind === 'acp-handoff' && source.part === 'delivery'),
      )
      const verifyTransferLocation = (beforeWire = false) => {
        if (
          (transferring && self.hostRoot && !hasLocalToolHost(self.hostRoot, sessionKey)) ||
          launchScopes.some((expected) => !sameTransferLocation(session?.transferLocation, expected))
        ) {
          const error = new AcpPromptNotDispatchedError(false, 'working-location')
          if (beforeWire) throw error
          throw LlmError.fromFailure({ message: error.message, code: error.code }, { cause: error })
        }
      }
      verifyTransferLocation()
      const sessionFacts = session?.facts
      const firstTurnDraft =
        sessionFacts?.firstTurnOptions?.provider === options.provider
          ? firstTurnOptionsForModel(sessionFacts.firstTurnOptions, options.model)
          : undefined
      const pendingFirstOptions = firstTurnDraft?.choices.length ? firstTurnDraft : undefined
      const selectionRevision = sessionFacts?.preselectionRevision
      const retries = messages.filter((message) => message.source.kind === managedModelResendSource)
      let originalInputSeq = session?.facts.openSteps.at(-1)?.directInput?.seq
      let confirmedRetry: ((key: string, ordinal: number) => boolean) | undefined
      if (retries.length) {
        const retry = retries[0]!
        if (
          !(managedRoute || verifiedNamed || session?.firstTurnAcpRoute?.(options.provider)) ||
          retries.length !== 1 ||
          retry.source.kind !== managedModelResendSource ||
          messages.some((message) => message.source.kind === 'user')
        )
          throw managedModelUnavailable()
        const recovered = await session?.readCommittedModelRetry?.(retry.source.failureSeq, options.signal, retry.id)
        const binding = await durableSidecar.readLatestBinding(sessionKey as never)
        if (
          !recovered?.ticket.committed ||
          binding?.status !== 'ok' ||
          recovered.ticket.bindingKey !== acpCanonicalHash16(modeIntentBindingKey(binding.binding)) ||
          (await durableSidecar.readDispatch(sessionKey as never, recovered.ticket.committed.dispatchKey))
        )
          throw managedModelUnavailable()
        const target = recovered.ticket.modelConfirmation
        if (target?.provider === options.provider && target.model === options.model) {
          // A persisted inbox notice cannot restore the user's one-use authority after a restart.
          confirmedRetry = recovered.confirmedModel ?? (() => false)
        } else if (recovered.confirmedModel) throw managedModelUnavailable()
        originalInputSeq = recovered.ticket.committed.inputSeq
        messages = messages.map((input) => (input.id === retry.id ? recovered.input : input))
        // The retry notice itself does not carry the sender of the original input.
        references = admitAcpInput(self.hostRoot, sessionKey, messages)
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
          await self.recovery.block(sessionKey, {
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
      self.assertLocalWorkingDirectory(runtimeCwd)
      let runtime = self.runtimes.get(runtimeKey) ?? self.createRuntime(sessionKey, profile, runtimeCwd)
      if (self.replacedBindingKeys.has(runtime)) verifiedLaunch ??= self.runtimeBindings.get(runtime)
      const previousOwner = self.runtimeOwners.get(runtime)
      if (
        previousOwner &&
        previousOwner !== (session?.identity ?? session) &&
        hasDelegatedModePolicy(self.hostRoot, session, self.profileId)
      )
        throw delegatedModeUnavailable(hostLocale(self.hostRoot))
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
        let promptSystem: string | undefined
        // Capability negotiation is deliberately before session/new, restore,
        // WAL, or prompt. Invalid/unsupported input therefore cannot create an
        // ACP session or a durable dispatch record.
        try {
          // Only the real runtime exposes the side-effect-free initialize seam.
          // Legacy test/embedding runtimes must not be started here: start() may
          // create session/new, and doing it before fork/restore both duplicates
          // setup and makes a fork look like a blank session.
          if (runtime.initialize !== undefined) {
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
              if (toolsUnavailable(error)) throw error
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
              await self.recovery.block(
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
        let needsModelConfirmation = false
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
                ...(needsModelConfirmation && {
                  modelConfirmation: { provider: options.provider, model: options.model },
                }),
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
          await self.recovery.block(sessionKey, {
            kind: 'reconciliation-required',
            cause: 'binding-outdated',
            detail: 'The ACP binding record is malformed and cannot be used safely',
          })
        }
        let binding: AcpBindingData | undefined = existingBinding?.status === 'ok' ? existingBinding.binding : undefined
        if (session && binding) beginFileSession(session.identity ?? session, true)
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
        bindingForModeRestore = binding
        if (binding === undefined) self.sessionControls.forget(sessionKey)
        const currentFingerprint = await self.launchFingerprint(profile)
        const canonicalCwd = self.canonicalCwd(session?.workingDirectory)
        if (canonicalCwd !== runtimeCwd) {
          await self.recovery.block(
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
            await self.recovery.block(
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
            await self.recovery.block(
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
            await self.recovery.block(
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
            await self.recovery.block(
              sessionKey,
              {
                kind: 'reconciliation-required',
                cause: 'profile-changed',
                detail: 'The ACP launch configuration no longer matches the saved session binding',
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
                self.models.generationOfSnapshot(snapshotProfile(self.readConfig()))?.id === generation.id &&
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
              await self.recovery.restoreBinding(sessionKey, runtime, binding, options.signal)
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
              await self.recovery.block(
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
                  self.recovery.restoreBinding(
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
              // Original setup rethrows the signal reason when Stop interrupts restore, before any prompt.
              // A later Stop during teardown must not hide a failed idle restore or replace an uncertain dispatch.
              if (options.signal?.aborted && (error === options.signal.reason || interruptedDispatchKey !== undefined))
                throw abortReason(options.signal)
              if (toolsUnavailable(error)) throw error
              const detail = `ACP session restore failed: ${error instanceof Error ? error.message : String(error)}`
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
              await self.recovery.block(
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
          let inheritedPrefix: string | undefined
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
              using proof = ordinaryFork ? self.forkGrants.take(ordinaryFork, parentBinding) : undefined
              // A crash can leave only a send guard. Look up the live parent after
              // both reads because the Host may dispose it during either await.
              const pending = await durableSidecar.hasUncertainDispatch(parentSessionId as never)
              const parent = self.sessionOf(parentSessionId)
              if (proof && !proof.authorized()) forkReason = 'access-denied'
              else if (parentRecovery !== undefined && parentRecovery.kind !== 'healthy') {
                forkReason = 'parent-recovery-required'
              } else if (parent === undefined) {
                forkReason = 'parent-binding-unavailable'
              } else if (parent.facts.turnOpen === true) {
                forkReason = 'parent-not-idle'
              } else if (pending) {
                forkReason = 'parent-recovery-required'
              } else if (!isExactForkCut(session, parentSessionId, parentBinding, proof)) {
                forkReason = 'seed-not-latest-semantic-boundary'
              } else if (typeof runtime.fork !== 'function') {
                forkReason = 'candidate-not-available'
              } else {
                const parentOwner = parent.identity ?? parent
                const parentSeq = parent.seq
                // Head forks use the negotiated native operation. Private positions are needed only for earlier turns.
                const replay = session?.facts.forkReplay
                const stored = proof?.cut.point ?? replayPoint(replay)
                const point =
                  stored &&
                  !(stored.kind !== 'cursor' && replay?.committedPromptOrdinal === parentBinding.committedPromptOrdinal)
                    ? stored
                    : undefined
                let intentWritten = false
                const assertParentUnchanged = (): void => {
                  const current = self.sessionOf(parentSessionId)
                  if (proof && !proof.authorized()) throw new AcpForkPreDispatchError('ACP_FORK_ACCESS_DENIED')
                  if (
                    point !== undefined &&
                    point.kind !== 'antigravity-message' &&
                    self.runtimeForSession(parentSessionId)?.isHistoryForkPointAvailable?.(point) === false
                  )
                    throw new AcpForkPreDispatchError('ACP_FORK_POINT_UNSUPPORTED')
                  if (
                    (proof &&
                      (!proof.current() ||
                        proof.expires <= Date.now() ||
                        proof.owner !== parentOwner ||
                        proof.seq !== parentSeq)) ||
                    current === undefined ||
                    (current.identity ?? current) !== parentOwner ||
                    current.seq !== parentSeq ||
                    current.facts.turnOpen ||
                    self.canonicalCwd(current.workingDirectory) !== parentBinding.canonicalCwd ||
                    self.models.generationOfSnapshot(snapshotProfile(self.readConfig()))?.id !== generation.id
                  )
                    throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
                }
                try {
                  await runtime.fork(
                    parentBinding.agentSessionId,
                    options.signal,
                    {
                      agent: parentBinding.agent,
                      protocolVersion: parentBinding.protocolVersion,
                      ...(proof && {
                        antigravity: {
                          agent: parentBinding.agent,
                          protocolVersion: parentBinding.protocolVersion,
                          descriptorId: parentBinding.launchFingerprint.descriptorId,
                          runtime: effectiveRuntimeOf(self.profileId, self.readConfig()),
                        },
                      }),
                    },
                    async () => {
                      try {
                        const latest = await durableSidecar.readLatestBinding(parentSessionId as never)
                        const recovery = await durableSidecar.readRecoveryState(parentSessionId as never)
                        if (
                          latest?.status !== 'ok' ||
                          acpCanonicalHash16(latest.binding) !== acpCanonicalHash16(parentBinding) ||
                          (recovery !== undefined && recovery.kind !== 'healthy') ||
                          (await durableSidecar.hasUncertainDispatch(parentSessionId as never))
                        )
                          throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
                        if (proof && !proof.authorized()) throw new AcpForkPreDispatchError('ACP_FORK_ACCESS_DENIED')
                        if (!isExactForkCut(session, parentSessionId, latest.binding, proof))
                          throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
                        assertParentUnchanged()
                        if (options.signal?.aborted) throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
                      } catch (error) {
                        if (proof && !proof.authorized()) throw new AcpForkPreDispatchError('ACP_FORK_ACCESS_DENIED')
                        if (error instanceof AcpForkPreDispatchError) throw error
                        throw proof
                          ? antigravityPreDispatchError(error)
                          : new AcpForkPreDispatchError('ACP_FORK_TEMPORARY', error)
                      }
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
                    () => {
                      assertParentUnchanged()
                      if (options.signal?.aborted) throw new AcpForkPreDispatchError('ACP_FORK_PRECONDITION_FAILED')
                    },
                    point,
                    async (messageId) => {
                      assertParentUnchanged()
                      if (proof) {
                        if (proof.cut.point.messageId !== messageId)
                          throw new AcpForkPreDispatchError('ACP_FORK_POINT_UNSUPPORTED')
                        return proof.reload(options.signal)
                      }
                      const source = self.runtimeForSession(parentSessionId)
                      if (!source || source.idleNativeProcessExited) return undefined
                      if (!source.readCodexForkPrefix || self.runtimeOwners.get(source) !== parentOwner)
                        throw new AcpForkPreDispatchError('ACP_FORK_POINT_UNSUPPORTED')
                      return source.readCodexForkPrefix(parentBinding.agentSessionId, messageId, options.signal)
                    },
                  )
                  if (proof) {
                    try {
                      await proof.recheck()
                      assertParentUnchanged()
                    } catch (error) {
                      throw new AcpForkHistoryUnverifiedError(error)
                    }
                  }
                  inheritedPrefix = proof?.cut.prefix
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
                  if (error instanceof AcpForkPreDispatchError && error.code === 'ACP_FORK_ACCESS_DENIED') {
                    forkReason = 'access-denied'
                  } else if (error instanceof AcpForkPreDispatchError && error.code === 'ACP_FORK_AUTH_REQUIRED') {
                    forkReason = 'auth-required'
                  } else if (error instanceof AcpForkPreDispatchError && error.code === 'ACP_FORK_TEMPORARY') {
                    forkReason = 'candidate-not-available'
                  } else if (error instanceof AcpForkPreDispatchError && error.code === 'ACP_FORK_UNSUPPORTED') {
                    forkReason = 'agent-does-not-advertise-fork'
                  } else if (error instanceof AcpForkPreDispatchError && error.code === 'ACP_FORK_POINT_UNSUPPORTED') {
                    forkReason = 'agent-does-not-advertise-historical-fork'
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
                    if (error instanceof AcpForkHistoryUnverifiedError) {
                      // The remote child exists, but its context was never bound or prompted. Do not retry fork automatically.
                      await self.recovery.block(
                        sessionKey,
                        {
                          kind: 'reconciliation-required',
                          cause: 'fork-intent',
                          detail: 'The forked Agent session did not confirm the selected history.',
                        },
                        {
                          provider: parentBinding.provider,
                          generation: parentBinding.generation,
                        },
                        'ACP_FORK_UNAVAILABLE',
                        inheritedForkMessage(hostLocale(self.hostRoot), 'child-unverified', session?.header?.origin),
                      )
                    }
                    const detail = 'ACP session/fork outcome is unknown. Check the remote session before retrying.'
                    await self.recovery.block(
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
          // A fork inherits Agent memory but no file versions from its parent.
          if (session) beginFileSession(session.identity ?? session, forked)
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
              ...(inheritedPrefix && { antigravityInheritedPrefix: inheritedPrefix }),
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
          if (!managedRoute) {
            const bound = self.runtimeBindings.get(runtime)
            if (verifiedNamed) {
              if (
                !bound ||
                bound.agentSessionId !== runtime.acpSessionId ||
                !sameSwitchableAgent(bound.agent.name, runtime.agentInfo?.name, profile)
              )
                throw managedModelUnavailable()
              const key = modeIntentBindingKey(bound)
              const ordinal = bound.committedPromptOrdinal
              const mismatch =
                ordinal > 0 && acpModelConfigOption(runtime.configOptions)?.currentValue !== selection.value
              if (mismatch) {
                needsModelConfirmation = confirmedSwitch?.kind === 'continuation'
                if (!confirmedSwitch?.matches(session?.identity ?? session, admissionProof, key, options))
                  throw managedModelUnavailable()
                if (
                  needsModelConfirmation &&
                  !(confirmedRetry
                    ? confirmedRetry(key, ordinal) && !(await durableSidecar.hasUncertainDispatch(sessionKey as never))
                    : await lastConfirmedBindingModel(durableSidecar, sessionKey, bound, selection.value))
                )
                  throw managedModelUnavailable()
              }
              if (confirmedRetry && !confirmedRetry(key, ordinal)) {
                needsModelConfirmation = true
                throw managedModelUnavailable()
              }
            }
            try {
              await convergeConfig(runtime, options)
            } finally {
              // A later effort or attachment rejection does not invalidate an acknowledged model.
              if (
                selection.kind === 'declared-model' &&
                acpModelConfigOption(runtime.configOptions)?.currentValue === selection.value
              )
                needsModelConfirmation = false
            }
            if (selection.kind === 'declared-model' && 'configOptions' in runtime) {
              const sessionId = runtime.acpSessionId
              verifyDispatchModel = () => {
                if (
                  runtime.acpSessionId !== sessionId ||
                  self.runtimeBindings.get(runtime) !== bound ||
                  (confirmedRetry &&
                    (!bound || !confirmedRetry(modeIntentBindingKey(bound), bound.committedPromptOrdinal))) ||
                  acpModelConfigOption(runtime.configOptions)?.currentValue !== selection.value
                )
                  throw new AcpPromptNotDispatchedError()
              }
              if (verifiedNamed && bound)
                managedDispatch = { binding: bound, target: selection.value, verify: verifyDispatchModel }
            }
          }
          await self.sessionControls.applyMemberMode(sessionKey, runtime)
          if (restoreSavedMode) {
            // A mode is restored only after the same-bound session was loaded.
            // If it disappeared from the Agent's supported choices, keep the
            // live controls available and send no prompt under a different mode.
            retainHealthyRuntimeAfterNotDispatched = true
            if (!(await self.sessionControls.restoreConfirmedUserMode(sessionKey, runtime, bindingForModeRestore!)))
              throw memberModeError(hostLocale(self.hostRoot), 'restoreUnsupported')
          }
          if (managedRoute) {
            managedDispatch = await verifyManagedDispatch({
              sidecar: durableSidecar,
              sessionId: sessionKey,
              profile,
              runtime,
              bindingOf: (peer) => self.runtimeBindings.get(peer),
              eligible: () => session?.managedModelRoute?.(options.provider) === true,
              apply: (target) => convergeConfig(runtime, { ...options, model: acpDeclaredModelRoute(target) }),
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
          if (needsModelConfirmation && error instanceof LlmError && error.code === 'ACP_MODEL_SWITCH_UNAVAILABLE')
            throw LlmError.fromFailure(
              {
                code: error.code,
                message: hostLocale(self.hostRoot)?.startsWith('zh')
                  ? '无法确认原会话的模型，消息未发送。'
                  : 'Could not verify the original model. Message not sent.',
              },
              { cause: error },
            )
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
        const bindingSettlementTarget = await self.settlementSink.readBindingSettlementTarget(sessionKey)
        const imFence = hasIm && interruptedDispatchKey ? persistedRecovery?.imDisconnect : undefined
        const verifyImContinuation = () => {
          if (imFence && !imProof?.(imFence)) throw new AcpPromptNotDispatchedError(options.signal?.aborted === true)
        }
        if (references) await references.checkAudience(options.signal)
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
            message: hostLocale(self.hostRoot)?.startsWith('zh')
              ? '这条消息尚未发送。请先核对上次操作的结果和会话恢复状态，再继续。'
              : 'This message was not sent. Check the previous action and session recovery status before continuing.',
            code: 'ACP_RECOVERY_REQUIRED',
          })
        }
        const terminalSettlement = terminalBindingSettlement({
          sessionKey,
          dispatchKey,
          session,
          bindingSettlementTarget,
          runtime,
          captureSnapshot: () => runtimeControlsSnapshot(runtime, self.launchIdentity(profile)),
          log: self.log,
          consumeFirstTurn: () => {
            if (firstTurnDraft) {
              const current = session?.facts
              if (current?.firstTurnOptions && current.preselectionRevision === selectionRevision)
                session?.writeFirstTurnOptions?.({ ...firstTurnDraft, choices: [], consumed: true })
            }
          },
          schedule: (task) =>
            self.continuity.settlements.settle(
              sessionKey,
              dispatchKey,
              task,
              self,
              () => self.controlsChanged?.(sessionKey),
              self.settlementSink,
              self.profileId,
            ),
        })
        const queue: StreamChunk[] = []
        let currentAnchor = admissionProof?.anchorMessageId ?? `prompt:${dispatchKey}`
        let activityIndexOffset = 0
        const profileKind = effectiveRuntimeOf(self.profileId, profile) ?? self.profileId
        const turnLocale = () => {
          try {
            return self.resolveQuestions?.(sessionKey)?.locale ?? hostLocale(self.hostRoot)
          } catch {
            // An unavailable presentation service must not change a settled prompt outcome.
            return hostLocale(self.hostRoot)
          }
        }
        let wake: (() => void) | undefined
        let done = false
        let failure: unknown
        let cancelledRuntimeRetirement: Promise<void> | undefined
        let visibleContentEmitted = false
        let metadataWarnings = profileKind === 'codex' ? codexMetadataWarnings() : undefined
        const verification =
          profileKind === 'antigravity' &&
          runtime.agentInfo?.name === 'Antigravity ACP Server' &&
          !prompt.some((block) => block.type === 'text' && block.text.includes('Verification Required'))
            ? antigravityVerificationNotice()
            : undefined
        const blockedReasons = new Set<string>()
        // ACP has no final-vs-progress text marker. For the observed Devin
        // preamble-only failure, retain ordering evidence rather than guessing
        // from prose. A late terminal patch must not invalidate a reply sent
        // after the tool was first observed.
        let responseObservationSeq = 0
        const lastVisibleResponseByAnchor = new Map<string, number>()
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
        let usageClock: { anchor: string; clock: string | undefined } | undefined
        const emitAgentContent = async (
          content: acp.ContentBlock,
          observation: { anchor: string; seq: number },
          messageId?: string | null,
        ): Promise<void> => {
          verification?.observe(content)
          const codex = activities.isCodexPeer()
          if (!codex || !runtime.acpSessionId || content.type !== 'text' || (messageId != null && content.text.trim()))
            metadataWarnings = undefined
          if (codex) {
            usageClock =
              content.type === 'text'
                ? { anchor: observation.anchor, clock: codexUsageRetryClock(content.text) }
                : undefined
          }
          if (content.type === 'text') {
            // DSH treats whitespace-only assistant content as non-visible. Keep
            // the same terminal-response rule here so formatting whitespace
            // cannot mask ACP_NO_VISIBLE_RESPONSE.
            if (content.text.trim().length > 0) noteVisibleResponse(observation)
            reply.text(content.text, messageId)
            metadataWarnings?.observe(content.text, reply.position)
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
        const managedTurn = managedDispatch
          ? new ManagedModelTurnObservation(managedDispatch.target, managedDispatch.binding.agentSessionId)
          : undefined
        const activities = turnActivities({
          sessionId: sessionKey,
          profileId: self.profileId,
          profile,
          profileKind,
          runtime,
          storage: durableSidecar,
          terminalOutcomes: self.terminalOutcomes.get(runtime),
          managedTurn,
          signal: options.signal,
          session,
          reply,
          scheduleContent,
          emitAgentContent,
          owner: () => ({ anchor: currentAnchor, offset: activityIndexOffset }),
          observe: () => ({ anchor: currentAnchor, seq: ++responseObservationSeq }),
        })
        stopWatchingTerminalOutcomes = activities.stopWatchingTerminalOutcomes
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
          let steeringReferences: ReturnType<typeof admitAcpInput>
          let nextPrompt: Awaited<ReturnType<typeof prepareAcpPrompt>>
          let nextSystem: string | undefined
          try {
            nextMessages = admitCurrentStep(nextOptions, session, (proof) => {
              nextProof = proof
            })
            if (nextProof?.turn !== admissionProof?.turn) return false
            steeringReferences = admitAcpInput(self.hostRoot, sessionKey, nextMessages)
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
            // Drain admitted work. The old message can still grow until dispatch.
            await contentDeliveryTail
            if (steeringReferences && !remoteSettled) await steeringReferences.checkAudience(nextOptions.signal)
            if (remoteSettled) return false
          } catch (error) {
            throw new SteeringFailure(error, false)
          }
          // Disconnect can clear the peer before the steering request rejects.
          const codex = activities.isCodexPeer()
          if (opening?.stream === handoff) opening.replayOnSteeringFailure = codex
          let restoreProjection: (() => void) | undefined
          let decide: ReturnType<typeof activities.beginSteering> | undefined
          let missingDirectory: LlmError | undefined
          const applyProjectionAtDispatch = (): void => {
            if (remoteSettled) throw new AcpPromptNotDispatchedError()
            if (steeringReferences && !steeringReferences.actorsAllowed()) throw new AcpPromptNotDispatchedError()
            missingDirectory = self.unavailableLocalWorkingDirectory(runtimeCwd)
            if (missingDirectory) throw missingDirectory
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
            decide = activities.beginSteering(codex)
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
              decide?.('promptRequired')
            }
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
            const ack = runtime.steer(nextPrompt.content, applyProjectionAtDispatch, nextPrompt.projection)
            // A lost ACK must not strand a settled Codex stream. Never certify
            // replacement instructions or retry the prompt on an unknown result.
            const outcome = codex
              ? await Promise.race([
                  ack.then((value) => {
                    // Resolve at ACK observation, before the race continuation.
                    if (remoteSettled && decide) return 'terminal' as const
                    if (value === 'promptRequired') restoreProjection?.()
                    else decide?.(value)
                    return value
                  }),
                  prompting.then(() => 'terminal' as const),
                ])
              : await ack
            if (outcome === 'terminal') return decide !== undefined
            result = outcome
          } catch (error) {
            // From the point the RPC is invoked, rejection no longer proves
            // whether the Agent accepted the injected prompt. Only the concrete
            // connection marker can prove it failed before SDK dispatch.
            const remoteRequestSent = !(error instanceof AcpSteeringRequestError) || error.remoteRequestSent
            if (!remoteRequestSent) restoreProjection?.()
            else {
              decide?.('unknown')
              hostInstructionOutcome = 'failed'
              updateDeliveredHostInstructions()
            }
            throw new SteeringFailure(missingDirectory ?? error, remoteRequestSent)
          }
          if (result === 'injected' && restoreProjection === undefined) {
            hostInstructionOutcome = 'failed'
            updateDeliveredHostInstructions()
            throw new SteeringFailure(new Error('ACP steering runtime did not confirm its dispatch boundary'), true)
          }
          if (result !== 'injected') {
            if (!codex) restoreProjection?.()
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
          activities.onUpdate,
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
            onDelegationBlocked,
            onReviewReply: activities.reviewReply,
            observePermission: activities.observePermission,
            ...(approvalActor(self.profileId, profile) !== undefined ? { reviewInput: () => reviewInput } : {}),
            projection: validatedPrompt.projection,
            hostBodySignal,
            ...(references && {
              recheckAccess: async (signal: AbortSignal) => {
                try {
                  await references.checkAudience(signal)
                } catch (error) {
                  // The dispatch ledger is armed by now. Retire exactly this unsent request.
                  throw new AcpPromptNotDispatchedError(
                    signal.aborted,
                    error instanceof LlmError && error.code === 'ACP_SESSION_REFERENCE_DENIED'
                      ? { message: error.message }
                      : undefined,
                  )
                }
              },
            }),
            ...(self.executionHost() === 'local' ||
            references ||
            verifyDispatchModel ||
            verifyFirstOptions ||
            verifyMemberMode ||
            imFence ||
            launchScopes.length ||
            transferring ||
            verifiedLaunch ||
            verifyHistoryTarget
              ? {
                  beforeDispatch: () => {
                    if (references && !references.actorsAllowed()) throw new AcpPromptNotDispatchedError()
                    self.assertLocalWorkingDirectory(runtimeCwd, true)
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
          const settling = terminalSettlement.settle()
          try {
            // Let the first short, foreground local batch finish even when the
            // remote prompt was cancelled. Only a retained background retry is
            // a cancellable wait; a successful known-terminal settle must land
            // before the aborted consumer returns.
            return await settling
          } catch (error) {
            if (!(error instanceof AcpLocalSettlementError)) throw error
            await waitForKnownTerminalSettlement()
            return terminalSettlement.committed()
          }
        }
        const finishMessage = () => {
          if (!remoteSettled) {
            remoteSettled = true
            activities.finishMessage()
          }
          return contentDeliveryTail
        }
        const handlePromptResponse = async (
          response: acp.PromptResponse,
          settlementAlreadyComplete = false,
        ): Promise<void> => {
          const delivery = finishMessage()
          stopWatchingInput?.()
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
            await delivery
            activities.finishExternalDelegations()
            if (historyNotice)
              activities.scheduleActivity({
                activityId: 'history-continuation',
                kind: 'other',
                status: 'completed',
                presentation: hostLocale(self.hostRoot)?.startsWith('zh')
                  ? '已建立新的 Agent 会话，根据 DSH 历史继续。'
                  : 'Started a new Agent session with context from DSH history.',
              })
            activities.settleRunningActivities()
            await activities.written()
            // Keep the native turn open until the known terminal response has
            // been durably settled. A local write failure waits on its retained
            // task; it never turns the already completed ACP prompt into recovery.
            const committedBinding = settlementAlreadyComplete
              ? terminalSettlement.committed()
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
                activities.externalDelegations.length === 0 ||
                committedBinding === undefined ||
                self.projectExternalDelegation === undefined
              )
                return
              const binding = committedBinding
              const projectBatch: Parameters<NonNullable<typeof self.projectExternalDelegation>>[0] = async (
                project,
              ) => {
                for (const delegation of activities.externalDelegations) {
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
                      activities.scheduleActivity({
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
                    activities.scheduleActivity({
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
                await activities.written()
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
                    ...(runtime.historyForkPoint?.kind === 'cursor' ||
                    runtime.historyForkPoint?.kind === 'codex-message'
                      ? { historyForkPoint: runtime.historyForkPoint }
                      : effectiveRuntimeOf(self.profileId, profile) === 'antigravity'
                        ? {
                            antigravityForkPoint:
                              response.stopReason === 'end_turn' &&
                              !options.signal?.aborted &&
                              !promptSignal.aborted &&
                              !interruptedForInput &&
                              visibleContentEmitted &&
                              !blockedReasons.size &&
                              runtime.acpSessionId === continuationBinding.agentSessionId &&
                              continuationBinding.committedPromptOrdinal > 0 &&
                              antigravityPeer(
                                {
                                  runtime: effectiveRuntimeOf(self.profileId, self.readConfig()),
                                  descriptorId: continuationBinding.launchFingerprint.descriptorId,
                                  agent: continuationBinding.agent,
                                  protocolVersion: continuationBinding.protocolVersion,
                                },
                                runtime,
                              )
                                ? (runtime.historyForkPoint ?? null)
                                : null,
                          }
                        : {}),
                  }
            const metadataOnly = metadataWarnings?.matches()
            const hasReply = visibleContentEmitted && !metadataOnly
            const responseLocale =
              response.stopReason !== 'end_turn' || !hasReply || profileKind === 'devin' || verification?.matches()
                ? turnLocale()
                : undefined
            const reportedFinish = finishReason(
              response.stopReason,
              responseLocale,
              response.stopReason === 'refusal' && isCodeBuddyConnection(profile, runtime.agentInfo?.name)
                ? response
                : undefined,
            )
            let responseFinish =
              interruptedForInput && options.signal?.aborted !== true && reportedFinish.kind !== 'error'
                ? { kind: 'stop' as const }
                : reportedFinish
            if (
              response.stopReason === 'end_turn' &&
              verification?.matches() &&
              !interruptedForInput &&
              !promptSignal.aborted &&
              !options.signal?.aborted &&
              !blockedReasons.size &&
              !teammateReportConfirmed &&
              !turnConclusionConfirmed
            ) {
              responseFinish = {
                kind: 'error',
                failure: {
                  code: 'ACP_VERIFICATION_REQUIRED',
                  message: /^zh(?:[-_]|$)/i.test(responseLocale ?? '')
                    ? 'Antigravity 只返回了验证提示。请在 Antigravity 中完成验证，并在重试前检查已执行的操作。'
                    : 'Antigravity only returned a verification notice. Please verify in Antigravity and check for any completed actions before retrying.',
                },
              }
            }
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
              try {
                if (response.stopReason !== 'cancelled') blockedMember?.recordBlockedReply?.(delegationBlock)
              } catch {
                self.log?.('dsh-acp could not track the delegated approval notice', { operation: 'permission' })
              }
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
            const failedTools = activities.failedTools()
            const hasFailedTool = failedTools.length > 0
            const hasDeliveredPlan =
              response.stopReason === 'end_turn' &&
              !hasIm &&
              session?.publishPlan !== undefined &&
              session.header?.origin !== 'subagent' &&
              !hasFailedTool &&
              !delegationBlock &&
              !promptSignal.aborted &&
              options.signal?.aborted !== true &&
              activities.hasVisiblePlan(currentAnchor)
            const hasMissingDevinFollowUp =
              visibleContentEmitted &&
              response.stopReason === 'end_turn' &&
              profileKind === 'devin' &&
              failedTools.some((activity) => {
                const owner = activities.ownerOf(activity.activityId)
                if (owner !== currentAnchor || !activity.activityId.startsWith('tool:')) return false
                const start = activities.toolStart(activity.activityId.slice('tool:'.length))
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
              !hasReply &&
              !interruptedForInput &&
              !hasCompletedReport &&
              !hasConcludedTurnTool &&
              !hasSuccessfulToolResult &&
              !hasDeliveredPlan
                ? {
                    kind: 'error' as const,
                    failure: {
                      code: delegationBlock ? 'ACP_DELEGATED_INPUT_REQUIRED' : 'ACP_NO_VISIBLE_RESPONSE',
                      message:
                        delegationBlock ??
                        ((response.stopReason === 'end_turn'
                          ? approvalFailureMessage(isChinese, activities.approvalFailure(currentAnchor, failedTools))
                          : undefined) ?? emptyResponseMessage(isChinese, hasFailedTool)) +
                          (metadataOnly ? '\n' + localizedFailure(codexMissingMetadata, isChinese) : ''),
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
            activities.settleRunningActivities()
            await activities.written()
            if (changedWorkingDirectory !== undefined && error instanceof LlmError) {
              failure = error
              return
            }
            if (terminalSettlementSignal.aborted) {
              // Even if response projection failed before the first settle
              // call, this confirmed remote terminal still needs a retained
              // local task. Start/retain it without making Stop wait for I/O.
              if (!terminalSettlement.started()) void terminalSettlement.settle().catch(() => undefined)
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
              if (!terminalSettlement.started()) void terminalSettlement.settle().catch(() => undefined)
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
        const prompting: Promise<void> = promptResult.then(handlePromptResponse, async (error: unknown) => {
          const delivery = finishMessage()
          hostInstructionOutcome = 'failed'
          updateDeliveredHostInstructions()
          stopWatchingInput?.()
          stopWatchingDirectory?.()
          await delivery.catch(() => undefined)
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
                await writeUnsupportedChunkAudit()
                activities.finishExternalDelegations()
                activities.settleRunningActivities()
                await activities.written()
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
              await terminalSettlement.settle()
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
          await writeUnsupportedChunkAudit()
          activities.finishExternalDelegations()
          activities.settleRunningActivities()
          await activities.written()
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
              await terminalSettlement.settle()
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
              const committedBinding = await terminalSettlement.settle()
              if (managedTurn && committedBinding) {
                try {
                  await managedTurn.recordFailure(durableSidecar, sessionKey, committedBinding)
                  self.controlsChanged?.(sessionKey)
                } catch {
                  self.log?.('Failed to save the ACP model response failure')
                }
              }
              retainHealthyRuntimeAfterNotDispatched = true
              const zh = turnLocale()?.toLowerCase().startsWith('zh') ?? false
              const message = requestFailureMessage(error.cause, error.code, zh, {
                peer: runtime.agentInfo?.name,
                quotaWindow: error.quotaWindow,
                streamRetryAt: usageClock?.anchor === currentAnchor ? usageClock.clock : undefined,
                approvalRetryAt: () => {
                  const review = activities.approvalFailure(currentAnchor)
                  return review?.kind === 'usageLimit' ? review.retryAt : undefined
                },
                internalFallback: () => approvalFailureMessage(zh, activities.approvalFailure(currentAnchor)),
              })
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
            self.recovery.remember(disconnectedBinding ? { ...recoveryState, cause: 'load-failed' } : recoveryState)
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
            if (
              failure instanceof AcpDisconnectedError ||
              (failure instanceof AcpClientError &&
                failure.kind === 'auth_required' &&
                failure.cause instanceof RequestError)
            ) {
              const zh = turnLocale()?.toLowerCase().startsWith('zh') ?? false
              if (failure instanceof AcpDisconnectedError)
                throw LlmError.fromFailure(
                  { message: zh ? disconnectedAfterSend.zh : disconnectedAfterSend.en, code: failure.code },
                  { cause: failure },
                )
              const why = signInFailureHint(failure.cause as RequestError, zh)
              const advice = zh
                ? '请求已发出，无法确认 Agent 在认证失败前做了哪些操作。不会自动重发，请先核对文件和任务记录。'
                : ' The request was sent. The Agent may have acted before authentication failed. It will not be resent automatically. Check your files and task history first.'
              throw LlmError.fromFailure({ message: why + advice, code: failure.code }, { cause: failure })
            }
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
        if (toolsUnavailable(error)) throw toolStartupFailure(error, self.hostRoot)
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

  private assertLocalWorkingDirectory(cwd: string, atDispatch = false): void {
    const unavailable = this.unavailableLocalWorkingDirectory(cwd)
    if (unavailable) throw atDispatch ? new AcpPromptNotDispatchedError(false, 'working-location') : unavailable
  }

  /** A live subprocess may retain an OS handle to a directory which has moved away from the saved path. */
  private unavailableLocalWorkingDirectory(cwd: string): LlmError | undefined {
    if (this.executionHost() !== 'local') return undefined
    try {
      if (fs.statSync(cwd).isDirectory()) return undefined
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code
      if (code !== 'ENOENT' && code !== 'ENOTDIR') return undefined
    }
    const message = hostLocale(this.hostRoot)?.startsWith('zh')
      ? `原工作目录已不存在。请将其恢复到 ${cwd} 后继续此会话。`
      : `The original working directory is unavailable. Restore it at ${cwd} to continue this conversation.`
    return LlmError.fromFailure({ message, code: 'ACP_SESSION_CWD_UNAVAILABLE' })
  }

  private executionHost(): 'local' | 'unidentified' {
    return this.subprocess.ok && this.subprocess.seam?.localExecution === true ? 'local' : 'unidentified'
  }

  private matchesExecutionHost(binding: AcpBindingData): boolean {
    return binding.executionHost === undefined || binding.executionHost === this.executionHost()
  }

  private launchIdentity(profile: AcpStubAgentConfig) {
    return profileLaunchIdentityHash(this.profileId, profile, process.env, this.executionHost() === 'local')
  }

  private launchFingerprint(profile: AcpStubAgentConfig) {
    return acpLaunchFingerprint({
      profileId: this.profileId,
      config: profile,
      localExecution: this.executionHost() === 'local',
    })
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
    this.recovery.assertHostIdle(sessionId, true)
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
    this.recovery.assertHostIdle(sessionId, true)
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
      this.recovery.remember({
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
    this.recovery.clear(sessionId)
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
      readonly explicitRetry?: 'retry-original'
    } = {},
  ): Promise<LaunchRestoreResult> {
    const session = this.sessionOf(sessionId)
    const owner = session?.identity ?? session
    const store = this.sidecar
    const fingerprint = await this.launchFingerprint(profile)
    const generation = this.launchIdentity(profile)
    const targetKey = `${sessionId}:${generation}`
    const bindingKey = modeIntentBindingKey(binding)
    if (!session || !owner || !store || !this.subprocess.ok)
      throw launchRestoreUnavailable('The original ACP session, profile or subprocess host is unavailable.')
    this.assertLocalWorkingDirectory(this.canonicalCwd(session.workingDirectory))
    const state = await store.readRecoveryState(sessionId as never)
    if (
      !permitsLaunchVerification(state, sessionId, binding, options.disconnectedDispatchKey, options.explicitRetry) ||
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
      return await this.recovery.block(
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
      this.recovery.assertHostIdle(sessionId)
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
        const plans = stagePlanReplay(sessionId, binding, store, this.sessionOf(sessionId))
        let method: 'resumed' | 'loaded'
        try {
          method = await runtime.restoreForLaunchEdit(binding, lifetime.signal, assertCurrent, plans.observe)
        } catch (error) {
          assertCurrent()
          if (toolsUnavailable(error)) throw toolStartupFailure(error, this.hostRoot)
          const sender = this.handoffs.get(sessionId)
          if (
            error instanceof AcpRestoreUnsupportedError &&
            operation.allowHistoryContinuation &&
            !requiresNativeWindowsRestore(binding.launchFingerprint, fingerprint) &&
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
          return await this.recovery.block(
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
          options.explicitRetry,
        )
        assertCurrent()
        runtime.commitLaunchRestore()
        this.runtimes.set(targetKey, runtime)
        this.runtimeOwners.set(runtime, owner)
        this.runtimeBindings.set(runtime, replacement)
        this.replacedBindingKeys.set(runtime, bindingKey)
        retained = true
        if (method === 'loaded') await plans.commit(this.log)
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
        active.targetKey !== `${sessionId}:${this.launchIdentity(profile)}`
      )
        throw launchRestoreUnavailable('The ACP session or its launch settings changed during recovery.')
      if ((await active.completion).kind !== 'restored')
        throw launchRestoreUnavailable('The Agent does not support native session recovery.')
      return
    }
    return this.runRecoveryOperation(sessionId, (assertCurrent) => this.retryOriginalCurrent(sessionId, assertCurrent))
  }

  private async retryOriginalCurrent(sessionId: string, assertCurrent: () => void): Promise<void> {
    this.recovery.assertHostIdle(sessionId, true)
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
    this.assertLocalWorkingDirectory(cwd)
    const priorRecovery = await this.sidecar.readRecoveryState(sessionId as never)
    assertCurrent()
    if (priorRecovery?.lastUserAction === 'rebind-blank')
      throw launchRestoreUnavailable('The user has already selected a blank Agent binding.')
    if (binding.canonicalCwd === cwd && !acpLaunchFingerprintsCompatible(binding.launchFingerprint, fingerprint)) {
      if (
        this.handoffs.has(sessionId) &&
        !this.launchRestores.has(sessionId) &&
        this.handoffs.get(sessionId)?.generation?.id !== this.launchIdentity(profile)
      )
        throw LlmError.fromFailure({ message: 'An ACP request is still active.', code: 'ACP_RECOVERY_REQUIRED' })
      // A manual retry may verify the original session under a compatible
      // launcher. Record crash uncertainty first, never mark it retried until
      // the exact session, launch, binding and guard are verified together.
      let gate = priorRecovery
      if ((!gate || gate.kind === 'healthy') && (await this.sidecar.hasUncertainDispatch(sessionId as never))) {
        await this.sidecar.blockUnconfirmedAutoResume(sessionId as never)
        gate = await this.sidecar.readRecoveryState(sessionId as never)
        assertCurrent()
      }
      const result = await this.recoverEditedLaunch(sessionId, binding, profile, {
        assertCurrent,
        explicitRetry: 'retry-original',
        ...((hasReconnectableDispatch(gate) ||
          (gate?.kind === 'outcome-unknown' && gate.cause === 'dispatch-unconfirmed')) && {
          disconnectedDispatchKey: gate.disconnectedDispatchKey,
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
    this.recovery.assertHostIdle(sessionId, true)
    const generation: ProfileGeneration = {
      id: this.launchIdentity(profile),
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
      const plans = stagePlanReplay(sessionId, binding, this.sidecar, session)
      const method = await runtime.restore(binding, undefined, plans.observe)
      assertCurrent()
      if (this.runtimes.get(runtimeKey) !== runtime) throw new Error('ACP session was disposed during recovery')
      if (runtime.acpSessionId !== binding.agentSessionId)
        throw new Error('The Agent did not restore the original session ID')
      verifiedOriginal = true
      await this.sidecar.commitOriginalReconnect(sessionId as never, binding, priorRecovery, pendingKey, method)
      assertCurrent()
      if (method === 'loaded') await plans.commit(this.log)
      assertCurrent()
      this.runtimeBindings.set(runtime, binding)
      await this.persistRuntimeSnapshot(sessionId, runtime)
      assertCurrent()
      this.continuity.executionOwners.clear(sessionId)
      this.continuity.executionOwners.clearRecoveryFallback(sessionId)
      this.recovery.clear(sessionId)
    } catch (error: unknown) {
      await this.releaseRuntime(runtimeKey, runtime)
      // A retired recovery has no authority to overwrite its replacement's
      // durable state, even when the old restore finishes with an error.
      assertCurrent()
      if (toolsUnavailable(error)) throw toolStartupFailure(error, this.hostRoot)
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
        this.recovery.remember(recoveryFailure)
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
    const source = enabled && profile && approvalActor(this.profileId, profile)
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
    this.forkGrants.clear()
    // A disposable model probe can still be waiting on an ACP request.
    // Start draining it now while stopping live conversations independently.
    const probesClosed = this.models.close().catch((error: unknown) => {
      failures.push(error)
    })
    const reviewsClosed = this.approvalReview?.close()
    this.sessionOperationControllers.clear()
    const retireSettlement = this.settlementOwnerDisposer
    this.settlementOwnerDisposer = undefined
    const handoffs = [...this.handoffs.entries()]
    for (const [key, owner] of handoffs) {
      this.dispatch.detach(key, owner)
      try {
        owner.stream.cancel?.()
      } catch {
        /* continue retiring the remaining owners */
      }
    }
    this.handoffs.clear()
    this.recovery.closeAdmission()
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
          this.continuity.executionOwners.retain(key.slice(0, key.lastIndexOf(':')), runtime)
          try {
            await runtime.close()
          } finally {
            // Bounded transport teardown is not completion of accepted Host
            // tools. Keep this profile's sink and writer until those finish.
            await runtime.waitForHostCallsSettled?.()
            this.continuity.executionOwners.retain(key.slice(0, key.lastIndexOf(':')), runtime)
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
    await probesClosed
    if (failures.length > 0) throw new AggregateError(failures, 'ACP profile cleanup failed')
  }

  private async releaseRuntime(key: string, runtime: AcpProfileRuntime): Promise<void> {
    // An old asynchronous failure must not evict a replacement with the same key.
    if (this.runtimes.get(key) !== runtime) return
    this.continuity.executionOwners.retain(key.slice(0, key.lastIndexOf(':')), runtime)
    this.runtimes.delete(key)
    const sessionId = key.slice(0, key.lastIndexOf(':'))
    if (!this.runtimeForSession(sessionId)) this.reviewActivity.forget(sessionId)
    this.controlsChanged?.(sessionId)
    await runtime.close().catch(() => undefined)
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
      onNativeCommandsChanged: () => {
        if (runtime && this.runtimeForSession(sessionId) === runtime) this.controlsChanged?.(sessionId)
      },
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
    const provider = `acp-${this.profileId}`
    const session = this.sessionOf(sessionId)
    // Discovery identifies the configured peer before a conversation advertises plan-only delivery.
    const probe = runtime === 'codex' ? this.probeSnapshot(provider) : undefined
    const enablePlanUpdates =
      probe?.result.kind === 'ok' &&
      probe.result.agentInfo?.name === '@agentclientprotocol/codex-acp' &&
      probe.key === acpProbeConfigKey(profile) &&
      this.sidecar?.applyPlanActivity !== undefined &&
      session?.publishPlan !== undefined &&
      session.firstTurnAcpRoute?.(provider) === true &&
      !this.hostRoot?.get('im')?.sessions.get(sessionId)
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
    const diagnosticTrace = this.hostRoot?.get('acpLiveDiagnostics')
    return {
      profileId: this.profileId,
      diagnosticDshSessionId: sessionId,
      effectiveRuntime: runtime,
      ...(enablePlanUpdates && { enablePlanUpdates: true }),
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
          (!this.hostRoot || hasLocalToolHost(this.hostRoot, sessionId)) &&
          current !== undefined &&
          this.launchIdentity(current) === this.launchIdentity(profile)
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
          {
            ...(selected && { projectDirectory: cwd }),
            subprocess: processSeam,
            signal: this.settlementCloseController.signal,
          },
        )
      },
      createFileSystemHandlers: createAcpFileSystemFactory({
        profileId: this.profileId,
        ...(session && { observations: localFileObservations(session.identity ?? session) }),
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
      ...profilePermissionHandlers(sessionId, profile, runtime, {
        ...(diagnosticTrace && { diagnosticTrace }),
        questions: () => this.resolveQuestions?.(sessionId),
        reviewScope: () => this.approvalReview,
        reviewModels: () => checkedReviewModels('devin', profile, this.probeSnapshot(`acp-${this.profileId}`)),
        reviewActivity: this.reviewActivity,
        sidecar: this.sidecar,
        log: this.log,
      }),
    }
  }
}
