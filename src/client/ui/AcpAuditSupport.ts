import { createElement as h, useEffect, useRef, useState } from 'react'
import { Button, Pill } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ACP_SUPPORT_EXPORT_ROW_LIMIT } from '../../contract/diagnostics.ts'
import { auditAccessDenied } from '../data/audit-status.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import type { AcpUiFeedback } from '../data/feedback.ts'
import {
  AcpSupportExportError,
  type AcpSupportExport,
  type SupportRange,
  collectAcpSupportExport,
  downloadAcpSupportExport,
} from '../data/acp-support-export.ts'
import type { AcpLocaleKey } from './locales.ts'
import css from './AcpAuditHeaderAction.module.css'

declare const __DSH_ACP_ADAPTER_VERSION__: string

type Translate = (key: AcpLocaleKey, params?: Record<string, string | number>) => string

interface Props {
  sessionId: string
  canExport?: boolean
  canReadRecovery?: boolean
  remote?: AcpRemoteLike
  pendingHuman?: (sessionId: string) => object | undefined
  feedback?: AcpUiFeedback
  isCurrent?: () => boolean
  t: Translate
  locale?: string
  onDenied: () => void
}

function describeLog(log: AcpSupportExport['audit'] | AcpSupportExport['activity']) {
  return {
    count: log.rows.length,
    start: log.rows[0]?.time,
    end: log.rows.at(-1)?.time,
    truncated: log.truncated,
    reachedHead: log.storedRecordsReachedHead,
  }
}

/** Keep only metadata for the confirmation. A language switch never starts another download. */
export function describeDownload(value: AcpSupportExport) {
  const audit = describeLog(value.audit)
  const activity = describeLog(value.activity)
  const unreadable = value.audit.unreadableRecords
  const unreadableActivities = value.activity.unreadableRecords ?? 0
  const unavailable = value.recovery.status === 'unavailable'
  const partial =
    unavailable ||
    unreadable > 0 ||
    unreadableActivities > 0 ||
    !audit.reachedHead ||
    audit.truncated ||
    !activity.reachedHead ||
    activity.truncated
  return { audit, activity, unreadable, unreadableActivities, unavailable, partial }
}

type Result = ReturnType<typeof describeDownload>
type State = 'idle' | 'loading' | 'failed' | 'cancelled' | Result

function coverage(t: Translate, key: AcpLocaleKey, log: ReturnType<typeof describeLog>, locale?: string) {
  const span =
    log.start === undefined || log.end === undefined
      ? null
      : [new Date(log.start).toLocaleString(locale), new Date(log.end).toLocaleString(locale)].join(' – ')
  return h(
    'p',
    null,
    [
      t(key),
      t('auditExportCount', { count: log.count }),
      span,
      log.truncated ? t('auditExportTruncated') : null,
      !log.reachedHead ? t('auditExportIncomplete') : null,
    ]
      .filter(Boolean)
      .join(' · '),
  )
}

/** The parent keeps the ledger mounted while users inspect what will leave
 * the page. Only the explicit download starts reading the export ledgers. */
