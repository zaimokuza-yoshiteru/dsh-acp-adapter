import {
  createElement as h,
  useId,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type ComponentProps,
  type KeyboardEvent,
  type MouseEvent,
} from 'react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import {
  IconCloseOutlineMedium,
  IconGaugeOutlineMedium,
  MenuSurface,
  Tooltip,
  useDismissOnOutsidePointer,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import { accountUsageLinks, accountUsageProvider } from '../../contract/account-usage.ts'
import { acpAgentIdFromRoute, acpProbeConfigKey } from '../../contract/agent-config.ts'
import type { AcpScopeSnapshot } from '../data/logic.ts'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import { composerSelection, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import { ApprovalReviewHistory, type ReadApprovalReviews } from './ApprovalReviewHistory.ts'
import { ApprovalReviewBadge } from './ApprovalReviewBadge.ts'
import type { ComposerReviewStatus } from '../data/stores/composer-review.ts'
import { AccountUsageRow } from './AccountUsageRow.ts'
import type { AcpSectionWire } from './AcpSection.ts'
import css from './AccountPlanControl.module.css'

type Props = PropsRuntime<'conversation.input.right'> &
  PropsLocale<'acpActivity'> &
  Pick<ComposerDefaultProvider, 'watchDefaultProvider'> & {
    getDefaultSelection(): Promise<{ provider: string; model: string } | undefined>
    useAccountSettings: SnapshotSelectorHook<AcpScopeSnapshot>
    useRouteOwnership: UseRouteOwnership
    usePlanOpen: SnapshotSelectorHook<boolean>
    useReviewStatus: SnapshotSelectorHook<ComposerReviewStatus | null>
    setOpen(open: boolean): void
    read: AcpSectionWire['accountUsage']
    readReviews: ReadApprovalReviews
    formatLocale?(): string
  }

/** Session-scoped review eligibility and a user-opened plan panel beside the model selector. */
export function AccountPlanControl({
  sessionId,
  useProjection,
  useAccess,
  useRemoteAccess,
  useAccountSettings,
  useDocumentPortal,
  useRouteOwnership,
  getDefaultSelection,
  watchDefaultProvider,
  usePlanOpen,
  useReviewStatus,
  setOpen,
  read,
  readReviews,
  formatLocale,
  t,
}: Props) {
  const Portal = useDocumentPortal()
  const fallback = useComposerDefault(getDefaultSelection, watchDefaultProvider)
  const selection = composerSelection(useProjection('modelSelection'), fallback)
  const provider = selection?.provider
  const owned = useRouteOwnership((routes) => includesRoute(routes.providers, provider))
  const id = provider && owned ? acpAgentIdFromRoute(provider) : undefined
  const config = useAccountSettings((snapshot) =>
    id && snapshot.status === 'ready' && snapshot.writable ? snapshot.value?.agents?.[id] : undefined,
  )
  const canReadReview = useAccess('dshAcp/recentApprovalReviews') === true
  const [reviewSession, setReviewSession] = useState<string | undefined>()
  const mayRead = useRemoteAccess('dshAcp/accountUsage')
  const mayManage = useRemoteAccess('settings/mutate')
  const permitted = mayRead && mayManage
  const review = useReviewStatus((current) => (owned && current && current.provider === provider ? current.view : null))
  const queries = config && id ? accountUsageProvider(id, config) : undefined
  const links = config && id ? accountUsageLinks(id, config, selection?.model) : []
  const open = usePlanOpen((value) => value)
  const target = Boolean(queries || links.length)
  const anchor = useRef<HTMLButtonElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  useDismissOnOutsidePointer(anchor, open, setOpen, surface)
  const closeButton = useRef<HTMLButtonElement>(null)
  const keyboardOpen = useRef(false)
  const instanceId = useId()
  const panelId = `dsh-acp-plan-${sessionId}-${instanceId}`
  const anchorStyle: CSSProperties & Record<'--acp-plan-anchor', string> = {
    '--acp-plan-anchor': `--acp-plan-${instanceId.replaceAll(':', '')}`,
  }
  useLayoutEffect(() => {
    if (!permitted && open) setOpen(false)
    if (permitted && open && keyboardOpen.current) {
      closeButton.current?.focus({ preventScroll: true })
      keyboardOpen.current = false
    }
  }, [permitted, open, setOpen])
  useEffect(() => {
    if (reviewSession !== undefined && (reviewSession !== sessionId || !canReadReview || !owned))
      setReviewSession(undefined)
  }, [canReadReview, owned, reviewSession, sessionId])
  const reviewOpen = Boolean(review && canReadReview && reviewSession === sessionId)
  const showPlan = permitted && (target || open)
  if (!showPlan && !review) return null
  const close = () => {
    setOpen(false)
    anchor.current?.focus({ preventScroll: true })
  }
  return h(
    'span',
    {
      className: css.anchor,
      'data-dsh-acp-indicators': sessionId,
      'data-dsh-acp-plan-control': showPlan ? sessionId : undefined,
    },
    review &&
      h(ApprovalReviewBadge, {
        view: review,
        t,
        open: reviewOpen,
        onOpen: canReadReview ? () => setReviewSession(sessionId) : undefined,
      }),
    reviewOpen &&
      review &&
      h(ApprovalReviewHistory, {
        key: sessionId,
        sessionId,
        current: review.state,
        revision: review.historyRevision,
        read: readReviews,
        locale: formatLocale?.(),
        close: () => setReviewSession(undefined),
        t,
      }),
    showPlan &&
      h(Tooltip, {
        label: t('accountCheck'),
        side: 'top',
        delayMs: 500,
        portal: true,
        disabled: open,
        children: h<ComponentProps<'button'>>(
          'button',
          {
            type: 'button',
            ref: anchor,
            style: anchorStyle,
            className: css.trigger,
            'aria-expanded': open,
            'aria-controls': open ? panelId : undefined,
            'aria-label': t('accountCheck'),
            onClick: (event: MouseEvent<HTMLButtonElement>) => {
              if (open) return close()
              keyboardOpen.current = event.detail === 0
              setOpen(true)
            },
            onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
              if (open && event.key === 'Escape') {
                event.stopPropagation()
                close()
              }
            },
          },
          h(IconGaugeOutlineMedium, { size: 14 }),
        ),
      }),
    open && showPlan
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
              'aria-labelledby': `${panelId}-title`,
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
                { id: `${panelId}-title` },
                config ? `${config.name} · ${t('accountTitle')}` : t('accountTitle'),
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
                  key: `${id}:${acpProbeConfigKey(config)}`,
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
  )
}
