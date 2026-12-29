import type { PromptResponse, RequestError } from '@agentclientprotocol/sdk/unstable'
import { codexRetryClock } from '../../agents/codex.ts'
import {
  classifyCodeBuddyError,
  codeBuddyFailureHint,
  codeBuddyRefusalError,
  hasQuotaScope,
} from './codebuddy-error.ts'
import { ACP_ERROR_CODES, publicAcpErrorMessage } from './errors.ts'
import { classifyOpenCodeError, openCodeFailureHint } from './opencode-error.ts'
import type { AcpClientErrorDetails } from './types.ts'

const codexPeer = '@agentclientprotocol/codex-acp'
const claudePeer = '@agentclientprotocol/claude-agent-acp'

export function isDevinResourceError(value: unknown): boolean {
  const data = fields(value)
  const kinds = ['errorKind', 'cognition.ai/errorKind'].filter((key) => Object.hasOwn(data, key))
  return kinds.length > 0 && kinds.every((key) => data[key] === 'resource_exhausted')
}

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

function requestStatus(data: Record<string, unknown>) {
  const info = data.codexErrorInfo
  return data.httpStatusCode ?? data.statusCode ?? data.status ?? codexTransport(info).httpStatusCode
}

// Other Agents use text-only OAuth hints. Fork preflight needs protocol evidence.
export function hasStructuredAuthFailure(error: RequestError): boolean {
  if (error.code === -32000) return true
  const data = fields(error.data)
  return error.code === -32603 && (requestStatus(data) === 401 || data.codexErrorInfo === 'unauthorized')
}

function isServerError(status: unknown): boolean {
  return typeof status === 'number' && Number.isInteger(status) && status >= 500 && status < 600
}

function codexTransport(info: unknown) {
  const transport = fields(info)
  return fields(
    transport.httpConnectionFailed ??
      transport.responseStreamConnectionFailed ??
      transport.responseStreamDisconnected ??
      transport.responseTooManyFailedAttempts,
  )
}

// codex-acp 2.18 v1 returns a single tagged cause with a nullable HTTP
// status. This is the provider connection, not the client's ACP transport.
function codexConnectionFailed(info: unknown): boolean {
  const cause = codexTransport(info)
  return cause.httpStatusCode === null && Object.keys(cause).length === 1 && Object.keys(fields(info)).length === 1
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
  const data = fields(error.data)
  if (!peer || peer === 'codebuddy-code') {
    const buddy = classifyCodeBuddyError(error)
    // The custom model's credential is independent of the Agent login.
    if (buddy === 'custom-model-auth' || (code === -32603 && data.category === 'custom_model_config')) return
    if (buddy) return buddy
  }
  if (code === -32000 || authRejection.test(message)) return 'auth_required'
  if (code === -32011 && isDevinResourceError(data)) return 'resource-exhausted'
  // Some wrappers rename the peer but keep the explicit quota category.
  if (code === -32003 && data.category === 'quota') {
    if (isServerError(data.statusCode)) return 'ACP_UPSTREAM_ERROR'
    return data.statusCode === 429 ? 'ACP_RATE_LIMITED' : 'resource-exhausted'
  }
  if (code === -32003 && (peer === codexPeer || data.errorKind === 'rate_limit')) return 'resource-exhausted'
  if (peer === 'OpenCode') {
    const reason = classifyOpenCodeError(error)
    if (reason) return reason
  }
  if (code === 429) return 'ACP_RATE_LIMITED'
  if (code !== -32603) return

  if (peer === claudePeer) {
    if (data.errorKind === 'billing_error' || data.errorKind === 'account_on_hold') return 'resource-exhausted'
    if (data.errorKind === 'model_not_found') return 'ACP_MODEL_UNAVAILABLE'
    if (data.errorKind === 'overloaded' || data.errorKind === 'server_error' || data.errorKind === 'transport_lost')
      return 'ACP_UPSTREAM_ERROR'
    if (data.errorKind === 'rate_limit' && fields(data.rateLimit).status === 'rejected') return 'resource-exhausted'
  }
  const info = data.codexErrorInfo
  if (peer === codexPeer && info === 'modelNotFound') return 'ACP_MODEL_UNAVAILABLE'
  if (peer === codexPeer && info === 'sessionBudgetExceeded') return 'resource-exhausted'
  const status = requestStatus(data)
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
  if (peer === codexPeer && status == null && (info === 'flexUnavailable' || codexConnectionFailed(info)))
    return 'ACP_UPSTREAM_ERROR'
}

