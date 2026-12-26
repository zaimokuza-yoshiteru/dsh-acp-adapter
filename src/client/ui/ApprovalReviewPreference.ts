import { createElement as h, useMemo, useState, type ReactNode } from 'react'
import { TextSearchIndex } from '@deepseek-ai/dsh-util-text-search'
import {
  IconChevronDownOutlineMedium,
  IconLayersOutlineMedium,
  Menu,
  Switch,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpSectionWire, AcpTranslate } from './AcpSection.ts'
import type { AcpPanelSnapshot } from '../data/stores/panel-store.ts'
import { approvalActor } from '../../contract/approval-review.ts'
import type { ApprovalReviewSelection } from '../../contract/approval-review.ts'
import { CODEBUDDY_REVIEW_VERSIONS } from '../../contract/codebuddy-review.ts'
import { nativeReviewProvider } from '../../contract/review-source.ts'
import { profileIcon } from './AgentIcon.ts'
import css from './AcpSection.module.css'

function reviewOptions({ settings, health }: AcpPanelSnapshot) {
  const candidates = health.rows.flatMap((row) => {
    const identity = row.reviewIdentity
    const profile = settings.agents[row.id]
    if (!identity || !profile) return []
    return (row.reviewModels ?? row.devinReviewModels ?? row.openCodeReviewModels ?? []).map((model) => ({
      selection: { profileId: row.id, model: model.id, identity } satisfies ApprovalReviewSelection,
      id: JSON.stringify([row.id, model.id]),
      label: `${profile.name} · ${model.name}`,
    }))
  })
  for (const { profileId, identity, name, models } of health.nativeReviewCatalogs ?? []) {
    for (const model of models)
      candidates.push({
        selection: { profileId, identity, model: model.id },
        id: JSON.stringify([profileId, model.id]),
        label: `DSH · ${name} · ${model.name}`,
      })
  }
  const counts = new Map<string, number>()
  for (const item of candidates) counts.set(item.label, (counts.get(item.label) ?? 0) + 1)
  const choices = candidates.map((item) =>
    counts.get(item.label) === 1
      ? item
      : {
          ...item,
          label: `${item.label} (${item.selection.profileId} / ${item.selection.model})`,
        },
  )
  const saved = settings.reviewSelection
  const current =
    saved &&
    choices.find(
      ({ selection }) =>
        selection.profileId === saved.profileId &&
        selection.model === saved.model &&
        selection.identity === saved.identity,
    )
  return { saved, choices, current }
}

export function approvalSummary(snapshot: AcpPanelSnapshot, t: AcpTranslate): string {
  if (!snapshot.settings.aiApproval) return t('approvalOff')
  const { current, saved } = reviewOptions(snapshot)
  if (current && !snapshot.health.localReviewUnavailable) return t('approvalReviewer', { model: current.label })
  if (snapshot.health.localReviewUnavailable || (saved && snapshot.health.status === 'ready')) return t('reviewCheck')
  return t('approvalOn')
}

