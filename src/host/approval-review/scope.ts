import { matchesAgentPeer } from '../../contract/agent-peer.ts'
import type * as acp from '@agentclientprotocol/sdk'
import { withReviewSignal } from './deadline.ts'
import { APPROVAL_REVIEW_POLICY_VERSION } from './decision.ts'
import { DevinReviewer } from './devin/reviewer.ts'
import { ClaudeReviewer } from './claude/index.ts'
import { CodeBuddyReviewer } from './codebuddy/index.ts'
import { CodexReviewer } from './codex/index.ts'
import { cliReviewer, reviewModelValidators, type CliReviewer } from '../../contract/review-cli.ts'
import type { ReviewSource } from '../../contract/review-source.ts'
import type { NativeReviewBinding } from './native.ts'
import type { ReviewerFailure } from './session-activity.ts'
import { OpenCodeReviewer } from './opencode/reviewer.ts'
import { verifyOpenCodeActorOrigin } from './opencode/review-config.ts'
import type { ApprovalReviewBackend, ReviewInferenceObserver, ReviewInput } from './backend.ts'
import { isOpenCodeReviewTool } from '../../contract/opencode-review.ts'
import { acpDeclaredModelRoute } from '../../contract/model-selection.ts'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import {
  ApprovalReviewError,
  approvalActor,
  supportsLocalApprovalReview,
  type ReviewAgent,
  type ReviewHighRiskAction,
} from '../../contract/approval-review.ts'
import {
  confirmPermissionResponse,
  discardPermissionResponse,
  type AcpNativePermissionBridgeDeps,
} from '../../domain/policy/permissions.ts'
import { reviewIdentity } from '../../domain/session/review-identity.ts'
import { profileLaunchIdentityHash } from '../../domain/session/launch-fingerprint.ts'
import type { SubprocessSeam } from '../../runtime/process/subprocess.ts'
import type { AcpPermissionReviewContext } from '../../runtime/session/session-runtime.ts'

type ReviewSettings = Pick<AcpNativePermissionBridgeDeps, 'riskReviewer' | 'humanReviewOnly'>
type Handler = (settings: ReviewSettings, signal: AbortSignal) => Promise<acp.RequestPermissionResponse>

/** The registry resolves the user's choice against the currently registered launch identity. */
export interface ReviewDestination {
  readonly includeClaude?: boolean
  readonly profileId: string
  readonly model: string
  readonly identity: string
  readonly native?: NativeReviewBinding | undefined
  readonly profile: AcpAgentConfig | undefined
  readonly checkedModels: () => readonly { readonly id: string }[] | undefined
}

export type TrackPermissionReview = (
  signal: AbortSignal,
  requestId: string | undefined,
  reviewer: ReviewSource,
) => {
  readonly inference?: ReviewInferenceObserver
  finish(failure?: ReviewerFailure): void
}

interface ReviewRoute {
  readonly highRiskAction: ReviewHighRiskAction
  readonly actor: ReviewAgent
  readonly actorIdentity: string
  readonly reviewer: ReviewSource | undefined
  readonly reviewerId: string
  readonly reviewerIdentity: string
  readonly native?: NativeReviewBinding | undefined
  readonly profile: AcpAgentConfig | undefined
  readonly model: string
  readonly checkedModels: ReviewDestination['checkedModels'] | undefined
  readonly lifetime: AbortController
  worker?: ApprovalReviewBackend
}

/** One business profile owns its permission lifetimes, even when another profile supplies the reviewer. */
export class ApprovalReviewScope {
  private active: ReviewRoute | undefined
  private readonly pending = new Set<Promise<unknown>>()

  constructor(
    private readonly id: string,
    private readonly spawnReviewer: (agent: CliReviewer) => ApprovalReviewBackend,
    private readonly warn: (message: string) => void,
    private readonly localExecution = true,
    private readonly verifyActorOrigin = verifyOpenCodeActorOrigin,
  ) {}

