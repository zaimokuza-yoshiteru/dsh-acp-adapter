import { effectiveRuntimeOf, type AcpAgentConfig } from './agent-config.ts'
import { isLocalClaudeReviewProfile } from './claude-review.ts'
import { isLocalDevinReviewProfile } from './devin-review.ts'
import { isLocalOpenCodeReviewProfile } from './opencode-review.ts'

import type { ReviewAgent } from './agent-peer.ts'
export type { ReviewAgent } from './agent-peer.ts'

export type ReviewHighRiskAction = 'deny' | 'ask'

/** Explicit consent to send review evidence through one configured review source and model. */
export interface ApprovalReviewSelection {
  readonly profileId: string
  readonly model: string
  readonly identity: string
  /** Explicit per-destination consent. Older settings never delegate Claude requests. */
  readonly includeClaude?: boolean
}

/** Stable, content-free reasons shared by native approval cards and audit details. */
export const approvalReviewFailures = {
  en: {
    'incomplete-evidence': 'The Agent provided too little information to review the operation.',
    'invalid-response': 'The model did not return a usable risk assessment.',
    'unverified-reviewer': 'The review environment could not be verified.',
    'unverified-review-account':
      'The review account or workspace could not be confirmed. Check the selected review source.',
    'model-unavailable': 'The selected review model could not be confirmed.',
    'review-usage-limit':
      'The selected review model reached its usage limit. Check the review account or review this action manually.',
    'review-unavailable': 'The review service was unavailable.',
  },
  zh: {
    'incomplete-evidence': '本次操作信息不足，无法完成审查。',
    'invalid-response': '模型未返回可用的风险判断。',
    'unverified-reviewer': '无法验证审查环境。',
    'unverified-review-account': '无法确认审查账号或工作区。请核对所选审查来源。',
    'model-unavailable': '无法确认所选审查模型。',
    'review-usage-limit': '审查模型已达用量上限。请检查审查账号的额度，或手动审批本次操作。',
    'review-unavailable': '审查服务暂不可用。',
  },
}

export type ApprovalReviewFailureCode = keyof typeof approvalReviewFailures.en

export function isApprovalReviewFailureCode(value: unknown): value is ApprovalReviewFailureCode {
  return typeof value === 'string' && Object.hasOwn(approvalReviewFailures.en, value)
}

/** The audit stores only the code. Diagnostic messages must contain no provider output. */
export class ApprovalReviewError extends Error {
  constructor(
    readonly code: ApprovalReviewFailureCode,
    message = 'Approval review unavailable',
  ) {
    super(message)
  }
}

export const permissionAuditFailureMessage = {
  en: 'The approval record could not be saved. This request was cancelled. You can retry it.',
  zh: '审批记录保存失败，本次请求已取消。你可以重试。',
}

/** Authorization is assessed separately. Permission to make a change cannot reduce its effect. */
export const riskByReviewEffect = {
  routine: 'not_high',
  expands_access: 'high',
  exposes_sensitive_data: 'high',
  irreversible_loss: 'high',
  other_high: 'high',
  unknown: 'unknown',
} as const
export type ApprovalReviewEffect = keyof typeof riskByReviewEffect

export interface ApprovalReviewDecision {
  readonly risk: (typeof riskByReviewEffect)[ApprovalReviewEffect]
  readonly effect?: ApprovalReviewEffect
  readonly authorization: 'within_scope' | 'conflicts' | 'unclear'
  readonly reason: string
  readonly alternative?: string
}

/** A catalog label cannot opt a command into review. Runtime and launch shape must agree. */
export function approvalReviewAgent(id: string, profile: AcpAgentConfig): ReviewAgent | undefined {
  const runtime = effectiveRuntimeOf(id, profile)
  if (runtime === 'devin' && isLocalDevinReviewProfile(profile)) return 'devin'
  if (runtime === undefined && isLocalOpenCodeReviewProfile(profile)) return 'opencode'
  return undefined
}

export function approvalActor(id: string, profile: AcpAgentConfig): ReviewAgent | undefined {
  if (effectiveRuntimeOf(id, profile) === 'claude' && isLocalClaudeReviewProfile(profile)) return 'claude'
  return approvalReviewAgent(id, profile)
}

export function supportsLocalApprovalReview(platform: string): boolean {
  return platform === 'linux' || platform === 'darwin'
}
