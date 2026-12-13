import { createElement as h, useRef, useState, useEffect, type KeyboardEvent } from 'react'
import { Button } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { errorMessageOf } from '../data/logic.ts'
import { localizedDiagnostic } from '../data/diagnostics.ts'
import type { AcpTranslate, AcpSectionWire } from './agent-settings-types.ts'
import css from './AcpSection.module.css'

/** Each confirmation owns its read. A cancelled, superseded or late count cannot release the next confirmation. */
export function AgentRemoval({
  id,
  name,
  readOnly,
  t,
  panel,
  onDeleted,
  onCancel,
}: {
  id: string
  name: string
  readOnly: boolean
  panel: AcpSectionWire
  t: AcpTranslate
  onDeleted(id: string): void
  onCancel(): void
}) {
  const [count, setCount] = useState<number | 'pending' | 'unknown'>('pending')
  const [attempt, setAttempt] = useState(0)
  const [deleting, setDeleting] = useState(false)
  const [failure, setFailure] = useState<string>()
  const cancelButton = useRef<HTMLButtonElement>(null)
  useEffect(() => {
    cancelButton.current?.focus()
    let live = true
    const finish = (value?: number) => {
      if (!live) return
      live = false
      clearTimeout(timer)
      setCount(value ?? 'unknown')
    }
    const timer = setTimeout(() => finish(), 8000)
    void panel.countBoundSessions(id).then(finish, () => finish())
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [id, panel, attempt])
  const confirm = async () => {
    if (readOnly || deleting || count === 'pending') return
    setDeleting(true)
    setFailure(undefined)
    try {
      const message = await panel.deleteAgent(id)
      if (message === undefined) {
        onDeleted(id)
        return
      }
      panel.notifyOutcome?.('delete-failed')
      setFailure(message)
    } catch (error) {
      panel.notifyOutcome?.('delete-failed')
      setFailure(errorMessageOf(error))
    } finally {
      setDeleting(false)
    }
  }
  return h(
    'div',
    {
      role: 'group',
      'aria-labelledby': `acp-delete-label-${id}`,
      className: css.deleteBlock,
      onKeyDown: (event: KeyboardEvent) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        event.stopPropagation()
        if (!deleting) onCancel()
      },
    },
    h('p', { id: `acp-delete-label-${id}`, className: css.deleteText }, t('removeConfirm', { name })),
    h(
      'p',
      { role: 'status', className: css.deleteImpact },
      count === 'pending'
        ? t('removeChecking')
        : count === 'unknown'
          ? t('removeUnknown')
          : count === 0
            ? t('removeNone')
            : t('removeConfirmBound', { count }),
    ),
    failure === undefined
      ? null
      : h('p', { role: 'alert', className: css.error }, localizedDiagnostic(t, 'actionDeleteFailed', failure)),
    count === 'unknown'
      ? h(
          Button,
          {
            variant: 'ghost',
            disabled: deleting,
            onClick: () => {
              setCount('pending')
              setAttempt((n) => n + 1)
            },
          },
          t('activity.detailRetry'),
        )
      : null,
    h(Button, { variant: 'outline', disabled: deleting, ref: cancelButton, onClick: onCancel }, t('cancel')),
    h(
      Button,
      {
        variant: 'ghost',
        className: css.dangerButton,
        disabled: deleting || readOnly || count === 'pending',
        onClick: confirm,
      },
      t(deleting ? 'removing' : 'confirmRemoveAgent'),
    ),
  )
}
