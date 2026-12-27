import { expect, it } from 'vitest'
import {
  accountIndicator,
  accountLabels,
  accountNotice,
  accountQueryNotice,
  accountUsageSummary,
} from '../../../src/client/ui/AccountUsageRow.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'
import type { AcpAccountUsageView } from '../../../src/contract/account-usage.ts'
import type { AcpTranslate } from '../../../src/client/ui/AcpSection.ts'

it.each([
  ['en', en],
  ['zh', zh],
] as const)('preserves absent and zero account values in %s', (language, copy) => {
  const t: AcpTranslate = (key, params) => copy[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name]))
  const empty: AcpAccountUsageView = {
    status: 'ready',
    provider: 'codex',
    checkedAt: 10,
    plan: null,
    credits: null,
    windows: [],
  }
  expect(accountUsageSummary(empty, t, language)).toEqual({ plan: null, credits: null, windows: [] })
  expect(accountUsageSummary({ ...empty, credits: { kind: 'unlimited' } }, t, language).credits).toBe(
    t('accountCreditsUnlimited'),
  )
  expect(accountUsageSummary({ ...empty, credits: { kind: 'available' } }, t, language).credits).toBe(
    t('accountCreditsAvailable'),
  )
  expect(accountUsageSummary({ ...empty, plan: 'Business' }, t, language).plan).toBe('Business')
  const balance = (credits: string) => accountUsageSummary({ ...empty, credits }, t, language).credits
  expect(balance('24226.0462905000')).toBe('24,226.05')
  expect(balance('99999999999999999999.0999')).toBe('99,999,999,999,999,999,999.1')
  expect(balance('0.0000001')).toBe('<0.01')
  const result = accountUsageSummary(
    {
      ...empty,
      credits: '0',
      windows: [
        { key: 'seat', scope: 'seat', minutes: null, remainingPercent: 63, resetsAt: null },
        { key: 'primary', minutes: 300, remainingPercent: 0, resetsAt: null },
        { key: 'secondary', minutes: 10080, remainingPercent: 50.5, resetsAt: 1_800_000_000_000 },
        { key: 'gemini-weekly', minutes: null, remainingPercent: 99, resetsAt: null },
        { key: 'primary:1', bucketName: 'Code Review', minutes: 300, remainingPercent: 80, resetsAt: null },
        { key: 'secondary:1', bucketName: 'Code Review', minutes: 10080, remainingPercent: 15, resetsAt: null },
        { key: 'primary:2', bucketName: null, minutes: 15, remainingPercent: 22, resetsAt: null },
      ],
    },
    t,
    language,
  )
  const counts = accountUsageSummary(
    {
      ...empty,
      provider: 'antigravity',
      windows: [{ key: 'count-only', minutes: null, remainingPercent: null, remainingCount: 0, resetsAt: null }],
    },
    t,
    language,
  )
  expect(counts.windows[0]).toMatchObject({ value: null, remaining: t('accountRemaining', { amount: '0' }) })
  const tiny = { key: 'primary', minutes: 300, remainingPercent: 0.01, resetsAt: null }
  expect(accountUsageSummary({ ...empty, windows: [tiny] }, t, language).windows[0]?.remaining).toBe(
    t('accountRemaining', { amount: '<0.1%' }),
  )
  expect(result.credits).toBe('0')
  expect(result.windows).toHaveLength(7)
  expect(result.windows[0]).toMatchObject({ label: t('accountSeatLimit'), value: 63 })
  expect(result.windows[1]).toMatchObject({
    label: t('accountHours', { hours: 5 }),
    value: 0,
    remaining: t('accountRemaining', { amount: '0%' }),
    reset: null,
  })
  expect(result.windows[2]).toMatchObject({
    label: t('accountWeekly'),
    value: 50.5,
    remaining: t('accountRemaining', { amount: '50.5%' }),
  })
  expect(result.windows[2]?.reset).toContain(language === 'zh' ? '重置' : 'Resets')
  expect(result.windows[2]?.reset).toMatch(/GMT|UTC/)
  expect(result.windows[3]?.label).toBe('gemini-weekly')
  expect(result.windows[4]?.label).toBe('Code Review · ' + t('accountHours', { hours: 5 }))
  expect(result.windows[5]?.label).toBe('Code Review · ' + t('accountWeekly'))
  expect(result.windows[6]?.label).toBe(
    t('accountAdditionalBucket', { number: 2 }) + ' · ' + t('accountMinutes', { minutes: 15 }),
  )
})

