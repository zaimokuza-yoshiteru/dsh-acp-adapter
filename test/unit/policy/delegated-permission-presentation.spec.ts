import { expect, it, vi } from 'vitest'
import type * as acp from '@agentclientprotocol/sdk'
import { createAcpNativePermissionHandler } from '../../../src/domain/policy/permissions.ts'
import { createAcpNativeElicitationHandler } from '../../../src/domain/policy/elicitation.ts'

const delegated = () => Object.assign(new Error('owned children cannot ask directly'), { code: 'DELEGATED_CALLER' })

it.each(['allow-once', 'deny-once', 'not-applicable'] as const)(
  'evaluates a prior %s decision before unattended fallback and never asks a human',
  async (decision) => {
    const agent = { id: 'child' }
    const feedback = vi.fn()
    const append = vi.fn(async () => {})
    const ask = vi.fn()
    const evaluateBinary = vi.fn(async () => decision)
    const handler = createAcpNativePermissionHandler({
      getAgent: () => agent,
      isUnattended: () => true,
      userQuestions: { ask },
      approval: { evaluateBinary, request: ask },
      permissionQuestions: { ask },
      audit: { append },
      onPolicyDenial: feedback,
    })
    const response = await handler({
      sessionId: 'child',
      toolCall: { toolCallId: 'call', kind: 'execute' },
      options: [
        { optionId: 'yes', kind: 'allow_once', name: 'Allow once' },
        { optionId: 'no', kind: 'reject_once', name: 'Reject once' },
      ],
    })
    expect(response.outcome).toEqual({ outcome: 'selected', optionId: decision === 'allow-once' ? 'yes' : 'no' })
    expect(evaluateBinary).toHaveBeenCalledOnce()
    expect(ask).not.toHaveBeenCalled()
    expect(append).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          phase: 'decided',
          decisionVia: decision === 'not-applicable' ? 'unattended-delegation' : 'external-policy',
        }),
      }),
    )
    if (decision === 'not-applicable')
      expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ unattended: true, selectedOptionId: 'no' }))
    else expect(feedback).not.toHaveBeenCalled()
  },
)

it.each([false, true])(
  'cancels without a presenter or unambiguous reject-once choice (duplicate=%s)',
  async (duplicate) => {
    const options: acp.PermissionOption[] = [
      { optionId: 'all', kind: 'allow_always', name: 'Always allow' },
      { optionId: 'never', kind: 'reject_always', name: 'Always reject' },
    ]
    if (duplicate) for (const id of ['a', 'b']) options.push({ optionId: id, kind: 'reject_once', name: id })
    const feedback = vi.fn()
    const agent = { id: 'child' }
    const handler = createAcpNativePermissionHandler({
      getAgent: () => agent,
      isUnattended: () => true,
      onPolicyDenial: feedback,
    })
    expect(await handler({ sessionId: 'child', toolCall: { toolCallId: 'call' }, options })).toEqual({
      outcome: { outcome: 'cancelled' },
    })
    expect(feedback).toHaveBeenCalledWith(expect.objectContaining({ unattended: true }))
    expect(feedback.mock.calls[0]![0]).not.toHaveProperty('selectedOptionId')
  },
)

const liveChild = { id: 'child' }

it('uses the dedicated permission presenter without dropping persistent or ambiguous choices', async () => {
  const direct = vi.fn(async () => {
    throw delegated()
  })
  const present = vi.fn(
    async ({ questions }: { questions: readonly { id: string; options?: readonly { label: string }[] }[] }) => ({
      answers: [{ id: questions[0]!.id, selected: [questions[0]!.options![2]!.label] }],
    }),
  )
  const deps = {
    userQuestions: { ask: direct },
    permissionQuestions: { ask: present },
    getAgent: () => liveChild,
  }
  const response = await createAcpNativePermissionHandler(deps)({
    sessionId: 'external-child',
    toolCall: { toolCallId: 'call', kind: 'execute', rawInput: { command: 'echo permission' } },
    options: [
      { optionId: 'one', kind: 'allow_once', name: 'Once' },
      { optionId: 'other-once', kind: 'allow_once', name: 'Once' },
      { optionId: 'persistent-exact', kind: 'allow_always', name: 'For this session' },
      { optionId: 'reject', kind: 'reject_once', name: 'Reject' },
    ],
  })
  expect(response).toEqual({ outcome: { outcome: 'selected', optionId: 'persistent-exact' } })
  expect(present).toHaveBeenCalledOnce()
  expect(direct).not.toHaveBeenCalled()
})

