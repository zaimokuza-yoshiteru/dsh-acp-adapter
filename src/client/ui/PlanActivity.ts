import { createElement as h, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { MarkdownText, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { isIdentifiedPlanActivity } from '../../contract/identified-plan.ts'
import type { AcpActivityView } from '../../contract/remote.ts'
import type { ActivityNodeProps } from './AcpActivityNode.ts'
import css from './AcpActivityNode.module.css'

type Translate = ActivityNodeProps['t']
type PlanEntry = NonNullable<NonNullable<AcpActivityView['display']>['plan']>[number]

const states = {
  pending: { dot: 'idle', label: 'activity.status.pending' },
  in_progress: { dot: 'ongoing', label: 'activity.status.running' },
  completed: { dot: 'done', label: 'activity.status.completed' },
} as const

export function planTitle(row: AcpActivityView, t: Translate): string {
  return isIdentifiedPlanActivity(row.activityId)
    ? t('activity.plan.named', { name: row.presentation })
    : t('activity.tool.plan')
}

/** Only the currently projected checklist owns the shared DSH todo dock. */
export function AcpPlanDockLabel({
  useProjection,
  t,
}: PropsRuntime<'conversation.input.dock'> & PropsLocale<'acpActivity'>): ReactNode {
  const label = useProjection('acpPlanDock', (owner) => owner?.label)
  const hasTodos = useProjection('todos', (todos) => Boolean(todos?.length))
  return label && hasTodos ? h('div', { className: css.planDockLabel }, t('activity.plan.dock', { name: label })) : null
}

function isLegacyEntry(item: unknown): item is PlanEntry {
  return (
    typeof item === 'object' &&
    item !== null &&
    'content' in item &&
    typeof item.content === 'string' &&
    'status' in item &&
    typeof item.status === 'string' &&
    Object.hasOwn(states, item.status)
  )
}

/** Older rows stored their checklist in the diagnostic detail, before structured presentation existed. */
export function planActivityBody(display: AcpActivityView['display'], legacy: unknown, t: Translate): ReactNode {
  if (display?.unavailable)
    return h('p', null, t(display.unavailable === 'invalid' ? 'activity.detailInvalid' : 'activity.detailTooLarge'))
  if (display?.planMarkdown !== undefined)
    return h(MarkdownText, {
      text: display.planMarkdown,
      variant: 'compact',
      omitHtml: true,
      labels: {
        code: { copyLabel: t('acpQuestionCopy'), copiedLabel: t('acpQuestionCopied') },
        footnotes: t('acpQuestionFootnotes'),
      },
    })
  const entries = display?.plan ?? (Array.isArray(legacy) ? legacy.filter(isLegacyEntry) : [])
  if (entries.length === 0) return null
  return h(
    'ul',
    { className: css.planList },
    ...entries.map((entry, index) => {
      const state = states[entry.status]
      return h(
        'li',
        { key: index, className: css.planItem, 'data-status': entry.status },
        h('span', { className: css.planGlyph, 'aria-hidden': true }, h(StateDot, { state: state.dot })),
        h(
          'span',
          { className: css.planContent },
          h('span', null, entry.content),
          h('span', { className: css.planStatus }, ' · ' + t(state.label)),
        ),
      )
    }),
  )
}