  static forProfile(id: string, seam: SubprocessSeam, warn: (message: string) => void): ApprovalReviewScope {
    return new ApprovalReviewScope(
      id,
      (agent) => {
        switch (agent) {
          case 'devin':
            return new DevinReviewer(seam, warn)
          case 'opencode':
            return new OpenCodeReviewer(seam, warn)
          case 'claude':
            return new ClaudeReviewer(seam, warn)
          case 'codex':
            return new CodexReviewer(seam, warn)
          case 'codebuddy':
            return new CodeBuddyReviewer(seam, warn)
        }
      },
      warn,
      seam.localExecution === true,
    )
  }

  get enabled(): boolean {
    return this.active !== undefined
  }

  get actor() {
    return this.active?.actor
  }

  get reviewModel(): string | undefined {
    return this.active?.model || undefined
  }

  get reviewerUnavailable(): boolean {
    return this.active !== undefined && (!this.active.reviewer || this.modelMissing(this.active))
  }

  private modelMissing(route: ReviewRoute, legacyModels?: readonly { readonly id: string }[]) {
    if (route.native) return !route.native.current()
    if (route.profile && reviewIdentity(route.reviewerId, route.profile) !== route.reviewerIdentity) return true
    const models = route.checkedModels ? route.checkedModels() : legacyModels
    return !!route.model && models !== undefined && !models.some((m) => m.id === acpDeclaredModelRoute(route.model))
  }

  configure(
    profile: AcpAgentConfig | undefined,
    model: string | undefined,
    destination?: ReviewDestination,
    highRiskAction: ReviewHighRiskAction = 'ask',
  ): boolean {
    const candidate = profile && approvalActor(this.id, profile)
    const actor = candidate === 'claude' && destination?.includeClaude !== true ? undefined : candidate
    const actorIdentity =
      profile && actor && model !== undefined ? profileLaunchIdentityHash(this.id, profile) : undefined
    const reviewerId = destination?.profileId ?? this.id
    const reviewerProfile = destination === undefined ? profile : destination.profile
    const reviewerIdentity = destination?.identity ?? actorIdentity
    const reviewer = destination?.native
      ? 'dsh'
      : reviewerProfile && reviewerIdentity === reviewIdentity(reviewerId, reviewerProfile)
        ? cliReviewer(reviewerId, reviewerProfile)
        : undefined
    const previous = this.active
    if (
      previous &&
      previous.actorIdentity === actorIdentity &&
      previous.reviewerId === reviewerId &&
      previous.reviewerIdentity === reviewerIdentity &&
      previous.reviewer === reviewer &&
      previous.model === model &&
      previous.highRiskAction === highRiskAction &&
      Boolean(previous.checkedModels) === Boolean(destination)
    )
      return false
    this.active =
      actor && actorIdentity && reviewerIdentity && model !== undefined
        ? {
            actor,
            highRiskAction,
            actorIdentity,
            reviewer,
            reviewerId,
            reviewerIdentity,
            profile: reviewerProfile,
            native: destination?.native,
            model,
            checkedModels: destination?.checkedModels,
            lifetime: new AbortController(),
          }
        : undefined
    if (previous) {
      previous.lifetime.abort()
      if (previous.worker)
        this.track(previous.worker.dispose().catch(() => this.warn('ACP review process cleanup failed')))
    }
    return previous !== this.active
  }

