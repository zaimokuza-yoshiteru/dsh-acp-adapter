import { RequestError, type PromptResponse } from '@agentclientprotocol/sdk/unstable'
import { plainToolRecord } from '../../agents/mcp-tool.ts'

// CodeBuddy 2.161/2.185 classifyErrorAsRequestError. A numeric code alone
// is not enough: several agents reuse these codes with different meanings.
const categories = new Map<number, string[]>([
  [-32000, ['auth']],
  [-32001, ['network', 'empty_model_response']],
  [-32003, ['quota']],
  [-32004, ['model_service']],
  [-32005, ['context_overflow']],
  [-32603, ['internal', 'custom_model_auth', 'custom_model_config']],
])

// 2.185 CLI quota display defaults. Explicit scope takes precedence over the code.
const scopes = new Map<number, string>([
  [14012, 'member'],
  [14014, 'enterprise'],
  [14015, 'license'],
  [14022, 'department'],
  [14023, 'package'],
])
const subjects = new Set([...scopes.values(), 'department_wecom'])
const hardLimits = new Set([14001, 14013, 14018, 14019, ...scopes.keys()])

// Even an unknown quota subject may have its name interpolated into the
// message. Apply the same privacy boundary to direct and embedded failures.
export function hasQuotaScope(data: Record<string, unknown>): boolean {
  return (
    data.category === 'quota' && (data.quotaExceed != null || (typeof data.code === 'number' && scopes.has(data.code)))
  )
}

function quotaFacts(data: Record<string, unknown>) {
  const quota = plainToolRecord(data.quotaExceed)
  const subject = quota?.subject
  if (typeof subject !== 'string' || !subjects.has(subject)) return
  const start = quota?.cycleStart
  const end = quota?.cycleEnd
  return cycleDate(start) && cycleDate(end) && start <= end
    ? { subject, cycleStart: start, cycleEnd: end }
    : { subject }
}

export function classifyCodeBuddyError(
  error: RequestError,
):
  | 'resource-exhausted'
  | 'ACP_RATE_LIMITED'
  | 'ACP_CONTEXT_WINDOW_EXCEEDED'
  | 'ACP_UPSTREAM_ERROR'
  | 'custom-model-auth'
  | undefined {
  const data = plainToolRecord(error.data)
  if (!data) return
  const { category, code, statusCode } = data
  if (error.code === -32603 && category === 'custom_model_auth') return 'custom-model-auth'
  if (error.code === -32005 && category === 'context_overflow') return 'ACP_CONTEXT_WINDOW_EXCEEDED'
  if (
    (error.code === -32001 && (category === 'network' || category === 'empty_model_response')) ||
    (error.code === -32004 && category === 'model_service')
  )
    return 'ACP_UPSTREAM_ERROR'
  if (error.code !== -32003 || category !== 'quota') return
  // "Quota exceeded" is also the CLI wrapper for an overloaded service.
  if (typeof statusCode === 'number' && Number.isInteger(statusCode) && statusCode >= 500 && statusCode < 600)
    return 'ACP_UPSTREAM_ERROR'
  if (typeof code === 'number' && Number.isInteger(code)) {
    if (code === 14003 || (code >= 6000 && code <= 6008)) return 'ACP_RATE_LIMITED'
    if (hardLimits.has(code)) return 'resource-exhausted'
  }
  if (quotaFacts(data)) return 'resource-exhausted'
  // CodeBuddy also creates this envelope from text alone. Only consider the
  // beginning of the wrapped cause, never quoted tool output later in the line.
  const cause = /^Quota exceeded: ([^\r\n]{1,256})/i.exec(error.message)?.[1] ?? ''
  if (/^(?:(?:the )?(?:model|server|service) (?:is )?)?overloaded\b/i.test(cause)) return 'ACP_UPSTREAM_ERROR'
  if (/^(?:(?:no available|insufficient) credits?|credits? exhausted|quota exhausted)\b/i.test(cause))
    return 'resource-exhausted'
  if (statusCode === 429 || /^(?:too many requests\b|rate limit(?:ed)?\b|请求限流)/i.test(cause))
    return 'ACP_RATE_LIMITED'
  return 'resource-exhausted'
}

function cycleDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString().startsWith(value)
}

