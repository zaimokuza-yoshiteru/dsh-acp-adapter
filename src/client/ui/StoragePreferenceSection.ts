import { createElement as h, useEffect, useState, type ReactNode } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpStorageView } from '../../contract/remote.ts'
import type { AcpSectionWire, AcpTranslate } from './agent-settings-types.ts'
import css from './AcpSection.module.css'

interface Props {
  panel: AcpSectionWire
  t: AcpTranslate
  maySchedule: boolean
}

function diskSize(bytes: number, locale?: string): string {
  const units = ['byte', 'kilobyte', 'megabyte', 'gigabyte', 'terabyte'] as const
  let unit = 0
  while (bytes >= 1000 && unit < units.length - 1) {
    bytes /= 1000
    unit++
  }
  return new Intl.NumberFormat(locale, { style: 'unit', unit: units[unit]!, maximumFractionDigits: 1 }).format(bytes)
}

function StorageActions({ panel, t, maySchedule }: Props): ReactNode {
  const [view, setView] = useState<AcpStorageView>()
  const [updating, setUpdating] = useState(false)
  const [error, setError] = useState<'storageUnavailable' | 'storageSaveFailed'>()
  const [attempt, setAttempt] = useState(0)
  useEffect(() => {
    let current = true
    setError(undefined)
    void panel.storageUsage().then(
      (result) => {
        if (current) setView(result)
      },
      () => {
        if (current) setError('storageUnavailable')
      },
    )
    return () => {
      current = false
    }
  }, [panel, attempt])

  const schedule = async () => {
    if (!view || updating) return
    setUpdating(true)
    try {
      setView(await panel.scheduleStorageCompaction(view.state !== 'scheduled'))
    } catch {
      setError('storageSaveFailed')
    } finally {
      setUpdating(false)
    }
  }
  const size = (bytes: number) => diskSize(bytes, panel.formatLocale?.())
  const messages = {
    scheduled: 'storagePending',
    busy: 'storageInUse',
    'insufficient-space': 'storageDiskFull',
    damaged: 'storageDamaged',
    'reclaim-pending': 'storageReclaimPending',
    failed: 'storageFailed',
  } as const
  let message: string | undefined
  if (view?.state === 'completed')
    message =
      view.reclaimedBytes > 0 ? t('storageRecovered', { size: size(view.reclaimedBytes) }) : t('storageNoSavings')
  else if (view && view.state !== 'idle') message = t(messages[view.state])
  return h(
    'div',
    null,
    h('p', { className: css.hint }, t('storageDescription')),
    h(
      'div',
      { className: css.preferenceRow },
      h('span', { role: 'status' }, view && t('storageUsed', { size: size(view.bytes) })),
      error
        ? h(
            Button,
            {
              variant: 'outline',
              size: 'sm',
              onClick: () => {
                setView(undefined)
                setAttempt((value) => value + 1)
              },
            },
            t('storageRefresh'),
          )
        : maySchedule &&
            h(
              Button,
              {
                variant: 'outline',
                size: 'sm',
                disabled: !view || updating || (view.bytes === 0 && view.state !== 'scheduled'),
                onClick: schedule,
              },
              t(view?.state === 'scheduled' ? 'storageCancel' : 'storageSchedule'),
            ),
    ),
    h('p', { role: 'status', className: css.hint }, error ? t(error) : message),
  )
}

export function StoragePreferenceSection(props: Props): ReactNode {
  const [open, setOpen] = useState(false)
  return h(
    'details',
    {
      className: css.preferenceDetails,
      onToggle: (event: { currentTarget: HTMLDetailsElement }) => setOpen(event.currentTarget.open),
    },
    h('summary', null, props.t('storageTitle')),
    open && h(StorageActions, props),
  )
}
