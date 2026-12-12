import type { AcpAccountUsageView, AcpAccountWindow } from '../../contract/account-usage.ts'

export type AccountFields = Pick<AcpAccountUsageView, 'plan' | 'credits' | 'windows'> & {
  readonly signInRequired?: true
  readonly reason?: NonNullable<AcpAccountUsageView['reason']>
}

export function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function label(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const text = value.trim()
  return /^[\p{L}\p{N}][\p{L}\p{N} ._()+/-]{0,79}$/u.test(text) ? text : null
}

function percent(value: unknown, maximum: number): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= maximum
}

export function devinPlan(output: string): AccountFields {
  const text = output.replace(/\x1b\[[0-9;]*m/g, '')
  const match = /^[\t ]*Plan:[\t ]*([^\r\n]*)$/im.exec(text)
  return { plan: label(match?.[1]), credits: null, windows: [] }
}

function codexCredits(value: unknown): AccountFields['credits'] {
  const credits = record(value)
  if (credits.unlimited === true) return { kind: 'unlimited' }
  if (credits.hasCredits !== true) return null
  const balance = credits.balance
  return typeof balance === 'string' && /^\d{1,20}(?:\.\d{1,12})?$/.test(balance) ? balance : { kind: 'available' }
}

export function codexFields(accountResult: unknown, limitsResult: unknown): AccountFields {
  const result = record(accountResult)
  if (result.account === null && result.requiresOpenaiAuth === true)
    return { signInRequired: true, plan: null, credits: null, windows: [] }
  const account = record(result.account)
  if (account.type !== 'chatgpt') return { plan: null, credits: null, windows: [] }
  const response = record(limitsResult)
  const limits = record(response.rateLimits)
  // Some app servers report credits on the legacy snapshot and quota windows on its metered entry.
  const defaultId = typeof limits.limitId === 'string' ? limits.limitId : 'codex'
  const additional = record(response.rateLimitsByLimitId)
  const metered = record(
    additional[defaultId] ?? Object.values(additional).find((entry) => record(entry).limitId === defaultId),
  )
  const windows = codexWindows({
    limitName: limits.limitName ?? metered.limitName,
    primary: limits.primary ?? metered.primary,
    secondary: limits.secondary ?? metered.secondary,
  })
  const seat = record(limits.individualLimit ?? metered.individualLimit)
  if (percent(seat.remainingPercent, 100)) {
    windows.push({
      key: 'individualLimit',
      scope: 'seat',
      minutes: null,
      remainingPercent: seat.remainingPercent,
      resetsAt: resetTime(seat.resetsAt),
    })
  }
  const seen = new Set([defaultId])
  for (const id of Object.keys(additional).sort()) {
    const snapshot = record(additional[id])
    const meter = typeof snapshot.limitId === 'string' ? snapshot.limitId : id
    if (seen.has(id) || seen.has(meter)) continue
    seen.add(meter)
    windows.push(...codexWindows(snapshot, seen.size - 1))
  }
  return {
    plan: label(account.planType),
    credits: codexCredits(limits.credits ?? metered.credits),
    windows,
  }
}

function resetTime(seconds: unknown): number | null {
  return typeof seconds === 'number' && seconds > 0 && Number.isSafeInteger(seconds * 1000) && seconds * 1000 <= 8.64e15
    ? seconds * 1000
    : null
}

function codexWindows(snapshot: Record<string, unknown>, index = 0): AcpAccountWindow[] {
  const windows: AcpAccountWindow[] = []
  const name = label(snapshot.limitName)
  for (const period of ['primary', 'secondary']) {
    const bucket = record(snapshot[period])
    if (!percent(bucket.usedPercent, 100)) continue
    const seconds = bucket.resetsAt
    const minutes = bucket.windowDurationMins
    windows.push({
      key: index === 0 ? period : `${period}:${index}`,
      ...(index > 0 || name !== null ? { bucketName: name } : {}),
      remainingPercent: 100 - bucket.usedPercent,
      minutes: typeof minutes === 'number' && Number.isSafeInteger(minutes) && minutes > 0 ? minutes : null,
      resetsAt: resetTime(seconds),
    })
  }
  return windows
}

export function agyFields(payload: unknown): AccountFields {
  const snapshot = record(payload)
  const windows: AcpAccountWindow[] = []
  for (const [key, entry] of Object.entries(record(snapshot.quota))) {
    const bucket = record(entry)
    if (windows.length >= 32 || !/^[\w.-]{1,80}$/.test(key) || !percent(bucket.remaining_fraction, 1)) continue
    const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
    windows.push({
      key,
      minutes: null,
      remainingPercent: Math.round(bucket.remaining_fraction * 10000) / 100,
      resetsAt: Number.isFinite(reset) ? reset : null,
    })
  }
  return { plan: label(snapshot.plan_tier), credits: null, windows }
}

/** Headless agy returns the structured slash-command result alongside human-readable output. */
export function agyUsageFields(payload: unknown): AccountFields {
  const reply = record(payload)
  const command = record(reply.command)
  const data = record(command.data)
  if (reply.status !== 'SUCCESS' || command.name !== 'usage' || !Array.isArray(data.groups))
    throw new Error('Invalid Antigravity usage response')
  const windows: AcpAccountWindow[] = []
  const seen = new Set<string>()
  for (const group of data.groups) {
    const { buckets } = record(group)
    if (!Array.isArray(buckets)) continue
    for (const entry of buckets) {
      const bucket = record(entry)
      const key = bucket.id
      if (typeof key !== 'string' || !/^[\w.-]{1,80}$/.test(key) || seen.has(key)) continue
      const reset = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN
      const times = {
        minutes: bucket.window === '5h' ? 300 : bucket.window === 'weekly' ? 10080 : null,
        resetsAt: Number.isFinite(reset) && reset > 0 ? reset : null,
      }
      if (percent(bucket.remaining_fraction, 1))
        windows.push({ key, ...times, remainingPercent: Math.round(bucket.remaining_fraction * 10000) / 100 })
      else if (
        typeof bucket.remaining_amount === 'number' &&
        Number.isSafeInteger(bucket.remaining_amount) &&
        bucket.remaining_amount >= 0
      )
        windows.push({ key, ...times, remainingPercent: null, remainingCount: bucket.remaining_amount })
      else continue
      seen.add(key)
      if (windows.length === 32) break
    }
    if (windows.length === 32) break
  }
  return { plan: label(data.plan_tier), credits: null, windows }
}

export function agyUsageFailure(diagnostic: string): AccountFields {
  const empty = { plan: null, credits: null, windows: [] }
  if (/eligibility check failed:.*not (?:currently )?available in your location/i.test(diagnostic))
    return { ...empty, reason: 'location' }
  if (/eligibility check failed:.*not eligible/i.test(diagnostic)) return { ...empty, reason: 'ineligible' }
  if (
    /api[ -]key/i.test(diagnostic) &&
    /(?:not (?:available|supported)|unsupported|unavailable|AI Studio)/i.test(diagnostic)
  )
    return { ...empty, reason: 'api-key' }
  if (/please sign in to view account usage/i.test(diagnostic)) return { ...empty, signInRequired: true }
  return empty
}

export function hasAccountFields(fields: AccountFields): boolean {
  return fields.plan !== null || fields.credits !== null || fields.windows.length > 0
}
