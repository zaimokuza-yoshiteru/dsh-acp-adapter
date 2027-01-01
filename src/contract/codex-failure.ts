import { scopedWeeklyLimit, localizedFailure, readRetryCopy, type FailureCopy } from './failure-copy.ts'

export const codexSpend = {
  workspaceCredits: {
    zh: '工作区余额已用完。请工作区所有者补充余额。',
    en: 'The workspace is out of credits. A workspace owner can add credits.',
  },
  workspaceCap: {
    zh: '已达到工作区设置的支出上限。请联系工作区所有者。',
    en: 'You reached the workspace spending cap. Contact a workspace owner.',
  },
  sessionBudgetExceeded: {
    zh: '本次会话的预算已用完。请检查会话预算。',
    en: 'This session ran out of budget. Check its spending limit.',
  },
  organizationSpendLimitExceeded: {
    zh: '组织的支出已达上限。请联系管理员。',
    en: 'Your organization reached its spending limit. Contact your administrator.',
  },
  projectSpendLimitExceeded: {
    zh: '项目的支出已达上限。请联系项目管理员。',
    en: 'Your project reached its spending limit. Contact your project administrator.',
  },
  apiKeySpendLimitExceeded: {
    zh: 'API 密钥的支出已达上限。请检查该密钥的预算。',
    en: 'The API key reached its spending limit. Check its budget.',
  },
} satisfies Record<string, FailureCopy>

export const codexLimits = {
  cap: {
    zh: 'Codex 支出已达上限。请检查用量和支出设置。',
    en: 'Codex reached its spending cap. Check your usage and spending settings.',
  },
  balance: { zh: 'Codex 余额不足，请检查账户余额。', en: 'You have insufficient Codex credits. Check your balance.' },
  unspecified: {
    zh: 'Codex 已达到用量或支出上限。请在 Codex 中查看账户用量。',
    en: 'Codex reached a usage or spending limit. Check your usage in Codex.',
  },
} satisfies Record<string, FailureCopy>

export function codexUsageLimit(scoped: boolean, period?: 'PT5H' | 'P7D'): FailureCopy {
  if (scoped && period === 'P7D') return scopedWeeklyLimit
  const zh = period === 'PT5H' ? '5 小时' : period === 'P7D' ? '本周' : ''
  const en = period === 'PT5H' ? '5-hour ' : period === 'P7D' ? 'weekly ' : ''
  return {
    zh: `${scoped ? '本次请求适用的' : 'Codex '}${zh}额度已用完。`,
    en: scoped ? `This request reached its ${en}usage limit.` : `You’ve reached your ${en}Codex usage limit.`,
  }
}

export const codexReviewLimit = {
  zh: 'Codex 自动审批提示额度已用完。',
  en: 'Codex auto-review reported that your usage limit was reached.',
}
export const codexDenied = {
  zh: '部分操作未通过 Codex 自动审批。请展开本轮失败的步骤查看详情。',
  en: 'Some actions did not pass Codex auto-review. Expand the failed steps for details.',
}
export const checkCodexUsage = {
  zh: '请在「套餐与额度」或 Codex 中查看用量。',
  en: 'Check your usage in Plan and quota or in Codex.',
}
export const contactCodexAdmin = {
  zh: '如需提前恢复，请联系管理员。',
  en: 'For earlier access, contact your administrator.',
}
export const switchCodexModel = { zh: '可切换模型。', en: 'You can switch models.' }

export function codexClockCopy(time: string, review = false): FailureCopy {
  return review
    ? { zh: `自动审批提示可在 ${time} 重试。`, en: `Auto-review suggests trying again at ${time}.` }
    : { zh: `请在 ${time} 重试。`, en: `Try again at ${time}.` }
}

