import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import type { AcpUiFeedback } from '../data/feedback.ts'
import { auditRecords, auditRequest, refreshedAuditSelection, type AuditRecords } from '../data/audit-pages.ts'
import {
  Pill,
  IconSearchOutlineMedium,
  Input,
  JsonTree,
  Tag,
  Button,
  writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { TagTone } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpAuditSummaryCode, AcpAuditTimelineEntry } from '../data/acp-remote.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import type { AcpLocaleKey } from './locales.ts'
import {
  auditAccessDenied,
  publicAuditStatusLabels,
  readAuditRecovery,
  type AuditRecoverySnapshot,
} from '../data/audit-status.ts'
import type { AcpDiagnosticView } from '../../contract/remote.ts'
import { isApprovalReviewFailureCode } from '../../contract/approval-review.ts'
import { matchesDiagnosticView } from '../../contract/diagnostics.ts'
import { useAuditSupport } from './AcpAuditSupport.ts'
import { continuationNotice, localSettlementText, recoveryText } from './AcpRecoveryDock.ts'
import css from './AcpAuditHeaderAction.module.css'
import { acpJsonTreeLabels, type AcpJsonStringWrapping } from './json-tree.ts'
declare const __DSH_ACP_ADAPTER_VERSION__: string

type Translate = (key: AcpLocaleKey, params?: Record<string, string | number>) => string
type Filter = AcpDiagnosticView

interface AcpAuditViewProps {
  sessionId: string
  running?: boolean
  locale: string
  canExport?: boolean
  canReadRecovery?: boolean
  onClose?: () => void
  isCurrent?: () => boolean
  feedback?: AcpUiFeedback
  pendingHuman?: (sessionId: string) => object | undefined
  t: Translate
  jsonStringWrapping?: AcpJsonStringWrapping
}

type LoadedAcpAuditViewProps = AcpAuditViewProps & { readonly remote: AcpRemoteLike }

export function auditEntryMatchesFilter(entry: AcpAuditTimelineEntry, filter: Filter): boolean {
  return matchesDiagnosticView(entry, filter)
}

/** Equal substring weights preserve ledger order, including when multiple
 * terms match separate columns. Never index the private detail payload. */
export function auditSearchIndex(t: Translate, entries: readonly AcpAuditTimelineEntry[]) {
  return new TextSearchIndex(entries, (entry) => ({
    substring: [
      categoryLabel(t, entry.category),
      auditSummaryOf(t, entry),
      entry.status ?? undefined,
      entry.subject ?? undefined,
      auditRecordedCause(t, entry) ?? undefined,
    ],
  }))
}

/** Display only explicit recorded reasons, never infer a cause from an outcome. */
export function auditRecordedCause(t: Translate, entry: AcpAuditTimelineEntry): string | null {
  if (entry.detail === null) return null
  try {
    const value = JSON.parse(entry.detail) as {
      reason?: unknown
      detail?: unknown
      cause?: unknown
      note?: unknown
      items?: unknown
      failureCode?: unknown
      taskScope?: unknown
      alternative?: unknown
    } | null
    if (
      entry.summaryCode === 'permission.ai-review-result' &&
      entry.status === 'error' &&
      isApprovalReviewFailureCode(value?.failureCode)
    )
      return t(value.failureCode)
    const reason = [value?.reason, value?.detail, value?.cause, value?.note].find(
      (candidate): candidate is string => typeof candidate === 'string' && candidate.trim() !== '',
    )
    if (
      entry.summaryCode === 'permission.ai-review-result' &&
      (entry.status === 'high' || entry.status === 'not_high' || entry.status === 'review-effect-unknown')
    ) {
      const scope = value?.taskScope
      const labels = {
        within_scope: 'auditScopeAuthorized',
        conflicts: 'auditScopeConflict',
        unclear: 'auditScopeUnclear',
      } as const
      const scopeLabel =
        scope === 'within_scope' || scope === 'conflicts' || scope === 'unclear' ? t(labels[scope]) : undefined
      const alternative =
        typeof value?.alternative === 'string' && value.alternative.trim()
          ? t('auditReviewAlternative') + ' · ' + value.alternative
          : undefined
      return [scopeLabel, reason, alternative].filter(Boolean).join('\n') || null
    }
    if (reason !== undefined) return reason
    if (Array.isArray(value?.items)) {
      const reasons = value.items.flatMap((item: unknown) => {
        if (typeof item !== 'object' || item === null || !('reason' in item)) return []
        return typeof item.reason === 'string' && item.reason.trim() !== '' ? [item.reason] : []
      })
      return reasons.length === 0 ? null : [...new Set(reasons)].join('\n')
    }
    return null
  } catch {
    return null
  }
}

