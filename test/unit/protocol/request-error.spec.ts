import { RequestError } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { classifyRequestError, requestFailureMessage } from '../../../src/protocol/v1/request-error.ts'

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
    expect(requestFailureMessage(quota, 'ACP_RESOURCE_EXHAUSTED', true)).toContain('2030-01-01 00:00:00 UTC')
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
      'The Agent reached a resource or usage limit. Usage limit reached. Try again at 18:42.',
    )
    const unrelated = RequestError.internalError({ message: 'private' }, 'Busy')
    expect(requestFailureMessage(unrelated, 'ACP_PROTOCOL_ERROR', false)).toBe('Busy')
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
