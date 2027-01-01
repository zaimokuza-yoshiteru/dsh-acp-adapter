import { describe, expect, it } from 'vitest'
import { projectApprovalReviews } from '../../../src/host/composition/review-history.ts'

const row = (seq: number, requestId: string, phase: string, facts: object = {}) => ({
  seq,
  time: seq,
  kind: 'permission',
  data: { requestId, phase, ...facts },
})

describe('read-only approval history', () => {
  it.each(['opus[1m]', 'vendor/reviewer+pro@v3'])('retains the selected model %s in history', (model) => {
    const records = projectApprovalReviews([
      row(1, 'one', 'ai-review-result', { status: 'not_high', reviewAgent: 'claude', model }),
    ])
    expect(records[0]).toMatchObject({ reviewer: 'claude', model })
  })

  it.each(['other', 'read', 'edit'])('keeps sanitized paths when execute becomes %s', (operation) => {
    const rawInput = { command: 'tool', argv: ['tool', 'arg'], path: 'one', file_path: 'two' }
    const [entry] = projectApprovalReviews([
      row(1, 'mcp', 'asked', { toolCall: { kind: 'execute', rawInput } }),
      row(2, 'mcp', 'ai-review-started', { operation, detail: { command: 'stale transport' } }),
      row(3, 'mcp', 'ai-review-result', { operation, status: 'high', detail: { argv: ['stale'] } }),
    ])
    expect(entry?.detail).toEqual({ paths: ['two', 'one'] })
  })

  it('does not restore a command from a generic MCP transport envelope', () => {
    const [entry] = projectApprovalReviews([
      row(1, 'mcp', 'asked', { toolCall: { kind: 'execute', rawInput: { command: 'data' } } }),
      row(2, 'mcp', 'ai-review-started', { operation: 'other' }),
      row(3, 'mcp', 'ai-review-result', { operation: 'other', status: 'high' }),
    ])
    expect(entry?.operation).toBe('other')
    expect(entry).not.toHaveProperty('detail')
  })

  it('joins once per request, preserves the judgment independently of the final responder, and honors withdrawal', () => {
    const result = row(2, 'one', 'ai-review-result', {
      status: 'high',
      taskScope: 'conflicts',
      reviewAgent: 'opencode',
      model: 'local/review',
      reason: 'The recursive deletion conflicts with this task.',
      alternative: 'List the target first.',
      durationMs: 25,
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
    expect(projectApprovalReviews(records.slice(0, 4))[0]).toMatchObject({
      judgment: 'high',
      scope: 'conflicts',
      reply: 'allow_once',
      source: 'approval',
    })
    const history = projectApprovalReviews(records)
    expect(history).toEqual([
      { seq: 4, reviewSeq: 4, reviewTime: 4, time: 4, judgment: 'unrecorded', reply: 'unrecorded', reviewer: 'devin' },
      {
        reviewSeq: 2,
        reviewTime: 2,
        reason: 'The recursive deletion conflicts with this task.',
        alternative: 'List the target first.',
        durationMs: 25,
        seq: 5,
        time: 5,
        judgment: 'high',
        scope: 'conflicts',
        reply: 'withdrawn',
        withdrawnReply: 'allow_once',
        source: 'approval',
        operation: 'execute',
        model: 'local/review',
        reviewer: 'opencode',
      },
    ])
    expect(JSON.stringify(history)).not.toContain('PRIVATE')
    expect(projectApprovalReviews(records, 1)).toEqual(history.slice(0, 1))
  })

  it('keeps generic legacy selections and never reconstructs a missing selection or withdrawal actor', () => {
    const history = projectApprovalReviews([
      row(1, 'legacy', 'decided', { outcome: 'selected', decisionVia: 'devin-ai' }),
      row(2, 'legacy', 'decision-withdrawn'),
      row(3, 'legacy', 'decision-withdrawn'),
      row(4, 'missing', 'ai-review-result', { status: 'high' }),
      row(5, 'missing', 'decision-withdrawn'),
    ])
    expect(history[0]).toMatchObject({ reply: 'withdrawn', judgment: 'high' })
    expect(history[0]).not.toHaveProperty('withdrawnReply')
    expect(history[0]).not.toHaveProperty('source')
    expect(history[1]).toMatchObject({ reply: 'withdrawn', withdrawnReply: 'selected', source: 'ai' })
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
