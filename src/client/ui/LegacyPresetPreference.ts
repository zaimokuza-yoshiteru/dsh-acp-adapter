import { createElement as h, useEffect, useState } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpSectionWire, AcpTranslate, InputEvent, PresetStatus } from './agent-settings-types.ts'
import css from './AcpSection.module.css'

/** The policy and the live DSH registry can differ, e.g. if a component is disabled separately. */
export function LegacyPresetPreference({
  panel,
  t,
  readOnly,
  active,
  value,
}: {
  panel: AcpSectionWire
  t: AcpTranslate
  readOnly: boolean
  active: boolean
  value: boolean | undefined
}) {
  const [saving, setSaving] = useState(false)
  const [conflict, setConflict] = useState<'legacyPresetIsDefault' | 'legacyUnverified'>()
  const [attempt, setAttempt] = useState(0)
  const [status, setStatus] = useState<PresetStatus | 'loading' | 'unknown'>('loading')
  useEffect(() => {
    if (!active || saving) return
    let current = true
    setStatus('loading')
    void panel.legacyPresetStatus().then(
      (result) => {
        if (current) setStatus(result ?? 'unknown')
      },
      () => {
        if (current) setStatus('unknown')
      },
    )
    return () => {
      current = false
    }
  }, [active, panel, value, attempt, saving])
  const change = async (event: InputEvent) => {
    const next = event.target.value
    setSaving(true)
    setConflict(undefined)
    try {
      if (next === 'false') {
        const status = await panel.legacyPresetStatus()
        if (!status || status.isDefault) {
          setConflict(status ? 'legacyPresetIsDefault' : 'legacyUnverified')
          return
        }
      }
      const error = await panel.setLegacyAcpPreset(next === 'auto' ? undefined : next === 'true')
      if (error !== undefined) panel.notifyOutcome?.('save-failed')
    } catch {
      panel.notifyOutcome?.('save-failed')
    } finally {
      setSaving(false)
    }
  }
  const result =
    saving || status === 'loading'
      ? 'legacyChecking'
      : status === 'unknown'
        ? 'legacyUnknown'
        : status.broken
          ? 'legacyBroken'
          : status.isDefault
            ? 'legacyDefault'
            : status.registered
              ? 'legacyActive'
              : 'legacyInactive'
  return h(
    'section',
    { className: css.maintenanceItem },
    h(
      'label',
      { className: css.preferenceRow },
      h('span', { className: css.preferencesTitle }, t('legacyPreset')),
      h(
        'select',
        { value: String(value ?? 'auto'), disabled: readOnly || saving, onChange: change },
        h('option', { value: 'auto' }, t('legacyPresetAuto')),
        h('option', { value: 'true' }, t('legacyPresetOn')),
        h('option', { value: 'false' }, t('legacyPresetOff')),
      ),
    ),
    h('p', { className: css.hint }, t('legacyPresetHelp')),
    h(
      'div',
      { className: css.maintenanceStatus },
      h('span', { role: 'status' }, t(result)),
      h(
        Button,
        {
          size: 'sm',
          variant: 'outline',
          disabled: saving || status === 'loading',
          onClick: () => setAttempt((n) => n + 1),
        },
        t('legacyRefresh'),
      ),
    ),
    conflict ? h('p', { role: 'alert', className: css.notice }, t(conflict)) : null,
  )
}
