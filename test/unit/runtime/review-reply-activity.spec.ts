import { expect, it, vi } from 'vitest'
import { observeReviewReply } from '../../../src/runtime/session/review-reply-activity.ts'
import type { AcpPermissionDecidedAuditData } from '../../../src/domain/policy/events.ts'

const ids = { requestId: 'req', agentSessionId: 'session', toolCallId: 'call' }
const audit = {
  ...ids,
  phase: 'ai-review-result',
  attemptId: 'attempt',
  status: 'not_high',
  taskScope: 'within_scope',
  model: 'internal-model',
  policyVersion: 'policy',
  operationHash: 'secret-hash',
  durationMs: 300,
  operation: 'execute',
  detail: { argv: ['git', 'status', '--', 'README.md'] },
  reason: 'internal explanation',
  alternative: 'internal recommendation',
} as const
const decision: AcpPermissionDecidedAuditData = {
  ...ids,
  phase: 'decided',
  decisionVia: 'opencode-ai',
  outcome: 'selected',
  selectedOptionKind: 'allow_once',
  optionId: 'option',
}
const wire = { outcome: { outcome: 'selected', optionId: 'option' } } as const
const withdrawal = { ...ids, phase: 'decision-withdrawn', outcome: 'cancelled' } as const

it('publishes the actual local AI reply once, separately from the model judgment, without raw review or model fields', () => {
  const publish = vi.fn()
  const receipt = observeReviewReply(publish)
  receipt.recorded(audit)
  receipt.delivered(wire)
  receipt.recorded({ ...decision, agentSessionId: 'other' })
  receipt.delivered(wire)
  receipt.recorded({ ...decision, decisionVia: 'native-question' })
  receipt.delivered(wire)
  receipt.recorded(decision)
  receipt.delivered({ outcome: { outcome: 'selected', optionId: 'different' } })
  expect(publish).not.toHaveBeenCalled()
  receipt.delivered(wire)
  receipt.delivered(wire)
  expect(publish).toHaveBeenCalledExactlyOnceWith({
    requestId: 'req',
    toolCallId: 'call',
    operation: 'execute',
    detail: audit.detail,
    judgment: 'not_high',
    scope: 'within_scope',
    reply: 'allow_once',
  })
})

it('keeps a withdrawn choice terminal, never relabels it as a delivered denial and omits the refusal explanation', () => {
  const publish = vi.fn()
  const receipt = observeReviewReply(publish)
  receipt.recorded({ ...audit, taskScope: 'conflicts' })
  receipt.recorded({ ...decision, selectedOptionKind: 'reject_once' })
  receipt.recorded({ ...withdrawal, requestId: 'other' })
  expect(publish).not.toHaveBeenCalled()
  receipt.recorded(withdrawal)
  receipt.recorded(withdrawal)
  receipt.delivered(wire)
  expect(publish).toHaveBeenCalledExactlyOnceWith({
    requestId: 'req',
    toolCallId: 'call',
    operation: 'execute',
    detail: audit.detail,
    judgment: 'not_high',
    scope: 'conflicts',
    reply: 'withdrawn',
  })
})