// Chat errors can outlive the session or be viewed on another machine.
// Use the host's offset at the reset instant, including daylight saving.
function resetTimestamp(value: unknown): string | undefined {
  const time =
    typeof value === 'string' &&
    /^\d{4}-\d\d-\d\dT(?:[01]\d|2[0-3]):\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)$/.test(value) &&
    new Date(value.slice(0, 10)).toJSON()?.startsWith(value.slice(0, 10))
      ? Date.parse(value)
      : typeof value === 'number' && Number.isSafeInteger(value)
        ? value * 1000
        : NaN
  if (!(time > 0 && time < Date.UTC(2100, 0, 1))) return
  const offset = -new Date(time).getTimezoneOffset()
  const local = new Date(time + offset * 60000).toISOString().replace('T', ' ').slice(0, 19)
  const zone = new Date(Math.abs(offset) * 60000).toISOString().slice(11, 16)
  return local + ' UTC' + (offset === 0 ? '' : (offset > 0 ? '+' : '-') + zone)
}

function retryHint(error: RequestError, zh: boolean, peer?: string): string {
  const data = fields(error.data)
  const limit = fields(data.rateLimit)
  // Claude can send a plan warning alongside a transient 429. Only a
  // rejected window can supply the retry clock for this request.
  const nested =
    (data.meterId == null || data.meterId === limit.rateLimitType) &&
    (peer !== claudePeer || limit.status === 'rejected')
  const date =
    (peer !== claudePeer || data.errorKind === 'rate_limit') &&
    resetTimestamp(data.resetsAt ?? (nested ? limit.resetsAt : undefined))
  if (date) return zh ? `重置时间为 ${date}。` : `Resets at ${date}.`
  // An OpenCode workspace budget does not reset on HTTP Retry-After.
  if (peer === 'OpenCode' && classifyOpenCodeError(error) === 'resource-exhausted') return ''
  const seconds =
    error.code === -32011 && isDevinResourceError(data) ? data['cognition.ai/retryAfterSeconds'] : undefined
  const ms =
    data.retryAfterMs ?? (typeof seconds === 'number' && Number.isSafeInteger(seconds) ? seconds * 1000 : undefined)
  if (typeof ms === 'number' && Number.isSafeInteger(ms) && ms > 0 && ms <= 86_400_000)
    return zh ? `请在 ${Math.ceil(ms / 1000)} 秒后重试。` : `Retry in ${Math.ceil(ms / 1000)} s.`
  return ''
}

