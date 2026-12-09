import { expect, it } from 'vitest'
import { accountUsageSummary } from '../../../src/client/ui/AccountUsageRow.ts'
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
