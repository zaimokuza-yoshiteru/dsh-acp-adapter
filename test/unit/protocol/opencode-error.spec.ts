import { RequestError } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { classifyOpenCodeError, openCodeFailureHint } from '../../../src/protocol/v1/opencode-error.ts'

// OpenCode 2.4.6 over ACP, with a loopback provider returning synthetic HTTP failures.
function failure(errorName: string, status: number, message: string) {
  return new RequestError(-32603, `Internal error: ${message}`, {
    service: 'session',
    errorName: `provider.${errorName}`,
    status,
    ...([429, 503].includes(status) ? { retryAfterMs: 15000 } : {}),
  })
}

describe('OpenCode session errors', () => {
  it.each([
    ['quota', 429, 'You exceeded your current quota', '账户用量', 'quota'],
    ['quota', 402, 'Credits unavailable', '余额', 'balance'],
    ['chatgpt-limit', 429, 'ChatGPT usage limit reached.', '设置 → 用量', 'Settings → Usage'],
    ['chatgpt-workspace-limit', 429, 'Workspace limit', '管理员为你', 'admin set for you'],
    ['free-limit', 402, 'Free usage limit reached.', '免费额度', 'free quota'],
    ['budget-limit', 402, 'Workspace usage limit reached.', '工作区', 'workspace'],
    ['model-budget-limit', 402, 'Spend limit', '切换其他模型', 'Switch models'],
  ] as const)('explains %s (%i) without inventing a reset time', (name, status, message, zh, en) => {
    const error = failure(name, status, message)
    expect(classifyOpenCodeError(error)).toBe('resource-exhausted')
    expect(openCodeFailureHint(error, true)).toContain(zh)
    expect(openCodeFailureHint(error, false)).toContain(en)
    expect(openCodeFailureHint(error, true)).not.toContain('15')
    expect(openCodeFailureHint(error, false)).not.toContain('15')
  })

  it('keeps the Go period and both options without exposing arbitrary provider text', () => {
    const error = failure('go-limit', 402, 'OpenCode Go five-hour usage limit reached. Switch to a free model.')
    expect(classifyOpenCodeError(error)).toBe('resource-exhausted')
    expect(openCodeFailureHint(error, true)).toMatch(/5 小时额度.*免费模型.*Extra Usage/)
    expect(openCodeFailureHint(error, false)).toMatch(/five-hour usage limit.*free model.*Extra Usage/)
    const unknown = failure('go-limit', 402, 'OpenCode Go private usage limit reached.')
    expect(openCodeFailureHint(unknown, true)).not.toMatch(/private|小时|每周/)
    expect(openCodeFailureHint(unknown, false)).not.toMatch(/private|hour|weekly/)
  })

  it('only identifies a paused Go plan from an explicit access failure', () => {
    const error = failure('go-access', 403, 'Your Go plan is paused')
    expect(classifyOpenCodeError(error)).toBeUndefined()
    expect(openCodeFailureHint(error, true)).toContain('套餐已暂停')
    expect(openCodeFailureHint(error, false)).toContain('plan is paused')
    expect(openCodeFailureHint(failure('go-access', 403, 'Forbidden'), true)).toBeUndefined()
    expect(openCodeFailureHint(failure('quota', 402, 'Limit resets at 12:00 UTC'), false)).toBeUndefined()
  })

  it.each([
    ['rate-limit', 429, 'Too many requests', 'ACP_RATE_LIMITED'],
    ['internal', 503, 'The provider is busy', 'ACP_UPSTREAM_ERROR'],
    ['invalid-request', 400, 'Context length exceeded', 'ACP_CONTEXT_WINDOW_EXCEEDED'],
    ['invalid-request', 404, 'Unknown model', 'ACP_MODEL_UNAVAILABLE'],
    ['invalid-request', 404, 'Context length exceeded', undefined],
    ['invalid-request', 400, 'Unknown model', undefined],
    ['invalid-request', 404, 'Unknown model setting', undefined],
    ['invalid-request', 400, 'Error: Context length exceeded', undefined],
    ['unknown', 429, 'You exceeded your current quota', undefined],
  ] as const)('uses the shared message formatter for %s (%i) %s', (name, status, message, expected) => {
    const error = failure(name, status, message)
    expect(classifyOpenCodeError(error)).toBe(expected)
    expect(openCodeFailureHint(error, true)).toBeUndefined()
  })

  it('ignores other services, cancellation, plain authentication failures and malformed data', () => {
    const session = { service: 'session', errorName: 'provider.free-limit', status: 402 }
    for (const error of [
      new RequestError(-32800, 'Cancelled', session),
      new RequestError(-32000, 'Authentication required: provider authentication required', {}),
      new RequestError(-32603, 'Internal error', { ...session, service: 'tools' }),
      new RequestError(-32603, 'Internal error', { ...session, errorName: ['provider.free-limit'] }),
      new RequestError(-32603, 'Internal error', null),
    ]) {
      expect(classifyOpenCodeError(error)).toBeUndefined()
      expect(openCodeFailureHint(error, false)).toBeUndefined()
    }
  })
})