it('uses the dedicated presenter for a verified Codex authorization scope without defaulting to once', async () => {
  const direct = vi.fn(async () => {
    throw delegated()
  })
  const present = vi.fn(
    async ({ questions }: { questions: readonly { id: string; options?: readonly { label: string }[] }[] }) => ({
      answers: [{ id: questions[0]!.id, selected: [questions[0]!.options![1]!.label] }],
    }),
  )
  const deps = {
    userQuestions: { ask: direct },
    permissionQuestions: { ask: present },
    hostToolName: 'bash',
    getAgent: () => liveChild,
  }
  const request = {
    requestId: 'scope-request',
    mode: 'form',
    message: 'Approve the requested tool?',
    _meta: { codex_approval_kind: 'mcp_tool_call' },
    requestedSchema: {
      type: 'object',
      properties: { persist: { type: 'string', enum: ['once', 'session', 'always'] } },
      required: ['persist'],
    },
  } as acp.CreateElicitationRequest
  expect(await createAcpNativeElicitationHandler(deps)(request)).toEqual({
    action: 'accept',
    content: { persist: 'session' },
  })
  expect(present).toHaveBeenCalledOnce()
  const first = present.mock.calls[0]![0].questions[0]!
  expect(first).toMatchObject({
    id: expect.stringMatching(/^acp-permission:/),
    acpScopes: ['allow_once', 'allow_session', 'allow_always'],
  })
  present.mockResolvedValueOnce({ answers: [{ id: first.id, selected: [first.options![1]!.label] }] })
  expect(await createAcpNativeElicitationHandler(deps)(request)).toEqual({ action: 'cancel' })
  expect(present.mock.calls[1]![0].questions[0]!.id).not.toBe(first.id)
  expect(direct).not.toHaveBeenCalled()
})

it.each(['unverified', 'ordinary-form', 'additional-field', 'free-text-scope'] as const)(
  'does not route %s elicitation through permission presentation',
  async (kind) => {
    const direct = vi.fn(async () => {
      throw delegated()
    })
    const present = vi.fn(async () => ({ answers: [] }))
    const deps = {
      userQuestions: { ask: direct },
      permissionQuestions: { ask: present },
      getAgent: () => liveChild,
      ...(kind === 'unverified' ? {} : { hostToolName: 'bash' }),
    }
    const request = {
      sessionId: 'external-child',
      mode: 'form',
      message: 'Choose an answer',
      ...(kind === 'ordinary-form' ? {} : { _meta: { codex_approval_kind: 'mcp_tool_call' } }),
      requestedSchema: {
        type: 'object',
        properties: {
          persist: { type: 'string', ...(kind === 'free-text-scope' ? {} : { enum: ['once', 'session'] }) },
          ...(kind === 'additional-field' ? { detail: { type: 'string' } } : {}),
        },
        required: ['persist'],
      },
    } as acp.CreateElicitationRequest
    expect(await createAcpNativeElicitationHandler(deps)(request)).toEqual({ action: 'cancel' })
    expect(direct).toHaveBeenCalledOnce()
    expect(present).not.toHaveBeenCalled()
  },
)

it('preserves the existing singleton-once Codex approval carrier', async () => {
  const direct = vi.fn(async () => {
    throw delegated()
  })
  const present = vi.fn(async () => ({ answers: [] }))
  const approveDelegatedOnce = vi.fn(async () => true)
  const handler = createAcpNativeElicitationHandler({
    userQuestions: { ask: direct },
    permissionQuestions: { ask: present },
    getAgent: () => liveChild,
    hostToolName: 'bash',
    approveDelegatedOnce,
  })
  expect(
    await handler({
      mode: 'form',
      sessionId: 'external-child',
      message: 'Approve this invocation',
      _meta: { codex_approval_kind: 'mcp_tool_call' },
      requestedSchema: {
        type: 'object',
        properties: { persist: { type: 'string', enum: ['once'] } },
        required: ['persist'],
      },
    }),
  ).toEqual({ action: 'accept', content: { persist: 'once' } })
  expect(approveDelegatedOnce).toHaveBeenCalledOnce()
  expect(present).not.toHaveBeenCalled()
})

it('keeps an ordinary Antigravity interaction on the original native question boundary', async () => {
  const direct = vi.fn(async () => {
    throw delegated()
  })
  const present = vi.fn(async () => ({ answers: [] }))
  const handler = createAcpNativePermissionHandler({
    userQuestions: { ask: direct },
    permissionQuestions: { ask: present },
    getAgent: () => liveChild,
    nativeQuestionProfile: 'antigravity',
  })
  expect(
    await handler({
      sessionId: 'external-child',
      toolCall: { toolCallId: 'interaction_1234abcd', title: 'Which plan?', rawInput: {} },
      options: [
        { optionId: 'a', kind: 'allow_once', name: 'Plan A' },
        { optionId: 'b', kind: 'allow_once', name: 'Plan B' },
      ],
    }),
  ).toEqual({ outcome: { outcome: 'cancelled' } })
  expect(direct).toHaveBeenCalledOnce()
  expect(present).not.toHaveBeenCalled()
})
