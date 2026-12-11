import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { ButtonHTMLAttributes, FocusEvent, ReactNode, Ref } from 'react'
import {
  IconChevronDownOutlineMedium,
  IconChevronRightOutlineMedium,
  IconChevronLeftOutlineMedium,
  Menu,
  Tooltip,
  focusWithoutRing,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { MenuEntry } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { expandedAgentControlGroups } from './agent-session-controls.ts'
import type { AgentControlChoice, AgentControlGroup, AgentControlTranslate } from './agent-session-controls.ts'
import css from './AcpAgentControl.module.css'
import type { AcpNativeCommandDirectory } from '../../contract/remote.ts'
import { NativeCommandDirectory } from './NativeCommandDirectory.ts'

type Props = {
  readonly groups: readonly AgentControlGroup[]
  readonly nativeCommands?: AcpNativeCommandDirectory & { readonly owner: string }
  readonly footer?: readonly MenuEntry[]
  readonly label: string
  readonly triggerProps?:
    | (Pick<ButtonHTMLAttributes<HTMLButtonElement>, 'className' | 'style'> & {
        ref: Ref<HTMLButtonElement>
      })
    | undefined
  readonly primaryGroup?: AgentControlGroup | undefined
  readonly expanded?: boolean
  readonly inlineSetting?: string
  readonly pendingIntent?: boolean
  readonly actions?: readonly { id: string; label: string; run(): void }[]
  readonly t: AgentControlTranslate
  readonly open: boolean
  readonly disabled?: boolean
  readonly side?: 'top' | 'bottom'
  readonly align?: 'start' | 'end'
  readonly onOpenChange: (open: boolean) => void
  readonly onSelect: (choice: AgentControlChoice) => void
}

/** One native menu for main sessions, member modes and batch modes.
 * Callers supply visible choices and write permissions; presentation never
 * derives authority from whether the menu is shown in a team or composer.
 */
export function AgentSessionMenu({
  groups,
  nativeCommands,
  footer,
  label,
  triggerProps,
  primaryGroup,
  expanded,
  inlineSetting,
  pendingIntent,
  actions,
  t,
  open,
  disabled,
  side = 'top',
  align = 'start',
  onOpenChange,
  onSelect,
}: Props): ReactNode {
  const [pane, setPane] = useState<string | null>(null)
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
  const firstContent = useRef<HTMLSpanElement>(null)
  const group = groups.find((candidate) => candidate.id === pane) ?? primaryGroup
  const selected = group?.choices.find((choice) => choice.current)
  const atRoot = pane === null || !groups.some((candidate) => candidate.id === pane)
  useEffect(() => {
    if (!open) setPane(null)
  }, [open])
  useLayoutEffect(() => {
    if (!open) return
    // The list is portaled to avoid clipping inside the team panel. Focus its
    // first native row after replacing a pane, retaining native arrow keys.
    const first = firstContent.current
      ?.closest('[role=menu]')
      ?.querySelector<HTMLButtonElement>('[role=menuitem]:not(:disabled)')
    if (first !== null && first !== undefined) focusWithoutRing(first)
  }, [open, group?.id])
  const groupRows = groups
    .filter((item) => item.id !== primaryGroup?.id && !inlineGroups.includes(item))
    .map((item, index) => ({
      id: `setting:${item.id}`,
      label: h(
        'span',
        {
          className: css.settingRow,
          ref: group === undefined && index === 0 ? firstContent : undefined,
          title: item.description ?? undefined,
        },
        h('span', { className: css.settingName }, item.name),
        ' ',
        h('span', { className: css.currentValue, title: item.current }, item.current),
        h(IconChevronRightOutlineMedium, null),
      ),
      disabled: item.choices.length === 0,
    }))
  const items: MenuEntry[] = []
  if (group !== undefined) {
    if (!atRoot)
      items.push({
        id: 'back',
        label: h('span', { ref: firstContent }, t('agentControlBack')),
        icon: h(IconChevronLeftOutlineMedium, null),
      })
    items.push(
      { type: 'label', id: 'setting-title', text: group.name },
      ...(group.description ? [{ type: 'label' as const, id: 'setting-description', text: group.description }] : []),
      ...group.choices.flatMap((choice, index) => [
        ...(choice.group !== undefined && choice.group !== group.choices[index - 1]?.group
          ? [{ type: 'label' as const, id: `group:${index}`, text: choice.group }]
          : []),
        {
          id: `choice:${choice.id}`,
          disabled: choice.disabled,
          label: h(
            'span',
            {
              style: { whiteSpace: 'normal', overflowWrap: 'anywhere' },
              ref: atRoot && index === 0 ? firstContent : undefined,
            },
            choice.label,
            choice.description && h('br'),
            choice.description && h('small', { className: css.choiceDescription }, choice.description),
          ),
        },
      ]),
    )
  }
  if (atRoot) {
    items.push(...groupRows)
    if (nativeCommands) items.push({ id: 'native-commands', label: t('agentCommands') })
    for (const action of actions ?? []) items.push({ id: `action:${action.id}`, label: action.label })
  }
  if (items.length === 0)
    items.push({
      id: 'unavailable',
      label: h('span', null, t('agentControlUnavailable')),
      disabled: true,
    })
  return h(
    'span',
    {
      'data-dsh-acp-agent-control': true,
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
      selectedId: selected ? `choice:${selected.id}` : undefined,
      onClose: () => onOpenChange(false),
      onSelect: (id: string) => {
        if (id === 'native-commands' && nativeCommands) {
          // The menu row unmounts before Modal captures its return-focus target.
          if (anchor.current) focusWithoutRing(anchor.current)
          onOpenChange(false)
          setDirectoryConnection(nativeCommands.connectionId)
          return
        }
        if (id === 'back') {
          setPane(null)
          return
        }
        const action = atRoot ? actions?.find((candidate) => `action:${candidate.id}` === id) : undefined
        if (action !== undefined) {
          onOpenChange(false)
          action.run()
          return
        }
        const setting = atRoot ? groups.find((candidate) => `setting:${candidate.id}` === id) : undefined
        if (setting) {
          setPane(setting.id)
          return
        }
        const choice = group?.choices.find((candidate) => `choice:${candidate.id}` === id)
        if (choice === undefined || choice.disabled || disabled) return
        onOpenChange(false)
        onSelect(choice)
      },
      anchor: h(Tooltip, {
        label: primaryGroup?.name ?? t('agentControlTooltip'),
        portal: true,
        side: 'top',
        disabled: open,
        children: h(
          'button',
          {
            ref: (node: HTMLButtonElement | null) => {
              anchor.current = node
              const forwarded = triggerProps?.ref
              if (typeof forwarded === 'function') forwarded(node)
              else if (forwarded) forwarded.current = node
            },
            type: 'button',
            'data-acp-agent-menu-trigger': inlineSetting === undefined ? '' : undefined,
            'data-acp-expanded-setting': inlineSetting,
            style: triggerProps?.style,
            className: [css.trigger, triggerProps?.className].filter(Boolean).join(' '),
            disabled,
            'aria-label':
              inlineSetting && primaryGroup
                ? primaryGroup.name + ' · ' + label
                : label === t('agentControlTitle')
                  ? label
                  : `${t('agentControlTitle')} · ${label}`,
            'aria-haspopup': 'menu',
            'aria-expanded': open,
            onClick: () => {
              setPane(null)
              setInlineOpen(null)
              onOpenChange(!open)
            },
          },
          h('span', { className: css.triggerLabel }, label),
          h(IconChevronDownOutlineMedium, { className: `${css.chevron}${open ? ` ${css.chevronOpen}` : ''}` }),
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
