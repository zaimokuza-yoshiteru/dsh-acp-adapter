import { RequestError } from '@agentclientprotocol/sdk/unstable'
import { expect, it } from 'vitest'
import { acpFailureSummary } from '../../../src/contract/turn-failure.ts'
import { requestFailureMessage } from '../../../src/protocol/v1/request-error.ts'

const code = 'ACP_RESOURCE_EXHAUSTED'
const peer = '@agentclientprotocol/codex-acp'

it('rebuilds the model limit in the viewer’s locale without quoting private details or borrowing a review clock', () => {
  const failure = RequestError.internalError({
    codexErrorInfo: 'usageLimitExceeded',
    message: "You've hit your usage limit. Try again at 20:30.",
    additionalDetails: 'Unrelated detail.',
  })
  const stored = requestFailureMessage(failure, code, true, { peer, approvalRetryAt: () => '18:42' })
  expect(stored).toContain('Unrelated detail.')
  expect(acpFailureSummary(code, stored, false)).toBe('You’ve reached your Codex usage limit. Try again at 20:30.')
  const review = requestFailureMessage(
    RequestError.internalError({ codexErrorInfo: 'usageLimitExceeded' }),
    code,
    false,
    {
      peer,
      approvalRetryAt: () => '18:42',
    },
  )
  expect(acpFailureSummary(code, review, true)).toBe('Codex 额度已用完。自动审批提示可在 18:42 重试。')
})

it('retains scoped windows and seconds without exposing the pool, and keeps the stored reset offset', () => {
  const scoped = new RequestError(-32003, 'Quota exceeded', { poolId: 'private', retryAfterMs: 3201 })
  const stored = requestFailureMessage(scoped, code, true, { peer, quotaWindow: 'PT5H' })
  expect(acpFailureSummary(code, stored, false)).toBe('This request reached its 5-hour usage limit. Retry in 4 s.')
  const weekly = 'You’ve reached your weekly Codex usage limit. Resets at 2030-02-01 15:20:30 UTC+05:30. Detail.'
  expect(acpFailureSummary(code, weekly, true)).toBe('Codex 本周额度已用完。重置时间为 2030-02-01 15:20:30 UTC+05:30。')
  const named = '本次请求适用的额度已用完。可切换模型。请在 Jan 9th, 2030 10:00 AM 重试。'
  expect(acpFailureSummary(code, named, false)).toBe(
    'This request reached its usage limit. You can switch models. Try again at Jan 9th, 2030 10:00 AM.',
  )
})

it('keeps approval-only failures distinct and rejects arbitrary protocol diagnostics', () => {
  const review = 'Codex 自动审批提示额度已用完。请在 18:42 重试。'
  const english = 'Codex auto-review reported that your usage limit was reached. Try again at 18:42.'
  const details = review + '\nCodex 缺少该模型的描述信息，已使用默认值。'
  expect(acpFailureSummary('ACP_NO_VISIBLE_RESPONSE', details, false)).toBe(english)
  expect(
    acpFailureSummary(
      'ACP_NO_VISIBLE_RESPONSE',
      english + '\nCodex used default values because information about this model was unavailable.',
      true,
    ),
  ).toBe(review)
  expect(acpFailureSummary('ACP_PROTOCOL_ERROR', details, true)).not.toContain('18:42')
  for (const failure of ['ACP_PROTOCOL_ERROR', 'ACP_NO_VISIBLE_RESPONSE']) {
    expect(acpFailureSummary(failure, review, false)).toBe(english)
    expect(acpFailureSummary(failure, review + 'Rationale: private', true)).not.toMatch(/18:42|private|自动审批/)
  }
  expect(acpFailureSummary('ACP_PROTOCOL_ERROR', 'Codex 额度已用完。请在 20:30 重试。', true)).not.toContain('20:30')
})

it('does not search diagnostics for clocks or echo malformed instructions', () => {
  const heading = 'Codex 额度已用完。'
  for (const suffix of [
    '请在 99:01 重试。',
    '请在 private 重试。',
    '请在 86401 秒后重试。',
    '诊断。请在 18:42 重试。',
    '重置时间为 2030-02-31 00:00:00 UTC。',
    '重置时间为 2030-01-01 00:00:00 UTC+23:00。',
  ])
    expect(acpFailureSummary(code, heading + suffix, true)).toBe(heading)
})
