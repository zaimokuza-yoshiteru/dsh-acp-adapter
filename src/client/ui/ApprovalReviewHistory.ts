import { reviewSourceNames } from '../../contract/review-source.ts'
import {
  createElement as h,
  Fragment,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type ReactElement,
} from 'react'
import { Button, IconChevronRightOutlineMedium } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ScopedModal } from './ScopedModal.ts'
import type { AcpReviewHistoryEntry } from '../../contract/review-history.ts'
import type { AcpSessionApprovalReviewView } from '../../contract/remote.ts'
import { readReviewPages, reviewKey, type ReadApprovalReviews, type ReviewPages } from '../data/review-history-pages.ts'
import type { AgentControlTranslate } from './agent-session-controls.ts'
import {
  reviewJudgmentLabel,
  reviewReplyLabel,
  reviewScopeLabel,
  reviewSourceLabel,
  reviewToolLabel,
} from './review-history-labels.ts'
import { formatReviewArguments, reviewCommandPreview } from './review-operation-display.ts'
import css from './ApprovalReviewHistory.module.css'

export type { ReadApprovalReviews } from '../data/review-history-pages.ts'

const shortReply = {
  allow_once: 'reviewReplyAllowed',
  reject_once: 'reviewReplyRejected',
  allow_always: 'reviewReplyAlwaysAllow',
  reject_always: 'reviewReplyAlwaysReject',
  withdrawn: 'reviewReplyWithdrawn',
  unrecorded: 'reviewReplyPending',
  cancelled: 'auditStatusCancelled',
  selected: 'auditStatusSelected',
} as const

function actionSummary(row: AcpReviewHistoryEntry, t: AgentControlTranslate): string {
  const detail = row.detail
  return (
    reviewCommandPreview(detail) ||
    detail?.paths?.[0] ||
    (row.operation
      ? t('reviewToolUnrecorded', { tool: t(reviewToolLabel[row.operation]) })
      : t('reviewActionUnrecorded'))
  )
}

function reviewDetails(row: AcpReviewHistoryEntry, t: AgentControlTranslate, locale: string | undefined) {
  const { command, argv, paths } = row.detail ?? {}
  const argumentsText = argv?.length ? formatReviewArguments(argv) : undefined
  const displayedCommand = command && reviewCommandPreview(row.detail)
  const judgment = [t(reviewJudgmentLabel[row.judgment]), row.scope && t(reviewScopeLabel[row.scope])]
    .filter(Boolean)
    .join(' · ')
  const reviewer =
    row.reviewer && Object.hasOwn(reviewSourceNames, row.reviewer) ? reviewSourceNames[row.reviewer] : undefined
  const rejected = row.reply === 'reject_once' || row.reply === 'reject_always'
  const reason =
    row.reason ?? (row.failureCode && t(row.failureCode)) ?? (rejected ? t('reviewMissingRejectReason') : undefined)
  const values = [
    [t('reviewCommand'), displayedCommand && h('code', { dir: 'auto' }, displayedCommand)],
    [
      t('reviewArguments'),
      argumentsText && argumentsText !== displayedCommand && h('code', { dir: 'auto' }, argumentsText),
    ],
    [
      t('reviewPaths'),
      paths?.length &&
        h(
          'ul',
          { className: css.paths },
          ...paths.map((path, index) => h('li', { key: index }, h('code', { dir: 'auto' }, path))),
        ),
    ],
    [t('reviewJudgment'), judgment],
    [t('reviewReason'), reason],
    [t('auditReviewAlternative'), row.alternative],
    [t('reviewFinalReply'), t(reviewReplyLabel[row.reply])],
    [
      t('reviewWithdrawnReply'),
      row.reply === 'withdrawn' && row.withdrawnReply && t(reviewReplyLabel[row.withdrawnReply]),
    ],
    [
      t(row.reply === 'withdrawn' ? 'reviewWithdrawnSource' : 'reviewReplySource'),
      row.source && t(reviewSourceLabel[row.source]),
    ],
    [t('reviewModel'), [reviewer, row.model].filter(Boolean).join(' · ')],
    [t('reviewToolKind'), row.operation && t(reviewToolLabel[row.operation])],
    [t('reviewStartedAt'), row.reviewTime === undefined ? undefined : new Date(row.reviewTime).toLocaleString(locale)],
    [t('reviewUpdatedAt'), row.time !== row.reviewTime && new Date(row.time).toLocaleString(locale)],
    [
      t('reviewDuration'),
      row.durationMs === undefined
        ? undefined
        : new Intl.NumberFormat(locale, { style: 'unit', unit: 'millisecond' }).format(row.durationMs),
    ],
  ] as const
  return h(
    'dl',
    { className: css.details },
    ...values
      .filter(([, value]) => value)
      .map(([label, value]) => h('div', { key: label }, h('dt', null, label), h('dd', { dir: 'auto' }, value))),
  )
}