const summaryKeys: Record<AcpAuditSummaryCode, AcpLocaleKey> = {
  'binding.established': 'auditSummaryBinding',
  'permission.asked': 'auditSummaryPermissionAsked',
  'permission.ai-review-started': 'auditSummaryReviewStarted',
  'permission.ai-review-result': 'auditSummaryReviewResult',
  'permission.pre-tool-denied': 'auditSummaryPreToolDenied',
  'permission.codebuddy-review': 'auditCodeBuddyReview',
  'permission.bridge': 'auditSummaryPermissionBridge',
  'permission.decided': 'auditSummaryPermissionDecided',
  'permission.decision-withdrawn': 'auditSummaryWithdrawn',
  'permission.opencode-ai-decided': 'auditSummaryOpenCodeAiDecision',
  'permission.review-decided': 'auditSummaryReviewDecision',
  'permission.ai-decided': 'auditSummaryAiDecision',
  'permission.card-decided': 'auditSummaryCardDecision',
  'reconciliation.required': 'auditSummaryReconciliation',
  'replay.matched': 'auditSummaryReplayMatched',
  'replay.different': 'auditSummaryReplayDifferent',
  'replay.overflow': 'auditSummaryReplayOverflow',
  'replay.not-compared': 'auditSummaryReplayNotCompared',
  'restore.reused': 'auditSummaryRestoreReused',
  'restore.resumed': 'auditSummaryRestoreResumed',
  'restore.loaded': 'auditSummaryRestoreLoaded',
  'restore.history': 'auditSummaryRestoreHistory',
  'replay.unavailable': 'auditSummaryReplayUnavailable',
  'degradation.recorded': 'auditSummaryDegradation',
  'filesystem.operation': 'auditSummaryFilesystem',
  'filesystem.read': 'auditSummaryRead',
  'filesystem.write': 'auditSummaryWrite',
  'terminal.operation': 'auditSummaryTerminal',
  'session-fork.completed': 'auditSummarySessionFork',
  'agent.event': 'auditSummaryAgentEvent',
}

export function auditSummaryOf(t: Translate, entry: AcpAuditTimelineEntry): string {
  const base = t(summaryKeys[entry.summaryCode])
  const subject =
    entry.subject !== null && entry.summaryCode === 'session-fork.completed'
      ? auditStatusOf(t, entry.subject)
      : entry.subject
  const status = entry.status === null ? null : auditStatusOf(t, entry.status)
  return [base, subject, status].filter((value): value is string => value !== null && value !== '').join(' · ')
}

const auditStatusLabels: Partial<Record<string, AcpLocaleKey>> = {
  ...publicAuditStatusLabels,
  'danger-full-access': 'auditStatusNativeAccess',
  set_config_option: 'auditStatusConfigSync',
  'session-setup': 'auditStatusSessionSetup',
}

function auditStatusOf(t: Translate, status: string): string {
  const localeKey = Object.hasOwn(auditStatusLabels, status) ? auditStatusLabels[status] : undefined
  return localeKey === undefined ? status : t(localeKey)
}

function categoryLabel(t: Translate, category: AcpAuditTimelineEntry['category']): string {
  const key: Record<AcpAuditTimelineEntry['category'], AcpLocaleKey> = {
    recovery: 'auditCategoryRecovery',
    permission: 'auditCategoryPermission',
    agent: 'auditCategoryAgent',
    files: 'auditCategoryFiles',
  }
  return t(key[category])
}

function entryTone(entry: AcpAuditTimelineEntry): TagTone {
  return entry.severity === 'info' ? 'neutral' : entry.severity === 'error' ? 'danger' : 'warning'
}

function timeOf(epoch: number, locale: string): string {
  try {
    return new Date(epoch).toLocaleString(locale)
  } catch {
    return String(epoch)
  }
}

