import type { RequestError } from '@agentclientprotocol/sdk/unstable'
import { publicAcpErrorMessage } from './errors.ts'

// These describe confirmed provider rejections. Keep the transport kind so
// the caller settles the failed turn without replaying or discarding it.
export const providerErrorCodes = [
  'ACP_RATE_LIMITED',
  'ACP_CONTEXT_WINDOW_EXCEEDED',
  'ACP_MODEL_UNAVAILABLE',
  'ACP_UPSTREAM_ERROR',
] as const
export type ProviderErrorCode = (typeof providerErrorCodes)[number]

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

function isServerError(status: unknown): boolean {
  return typeof status === 'number' && Number.isInteger(status) && status >= 500 && status < 600
}

// A false auth rejection after dispatch blocks the session for recovery.
// Only accept a direct failure, including the SDK's internal-error prefix.
const authRejection =
  /^\s*(?:internal (?:server )?error:\s*)?(?:failed to authenticate|authentication (?:is )?required|(?:agent )?requires authentication|oauth (?:session|token) expired)\b/i

/** Only documented or observed envelopes are authoritative. In particular,
 * -32003 alone can also mean overload, and cancellation is never a limit. */
export function classifyRequestError(
  error: RequestError,
  peer?: string,
): 'auth_required' | 'resource-exhausted' | ProviderErrorCode | undefined {
  const { code, message } = error
  if (code === -32800) return
  if (code === -32000 || authRejection.test(message)) return 'auth_required'
  const data = fields(error.data)
  if (code === -32011 && Object.hasOwn(data, 'errorKind') && data.errorKind === 'resource_exhausted')
    return 'resource-exhausted'
  // CodeBuddy also labels overloaded responses 'quota'. Prefer an explicit server failure.
  const statusCode = data.statusCode
  if (
    (code === -32003 && data.category === 'quota' && isServerError(statusCode)) ||
    (code === -32004 && data.category === 'model_service') ||
    (code === -32001 && (data.category === 'network' || data.category === 'empty_model_response'))
  )
    return 'ACP_UPSTREAM_ERROR'
  if (code === -32003) {
    // CodeBuddy 2.185 sends transient rate codes and hard plan limits in the same envelope.
    if (
      data.category === 'quota' &&
      (typeof data.code === 'number' ? [14003, 6001, 6002, 6005, 6006].includes(data.code) : statusCode === 429)
    )
      return 'ACP_RATE_LIMITED'
    if (peer === '@agentclientprotocol/codex-acp' || data.category === 'quota' || data.errorKind === 'rate_limit')
      return 'resource-exhausted'
  }
  if (code === -32005 && data.category === 'context_overflow') return 'ACP_CONTEXT_WINDOW_EXCEEDED'
  if (code === 429) return 'ACP_RATE_LIMITED'
  if (code !== -32603) return

  const info = data.codexErrorInfo
  const transport = fields(info)
  const cause =
    transport.httpConnectionFailed ??
    transport.responseStreamConnectionFailed ??
    transport.responseStreamDisconnected ??
    transport.responseTooManyFailedAttempts
  const status = data.httpStatusCode ?? statusCode ?? data.status ?? fields(cause).httpStatusCode
  if (
    status === 401 ||
    info === 'unauthorized' ||
    (typeof data.message === 'string' && authRejection.test(data.message))
  )
    return 'auth_required'
  if (
    info === 'usageLimitExceeded' ||
    info === 'apiKeySpendLimitExceeded' ||
    info === 'projectSpendLimitExceeded' ||
    info === 'organizationSpendLimitExceeded' ||
    data.code === 'insufficient_quota'
  )
    return 'resource-exhausted'
  if (info === 'contextWindowExceeded' || data.code === 'context_length_exceeded') return 'ACP_CONTEXT_WINDOW_EXCEEDED'
  if (data.code === 'model_not_found' || data.code === 'model_unavailable') return 'ACP_MODEL_UNAVAILABLE'
  if (
    status === 429 ||
    info === 'rateLimitExceeded' ||
    data.code === 'rate_limit_exceeded' ||
    data.errorKind === 'rate_limit'
  )
    return 'ACP_RATE_LIMITED'
  if (info === 'serverOverloaded' || info === 'internalServerError') return 'ACP_UPSTREAM_ERROR'
  if (isServerError(status)) return 'ACP_UPSTREAM_ERROR'
}

