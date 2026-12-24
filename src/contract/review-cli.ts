import type { Implementation } from '@agentclientprotocol/sdk'
import { effectiveRuntimeOf, type AcpAgentConfig } from './agent-config.ts'
import { matchesAgentPeer } from './agent-peer.ts'
import { approvalReviewAgent } from './approval-review.ts'
import { isClaudeReviewModel, isLocalClaudeReviewProfile } from './claude-review.ts'
import { CODEBUDDY_REVIEW_VERSION, isCodeBuddyReviewModel, isLocalCodeBuddyReviewProfile } from './codebuddy-review.ts'
import { isCodexReviewModel, isLocalCodexReviewProfile, supportsIsolatedCodexReview } from './codex-review.ts'
import { isDevinReviewModel } from './devin-review.ts'
import { isOpenCodeReviewModel } from './opencode-review.ts'
import type { ReviewSource } from './review-source.ts'

export type CliReviewer = Exclude<ReviewSource, 'dsh'>

/** Reviewer eligibility never changes which business sessions may delegate an approval. */
export function cliReviewer(id: string, profile: AcpAgentConfig): CliReviewer | undefined {
  const runtime = effectiveRuntimeOf(id, profile)
  if (runtime === 'claude' && isLocalClaudeReviewProfile(profile)) return runtime
  if (runtime === 'codex' && isLocalCodexReviewProfile(profile)) return runtime
  if (runtime === 'codebuddy' && isLocalCodeBuddyReviewProfile(profile)) return runtime
  return approvalReviewAgent(id, profile)
}

export function matchesReviewer(agent: CliReviewer, info: Implementation | null | undefined): boolean {
  switch (agent) {
    case 'codex':
      return info?.name === '@agentclientprotocol/codex-acp' && supportsIsolatedCodexReview(info.version)
    case 'claude':
      return info?.name === '@agentclientprotocol/claude-agent-acp'
    // CodeBuddy 2.191.3 omits agentInfo. Its separate CLI verifies the actual installation before use.
    case 'codebuddy':
      return info == null || (info.name === 'codebuddy-code' && info.version === CODEBUDDY_REVIEW_VERSION)
    default:
      return matchesAgentPeer(agent, info)
  }
}

export const reviewModelValidators = {
  devin: isDevinReviewModel,
  opencode: isOpenCodeReviewModel,
  claude: isClaudeReviewModel,
  codex: isCodexReviewModel,
  codebuddy: isCodeBuddyReviewModel,
} satisfies Record<CliReviewer, (id: unknown) => boolean>
