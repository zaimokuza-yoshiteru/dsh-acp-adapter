import { createElement as h, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button, Tag } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { agentLoginHint, draftFromAgent, errorMessageOf, healthRowOf } from '../data/logic.ts'
import { localizedDiagnostic } from '../data/diagnostics.ts'
import type { AcpAgentConfig } from '../data/logic.ts'
import type { HealthState } from '../data/stores/panel-store.ts'
import css from './AcpSection.module.css'
import { accountUsageLinks, accountUsageProvider } from '../../contract/account-usage.ts'
import { acpProbeConfigKey } from '../../contract/agent-config.ts'
import { AccountUsageRow } from './AccountUsageRow.ts'
import type { KeyboardEvent } from 'react'
import { AgentForm } from './AgentForm.ts'
import { healthDiagnostic, stateText } from './agent-health-diagnostics.ts'
import type { AcpSectionWire, AcpTranslate, DirectoryPicker } from './agent-settings-types.ts'

/** 一个已配置 Agent：默认只展示名称、可操作状态和管理动作。 */
export function AgentCard(props: {
  t: AcpTranslate
  id: string
  config: AcpAgentConfig
  health: HealthState
  readOnly: boolean
  editing: boolean
  agents: Record<string, AcpAgentConfig>
  panel: AcpSectionWire
  picker?: DirectoryPicker | undefined
  onEdit(): void
  onCheck(): void
  onDeleted(id: string): void
  editorKey: number
  onCloseEditor(key: number, changed: boolean): void
  onOpenAgent(id: string): void
}): ReactNode {
  const { t, id, config, panel } = props
  const [confirming, setConfirming] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [failure, setFailure] = useState<string | undefined>(undefined)
  // 删除确认的绑定计数（确认块打开时现取；undefined = 不可得，不冒充 0）
  const [boundCount, setBoundCount] = useState<number | undefined>(undefined)
  const boundCountGeneration = useRef(0)
  const trigger = useRef<HTMLButtonElement>(null)
  const cancelButton = useRef<HTMLButtonElement>(null)
  const restoreFocus = useRef(false)
  useEffect(() => {
    if (confirming) cancelButton.current?.focus()
    else if (restoreFocus.current) {
      restoreFocus.current = false
      trigger.current?.focus({ preventScroll: true })
    }
  }, [confirming])
  const cancel = () => {
    if (deleting) return
    boundCountGeneration.current += 1
    restoreFocus.current = true
    setConfirming(false)
  }
  useEffect(
    () => () => {
      boundCountGeneration.current += 1
    },
    [],
  )
  const checkingAgent = props.health.checkingAgentIds.includes(id)
  const refreshingPanel = props.health.status === 'loading'
  const checkError = props.health.agentErrors[id]
  const confirmDelete = (): void => {
    if (deleting || props.readOnly) return
    setDeleting(true)
    setFailure(undefined)
    void panel
      .deleteAgent(id)
      .then((message) => {
        if (message !== undefined) {
          panel.notifyOutcome?.('delete-failed')
          setFailure(message)
          return
        }
        props.onDeleted(id)
      })
      .catch((error: unknown) => {
        panel.notifyOutcome?.('delete-failed')
        setFailure(errorMessageOf(error))
      })
      .finally(() => {
        setDeleting(false)
      })
  }

  const healthRow = healthRowOf(props.health.rows, id)
  const state = healthRow?.state
  // A failed check is a fact about that check, shown apart from "never checked".
  // It does not claim to track the Agent's login or installation afterwards.
  const lastCheckFailed = state !== 'ready' && (healthRow?.probe.status === 'error' || checkError !== undefined)
  const retired = healthRow?.unavailableReason === 'agent-retired'
  const statusText = retired
    ? t('stateAgentRetired')
    : lastCheckFailed
      ? t('stateLastCheckFailed')
      : state === undefined
        ? t('stateSavedUnverified')
        : stateText(t, state)
  const statusTone = state === 'ready' ? 'success' : retired || lastCheckFailed ? 'warning' : 'neutral'
  const diagnostic = healthDiagnostic(t, config.command, healthRow, checkError)

  const children: ReactNode[] = [
    h(
      'div',
      { key: 'head', className: css.rowHead },
      h(
        'span',
        { className: css.rowIdentity },
        h('span', { className: css.rowName }, config.name),
        h(
          'span',
          { role: 'status' },
          h(Tag, { tone: checkingAgent ? 'neutral' : statusTone }, checkingAgent ? t('refreshing') : statusText),
        ),
      ),
      h(
        'span',
        { className: css.rowActions },
        h(
          Button,
          {
            variant: 'outline',
            size: 'sm',
            disabled: checkingAgent || refreshingPanel || retired,
            onClick: props.onCheck,
          },
          t(refreshingPanel ? 'refreshing' : 'refresh'),
        ),
        h(
          Button,
          {
            variant: 'outline',
            size: 'sm',
            onClick: props.onEdit,
          },
          t('edit'),
        ),
        h(
          Button,
          {
            variant: 'ghost',
            size: 'sm',
            className: css.dangerButton,
            ref: trigger,
            'aria-expanded': confirming,
            'aria-controls': confirming ? `acp-delete-${id}` : undefined,
            disabled: props.readOnly || confirming || deleting,
            onClick: () => {
              setFailure(undefined)
              setBoundCount(undefined)
              setConfirming(true)
              // 进入确认块时现取绑定计数（点击时刻的新鲜事实，不用缓存健康视图）
              const generation = ++boundCountGeneration.current
              void panel
                .countBoundSessions(id)
                .then((count) => {
                  if (boundCountGeneration.current === generation) setBoundCount(count)
                })
                .catch(() => {
                  if (boundCountGeneration.current === generation) setBoundCount(undefined)
                })
            },
          },
          t('remove'),
        ),
      ),
    ),
  ]

  const accountProvider = accountUsageProvider(id, config)
  const accountLinks = accountUsageLinks(id, config)
  if (!props.readOnly && !retired && (accountProvider || accountLinks.length)) {
    children.push(
      h(AccountUsageRow, {
        key: `account:${acpProbeConfigKey(config)}`,
        id,
        t,
        read: accountProvider ? panel.accountUsage : undefined,
        locale: panel.formatLocale?.(),
        links: accountLinks,
      }),
    )
  }

  if (diagnostic !== undefined) {
    children.push(h('p', { key: 'diagnostic', className: css.error, role: 'alert' }, diagnostic))
  }
  if (state === 'auth-required') {
    const hint = agentLoginHint(id, config)
    children.push(
      h(
        'p',
        { key: 'login-hint', className: css.hint },
        hint === undefined ? t('loginGenericInstruction') : t('loginInstruction', { hint }),
      ),
    )
  }
  if (state === 'incompatible') {
    children.push(h('p', { key: 'incompatible-hint', className: css.hint }, t('incompatibleInstruction')))
  }

  if (confirming) {
    children.push(
      h(
        'div',
        {
          key: 'delete',
          id: `acp-delete-${id}`,
          role: 'group',
          'aria-labelledby': `acp-delete-label-${id}`,
          className: css.deleteBlock,
          onKeyDown: (event: KeyboardEvent) => {
            if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
            event.preventDefault()
            cancel()
          },
        },
        h('p', { id: `acp-delete-label-${id}`, className: css.deleteText }, t('removeConfirm', { name: config.name })),
        // 预告：计数 > 0 时明示后果——这些会话将显示 backend-unavailable，
        // 不会静默改用其他 profile（countBoundSessions 不可得不渲染本行，不冒充 0）
        boundCount === undefined || boundCount === 0
          ? null
          : h('p', { className: css.deleteText }, t('removeConfirmBound', { count: boundCount })),
        failure === undefined
          ? null
          : h('p', { className: css.error }, localizedDiagnostic(t, 'actionDeleteFailed', failure)),
        h(
          Button,
          {
            variant: 'ghost',
            className: css.dangerButton,
            disabled: deleting || props.readOnly,
            onClick: confirmDelete,
          },
          t(deleting ? 'removing' : 'confirmRemoveAgent'),
        ),
        h(
          Button,
          {
            variant: 'outline',
            disabled: deleting,
            ref: cancelButton,
            onClick: cancel,
          },
          t('cancel'),
        ),
      ),
    )
  }

  if (props.editing) {
    children.push(
      h(AgentForm, {
        picker: props.picker,
        key: `edit-${id}-${props.editorKey}`,
        t,
        initial: draftFromAgent(id, config),
        editingId: id,
        agents: props.agents,
        readOnly: props.readOnly,
        panel,
        editorKey: props.editorKey,
        onClose: props.onCloseEditor,
        onOpenAgent: props.onOpenAgent,
      }),
    )
  }

  return h('li', { className: css.rowCard, 'data-dsh-acp-agent': props.id }, children)
}