it.each([
  ['en', en, ['Gemini · 5 hours', 'Gemini · Weekly', 'Third-party models · 5 hours', 'Third-party models · Weekly']],
  ['zh', zh, ['Gemini · 5 小时', 'Gemini · 每周', '第三方模型 · 5 小时', '第三方模型 · 每周']],
] as const)('labels known Antigravity quota windows and preserves new keys in %s', (language, copy, labels) => {
  const t: AcpTranslate = (key, params) => copy[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name]))
  const keys = ['gemini-5h', 'gemini-weekly', '3p-5h', '3p-weekly', 'gemini-monthly', 'other-5h']
  const summary = accountUsageSummary(
    {
      status: 'ready',
      provider: 'antigravity',
      checkedAt: 10,
      plan: null,
      credits: null,
      windows: keys.map((key) => ({ key, minutes: null, remainingPercent: 50, resetsAt: null })),
    },
    t,
    language,
  )
  expect(summary.windows.map((window) => window.key)).toEqual(keys)
  expect(summary.windows.map((window) => window.label)).toEqual([...labels, 'gemini-monthly', 'other-5h'])
})

it.each([
  ['en', en],
  ['zh', zh],
] as const)('labels each entry by capability and distinguishes partial, unknown and zero quota in %s', (_, copy) => {
  const t: AcpTranslate = (key) => copy[key]
  expect(accountLabels(undefined, t)).toEqual({
    title: copy.accountGuideTitle,
    check: copy.accountGuideCheck,
    close: copy.accountGuideClose,
  })
  expect(accountLabels('devin', t)).toEqual({
    title: copy.accountTitle,
    check: copy.accountDevinCheck,
    close: copy.accountClose,
  })
  expect(accountLabels('opencode', t).title).toBe(copy.accountGoTitle)
  expect(accountLabels(null, t)).toEqual({
    title: copy.accountBasicTitle,
    check: copy.accountBasicCheck,
    close: copy.accountBasicClose,
  })
  for (const provider of ['codex', 'antigravity', 'claude'] as const) {
    expect(accountLabels(provider, t)).toEqual({
      title: copy.accountTitle,
      check: copy.accountCheck,
      close: copy.accountClose,
    })
  }
  const view: AcpAccountUsageView = {
    status: 'ready',
    provider: 'devin',
    checkedAt: 10,
    plan: 'Pro',
    credits: null,
    windows: [],
  }
  for (const plan of ['Pro', 'pro', 'Devin Pro']) expect(accountNotice({ ...view, plan }, t)).toBe(copy.accountDevinPro)
  for (const plan of ['Max', 'Enterprise', 'Team Pro', 'Pro Plus'])
    expect(accountNotice({ ...view, plan }, t)).toBe(copy.accountDevinPlan)
  expect(accountNotice({ ...view, status: 'unsupported', reason: 'local-only' }, t)).toBe(copy.accountLocalOnly)
  const quota = {
    ...view,
    credits: '-0.002300',
    windows: [
      { key: 'primary', minutes: 1440, remainingPercent: 0, resetsAt: null },
      { key: 'secondary', minutes: 10080, remainingPercent: 79, resetsAt: null },
    ],
  }
  expect(accountUsageSummary(quota, t, _).credits).toBe('-0.0023')
  expect(accountUsageSummary({ ...quota, credits: '0.000000' }, t, _).credits).toBe('0.00')
  expect(accountNotice(quota, t)).toBeNull()
  expect(accountNotice({ ...quota, windows: quota.windows.slice(0, 1) }, t)).toBe(copy.accountDevinPartial)
  expect(
    accountUsageSummary(
      {
        ...view,
        provider: 'opencode',
        windows: [{ key: 'monthly', minutes: null, remainingPercent: 0, resetsAt: null }],
      },
      t,
      _,
    ).windows[0]?.label,
  ).toBe(copy.accountMonthly)
  const codex = { ...view, provider: 'codex' } as const
  expect(accountNotice({ ...codex, status: 'partial', reason: 'quota-failed' }, t)).toBe(copy.accountQuotaFailed)
  expect(accountNotice({ ...codex, status: 'unavailable', reason: 'codex-api-key' }, t)).toBe(copy.accountCodexApiKey)
  expect(accountNotice({ ...view, provider: 'antigravity' }, t)).toBe(copy.accountNoQuota)
  const windows = [{ key: 'primary', minutes: 300, remainingPercent: 0, resetsAt: null }]
  expect(accountNotice({ ...codex, windows }, t)).toBeNull()
  expect(accountNotice({ ...codex, windows, plan: null }, t)).toBe(copy.accountPlanNotReported)
  const stale = { ...codex, windows, status: 'partial', stale: true, reason: 'quota-failed' } as const
  expect(accountQueryNotice({ phase: 'idle' }, t)).toBeNull()
  expect(accountQueryNotice({ phase: 'reading' }, t)).toBe(copy.accountReading)
  const available = { ...codex, status: 'available', plan: null, checkedAt: null } as const
  expect(accountQueryNotice({ phase: 'reading', view: available }, t)).toBe(copy.accountReading)
  expect(accountQueryNotice({ phase: 'done', view: available }, t)).toBeNull()
  expect(accountQueryNotice({ phase: 'reading', view: stale }, t)).toBe(copy.accountUpdating)
  expect(accountQueryNotice({ phase: 'done', view: stale }, t)).toBe(copy.accountStale)
  expect(accountQueryNotice({ phase: 'unverified' }, t)).toBe(copy.accountUnverified)
  expect(accountQueryNotice({ phase: 'expired' }, t)).toBe(copy.accountExpired)
  expect(accountQueryNotice({ phase: 'failed' }, t)).toBe(copy.accountUnavailable)
})

