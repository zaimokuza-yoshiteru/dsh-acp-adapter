import {
  ApprovalReviewError,
  supportsLocalApprovalReview,
  type ApprovalReviewDecision,
} from '../../contract/approval-review.ts'
import type { SubprocessSeam } from '../../runtime/process/subprocess.ts'
import type { ApprovalReviewBackend, ApprovalReviewRequest } from './backend.ts'
import { reviewDeadline } from './deadline.ts'
import { reviewPrompt } from './decision.ts'

export type IsolatedReviewRequest = ApprovalReviewRequest & { readonly beforeInference: () => Promise<void> }

/** Each request starts its own process. Unload aborts and drains every in-flight worker. */
export abstract class IsolatedCliReviewer implements ApprovalReviewBackend {
  protected abstract accepts(request: ApprovalReviewRequest): boolean
  protected abstract run(request: IsolatedReviewRequest, prompt: string): Promise<ApprovalReviewDecision>
  private readonly lifetime = new AbortController()
  private readonly active = new Set<Promise<unknown>>()

  constructor(
    protected readonly subprocess: SubprocessSeam,
    protected readonly warn?: (message: string) => void,
  ) {}

  async review(request: ApprovalReviewRequest) {
    if (
      this.subprocess.localExecution !== true ||
      !supportsLocalApprovalReview(process.platform) ||
      !this.accepts(request)
    )
      throw new ApprovalReviewError('review-unavailable')
    request.signal.throwIfAborted()
    this.lifetime.signal.throwIfAborted()
    const prompt = reviewPrompt(request.task, request.toolCall, request.locale)
    const deadline = reviewDeadline(request.signal, this.lifetime.signal, 20_000)
    const work = this.run(
      { ...request, signal: deadline.signal, beforeInference: () => deadline.beforeInference(request.beforeInference) },
      prompt,
    )
    this.active.add(work)
    try {
      const decision = await work
      deadline.signal.throwIfAborted()
      return decision
    } catch (error) {
      deadline.signal.throwIfAborted()
      throw error instanceof ApprovalReviewError ? error : new ApprovalReviewError('review-unavailable')
    } finally {
      deadline.close()
      this.active.delete(work)
    }
  }

  async dispose() {
    this.lifetime.abort()
    await Promise.allSettled([...this.active])
  }
}
