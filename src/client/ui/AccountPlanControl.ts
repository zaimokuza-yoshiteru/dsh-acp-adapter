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
import { accountUsageLinks, accountUsageProvider, customAccountProtocol } from '../../contract/account-usage.ts'
import { acpAgentIdFromRoute, acpProbeConfigKey } from '../../contract/agent-config.ts'
import type { AcpScopeSnapshot } from '../data/logic.ts'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import { composerSelection, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import { ApprovalReviewHistory, type ReadApprovalReviews } from './ApprovalReviewHistory.ts'
import { ApprovalReviewBadge } from './ApprovalReviewBadge.ts'
import type { ComposerReviewStatus } from '../data/stores/composer-review.ts'
import { accountLabels, accountIndicator, AccountUsageContent } from './AccountUsageRow.ts'
import type { AcpSectionWire } from './AcpSection.ts'
import { useAccountQuery } from './use-account-query.ts'
import { profileIcon } from './AgentIcon.ts'
import css from './AccountPlanControl.module.css'

type Props = PropsRuntime<'conversation.input.left'> &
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

/** Session-scoped review eligibility and a user-opened plan panel after the Agent settings. */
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
  const generation = useRouteOwnership((routes) => (provider ? routes.generations?.[provider] : undefined))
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
  const available = config && id ? accountUsageProvider(id, config) : undefined
  // A Go subscription belongs to OpenCode Console, never to a BYOK model.
  const queries = available === 'opencode' && !selection?.model?.startsWith('opencode-go/') ? undefined : available
  const targetKey =
    config && id ? JSON.stringify([sessionId, id, generation, selection?.model, acpProbeConfigKey(config)]) : null
  const [openedFor, setOpenedFor] = useState<string | null>(null)
  const links = config && id ? accountUsageLinks(id, config, selection?.model) : []
  const open = usePlanOpen((value) => value)
  const target = Boolean(queries || links.length)
  const manualLauncher = config && id && customAccountProtocol(id, config) ? acpProbeConfigKey(config) : undefined
  const labels = accountLabels(target ? queries : null, t, !!manualLauncher)
  const anchor = useRef<HTMLButtonElement>(null)
  const surface = useRef<HTMLDivElement>(null)
  useDismissOnOutsidePointer(anchor, open, setOpen, surface)
  const closeButton = useRef<HTMLButtonElement>(null)
  const keyboardOpen = useRef(false)
  const instanceId = useId()
  // A new target can only request the restricted automatic meter. Its details stay closed.
  const requiresClick = !target || openedFor !== targetKey
  const expanded = open && !requiresClick
  const query = useAccountQuery(
    permitted && (expanded || !manualLauncher) ? targetKey : null,
    id,
    queries,
    read,
    expanded,
    anchor,
    manualLauncher,
  )
  const indicator = accountIndicator(query.view, selection?.model, t, formatLocale?.() ?? 'en')
  const pending = query.phase === 'reading'
  const description = [labels.check, indicator?.details, pending && t(indicator ? 'accountUpdating' : 'accountReading')]
    .filter(Boolean)
    .join(' · ')
  const panelId = `dsh-acp-plan-${sessionId}-${instanceId}`
  const anchorStyle: CSSProperties & Record<'--acp-plan-anchor', string> = {
    '--acp-plan-anchor': `--acp-plan-${instanceId.replaceAll(':', '')}`,
  }
  useLayoutEffect(() => {
    if ((!permitted || requiresClick) && open) {
      setOpen(false)
      keyboardOpen.current = false
    }
    if (permitted && open && keyboardOpen.current) {
      closeButton.current?.focus({ preventScroll: true })
      keyboardOpen.current = false
    }
  }, [permitted, open, setOpen, requiresClick])
  useEffect(() => {
    if (reviewSession !== undefined && (reviewSession !== sessionId || !canReadReview || !owned))
      setReviewSession(undefined)
  }, [canReadReview, owned, reviewSession, sessionId])
  const reviewOpen = Boolean(review && canReadReview && reviewSession === sessionId)
  const showPlan = permitted && target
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
        label: description,
        side: 'top',
        delayMs: 500,
        portal: true,
        disabled: open,
        children: h<ComponentProps<'button'> & { 'data-stale': true | undefined }>(
          'button',
          {
            type: 'button',
            ref: anchor,
            style: anchorStyle,
            className: css.trigger,
            'aria-expanded': open,
            'aria-controls': open ? panelId : undefined,
            'aria-label': labels.check,
            'aria-busy': pending || undefined,
            'aria-description': indicator?.details,
            'data-stale': query.view?.stale || undefined,
            onClick: (event: MouseEvent<HTMLButtonElement>) => {
              if (open) return close()
              keyboardOpen.current = event.detail === 0
              setOpenedFor(targetKey)
              setOpen(true)
            },
            onKeyDown: (event: KeyboardEvent<HTMLButtonElement>) => {
              if (open && event.key === 'Escape') {
                event.stopPropagation()
                close()
              }
            },
          },
          indicator
            ? h(
                'span',
                { className: css.meter, 'data-dsh-acp-quota': '' },
                h('span', { className: css.period }, indicator.period),
                indicator.value !== null && h('progress', { value: indicator.value, max: 100, 'aria-hidden': true }),
                h('span', null, indicator.amount),
                query.view?.stale && h('span', { 'aria-hidden': true }, '!'),
              )
            : pending && (queries === 'devin' || queries === 'codex')
              ? h('span', { className: css.loadingMeter, 'aria-hidden': true })
              : h(IconGaugeOutlineMedium, { size: 16 }),
        ),
      }),
    open && showPlan && !requiresClick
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
                config && id && profileIcon(id, config, 19),
                config ? `${config.name} · ${labels.title}` : labels.title,
              ),
              h(
                'button',
                {
                  type: 'button',
                  ref: closeButton,
                  onClick: close,
                  className: css.close,
                  'aria-label': labels.close,
                },
                h(IconCloseOutlineMedium, { size: 16 }),
              ),
            ),
            target && config && id
              ? h(AccountUsageContent, {
                  locale: formatLocale?.(),
                  key: `${id}:${acpProbeConfigKey(config)}`,
                  id,
                  provider: queries,
                  manualKey: manualLauncher,
                  read: queries ? read : undefined,
                  links,
                  query,
                  t,
                })
              : h('span', { role: 'status' }, t('accountNotProvided')),
          ),
        )
      : null,
  )
}