it('shows only an applicable short window and separates seat, add-on and count-only limits', () => {
  const t: AcpTranslate = (key, params) => en[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name]))
  const base = { status: 'ready', provider: 'codex', checkedAt: Date.now(), plan: 'Enterprise', credits: null } as const
  const seat = { key: 'individualLimit', scope: 'seat', minutes: null, remainingPercent: 81, resetsAt: null } as const
  const extra = { key: 'primary:1', bucketName: 'Review', minutes: 15, remainingPercent: 43, resetsAt: null }
  const daily = { key: 'secondary', minutes: 1440, remainingPercent: 67, resetsAt: null }
  const hourly = { key: 'primary', minutes: 300, remainingPercent: 0, resetsAt: null }
  const summary = (...windows: AcpAccountUsageView['windows']) =>
    accountIndicator({ ...base, windows }, 'normal', t, 'en')
  expect(summary(seat, extra, daily, hourly)).toMatchObject({ period: '5h', amount: '0%', value: 0 })
  const weekly = { ...daily, minutes: 10080, remainingPercent: 0, resetsAt: 1894154400000 }
  const available = { ...hourly, remainingPercent: 80 }
  expect(summary(available, weekly)).toMatchObject({ period: 'Weekly', amount: '0%' })
  expect(summary(available, { ...weekly, resetsAt: null })?.value).toBe(0)
  expect(summary({ ...hourly, resetsAt: 1893753720000 }, weekly)?.period).toBe('Weekly')
  expect(summary(available, { ...extra, remainingPercent: 0 })?.value).toBe(80)
  expect(summary(weekly, { ...seat, remainingPercent: 0 })?.period).toBe('Seat')
  expect(summary(available, { ...weekly, remainingPercent: null, remainingCount: 0 })?.amount).toBe('0')
  expect(summary({ ...seat, remainingPercent: 0 }, daily)).toMatchObject({ period: 'Seat', amount: '0%' })
  expect(summary(seat, extra)).toMatchObject({ period: 'Seat', amount: '81%' })
  expect(summary(extra, { ...seat, key: 'individualLimit:1', bucketName: 'Review' })).toBeUndefined()
  expect(summary(daily)?.period).toBe('Daily')
  expect(summary()).toBeUndefined()
  const agy = {
    ...base,
    provider: 'antigravity',
    windows: [
      { ...hourly, key: 'gemini-5h' },
      { key: '3p-5h', minutes: 300, remainingPercent: null, remainingCount: 8, resetsAt: null },
    ],
  } as const
  expect(accountIndicator(agy, 'gemini-3', t, 'en')?.value).toBe(0)
  expect(accountIndicator(agy, 'claude-test', t, 'en')).toMatchObject({ amount: '8', value: null })
  expect(accountIndicator(agy, 'unknown', t, 'en')).toBeUndefined()
  expect(accountNotice({ ...base, status: 'partial', stale: true, reason: 'quota-failed', windows: [hourly] }, t)).toBe(
    en.accountStale,
  )
})

