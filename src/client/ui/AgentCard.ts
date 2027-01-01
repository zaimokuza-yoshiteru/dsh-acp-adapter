import { createElement as h, useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { Button, StateDot, Menu, IconChevronDownOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { agentLoginHint, draftFromAgent, healthRowOf } from '../data/logic.ts'
import { AgentRemoval } from './AgentRemoval.ts'
import type { AcpAgentConfig } from '../data/logic.ts'
import type { HealthState } from '../data/stores/panel-store.ts'
import { profileIcon } from './AgentIcon.ts'
import css from './AcpSection.module.css'
import { accountOptions, accountTarget } from './account-query.ts'
import { AccountUsageRow } from './AccountUsageRow.ts'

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
  stale: boolean
  editorOpen: boolean
  mayReadAccount: boolean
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
  // A fresh edit or configuration change invalidates an outstanding deletion.
  const [removal, setRemoval] = useState<AcpAgentConfig>()
  const confirming =
    !!removal && !props.editing && !props.readOnly && JSON.stringify(removal) === JSON.stringify(config)
  useEffect(() => {
    if (removal && !confirming) setRemoval(undefined)
  }, [removal, confirming])
  const [menu, setMenu] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const editTrigger = useRef<HTMLButtonElement>(null)
  const expanded = confirming || props.editing
  const previouslyExpanded = useRef<'edit' | 'delete' | undefined>(undefined)
  useEffect(() => {
    if (!expanded && previouslyExpanded.current) {
      const target = previouslyExpanded.current === 'edit' ? editTrigger : trigger
      target.current?.focus({ preventScroll: true })
    }
    previouslyExpanded.current = confirming ? 'delete' : props.editing ? 'edit' : undefined
  }, [expanded, confirming, props.editing])
  const refreshingPanel = props.health.status === 'loading'
  const { agentErrors } = props.health
  const checkError = Object.hasOwn(agentErrors, id) ? agentErrors[id] : undefined
  const healthRow = healthRowOf(props.health.rows, id)
  const state = healthRow?.state
  // A failed check is a fact about that check, shown apart from "never checked".
  // It does not claim to track the Agent's login or installation afterwards.
  const requestFailed = checkError !== undefined || props.health.status === 'unreachable'
  const lastCheckFailed = state !== 'ready' && healthRow?.probe.status === 'error'
  const retired = healthRow?.unavailableReason === 'agent-retired'
  const checkingAgent =
    !retired &&
    (props.health.checkingAgentIds.includes(id) ||
      (healthRow?.checking && props.health.status === 'ready' && checkError === undefined))
  const readingHealth = !retired && (refreshingPanel || (!healthRow && props.health.status === 'idle'))
  const statusText = retired
    ? t('stateAgentRetired')
    : requestFailed
      ? t('stateCheckIncomplete')
      : lastCheckFailed
        ? t('stateLastCheckFailed')
        : state === undefined
          ? t('stateSavedUnverified')
          : stateText(t, state)
  const busy = checkingAgent || readingHealth
  const dot = busy
    ? 'ongoing'
    : retired || requestFailed || lastCheckFailed
      ? 'warning'
      : state === 'ready'
        ? 'done'
        : 'idle'
  const diagnostic = healthDiagnostic(t, config.command, healthRow, checkError)
  // Keep a previous result readable while retrying. Do not announce it again as a new failure.
  const previous = !retired && (busy || props.health.status === 'unreachable')

  const { provider, links: accountLinks } = accountOptions(id, config)
  const accountProvider = props.mayReadAccount ? provider : undefined
  const launcher = accountTarget(id, config)
  const account =
    !props.readOnly && !props.stale && !retired && (accountProvider || accountLinks.length)
      ? h(AccountUsageRow, {
          key: `account:${accountProvider ?? 'guide'}:${launcher.key}`,
          launcher,
          t,
          provider: accountProvider,
          read: accountProvider ? panel.accountUsage : undefined,
          locale: panel.formatLocale?.(),
          links: accountLinks,
        })
      : null
  const launchFailed = healthRow?.probe.status === 'error' && healthRow.probe.failureKind === 'spawn-failure'
  const children: ReactNode[] = [
    h(
      'div',
      { key: 'head', className: css.rowHead },
      h('span', { className: css.rowName }, profileIcon(id, config, 22), h('span', null, config.name)),
      account,
      h(
        'div',
        { className: css.rowActions },
        h(
          'span',
          { role: 'status', className: css.connectionStatus },
          h(StateDot, { state: dot, size: busy ? 12 : 7 }),
          h(
            'span',
            { className: css.statusLabel, 'data-reserve': checkingAgent ? statusText : t('refreshing') },
            h('span', null, checkingAgent ? t('refreshing') : readingHealth ? t('readingHealth') : statusText),
          ),
        ),
        h(
          Button,
          {
            variant: 'outline',
            size: 'sm',
            disabled: props.readOnly || checkingAgent || refreshingPanel || retired,
            onClick: props.onCheck,
          },
          t('refresh'),
        ),
        h(
          Button,
          {
            variant: 'ghost',
            size: 'sm',
            ref: editTrigger,
            disabled: props.editorOpen || confirming,
            onClick: props.onEdit,
          },
          t('edit'),
        ),
        h(Menu, {
          open: menu,
          portal: true,
          align: 'end',
          dense: true,
          autoFocus: true,
          items: [{ id: 'delete', label: t('remove'), danger: true, disabled: props.readOnly || props.editing }],
          onClose: () => setMenu(false),
          onSelect: (action: string) => {
            setMenu(false)
            if (action === 'delete' && !props.readOnly && !props.editing) setRemoval(config)
          },
          anchor: h(
            Button,
            {
              variant: 'ghost',
              size: 'sm',
              ref: trigger,
              disabled: confirming,
              'aria-label': t('manageNamed', { name: config.name }),
              'aria-haspopup': 'menu',
              'aria-expanded': menu,
              onClick: () => setMenu(!menu),
            },
            h(IconChevronDownOutlineMedium, { size: 12 }),
          ),
        }),
      ),
    ),
  ]
  if (diagnostic !== undefined) {
    children.push(
      h(
        'div',
        { key: 'diagnostic', className: css.diagnostic },
        h(
          'p',
          previous ? { className: css.hint } : { className: css.error, role: 'alert' },
          retired ? diagnostic.message : t('previousDiagnostic', { message: diagnostic.message }),
        ),
        diagnostic.reference
          ? h(
              'details',
              { className: css.preferenceDetails },
              h(
                'summary',
                null,
                h(IconChevronDownOutlineMedium, { size: 14, className: css.chevron }),
                t('errorReference'),
              ),
              h('code', null, diagnostic.reference),
            )
          : null,
      ),
    )
  }
  if (!requestFailed && state === 'auth-required') {
    const hint = agentLoginHint(id, config)
    const personalOAuth = healthRow?.probe.status === 'error' ? healthRow.probe.personalOAuth : undefined
    children.push(
      h(
        'p',
        { key: 'login-hint', className: css.hint, style: { whiteSpace: 'pre-line' } },
        personalOAuth === undefined ? null : t(personalOAuth ? 'agyAuthorize' : 'agyNoMethod') + '\n',
        hint === undefined
          ? t('loginGenericInstruction')
          : t(personalOAuth === undefined ? 'loginInstruction' : 'loginSetupInstruction', {
              hint: hint.includes('\n') ? '\n' + hint : hint,
            }),
      ),
    )
  }
  if (!requestFailed && state === 'incompatible') {
    children.push(h('p', { key: 'incompatible-hint', className: css.hint }, t('incompatibleInstruction')))
  }

  if (confirming)
    children.push(
      h(AgentRemoval, {
        key: 'delete',
        id,
        name: config.name,
        t,
        panel,
        readOnly: props.readOnly,
        onCancel: () => setRemoval(undefined),
        onDeleted: props.onDeleted,
      }),
    )
  if (props.stale) {
    children.length = 0
    children.push(h('p', { key: 'conflict', role: 'alert', className: css.notice }, t('draftStale')))
  }
  if (props.editing) {
    children.push(
      h(AgentForm, {
        picker: props.picker,
        key: `edit-${id}-${props.editorKey}`,
        t,
        initial: draftFromAgent(id, config),
        reasoningGroups: props.stale || props.readOnly || requestFailed ? undefined : healthRow?.reasoningGroups,
        editingId: id,
        showCommand: launchFailed,
        agents: props.agents,
        readOnly: props.readOnly || props.stale,
        panel,
        editorKey: props.editorKey,
        onClose: props.onCloseEditor,
        onOpenAgent: props.onOpenAgent,
      }),
    )
  }

  return h('li', { className: css.rowCard, 'data-dsh-acp-agent': props.id }, children)
}
