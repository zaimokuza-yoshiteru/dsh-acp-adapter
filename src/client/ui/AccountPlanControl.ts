import {
  createElement as h,
  useId,
  useLayoutEffect,
  useRef,
  type CSSProperties,
  type ReactNode,
  type ComponentProps,
} from 'react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  IconCloseOutlineMedium,
  MenuSurface,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { accountUsageLinks, accountUsageProvider } from '../../contract/account-usage.ts'
import { acpAgentIdFromRoute, acpProbeConfigKey } from '../../contract/agent-config.ts'
import type { AcpScopeSnapshot } from '../data/logic.ts'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import { composerSelection, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import type { AgentSessionMenu } from './AgentSessionMenu.ts'
import { AccountUsageRow } from './AccountUsageRow.ts'
import type { AcpSectionWire } from './AcpSection.ts'
import css from './AccountPlanControl.module.css'

export type AccountPlanProps = PropsRuntime<'conversation.input.left'> &
  PropsLocale<'acpActivity'> &
  Pick<ComposerDefaultProvider, 'watchDefaultProvider'> & {
    getDefaultSelection(): Promise<{ provider: string; model: string } | undefined>
    useAccountSettings: SnapshotSelectorHook<AcpScopeSnapshot>
    useRouteOwnership: UseRouteOwnership
    usePlanOpen: SnapshotSelectorHook<boolean>
    setPlanOpen(open: boolean): void
    read: AcpSectionWire['accountUsage']
    formatLocale?(): string
  }

/** The composer owns account reads and the panel opened from its session settings. */
export function useAccountPlanControl({
  sessionId,
  useProjection,
  useRemoteAccess,
  useAccountSettings,
  useDocumentPortal,
  useRouteOwnership,
  getDefaultSelection,
  watchDefaultProvider,
  usePlanOpen,
  setPlanOpen,
  read,
  formatLocale,
  t,
}: AccountPlanProps): {
  action: { id: string; label: string; run(): void } | undefined
  triggerProps: ComponentProps<typeof AgentSessionMenu>['triggerProps']
  panel: ReactNode
} {
  const Portal = useDocumentPortal()
  const fallback = useComposerDefault(getDefaultSelection, watchDefaultProvider)
  const selection = composerSelection(useProjection('modelSelection'), fallback)
  const provider = selection?.provider
  const owned = useRouteOwnership((routes) => includesRoute(routes.providers, provider))
  const id = provider && owned ? acpAgentIdFromRoute(provider) : undefined
  const config = useAccountSettings((snapshot) =>
    id && snapshot.status === 'ready' && snapshot.writable ? snapshot.value?.agents?.[id] : undefined,
  )
  const mayRead = useRemoteAccess('dshAcp/accountUsage')
  const mayManage = useRemoteAccess('settings/mutate')
  const permitted = mayRead && mayManage && owned
  const queries = config && id ? accountUsageProvider(id, config) : undefined
  const links = config && id ? accountUsageLinks(id, config, selection?.model) : []
  const open = usePlanOpen((current) => current)
  useLayoutEffect(() => setPlanOpen(false), [sessionId, setPlanOpen])
  const target = Boolean(queries || links.length)
  const anchor = useRef<HTMLButtonElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  useDismissOnOutsidePointer(anchor, open, setPlanOpen, surface)
  const closeButton = useRef<HTMLButtonElement>(null)
  const instanceId = useId()
  const panelId = 'dsh-acp-plan-' + sessionId + '-' + instanceId
  const anchorStyle: CSSProperties & Record<'--acp-plan-anchor', string> = {
    '--acp-plan-anchor': '--acp-plan-' + instanceId.replaceAll(':', ''),
  }
  useLayoutEffect(() => {
    if (!permitted && open) setPlanOpen(false)
    if (permitted && open) closeButton.current?.focus({ preventScroll: true })
  }, [permitted, open, setPlanOpen])
  const close = () => {
    setPlanOpen(false)
    anchor.current?.focus({ preventScroll: true })
  }
  return {
    action:
      permitted && (target || open)
        ? { id: 'account-plan', label: t('accountTitle'), run: () => setPlanOpen(true) }
        : undefined,
    triggerProps: { ref: anchor, style: anchorStyle, className: css.anchor },
    panel:
      permitted && open
        ? h(
            Portal,
            null,
            h(
              MenuSurface,
              {
                id: panelId,
                ref: surface,
                role: 'region',
                className: css.panel,
                style: anchorStyle,
                'aria-labelledby': panelId + '-title',
                onKeyDown: (event) => {
                  if (event.key === 'Escape') {
                    event.stopPropagation()
                    close()
                  }
                },
              },
              h(
                'header',
                { className: css.header },
                h(
                  'strong',
                  { id: panelId + '-title' },
                  config ? config.name + ' · ' + t('accountTitle') : t('accountTitle'),
                ),
                h(
                  'button',
                  {
                    type: 'button',
                    ref: closeButton,
                    onClick: close,
                    className: css.close,
                    'aria-label': t('accountClose'),
                  },
                  h(IconCloseOutlineMedium, { size: 16 }),
                ),
              ),
              target && config && id
                ? h(AccountUsageRow, {
                    locale: formatLocale?.(),
                    key: id + ':' + acpProbeConfigKey(config),
                    id,
                    read: queries ? read : undefined,
                    links,
                    expanded: true,
                    t,
                  })
                : h('span', { role: 'status' }, t('accountNotProvided')),
            ),
          )
        : null,
  }
}
