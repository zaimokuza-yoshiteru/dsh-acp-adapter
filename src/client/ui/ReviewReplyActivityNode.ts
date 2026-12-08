import { DisclosureRow, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { createElement as h, type ReactNode } from 'react'
import { readReviewOperationDetail, safeReviewExplanation } from '../../contract/review-operation-detail.ts'
import type { AcpActivityView } from '../data/acp-remote.ts'
import type { ActivityNodeProps } from './AcpActivityNode.ts'
import type { AcpLocaleKey } from './locales.ts'
import { reviewJudgmentLabel, reviewScopeLabel, reviewToolLabel } from './review-history-labels.ts'
import { formatReviewArguments, reviewCommandPreview } from './review-operation-display.ts'
import css from './ReviewReplyActivityNode.module.css'

function knownLabel<T extends Record<string, AcpLocaleKey>>(labels: T, key: unknown): AcpLocaleKey | undefined {
  return typeof key === 'string' && Object.hasOwn(labels, key) ? labels[key] : undefined
}

function receiptFacts(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {}
  try {
    const value: unknown = JSON.parse(raw)
    if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>
  } catch {
    // Older journal rows may contain plain text. The native status still identifies the delivered reply.
  }
  return {}
}

/** The original tool arguments, model response and unrelated activity data are never rendered. */
export function reviewActivityElement(
  row: AcpActivityView,
  t: ActivityNodeProps['t'],
  open: boolean,
  toggle: () => void,
  pendingDetail?: ReactNode,
): ReactNode {
  const legacy = row.kind === 'review-decline'
  const reply = legacy ? 'reject_once' : row.presentation
  const declined = reply === 'reject_once'
  if (reply !== 'allow_once' && !declined && reply !== 'withdrawn') return null

  const facts = receiptFacts(row.rawDetail)
  const risk = knownLabel(reviewJudgmentLabel, facts.judgment)
  const scope = knownLabel(reviewScopeLabel, facts.scope)
  const operation = knownLabel(reviewToolLabel, facts.operation)
  const detail = readReviewOperationDetail(facts.detail)
  const argv = detail?.argv && formatReviewArguments(detail.argv)
  const command = reviewCommandPreview(detail)
  const paths = detail?.paths ?? []
  const preview = command ?? [operation && t(operation), paths[0]].filter(Boolean).join(' · ')
  const reason = declined ? safeReviewExplanation(legacy ? row.presentation : facts.reason) : undefined
  const alternative = declined ? safeReviewExplanation(facts.alternative) : undefined
  const judgment = [risk && t(risk), scope && t(scope)].filter(Boolean).join(' · ')
  const expandable =
    pendingDetail !== undefined || Boolean(command || paths.length || reason || alternative || judgment)
  const status = {
    allow_once: { title: 'reviewAllowedInChat', short: 'reviewChatAllowed', state: 'done' },
    reject_once: { title: 'reviewDeclinedInChat', short: 'reviewChatDeclined', state: 'error' },
    withdrawn: { title: 'reviewWithdrawnInChat', short: 'reviewWithdrawnInChat', state: 'idle' },
  } as const
  const field = (label: AcpLocaleKey, value: ReactNode) =>
    h('div', { className: css.field }, h('dt', null, t(label)), h('dd', null, value))
  return h(
    'div',
    {
      'data-acp-review-reply': reply,
      ...(declined && { 'data-acp-review-decline': true }),
    },
    h(
      DisclosureRow,
      {
        rowClassName: css.toggle,
        titleClassName: css.title,
        contentClassName: css.content,
        icon: h(StateDot, { state: status[reply].state }),
        title: t(preview && !open ? status[reply].short : status[reply].title),
        open: expandable && open,
        expandable,
        expandOnRowClick: true,
        onToggle: toggle,
        keepContentWhenOpen: !command && !paths.length,
        collapsedContent: preview && h('span', { className: css.preview }, preview),
      },
      pendingDetail ??
        (open &&
          expandable &&
          h(
            'dl',
            { className: css.details },
            command && field('reviewChatCommand', h('code', null, command)),
            argv && argv !== command && field('reviewChatArguments', h('code', null, argv)),
            paths.length > 0 &&
              field(
                'reviewChatPaths',
                paths.map((path, index) => h('code', { key: index }, path)),
              ),
            reason && field('reviewChatReason', reason),
            alternative && field('auditReviewAlternative', alternative),
            judgment && field('reviewJudgment', judgment),
          )),
    ),
  )
}