function retryHint(data: Record<string, unknown>, zh: boolean): string {
  const reset = data.resetsAt ?? fields(data.rateLimit).resetsAt
  const time =
    typeof reset === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(reset)
      ? Date.parse(reset)
      : typeof reset === 'number' && Number.isSafeInteger(reset)
        ? reset * 1000
        : NaN
  if (time > 0 && time < Date.UTC(2100, 0, 1)) {
    const date = new Date(time).toISOString().replace('T', ' ').slice(0, 19)
    return zh ? `重置时间为 ${date} UTC。` : `Resets at ${date} UTC.`
  }
  const ms = data.retryAfterMs
  if (typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms <= 86_400_000)
    return zh ? `请在 ${Math.ceil(ms / 1000)} 秒后重试。` : `Retry in ${Math.ceil(ms / 1000)} s.`
  return ''
}

// Never serialize error.data, tool inputs, stack traces, or streamed text.
// Redact before applying a length bound, including for top-level errors.
function diagnostic(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192) return ''
  // A quota notice can contain an account link and the only reset time.
  const line = value.replace(/^internal (?:server )?error:\s*/i, '').replace(/\bhttps?:\/\/[^\s<>()"']+/gi, '[URL]')
  // Drop compound headers, quoted assignments, command lines and response
  // bodies. A token-by-token replacement can leave a second credential visible.
  if (
    /(?:^|\s)--?[\w-]+(?:\s|=)|[{\[]\s*["'{]|-----BEGIN |<\/?[a-z][\w:-]*(?:\s|>)/i.test(line) ||
    /\b(?:cookie|authorization|key)\s*[:=]|\b(?:api\s+key\s+(?:provided|is)\s*:?|bearer|basic)\s+\S/i.test(line) ||
    /\b[\w-]*(?:token|key|secret|passw(?:or)?d|credential|cookie|authorization)[\w-]*["']?\s*[:=]\s*["']/i.test(line)
  )
    return ''
  const text =
    publicAcpErrorMessage(line)
      .trim()
      .split(/[\r\n\u0085\u2028\u2029]/, 1)[0] ?? ''
  return /^(?:internal (?:server )?error[.!]?|[\[{].*)$/i.test(text) ? '' : text
}

export function providerFailureHint(code: string, zh: boolean): string {
  switch (code) {
    case 'ACP_RESOURCE_EXHAUSTED':
      return zh ? 'Agent 的资源或配额已耗尽。' : 'The Agent reached a resource or usage limit.'
    case 'ACP_RATE_LIMITED':
      return zh ? '请求过于频繁。' : 'The Agent reached a rate limit.'
    case 'ACP_CONTEXT_WINDOW_EXCEEDED':
      return zh
        ? '超出模型上下文窗口，请缩短输入或开启新会话。'
        : 'The context window is full. Shorten the input or start a new chat.'
    case 'ACP_MODEL_UNAVAILABLE':
      return zh ? '当前模型不可用，请选择其他模型。' : 'This model is unavailable. Choose a different model.'
    case 'ACP_UPSTREAM_ERROR':
      return zh ? '模型服务暂时不可用。' : 'The model service is temporarily unavailable.'
    default:
      return ''
  }
}

export function requestFailureMessage(
  error: RequestError,
  code: string,
  zh: boolean,
  internalFallback?: () => string | undefined,
): string {
  const data = fields(error.data)
  const top = diagnostic(
    error.code === -32003 && data.category === 'quota' && code !== 'ACP_RESOURCE_EXHAUSTED'
      ? error.message.replace(/^Quota exceeded:\s*/i, '')
      : error.message,
  )
  // The SDK's optional top-level explanation may repeat the reason but
  // omit the reset time supplied separately by a structured provider.
  const details = [top]
  if (error.code === -32603 && (!top || (data.codexErrorInfo !== undefined && code !== 'ACP_PROTOCOL_ERROR'))) {
    details.push(diagnostic(data.message), diagnostic(data.additionalDetails))
    if (!top && data.category === 'internal') details.push(diagnostic(data.details))
  }
  const reason = [...new Set(details.filter(Boolean))].join(' ')
  const hint = providerFailureHint(code, zh)
  const retry =
    code === 'ACP_RESOURCE_EXHAUSTED' || code === 'ACP_RATE_LIMITED' || code === 'ACP_UPSTREAM_ERROR'
      ? retryHint(data, zh)
      : ''
  const detail = [hint, retry, reason].filter(Boolean).join(' ')
  // Only a generic internal failure can fall back to verified Host observations.
  const message = detail || (error.code === -32603 && code === 'ACP_PROTOCOL_ERROR' && internalFallback?.())
  if (message) return publicAcpErrorMessage(message)
  return zh ? 'Agent 无法完成本次请求。' : 'The Agent could not complete this request.'
}