export function useAuditSupport({
  sessionId,
  remote,
  t,
  locale,
  pendingHuman,
  feedback,
  isCurrent,
  canExport,
  canReadRecovery,
  onDenied,
}: Props) {
  const [open, setOpen] = useState(false)
  const [range, setRange] = useState<SupportRange>('recent')
  const [state, setState] = useState<State>('idle')
  const active = useRef<AbortController | null>(null)
  const resultRef = useRef<HTMLDivElement>(null)
  const busy = state === 'loading'

  useEffect(
    () => () => {
      active.current?.abort()
      active.current = null
    },
    [sessionId, remote, canExport, canReadRecovery],
  )
  useEffect(() => {
    if (state !== 'idle' && state !== 'loading') resultRef.current?.scrollIntoView({ block: 'nearest' })
  }, [state])
  if (canExport === false) return { open: false, toggle: null, panel: null }
  const cancel = () => {
    active.current?.abort()
    active.current = null
    setState('cancelled')
  }
  const start = async () => {
    if (!remote || active.current || isCurrent?.() === false) return
    const controller = new AbortController()
    active.current = controller
    const current = () => active.current === controller && isCurrent?.() !== false && !controller.signal.aborted
    setState('loading')
    try {
      const result = await collectAcpSupportExport(
        remote,
        sessionId,
        __DSH_ACP_ADAPTER_VERSION__,
        current,
        Date.now,
        controller.signal,
        pendingHuman,
        range,
        canReadRecovery,
      )
      if (!current()) return
      const details = describeDownload(result)
      downloadAcpSupportExport(result)
      setState(details)
      feedback?.report(details.partial ? 'support-incomplete' : 'support-download')
    } catch (error) {
      if (!current()) return
      if (auditAccessDenied(error) || (error instanceof AcpSupportExportError && error.denied)) {
        onDenied()
        return
      }
      setState('failed')
      feedback?.report('support-failed')
    } finally {
      if (active.current === controller) active.current = null
    }
  }
  const options: readonly [SupportRange, AcpLocaleKey][] = [
    ['recent', 'auditExportRecent'],
    ['earliest', 'auditExportEarliest'],
  ]
  const toggle = h(
    Button,
    {
      variant: 'outline',
      size: 'sm',
      'aria-expanded': open,
      onClick: () => {
        if (busy) cancel()
        setOpen(!open)
      },
    },
    t(open ? 'auditSummaryBack' : 'auditExport'),
  )
  const panel = open
    ? h(
        'div',
        { className: css.exportPane, 'data-audit-export': true },
        h(
          'div',
          { className: css.exportContent },
          h('h3', null, t('auditExportTitle')),
          h('p', null, t('auditExportScope')),
          canReadRecovery === false ? h('p', null, t('auditExportMissingStatus')) : null,
          h(
            'div',
            { className: css.filters },
            ...options.map(([value, key]) =>
              h(
                Pill,
                {
                  key: value,
                  active: range === value,
                  'aria-pressed': range === value,
                  disabled: busy,
                  onClick: () => {
                    if (range !== value) {
                      setRange(value)
                      setState('idle')
                    }
                  },
                },
                t(key),
              ),
            ),
          ),
          h(
            'p',
            null,
            t(range === 'recent' ? 'auditExportRangeRecent' : 'auditExportRangeEarliest', {
              limit: ACP_SUPPORT_EXPORT_ROW_LIMIT.toLocaleString(locale),
            }),
          ),
          h('p', null, t('auditExportPrivacy')),
          h('p', null, t('auditExportLocal')),
          h(
            'div',
            { className: css.actions },
            h(
              Button,
              {
                variant: busy ? 'outline' : 'primary',
                disabled: !remote,
                onClick: busy ? cancel : () => void start(),
              },
              t(busy ? 'auditExportCancel' : 'auditExportDownload'),
            ),
            busy ? h('span', { role: 'status' }, t('auditExportLoading')) : null,
          ),
          h(
            'div',
            { ref: resultRef, 'data-support-export-summary': typeof state === 'object' || undefined },
            state === 'failed'
              ? h('p', { role: 'alert', className: css.error }, t('auditExportFailed'))
              : state === 'cancelled'
                ? h('p', { role: 'status' }, t('auditExportCancelled'))
                : typeof state === 'object'
                  ? h(
                      'div',
                      { role: 'status', className: css.exportResult },
                      h('strong', null, t(state.partial ? 'auditExportPartial' : 'auditExportComplete')),
                      coverage(t, 'auditExportAudit', state.audit, locale),
                      coverage(t, 'auditExportActivity', state.activity, locale),
                      state.unreadable ? h('p', null, t('auditExportUnreadable', { count: state.unreadable })) : null,
                      state.unreadableActivities
                        ? h('p', null, t('auditExportActivityUnreadable', { count: state.unreadableActivities }))
                        : null,
                      state.unavailable ? h('p', null, t('auditExportMissingStatus')) : null,
                    )
                  : null,
          ),
        ),
      )
    : null
  return { open, toggle, panel }
}
