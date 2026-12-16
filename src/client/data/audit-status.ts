import type { AcpRecoveryView } from '../../contract/remote.ts'
import type { AcpRemoteLike } from './acp-remote.ts'

export function auditAccessDenied(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    (error.code === 'dsh-acp/user-rejected' ||
      error.code === 'remote-access/denied' ||
      error.code === 'dsh-acp/auth-required')
  )
}

export interface AuditRecoverySnapshot {
  readonly recovery: AcpRecoveryView
  readonly waitStage: 'human' | 'agent' | 'tool' | 'reconnect' | 'unknown'
}

/** A policy evaluation can finish automatically. Report a human wait only if the
 * same actionable interaction belongs to this session on both sides of the read. */
export async function readAuditRecovery(
  remote: Pick<AcpRemoteLike, 'recoverySnapshot'>,
  sessionId: string,
  pendingHuman?: (sessionId: string) => object | undefined,
): Promise<AuditRecoverySnapshot | null> {
  const seat = pendingHuman?.(sessionId)
  const result = await remote.recoverySnapshot(sessionId, true)
  if (!result.ok && auditAccessDenied(result.error)) throw result.error
  if (!result.ok || result.value.dshSessionId !== sessionId) return null
  const recovery = result.value
  const stage = recovery.waitStage
  if ((stage === 'permission' || stage === 'tool') && seat !== undefined && seat === pendingHuman?.(sessionId))
    return { recovery, waitStage: 'human' }
  return { recovery, waitStage: stage === 'agent' || stage === 'tool' || stage === 'reconnect' ? stage : 'unknown' }
}

/** Only fixed public status codes may enter a content-free support export. */
export const publicAuditStatusLabels = {
  'codebuddy-data-protected': 'auditCodeBuddyDataProtected',
  'codebuddy-sandbox-denied': 'auditCodeBuddySandboxDenied',
  'codebuddy-tool_call-denied': 'auditCodeBuddyToolCallDenied',
  'codebuddy-tool_result-denied': 'auditCodeBuddyToolResultDenied',
  'auto-approved': 'auditAutoApproved',
  'approval-required': 'auditApprovalRequired',
  'policy-unavailable': 'auditPolicyUnavailable',
  'bridge-unavailable': 'auditBridgeUnavailable',
  'inactive-connection': 'auditBridgeInactive',
  'inactive-prompt': 'auditPromptInactive',
  'identity-unmatched': 'auditIdentityUnmatched',
  'invalid-tool-name': 'auditInvalidToolName',
  'invalid-patch': 'auditInvalidPatch',
  'worktree-unsupported': 'auditWorktreeUnsupported',
  'not-coordination': 'auditNotCoordination',
  'allow-once-unavailable': 'auditAllowOnceMissing',
  ok: 'auditStatusOk',
  error: 'auditStatusError',
  aborted: 'auditStatusAborted',
  timeout: 'auditStatusTimeout',
  'concurrent-change': 'auditStatusConcurrentChange',
  selected: 'auditStatusSelected',
  cancelled: 'auditStatusCancelled',
  high: 'auditRiskHigh',
  not_high: 'auditRiskNotHigh',
  'review-effect-unknown': 'auditReviewEffectUnknown',
  started: 'auditStatusStarted',
  running: 'auditStatusRunning',
  exited: 'auditStatusExited',
  killed: 'auditStatusKilled',
  released: 'auditStatusReleased',
  'output-summary': 'auditStatusOutputSummary',
  'stop-requested': 'auditStatusStopRequested',
  'exit-unverified': 'auditStatusExitUnverified',
  allow_once: 'auditAllowOnce',
  allow_always: 'auditAllowAlways',
  reject_once: 'auditRejectOnce',
  reject_always: 'auditRejectAlways',
  inherited: 'auditForkInherited',
  blank: 'auditForkBlank',
  'agent-does-not-advertise-fork': 'auditForkUnsupported',
  'agent-does-not-advertise-historical-fork': 'auditForkHistoryUnsupported',
  'parent-not-idle': 'auditForkParentNotIdle',
  'parent-recovery-required': 'auditForkParentRecoveryRequired',
  'parent-binding-unavailable': 'auditForkParentUnavailable',
  'parent-binding-mismatch': 'auditForkParentMismatch',
  'seed-not-latest-semantic-boundary': 'auditForkOlderBoundary',
  'candidate-not-available': 'auditForkCandidateUnavailable',
} as const
