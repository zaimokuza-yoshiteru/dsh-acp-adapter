import { expect, it } from 'vitest'
import { createPermissionAskedAudit, type AcpPermissionDecidedAuditData } from '../../../src/domain/policy/events.ts'
import { mcpApprovalFeedback } from '../../../src/host/composition/mcp-approval-feedback.ts'
import { deliverPermissionResponse } from '../../../src/protocol/v1/permission-response.ts'
import { resolvePromptPermission } from '../../../src/runtime/session/prompt-permission.ts'
import type { AcpMcpLease } from '../../../src/runtime/session/mcp-lease.ts'

const rawInput = { server: 'dsh', tool: 'run_code', arguments: { code: 'tools.skill({name:"dsh-doc"})' } }
const request = {
  sessionId: 'agent',
  toolCall: { toolCallId: 'call', rawInput },
  options: [{ optionId: 'cancel', kind: 'reject_once' as const, name: 'Cancel' }],
}
const call = { callId: 'call', status: 'failed' as const, rawInput: structuredClone(rawInput) }
const ids = { agentSessionId: 'agent', requestId: 'req', toolCallId: 'call' }
const asked = createPermissionAskedAudit({ ...ids, toolCall: request.toolCall, options: request.options })
const decision: AcpPermissionDecidedAuditData = {
  ...ids,
  phase: 'decided',
  decisionVia: 'native-question',
  outcome: 'selected',
  optionId: 'cancel',
  selectedOptionKind: 'reject_once',
}
const answer = { outcome: { outcome: 'selected' as const, optionId: 'cancel' } }
const cancelled = { outcome: { outcome: 'cancelled' as const } }
const prompt = () =>
  mcpApprovalFeedback(
    () => request.sessionId,
    () => 'turn',
  )

async function ask(feedback: ReturnType<typeof prompt>, check?: () => Promise<void>, verified = true) {
  const signal = new AbortController().signal
  const lease: AcpMcpLease = {
    signal,
    servers: [],
    beginPrompt() {},
    endPrompt() {},
    async close() {},
    permissionSignal: () => signal,
    inspectPermission: () => ({ reason: 'approval-required', ...(verified && { verifiedToolName: 'run_code' }) }),
  }
  return resolvePromptPermission(request, {
    review: { observePermission: feedback.observe },
    agent: () => null,
    verifiedCwd: () => undefined,
    lease: () => lease,
    signal,
    snapshots: new Map(),
    reviewedOperations: new WeakMap(),
    rememberFeedback() {},
    isCurrent: () => true,
    onPermissionCheck: check,
    handler: async (_p, _s, _f, _review, _tool, hints) => {
      hints?.onRecorded?.(asked)
      hints?.onRecorded?.(decision)
      return answer
    },
  })
}
it.each(['delivered', 'revoked', 'unverified'])(
  'only reports an audited rejection for a verified, delivered reply (%s)',
  async (scenario) => {
    const feedback = prompt()
    const response = await ask(feedback, undefined, scenario !== 'unverified')
    expect(feedback.forFailure(call, 'turn')).toBeUndefined()
    expect(await deliverPermissionResponse(response, () => scenario !== 'revoked')).toEqual(
      scenario === 'revoked' ? cancelled : answer,
    )
    expect(feedback.forFailure(call, 'turn')).toBe(scenario === 'delivered' ? 'declined' : undefined)
  },
)

it('cannot reuse a previous rejection when inspection fails, or move one to a later input', async () => {
  let owner = 'turn'
  const feedback = mcpApprovalFeedback(
    () => request.sessionId,
    () => owner,
  )
  await deliverPermissionResponse(await ask(feedback), () => true)
  expect(feedback.forFailure(call, owner)).toBe('declined')
  expect(
    await ask(feedback, async () => {
      throw new Error('audit unavailable')
    }),
  ).toEqual(cancelled)
  expect(feedback.forFailure(call, owner)).toBeUndefined()
  const next = mcpApprovalFeedback(
    () => request.sessionId,
    () => owner,
  )
  const pending = await ask(next, async () => {
    owner = 'steered'
  })
  await deliverPermissionResponse(pending, () => true)
  expect(next.forFailure(call, owner)).toBeUndefined()
  expect(next.forFailure(call, 'turn')).toBeUndefined()
})

