import { createElement as h, type ButtonHTMLAttributes, type ReactElement } from 'react'
import {
  IconInfoOutlineRegular,
  IconShieldOutlineRegular,
  IconSparkleRegular,
  Tooltip,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpSessionApprovalReviewView } from '../../contract/remote.ts'
import type { AgentControlTranslate } from './agent-session-controls.ts'
import css from './AcpAgentControl.module.css'

export function ApprovalReviewBadge({
  view,
  t,
}: {
  view: AcpSessionApprovalReviewView
  t: AgentControlTranslate
}): ReactElement {
  const label = t(
    view.state === 'manual'
      ? 'reviewBadgeManual'
      : view.state === 'model-unavailable'
        ? 'reviewBadgeUnavailable'
        : view.state === 'reviewing'
          ? 'reviewBadgeReviewing'
          : 'reviewBadgeReady',
  )
  let detail: string
  if (view.state === 'manual') {
    const reasons = {
      agent: 'reviewBadgeUnsupportedAgent',
      environment: 'reviewBadgeEnvironment',
      reconnect: 'reviewBadgeReconnect',
      version: 'reviewBadgeVersion',
    } as const
    detail = t(reasons[view.reason], view.reason === 'version' ? { version: view.version } : undefined)
  } else if (view.state === 'model-unavailable') {
    detail = t('reviewBadgeUnavailableDetail')
  } else {
    detail = t('reviewBadgeModel', { model: view.model })
  }
  const icon =
    view.state === 'reviewing'
      ? IconSparkleRegular
      : view.state === 'ready'
        ? IconShieldOutlineRegular
        : IconInfoOutlineRegular
  return h(Tooltip, {
    label: view.state === 'ready' || view.state === 'reviewing' ? `${label} · ${detail}` : detail,
    openOnClick: true,
    portal: true,
    side: 'top',
    maxWidth: 300,
    children: h<
      ButtonHTMLAttributes<HTMLButtonElement> & { 'data-acp-review-state': AcpSessionApprovalReviewView['state'] }
    >(
      'button',
      {
        type: 'button',
        className: `${css.trigger} ${css.reviewBadge}`,
        'aria-label': label,
        'data-acp-review-state': view.state,
      },
      h(icon, { size: 16 }),
      h('span', { className: css.reviewBadgeLabel }, label),
    ),
  })
}
