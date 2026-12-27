import { createElement as h, Fragment, useId, useRef, useState } from 'react'
import {
  Button,
  IconChevronDownOutlineMedium,
  IconChevronUpOutlineMedium,
  IconRightUpOutlineMedium,
  StateDot,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import {
  supportsAccountPreview,
  type accountUsageLinks,
  type AcpAccountProvider,
  type AcpAccountUsageView,
} from '../../contract/account-usage.ts'
import type { AcpSectionWire, AcpTranslate } from './agent-settings-types.ts'
import { useAccountQuery, type AccountQuery } from './use-account-query.ts'
import type { AccountTarget } from './account-query.ts'
import styles from './AccountPlanControl.module.css'
import css from './AcpSection.module.css'

type UsageWindow = AcpAccountUsageView['windows'][number]

function localTime(epoch: number, locale: string, showZone = false): string {
  return new Intl.DateTimeFormat(locale, {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    ...(showZone && { timeZoneName: 'shortOffset' }),
  }).format(epoch)
}

function periodLabel(window: UsageWindow, primary: boolean, t: AcpTranslate): string {
  if (window.minutes === 10080) return t('accountWeekly')
  if (window.minutes === 1440) return t('accountDaily')
  if (window.minutes && window.minutes % 60 === 0) return t('accountHours', { hours: window.minutes / 60 })
  if (window.minutes) return t('accountMinutes', { minutes: window.minutes })
  return t(primary ? 'accountQuota' : 'accountOtherQuota')
}

function quotaLabel(window: UsageWindow, provider: AcpAccountUsageView['provider'], t: AcpTranslate): string {
  if (provider === 'opencode' && window.key === 'monthly') return t('accountMonthly')
  if (provider === 'antigravity') {
    const group = /^(gemini|3p)-(5h|weekly)$/.exec(window.key)
    if (!group) return window.key
    const bucket = group[1] === 'gemini' ? 'Gemini' : t('accountThirdPartyModels')
    const duration = group[2] === '5h' ? t('accountFiveHours') : t('accountWeekly')
    return t('accountBucketWindow', { bucket, duration })
  }
  if (window.scope === 'seat') {
    const duration = t('accountSeatLimit')
    if (window.bucketName === undefined) return duration
    const bucket = window.bucketName ?? t('accountAdditionalBucket', { number: window.key.split(':')[1] ?? '1' })
    return t('accountBucketWindow', { bucket, duration })
  }
  if (window.bucketName === undefined && window.key !== 'primary' && window.key !== 'secondary') return window.key
  const [period, index = '1'] = window.key.split(':')
  const duration = periodLabel(window, period === 'primary', t)
  if (window.bucketName === undefined) return duration
  const bucket = window.bucketName ?? t('accountAdditionalBucket', { number: index })
  return t('accountBucketWindow', { bucket, duration })
}

/** The Host returns decimal strings so a large fixed balance retains its precision. */
function creditBalance(credits: AcpAccountUsageView['credits'], t: AcpTranslate, locale: string): string | null {
  if (credits === null) return null
  if (typeof credits !== 'string')
    return t(credits.kind === 'unlimited' ? 'accountCreditsUnlimited' : 'accountCreditsAvailable')
  const format = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 })
  if (Number(credits) > 0 && Number(credits) < 0.01) return `<${format.format(0.01)}`
  return format.format(credits as Intl.StringNumericLiteral)
}

function quotaAmount(window: UsageWindow, locale: string) {
  if (window.remainingPercent === null) return new Intl.NumberFormat(locale).format(window.remainingCount)
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 1 })
  if (window.remainingPercent > 0 && window.remainingPercent < 0.1) return '<' + percent.format(0.001)
  return percent.format(window.remainingPercent / 100)
}

