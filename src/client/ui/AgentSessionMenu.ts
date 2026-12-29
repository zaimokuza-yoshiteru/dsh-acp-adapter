import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { FocusEvent, ReactNode } from 'react'
import {
  IconChevronDownOutlineMedium,
  IconCheckOutlineMedium,
  IconCodeOutlineMedium,
  IconEnhanceOutlineMedium,
  IconGaugeOutlineMedium,
  IconPlanOutlineMedium,
  IconQuestionOutlineMedium,
  IconRefreshOutlineMedium,
  IconSlidersTwoOutlineMedium,
  IconTerminalOutlineMedium,
  IconWarningTriangleOutlineMedium,
  Menu,
  Tooltip,
  focusWithoutRing,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  agentControlSummary,
  bypassChoice,
  expandedAgentControlGroups,
  showAgentToggleName,
} from './agent-session-controls.ts'
import type { AgentControlChoice, AgentControlGroup, AgentControlTranslate } from './agent-session-controls.ts'
import { adapterPackage } from './portal-scope.ts'
import css from './AcpAgentControl.module.css'
import type { AcpNativeCommandDirectory } from '../../contract/remote.ts'
import { NativeCommandDirectory } from './NativeCommandDirectory.ts'

type Props = {
  readonly groups: readonly AgentControlGroup[]
  readonly nativeCommands?: AcpNativeCommandDirectory & { readonly owner: string }
  readonly footer?: readonly MenuEntry[]
  readonly label: string
  readonly agentIcon?: ReactNode
  readonly primaryGroup?: AgentControlGroup | undefined
  readonly expanded?: boolean
  readonly inlineSetting?: string
  readonly pendingIntent?: boolean
  readonly preferredSetting?: string | undefined
  readonly status?: string | undefined
  readonly unconfirmed?: boolean
  readonly actions?: readonly { id: string; label: string; run(): void }[]
  readonly t: AgentControlTranslate
  readonly open: boolean
  readonly disabled?: boolean
  readonly side?: 'top' | 'bottom'
  readonly align?: 'start' | 'end'
  readonly onOpenChange: (open: boolean) => void
  readonly onSelect: (choice: AgentControlChoice) => void
}

/** Known ACP ids only select artwork. They never grant a permission or add a setting. */
function controlIcon(group: AgentControlGroup | undefined, choice: AgentControlChoice | undefined, size: number) {
  if (bypassChoice(group, choice)) return h(IconWarningTriangleOutlineMedium, { size })
  const write = choice?.write
  const key = group?.kind === 'mode' ? (write?.kind === 'mode' ? write.id : write?.value) : group?.id
  switch (key) {
    case 'accept-edits':
    case 'code':
    case 'build':
      return h(IconCodeOutlineMedium, { size })
    case 'smart':
      return h(IconEnhanceOutlineMedium, { size })
    case 'ask':
      return h(IconQuestionOutlineMedium, { size })
    case 'plan':
      return h(IconPlanOutlineMedium, { size })
    case 'config:speed':
    case 'config:fast':
    case 'config:fast-mode':
      return h(IconGaugeOutlineMedium, { size })
    default:
      return h(IconSlidersTwoOutlineMedium, { size })
  }
}