type AuditDetail =
  { readonly kind: 'json'; readonly value: object | unknown[] } | { readonly kind: 'text'; readonly value: string }

/** Parse structured records into DSH's native JSON inspector; preserve non-JSON text verbatim. */
function auditDetailOf(detail: string): AuditDetail {
  try {
    const value: unknown = JSON.parse(detail)
    if (typeof value === 'object' && value !== null) return { kind: 'json', value }
  } catch {
    /* Non-JSON records use the text fallback below. */
  }
  return { kind: 'text', value: detail }
}

export function auditStatusText(t: Translate, snapshot: AuditRecoverySnapshot, running?: boolean): string | null {
  const { recovery, waitStage } = snapshot
  if (recovery.kind !== 'healthy') return recoveryText((key) => t(key), recovery)
  const settlement = localSettlementText((key) => t(key), recovery)
  if (settlement) return settlement
  if (waitStage !== 'unknown' || recovery.waitStage !== undefined || running === true)
    return t(`auditWait.${waitStage}`)
  return running === false ? t('auditIdle') : null
}

function AcpAuditLoadedView(props: LoadedAcpAuditViewProps): ReactNode {
  const { sessionId, remote, t, jsonStringWrapping, running, isCurrent, locale } = props
  const revoked = useRef(false)
  const [denied, setDenied] = useState(false)
  const currentAccess = () => !revoked.current && isCurrent?.() !== false
  const onDenied = () => {
    if (!currentAccess()) return
    revoked.current = true
    setDenied(true)
    props.feedback?.report('audit-access-denied')
    props.onClose?.()
  }
  const support = useAuditSupport({ ...props, isCurrent: currentAccess, onDenied })
  const [loading, setLoading] = useState(false)
  const [records, setRecords] = useState<AuditRecords>()
  const [error, setError] = useState(false)
  const [filter, setFilter] = useState<Filter>('issues')
  const [checked, setChecked] = useState<{ snapshot: AuditRecoverySnapshot | null; at: number }>()
  const [refresh, setRefresh] = useState(0)
  const [query, setQuery] = useState('')
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  const copyEpoch = useRef(0)
  const [selected, setSelected] = useState<AcpAuditTimelineEntry | null>(null)
  const selectedSeq = selected?.seq
  const requestEpoch = useRef(0)
  const loadingRef = useRef(false)
  const scrollRef = useRef<HTMLDivElement>(null)
  const closeRef = useRef<HTMLButtonElement>(null)
  const focusRow = useRef<HTMLTableRowElement | null>(null)
  const newest = filter !== 'technical'
  const entries = records?.entries ?? []
  const hasMore = records?.next != null

  useEffect(() => {
    if (props.canReadRecovery === false) return
    let active = true
    const publish = (snapshot: AuditRecoverySnapshot | null) => {
      if (active && currentAccess()) setChecked({ snapshot, at: Date.now() })
    }
    void readAuditRecovery(remote, sessionId, props.pendingHuman).then(publish, (error: unknown) => {
      if (active && auditAccessDenied(error)) onDenied()
      else publish(null)
    })
    return () => {
      active = false
    }
  }, [sessionId, remote, running, refresh, props.canReadRecovery])

  const load = (reset: boolean, previous?: AuditRecords): void => {
    if (loadingRef.current || !currentAccess()) return
    const epoch = ++requestEpoch.current
    loadingRef.current = true
    setLoading(true)
    setError(false)
    const current = () => requestEpoch.current === epoch && currentAccess()
    void remote
      .auditTimeline(sessionId, auditRequest(filter, reset ? undefined : previous))
      .then((result) => {
        if (!current()) return
        if (!result.ok || result.value.sessionId !== sessionId) {
          if (!result.ok && auditAccessDenied(result.error)) return onDenied()
          if (result.ok) {
            setRecords(undefined)
            setSelected(null)
            setChecked({ snapshot: null, at: Date.now() })
          }
          setError(true)
          return
        }
        const page = result.value
        const next = auditRecords(page, previous, reset, newest)
        setRecords(next)
        if (reset && scrollRef.current) scrollRef.current.scrollTop = 0
        if (reset) setSelected((selection) => refreshedAuditSelection(next, selection))
      })
      .catch((error: unknown) => {
        if (!current()) return
        if (auditAccessDenied(error)) onDenied()
        else setError(true)
      })
      .finally(() => {
        if (current()) {
          loadingRef.current = false
          setLoading(false)
        }
      })
  }

  useEffect(() => {
    loadingRef.current = false
    setRecords(undefined)
    setError(false)
    setSelected(null)
    load(true)
    return () => {
      requestEpoch.current += 1
    }
  }, [sessionId, remote, filter])

  useEffect(() => {
    if (selectedSeq !== undefined) closeRef.current?.focus({ preventScroll: true })
    else if (focusRow.current) {
      focusRow.current.focus({ preventScroll: true })
      focusRow.current = null
    }
  }, [selectedSeq])

  // Locale bindings can retain their identity on a language switch. Rebuild
  // only when the visible data or language changes, not for each keystroke.
  const searching = query.trim().length > 0
  const scoped = useMemo(
    () => records?.entries.filter((entry) => auditEntryMatchesFilter(entry, filter)) ?? [],
    [records, filter],
  )
  const index = useMemo(() => (searching ? auditSearchIndex(t, scoped) : null), [searching, scoped, t, locale])
  const visible = useMemo(() => index?.search(query) ?? scoped, [index, scoped, query])
  useEffect(() => {
    if (selected && !visible.some((row) => row.seq === selected.seq)) {
      focusRow.current = null
      setSelected(null)
    }
  }, [visible, selected])
  const selectedCause =
    selected && (selected.severity !== 'info' || selected.summaryCode === 'permission.ai-review-result')
      ? (auditRecordedCause(t, selected) ?? (selected.severity !== 'info' ? t('auditNoCause') : null))
      : null
  useEffect(() => {
    ++copyEpoch.current
    setCopyState('idle')
    return () => {
      ++copyEpoch.current
    }
  }, [sessionId, selectedSeq])
  if (denied) return h('p', { role: 'alert', className: css.error }, t('auditAccessDenied'))
  const copySelected = async (): Promise<void> => {
    if (selected === null || !currentAccess()) return
    const generation = copyEpoch.current
    try {
      const copied = await writeClipboard(
        JSON.stringify({ adapterVersion: __DSH_ACP_ADAPTER_VERSION__, sessionId, record: selected }, null, 2),
      )
      if (generation === copyEpoch.current) setCopyState(copied ? 'copied' : 'failed')
    } catch {
      if (generation === copyEpoch.current) setCopyState('failed')
    }
  }
  const labels: readonly [Filter, AcpLocaleKey][] = [
    ['issues', 'auditIssues'],
    ['operations', 'auditOperations'],
    ['technical', 'auditTechnical'],
  ]
  const snapshot = checked?.snapshot
  const recovery = snapshot?.recovery
  const status = snapshot ? auditStatusText(t, snapshot, running) : null
  const needsRecovery = recovery && recovery.kind !== 'healthy'
  const hasCurrentIssue = needsRecovery || recovery?.localStatus === 'storage-error'
  return h(
    'section',
    { className: css.root, 'aria-label': t('auditTitle') },
    h(
      'div',
      { className: css.toolbar, role: 'toolbar', 'aria-label': t('auditTitle') },
      h(
        'div',
        { className: css.toolbarInner },
        h(
          'div',
          { className: css.current },
          needsRecovery
            ? h('strong', null, t('auditCurrentState'))
            : status
              ? h('strong', { role: 'status' }, status)
              : null,
          checked ? h('span', { className: css.muted }, t('auditChecked', { time: timeOf(checked.at, locale) })) : null,
        ),
        h(
          'div',
          { className: css.actions },
          !support.open
            ? h(
                Button,
                {
                  variant: 'ghost',
                  size: 'sm',
                  disabled: loading,
                  onClick: () => {
                    setRefresh((value) => value + 1)
                    load(true, records)
                  },
                },
                t(loading ? 'auditLoadingShort' : 'auditRefresh'),
              )
            : null,
          support.toggle,
        ),
      ),
      support.open
        ? null
        : h(
            'div',
            { className: css.toolbarInner },
            h(
              'div',
              { className: css.filters },
              ...labels.map(([value, key]) =>
                h(
                  Pill,
                  {
                    key: value,
                    active: filter === value,
                    'aria-pressed': filter === value,
                    onClick: () => setFilter(value),
                  },
                  t(key),
                ),
              ),
            ),
            h(Input, {
              icon: h(IconSearchOutlineMedium, { size: 16 }),
              type: 'search',
              className: css.search!,
              value: query,
              placeholder: t('auditSearchPlaceholder'),
              'aria-label': t('auditSearch'),
              onChange: (event: { currentTarget: { value: string } }) => {
                setQuery(event.currentTarget.value)
                if (scrollRef.current) scrollRef.current.scrollTop = 0
              },
            }),
          ),
    ),
    // At narrow widths the selected record replaces the list. Refresh errors
    // belong to both panes, even when an older record is still readable.
    !support.open && (error || snapshot === null)
      ? h(
          'div',
          { className: css.error, role: 'alert' },
          error && h('p', null, t('auditUnavailable')),
          snapshot === null && h('p', null, t('auditRecoveryUnavailable')),
        )
      : null,
    support.panel,
    h(
      'div',
      { className: css.split, hidden: support.open },
      h(
        'div',
        {
          className: css.tablePane,
          'data-audit-scroll': true,
          'data-details-open': selected !== null || undefined,
          ref: scrollRef,
        },
        props.canReadRecovery === false ? h('p', { className: css.muted }, t('auditExportMissingStatus')) : null,
        needsRecovery
          ? h(
              'div',
              { className: css.currentIssue, role: 'status' },
              h('p', null, status),
              continuationNotice(recovery) ? null : h('p', null, t('auditRecoveryAction')),
              props.onClose
                ? h(Button, { variant: 'outline', size: 'sm', onClick: props.onClose }, t('auditBack'))
                : null,
              h(
                'details',
                null,
                h('summary', null, t('auditTechnical')),
                h('pre', { className: css.detailPayload }, recovery.detail ?? recovery.cause ?? t('auditNoCause')),
              ),
            )
          : snapshot?.waitStage === 'human' && props.onClose
            ? h(Button, { variant: 'outline', size: 'sm', onClick: props.onClose }, t('auditBack'))
            : null,
        h(
          'div',
          { className: css.ledgerMeta },
          h('span', null, t('auditScope')),
          h(
            'span',
            { role: 'status' },
            [
              t(newest ? 'auditNewest' : 'auditOldest'),
              searching
                ? t('auditMatched', { count: scoped.length, matches: visible.length })
                : t('auditLoaded', { count: scoped.length }),
            ].join(' · '),
          ),
        ),
        records?.skipped ? h('p', { className: css.error }, t('auditSkipped')) : null,
        loading && entries.length === 0
          ? h('div', { className: css.skeleton, role: 'status', 'aria-label': t('auditLoading') })
          : null,
        !loading && !error && visible.length === 0
          ? h(
              'p',
              { className: css.muted },
              query.trim() !== ''
                ? t('auditNoMatch')
                : hasMore
                  ? t('auditScanMore')
                  : filter === 'issues'
                    ? t(hasCurrentIssue ? 'auditNoOtherIssues' : 'auditNoIssues')
                    : t('auditEmpty'),
            )
          : null,
        h(
          'table',
          { className: css.table, 'aria-label': t('auditTimeline') },
          h('colgroup', null, h('col', { className: css.eventColumn }), h('col', { className: css.contentColumn })),
          h(
            'tbody',
            null,
            ...visible.map((entry) => {
              const isSelected = entry.seq === selectedSeq
              const select = (row: HTMLTableRowElement): void => {
                focusRow.current = row
                setSelected(isSelected ? null : entry)
              }
              return h(
                'tr',
                {
                  key: `${entry.seq}-${entry.kind}`,
                  tabIndex: 0,
                  'data-selected': isSelected || undefined,
                  'aria-selected': isSelected,
                  onClick: (event: { currentTarget: HTMLTableRowElement }) => select(event.currentTarget),
                  onKeyDown: (event: { currentTarget: HTMLTableRowElement; key: string; preventDefault(): void }) => {
                    if (event.key !== 'Enter' && event.key !== ' ') return
                    event.preventDefault()
                    select(event.currentTarget)
                  },
                },
                h(
                  'td',
                  { className: css.event },
                  h(
                    'div',
                    { className: css.eventInner },
                    h(
                      'div',
                      { className: css.kindSlot },
                      h(Tag, { tone: entryTone(entry) }, categoryLabel(t, entry.category)),
                    ),
                  ),
                ),
                h(
                  'td',
                  { className: css.content },
                  h(
                    'div',
                    { className: css.contentInner },
                    h('span', { className: css.summary }, auditSummaryOf(t, entry)),
                    h(
                      'time',
                      { className: css.time, dateTime: new Date(entry.time).toJSON() ?? undefined },
                      timeOf(entry.time, locale),
                    ),
                  ),
                ),
              )
            }),
          ),
        ),
        hasMore
          ? h(
              Button,
              {
                variant: 'outline',
                size: 'sm',
                className: css.more,
                disabled: loading,
                onClick: () => load(false, records),
              },
              t(newest ? 'auditEarlier' : 'auditLoadMore'),
            )
          : null,
        !searching && !hasMore && !records?.skipped && entries.length > 0
          ? h('p', { className: css.end }, t('auditPageEnd'))
          : null,
      ),
      selected === null
        ? null
        : h(
            'aside',
            { className: css.details, 'aria-label': t('auditDetails') },
            h(
              'div',
              { className: css.detailsHeader },
              h(
                'div',
                { className: css.detailsTitle },
                h(Tag, { tone: entryTone(selected) }, categoryLabel(t, selected.category)),
                h('span', { className: css.detailsLocation }, `#${String(selected.seq)}`),
              ),
              h(
                Button,
                { ref: closeRef, variant: 'ghost', size: 'sm', onClick: () => setSelected(null) },
                t('auditCloseDetails'),
              ),
            ),
            h(
              'div',
              { key: selected.seq, className: css.detailsBody, 'data-audit-detail-scroll': true },
              h('p', { className: css.detailsSummary }, auditSummaryOf(t, selected)),
              selectedCause && !(selected.summaryCode === 'session-fork.completed' && selected.status === selectedCause)
                ? h('p', { className: css.detailsSummary }, selectedCause)
                : null,
              selected.status === 'exit-unverified'
                ? h('p', { className: css.detailsSummary }, t('auditLegacyExitExplanation'))
                : null,
              selected.summaryCode === 'replay.not-compared'
                ? h('p', { className: css.detailsSummary }, t('auditReplayExplanation'))
                : null,
              h(
                'dl',
                { className: css.overview },
                h('div', null, h('dt', null, t('auditTime')), h('dd', null, timeOf(selected.time, locale))),
                h('div', null, h('dt', null, t('auditSequence')), h('dd', null, String(selected.seq))),
              ),
              h(
                'div',
                { className: css.copy },
                h('p', { className: css.muted }, t('auditCopyPrivacy')),
                h(
                  Button,
                  { variant: 'outline', size: 'sm', onClick: () => void copySelected() },
                  t(copyState === 'copied' ? 'auditCopied' : 'auditCopy'),
                ),
                copyState === 'failed'
                  ? h('span', { role: 'status', className: css.error }, t('auditCopyFailed'))
                  : null,
              ),
              selected.detail === null
                ? h('p', { className: css.noDetails }, t('auditNoDetails'))
                : (() => {
                    const detail = auditDetailOf(selected.detail)
                    return detail.kind === 'json'
                      ? h(JsonTree, {
                          data: detail.value,
                          label: t('auditDetailJson'),
                          className: css.jsonPayload,
                          labels: acpJsonTreeLabels(t),
                          ...(jsonStringWrapping === undefined
                            ? {}
                            : {
                                stringWrapping: {
                                  ...jsonStringWrapping,
                                  label: t('auditWrapLines'),
                                },
                              }),
                          expandTopLevel: true,
                        })
                      : h('pre', { className: css.detailPayload }, detail.value)
                  })(),
            ),
          ),
    ),
  )
}

export function createAcpAuditView(
  remote: AcpRemoteLike,
  jsonStringWrapping?: AcpJsonStringWrapping,
): (props: AcpAuditViewProps) => ReactNode {
  return (props) => {
    // Losing either permission retires the previous snapshot and export controller.
    const key = JSON.stringify([props.sessionId, props.canExport, props.canReadRecovery])
    return h(AcpAuditLoadedView, {
      ...props,
      key,
      remote,
      ...(jsonStringWrapping === undefined ? {} : { jsonStringWrapping }),
    })
  }
}