/** Describe only the scope and billing period. An end date is not a reset timestamp. */
export function codeBuddyFailureHint(error: RequestError, zh: boolean): string | undefined {
  const data = plainToolRecord(error.data)
  if (!data) return
  const kind = classifyCodeBuddyError(error)
  if (kind === 'custom-model-auth')
    return zh
      ? '自定义模型认证失败，请检查该模型的凭据。'
      : 'Custom model authentication failed. Check the model credentials.'
  if (error.code === -32603 && data.category === 'custom_model_config')
    return zh
      ? '自定义模型配置不可用，请检查模型的服务地址。'
      : 'The custom model configuration is invalid. Check its endpoint.'
  if (error.code === -32001 && data.category === 'network')
    return zh ? '网络请求失败，请检查网络连接。' : 'The network request failed. Check your connection.'
  if (error.code === -32001 && data.category === 'empty_model_response')
    return zh ? '模型服务没有返回内容，请稍后重试。' : 'The model service returned no output. Try again later.'
  const code = data.code
  if (kind === 'ACP_RATE_LIMITED') {
    if (code === 6003 || code === 6007)
      return zh ? '已达到每小时用量上限。' : 'The hourly usage limit has been reached.'
    if (code === 6004 || code === 6008) return zh ? '已达到每日用量上限。' : 'The daily usage limit has been reached.'
  }
  if (kind !== 'resource-exhausted') return
  const quota = quotaFacts(data)
  const scope = quota?.subject ?? (typeof code === 'number' ? scopes.get(code) : undefined)
  switch (scope) {
    case 'license':
      return zh
        ? '企业订阅已到期，请联系管理员续订。'
        : 'Your enterprise subscription expired. Contact your administrator.'
    case 'enterprise':
      return zh
        ? '企业账户暂不可用，请联系管理员。'
        : 'The enterprise account is unavailable. Contact your administrator.'
    case 'package':
      return zh
        ? '企业资源包不可用，请联系管理员。'
        : 'The enterprise resource package is unavailable. Contact your administrator.'
    case 'department_wecom':
      return zh
        ? '部门额度已用完，请联系企业微信管理员。'
        : 'The department quota is exhausted. Contact your WeCom administrator.'
    case 'member':
    case 'department': {
      const start = quota?.cycleStart
      const end = quota?.cycleEnd
      const period =
        start && end ? (zh ? `本周期为 ${start} 至 ${end}。` : `This period runs from ${start} to ${end}. `) : ''
      return zh
        ? (scope === 'member' ? '个人额度已用完。' : '部门共享额度已用完。') + period + '如需调整，请联系管理员。'
        : (scope === 'member' ? 'You’ve used your personal quota. ' : 'Your department has used its shared quota. ') +
            period +
            'Contact your administrator to adjust it.'
    }
  }
}

/** Only for a verified CodeBuddy connection. A refusal may carry a serialized
 * SDK RequestError. Do not interpret a policy decision or an arbitrary string. */
export function codeBuddyRefusalError(response: PromptResponse): RequestError | undefined {
  const meta = plainToolRecord(response._meta)
  const raw = meta?.['codebuddy.ai/errorMessage']
  if (
    response.stopReason !== 'refusal' ||
    !meta ||
    !Object.hasOwn(meta, 'codebuddy.ai/errorMessage') ||
    meta['codebuddy.ai/finishReason'] === 'content_filter' ||
    meta['codebuddy.ai/finishReason'] === 'refusal' ||
    Object.hasOwn(meta, 'codebuddy.ai/contentFilterNotice') ||
    Object.hasOwn(meta, 'codebuddy.ai/providerRefusal') ||
    Object.hasOwn(meta, 'codebuddy.ai/sensitiveInputDecision') ||
    typeof raw !== 'string' ||
    raw.length > 32_768
  )
    return
  let frame: Record<string, unknown> | undefined
  try {
    frame = plainToolRecord(JSON.parse(raw))
  } catch {
    return
  }
  if (!frame || Object.keys(frame).some((key) => key !== 'code' && key !== 'message' && key !== 'data')) return
  const { code, message } = frame
  const data = plainToolRecord(frame.data)
  if (
    typeof code !== 'number' ||
    typeof message !== 'string' ||
    message.length > 8192 ||
    !message.trim() ||
    typeof data?.category !== 'string' ||
    !categories.get(code)?.includes(data.category)
  )
    return
  // Pass only documented facts to the common diagnostic redactor, never the
  // provider's trace, response body, endpoint configuration, or organization.
  const facts: Record<string, unknown> = { category: data.category }
  for (const key of ['code', 'statusCode', 'retryAfterMs'] as const)
    if (typeof data[key] === 'number' && Number.isSafeInteger(data[key]) && data[key] > 0) facts[key] = data[key]
  if (data.category === 'internal' && typeof data.details === 'string' && data.details.length <= 8192)
    facts.details = data.details
  const quota = data.category === 'quota' && quotaFacts(data)
  if (quota) facts.quotaExceed = quota
  // The original quota text may include the customer's department name.
  if (hasQuotaScope(data)) return new RequestError(code, 'Quota exceeded', facts)
  if (code === -32603) return new RequestError(code, 'Internal error', facts)
  if (code === -32000) return new RequestError(code, 'Authentication required', facts)
  return new RequestError(code, message, facts)
}