it.each([
  ['cancelled', 'dismissed'],
  ['invalid-option-id', 'invalid'],
  ['question-error', 'interrupted'],
  ['policy-cancelled', undefined],
] as const)('distinguishes the committed %s reason while keeping the MCP answer intact', (note, expected) => {
  const feedback = prompt()
  const event = feedback.observe(request)!
  event.recorded(asked)
  event.recorded({ ...ids, phase: 'decided', outcome: 'cancelled', decisionVia: 'native-question', note })
  event.delivered(cancelled)
  expect(feedback.forFailure(call, 'turn')).toBe(expected)
  expect(feedback.forFailure(call, 'different')).toBeUndefined()
  expect(
    feedback.forFailure({ ...call, rawInput: { ...rawInput, arguments: { code: 'other' } } }, 'turn'),
  ).toBeUndefined()
  expect(prompt().forFailure(call, 'turn')).toBeUndefined()
  feedback.observe(request)
  expect(feedback.forFailure(call, 'turn')).toBeUndefined()
})

it('omits unverified, unrelated, ambiguous or withdrawn decisions', () => {
  expect(prompt().observe({ ...request, sessionId: 'child' })).toBeUndefined()
  for (const change of [
    { requestId: 'other' },
    { toolCallId: 'other' },
    { agentSessionId: 'other' },
    { optionId: 'other' },
    { decisionVia: 'external-policy' },
    { selectedOptionKind: 'allow_once' },
  ] as const) {
    const feedback = prompt()
    const event = feedback.observe(request)!
    event.recorded(asked)
    event.recorded({ ...decision, ...change })
    event.delivered(answer)
    expect(feedback.forFailure(call, 'turn')).toBeUndefined()
  }
  const feedback = prompt()
  const event = feedback.observe(request)!
  event.recorded(asked)
  event.recorded(decision)
  event.recorded({ ...ids, phase: 'decision-withdrawn', outcome: 'cancelled' })
  event.delivered(answer)
  expect(feedback.forFailure(call, 'turn')).toBeUndefined()
})

it.each([false, true])('does not move a refusal across inputs (steered: %s)', async (steered) => {
  const { turnActivities } = await import('../../../src/host/composition/turn-activities.ts')
  const { ReplySegments } = await import('../../../src/host/composition/reply-segments.ts')
  const rows: [string, string, string | undefined][] = []
  let anchor = 'first'
  let seq = 0
  let queue = Promise.resolve()
  const activities = turnActivities({
    sessionId: 'host',
    profile: { name: 'Codex', command: 'codex-acp', args: [], env: {} },
    profileKind: 'codex',
    profileId: 'codex',
    runtime: {
      acpSessionId: request.sessionId,
      agentInfo: { name: '@agentclientprotocol/codex-acp', version: '2.14.1' },
    },
    storage: {
      async upsertActivity(row) {
        rows.push([row.promptAnchorMessageId, row.status, row.display?.mcpApproval])
        return { ...row, activitySeq: 1, revisionSeq: rows.length }
      },
      applyPlanActivity: async () => undefined,
    },
    terminalOutcomes: undefined,
    managedTurn: undefined,
    signal: undefined,
    session: undefined,
    reply: new ReplySegments(0, () => {}),
    scheduleContent(task) {
      queue = queue.then(task)
    },
    async emitAgentContent() {},
    owner: () => ({ anchor, offset: 0 }),
    observe: () => ({ anchor, seq: ++seq }),
  })
  activities.onUpdate({
    sessionId: request.sessionId,
    update: { ...request.toolCall, sessionUpdate: 'tool_call', title: 'dsh:run_code', status: 'in_progress' },
  })
  await queue
  if (steered) {
    const acknowledge = activities.beginSteering(true)
    anchor = 'second'
    acknowledge('injected')
    await queue
  }
  const event = activities.observePermission(request)!
  event.recorded(asked)
  event.recorded(decision)
  event.delivered(answer)
  activities.onUpdate({
    sessionId: request.sessionId,
    update: {
      sessionUpdate: 'tool_call_update',
      toolCallId: ids.toolCallId,
      status: 'failed',
      rawOutput: { result: null, error: { message: 'user cancelled MCP tool call' } },
    },
  })
  await queue
  await activities.written()
  expect(rows).toEqual([
    ['first', 'running', undefined],
    ['first', 'failed', steered ? undefined : 'declined'],
  ])
})
