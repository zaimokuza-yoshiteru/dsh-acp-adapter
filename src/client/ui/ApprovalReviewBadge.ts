import { createElement as h, type ButtonHTMLAttributes, type ReactElement } from 'react'
import {
  IconClockOutlineRegular,
  IconInfoOutlineRegular,
  IconShieldOutlineRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpSessionApprovalReviewView } from '../../contract/remote.ts'
import type { AgentControlTranslate } from './agent-session-controls.ts'
import css from './AccountPlanControl.module.css'

/** Eligibility at a glance. Individual decisions belong to the conversation and its audit. */
export function ApprovalReviewBadge({
  view,
  t,
  onOpen,
  open = false,
}: {
  view: AcpSessionApprovalReviewView
  t: AgentControlTranslate
  onOpen?: (() => void) | undefined
  open?: boolean
}): ReactElement {
  const unsupported = view.state === 'manual' && (view.reason === 'agent' || view.reason === 'environment')
  const label = t(
    view.state === 'reviewing'
      ? 'reviewBadgeReviewing'
      : view.state === 'ready'
        ? 'reviewBadgeReady'
        : view.state === 'manual' && view.reason === 'claude-opt-in'
          ? 'reviewBadgeClaudeOptIn'
          : unsupported
            ? 'reviewBadgeUnsupported'
            : 'reviewBadgeUnavailable',
  )
  const Icon =
    view.state === 'reviewing'
      ? IconClockOutlineRegular
      : view.state === 'ready'
        ? IconShieldOutlineRegular
        : IconInfoOutlineRegular
  return h(Tooltip, {
    label,
    side: 'top',
    delayMs: 500,
    portal: true,
    // The native explanation supports Escape and outside dismissal in this mode.
    // Opening the audit disables the tooltip for the lifetime of the dialog.
    openOnClick: true,
    disabled: open,
    children: h<ButtonHTMLAttributes<HTMLButtonElement> & { 'data-acp-review-state': string }>(
      'button',
      {
        className: css.reviewBadge,
        type: 'button',
        'aria-label': label,
        ...(onOpen && {
          onClick: onOpen,
          'aria-haspopup': 'dialog' as const,
          'aria-expanded': open,
          'aria-description': t('reviewOpenHistory'),
        }),
        'data-acp-review-state': view.state,
      },
      h(Icon, { size: 14 }),
    ),
  })
}
