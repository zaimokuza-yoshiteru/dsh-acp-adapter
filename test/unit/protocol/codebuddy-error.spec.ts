import { RequestError, type PromptResponse } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import {
  classifyCodeBuddyError,
  codeBuddyFailureHint,
  codeBuddyRefusalError,
} from '../../../src/protocol/v1/codebuddy-error.ts'

// CodeBuddy 2.161 and 2.185 serialize RequestError.toErrorResponse() on a failed prompt.
function refusal(raw: unknown, meta: Record<string, unknown> = {}): PromptResponse {
  return { stopReason: 'refusal', _meta: { 'codebuddy.ai/errorMessage': raw, ...meta } }
}
function finish(error: RequestError) {
  const parsed = codeBuddyRefusalError(refusal(JSON.stringify(error.toErrorResponse())))
  expect(parsed).toBeInstanceOf(RequestError)
  return parsed!
}

describe('CodeBuddy provider failures', () => {
  it.each([
    [-32000, { category: 'auth' }, undefined],
    [-32001, { category: 'network' }, 'ACP_UPSTREAM_ERROR'],
    [-32001, { category: 'empty_model_response' }, 'ACP_UPSTREAM_ERROR'],
    [-32004, { category: 'model_service' }, 'ACP_UPSTREAM_ERROR'],
    [-32005, { category: 'context_overflow' }, 'ACP_CONTEXT_WINDOW_EXCEEDED'],
    [-32603, { category: 'custom_model_auth', statusCode: 401 }, 'custom-model-auth'],
    [-32603, { category: 'custom_model_config' }, undefined],
    [-32003, { category: 'quota', code: 6003 }, 'ACP_RATE_LIMITED'],
    [-32003, { category: 'quota', code: 6008 }, 'ACP_RATE_LIMITED'],
    [-32003, { category: 'quota', statusCode: 429 }, 'ACP_RATE_LIMITED'],
    [-32003, { category: 'quota', statusCode: 429, code: 14012 }, 'resource-exhausted'],
    [-32003, { category: 'quota', statusCode: 503, code: 14012 }, 'ACP_UPSTREAM_ERROR'],
  ] as const)('agrees on direct and embedded errors for %i %j', (code, data, expected) => {
    const direct = new RequestError(code, 'Provider error', data)
    const embedded = finish(direct)
    expect(embedded.code).toBe(code)
    expect(classifyCodeBuddyError(direct)).toBe(expected)
    expect(classifyCodeBuddyError(embedded)).toBe(expected)
    expect(codeBuddyFailureHint(direct, true)).toBe(codeBuddyFailureHint(embedded, true))
  })

  it('disambiguates text-only overloads at the start of a known CodeBuddy failure', () => {
    const failure = (message: string, code?: number, statusCode?: number) =>
      classifyCodeBuddyError(
        finish(new RequestError(-32003, 'Quota exceeded: ' + message, { category: 'quota', code, statusCode })),
      )
    expect(failure('The model is overloaded.')).toBe('ACP_UPSTREAM_ERROR')
    expect(failure('Too many requests')).toBe('ACP_RATE_LIMITED')
    expect(failure('Rate limit exceeded')).toBe('ACP_RATE_LIMITED')
    expect(failure('请求限流')).toBe('ACP_RATE_LIMITED')
    expect(failure('Insufficient credits', undefined, 429)).toBe('resource-exhausted')
    expect(failure('Tool said: too many requests')).toBe('resource-exhausted')
    expect(failure('Too many requests', 14001)).toBe('resource-exhausted')
  })

  it('keeps a verified billing period without exposing the department, account, or raw provider data', () => {
    const quota = { subject: 'department', cycleStart: '2030-01-01', cycleEnd: '2030-01-31' }
    const error = finish(
      new RequestError(-32003, 'Quota exceeded: private department', {
        category: 'quota',
        statusCode: 429,
        code: 14012,
        quotaExceed: { ...quota, departmentName: 'private', account: 'private' },
        details: 'private',
        headers: { authorization: 'private' },
        input: { prompt: 'private' },
      }),
    )
    expect(error.data).toEqual({ category: 'quota', statusCode: 429, code: 14012, quotaExceed: quota })
    expect(error.message).not.toContain('private')
    expect(codeBuddyFailureHint(error, true)).toBe(
      '部门共享额度已用完。本周期为 2030-01-01 至 2030-01-31。如需调整，请联系管理员。',
    )
    expect(codeBuddyFailureHint(error, false)).toContain('2030-01-01 to 2030-01-31')
    expect(codeBuddyFailureHint(error, false)).not.toContain('reset')
  })

  it('uses only valid date pairs and known scopes', () => {
    for (const cycleEnd of ['2030-02-29', '2029-12-01', { private: true }]) {
      const quotaExceed = { subject: 'member', cycleStart: '2030-01-01', cycleEnd }
      const error = finish(new RequestError(-32003, 'Limit', { category: 'quota', quotaExceed }))
      expect(error.data).toEqual({ category: 'quota', quotaExceed: { subject: 'member' } })
      expect(codeBuddyFailureHint(error, true)).toBe('个人额度已用完。如需调整，请联系管理员。')
    }
    const unknown = finish(
      new RequestError(-32003, 'Limit', { category: 'quota', statusCode: 429, quotaExceed: { subject: 'private' } }),
    )
    expect(classifyCodeBuddyError(unknown)).toBe('ACP_RATE_LIMITED')
    expect(codeBuddyFailureHint(unknown, true)).toBeUndefined()
  })

  it.each([
    [6003, '每小时'],
    [6008, '每日'],
    [14015, '订阅已到期'],
    [14014, '企业账户'],
    [14023, '企业资源包'],
    [14022, '部门共享额度'],
  ] as const)('states the specific limit for %i', (code, hint) => {
    const error = finish(new RequestError(-32003, 'Quota exceeded', { category: 'quota', code }))
    expect(codeBuddyFailureHint(error, true)).toContain(hint)
  })

  it('keeps optional retry and diagnostic fields for the common redactor, never custom credentials', () => {
    const rate = finish(
      new RequestError(-32003, 'Quota exceeded: wait a minute', { category: 'quota', code: 6006, retryAfterMs: 60000 }),
    )
    expect(rate.data).toEqual({ category: 'quota', code: 6006, retryAfterMs: 60000 })
    expect(rate.message).toBe('Quota exceeded: wait a minute')
    const internal = finish(
      RequestError.internalError({ category: 'internal', details: 'File not found', response: 'private' }),
    )
    expect(internal.data).toEqual({ category: 'internal', details: 'File not found' })
    const custom = finish(
      RequestError.internalError({ category: 'custom_model_auth', details: 'private', statusCode: 401 }),
    )
    expect(custom.data).toEqual({ category: 'custom_model_auth', statusCode: 401 })
    expect(codeBuddyFailureHint(custom, true)).toContain('自定义模型认证失败')
  })

  it('keeps actual provider refusals, policy decisions, and cancellations intact', () => {
    const raw = JSON.stringify({ code: -32003, message: 'Quota exceeded', data: { category: 'quota' } })
    for (const meta of [
      { 'codebuddy.ai/providerRefusal': true },
      { 'codebuddy.ai/sensitiveInputDecision': {} },
      { 'codebuddy.ai/contentFilterNotice': true },
      { 'codebuddy.ai/finishReason': 'refusal' },
      { 'codebuddy.ai/finishReason': 'content_filter' },
    ])
      expect(codeBuddyRefusalError(refusal(raw, meta))).toBeUndefined()
    expect(codeBuddyRefusalError({ ...refusal(raw), stopReason: 'cancelled' })).toBeUndefined()
  })

  it('ignores arbitrary JSON, unknown pairs, and oversized messages or frames', () => {
    const frame = { code: -32003, message: 'Quota exceeded', data: { category: 'quota' } }
    for (const raw of [
      undefined,
      frame,
      'Quota exceeded',
      '{',
      'null',
      '[]',
      JSON.stringify([frame]),
      JSON.stringify({ error: frame }),
      JSON.stringify({ ...frame, other: 'private' }),
      JSON.stringify({ ...frame, code: '-32003' }),
      JSON.stringify({ ...frame, code: -32002 }),
      JSON.stringify({ ...frame, data: { category: 'network' } }),
      JSON.stringify({ ...frame, data: null }),
      JSON.stringify({ ...frame, message: ' ' }),
      JSON.stringify({ ...frame, message: 'x'.repeat(8193) }),
      JSON.stringify({ ...frame, data: { category: 'quota', input: 'x'.repeat(32768) } }),
    ])
      expect(codeBuddyRefusalError(refusal(raw))).toBeUndefined()
    expect(classifyCodeBuddyError(new RequestError(-32001, 'Quota exceeded', frame.data))).toBeUndefined()
  })
})
