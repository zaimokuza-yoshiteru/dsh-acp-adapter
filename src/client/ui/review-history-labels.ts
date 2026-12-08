import type { AcpReviewHistoryEntry } from '../../contract/review-history.ts'
import type { AcpLocaleKey } from './locales.ts'

export const reviewJudgmentLabel = {
  unrecorded: 'reviewNoJudgment',
  not_high: 'auditRiskNotHigh',
  high: 'auditRiskHigh',
  unknown: 'auditReviewEffectUnknown',
  timeout: 'auditStatusTimeout',
  error: 'auditStatusError',
  cancelled: 'auditStatusCancelled',
} satisfies Record<AcpReviewHistoryEntry['judgment'], AcpLocaleKey>

export const reviewScopeLabel = {
  within_scope: 'auditScopeAuthorized',
  conflicts: 'auditScopeConflict',
  unclear: 'auditScopeUnclear',
} satisfies Record<NonNullable<AcpReviewHistoryEntry['scope']>, AcpLocaleKey>

export const reviewReplyLabel = {
  unrecorded: 'reviewNoReply',
  allow_once: 'auditAllowOnce',
  reject_once: 'auditRejectOnce',
  allow_always: 'auditAllowAlways',
  reject_always: 'auditRejectAlways',
  selected: 'auditStatusSelected',
  cancelled: 'auditStatusCancelled',
  withdrawn: 'auditSummaryWithdrawn',
} satisfies Record<AcpReviewHistoryEntry['reply'], AcpLocaleKey>

export const reviewSourceLabel = {
  ai: 'aiApproval',
  approval: 'reviewSourceApproval',
  policy: 'reviewSourcePolicy',
  delegation: 'reviewSourceDelegation',
} satisfies Record<NonNullable<AcpReviewHistoryEntry['source']>, AcpLocaleKey>

export const reviewToolLabel = {
  read: 'reviewToolRead',
  edit: 'reviewToolEdit',
  delete: 'reviewToolDelete',
  move: 'reviewToolMove',
  search: 'reviewToolSearch',
  execute: 'reviewToolExecute',
  think: 'reviewToolThink',
  fetch: 'reviewToolFetch',
  switch_mode: 'reviewToolSwitchMode',
  other: 'reviewToolOther',
} satisfies Record<NonNullable<AcpReviewHistoryEntry['operation']>, AcpLocaleKey>
