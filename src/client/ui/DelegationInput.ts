import { createElement as h, type ChangeEvent } from 'react'
import {
  delegationInteractions,
  isDelegationInteraction,
  type DelegationInteraction,
} from '../../contract/delegation.ts'
import type { AcpTranslate } from './agent-settings-types.ts'
import css from './AcpSection.module.css'

const labels = {
  members: 'delegationMembers',
  interactive: 'delegationInteractive',
  team: 'delegationTeam',
} as const

// The native DSH model menu is 240px wide, including its padding.
const shortLabels = {
  members: 'teamInputLead',
  interactive: 'teamInputAll',
  team: 'teamInputBackground',
} as const

/** The per-session picker also offers the current global setting. */
export function DelegationInput({
  t,
  value,
  inherited,
  disabled,
  onChange,
}: {
  t: AcpTranslate
  value: DelegationInteraction | null
  inherited?: DelegationInteraction
  disabled: boolean
  onChange(value: DelegationInteraction | null): void
}) {
  const choices = inherited ? shortLabels : labels
  return h(
    'label',
    { className: css.preferenceRow },
    t('delegationInput'),
    h(
      'select',
      {
        value: value ?? '',
        disabled,
        onChange: (event: ChangeEvent<HTMLSelectElement>) => {
          const next = event.currentTarget.value
          if (next === '' && inherited) onChange(null)
          else if (isDelegationInteraction(next)) onChange(next)
        },
      },
      inherited && h('option', { value: '' }, t('teamInteractionDefault', { mode: t(choices[inherited]) })),
      ...delegationInteractions.map((mode) => h('option', { key: mode, value: mode }, t(choices[mode]))),
    ),
  )
}
