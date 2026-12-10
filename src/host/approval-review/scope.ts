import { matchesAgentPeer } from '../../contract/agent-peer.ts'
import type * as acp from '@agentclientprotocol/sdk'
import { APPROVAL_REVIEW_POLICY_VERSION } from './decision.ts'
import { DevinReviewer } from './devin/reviewer.ts'
import { OpenCodeReviewer } from './opencode/reviewer.ts'
import { verifyOpenCodeActorOrigin } from './opencode/review-config.ts'
import type { ApprovalReviewBackend, ReviewInferenceObserver } from './backend.ts'
import { isOpenCodeReviewModel, isOpenCodeReviewTool } from '../../contract/opencode-review.ts'
import { acpDeclaredModelRoute } from '../../contract/model-selection.ts'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import {
  ApprovalReviewError,
  approvalReviewAgent,
  supportsLocalApprovalReview,
  type ReviewAgent,
  type ReviewHighRiskAction,
} from '../../contract/approval-review.ts'
import {
  discardPermissionResponse,
  validatePermissionResponse,
  type AcpNativePermissionBridgeDeps,
} from '../../domain/policy/permissions.ts'
import { profileLaunchIdentityHash } from '../../domain/session/launch-fingerprint.ts'
import type { SubprocessSeam } from '../../runtime/process/subprocess.ts'
import type { AcpPermissionReviewContext } from '../../runtime/session/session-runtime.ts'

type ReviewSettings = Pick<AcpNativePermissionBridgeDeps, 'riskReviewer' | 'humanReviewOnly'>
type Handler = (settings: ReviewSettings, signal: AbortSignal) => Promise<acp.RequestPermissionResponse>

/** The registry resolves the user's choice against the currently registered launch identity. */
export interface ReviewDestination {
  readonly profileId: string
  readonly model: string
  readonly identity: string
  readonly profile: AcpAgentConfig | undefined
  readonly checkedModels: () => readonly { readonly id: string }[] | undefined
}

export type TrackPermissionReview = (
  signal: AbortSignal,
  requestId: string | undefined,
  reviewer: ReviewAgent,
) => {
  readonly inference?: ReviewInferenceObserver
  finish(failure?: 'model-unavailable' | 'unverified-reviewer' | 'review-unavailable'): void
}

interface ReviewRoute {
  readonly highRiskAction: ReviewHighRiskAction
  readonly actor: ReviewAgent
  readonly actorIdentity: string
  readonly reviewer: ReviewAgent | undefined
  readonly reviewerId: string
  readonly reviewerIdentity: string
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
    private readonly spawnReviewer: (agent: ReviewAgent) => ApprovalReviewBackend,
    private readonly warn: (message: string) => void,
    private readonly localExecution = true,
    private readonly verifyActorOrigin = verifyOpenCodeActorOrigin,
  ) {}

  static forProfile(id: string, seam: SubprocessSeam, warn: (message: string) => void): ApprovalReviewScope {
    return new ApprovalReviewScope(
      id,
      (agent) => (agent === 'devin' ? new DevinReviewer(seam, warn) : new OpenCodeReviewer(seam, warn)),
      warn,
      seam.localExecution === true,
    )
  }

  get enabled(): boolean {
    return this.active !== undefined
  }

  get reviewModel(): string | undefined {
    return this.active?.model || undefined
  }

  get reviewerUnavailable(): boolean {
    return this.active !== undefined && (!this.active.reviewer || this.modelMissing(this.active))
  }

  private modelMissing(route: ReviewRoute, legacyModels?: readonly { readonly id: string }[]) {
    const models = route.checkedModels ? route.checkedModels() : legacyModels
    return !!route.model && models !== undefined && !models.some((m) => m.id === acpDeclaredModelRoute(route.model))
  }

  configure(
    profile: AcpAgentConfig | undefined,
    model: string | undefined,
    destination?: ReviewDestination,
    highRiskAction: ReviewHighRiskAction = 'ask',
  ): boolean {
    const actor = profile && approvalReviewAgent(this.id, profile)
    const actorIdentity =
      profile && actor && model !== undefined ? profileLaunchIdentityHash(this.id, profile) : undefined
    const reviewerId = destination?.profileId ?? this.id
    const reviewerProfile = destination === undefined ? profile : destination.profile
    const reviewerIdentity = destination?.identity ?? actorIdentity
    const reviewer =
      reviewerProfile && reviewerIdentity === profileLaunchIdentityHash(reviewerId, reviewerProfile)
        ? approvalReviewAgent(reviewerId, reviewerProfile)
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
          signal.aborted || !context.current() ? discardPermissionResponse(result) : validatePermissionResponse(result),
        ),
      )
    const task = context.task()
    const model = active.model || context.sessionModel
    if (context.humanOnly || (active.actor === 'opencode' && !isOpenCodeReviewTool(context.toolCall.name)))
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
      !reviewerProfile ||
      (reviewer === 'opencode' && !isOpenCodeReviewModel(model)) ||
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
      toolCall: context.toolCall,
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
        const worker = (active.worker ??= this.spawnReviewer(reviewer))
        const activity = trackReview?.(signal, requestId, reviewer)
        let failure: Parameters<ReturnType<TrackPermissionReview>['finish']>[0]
        try {
          const result = await worker.review({
            profile: reviewerProfile,
            task,
            model,
            toolCall,
            locale,
            signal,
            beforeInference: verifyActor,
            ...(activity?.inference && { inference: activity.inference }),
          })
          await verifyActor()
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
