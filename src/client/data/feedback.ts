import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { readToolNotice } from '../../contract/tool-notice.ts'

export type AcpUiOutcome =
  | 'saved'
  | 'save-failed'
  | 'permission-audit-failed'
  | 'worktree-unsupported'
  | 'audit-access-denied'
  | 'support-download'
  | 'support-incomplete'
  | 'support-failed'
  | 'deleted'
  | 'delete-failed'
  | 'session-option-failed'
  | 'agent-permission-mode'
  | 'agent-check-required'
  | 'member-model-unavailable'
  | 'member-model-check-failed'
  | 'fork-failed'
  | 'fork-workspace-attach-failed'
  | 'fork-storage-failed'
  | 'fork-access-denied'
  | 'fork-auth-required'
  | 'fork-unavailable'
  | 'fork-unsupported'
  | 'fork-history-unsupported'
  | 'fork-invalid-seed'
  | 'fork-source-conflict'
  | 'fork-child-bound'
  | 'fork-source-unavailable'
  | 'fork-child-changed'

export type AcpUiOutcomeSnapshot = {
  readonly sequence: number
  readonly sourceSession?: { readonly id: string; readonly title: string | null }
} & (
  | { readonly outcome: AcpUiOutcome }
  | { readonly outcome: 'delegated-question-unavailable' | 'tool-notice'; readonly message: string }
)

/** One app-scoped outcome store read by the shell overlay and written by ACP surfaces. */
export class AcpUiFeedback {
  private sequence = 0
  private readonly store = createSnapshotStore<AcpUiOutcomeSnapshot | null>(null)
  readonly getSnapshot = this.store.getSnapshot
  readonly subscribe = this.store.subscribe

  readonly report = (outcome: AcpUiOutcome, sourceSession?: AcpUiOutcomeSnapshot['sourceSession']): void => {
    this.store.set({
      outcome,
      sequence: ++this.sequence,
      ...(sourceSession === undefined ? {} : { sourceSession: { ...sourceSession } }),
    })
  }

  /** Preserve the Host-localized limitation without recreating an approval. */
  readonly reportLimitation = (
    message: string,
    sourceSession: NonNullable<AcpUiOutcomeSnapshot['sourceSession']>,
    outcome: 'delegated-question-unavailable' | 'tool-notice' = 'delegated-question-unavailable',
  ): void => {
    this.store.set({ outcome, message, sourceSession: { ...sourceSession }, sequence: ++this.sequence })
  }

  readonly dismiss = (sequence: number): void => {
    if (this.getSnapshot()?.sequence !== sequence) return
    this.store.set(null)
  }
}

/** Follow only the adapter's known tool, permission and question failures. */
export function followAcpQuestionLimitations(
  subscribe: (listener: (sessionId: string, message: string) => void) => () => void,
  feedback: AcpUiFeedback,
  titleOf: (sessionId: string) => string | null,
): () => void {
  // api-session/error is a string channel. Recognize only the exact terminal
  // marker emitted by our Host callback; generic Agent errors stay native.
  const auditFailure = ' (ACP_PERMISSION_AUDIT_UNAVAILABLE)'
  const worktreeUnsupported = ' (ACP_WORKTREE_FORK_REQUIRED)'
  const suffixes = [
    ' (ACP_DELEGATED_QUESTION_UNAVAILABLE)',
    ' (ACP_PERMISSION_POLICY_UNAVAILABLE)',
    auditFailure,
    worktreeUnsupported,
  ]
  return subscribe((sessionId, error) => {
    if (sessionId === '') return
    const notice = readToolNotice(error)
    if (notice) return feedback.reportLimitation(notice, { id: sessionId, title: titleOf(sessionId) }, 'tool-notice')
    const suffix = suffixes.find((value) => error.endsWith(value))
    if (suffix === undefined) return
    const message = error.slice(0, -suffix.length).trim()
    if (message === '') return
    const source = { id: sessionId, title: titleOf(sessionId) }
    if (suffix === auditFailure) feedback.report('permission-audit-failed', source)
    else if (suffix === worktreeUnsupported) feedback.report('worktree-unsupported', source)
    else feedback.reportLimitation(message, source)
  })
}
