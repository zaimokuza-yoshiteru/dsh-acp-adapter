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
  teamEnabled,
  disabled,
  onChange,
}: {
  t: AcpTranslate
  value: DelegationInteraction | null
  inherited?: DelegationInteraction
  teamEnabled?: boolean | undefined
  disabled: boolean
  onChange(value: DelegationInteraction | null): void
}) {
  const choices = inherited ? shortLabels : labels
  // Only the inherited background setting depends on Agent Teams. An
  // explicit selection of 'team' applies to this lead even with Teams off.
  const inheritedLabel =
    inherited === 'team' && teamEnabled !== true
      ? teamEnabled === false
        ? t('teamInputLead')
        : t('teamInputConditional')
      : inherited && t(shortLabels[inherited])
  return h(
    'label',
    { className: `${css.preferenceRow} ${css.withSelect}` },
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
      inheritedLabel && h('option', { value: '' }, t('teamInteractionDefault', { mode: inheritedLabel })),
      ...delegationInteractions.map((mode) => h('option', { key: mode, value: mode }, t(choices[mode]))),
    ),
  )
}
