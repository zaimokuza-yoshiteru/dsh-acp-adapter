import { createElement as h, type ButtonHTMLAttributes, type ReactElement } from 'react'
import { IconInfoOutlineRegular, IconShieldOutlineRegular, Tooltip } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpSessionApprovalReviewView } from '../../contract/remote.ts'
import type { AgentControlTranslate } from './agent-session-controls.ts'
import css from './AccountPlanControl.module.css'

/** Eligibility at a glance. Individual decisions belong to the conversation and its audit. */
export function ApprovalReviewBadge({
  view,
  t,
}: {
  view: AcpSessionApprovalReviewView
  t: AgentControlTranslate
}): ReactElement {
  const available = view.state === 'ready' || view.state === 'reviewing'
  const unsupported = view.state === 'manual' && (view.reason === 'agent' || view.reason === 'environment')
  const label = t(available ? 'reviewBadgeReady' : unsupported ? 'reviewBadgeUnsupported' : 'reviewBadgeUnavailable')
  return h(Tooltip, {
    label,
    side: 'top',
    delayMs: 500,
    portal: true,
    openOnClick: true,
    children: h<ButtonHTMLAttributes<HTMLButtonElement> & { 'data-acp-review-state': string }>(
      'button',
      {
        className: css.reviewBadge,
        type: 'button',
        'aria-label': label,
        'data-acp-review-state': view.state,
      },
      h(available ? IconShieldOutlineRegular : IconInfoOutlineRegular, { size: 14 }),
    ),
  })
}