export function codexClockValue(value: string | undefined): string | undefined {
  if (!value) return
  if (/^(?:[01]?\d|2[0-3]):[0-5]\d$/.test(value)) return value
  // A text-only clock has no offset. Keep the date and AM/PM exactly as given.
  const month =
    '(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|Jun(?:e)?|Jul(?:y)?|Aug(?:ust)?|Sep(?:tember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)'
  const day = month + ' (?:[1-9]|[12]\\d|3[01])(?:st|nd|rd|th)?, 20\\d\\d'
  const clock = '(?:0?[1-9]|1[0-2]):[0-5]\\d [AP]M'
  if (new RegExp('^(?:' + day + ' ' + clock + '|' + clock + '(?: on ' + day + ')?)$', 'i').test(value)) return value
}

const usageLimits = [undefined, 'PT5H', 'P7D'] as const
const limits = [
  ...Object.values(codexSpend),
  ...Object.values(codexLimits),
  ...usageLimits.flatMap((period) => [codexUsageLimit(false, period), codexUsageLimit(true, period)]),
  // The legacy Chinese label shares the English text. Match the current wording first.
  { ...scopedWeeklyLimit, zh: '本次请求适用的本周额度已用完。' },
]

export function readCodexClock(text: string, zh: boolean, review: boolean): FailureCopy | undefined {
  const pattern = review
    ? zh
      ? /^自动审批提示可在 ([\w:, ]{4,48}) 重试。/
      : /^Auto-review suggests trying again at ([\w:, ]{4,48})\.(?= |$)/
    : zh
      ? /^请在 ([\w:, ]{4,48}) 重试。/
      : /^Try again at ([\w:, ]{4,48})\.(?= |$)/
  const value = codexClockValue(pattern.exec(text)?.[1])
  return value ? codexClockCopy(value, review) : undefined
}

export const codexMissingMetadata = {
  zh: 'Codex 缺少该模型的描述信息，已使用默认值。',
  en: 'Codex used default values because information about this model was unavailable.',
}

/** The immutable diagnostic stays in Details. Rebuild only an adapter-authored
 * header and the immediately following instruction, in the viewer's language. */
export function codexFailureSummary(code: string, detail: string, zh: boolean): string | undefined {
  const review = code === 'ACP_PROTOCOL_ERROR' || code === 'ACP_NO_VISIBLE_RESPONSE'
  if (!review && code !== 'ACP_RESOURCE_EXHAUSTED') return
  for (const source of ['zh', 'en'] as const) {
    const suffix = '\n' + codexMissingMetadata[source]
    const diagnostic =
      code === 'ACP_NO_VISIBLE_RESPONSE' && detail.endsWith(suffix) ? detail.slice(0, -suffix.length) : detail
    const sourceZh = source === 'zh'
    const space = sourceZh ? '' : ' '
    if (review && diagnostic === codexDenied[source]) return localizedFailure(codexDenied, zh)
    const lead = review ? codexReviewLimit : limits.find((copy) => diagnostic.startsWith(copy[source]))
    if (!lead || !diagnostic.startsWith(lead[source])) continue
    const parts: FailureCopy[] = [lead]
    let rest = diagnostic.slice(lead[source].length)
    if (!review && rest.startsWith(space + switchCodexModel[source])) {
      parts.push(switchCodexModel)
      rest = rest.slice(space.length + switchCodexModel[source].length)
    }
    if (rest.startsWith(space)) rest = rest.slice(space.length)
    const action =
      readCodexClock(rest, sourceZh, false) ??
      (rest === checkCodexUsage[source] ? checkCodexUsage : undefined) ??
      (!review && (readRetryCopy(rest, sourceZh) ?? readCodexClock(rest, sourceZh, true)))
    // Protocol errors may otherwise contain an arbitrary provider message.
    if (review && (!action || action[source] !== rest)) return
    if (action) {
      parts.push(action)
      // Keep only the next complete known sentence. Additional diagnostics stay in Details.
      const trailing = rest.slice(action[source].length)
      const admin = space + contactCodexAdmin[source]
      if (!review && (trailing === admin || trailing.startsWith(admin + space))) parts.push(contactCodexAdmin)
    }
    return parts.map((copy) => localizedFailure(copy, zh)).join(zh ? '' : ' ')
  }
}