/** DSH owns menu placement, keyboard navigation and the narrow single-page submenu. */
export function AgentSessionMenu({
  groups,
  nativeCommands,
  footer,
  label,
  agentIcon,
  primaryGroup,
  expanded,
  inlineSetting,
  pendingIntent,
  preferredSetting,
  status,
  unconfirmed,
  actions,
  t,
  open,
  disabled,
  side = 'top',
  align = 'start',
  onOpenChange,
  onSelect,
}: Props): ReactNode {
  const [directoryConnection, setDirectoryConnection] = useState<string | null>(null)
  useEffect(() => setDirectoryConnection(null), [nativeCommands?.connectionId])
  const anchor = useRef<HTMLButtonElement>(null)
  const [inlineOpen, setInlineOpen] = useState<string | null>(null)
  const [roomy, setRoomy] = useState(false)
  const hasSecondarySettings = groups.length > 1
  useLayoutEffect(() => {
    const composer = anchor.current?.closest('[data-composer-card]')
    if (!expanded || !hasSecondarySettings || !composer) return
    const measure = () => setRoomy(composer.getBoundingClientRect().width >= 720)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(composer)
    return () => observer.disconnect()
  }, [expanded, hasSecondarySettings])
  const inlineGroups = expanded && roomy ? expandedAgentControlGroups(groups, primaryGroup) : []
  const inlineVisible = inlineGroups.some((item) => item.id === inlineOpen)
  useLayoutEffect(() => {
    if (inlineOpen && !inlineVisible) setInlineOpen(null)
  }, [inlineOpen, inlineVisible])
  const lastFocused = useRef<EventTarget | null>(null)
  useLayoutEffect(() => {
    const button = anchor.current
    if (!button || !inlineSetting) return
    const main = button
      .closest('[data-acp-settings-container]')
      ?.querySelector<HTMLButtonElement>('[data-acp-agent-menu-trigger]')
    return () => {
      // A resize can remove this trigger while its portaled menu holds the keyboard.
      const active = button.ownerDocument.activeElement
      if (active === button || (active !== null && active === lastFocused.current)) main?.focus({ preventScroll: true })
    }
  }, [inlineSetting])
  const summary = agentControlSummary(groups, primaryGroup, inlineGroups, preferredSetting)
  const secondary = !unconfirmed && summary.visible
  const compactLabel = !primaryGroup && secondary ? secondary.name : label
  const toggleLabel = (group: AgentControlGroup, prefix?: ReactNode) =>
    h('span', { className: css.toggleLabel }, prefix, h('span', null, group.name), ' ', group.current)
  const showName = primaryGroup && secondary && showAgentToggleName(secondary)
  const separator = h('span', { className: css.separator }, ' · ')
  const main = primaryGroup?.choices.find((choice) => choice.current)
  const warn = bypassChoice(primaryGroup, main)
  const compactIcon = !warn && agentIcon
  const title = [
    ...(primaryGroup ? [primaryGroup.name, label] : [t('agentControlTooltip')]),
    ...summary.details,
    ...(status ? [status] : []),
  ].join(' · ')
  const choices = new Map<string, AgentControlChoice>()
  let selectedId: string | undefined
  const rows = (group: AgentControlGroup, child = false): MenuEntry[] => {
    const result: MenuEntry[] = [{ type: 'label', id: 'setting-title', text: group.name }]
    if (group.description) result.push({ type: 'label', id: 'setting-description', text: group.description })
    group.choices.forEach((choice, index) => {
      if (choice.group !== undefined && choice.group !== group.choices[index - 1]?.group)
        result.push({ type: 'label', id: `group:${index}`, text: choice.group })
      const id = JSON.stringify([group.id, choice.id])
      choices.set(id, choice)
      if (!child && choice.current) selectedId = id
      result.push({
        id,
        disabled: choice.disabled,
        // Native Menu owns the checkmark on the parent. Its child page has no selectedId.
        icon: child
          ? choice.current
            ? h(IconCheckOutlineMedium, { size: 14 })
            : null
          : group.kind === 'mode' || bypassChoice(group, choice)
            ? controlIcon(group, choice, 14)
            : undefined,
        label: h(
          'span',
          {
            'data-plugin': adapterPackage,
            className: css.choice,
            'aria-current': choice.current || undefined,
            'data-acp-choice-current': choice.current || undefined,
          },
          choice.label,
          choice.description && h('small', { className: css.choiceDescription }, ' ', choice.description),
        ),
      })
    })
    return result
  }
  const items = primaryGroup ? rows(primaryGroup) : []
  const others = groups.filter((item) => item.id !== primaryGroup?.id && !inlineGroups.includes(item))
  if (primaryGroup && (others.length || nativeCommands || actions?.length))
    items.push({ type: 'separator', id: 'settings-divider' })
  for (const item of others) {
    items.push({
      id: `setting:${item.id}`,
      icon: controlIcon(item, undefined, 14),
      label: h(
        'span',
        { 'data-plugin': adapterPackage, className: css.settingRow, title: item.description ?? undefined },
        h('span', { className: css.settingName }, item.name),
        ' ',
        h('span', { className: css.currentValue, title: item.current }, item.current),
      ),
      disabled: item.choices.length === 0,
      ...(item.choices.length && { submenu: rows(item, true) }),
    })
  }
  if (nativeCommands)
    items.push({ id: 'native-commands', label: t('agentCommands'), icon: h(IconTerminalOutlineMedium, { size: 14 }) })
  for (const action of actions ?? [])
    items.push({ id: `action:${action.id}`, label: action.label, icon: h(IconRefreshOutlineMedium, { size: 14 }) })
  if (items.length === 0)
    items.push({
      id: 'unavailable',
      label: h('span', null, t('agentControlUnavailable')),
      disabled: true,
    })
  return h(
    'span',
    {
      className: css.menuAnchor,
      onFocus: inlineSetting
        ? (event: FocusEvent) => {
            lastFocused.current = event.target
          }
        : undefined,
      'data-acp-settings-container': inlineSetting === undefined ? '' : undefined,
      'data-acp-intent-pending': pendingIntent || undefined,
    },
    h(Menu, {
      open,
      portal: true,
      autoFocus: true,
      side,
      align,
      items,
      returnFocus: () => anchor.current,
      selectedId,
      submenuBackLabel: t('agentControlBack'),
      onClose: () => onOpenChange(false),
      onSelect: (id: string) => {
        if (id === 'native-commands' && nativeCommands) {
          // The menu row unmounts before Modal captures its return-focus target.
          if (anchor.current) focusWithoutRing(anchor.current)
          onOpenChange(false)
          setDirectoryConnection(nativeCommands.connectionId)
          return
        }
        const action = actions?.find((candidate) => `action:${candidate.id}` === id)
        if (action !== undefined) {
          onOpenChange(false)
          action.run()
          return
        }
        const choice = choices.get(id)
        if (choice === undefined || choice.disabled || disabled) return
        onOpenChange(false)
        onSelect(choice)
      },
      anchor: h(Tooltip, {
        label: title,
        delayMs: 500,
        portal: true,
        side: 'top',
        disabled: open,
        children: h(
          'button',
          {
            ref: anchor,
            type: 'button',
            'data-acp-agent-menu-trigger': inlineSetting === undefined ? '' : undefined,
            'data-acp-expanded-setting': inlineSetting,
            'data-with-summary': secondary ? '' : undefined,
            'data-with-agent-icon': compactIcon ? '' : undefined,
            'aria-label': !unconfirmed && (inlineSetting || secondary) ? title : undefined,
            'aria-description': status,
            'aria-busy': disabled || undefined,
            className: css.trigger,
            'aria-disabled': disabled || undefined,
            'aria-haspopup': 'menu',
            'aria-expanded': open,
            onClick: () => {
              if (disabled) return
              setInlineOpen(null)
              onOpenChange(!open)
            },
          },
          h(
            'span',
            { className: css.triggerIcon, 'aria-hidden': true },
            inlineSetting || warn
              ? controlIcon(primaryGroup ?? summary.visible, main, 16)
              : h(IconSlidersTwoOutlineMedium, { size: 16 }),
          ),
          compactIcon && h('span', { className: css.compactAgentIcon, 'aria-hidden': true }, compactIcon),
          h(
            'span',
            { className: css.triggerText },
            h(
              'span',
              { className: css.triggerLabel },
              inlineSetting && primaryGroup && showAgentToggleName(primaryGroup)
                ? toggleLabel(primaryGroup)
                : compactLabel,
            ),
            secondary &&
              h(
                'span',
                { className: css.summary, 'data-acp-option-summary': secondary.id },
                showName ? toggleLabel(secondary, separator) : separator,
                !showName && secondary.current,
              ),
          ),
          secondary && summary.more > 0 && h('span', { className: css.more }, '+' + summary.more),
          h(IconChevronDownOutlineMedium, {
            size: 12,
            className: `${css.chevron}${open ? ` ${css.chevronOpen}` : ''}`,
          }),
        ),
      }),
      ...(footer === undefined || footer.length === 0 ? {} : { footer }),
    }),
    nativeCommands && directoryConnection === nativeCommands.connectionId
      ? h(NativeCommandDirectory, {
          key: directoryConnection,
          directory: nativeCommands,
          owner: nativeCommands.owner,
          t,
          close: () => setDirectoryConnection(null),
        })
      : null,
    ...inlineGroups.map((setting) =>
      h(AgentSessionMenu, {
        key: setting.id,
        groups: [setting],
        primaryGroup: setting,
        inlineSetting: setting.id,
        status,
        label: setting.current || setting.name,
        t,
        open: !open && inlineOpen === setting.id,
        ...(disabled === undefined ? {} : { disabled }),
        side,
        align,
        onOpenChange: (next) => {
          if (next) onOpenChange(false)
          setInlineOpen(next ? setting.id : null)
        },
        onSelect,
      }),
    ),
  )
}