export function accountUsageSummary(view: AcpAccountUsageView, t: AcpTranslate, locale: string) {
  return {
    plan: view.plan,
    credits:
      view.provider === 'devin' && typeof view.credits === 'string'
        ? new Intl.NumberFormat(locale, { minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(
            view.credits as Intl.StringNumericLiteral,
          )
        : creditBalance(view.credits, t, locale),
    windows: view.windows.map((window) => ({
      key: window.key,
      label: quotaLabel(window, view.provider, t),
      value: window.remainingPercent,
      remaining: t('accountRemaining', { amount: quotaAmount(window, locale) }),
      reset: window.resetsAt === null ? null : t('accountResets', { time: localTime(window.resetsAt, locale, true) }),
    })),
  }
}

/** Include only the selected model's scope and the provider's general limits. */
function applicableWindows(view: AcpAccountUsageView, model = ''): UsageWindow[] {
  if (view.provider === 'antigravity') {
    const family = /^(?:[^/]+\/)?gemini[-.]/i.test(model)
      ? 'gemini'
      : /^(?:[^/]+\/)?(?:claude|gpt|llama)[-.]/i.test(model)
        ? '3p'
        : null
    if (!family) return []
    // The interactive CLI reports just the bucket ID. Use the same periods as the detail labels.
    return view.windows
      .filter((item) => item.key === family + '-5h' || item.key === family + '-weekly')
      .map((item) => ({ ...item, minutes: item.minutes ?? (item.key.endsWith('-5h') ? 300 : 10080) }))
  }
  // Claude aliases such as "opusplan" may switch families during a turn.
  const family = /^(?:claude-(?:\d+[.-])*)?(opus|sonnet)(?:[.-]\d+)*(?:\[1m\])?$/i.exec(model)?.[1]?.toLowerCase()
  return view.windows.filter((item) => {
    if (view.provider === 'claude' && family && item.key.startsWith('secondary:'))
      return item.bucketName?.toLowerCase() === family
    return (item.scope === 'seat' && !item.key.includes(':')) || ['primary', 'secondary', 'monthly'].includes(item.key)
  })
}

export function accountIndicator(
  view: AcpAccountUsageView | undefined,
  model: string | undefined,
  t: AcpTranslate,
  locale: string,
) {
  if (!view || (view.status !== 'ready' && view.status !== 'partial')) return
  const eligible = applicableWindows(view, model)
  // A short window with capacity must not hide an exhausted weekly allowance.
  const exhausted = eligible.filter((item) =>
    item.remainingPercent === null ? item.remainingCount === 0 : item.remainingPercent === 0,
  )
  const selected =
    exhausted.find((item) => item.scope === 'seat') ??
    exhausted.sort((a, b) => (b.resetsAt ?? 0) - (a.resetsAt ?? 0))[0] ??
    eligible.sort(
      (a, b) =>
        (a.minutes ?? Infinity) - (b.minutes ?? Infinity) || (a.resetsAt ?? Infinity) - (b.resetsAt ?? Infinity),
    )[0]
  if (!selected) return
  const item = accountUsageSummary({ ...view, windows: [selected] }, t, locale).windows[0]!
  const minutes = selected.minutes
  const period =
    selected.scope === 'seat'
      ? t('accountSeatShort')
      : minutes && minutes < 1440
        ? minutes % 60 === 0
          ? t('accountShortHours', { hours: minutes / 60 })
          : t('accountShortMinutes', { minutes })
        : periodLabel(selected, selected.key === 'primary', t)
  const amount = quotaAmount(selected, locale)
  const details = [
    item.label,
    item.remaining,
    item.reset,
    view.checkedAt && t('accountAsOf', { time: localTime(view.checkedAt, locale) }),
  ]
    .filter(Boolean)
    .join(' · ')
  return { amount, period: selected.key === 'monthly' ? t('accountMonthly') : period, value: item.value, details }
}

/** Both entry points label what can be checked before any local process runs. */
export function accountLabels(provider: AcpAccountProvider | null | undefined, t: AcpTranslate) {
  if (provider === undefined)
    return { title: t('accountGuideTitle'), check: t('accountGuideCheck'), close: t('accountGuideClose') }
  if (provider === 'devin') return { title: t('accountTitle'), check: t('accountDevinCheck'), close: t('accountClose') }
  if (provider === 'opencode')
    return { title: t('accountGoTitle'), check: t('accountGoCheck'), close: t('accountClose') }
  if (provider === null)
    return { title: t('accountBasicTitle'), check: t('accountBasicCheck'), close: t('accountBasicClose') }
  return { title: t('accountTitle'), check: t('accountCheck'), close: t('accountClose') }
}

export function accountNotice(view: AcpAccountUsageView, t: AcpTranslate): string | null {
  if (view.stale) return t('accountStale')
  switch (view.reason) {
    case 'local-only':
      return t('accountLocalOnly')
    case 'api-key':
      return null // The Google AI Studio link carries the instruction.
    case 'codex-api-key':
      return t('accountCodexApiKey')
    case 'location':
      return t('accountLocation')
    case 'ineligible':
      return t('accountIneligible')
    case 'cli-upgrade':
      return t('accountUpgrade')
    case 'window-expired':
      return t('accountElapsed')
    case 'quota-failed':
      return t('accountQuotaFailed')
    case 'quota-not-reported':
      if (view.provider === 'opencode') return t(view.windows.length ? 'accountGoPartial' : 'accountGoMissing')
      if (view.provider === 'claude') return t('accountClaudeMissing')
      return t('accountNoQuota')
  }
  if (view.status === 'unsupported') return t('accountNotProvided')
  if (view.status === 'signin-required') return t('accountSignIn')
  if (view.status === 'unavailable') return t('accountUnavailable')
  if (view.provider === 'devin') {
    const pro = /^(?:Devin )?Pro$/i.test(view.plan ?? '')
    if (hasDevinQuota(view)) {
      if (pro && ![1440, 10080].every((minutes) => view.windows.some((window) => window.minutes === minutes)))
        return t('accountDevinPartial')
      return null
    }
    return t(pro ? 'accountDevinPro' : 'accountDevinPlan')
  }
  if (!view.windows.length) return t('accountNoQuota')
  if (view.plan === null) return t('accountPlanNotReported')
  return null
}

/** Keep the compact trigger and both detail views on the same refresh state. */
export function accountQueryNotice({ phase, view }: Pick<AccountQuery, 'phase' | 'view'>, t: AcpTranslate) {
  if (phase === 'reading') {
    const previous = view && (view.windows.length || view.plan !== null || view.credits !== null)
    return t(previous ? 'accountUpdating' : 'accountReading')
  }
  if (phase === 'expired') return t('accountExpired')
  if (phase === 'unverified') return t('accountUnverified')
  if (phase === 'idle' || view?.status === 'available') return null
  return view ? accountNotice(view, t) : t('accountUnavailable')
}

function hasDevinQuota(view: AcpAccountUsageView | null) {
  return view?.provider === 'devin' && (view.windows.length > 0 || view.credits !== null)
}

function website(url: string, label: string) {
  return h(
    'a',
    { key: url, href: url, target: '_blank', rel: 'noopener noreferrer', className: css.guideLink },
    label,
    h(IconRightUpOutlineMedium, { size: 14, className: styles.external }),
  )
}

function accountWebsite(view: AcpAccountUsageView | null, t: AcpTranslate) {
  if (!view || view.status === 'unsupported') return null
  if (view.provider === 'devin') return website('https://app.devin.ai/settings/usage', t('accountDevinUsage'))
  if (view.reason === 'api-key') return website('https://aistudio.google.com/usage', t('accountApiKeyUsage'))
  return null
}

function refreshLabel(view: AcpAccountUsageView | null, t: AcpTranslate) {
  if (view?.status === 'unsupported') return null
  if (view?.status !== 'ready') return t('accountRetry')
  return t('accountRefresh')
}

const guideLabels = {
  cn: 'accountWebsiteChina',
  intl: 'accountWebsiteInternational',
  provider: 'accountWebsite',
  'opencode-billing': 'accountOpenCodeBilling',
  'opencode-providers': 'accountOpenCodeProviders',
} as const

interface AccountUsageProps {
  launcher: AccountTarget
  provider: AcpAccountProvider | undefined
  read?: AcpSectionWire['accountUsage'] | undefined
  links?: ReturnType<typeof accountUsageLinks>
  locale?: string | undefined
  t: AcpTranslate
}

function AccountDetails({
  query,
  launcher,
  locale = 'en',
  focusDetails,
  t,
}: Pick<AccountUsageProps, 'locale' | 't' | 'launcher'> & {
  query: AccountQuery
  focusDetails(): void
}) {
  const { view = null, phase } = query
  const request = () => {
    // The query replaces this button. Keep keyboard focus inside the open surface.
    focusDetails()
    query.refresh()
  }
  if (launcher.prompt && phase === 'idle')
    return h(
      'div',
      { className: styles.prompt },
      h('span', null, t('accountLauncher', { command: launcher.prompt })),
      h(Button, { variant: 'outline', size: 'sm', onClick: request }, t('accountQuery')),
    )
  const updating = phase === 'reading'
  const usage = view ? accountUsageSummary(view, t, locale) : null
  const notice = accountQueryNotice(query, t)
  const manual = launcher.manual || !!view?.manualCheckId || !supportsAccountPreview(view?.provider ?? undefined)
  const refresh = updating ? null : refreshLabel(view, t)
  const checkedAt = view?.checkedAt
  return h(
    Fragment,
    null,
    notice &&
      h(
        'span',
        { role: 'status', className: styles.notice, 'data-updating': updating || undefined },
        updating && h(StateDot, { state: 'ongoing', size: 12 }),
        notice,
      ),
    usage && (usage.plan || usage.credits)
      ? h(
          'dl',
          { className: css.accountFacts },
          usage.plan ? h('div', null, h('dt', null, t('accountPlan')), h('dd', null, usage.plan)) : null,
          usage.credits
            ? h(
                'div',
                null,
                h('dt', null, t(view?.provider === 'devin' ? 'accountOnDemand' : 'accountCredits')),
                h('dd', null, usage.credits),
              )
            : null,
        )
      : null,
    usage?.windows.length
      ? h(
          'ul',
          { className: css.quotaWindows },
          usage.windows.map(({ key, label, value, remaining, reset }) =>
            h(
              'li',
              { key },
              h('div', { className: css.quotaHeading }, h('span', null, label), h('span', null, remaining)),
              value !== null
                ? h('progress', { max: 100, value, 'aria-label': label, 'aria-valuetext': remaining })
                : null,
              reset ? h('span', { className: css.hint }, reset) : null,
            ),
          ),
        )
      : null,
    view?.windows.length
      ? view.windows.some((window) => window.scope === 'seat')
        ? h('span', { className: css.hint }, t('accountSeatHint'))
        : /\b(?:enterprise|business|teams?|edu)\b/i.test(view.plan ?? '')
          ? h('span', { className: css.hint }, t('accountSharedHint'))
          : null
      : null,
    accountWebsite(view, t),
    (checkedAt != null || refresh) &&
      h(
        'div',
        { className: styles.footer },
        checkedAt != null &&
          h(
            'span',
            { className: css.hint },
            t(
              hasDevinQuota(view)
                ? 'accountDevinSource'
                : view?.provider === 'opencode'
                  ? 'accountGoSource'
                  : 'accountLocalSource',
            ),
            ' · ',
            h(
              'time',
              { dateTime: new Date(checkedAt).toISOString() },
              t(view?.status === 'ready' || view?.stale || view?.windows.length ? 'accountAsOf' : 'accountChecked', {
                time: localTime(checkedAt, locale),
              }),
            ),
          ),
        view && manual && (view.status === 'ready' || view.status === 'partial')
          ? h('span', { className: css.hint }, t('accountManual'))
          : null,
        refresh && h(Button, { variant: 'ghost', size: 'sm', onClick: request }, refresh),
      ),
  )
}

export function AccountUsageRow(props: AccountUsageProps) {
  const { launcher, provider, read, t } = props
  const { id } = launcher
  const [open, setOpen] = useState(false)
  const query = useAccountQuery(id, launcher, provider, read, open)
  const detailsId = useId()
  const labels = accountLabels(provider, t)
  const chevron = open ? IconChevronUpOutlineMedium : IconChevronDownOutlineMedium
  return h(
    'div',
    { className: styles.disclosure, 'data-dsh-acp-account': id },
    h(
      Button,
      {
        variant: 'ghost',
        size: 'sm',
        'aria-expanded': open,
        'aria-controls': open ? detailsId : undefined,
        'aria-label': labels.check,
        title: labels.check,
        onClick: () => setOpen(!open),
      },
      labels.title,
      h(chevron, { size: 12 }),
    ),
    open && h(AccountUsageContent, { ...props, query, detailsId }),
  )
}

export function AccountUsageContent(props: AccountUsageProps & { query: AccountQuery; detailsId?: string }) {
  const { launcher, provider, read, links, t, query, detailsId } = props
  const details = useRef<HTMLDivElement>(null)
  return h(
    'div',
    {
      id: detailsId,
      ref: details,
      role: 'group',
      tabIndex: -1,
      'aria-label': accountLabels(provider, t).title,
      className: css.accountRow,
      'data-dsh-acp-account-details': launcher.id,
    },
    read &&
      h(AccountDetails, {
        launcher,
        t,
        locale: props.locale,
        query,
        focusDetails: () => details.current?.focus({ preventScroll: true }),
      }),
    !read && h('span', { className: styles.notice }, t('accountGuideOnly')),
    links?.map(({ url, site }) => website(url, t(guideLabels[site]))),
  )
}