// Inspect each field name once. Retain simple assignments for the shared
// redactor, but do not display a fragment of a header or compound value.
function unsafeAssignment(line: string): boolean {
  const labels =
    /(?<![\w-])(?=[\w-]*(?:token|key|secret|passw(?:or)?d|credential|cookie|authorization))[\w-]+["']?\s*([:=])\s*(\S*)/gi
  for (const [, separator, value] of line.matchAll(labels)) {
    if (separator === ':' || !value || /["'`\\{}[\]]|,\S/.test(value)) return true
  }
  return false
}

// Never serialize error.data, tool inputs, stack traces, or streamed text.
// Redact before applying a length bound, including for top-level errors.
function diagnostic(value: unknown): string {
  if (typeof value !== 'string' || value.length > 8192) return ''
  // A quota notice can contain an account link and the only reset time.
  const line = value
    .replace(/^\s*internal (?:server )?error:\s*/i, '')
    // The shared redactor treats "tokens:" as a credential label. Rephrase
    // only complete, known numeric counters. The rest still gets scanned.
    .replace(
      /^[ \t]*(input|output|total|remaining|cache[ _]?(?:read|write))[ _]?tokens[ \t]*:[ \t]*(0|[1-9]\d{0,14})(?=$|\.(?:[ \t]|$))/i,
      (_, kind: string, count: string) =>
        `${count} ${kind.toLowerCase().replace(/^cache[ _]?/, 'cache ')} token${count === '1' ? '' : 's'}`,
    )
    // Parentheses can be part of a URL query. Only restore the punctuation
    // used around a plan link in a Codex usage notice.
    .replace(/\bhttps?:\/\/\S+/gi, (url) => (url.endsWith('),') ? '[URL]),' : '[URL]'))
  // Drop compound headers, complex or incomplete assignments, command lines
  // and response bodies. A partial mask can leak a second credential or
  // treat the next diagnostic as the value of a dangling assignment.
  if (
    /(?:^|[\s"'])--?[\w-]+(?:\s|=|["'])|[{\[]\s*["'{]|-----BEGIN |<\/?[a-z][\w:-]*(?:\s|>)/i.test(line) ||
    /(?:\/(?:Users|home)\/|[A-Z]:[\\/]Users[\\/])/i.test(line) ||
    /\b(?:cookie|authorization|key)\s*[:=]|\b(?:api[ _-]?key|bearer|basic)\s+\S/i.test(line) ||
    unsafeAssignment(line)
  )
    return ''
  const text =
    publicAcpErrorMessage(line)
      .trim()
      .split(/[\r\n\u0085\u2028\u2029]/, 1)[0] ?? ''
  return /^(?:internal (?:server )?error[.!]?|[\[{].*)$/i.test(text) ? '' : text
}

// Keep independent provider fields separate through the final redaction.
// Otherwise an assignment like token=<redacted> absorbs the next word.
function joinDiagnostics(zh: boolean, ...lines: (string | false | undefined)[]): string {
  let text = ''
  for (const line of lines) {
    if (!line) continue
    if (text && (!zh || !/[。！？]$/.test(text))) text += ' '
    text += line
  }
  return text
}

export function signInFailureHint(error: RequestError, zh: boolean): string {
  const expired = [error.message, fields(error.data).message].some(
    (line) => typeof line === 'string' && /^(?:Internal error: )?OAuth (?:session|token) expired\b/i.test(line),
  )
  if (expired) return zh ? '登录已过期，请重新登录。' : 'Your session expired. Sign in again.'
  return zh
    ? '认证未通过。请检查 Agent 和模型服务的登录状态及访问权限。'
    : 'Authentication failed. Check sign-in and access for the Agent and model provider.'
}

export function codeBuddyRefusalFailure(response: PromptResponse, zh: boolean) {
  const error = codeBuddyRefusalError(response)
  if (!error) return
  const peer = 'codebuddy-code'
  const kind = classifyRequestError(error, peer)
  const code =
    kind === 'auth_required' || kind === 'resource-exhausted'
      ? ACP_ERROR_CODES[kind]
      : (kind ?? ACP_ERROR_CODES['protocol-error'])
  const reason =
    kind === 'auth_required' ? signInFailureHint(error, zh) : requestFailureMessage(error, code, zh, { peer })
  return {
    code,
    message: joinDiagnostics(
      zh,
      reason,
      zh ? '继续对话时，Agent 会跳过本轮内容。' : 'The Agent will skip this turn when you continue.',
    ),
  }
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

interface FailureOptions {
  peer?: string | undefined
  quotaWindow?: AcpClientErrorDetails['quotaWindow']
  streamRetryAt?: string | undefined
  approvalRetryAt?: () => string | undefined
  internalFallback?: () => string | undefined
}

// The v1 quota wrapper omits codexErrorInfo. Match complete CLI notices
// only when Codex has not already identified a specific meter.
function codexSpendLimit(message: string) {
  switch (message) {
    case 'Your API key has reached its spend limit.':
      return 'apiKeySpendLimitExceeded'
    case 'Your API project has reached its spend limit.':
      return 'projectSpendLimitExceeded'
    case 'Your API organization has reached its spend limit.':
    case 'The organization spending limit has been reached.':
      return 'organizationSpendLimitExceeded'
    case 'Your workspace is out of credits. Add credits to continue.':
    case 'Your workspace is out of credits. Ask your workspace owner to refill in order to continue.':
      return 'workspaceCredits'
    case 'You hit your spend cap set in your workspace. Increase your spend cap to continue.':
    case 'You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.':
      return 'workspaceCap'
  }
}

// A private pool name can appear in any field, even on an HTTP 429.
// Keep only the validated retry instruction before selecting a failure hint.
const namedCodexLimit = /You['’]ve hit your usage limit for\s/i
function publicLimitDetail(line: string): string {
  if (!namedCodexLimit.test(line)) return line
  const suffix =
    /^You['’]ve hit your usage limit for [^\r\n]{1,128}\. Switch to another model now, or (try again at .{4,49})$/i.exec(
      line.replace(/^(?:Quota exceeded:|Usage limit reached\.)\s*/i, ''),
    )?.[1]
  return suffix && codexRetryClock(suffix) ? suffix : ''
}

function codexRetryHint(lines: string[], zh: boolean, fallback?: string) {
  const clocks = [...new Set(lines.flatMap((line) => codexRetryClock(line) ?? []))]
  const clock = clocks.length === 1 ? clocks[0] : clocks.length === 0 ? fallback : undefined
  return clock && (zh ? `请在 ${clock} 重试。` : `Try again at ${clock}.`)
}

function codexQuotaMessage(
  error: RequestError,
  details: string[],
  named: boolean,
  retry: string,
  zh: boolean,
  options: FailureOptions,
) {
  const data = fields(error.data)
  const nativeQuota = error.code === -32003
  const usage = /^(?:You['’]ve hit your usage limit|Usage limit reached)\.(?: |$)/i
  const spend = nativeQuota && data.poolId == null && data.codexErrorInfo == null && codexSpendLimit(error.message)
  const extra = spend ? [] : [...new Set(details.map((line) => line.replace(usage, '')).filter(Boolean))]
  const format = (hint: string) => joinDiagnostics(zh, hint, retry, ...extra)
  switch (spend || data.codexErrorInfo) {
    case 'workspaceCredits':
      return format(
        zh
          ? '工作区余额已用完。请工作区所有者补充余额。'
          : 'The workspace is out of credits. A workspace owner can add credits.',
      )
    case 'workspaceCap':
      return format(
        zh
          ? '已达到工作区设置的支出上限。请联系工作区所有者。'
          : 'You reached the workspace spending cap. Contact a workspace owner.',
      )
    case 'sessionBudgetExceeded':
      return format(
        zh ? '本次会话的预算已用完。请检查会话预算。' : 'This session ran out of budget. Check its spending limit.',
      )
    case 'organizationSpendLimitExceeded':
      return format(
        zh
          ? '组织的支出已达上限。请联系管理员。'
          : 'Your organization reached its spending limit. Contact your administrator.',
      )
    case 'projectSpendLimitExceeded':
      return format(
        zh
          ? '项目的支出已达上限。请联系项目管理员。'
          : 'Your project reached its spending limit. Contact your project administrator.',
      )
    case 'apiKeySpendLimitExceeded':
      return format(
        zh
          ? 'API 密钥的支出已达上限。请检查该密钥的预算。'
          : 'The API key reached its spending limit. Check its budget.',
      )
  }
  if (nativeQuota && data.poolId === 'credits') {
    if (data.meterId === 'spend_cap')
      return format(
        zh
          ? 'Codex 支出已达上限。请检查用量和支出设置。'
          : 'Codex reached its spending cap. Check your usage and spending settings.',
      )
    if (data.meterId === 'balance')
      return format(
        zh ? 'Codex 余额不足，请检查账户余额。' : 'You have insufficient Codex credits. Check your balance.',
      )
  }
  if (data.codexErrorInfo !== 'usageLimitExceeded' && data.code !== 'insufficient_quota') {
    if (!nativeQuota) return
    if (!named && typeof data.poolId !== 'string' && !details.some((line) => usage.test(line)))
      return format(
        zh
          ? 'Codex 已达到用量或支出上限。请在 Codex 中查看账户用量。'
          : 'Codex reached a usage or spending limit. Check your usage in Codex.',
      )
  }
  const fallback =
    !nativeQuota &&
    data.codexErrorInfo === 'usageLimitExceeded' &&
    !named &&
    !extra.some((line) => /\d|try again|reset/i.test(line))
      ? options.streamRetryAt
      : undefined
  const when = codexRetryHint(extra, zh, fallback)
  // A reviewer may use a different allowance. Attribute its clock explicitly
  // and never substitute it for a model reset or a more specific limit.
  const review =
    !retry &&
    !when &&
    !named &&
    !extra.length &&
    data.poolId == null &&
    (data.codexErrorInfo === 'usageLimitExceeded' || (nativeQuota && details.some((line) => usage.test(line)))) &&
    options.approvalRetryAt?.()
  const reviewAdvice =
    review && (zh ? `自动审批提示可在 ${review} 重试。` : `Auto-review suggests trying again at ${review}.`)
  const window = nativeQuota && options.quotaWindow
  const scoped = named || (nativeQuota && typeof data.poolId === 'string' && data.poolId !== 'codex')
  const period = window === 'PT5H' ? (zh ? '5 小时' : '5-hour ') : window === 'P7D' ? (zh ? '本周' : 'weekly ') : ''
  const hint = zh
    ? `${scoped ? '本次请求适用的' : 'Codex '}${period}额度已用完。`
    : scoped
      ? `This request reached its ${period}usage limit.`
      : `You’ve reached your ${period}Codex usage limit.`
  const more = extra.filter((line) => !codexRetryClock(line))
  const next =
    retry ||
    when ||
    reviewAdvice ||
    (!more.length &&
      (zh ? '请在「套餐与额度」或 Codex 中查看用量。' : 'Check your usage in Plan and quota or in Codex.'))
  const admin =
    extra.some((line) => /^To get more access now, send a request to your admin or /i.test(line)) &&
    (zh ? '如需提前恢复，请联系管理员。' : 'For earlier access, contact your administrator.')
  const switchModel = named && (zh ? '可切换模型。' : 'You can switch models.')
  return joinDiagnostics(zh, hint, switchModel, next, admin, ...more)
}

// The v1 placeholder "Codex turn failed." can accompany a specific cause.
// Explain that cause before considering earlier automatic review failures.
function codexFailureHint(info: unknown, code: string, zh: boolean) {
  if (code === 'ACP_UPSTREAM_ERROR') {
    if (info === 'flexUnavailable')
      return zh
        ? 'Codex Flex 服务暂不可用。请稍后重试或切换服务层级。'
        : 'Codex Flex is unavailable. Try again later or switch service tiers.'
    if (codexConnectionFailed(info))
      return zh
        ? 'Codex 与模型服务的连接失败或中断。重试前请核对本轮已完成的操作。'
        : 'Codex could not establish or maintain a connection to the model service. Check completed actions before retrying.'
  }
  if (code !== 'ACP_PROTOCOL_ERROR') return
  switch (info) {
    case 'cyberPolicy':
    case 'misalignmentPolicyViolation':
      return zh ? '模型服务的安全策略拒绝了本次请求。' : 'The model service’s safety policy blocked this request.'
    case 'badRequest':
      return zh
        ? 'Codex 请求无效。请检查输入和模型设置。'
        : 'The Codex request was invalid. Check the input and model settings.'
    case 'sandboxError':
      return zh
        ? 'Codex 沙箱执行失败。请检查执行环境和权限。'
        : 'The Codex sandbox failed. Check the execution environment and permissions.'
    case 'threadRollbackFailed':
      return zh
        ? 'Codex 未能回退会话。请先核对会话内容。'
        : 'Codex could not roll back the session. Check the conversation before continuing.'
  }
}

function claudeFailureHint(data: Record<string, unknown>, code: string, zh: boolean) {
  if (code === 'ACP_PROTOCOL_ERROR') {
    if (data.errorKind === 'oauth_org_not_allowed')
      return zh
        ? '当前组织不允许使用此 Claude 登录。请核对组织或联系管理员。'
        : 'This Claude sign-in is not allowed for the organization. Check the organization or contact your administrator.'
    if (data.errorKind === 'invalid_request')
      return zh
        ? 'Claude 请求无效。请检查输入和模型设置。'
        : 'The Claude request was invalid. Check the input and model settings.'
    if (data.errorKind === 'max_output_tokens')
      return zh
        ? 'Claude 已达到单次输出长度上限。请分段生成内容。'
        : 'Claude reached its output limit. Ask for the response in smaller parts.'
    if (data.errorKind === 'verification_required')
      return zh ? '需要验证组织信息，请联系管理员。' : 'Ask your administrator to verify the organization.'
    if (data.errorKind === 'cloud_credential_error')
      return zh ? '请检查或刷新云服务凭据。' : 'Check or refresh your cloud provider credentials.'
    if (data.errorKind === 'authentication_failed')
      return zh
        ? '请检查 Claude 登录状态和模型服务的访问权限。'
        : 'Check Claude sign-in and access to the model provider.'
  }
  if (code !== 'ACP_RESOURCE_EXHAUSTED') return
  if (data.errorKind === 'billing_error')
    return zh ? 'Claude 计费异常，请检查账户余额和账单。' : 'Check your Claude balance and billing settings.'
  if (data.errorKind === 'account_on_hold')
    return zh
      ? 'Claude 账户已暂停使用，请检查账户状态或联系管理员。'
      : 'Your Claude account is on hold. Check your account or contact your administrator.'
  if (data.errorKind !== 'rate_limit') return
  const meter = data.meterId ?? fields(data.rateLimit).rateLimitType
  // The same seven_day meter is used by the plan and by individual models.
  // Only expose known model names. Pool IDs can include private labels.
  const weekly = meter === 'seven_day' ? data.poolId : meter
  if (weekly === 'seven_day_opus' || weekly === 'seven_day_sonnet') {
    const model = weekly === 'seven_day_opus' ? 'Opus' : 'Sonnet'
    return zh ? `Claude ${model} 本周额度已用完。` : `You’ve reached your weekly Claude ${model} usage limit.`
  }
  switch (meter) {
    case 'five_hour':
      return zh ? 'Claude 5 小时额度已用完。' : 'You’ve reached your 5-hour Claude usage limit.'
    case 'seven_day':
      if (data.poolId && data.poolId !== 'plan')
        return zh ? '本次请求适用的每周额度已用完。' : 'This request reached its weekly usage limit.'
      return zh ? 'Claude 本周额度已用完。' : 'You’ve reached your weekly Claude usage limit.'
    case 'seven_day_overage_included':
      return zh
        ? 'Claude 本周额度（含额外用量）已用完。'
        : 'You’ve reached your weekly Claude limit, including extra usage.'
    case 'overage':
    case 'monthly_cap':
      return zh
        ? 'Claude 额外用量的月度支出已达上限。'
        : 'You’ve reached your monthly spending limit for extra Claude usage.'
    default:
      return zh ? 'Claude 额度已用完。' : 'You’ve reached your Claude usage limit.'
  }
}

export function requestFailureMessage(
  error: RequestError,
  code: string,
  zh: boolean,
  options: FailureOptions = {},
): string {
  const data = fields(error.data)
  const codex = options.peer === codexPeer
  const buddy = !options.peer || options.peer === 'codebuddy-code'
  const exhausted = code === 'ACP_RESOURCE_EXHAUSTED'
  const retry =
    exhausted || code === 'ACP_RATE_LIMITED' || code === 'ACP_UPSTREAM_ERROR' ? retryHint(error, zh, options.peer) : ''
  const codexHint = codex && error.code === -32603 && codexFailureHint(data.codexErrorInfo, code, zh)
  const specific =
    options.peer === 'OpenCode' ? openCodeFailureHint(error, zh) : buddy ? codeBuddyFailureHint(error, zh) : undefined
  if (specific) return joinDiagnostics(zh, specific, retry)
  const claude =
    options.peer === claudePeer && (error.code === -32603 || error.code === -32003)
      ? claudeFailureHint(data, code, zh)
      : undefined
  const explanation = (value: unknown) => {
    const line = diagnostic(value)
    if (codex && line === 'Codex turn failed.') return ''
    if (
      codex &&
      data.codexErrorInfo === 'tooManyDenials' &&
      /^Too many (?:denials|actions were denied)\.?$/i.test(line)
    )
      return ''
    if (
      error.code === -32003 &&
      data.category === 'quota' &&
      (hasQuotaScope(data) ||
        /\b(?:department|organization|workspace|company|enterprise|team)\b|部门|组织|企业|团队/i.test(line))
    )
      return ''
    if (code === 'ACP_RATE_LIMITED' && /^too many requests\.?$/i.test(line)) return ''
    if (code === 'ACP_UPSTREAM_ERROR' && /^(?:overloaded|service unavailable|the provider is busy)\.?$/i.test(line))
      return ''
    if (code === 'ACP_MODEL_UNAVAILABLE' && line === 'Unknown model') return ''
    if (code === 'ACP_CONTEXT_WINDOW_EXCEEDED' && /^(?:Context overflow|Context length exceeded)\.?$/i.test(line))
      return ''
    if (exhausted && /^Quota (?:exceeded|exhausted)\.?$/i.test(line)) return ''
    if (!codex && exhausted && data.code === 'insufficient_quota' && line === 'Usage limit reached.') return ''
    if (!codex && exhausted && data.code === 'insufficient_quota' && zh && codexRetryClock(line))
      return `请在 ${codexRetryClock(line)} 重试。`
    return line
  }
  const top = explanation(
    buddy && classifyCodeBuddyError(error)
      ? error.message.replace(/^(?:Quota exceeded|Network error|Context overflow|Model service error)(?::\s*|$)/i, '')
      : error.message,
  )
  const details = [top]
  if (error.code === -32603 && (!top || code !== 'ACP_PROTOCOL_ERROR')) {
    details.push(explanation(data.message), explanation(data.additionalDetails))
    if (buddy && !top && data.category === 'internal') details.push(explanation(data.details))
  }
  const named = details.some((line) => namedCodexLimit.test(line))
  const lines = [...new Set(details.map(publicLimitDetail).filter(Boolean))]
  if (named && code === 'ACP_RATE_LIMITED') {
    const next = retry || codexRetryHint(lines, zh) || (zh ? '请稍后重试。' : 'Try again later.')
    return joinDiagnostics(zh, providerFailureHint(code, zh), next)
  }
  const quota =
    exhausted &&
    ((codex && error.code === -32003) ||
      (error.code === -32603 && (codex || (!options.peer && data.codexErrorInfo !== undefined)))) &&
    codexQuotaMessage(error, lines, named, retry, zh, options)
  let hint = codexHint || providerFailureHint(code, zh)
  if (codex && code === 'ACP_PROTOCOL_ERROR' && error.code === -32603 && data.codexErrorInfo === 'tooManyDenials') {
    const approval = !lines.length && options.internalFallback?.()
    if (approval) return approval
    hint = zh
      ? '多项操作未获批准，Codex 已停止本轮任务。请展开失败步骤查看原因。'
      : 'Codex stopped after several actions were denied. Expand the failed steps to see why.'
  } else if (claude) hint = claude
  else if (exhausted && (data.code === 'insufficient_quota' || error.code === -32011))
    hint = zh ? '可用额度已用完。' : 'You’ve reached your usage limit.'
  if (!retry && !lines.length) {
    if (!codexHint && (code === 'ACP_RATE_LIMITED' || code === 'ACP_UPSTREAM_ERROR'))
      hint += zh ? '请稍后重试。' : ' Try again later.'
    if (exhausted && (!claude || data.errorKind === 'rate_limit'))
      hint = joinDiagnostics(zh, hint, zh ? '请查看账户用量。' : 'Check your account usage.')
  }
  const detail = quota || joinDiagnostics(zh, hint, retry, ...lines)
  // Only a generic internal failure can fall back to verified Host observations.
  const generic = data.codexErrorInfo == null || data.codexErrorInfo === 'other'
  const message =
    detail || (generic && error.code === -32603 && code === 'ACP_PROTOCOL_ERROR' && options.internalFallback?.())
  if (message) return publicAcpErrorMessage(message)
  return zh ? 'Agent 无法完成本次请求。' : 'The Agent could not complete this request.'
}