  handle(
    profile: AcpAgentConfig,
    context: AcpPermissionReviewContext,
    locale: string | undefined,
    promptSignal: AbortSignal,
    handler: Handler,
    checkedDevinModels?: readonly { readonly id: string }[],
    trackReview?: TrackPermissionReview,
  ): Promise<acp.RequestPermissionResponse> {
    const active = this.active
    if (!active) return handler({}, promptSignal)
    const signal = AbortSignal.any([promptSignal, active.lifetime.signal])
    const respond = (settings: ReviewSettings) =>
      this.track(
        handler(settings, signal).then((result) =>
          confirmPermissionResponse(result, () => !signal.aborted && context.current())
            ? result
            : discardPermissionResponse(result),
        ),
      )
    const task = context.task()
    const model = active.model || context.sessionModel
    const operation = active.actor === 'claude' ? context.claudeOperation : context.toolCall
    if (!operation || context.humanOnly || (active.actor === 'opencode' && !isOpenCodeReviewTool(operation.name)))
      return respond({ humanReviewOnly: true })
    if (
      !task ||
      !this.localExecution ||
      !supportsLocalApprovalReview(process.platform) ||
      profileLaunchIdentityHash(this.id, profile) !== active.actorIdentity ||
      !model ||
      !matchesAgentPeer(active.actor, context.agent) ||
      (active.actor === 'opencode' && !context.verifiedActorCwd)
    )
      return respond({ humanReviewOnly: 'review-unavailable' })
    const reviewer = active.reviewer
    const reviewerProfile = active.profile
    if (
      !reviewer ||
      (reviewer === 'dsh' ? !active.native : !reviewerProfile || !reviewModelValidators[reviewer](model)) ||
      this.modelMissing(active, checkedDevinModels)
    )
      return respond({ humanReviewOnly: 'review-model-unavailable' })

    const riskReviewer: NonNullable<ReviewSettings['riskReviewer']> = {
      highRiskAction: active.highRiskAction,
      actor: active.actor,
      actorProfileId: this.id,
      actorIdentity: active.actorIdentity,
      agent: reviewer,
      reviewProfileId: active.reviewerId,
      reviewIdentity: active.reviewerIdentity,
      model,
      policyVersion: APPROVAL_REVIEW_POLICY_VERSION,
      toolCall: operation,
      ...(context.intentCurrent && { intentCurrent: context.intentCurrent }),
      modelAvailable: () => !this.modelMissing(active, checkedDevinModels),
      review: async (toolCall, _signal, requestId) => {
        const actorCwd = active.actor === 'opencode' ? context.verifiedActorCwd : undefined
        const assertCurrent = () => {
          signal.throwIfAborted()
          if (!context.current() || context.intentCurrent?.() === false)
            throw new ApprovalReviewError('review-unavailable')
          if (this.modelMissing(active, checkedDevinModels)) throw new ApprovalReviewError('model-unavailable')
        }
        assertCurrent()
        let actorUnavailable = false
        const verifyActor = async () => {
          assertCurrent()
          if (actorCwd) {
            try {
              await this.verifyActorOrigin(profile, actorCwd)
            } catch (error) {
              actorUnavailable = true
              throw error
            }
          }
          assertCurrent()
        }
        const activity = trackReview?.(signal, requestId, reviewer)
        let failure: Parameters<ReturnType<TrackPermissionReview>['finish']>[0]
        try {
          const input: ReviewInput = {
            task,
            model,
            toolCall,
            locale,
            signal,
            beforeInference: verifyActor,
            ...(activity?.inference && { inference: activity.inference }),
          }
          const result =
            reviewer === 'dsh'
              ? await active.native!.review(input)
              : await (active.worker ??= this.spawnReviewer(reviewer)).review({ ...input, profile: reviewerProfile! })
          if (actorCwd) await withReviewSignal(AbortSignal.any([signal, AbortSignal.timeout(20_000)]), verifyActor)
          else assertCurrent()
          return result
        } catch (error) {
          if (
            !actorUnavailable &&
            !signal.aborted &&
            context.current() &&
            context.intentCurrent?.() !== false &&
            error instanceof ApprovalReviewError &&
            (error.code === 'model-unavailable' ||
              error.code === 'review-unavailable' ||
              error.code === 'unverified-review-account' ||
              error.code === 'unverified-reviewer')
          )
            failure = error.code
          throw error
        } finally {
          activity?.finish(failure)
        }
      },
    }
    return respond({ riskReviewer })
  }

  async close(): Promise<void> {
    this.configure(undefined, undefined)
    await Promise.allSettled([...this.pending])
  }

  private track<T>(operation: Promise<T>): Promise<T> {
    this.pending.add(operation)
    const release = () => this.pending.delete(operation)
    void operation.then(release, release)
    return operation
  }
}