export function ApprovalReviewPreference({
  t,
  snapshot,
  panel,
  readOnly,
}: {
  t: AcpTranslate
  snapshot: AcpPanelSnapshot
  panel: AcpSectionWire
  readOnly: boolean
}): ReactNode {
  const { settings, health } = snapshot
  const [menu, setMenu] = useState<'choose' | 'enable' | undefined>(undefined)
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [failed, setFailed] = useState(false)
  const { saved, choices, current } = useMemo(() => reviewOptions(snapshot), [snapshot])
  const index = useMemo(
    () =>
      new TextSearchIndex(choices, ({ label, selection }) => ({
        fuzzy: [label, selection.profileId, selection.model],
      })),
    [choices],
  )
  const single = choices.length === 1 && !saved ? choices[0] : undefined
  const selection = current ?? single
  const selectedId = current?.selection.profileId ?? (!settings.aiApproval ? single?.selection.profileId : undefined)
  const icon = (id: string) =>
    nativeReviewProvider(id) ? h(IconLayersOutlineMedium, { size: 16 }) : profileIcon(id, settings.agents[id])
  const search =
    choices.length > 7
      ? {
          value: query,
          onChange: setQuery,
          label: t('reviewSearch'),
          clearLabel: t('catalogClear'),
          emptyMessage: t('reviewSearchEmpty'),
          skipAutoFocusOnTouch: true,
        }
      : undefined
  const visible =
    search && query.trim()
      ? index.search(query)
      : search && current
        ? [current, ...choices.filter((item) => item !== current)]
        : choices
  const askBeforeDecline =
    settings.highRiskAction === 'ask' || (settings.highRiskAction === undefined && settings.aiApproval)
  const disabled = readOnly || saving
  const unavailable = health.status === 'ready' && !choices.length
  const save = async (write: () => Promise<string | undefined>) => {
    setMenu(undefined)
    setQuery('')
    setFailed(false)
    setSaving(true)
    try {
      setFailed((await write()) !== undefined)
    } catch {
      setFailed(true)
    } finally {
      setSaving(false)
    }
  }
  const catalogReported = health.rows.some(
    (row) =>
      row.reviewModels !== undefined || row.devinReviewModels !== undefined || row.openCodeReviewModels !== undefined,
  )
  const missing = settings.aiApproval && saved && !current && health.status === 'ready'
  const openModels = !readOnly && !health.localReviewUnavailable && (unavailable || missing) && panel.openModelSettings
  let unavailableHint: string | undefined
  if (health.localReviewUnavailable) unavailableHint = t('aiApprovalUnavailable')
  else if (unavailable && (!saved || !settings.aiApproval)) {
    unavailableHint = t(saved ? 'reviewModelMissing' : catalogReported ? 'reviewNoModels' : 'reviewCatalogEmpty')
  }
  return h(
    'section',
    {
      className: css.preferences,
      'aria-labelledby': 'dsh-acp-approval-title',
      'aria-describedby': 'dsh-acp-approval-help',
    },
    h(
      'div',
      { className: css.preferenceRow },
      h('h2', { id: 'dsh-acp-approval-title', className: css.preferencesTitle }, t('aiApproval')),
      h(Switch, {
        label: t('aiApproval'),
        checked: settings.aiApproval,
        disabled: disabled || (!settings.aiApproval && !choices.length),
        onChange: (enable: boolean) => {
          if (!enable) void save(() => panel.setAiApproval(false))
          else if (selection) void save(() => panel.selectReviewModel(selection.selection, true))
          else if (choices.length) setMenu('enable')
        },
      }),
    ),
    h(
      'div',
      { id: 'dsh-acp-approval-help' },
      (settings.aiApproval || !unavailableHint) &&
        h(
          'p',
          { className: css.hint },
          h('span', null, t('aiApprovalHelp')),
          settings.aiApproval && [
            ' ',
            h('span', { key: 'policy' }, t(askBeforeDecline ? 'reviewAskOnDecline' : 'reviewDenyOnDecline')),
          ],
        ),
      unavailableHint && h('p', { className: css.hint }, unavailableHint),
    ),
    (settings.aiApproval || choices.length > 0) &&
      h(
        'div',
        { className: css.field },
        h('span', { className: css.fieldLabel }, t('reviewModel')),
        h(Menu, {
          open: menu !== undefined,
          portal: true,
          dense: true,
          autoFocus: true,
          minWidthFromAnchor: true,
          className: css.addMenu ?? '',
          listClassName: css.catalogMenu,
          selectedId: current?.id ?? (!settings.aiApproval ? single?.id : undefined),
          search,
          maxVisibleRows: 7,
          items: visible.map(({ id, label, selection }) => ({ id, label, icon: icon(selection.profileId) })),
          onClose: () => {
            setMenu(undefined)
            setQuery('')
          },
          onSelect: (id: string) => {
            const item = visible.find((c) => c.id === id)
            if (item) void save(() => panel.selectReviewModel(item.selection, menu === 'enable'))
          },
          anchor: h(
            'button',
            {
              type: 'button',
              className: css.approvalButton,
              disabled: disabled || !choices.length,
              'aria-label': t('reviewModel'),
              'aria-describedby': 'dsh-acp-review-model-value',
              'aria-haspopup': 'menu',
              'aria-expanded': menu !== undefined,
              onClick: () => {
                setQuery('')
                setMenu(menu === undefined ? 'choose' : undefined)
              },
            },
            h(
              'span',
              { id: 'dsh-acp-review-model-value', className: css.reviewModelValue },
              selectedId && icon(selectedId),
              current?.label ??
                (saved
                  ? `${saved.profileId} · ${saved.model}`
                  : settings.aiApproval
                    ? t('reviewLegacy')
                    : (single?.label ?? t('reviewChoose'))),
            ),
            h(IconChevronDownOutlineMedium, null),
          ),
        }),
      ),
    missing ? h('p', { className: css.notice }, t('reviewModelMissing')) : null,
    openModels &&
      h('button', { type: 'button', className: css.modelSettingsLink, onClick: openModels }, t('openModelSettings')),
    settings.aiApproval &&
      current &&
      (saved?.includeClaude ||
        Object.entries(settings.agents).some(([id, profile]) => approvalActor(id, profile) === 'claude'))
      ? h(
          'div',
          { className: css.preferenceRow },
          h(
            'div',
            null,
            h('span', { className: css.fieldLabel }, t('reviewClaude')),
            h('p', { className: css.hint }, t('reviewClaudeHelp')),
          ),
          h(Switch, {
            label: t('reviewClaude'),
            checked: saved?.includeClaude === true,
            disabled,
            onChange: (includeClaude: boolean) =>
              void save(() =>
                panel.selectReviewModel({ ...current.selection, ...(includeClaude && { includeClaude }) }, false),
              ),
          }),
        )
      : null,
    settings.aiApproval
      ? h(
          'div',
          { className: css.preferenceRow },
          h('span', { className: css.fieldLabel }, t('reviewAskHighRisk')),
          h(Switch, {
            label: t('reviewAskHighRisk'),
            checked: askBeforeDecline,
            disabled,
            onChange: (ask: boolean) => void save(() => panel.setHighRiskAction(ask ? 'ask' : 'deny')),
          }),
        )
      : null,
    !health.localReviewUnavailable &&
      !readOnly &&
      h(
        'details',
        { className: css.preferenceDetails },
        h(
          'summary',
          null,
          t('reviewSourceHelp'),
          h(IconChevronDownOutlineMedium, { className: css.chevron, size: 14 }),
        ),
        h(
          'div',
          { className: css.advancedFields },
          h('p', { className: css.hint }, t('reviewSourceSetup')),
          h('p', { className: css.hint }, t('reviewSourceLimits', { version: CODEBUDDY_REVIEW_VERSIONS.join(' / ') })),
        ),
      ),
    failed ? h('p', { className: css.error, role: 'alert' }, t('reviewSaveFailed')) : null,
  )
}
