import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import type { AcpAgentConfig } from '../../contract/agent-config.ts'
import type { ApprovalReviewDecision } from '../../contract/approval-review.ts'

export interface ApprovalReviewRequest extends ReviewInput {
  readonly profile: Pick<AcpAgentConfig, 'command' | 'args' | 'env'>
}

export interface ReviewInput {
  readonly inference?: ReviewInferenceObserver
  readonly model: string
  readonly task: string
  readonly toolCall: ToolCallUpdate
  readonly locale: string | undefined
  readonly signal: AbortSignal
  /** Recheck ownership after process startup, immediately before disclosing this task to the model. */
  readonly beforeInference?: () => Promise<void>
}

export interface ReviewInferenceObserver {
  /** The local transport accepted the request for sending. Provider receipt and usage are reported separately. */
  requestAttempt(): void
  usage(counts: { inputTokens: number; outputTokens: number; totalTokens: number }): void
}

export interface ApprovalReviewBackend {
  review(request: ApprovalReviewRequest): Promise<ApprovalReviewDecision>
  dispose(): Promise<void>
}
