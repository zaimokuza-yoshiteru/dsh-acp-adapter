import { RequestError } from '@agentclientprotocol/sdk/unstable'
import { describe, expect, it } from 'vitest'
import { acpFailureSummary } from '../../../src/contract/turn-failure.ts'
import { classifyRequestError, requestFailureMessage } from '../../../src/protocol/v1/request-error.ts'

const quota = 'ACP_RESOURCE_EXHAUSTED'
const claude = '@agentclientprotocol/claude-agent-acp'
const buddy = 'codebuddy-code'
const privateDetail = 'private-diagnostic-584'

// Exercise the actual wire classifier and formatter. Reopened sessions can use a different UI language.
function summary(peer: string, error: RequestError, zh: boolean) {
  const kind = classifyRequestError(error, peer)
  const code = kind === 'resource-exhausted' ? quota : kind
  if (!code) throw new Error('unclassified test error')
  const message = requestFailureMessage(error, code, !zh, { peer })
  const result = acpFailureSummary(code, message, zh)
  expect(result).toBeTruthy()
  expect(result).not.toContain(privateDetail)
  return result!
}

describe('native collapsed limit messages', () => {
  it('keeps a Claude reset with the rejected window and does not invent one for a warning or a private pool', () => {
    const limit = (status: string, meterId = 'five_hour', poolId?: string) =>
      RequestError.internalError({
        errorKind: 'rate_limit',
        meterId,
        poolId,
        rateLimit: { rateLimitType: 'five_hour', status, resetsAt: 1893981600 },
      })
    expect(summary(claude, limit('rejected'), true)).toMatch(/^Claude 5 小时额度已用完。重置时间为 .* UTC/)
    expect(summary(claude, limit('rejected'), false)).toMatch(/5-hour Claude usage limit\. Resets at .* UTC/)
    expect(summary(claude, limit('allowed_warning'), true)).toBe('请求过于频繁。')
    expect(summary(claude, limit('rejected', 'seven_day', 'seven_day_opus'), false)).toBe(
      'You’ve reached your weekly Claude Opus usage limit.',
    )
    expect(summary(claude, limit('rejected', 'seven_day', privateDetail), false)).toBe(
      'This request reached its weekly usage limit.',
    )
    expect(summary(claude, limit('rejected', 'seven_day', privateDetail), true)).toBe('本次请求适用的每周额度已用完。')
  })

  it('distinguishes personal, shared and expired enterprise allowances from throttling', () => {
    const failure = (code: number, details = {}) =>
      new RequestError(-32003, 'Quota exceeded: ' + privateDetail, {
        category: 'quota',
        code,
        ...details,
      })
    expect(summary(buddy, failure(14012), true)).toBe('个人额度已用完。如需调整，请联系管理员。')
    expect(
      summary(
        buddy,
        failure(14012, {
          quotaExceed: {
            subject: 'department',
            departmentName: privateDetail,
            cycleStart: '2026-12-01',
            cycleEnd: '2026-12-31',
          },
        }),
        false,
      ),
    ).toBe('Your department has used its shared quota. Contact your administrator to adjust it.')
    expect(summary(buddy, failure(14015), false)).toContain('enterprise subscription expired')
    expect(summary(buddy, failure(6003), true)).toBe('已达到每小时用量上限。')
  })

  it('keeps weekly windows distinct from a calendar week when reopening English and older Chinese turns', () => {
    const saved = 'This request reached its weekly usage limit. Try again at 15:01.'
    expect(acpFailureSummary(quota, saved, true)).toBe('本次请求适用的每周额度已用完。请在 15:01 重试。')
    expect(acpFailureSummary(quota, '本次请求适用的本周额度已用完。请在 15:01 重试。', false)).toBe(saved)
  })

  it('keeps the immediate retry clock on a named 429 and the administrator action on a usage limit', () => {
    const peer = '@agentclientprotocol/codex-acp'
    const named = new RequestError(
      429,
      "You've hit your usage limit for private-diagnostic-584. Switch to another model now, or try again at 3:09 PM.",
    )
    expect(summary(peer, named, true)).toBe('请求过于频繁。请在 3:09 PM 重试。')
    const message =
      "You've hit your usage limit. To get more access now, send a request to your admin or try again at 13:45."
    expect(summary(peer, new RequestError(-32003, message), false)).toBe(
      'You’ve reached your Codex usage limit. Try again at 13:45. For earlier access, contact your administrator.',
    )
  })

  it('keeps only an immediate administrator instruction when more diagnostics follow', () => {
    const peer = '@agentclientprotocol/codex-acp'
    const message =
      "You've hit your usage limit. To get more access now, send a request to your admin or try again at 13:45."
    const error = RequestError.internalError(
      { codexErrorInfo: 'usageLimitExceeded', additionalDetails: privateDetail },
      message,
    )
    expect(summary(peer, error, true)).toBe('Codex 额度已用完。请在 13:45 重试。如需提前恢复，请联系管理员。')
    expect(summary(peer, error, false)).toBe(
      'You’ve reached your Codex usage limit. Try again at 13:45. For earlier access, contact your administrator.',
    )
    const lead = 'You’ve reached your Codex usage limit. Try again at 13:45.'
    for (const text of [
      'Detail. For earlier access, contact your administrator.',
      'For earlier access, contact your administrator.invalid',
    ]) {
      expect(acpFailureSummary(quota, lead + ' ' + text, false)).toBe(lead)
    }
  })

  it('does not confuse a department billing period with a retry delay', () => {
    const error = new RequestError(-32003, 'Quota exceeded', {
      category: 'quota',
      code: 14022,
      retryAfterMs: 5000,
      quotaExceed: { subject: 'department', cycleStart: '2026-12-01', cycleEnd: '2026-12-31' },
    })
    expect(summary(buddy, error, true)).toBe('部门共享额度已用完。如需调整，请联系管理员。请在 5 秒后重试。')
    expect(summary(buddy, error, false)).toBe(
      'Your department has used its shared quota. Contact your administrator to adjust it. Retry in 5 s.',
    )
  })

  it('keeps the OpenCode Go period and ignores HTTP backoff for a workspace allowance', () => {
    const error = new RequestError(-32603, 'OpenCode Go weekly usage limit reached. ' + privateDetail, {
      service: 'session',
      errorName: 'provider.go-limit',
      status: 429,
      retryAfterMs: 5000,
    })
    const detail = summary('OpenCode', error, true)
    expect(detail).toContain('OpenCode Go 每周额度已用完')
    expect(detail).not.toContain('秒')
  })

  it('shows a Devin retry delay and limits generic Agent notices to the immediate, validated instruction', () => {
    const error = new RequestError(-32011, privateDetail, {
      'cognition.ai/errorKind': 'resource_exhausted',
      'cognition.ai/retryAfterSeconds': 30,
    })
    expect(summary('affogato', error, true)).toBe('可用额度已用完。请在 30 秒后重试。')
    expect(summary('Antigravity', new RequestError(429, privateDetail, { retryAfterMs: 5000 }), false)).toBe(
      'The Agent reached a rate limit. Retry in 5 s.',
    )
    for (const message of [
      'Retry in 99999 s.',
      privateDetail + ' Retry in 12 s.',
      'Resets at 2026-02-31 16:00:00 UTC.',
    ]) {
      expect(acpFailureSummary('ACP_RATE_LIMITED', 'The Agent reached a rate limit. ' + message, true)).toBe(
        '请求过于频繁。',
      )
    }
    expect(acpFailureSummary('ACP_UPSTREAM_ERROR', 'Claude 5 小时额度已用完。', false)).toBe(
      'The model service is temporarily unavailable.',
    )
  })
})