it.each([
  ['en', en],
  ['zh', zh],
] as const)('selects the shortest applicable Antigravity period without CLI durations in %s', (language, copy) => {
  const t: AcpTranslate = (key, params) => copy[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name]))
  const snapshot: AcpAccountUsageView = {
    provider: 'antigravity',
    status: 'ready',
    checkedAt: Date.now(),
    plan: null,
    credits: null,
    windows: [
      { key: 'gemini-weekly', minutes: null, remainingPercent: 37, resetsAt: null },
      { key: '3p-weekly', minutes: null, remainingPercent: 0, resetsAt: null },
      { key: 'gemini-5h', minutes: null, remainingPercent: 80, resetsAt: null },
    ],
  }
  expect(accountIndicator(snapshot, 'gemini-3', t, language)).toMatchObject({
    period: t('accountShortHours', { hours: 5 }),
    amount: '80%',
  })
  expect(accountIndicator(snapshot, 'claude-opus-4-6', t, language)).toMatchObject({
    period: t('accountWeekly'),
    amount: '0%',
  })
})

it('shows an exhausted Claude family quota only on matching models', () => {
  const t: AcpTranslate = (key, params) => en[key].replace(/\{(\w+)\}/g, (_, name: string) => String(params?.[name]))
  const snapshot: AcpAccountUsageView = {
    provider: 'claude',
    status: 'ready',
    checkedAt: Date.now(),
    plan: 'Team',
    credits: null,
    windows: [
      { key: 'primary', minutes: 300, remainingPercent: 90, resetsAt: null },
      { key: 'secondary:1', bucketName: 'Opus', minutes: 10080, remainingPercent: 0, resetsAt: null },
      { key: 'secondary:2', bucketName: 'Sonnet', minutes: 10080, remainingPercent: 40, resetsAt: null },
      { key: 'secondary:3', bucketName: 'OAuth', minutes: 10080, remainingPercent: 0, resetsAt: null },
    ],
  }
  for (const model of ['opus', 'claude-opus-4-6[1m]', 'claude-3-opus-20240229']) {
    const meter = accountIndicator(snapshot, model, t, 'en')
    expect(meter).toMatchObject({ period: 'Weekly', amount: '0%' })
    expect(meter?.details).toContain('Opus')
  }
  for (const model of ['sonnet', 'opusplan', 'other/opus', 'default', undefined])
    expect(accountIndicator(snapshot, model, t, 'en')).toMatchObject({ period: '5h', amount: '90%' })
  expect(accountIndicator({ ...snapshot, provider: 'codex' }, 'opus', t, 'en')?.value).toBe(90)
})
