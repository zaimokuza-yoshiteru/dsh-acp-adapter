import type { RequestError } from '@agentclientprotocol/sdk/unstable'
import { plainToolRecord } from '../../agents/mcp-tool.ts'

// OpenCode 2.6.7 moved just provider.quota to -32003. Older versions
// use -32603 for both hard quotas and request throttling (HTTP 429).
function sessionFailure(error: RequestError) {
  const data = plainToolRecord(error.data)
  if (data?.service !== 'session' || typeof data.errorName !== 'string') return
  if (error.code !== -32603 && !(error.code === -32003 && data.errorName === 'provider.quota')) return
  return { name: data.errorName, status: data.status, message: error.message.replace(/^Internal error: /, '') }
}

export function classifyOpenCodeError(
  error: RequestError,
):
  | 'resource-exhausted'
  | 'ACP_RATE_LIMITED'
  | 'ACP_CONTEXT_WINDOW_EXCEEDED'
  | 'ACP_UPSTREAM_ERROR'
  | 'ACP_MODEL_UNAVAILABLE'
  | undefined {
  const failure = sessionFailure(error)
  if (!failure) return
  switch (failure.name) {
    case 'provider.quota':
    case 'provider.free-limit':
    case 'provider.go-limit':
    case 'provider.budget-limit':
    case 'provider.model-budget-limit':
    case 'provider.chatgpt-limit':
    case 'provider.chatgpt-workspace-limit':
      return 'resource-exhausted'
    case 'provider.rate-limit':
      return 'ACP_RATE_LIMITED'
    case 'provider.internal':
    case 'provider.timeout':
    case 'provider.transport':
      return 'ACP_UPSTREAM_ERROR'
    case 'provider.invalid-request':
      // OpenCode drops the original provider code for these failures.
      if (failure.status === 400 && failure.message === 'Context length exceeded') return 'ACP_CONTEXT_WINDOW_EXCEEDED'
      if (failure.status === 404 && failure.message === 'Unknown model') return 'ACP_MODEL_UNAVAILABLE'
  }
}

// Go interpolates an arbitrary provider-supplied limitName into its message.
// Only render recognized periods, never use Retry-After as a quota reset.
function goPeriod(message: string, zh: boolean) {
  const period = /^OpenCode Go (five-hour|5-hour|daily|weekly|monthly) usage limit reached\./i.exec(message)?.[1]
  switch (period?.toLowerCase()) {
    case 'five-hour':
    case '5-hour':
      return zh ? '5 小时' : 'five-hour '
    case 'daily':
      return zh ? '每日' : 'daily '
    case 'weekly':
      return zh ? '每周' : 'weekly '
    case 'monthly':
      return zh ? '每月' : 'monthly '
    default:
      return ''
  }
}

export function openCodeFailureHint(error: RequestError, zh: boolean): string | undefined {
  const failure = sessionFailure(error)
  if (!failure) return
  switch (failure.name) {
    case 'provider.chatgpt-limit':
      return zh
        ? 'ChatGPT 额度已用完。请到 ChatGPT 的「设置 → 用量」查看详情。'
        : 'You’ve reached your ChatGPT usage limit. Check Settings → Usage in ChatGPT.'
    case 'provider.chatgpt-workspace-limit':
      return zh
        ? '已达到 ChatGPT 工作区管理员为你设置的用量上限。请联系管理员在 OpenAI 管理控制台调整。'
        : 'You’ve reached the limit your ChatGPT workspace admin set for you. Ask them to raise it in the OpenAI Admin Console.'
    case 'provider.free-limit':
      return zh
        ? '免费额度已用完。你可以切换模型、连接其他模型服务或订阅 OpenCode Go。'
        : 'You’ve used your free quota. Switch models, connect a provider or subscribe to OpenCode Go.'
    case 'provider.go-limit': {
      const period = goPeriod(failure.message, zh)
      return zh
        ? `OpenCode Go ${period}额度已用完。可切换到免费模型，或在 OpenCode Console 的 Go 页面开启额外用量（Extra Usage）。`
        : `You’ve reached your OpenCode Go ${period}usage limit. Switch to a free model or enable Extra Usage on the Go page in OpenCode Console.`
    }
    case 'provider.budget-limit':
      return zh
        ? '工作区额度已用完。额度重置前，工作区已暂停使用模型。'
        : 'Your workspace reached its usage limit. Model use is paused until the limit resets.'
    case 'provider.model-budget-limit':
      return zh
        ? '当前模型的支出已达上限。请切换其他模型。'
        : 'You’ve reached the spending limit for this model. Switch models to continue.'
    case 'provider.go-access':
      if (failure.status === 403 && failure.message === 'Your Go plan is paused')
        return zh
          ? 'OpenCode Go 套餐已暂停。请在 OpenCode Console 查看套餐状态。'
          : 'Your OpenCode Go plan is paused. Check your plan in OpenCode Console.'
      return
    case 'provider.quota':
      // Leave other provider details (including a possible reset time) to the common redactor.
      if (failure.message === 'Credits unavailable')
        return zh ? '模型服务的余额不可用，请检查账户余额。' : 'Credits are unavailable. Check your provider balance.'
      if (failure.message === 'You exceeded your current quota')
        return zh ? '模型服务的额度已用完，请检查账户用量。' : 'You’ve used your quota. Check usage with your provider.'
  }
}
