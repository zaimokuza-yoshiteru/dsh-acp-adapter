import { RequestError } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { codexGuardianDenial, codexUsageRetryClock } from '../../../src/agents/codex.ts'
import {
  classifyRequestError,
  codeBuddyRefusalFailure,
  requestFailureMessage,
} from '../../../src/protocol/v1/request-error.ts'

function resetInstant(message: string) {
  const match = /(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) UTC([+-]\d\d:\d\d)?/.exec(message)
  if (!match) throw new Error('No zoned reset provided')
  return new Date(match[1] + 'T' + match[2] + (match[3] ?? 'Z')).toISOString()
}

describe('structured ACP provider failures', () => {
  it.each([
    [{ codexErrorInfo: 'usageLimitExceeded' }, 'resource-exhausted'],
    [{ codexErrorInfo: 'organizationSpendLimitExceeded' }, 'resource-exhausted'],
    [{ codexErrorInfo: 'rateLimitExceeded' }, 'ACP_RATE_LIMITED'],
    [{ codexErrorInfo: { responseStreamDisconnected: { httpStatusCode: 429 } } }, 'ACP_RATE_LIMITED'],
    [{ httpStatusCode: 429 }, 'ACP_RATE_LIMITED'],
    [{ code: 'model_not_found' }, 'ACP_MODEL_UNAVAILABLE'],
    [{ codexErrorInfo: 'contextWindowExceeded' }, 'ACP_CONTEXT_WINDOW_EXCEEDED'],
    [{ status: 503 }, 'ACP_UPSTREAM_ERROR'],
    [{ message: 'OAuth session expired' }, 'auth_required'],
    [{ httpStatusCode: 401 }, 'auth_required'],
    [{ status: 403, message: 'Access denied' }, undefined],
    [{ message: 'Tool printed: OAuth session expired' }, undefined],
    [{ message: 'quota exceeded', input: { status: 429 } }, undefined],
    [{ errorKind: 'resource_exhausted' }, undefined],
  ] as const)('classifies only known internal error shapes %j', (data, expected) => {
    expect(classifyRequestError(RequestError.internalError(data))).toBe(expected)
  })

  it('requires an explicit authentication failure rather than quoted tool output', () => {
    expect(classifyRequestError(RequestError.internalError({}, 'Failed to authenticate'))).toBe('auth_required')
    expect(classifyRequestError(RequestError.internalError({}, 'Tool printed: OAuth session expired'))).toBeUndefined()
    expect(classifyRequestError(RequestError.internalError({ status: 503 }, 'Tool requires authentication'))).toBe(
      'ACP_UPSTREAM_ERROR',
    )
  })

  it('disambiguates the same vendor code and leaves cancellation alone', () => {
    expect(classifyRequestError(new RequestError(-32003, 'Busy', { category: 'quota', statusCode: 503 }))).toBe(
      'ACP_UPSTREAM_ERROR',
    )
    const failure = new RequestError(-32003, 'Limit')
    expect(classifyRequestError(failure)).toBeUndefined()
    expect(classifyRequestError(failure, '@agentclientprotocol/codex-acp')).toBe('resource-exhausted')
    expect(classifyRequestError(new RequestError(-32003, 'Limit', { category: 'quota' }))).toBe('resource-exhausted')
    const rate = new RequestError(-32003, 'Quota exceeded: wait a minute', { category: 'quota', code: 6006 })
    expect(classifyRequestError(rate)).toBe('ACP_RATE_LIMITED')
    expect(requestFailureMessage(rate, 'ACP_RATE_LIMITED', false)).toBe('The Agent reached a rate limit. wait a minute')
    expect(
      classifyRequestError(new RequestError(-32003, 'Out', { category: 'quota', statusCode: 429, code: 14012 })),
    ).toBe('resource-exhausted')
    expect(classifyRequestError(new RequestError(-32005, 'Overflow', { category: 'context_overflow' }))).toBe(
      'ACP_CONTEXT_WINDOW_EXCEEDED',
    )
    expect(classifyRequestError(RequestError.requestCancelled({ status: 429 }))).toBeUndefined()
  })

  it('preserves Claude reset and provider retry hints without reflecting arbitrary payloads', () => {
    const quota = new RequestError(-32003, 'Quota exceeded', {
      errorKind: 'rate_limit',
      resetsAt: '2030-01-01T00:00:00.000Z',
    })
    expect(classifyRequestError(quota)).toBe('resource-exhausted')
    expect(resetInstant(requestFailureMessage(quota, 'ACP_RESOURCE_EXHAUSTED', true))).toBe('2030-01-01T00:00:00.000Z')
    const rate = RequestError.internalError({
      retryAfterMs: 1001,
      resetsAt: 'private',
      message: 'Try later',
      details: 'private',
    })
    expect(requestFailureMessage(rate, 'ACP_RATE_LIMITED', false)).toBe(
      'The Agent reached a rate limit. Retry in 2 s. Try later',
    )
  })

  it('keeps the reset time when Codex also supplies an SDK error description', () => {
    const data = {
      codexErrorInfo: 'usageLimitExceeded',
      message: 'Usage limit reached.',
      additionalDetails: 'Try again at 18:42.',
    }
    const failure = RequestError.internalError(data, data.message)
    expect(requestFailureMessage(failure, 'ACP_RESOURCE_EXHAUSTED', false)).toBe(
      'You’ve reached your Codex usage limit. Try again at 18:42.',
    )
    expect(requestFailureMessage(failure, 'ACP_RESOURCE_EXHAUSTED', true)).toBe('Codex 额度已用完。请在 18:42 重试。')
    const unrelated = RequestError.internalError({ message: 'private' }, 'Busy')
    expect(requestFailureMessage(unrelated, 'ACP_PROTOCOL_ERROR', false)).toBe('Busy')
  })

  it('distinguishes spending caps and retains a reset time without confusing another provider with Codex', () => {
    const usage = RequestError.internalError({
      codexErrorInfo: 'usageLimitExceeded',
      resetsAt: '2030-01-01T00:00:00Z',
      message: "You've hit your usage limit. Try again at 18:42.",
    })
    const text = requestFailureMessage(usage, 'ACP_RESOURCE_EXHAUSTED', true)
    expect(text).toMatch(/^Codex 额度已用完。重置时间为 /)
    expect(resetInstant(text)).toBe('2030-01-01T00:00:00.000Z')
    expect(text).not.toContain('18:42')
    const budget = RequestError.internalError({ codexErrorInfo: 'organizationSpendLimitExceeded' })
    expect(requestFailureMessage(budget, 'ACP_RESOURCE_EXHAUSTED', true)).toBe('组织的支出已达上限。请联系管理员。')
    const busy = new RequestError(-32003, 'Limit reached')
    expect(requestFailureMessage(busy, 'ACP_RESOURCE_EXHAUSTED', true)).not.toContain('Codex')
    expect(requestFailureMessage(usage, 'ACP_RESOURCE_EXHAUSTED', true, { peer: 'other' })).not.toContain('Codex')
    const peer = '@agentclientprotocol/codex-acp'
    expect(requestFailureMessage(busy, 'ACP_RESOURCE_EXHAUSTED', true, { peer })).toContain('用量或支出上限')
    const placeholder = RequestError.internalError({ additionalDetails: 'The model is offline.' }, 'Codex turn failed.')
    expect(requestFailureMessage(placeholder, 'ACP_PROTOCOL_ERROR', false, { peer })).toBe('The model is offline.')
  })

  it('reads current Codex same-day clocks from complete notices without returning links or reviewer text', () => {
    const peer = '@agentclientprotocol/codex-acp'
    const review = (text: string) => {
      const ids = { threadId: 'a', turnId: 'b', reviewId: 'c' }
      return codexGuardianDenial('a', {
        kind: 'think',
        callId: 'guardian_assessment:c',
        rawInput: { ...ids, review: { status: 'inProgress' } },
        rawOutput: { ...ids, review: { status: 'denied', rationale: 'Automatic approval review failed: ' + text } },
      })
    }
    const prefix = 'You’ve hit your usage limit. '
    for (const suffix of [
      'Try again at 3:09 PM.',
      'To get more access now, send a request to your admin or try again at 3:09 PM.',
      'Visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:09 PM.',
      'Upgrade to Pro (https://chatgpt.com/explore/pro), visit https://chatgpt.com/settings/usage to purchase more credits or try again at 3:09 PM.',
      'Upgrade to Plus to continue using Codex (https://chatgpt.com/explore/plus), or try again at 3:09 PM.',
    ]) {
      const notice = prefix + suffix
      expect(review(notice)).toEqual({ turnId: 'b', limit: true, retryAt: '3:09 PM' })
      expect(codexUsageRetryClock(notice + '\n\n')).toBe('3:09 PM')
      const message = requestFailureMessage(new RequestError(-32003, notice), 'ACP_RESOURCE_EXHAUSTED', true, { peer })
      expect(message).toContain('Codex 额度已用完。请在 3:09 PM 重试。')
      expect(message).not.toMatch(/Upgrade|URL|credits|usage limit/)
    }
    for (const suffix of [
      'Try again at 23:09 PM.',
      'Try again at 3:09 PM. private',
      'Visit https://example.org/settings/usage to purchase more credits or try again at 3:09 PM.',
    ]) {
      expect(review(prefix + suffix)?.retryAt).toBeUndefined()
      expect(codexUsageRetryClock(prefix + suffix)).toBeUndefined()
    }
    expect(review('Quoted: ' + prefix + 'Try again at 3:09 PM.')?.limit).toBe(false)
  })

  it('keeps Codex spend caps, shared funds and named limits separate without publishing a private label', () => {
    const peer = '@agentclientprotocol/codex-acp'
    const show = (text: string) =>
      requestFailureMessage(new RequestError(-32003, text), 'ACP_RESOURCE_EXHAUSTED', true, { peer })
    expect(show('Your API key has reached its spend limit.')).toContain('API 密钥的支出')
    expect(show('Your API organization has reached its spend limit.')).toContain('组织的支出')
    expect(show('Your API project has reached its spend limit.')).toContain('项目的支出')
    expect(
      show('Your workspace is out of credits. Ask your workspace owner to refill in order to continue.'),
    ).toContain('工作区余额')
    expect(
      show(
        'You hit your spend cap set by the owner of your workspace. Ask an owner to increase your spend cap to continue.',
      ),
    ).toContain('工作区设置的支出上限')
    const named = show(
      'You’ve hit your usage limit for private-pool. Switch to another model now, or try again at 3:09 PM.',
    )
    expect(named).toContain('切换模型')
    expect(named).toContain('3:09 PM')
    expect(named).not.toContain('private-pool')
  })

  it('keeps a named Codex limit private in both native and internal errors, including sibling details', () => {
    const peer = '@agentclientprotocol/codex-acp'
    const named = "You've hit your usage limit for private-pool. Switch to another model now, or try again at 3:09 PM."
    for (const error of [
      new RequestError(-32003, ' ' + named),
      new RequestError(-32003, ' Internal error: ' + named),
      new RequestError(-32003, 'Quota exceeded: ' + named),
      new RequestError(-32003, 'Usage limit reached. ' + named),
      RequestError.internalError({ codexErrorInfo: 'usageLimitExceeded', message: named }),
      RequestError.internalError({ codexErrorInfo: 'usageLimitExceeded', additionalDetails: named }),
      RequestError.internalError({
        codexErrorInfo: 'usageLimitExceeded',
        message: "You've hit your usage limit for private-pool.",
        additionalDetails: 'Try again at 3:09 PM.',
      }),
    ]) {
      for (const zh of [true, false]) {
        const message = requestFailureMessage(error, 'ACP_RESOURCE_EXHAUSTED', zh, { peer })
        expect(message).not.toContain('private-pool')
        expect(message).toContain('3:09 PM')
      }
    }
  })

  it('keeps Codex rate limits distinct from quota failures and exposes only a validated retry time', () => {
    const peer = '@agentclientprotocol/codex-acp'
    const prefix = 'You’ve hit your usage limit for private-pool.'
    const named = prefix + ' Switch to another model now, or try again at 3:09 PM.'
    for (const error of [
      new RequestError(429, named),
      RequestError.internalError({ codexErrorInfo: 'rateLimitExceeded', message: named }),
      RequestError.internalError({ httpStatusCode: 429, additionalDetails: named }),
      RequestError.internalError({ status: 429, message: prefix, additionalDetails: 'Try again at 3:09 PM.' }),
    ]) {
      expect(classifyRequestError(error, peer)).toBe('ACP_RATE_LIMITED')
      expect(requestFailureMessage(error, 'ACP_RATE_LIMITED', true, { peer })).toBe('请求过于频繁。请在 3:09 PM 重试。')
      expect(requestFailureMessage(error, 'ACP_RATE_LIMITED', false, { peer })).toBe(
        'The Agent reached a rate limit. Try again at 3:09 PM.',
      )
    }
    for (const zh of [true, false]) {
      for (const unclear of [
        new RequestError(429, named + ' private-note'),
        RequestError.internalError({ status: 429, message: named, additionalDetails: 'Try again at 18:42.' }),
      ]) {
        expect(requestFailureMessage(unclear, 'ACP_RATE_LIMITED', zh, { peer })).toBe(
          zh ? '请求过于频繁。请稍后重试。' : 'The Agent reached a rate limit. Try again later.',
        )
      }
      const delayed = RequestError.internalError({ status: 429, retryAfterMs: 30000, message: named })
      expect(requestFailureMessage(delayed, 'ACP_RATE_LIMITED', zh, { peer })).toBe(
        zh ? '请求过于频繁。请在 30 秒后重试。' : 'The Agent reached a rate limit. Retry in 30 s.',
      )
    }
  })

  it('uses a confirmed Codex window, never a slot name, for the affected limit', () => {
    const peer = '@agentclientprotocol/codex-acp'
    const error = new RequestError(-32003, 'Quota exceeded', {
      poolId: 'codex',
      meterId: 'primary',
      resetsAt: '2030-01-07T03:15:00+01:00',
    })
    const render = (quotaWindow?: 'PT5H' | 'P7D') =>
      requestFailureMessage(error, 'ACP_RESOURCE_EXHAUSTED', true, { peer, quotaWindow })
    expect(render('PT5H')).toContain('5 小时')
    expect(render('P7D')).toContain('本周')
    expect(resetInstant(render('P7D'))).toBe('2030-01-07T02:15:00.000Z')
    expect(render()).not.toMatch(/5 小时|本周|Quota/)
    const specific = new RequestError(-32003, "You've hit your usage limit.", {
      poolId: 'private-model',
      meterId: 'secondary',
    })
    expect(requestFailureMessage(specific, 'ACP_RESOURCE_EXHAUSTED', true, { peer, quotaWindow: 'P7D' })).toMatch(
      /^本次请求适用的本周额度已用完。/,
    )
    expect(
      requestFailureMessage(specific, 'ACP_RESOURCE_EXHAUSTED', false, { peer, quotaWindow: 'PT5H' }),
    ).not.toContain('private-model')
    const cap = new RequestError(-32003, 'Quota exceeded', { poolId: 'credits', meterId: 'spend_cap' })
    expect(requestFailureMessage(cap, 'ACP_RESOURCE_EXHAUSTED', true, { peer })).toContain('支出已达上限')
    for (const [info, kind] of [
      ['modelNotFound', 'ACP_MODEL_UNAVAILABLE'],
      ['sessionBudgetExceeded', 'resource-exhausted'],
    ]) {
      expect(classifyRequestError(RequestError.internalError({ codexErrorInfo: info }), peer)).toBe(kind)
    }
  })

  it('keeps Codex provider connection failures separate from a lost ACP session and prior review failures', () => {
    const peer = '@agentclientprotocol/codex-acp'
    for (const name of [
      'httpConnectionFailed',
      'responseStreamConnectionFailed',
      'responseStreamDisconnected',
      'responseTooManyFailedAttempts',
    ]) {
      const failure = (httpStatusCode: number | null) =>
        RequestError.internalError({
          message: 'Codex turn failed.',
          codexErrorInfo: { [name]: { httpStatusCode } },
        })
      const error = failure(null)
      expect(classifyRequestError(error, peer)).toBe('ACP_UPSTREAM_ERROR')
      expect(classifyRequestError(error, 'other')).toBeUndefined()
      expect(classifyRequestError(failure(401), peer)).toBe('auth_required')
      expect(classifyRequestError(failure(429), peer)).toBe('ACP_RATE_LIMITED')
      expect(classifyRequestError(failure(503), peer)).toBe('ACP_UPSTREAM_ERROR')
      const message = requestFailureMessage(error, 'ACP_UPSTREAM_ERROR', true, { peer })
      expect(message).toContain('Codex 与模型服务的连接')
      expect(message).not.toMatch(/审批|额度|Codex turn failed/)
    }
    for (const codexErrorInfo of [
      { httpConnectionFailed: {} },
      { httpConnectionFailed: { httpStatusCode: 'unknown' } },
      { httpConnectionFailed: { httpStatusCode: null }, unrelated: {} },
      { unrelated: { httpStatusCode: null } },
      'unknownCause',
    ]) {
      const error = RequestError.internalError({ codexErrorInfo, message: 'Codex turn failed.' })
      expect(classifyRequestError(error, peer)).toBeUndefined()
      expect(
        requestFailureMessage(error, 'ACP_PROTOCOL_ERROR', true, { peer, internalFallback: () => '额度已用完' }),
      ).not.toContain('额度')
    }
  })

  it.each([
    ['cyberPolicy', '模型服务的安全策略', 'safety policy'],
    ['misalignmentPolicyViolation', '模型服务的安全策略', 'safety policy'],
    ['badRequest', '请求无效', 'invalid'],
    ['sandboxError', '沙箱', 'sandbox'],
    ['threadRollbackFailed', '回退', 'roll back'],
    ['flexUnavailable', 'Flex', 'Flex'],
  ])('explains the final Codex %s failure instead of attributing it to earlier reviews', (codexErrorInfo, zh, en) => {
    const error = RequestError.internalError({ message: 'Codex turn failed.', codexErrorInfo, details: 'private' })
    const peer = '@agentclientprotocol/codex-acp'
    const internalFallback = () => 'review quota'
    const code = classifyRequestError(error, peer) ?? 'ACP_PROTOCOL_ERROR'
    for (const chinese of [true, false]) {
      const message = requestFailureMessage(error, code, chinese, { peer, internalFallback })
      expect(message).toContain(chinese ? zh : en)
      expect(message).not.toMatch(/private|review quota|Codex turn failed/)
    }
    expect(classifyRequestError(error, 'other')).toBeUndefined()
    expect(requestFailureMessage(error, 'ACP_PROTOCOL_ERROR', true, { peer: 'other' })).not.toContain(zh)
  })

  it('preserves actionable Codex details when the final cause is known', () => {
    const error = RequestError.internalError({
      message: 'Codex turn failed.',
      codexErrorInfo: 'badRequest',
      additionalDetails: 'Choose a supported image format.',
    })
    const message = requestFailureMessage(error, 'ACP_PROTOCOL_ERROR', false, {
      peer: '@agentclientprotocol/codex-acp',
    })
    expect(message).toContain('Choose a supported image format.')
  })

  it('keeps Claude reset times tied to the matching meter and separates rejected and transient limits', () => {
    const peer = '@agentclientprotocol/claude-agent-acp'
    const error = new RequestError(-32003, 'Quota exceeded', {
      errorKind: 'rate_limit',
      meterId: 'seven_day',
      rateLimit: { rateLimitType: 'five_hour', resetsAt: 1893981600 },
    })
    expect(requestFailureMessage(error, 'ACP_RESOURCE_EXHAUSTED', true, { peer })).toMatch(
      /^Claude 本周额度已用完。请查看账户用量。$/,
    )
    const failure = (status: string) =>
      RequestError.internalError({
        errorKind: 'rate_limit',
        rateLimit: { status, rateLimitType: 'five_hour', resetsAt: 1893981600 },
      })
    expect(classifyRequestError(failure('rejected'), peer)).toBe('resource-exhausted')
    expect(classifyRequestError(failure('allowed_warning'), peer)).toBe('ACP_RATE_LIMITED')
    expect(requestFailureMessage(failure('allowed_warning'), 'ACP_RATE_LIMITED', true, { peer })).toBe(
      '请求过于频繁。请稍后重试。',
    )
    expect(requestFailureMessage(failure('rejected'), 'ACP_RESOURCE_EXHAUSTED', false, { peer })).toContain(
      '5-hour Claude',
    )
    expect(classifyRequestError(RequestError.internalError({ errorKind: 'overloaded' }), peer)).toBe(
      'ACP_UPSTREAM_ERROR',
    )
  })

  it('keeps Claude rate limit metadata out of service and billing failures', () => {
    const peer = '@agentclientprotocol/claude-agent-acp'
    const rateLimit = { status: 'rejected', rateLimitType: 'five_hour', resetsAt: 1893981600 }
    for (const metadata of [{ rateLimit }, { resetsAt: rateLimit.resetsAt }]) {
      const busy = RequestError.internalError({ errorKind: 'overloaded', ...metadata, retryAfterMs: 30000 })
      expect(requestFailureMessage(busy, 'ACP_UPSTREAM_ERROR', false, { peer })).toBe(
        'The model service is temporarily unavailable. Retry in 30 s.',
      )
      const billing = RequestError.internalError({ errorKind: 'billing_error', ...metadata })
      expect(requestFailureMessage(billing, 'ACP_RESOURCE_EXHAUSTED', true, { peer })).toBe(
        'Claude 计费异常，请检查账户余额和账单。',
      )
    }
  })

  it('rejects invalid reset clocks and keeps the next instruction separate in English', () => {
    const peer = '@agentclientprotocol/claude-agent-acp'
    for (const resetsAt of [null, '2030-02-31T00:00:00Z', '2030-02-01T24:00:00Z']) {
      const error = new RequestError(-32003, 'Quota exceeded', {
        errorKind: 'rate_limit',
        meterId: 'five_hour',
        resetsAt,
      })
      expect(requestFailureMessage(error, 'ACP_RESOURCE_EXHAUSTED', false, { peer })).toBe(
        'You’ve reached your 5-hour Claude usage limit. Check your account usage.',
      )
    }
  })

  it('distinguishes a model-specific Claude weekly limit from plan usage and extra spend', () => {
    const peer = '@agentclientprotocol/claude-agent-acp'
    const message = (poolId: string, meterId = 'seven_day') =>
      requestFailureMessage(
        new RequestError(-32003, 'Quota exceeded', { errorKind: 'rate_limit', poolId, meterId }),
        'ACP_RESOURCE_EXHAUSTED',
        true,
        { peer },
      )
    expect(message('seven_day_opus')).toContain('Claude Opus')
    expect(message('seven_day_sonnet')).toContain('Claude Sonnet')
    expect(message('private-model')).toMatch(/^本次请求适用的每周额度已用完。/)
    expect(message('extra_usage', 'monthly_cap')).toContain('月度支出')
    expect(message('plan', 'seven_day_overage_included')).toContain('含额外用量')
  })

  it.each([
    ['billing_error', '计费异常'],
    ['account_on_hold', '账户已暂停'],
    ['verification_required', '验证组织'],
    ['cloud_credential_error', '云服务凭据'],
    ['authentication_failed', '访问权限'],
    ['oauth_org_not_allowed', '组织'],
    ['invalid_request', '请求无效'],
    ['max_output_tokens', '输出长度'],
  ])('keeps Claude %s out of forced sign-in', (errorKind, hint) => {
    const peer = '@agentclientprotocol/claude-agent-acp'
    const error = RequestError.internalError({ errorKind, status: 403 })
    const quota = errorKind === 'billing_error' || errorKind === 'account_on_hold'
    expect(classifyRequestError(error, peer)).toBe(quota ? 'resource-exhausted' : undefined)
    expect(classifyRequestError(error, 'other')).toBeUndefined()
    expect(
      requestFailureMessage(error, quota ? 'ACP_RESOURCE_EXHAUSTED' : 'ACP_PROTOCOL_ERROR', true, { peer }),
    ).toContain(hint)
  })

  it('decodes the namespaced Devin error without guessing from quota text or unreasonable delays', () => {
    const error = (delay: number, extra = {}) =>
      new RequestError(-32011, 'Quota exhausted.', {
        'cognition.ai/errorKind': 'resource_exhausted',
        'cognition.ai/retryAfterSeconds': delay,
        ...extra,
      })
    expect(classifyRequestError(error(30), 'affogato')).toBe('resource-exhausted')
    expect(classifyRequestError(error(30, { errorKind: 'other' }), 'affogato')).toBeUndefined()
    expect(requestFailureMessage(error(30), 'ACP_RESOURCE_EXHAUSTED', true)).toBe('可用额度已用完。请在 30 秒后重试。')
    expect(requestFailureMessage(error(90000), 'ACP_RESOURCE_EXHAUSTED', true)).not.toContain('秒')
  })

  it('recognizes the OpenCode 2.6.7 quota code only for a session quota and ignores HTTP backoff', () => {
    const peer = 'OpenCode'
    const data = { service: 'session', errorName: 'provider.quota', status: 429, retryAfterMs: 15000 }
    const error = new RequestError(-32003, 'You exceeded your current quota', data)
    expect(classifyRequestError(error, peer)).toBe('resource-exhausted')
    expect(requestFailureMessage(error, 'ACP_RESOURCE_EXHAUSTED', true, { peer })).toBe(
      '模型服务的额度已用完，请检查账户用量。',
    )
    expect(classifyRequestError(error, 'other')).toBeUndefined()
    for (const change of [{ service: 'plugin' }, { errorName: 'provider.rate-limit' }])
      expect(classifyRequestError(new RequestError(-32003, 'Limit', { ...data, ...change }), peer)).toBeUndefined()
  })

  it('gives different advice for an OpenCode 429 depending on what would unblock the user', () => {
    const peer = 'OpenCode'
    const error = (name: string) =>
      RequestError.internalError({
        service: 'session',
        errorName: 'provider.' + name,
        status: 429,
        retryAfterMs: 15000,
      })
    expect(classifyRequestError(error('budget-limit'), peer)).toBe('resource-exhausted')
    expect(classifyRequestError(error('budget-limit'), 'other')).toBe('ACP_RATE_LIMITED')
    const budget = requestFailureMessage(error('budget-limit'), 'ACP_RESOURCE_EXHAUSTED', true, { peer })
    expect(budget).toContain('工作区')
    expect(budget).not.toContain('15')
    expect(requestFailureMessage(error('rate-limit'), 'ACP_RATE_LIMITED', true, { peer })).toContain('15 秒')
  })

  it('does not send anonymous providers to Codex or expose a department name during an outage', () => {
    const error = RequestError.internalError({
      code: 'insufficient_quota',
      message: 'Usage limit reached.',
      additionalDetails: 'Try again at 22:00.',
    })
    expect(requestFailureMessage(error, 'ACP_RESOURCE_EXHAUSTED', true)).toBe('可用额度已用完。请在 22:00 重试。')
    const busy = new RequestError(-32003, 'Quota exceeded: department private', {
      category: 'quota',
      statusCode: 503,
      code: 14022,
      quotaExceed: { subject: 'department' },
    })
    expect(requestFailureMessage(busy, 'ACP_UPSTREAM_ERROR', true, { peer: 'codebuddy-code' })).toBe(
      '模型服务暂时不可用。请稍后重试。',
    )
  })

  it('suppresses names for unknown quota subjects and scoped outages in both CodeBuddy error paths', () => {
    const peer = 'codebuddy-code'
    for (const data of [
      { quotaExceed: { subject: 'unknown', departmentName: 'private' } },
      { code: 14022, statusCode: 503 },
    ]) {
      const error = new RequestError(-32003, 'Quota exceeded: private', { category: 'quota', ...data })
      const embedded = codeBuddyRefusalFailure(
        { stopReason: 'refusal', _meta: { 'codebuddy.ai/errorMessage': JSON.stringify(error.toErrorResponse()) } },
        true,
      )
      expect(embedded).toBeDefined()
      expect(embedded!.message).not.toContain('private')
      expect(requestFailureMessage(error, embedded!.code, true, { peer })).not.toContain('private')
    }
    expect(
      requestFailureMessage(
        new RequestError(-32001, 'Network error', { category: 'network' }),
        'ACP_UPSTREAM_ERROR',
        true,
      ),
    ).not.toContain('CodeBuddy')
    expect(
      classifyRequestError(RequestError.internalError({ category: 'custom_model_config', statusCode: 401 }), peer),
    ).toBeUndefined()
  })

  it.each([
    '@agentclientprotocol/codex-acp',
    '@agentclientprotocol/claude-agent-acp',
    'affogato',
    'OpenCode',
    'Antigravity ACP Server',
    'codebuddy-code',
  ])('keeps retry details after a redacted field for %s in both locales', (peer) => {
    const error = RequestError.internalError({
      status: 429,
      message: 'Limit reached. token=private',
      additionalDetails: '请在20:30重试。',
    })
    expect(requestFailureMessage(error, 'ACP_RATE_LIMITED', true, { peer })).toBe(
      '请求过于频繁。Limit reached. token=<redacted> 请在20:30重试。',
    )
    expect(requestFailureMessage(error, 'ACP_RATE_LIMITED', false, { peer })).toBe(
      'The Agent reached a rate limit. Limit reached. token=<redacted> 请在20:30重试。',
    )
  })

  it('masks each credential independently when provider fields become separate words', () => {
    for (const key of ['AccessKey', 'access_key', 'authKey', '_token', '0_api_key']) {
      const error = RequestError.internalError({
        message: 'token=first',
        additionalDetails: `${key}=second Retry at 20:30.`,
      })
      for (const zh of [true, false]) {
        expect(requestFailureMessage(error, 'ACP_PROTOCOL_ERROR', zh)).toBe(
          `token=<redacted> ${key}=<redacted> Retry at 20:30.`,
        )
      }
    }
  })

  it('keeps independent details separate without inserting spaces after Chinese punctuation', () => {
    const error = RequestError.internalError({
      category: 'internal',
      message: '服务繁忙。',
      additionalDetails: 'Retry later. secret=private',
      details: 'Try another region.',
    })
    const peer = 'codebuddy-code'
    expect(requestFailureMessage(error, 'ACP_PROTOCOL_ERROR', true, { peer })).toBe(
      '服务繁忙。Retry later. secret=<redacted> Try another region.',
    )
    expect(requestFailureMessage(error, 'ACP_PROTOCOL_ERROR', false, { peer })).toBe(
      '服务繁忙。 Retry later. secret=<redacted> Try another region.',
    )
  })

  it('preserves Codex budget advice after a redacted provider detail', () => {
    const error = RequestError.internalError({
      codexErrorInfo: 'sessionBudgetExceeded',
      message: 'Account token=private',
      additionalDetails: 'Check the session budget.',
    })
    const peer = '@agentclientprotocol/codex-acp'
    expect(requestFailureMessage(error, 'ACP_RESOURCE_EXHAUSTED', true, { peer })).toBe(
      '本次会话的预算已用完。请检查会话预算。Account token=<redacted> Check the session budget.',
    )
  })

  it('drops credential headers and incomplete assignments without losing a separate instruction', () => {
    for (const message of [
      'X-Session-Token: private',
      'auth-key=private',
      'access_tokens: 1024',
      'Input tokens: 1024private',
      'Remaining tokens: 123.456',
      'Remaining tokens: 123. access_tokens: private',
      'Password: private value',
      'Failed. token: private value',
      'access_token=',
      'Authorization: Bearer private',
    ]) {
      const error = RequestError.internalError({ message, additionalDetails: 'Retry later.' })
      for (const zh of [true, false])
        expect(requestFailureMessage(error, 'ACP_PROTOCOL_ERROR', zh)).toBe('Retry later.')
    }
  })

  it.each([
    'token=[private]',
    'api_key={private}',
    'access_key=first,private',
    'passwd=first\\ private',
    'client_secret=`first private`',
    'tool "--access-key" "private value"',
    'session_key=private',
    'signingKey=private',
    'storageAccountKey=private',
    'subscription_key=private',
    'client_key=private',
    'AWS_SECRET_ACCESS_KEY=private',
  ])('withholds compound or unrecognized key material in %s without dropping the next retry instruction', (message) => {
    const error = RequestError.internalError({ status: 429, message, additionalDetails: 'Retry at 20:30.' })
    for (const zh of [true, false]) {
      const display = requestFailureMessage(error, 'ACP_RATE_LIMITED', zh)
      expect(display).not.toContain('private')
      expect(display).toContain('Retry at 20:30.')
    }
  })

  it.each([
    ['Input tokens: 1024', '1024 input tokens'],
    ['input_tokens: 1024', '1024 input tokens'],
    ['cache_read_tokens: 0. Retry later.', '0 cache read tokens. Retry later.'],
    ['InputTokens: 1', '1 input token'],
    ['fileKey=identifier', 'fileKey=identifier'],
    ['inputTokens=2, outputTokens=1', 'inputTokens=2, outputTokens=1'],
    ['Token limit: 1200', 'Token limit: 1200'],
    ['Remaining tokens: 0. Retry at 20:30', '0 remaining tokens. Retry at 20:30'],
    ['Output tokens: 20. token=private', '20 output tokens. token=<redacted>'],
  ])('preserves safe token counts and still redacts the rest of %s', (message, expected) => {
    const error = RequestError.internalError({ message })
    for (const zh of [true, false]) expect(requestFailureMessage(error, 'ACP_PROTOCOL_ERROR', zh)).toBe(expected)
  })

  it('keeps the CodeBuddy refusal notice separate from the last redacted assignment', () => {
    const error = RequestError.internalError({ category: 'internal', details: 'Busy. token=private' })
    const response = {
      stopReason: 'refusal' as const,
      _meta: { 'codebuddy.ai/errorMessage': JSON.stringify(error.toErrorResponse()) },
    }
    expect(codeBuddyRefusalFailure(response, true)?.message).toBe(
      'Busy. token=<redacted> 继续对话时，Agent 会跳过本轮内容。',
    )
    expect(codeBuddyRefusalFailure(response, false)?.message).toBe(
      'Busy. token=<redacted> The Agent will skip this turn when you continue.',
    )
  })

  it('redacts before bounding, deduplicates and ignores opaque error data', () => {
    const reason = 'Try at 12:34. token=private'
    const display = (data: unknown) =>
      requestFailureMessage(RequestError.internalError(data), 'ACP_PROTOCOL_ERROR', false)
    expect(display({ message: reason, additionalDetails: reason })).toBe('Try at 12:34. token=<redacted>')
    expect(display({ message: 'Internal error', additionalDetails: reason })).toBe('Try at 12:34. token=<redacted>')
    expect(display({ message: 'x'.repeat(1010) + ' api_key=' + 'private'.repeat(10) })).not.toContain('priv')
    expect(display({ message: 'Try later\u2028private' })).toBe('Try later')
    expect(display({ message: 'See https://example.org/?key=private or retry at 18:42.' })).toBe(
      'See [URL] or retry at 18:42.',
    )
    for (const additionalDetails of [
      'API key private rejected',
      'Proxy failed: /Users/private/.config/tool',
      'C:\\Users\\private\\credentials',
      'From https://example.org/?key=(private)more',
    ]) {
      const error = RequestError.internalError(
        { status: 503, additionalDetails, retryAfterMs: 2000 },
        'Service unavailable',
      )
      const message = requestFailureMessage(error, 'ACP_UPSTREAM_ERROR', false)
      expect(message).not.toMatch(/private|more/)
      expect(message).toContain('Retry in 2 s.')
    }
    for (const data of [
      null,
      ['private'],
      { additionalDetails: 'failed: --api-key private' },
      { message: 'failed: password="secret private"' },
      { message: "failed: 'apiKey': 'private data'" },
      { message: 'unexpected API key provided: private' },
      { message: 'failed: Authorization: Bearer private' },
      { message: 'failed: Set-Cookie: a=one; session=private' },
      { message: 'upstream: <html>private</html>' },
      { message: 'Upstream HTTP error {"input":"private"}' },
      { details: 'private' },
      { message: { text: 'private' } },
      { message: 'private'.repeat(1500) },
    ])
      expect(display(data)).toBe('The Agent could not complete this request.')
  })
})
