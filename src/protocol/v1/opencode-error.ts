import { quotaLimits, localizedFailure } from '../../contract/turn-failure.ts'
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
function goLimit(message: string) {
  const period = /^OpenCode Go (five-hour|5-hour|daily|weekly|monthly) usage limit reached\./i.exec(message)?.[1]
  switch (period?.toLowerCase()) {
    case 'five-hour':
    case '5-hour':
      return quotaLimits.goFive
    case 'daily':
      return quotaLimits.goDay
    case 'weekly':
      return quotaLimits.goWeek
    case 'monthly':
      return quotaLimits.goMonth
    default:
      return quotaLimits.go
  }
}

export function openCodeFailureHint(error: RequestError, zh: boolean): string | undefined {
  const failure = sessionFailure(error)
  if (!failure) return
  switch (failure.name) {
    case 'provider.chatgpt-limit':
      return localizedFailure(quotaLimits.chatGPT, zh)
    case 'provider.chatgpt-workspace-limit':
      return localizedFailure(quotaLimits.chatGPTWorkspace, zh)
    case 'provider.free-limit':
      return localizedFailure(quotaLimits.free, zh)
    case 'provider.go-limit':
      return localizedFailure(goLimit(failure.message), zh)
    case 'provider.budget-limit':
      return localizedFailure(quotaLimits.openBudget, zh)
    case 'provider.model-budget-limit':
      return localizedFailure(quotaLimits.openModel, zh)
    case 'provider.go-access':
      if (failure.status === 403 && failure.message === 'Your Go plan is paused')
        return zh
          ? 'OpenCode Go 套餐已暂停。请在 OpenCode Console 查看套餐状态。'
          : 'Your OpenCode Go plan is paused. Check your plan in OpenCode Console.'
      return
    case 'provider.quota':
      // Leave other provider details (including a possible reset time) to the common redactor.
      if (failure.message === 'Credits unavailable') return localizedFailure(quotaLimits.credits, zh)
      if (failure.message === 'You exceeded your current quota') return localizedFailure(quotaLimits.account, zh)
  }
}
