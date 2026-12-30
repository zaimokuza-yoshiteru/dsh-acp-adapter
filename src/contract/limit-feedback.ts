import { readCodexClock } from './codex-failure.ts'
import { localizedFailure, readRetryCopy, type FailureCopy } from './failure-copy.ts'

function go(zh: string, en: string): FailureCopy {
  return {
    zh: `OpenCode Go ${zh}额度已用完。可切换到免费模型，或在 OpenCode Console 的 Go 页面开启额外用量（Extra Usage）。`,
    en: `You’ve reached your OpenCode Go ${en}usage limit. Switch to a free model or enable Extra Usage on the Go page in OpenCode Console.`,
  }
}

export const adjustQuota = { zh: '如需调整，请联系管理员。', en: 'Contact your administrator to adjust it.' }

// The host and the collapsed native error row share only these public messages.
// Pool names, account identifiers and diagnostic text belong outside the summary.
export const quotaLimits = {
  department: { zh: '部门共享额度已用完。', en: 'Your department has used its shared quota.' },
  member: { zh: '个人额度已用完。', en: 'You’ve used your personal quota.' },
  license: {
    zh: '企业订阅已到期，请联系管理员续订。',
    en: 'Your enterprise subscription expired. Contact your administrator.',
  },
  enterprise: {
    zh: '企业账户暂不可用，请联系管理员。',
    en: 'The enterprise account is unavailable. Contact your administrator.',
  },
  resourcePackage: {
    zh: '企业资源包不可用，请联系管理员。',
    en: 'The enterprise resource package is unavailable. Contact your administrator.',
  },
  wecom: {
    zh: '部门额度已用完，请联系企业微信管理员。',
    en: 'The department quota is exhausted. Contact your WeCom administrator.',
  },
  credits: {
    zh: '模型服务的余额不可用，请检查账户余额。',
    en: 'Credits are unavailable. Check your provider balance.',
  },
  account: {
    zh: '模型服务的额度已用完，请检查账户用量。',
    en: 'You’ve used your quota. Check usage with your provider.',
  },
  chatGPT: {
    zh: 'ChatGPT 额度已用完。请到 ChatGPT 的「设置 → 用量」查看详情。',
    en: 'You’ve reached your ChatGPT usage limit. Check Settings → Usage in ChatGPT.',
  },
  chatGPTWorkspace: {
    zh: '已达到 ChatGPT 工作区管理员为你设置的用量上限。请联系管理员在 OpenAI 管理控制台调整。',
    en: 'You’ve reached the limit your ChatGPT workspace admin set for you. Ask them to raise it in the OpenAI Admin Console.',
  },
  free: {
    zh: '免费额度已用完。你可以切换模型、连接其他模型服务或订阅 OpenCode Go。',
    en: 'You’ve used your free quota. Switch models, connect a provider or subscribe to OpenCode Go.',
  },
  openBudget: {
    zh: '工作区额度已用完。额度重置前，工作区已暂停使用模型。',
    en: 'Your workspace reached its usage limit. Model use is paused until the limit resets.',
  },
  openModel: {
    zh: '当前模型的支出已达上限。请切换其他模型。',
    en: 'You’ve reached the spending limit for this model. Switch models to continue.',
  },
  generic: { zh: '可用额度已用完。', en: 'You’ve reached your usage limit.' },
  claudeSonnet: { zh: 'Claude Sonnet 本周额度已用完。', en: 'You’ve reached your weekly Claude Sonnet usage limit.' },
  claudeOpus: { zh: 'Claude Opus 本周额度已用完。', en: 'You’ve reached your weekly Claude Opus usage limit.' },
  claudeBilling: {
    zh: 'Claude 计费异常，请检查账户余额和账单。',
    en: 'Check your Claude balance and billing settings.',
  },
  claudeHold: {
    zh: 'Claude 账户已暂停使用，请检查账户状态或联系管理员。',
    en: 'Your Claude account is on hold. Check your account or contact your administrator.',
  },
  claudeFive: { zh: 'Claude 5 小时额度已用完。', en: 'You’ve reached your 5-hour Claude usage limit.' },
  claudeWeek: { zh: 'Claude 本周额度已用完。', en: 'You’ve reached your weekly Claude usage limit.' },
  claudeIncluded: {
    zh: 'Claude 本周额度（含额外用量）已用完。',
    en: 'You’ve reached your weekly Claude limit, including extra usage.',
  },
  claudeOverage: {
    zh: 'Claude 额外用量的月度支出已达上限。',
    en: 'You’ve reached your monthly spending limit for extra Claude usage.',
  },
  claude: { zh: 'Claude 额度已用完。', en: 'You’ve reached your Claude usage limit.' },
  go: go('', ''),
  goFive: go('5 小时', 'five-hour '),
  goDay: go('每日', 'daily '),
  goWeek: go('每周', 'weekly '),
  goMonth: go('每月', 'monthly '),
} satisfies Record<string, FailureCopy>

export const rateLimits = {
  codeBuddyRateHour: { zh: '已达到每小时用量上限。', en: 'The hourly usage limit has been reached.' },
  codeBuddyRateDay: { zh: '已达到每日用量上限。', en: 'The daily usage limit has been reached.' },
} satisfies Record<string, FailureCopy>

const quota = Object.values(quotaLimits)
const rate = Object.values(rateLimits)

export function limitSummary(code: string, diagnostic: string, zh: boolean, fallback: FailureCopy): string | undefined {
  if (code !== 'ACP_RESOURCE_EXHAUSTED' && code !== 'ACP_RATE_LIMITED' && code !== 'ACP_UPSTREAM_ERROR') return
  const candidates = code === 'ACP_RESOURCE_EXHAUSTED' ? quota : code === 'ACP_RATE_LIMITED' ? rate : []
  for (const hint of [...candidates, fallback]) {
    const fromZh = diagnostic.startsWith(hint.zh)
    if (!fromZh && !diagnostic.startsWith(hint.en)) continue
    const source = fromZh ? 'zh' : 'en'
    const parts: FailureCopy[] = [hint]
    let rest = diagnostic.slice(hint[source].length)
    if (hint === quotaLimits.member || hint === quotaLimits.department) {
      parts.push(adjustQuota)
      // A billing cycle belongs in Details. Its end date is not a retry time.
      const period = fromZh
        ? /^本周期为 \d{4}-\d{2}-\d{2} 至 \d{4}-\d{2}-\d{2}。/
        : /^ This period runs from \d{4}-\d{2}-\d{2} to \d{4}-\d{2}-\d{2}\./
      const contact = (fromZh ? '' : ' ') + adjustQuota[source]
      rest = rest.replace(period, '')
      rest = rest.startsWith(contact) ? rest.slice(contact.length) : ''
    }
    const retry = readRetryCopy(rest, fromZh)
    if (retry) parts.push(retry)
    else if (code === 'ACP_RATE_LIMITED' && hint === fallback) {
      const clock = readCodexClock(rest.trimStart(), fromZh, false)
      if (clock && rest === (fromZh ? '' : ' ') + clock[source]) parts.push(clock)
    }
    return parts.map((copy) => localizedFailure(copy, zh)).join(zh ? '' : ' ')
  }
}
