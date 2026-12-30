import { createElement as h, useSyncExternalStore } from 'react'
import type { ReactNode } from 'react'
import type { PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import { IconWarningOutlineRegular, Toast } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpUiFeedback, AcpUiOutcome } from '../data/feedback.ts'
import type { AcpLocaleKey } from './locales.ts'
import css from './AcpOutcomeToast.module.css'

const copy: Record<AcpUiOutcome, AcpLocaleKey> = {
  saved: 'toastProfileSaved',
  'audit-access-denied': 'auditAccessDenied',
  'support-download': 'auditExportComplete',
  'support-incomplete': 'auditExportPartial',
  'support-failed': 'auditExportFailed',
  'save-failed': 'toastProfileSaveFailed',
  'permission-audit-failed': 'toastPermissionAuditFailed',
  'worktree-unsupported': 'auditWorktreeUnsupported',
  deleted: 'toastProfileDeleted',
  'delete-failed': 'toastProfileDeleteFailed',
  'member-model-check-failed': 'teamModelSaveFailed',
  'member-model-unavailable': 'teamModelKeepCurrent',
  'session-option-failed': 'actionSaveFailed',
  'agent-permission-mode': 'agentPermissionModeNotice',
  'agent-check-required': 'removedAgentChoiceBlocked',
  'fork-failed': 'nativeForkFailed',
  'fork-workspace-attach-failed': 'nativeForkWorkspaceAttachFailed',
  'fork-storage-failed': 'nativeForkStorageFailed',
  'fork-access-denied': 'nativeForkAccessDenied',
  'fork-auth-required': 'nativeForkAuthRequired',
  'fork-unavailable': 'nativeForkUnavailable',
  'fork-unsupported': 'auditForkUnsupported',
  'fork-history-unsupported': 'nativeForkHistoryUnsupported',
  'fork-invalid-seed': 'nativeForkInvalidSeed',
  'fork-source-conflict': 'nativeForkSourceConflict',
  'fork-child-bound': 'nativeForkChildBound',
  'fork-source-unavailable': 'nativeForkSourceUnavailable',
  'fork-child-changed': 'nativeForkChildChanged',
}

export function AcpOutcomeToast({
  feedback,
  t,
}: PropsLocale<'acpActivity'> & { readonly feedback: AcpUiFeedback }): ReactNode {
  const snapshot = useSyncExternalStore(feedback.subscribe, feedback.getSnapshot, feedback.getSnapshot)
  if (snapshot === null) return null
  const info = snapshot.outcome === 'agent-permission-mode'
  const success =
    snapshot.outcome === 'support-download' || snapshot.outcome === 'saved' || snapshot.outcome === 'deleted'
  const message =
    'message' in snapshot
      ? snapshot.message
      : t(copy[snapshot.outcome], snapshot.outcome === 'session-option-failed' ? { reference: '' } : undefined)
  const source = snapshot.sourceSession
  // Keep a long conversation title from covering the instructions on mobile.
  // Never shorten a fallback ID used to recover a specific branch.
  const sourceLabel =
    (snapshot.outcome.startsWith('fork-') || snapshot.outcome === 'tool-notice') && source?.title !== source?.id
      ? source?.title?.trim().replace(/^(.{36}).+/su, '$1…') || source?.id
      : (source?.title ?? source?.id)
  const sessionLabel =
    snapshot.outcome === 'delegated-question-unavailable' && source?.title != null && source.title !== source.id
      ? `${source.title} (${source.id})`
      : sourceLabel
  return h(Toast, {
    key: `acp-outcome-${snapshot.sequence}`,
    ...((snapshot.outcome === 'worktree-unsupported' || snapshot.outcome === 'fork-history-unsupported') && {
      holdMs: 6500,
    }),
    ...(snapshot.outcome === 'tool-notice' && { holdMs: 9000 }),
    text:
      snapshot.sourceSession === undefined
        ? message
        : t('toastSessionOutcome', {
            message,
            session: sessionLabel!,
          }),
    ...(!info &&
      (success
        ? { tone: 'success' as const }
        : {
            icon: h(IconWarningOutlineRegular, {
              className: snapshot.sourceSession === undefined ? undefined : css.sourceSessionToast,
            }),
          })),
    onDone: () => feedback.dismiss(snapshot.sequence),
  })
}