interface Query {
  sessionId: string
  read: ReadApprovalReviews
  change: number | string
  refresh: number
}

function sameQuery(a: Query, b: Query): boolean {
  return a.sessionId === b.sessionId && a.read === b.read && a.change === b.change && a.refresh === b.refresh
}

export function ApprovalReviewHistory({
  sessionId,
  read,
  current,
  revision,
  locale,
  close,
  t,
}: {
  sessionId: string
  read: ReadApprovalReviews
  current: AcpSessionApprovalReviewView['state']
  revision?: number | undefined
  locale?: string | undefined
  close(): void
  t: AgentControlTranslate
}): ReactElement {
  const id = useId()
  const [expanded, setExpanded] = useState<number | undefined>()
  const [depth, setDepth] = useState(1)
  const [refresh, setRefresh] = useState(0)
  const [retryPage, setRetryPage] = useState(0)
  const [status, setStatus] = useState<'loading' | 'ready' | 'failed' | 'more-failed'>('loading')
  const [shown, setShown] = useState<{ query: Query; page: ReviewPages }>()
  const cache = useRef<typeof shown>(undefined)
  const scroller = useRef<HTMLDivElement>(null)
  const loadButton = useRef<HTMLButtonElement>(null)
  const nextFocus = useRef<number | undefined>(undefined)
  // New Hosts identify changes to settled reviews; older Hosts report only live reviewer state.
  const change = revision ?? current
  useEffect(() => {
    const controller = new AbortController()
    const query = { sessionId, read, change, refresh }
    const previous = cache.current && sameQuery(query, cache.current.query) ? cache.current.page : undefined
    setStatus('loading')
    void readReviewPages(read, sessionId, depth, controller.signal, previous).then(
      (page) => {
        if (controller.signal.aborted) return
        const button = loadButton.current
        if (
          previous &&
          button &&
          button.ownerDocument.activeElement === button &&
          page.rows.length > previous.rows.length
        )
          nextFocus.current = reviewKey(page.rows[previous.rows.length]!)
        cache.current = { query, page }
        setShown(cache.current)
        setStatus('ready')
      },
      () => {
        if (controller.signal.aborted) return
        if (!previous) {
          cache.current = undefined
          setShown(undefined)
        }
        setStatus(previous ? 'more-failed' : 'failed')
      },
    )
    return () => controller.abort()
  }, [sessionId, read, change, refresh, depth, retryPage])
  useEffect(() => {
    if (nextFocus.current !== undefined) {
      scroller.current?.querySelector<HTMLButtonElement>(`[data-acp-review-row="${nextFocus.current}"] button`)?.focus()
      nextFocus.current = undefined
    }
  }, [shown])
  const page = shown?.query.sessionId === sessionId ? shown.page : undefined
  const hasRows = Boolean(page?.rows.length)
  const [visibleColumns, setVisibleColumns] = useState(5)
  useLayoutEffect(() => {
    const region = scroller.current
    const viewport = region?.ownerDocument.defaultView
    if (!region || !viewport) return
    // A colspan larger than the visible header count creates phantom columns in a fixed-layout table.
    const measure = () =>
      setVisibleColumns(
        Array.from(region.querySelectorAll('thead th')).filter(
          (cell) => viewport.getComputedStyle(cell).display !== 'none',
        ).length,
      )
    measure()
    const observer = new viewport.ResizeObserver(measure)
    observer.observe(region)
    return () => observer.disconnect()
  }, [hasRows])
  const time = new Intl.DateTimeFormat(locale, { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })
  const olderFailed = status === 'more-failed'
  const toggle = (key: number) => setExpanded((old) => (old === key ? undefined : key))

  return h(ScopedModal, {
    open: true,
    title: t('reviewHistoryTitle'),
    closeLabel: t('auditClose'),
    onClose: close,
    className: css.dialog!,
    contentClassName: css.content!,
    footer: h(
      Button,
      { variant: 'outline', size: 'sm', disabled: status === 'loading', onClick: () => setRefresh((n) => n + 1) },
      t('auditRefresh'),
    ),
    children: page?.rows.length
      ? h(
          Fragment,
          null,
          h(
            'div',
            { className: css.region, ref: scroller },
            h(
              'table',
              { 'aria-label': t('reviewHistoryTitle'), className: css.table },
              h(
                'thead',
                null,
                h(
                  'tr',
                  null,
                  h('th', { scope: 'col', className: css.actionCol }, t('reviewAction')),
                  h('th', { scope: 'col', className: css.resultCol }, t('reviewResult')),
                  h('th', { scope: 'col', className: css.toolCol }, t('reviewToolKind')),
                  h('th', { scope: 'col', className: css.sourceCol }, t('reviewReplySource')),
                  h('th', { scope: 'col', className: css.timeCol }, t('auditTime')),
                ),
              ),
              h(
                'tbody',
                null,
                ...page.rows.map((row) => {
                  const key = reviewKey(row)
                  const open = expanded === key
                  const detailId = id + '-detail-' + key
                  const action = actionSummary(row, t)
                  const tool = row.operation && t(reviewToolLabel[row.operation])
                  const pathAction =
                    !row.detail?.command && !row.detail?.argv?.length && row.detail?.paths?.length && tool
                  const displayTime = row.reviewTime ?? row.time
                  const result = t(shortReply[row.reply])
                  return h(
                    Fragment,
                    { key },
                    h(
                      'tr',
                      {
                        'data-acp-review-row': key,
                        'data-expanded': open || undefined,
                        className: css.summary,
                        onClick: () => toggle(key),
                      },
                      h(
                        'td',
                        null,
                        h(
                          'button',
                          {
                            type: 'button',
                            className: css.action,
                            'aria-expanded': open,
                            'aria-controls': open ? detailId : undefined,
                            'aria-label': t('reviewToggleAction', {
                              action: pathAction ? t('reviewPathAction', { tool, path: action }) : action,
                              result,
                            }),
                          },
                          h(IconChevronRightOutlineMedium, { size: 14, className: css.chevron! }),
                          h(
                            'span',
                            { className: css.actionText, dir: 'auto' },
                            pathAction ? h('span', { className: css.compactTool }, tool, ' · ') : null,
                            action,
                          ),
                        ),
                      ),
                      h(
                        'td',
                        { className: css.resultCol },
                        h('span', { className: css.result, 'data-reply': row.reply }, result),
                      ),
                      h('td', { className: css.toolCol }, row.operation && t(reviewToolLabel[row.operation])),
                      h(
                        'td',
                        { className: css.sourceCol },
                        row.reply === 'withdrawn' ? '—' : row.source && t(reviewSourceLabel[row.source]),
                      ),
                      h(
                        'td',
                        { className: css.timeCol },
                        h(
                          'time',
                          {
                            dateTime: new Date(displayTime).toISOString(),
                            title: new Date(displayTime).toLocaleString(locale),
                          },
                          time.format(displayTime),
                        ),
                      ),
                    ),
                    open &&
                      h(
                        'tr',
                        { id: detailId, 'data-acp-review-detail': key },
                        h('td', { colSpan: visibleColumns }, reviewDetails(row, t, locale)),
                      ),
                  )
                }),
              ),
            ),
            page.nextBeforeSeq !== undefined &&
              h(
                'div',
                { className: css.pagination },
                olderFailed ? h('p', { role: 'status' }, t('reviewOlderFailed')) : null,
                h(
                  Button,
                  {
                    ref: loadButton,
                    variant: 'ghost',
                    size: 'sm',
                    'aria-disabled': status === 'loading',
                    onClick: () => {
                      if (status === 'loading') return
                      if (olderFailed) setRetryPage((n) => n + 1)
                      else setDepth(page.depth + 1)
                    },
                  },
                  t(status === 'loading' ? 'auditLoadingShort' : 'auditLoadMore'),
                ),
              ),
          ),
        )
      : h(
          'p',
          { role: 'status', className: css.empty },
          t(
            status === 'failed'
              ? 'reviewHistoryFailed'
              : status === 'loading'
                ? 'auditLoadingShort'
                : 'reviewHistoryEmpty',
          ),
        ),
  })
}
