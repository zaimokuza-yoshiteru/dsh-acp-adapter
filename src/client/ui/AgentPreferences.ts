import { createElement as h, useState, type ReactNode } from 'react'
import { Switch, IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpPanelSnapshot } from '../data/stores/panel-store.ts'
import { DelegationInput } from './DelegationInput.ts'
import { ApprovalReviewPreference, approvalSummary } from './ApprovalReviewPreference.ts'
import { StoragePreferenceSection } from './StoragePreferenceSection.ts'
import { LegacyPresetPreference } from './LegacyPresetPreference.ts'
import type { AcpSectionWire, AcpTranslate } from './agent-settings-types.ts'
import type { AcpLocaleKey } from './locales.ts'
import css from './AcpSection.module.css'

export function AgentPreferences({
  t,
  panel,
  snapshot,
  readOnly,
  mayReadStorage,
  maySchedule,
}: {
  t: AcpTranslate
  panel: AcpSectionWire
  snapshot: AcpPanelSnapshot
  readOnly: boolean
  mayReadStorage: boolean
  maySchedule: boolean
}) {
  const { settings } = snapshot
  const [saving, setSaving] = useState(false)
  const [maintenanceOpen, setMaintenanceOpen] = useState(false)
  if (settings.status !== 'ready') return null
  const save = async (write: () => Promise<string | undefined>) => {
    setSaving(true)
    try {
      if ((await write()) !== undefined) panel.notifyOutcome?.('save-failed')
    } catch {
      panel.notifyOutcome?.('save-failed')
    } finally {
      setSaving(false)
    }
  }
  const toggle = (key: AcpLocaleKey, checked: boolean, write: (enabled: boolean) => Promise<string | undefined>) =>
    h(
      'div',
      { className: css.preferenceRow, key },
      h('span', null, t(key)),
      h(Switch, {
        label: t(key),
        checked,
        disabled: readOnly || saving,
        onChange: (enabled: boolean) => save(() => write(enabled)),
      }),
    )
  const group = (title: AcpLocaleKey, summary: string, content: ReactNode, onOpen?: (open: boolean) => void) =>
    h(
      'details',
      {
        className: css.settingGroup,
        onToggle: onOpen
          ? (event: { currentTarget: HTMLDetailsElement }) => onOpen(event.currentTarget.open)
          : undefined,
      },
      h(
        'summary',
        null,
        h('span', null, t(title)),
        h('span', { className: css.settingValue }, summary),
        h(IconChevronDownOutlineMedium, { size: 14 }),
      ),
      content,
    )
  const interaction = settings.delegationInteraction ?? 'members'
  return h(
    'div',
    { className: css.settings },
    group(
      'sessionSettings',
      t(
        interaction === 'team'
          ? 'delegationTeam'
          : interaction === 'interactive'
            ? 'delegationInteractive'
            : 'delegationMembers',
      ),
      h(
        'div',
        { className: css.preferences },
        toggle('expandAgentSettings', settings.expandAgentSettings === true, panel.setExpandAgentSettings),
        h('h3', { className: css.preferencesTitle }, t('sessionTools')),
        ...(['createAgentSessionTool', 'handoffHistoryTool'] as const).map((name) =>
          toggle(name, settings[name] !== false, (enabled) => panel.setSessionTool(name, enabled)),
        ),
        h('h3', { className: css.preferencesTitle }, t('delegationSettings')),
        h(DelegationInput, {
          t,
          value: interaction,
          disabled: readOnly || saving,
          onChange: (value) => {
            if (value !== null) void save(() => panel.setDelegationInteraction(value))
          },
        }),
        h('p', { className: css.hint }, t(interaction === 'team' ? 'delegationTeamHint' : 'delegationInputHint')),
        toggle('delegationFollowMode', settings.followParentMode === true, panel.setFollowParentMode),
      ),
    ),
    group(
      'approvalSettings',
      approvalSummary(snapshot, t),
      h(ApprovalReviewPreference, { t, snapshot, panel, readOnly }),
    ),
    group(
      'maintenanceSettings',
      t(
        settings.legacyAcpPreset === true
          ? 'legacyKept'
          : settings.legacyAcpPreset === false
            ? 'legacyDisabled'
            : 'legacyAsNeeded',
      ),
      h(
        'div',
        { className: css.preferences },
        h(LegacyPresetPreference, { t, panel, readOnly, active: maintenanceOpen, value: settings.legacyAcpPreset }),
        mayReadStorage && !readOnly && maintenanceOpen ? h(StoragePreferenceSection, { t, panel, maySchedule }) : null,
      ),
      setMaintenanceOpen,
    ),
  )
}
