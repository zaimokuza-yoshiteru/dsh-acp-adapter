import { describe, expect, it } from 'vitest'
import { projectApprovalReviews } from '../../../src/host/composition/review-history.ts'

const row = (seq: number, requestId: string, phase: string, facts: object = {}) => ({
  seq,
  time: seq,
  kind: 'permission',
  data: { requestId, phase, ...facts },
})

describe('read-only approval history', () => {
  it('joins once per request, preserves the judgment independently of the final responder, and honors withdrawal', () => {
    const result = row(2, 'one', 'ai-review-result', {
      status: 'high',
      taskScope: 'conflicts',
      reviewAgent: 'opencode',
      model: 'local/review',
      reason: 'PRIVATE reason',
    })
    const records = [
      row(1, 'one', 'asked', {
        toolCall: { kind: 'execute', title: 'PRIVATE title', rawInputSummary: 'PRIVATE argv' },
      }),
      result,
      result,
      row(3, 'one', 'decided', {
        outcome: 'selected',
        selectedOptionKind: 'allow_once',
        decisionVia: 'native-question',
        optionId: 'PRIVATE choice',
      }),
      row(4, 'two', 'ai-review-started', { model: '!PRIVATE data!' }),
      row(5, 'one', 'decision-withdrawn'),
      row(6, 'three', 'decided', {
        decisionVia: 'external-policy',
        outcome: 'selected',
        selectedOptionKind: 'allow_once',
      }),
    ]
    const history = projectApprovalReviews(records)
    expect(history).toEqual([
      {
        seq: 5,
        time: 5,
        judgment: 'high',
        scope: 'conflicts',
        reply: 'withdrawn',
        source: 'approval',
        operation: 'execute',
        model: 'local/review',
        reviewer: 'opencode',
      },
      { seq: 4, time: 4, judgment: 'unrecorded', reply: 'unrecorded', reviewer: 'devin' },
    ])
    expect(JSON.stringify(history)).not.toContain('PRIVATE')
    expect(projectApprovalReviews(records, 1)).toEqual(history.slice(0, 1))
  })

  it('recognizes durable AI replies from older rows and never infers one from risk', () => {
    const rows = [
      row(1, 'assessed', 'ai-review-result', { status: 'not_high', taskScope: 'within_scope' }),
      row(2, 'legacy', 'decided', { outcome: 'selected', decisionVia: 'devin-ai' }),
      row(3, 'denied', 'decided', {
        outcome: 'selected',
        decisionVia: 'opencode-ai',
        selectedOptionKind: 'reject_once',
      }),
      row(4, 'pending', 'ai-review-result', { status: 'timeout' }),
    ]
    expect(projectApprovalReviews(rows).map(({ judgment, reply }) => [judgment, reply])).toEqual([
      ['timeout', 'unrecorded'],
      ['unrecorded', 'reject_once'],
      ['unrecorded', 'selected'],
      ['not_high', 'unrecorded'],
    ])
  })
})
