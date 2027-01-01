import { deliverElicitationResponse } from '../../../src/protocol/v1/permission-response.ts'
import type { AcpSidecar } from '../../../src/persistence/sidecar.ts'
import { expect, it, vi } from 'vitest'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'
import { profilePermissionHandlers } from '../../../src/host/composition/profile-permissions.ts'
import { SessionReviewActivity } from '../../../src/host/approval-review/session-activity.ts'
import type { AcpNativeUserQuestionService } from '../../../src/domain/policy/elicitation.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const peer = '@agentclientprotocol/codex-acp'
const other = 'None of the above'
const choice = {
  type: 'string' as const,
  title: 'Which plan?',
  oneOf: [
    { const: 'A (Recommended)', title: 'A (Recommended)' },
    { const: 'B', title: 'B' },
    { const: other, title: other, description: 'Provide a different answer in the note field.' },
  ],
  _meta: { codex: { isOther: true, isSecret: false } },
}
const note = {
  type: 'string' as const,
  title: 'Additional answer or note',
  _meta: { codex: { role: 'user_note', questionId: 'plan', isSecret: false } },
}
const request = {
  sessionId: 'test-session',
  mode: 'form' as const,
  message: choice.title,
  requestedSchema: { type: 'object' as const, properties: { plan: choice, plan_note: note } },
  _meta: { codex: { delivery: 'async' } },
}

function bridge(
  ask: AcpNativeUserQuestionService['ask'],
  binding: { locale?: string; getAgent?: () => unknown; isUnattended?: () => boolean } = {},
) {
  const owner = {}
  return profilePermissionHandlers('owner', { name: 'Test', command: 'unused', args: [], env: {} }, 'codex', {
    questions: () => ({ userQuestions: { ask }, getAgent: () => owner, ...binding }),
    reviewScope: () => undefined,
    reviewActivity: new SessionReviewActivity(() => {}),
    reviewModels: () => undefined,
    sidecar: undefined,
    log: undefined,
  })
}

const explain = { label: 'Choose and add a note', description: 'Next, pick an option and enter a note.' }
const askForNote = { id: 'plan', selected: [explain.label] }
const pickB = { id: 'plan', selected: ['B'] }
const noteText = { id: 'plan_note', selected: [], custom: 'Why B' }
const requiredRequest = {
  ...request,
  toolCallId: 'call',
  _meta: { codex: { autoResolutionMs: null } },
  requestedSchema: { ...request.requestedSchema, required: ['plan'] },
}

it('collects a separate note only on demand, in question order with the original colliding wire keys', async () => {
  const form = {
    ...request,
    requestedSchema: {
      type: 'object' as const,
      properties: {
        plan: choice,
        plan_note1: note,
        plan_note: { type: 'string', title: 'Separate text' },
        next: choice,
        next_note: noteFor('next'),
        later: choice,
        later_note: noteFor('later'),
      },
    },
  }
  const label = '选择并补充说明'
  const ask = vi
    .fn<AcpNativeUserQuestionService['ask']>()
    .mockResolvedValueOnce({
      answers: [
        { id: 'later', selected: [label] },
        { id: 'plan_note', selected: [], custom: 'Separate' },
        { id: 'next', selected: ['B'] },
        { id: 'plan', selected: [label] },
      ],
    })
    .mockResolvedValueOnce({
      answers: [
        { id: 'later_note', selected: [], custom: 'Later' },
        { id: 'later', selected: ['B'] },
        { id: 'plan', selected: ['A'] },
        { id: 'plan_note1', selected: [], custom: 'First' },
      ],
    })
  const result = await bridge(ask, { locale: 'zh-CN' }).onElicitationRequest!(form, undefined, undefined, undefined, {
    agentName: peer,
  })
  expect(ask).toHaveBeenCalledTimes(2)
  const [first, next] = ask.mock.calls.map(([q]) => q.questions)
  expect(first![0]!.options!.at(-1)).toEqual({ label, description: '下一步选择一个选项，再填写说明。' })
  expect(next!.map((q) => q.id)).toEqual(['plan', 'plan_note1', 'later', 'later_note'])
  expect(next![0]!.options).toEqual([{ label: 'A (Recommended)' }, { label: 'B' }])
  expect(next![1]).toEqual({ id: 'plan_note1', question: '补充说明', header: '可选', detail: choice.title })
  expect(result).toEqual({
    action: 'accept',
    content: {
      plan: 'A (Recommended)',
      plan_note1: 'First',
      plan_note: 'Separate',
      next: 'B',
      later: 'B',
      later_note: 'Later',
    },
  })
})

it.each([
  ['choose and explain', [pickB, noteText], { action: 'accept', content: { plan: 'B', plan_note: 'Why B' } }],
  ['skip the note', [pickB, { id: 'plan_note', selected: [] }], { action: 'accept', content: { plan: 'B' } }],
  [
    'type instead',
    [{ id: 'plan', selected: [], custom: 'C' }, noteText],
    { action: 'accept', content: { plan: other, plan_note: 'C\n\nWhy B' } },
  ],
  ['skip the required choice', [{ id: 'plan', selected: [] }, noteText], { action: 'cancel' }],
  ['repeat the local action', [askForNote, noteText], { action: 'cancel' }],
  ['duplicate an answer', [pickB, pickB, noteText], { action: 'cancel' }],
  ['omit the choice', [noteText], { action: 'cancel' }],
] as const)('handles the follow-up when users %s', async (_, answers, expected) => {
  const ask = vi
    .fn<AcpNativeUserQuestionService['ask']>()
    .mockResolvedValueOnce({ answers: [askForNote] })
    .mockResolvedValueOnce({ answers })
  const result = await bridge(ask).onElicitationRequest!(requiredRequest, undefined, undefined, undefined, {
    agentName: peer,
  })
  expect(ask).toHaveBeenCalledTimes(2)
  expect(result).toEqual(expected)
})

it.each(['replaced', 'unattended', 'aborted', 'dismissed'] as const)(
  'does not continue or settle a %s form',
  async (reason) => {
    const c = new AbortController()
    let owner = {}
    let unattended = false
    const ask = vi
      .fn<AcpNativeUserQuestionService['ask']>()
      .mockImplementationOnce(async () => {
        if (reason === 'replaced') owner = {}
        if (reason === 'unattended') unattended = true
        return { answers: [askForNote] }
      })
      .mockImplementationOnce(async () => {
        if (reason === 'dismissed') throw Error('dismissed')
        c.abort()
        return { answers: [pickB, noteText] }
      })
    const result = await bridge(ask, { getAgent: () => owner, isUnattended: () => unattended }).onElicitationRequest!(
      request,
      c.signal,
      undefined,
      undefined,
      { agentName: peer },
    )
    expect(result).toEqual({ action: 'cancel' })
    expect(ask).toHaveBeenCalledTimes(reason === 'aborted' || reason === 'dismissed' ? 2 : 1)
    for (const [batch] of ask.mock.calls) expect(batch.signal).toBe(c.signal)
  },
)

it('does not ask for notes when another required answer is already missing', async () => {
  const form = {
    ...requiredRequest,
    requestedSchema: {
      ...requiredRequest.requestedSchema,
      properties: { ...request.requestedSchema.properties, next: { type: 'string', title: 'Next' } },
      required: ['plan', 'next'],
    },
  }
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({
    answers: [askForNote, { id: 'next', selected: [] }],
  }))
  const result = await bridge(ask).onElicitationRequest!(form, undefined, undefined, undefined, { agentName: peer })
  expect(result).toEqual({ action: 'cancel' })
  expect(ask).toHaveBeenCalledTimes(1)
})

it('disambiguates choices whose recommendation suffixes DSH removes before submission', async () => {
  const plan = { ...choice, oneOf: [choice.oneOf[0]!, { const: 'second', title: 'A（推荐）' }, choice.oneOf[2]!] }
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({
    answers: [{ id: 'plan', selected: ['2. A'] }],
  }))
  const result = await bridge(ask).onElicitationRequest!(
    { ...request, requestedSchema: { type: 'object', properties: { plan, plan_note: note } } },
    undefined,
    undefined,
    undefined,
    { agentName: peer },
  )
  expect(ask.mock.calls[0]![0].questions[0]!.options).toEqual([
    { label: '1. A (Recommended)' },
    { label: '2. A（推荐）' },
    explain,
  ])
  expect(result).toEqual({ action: 'accept', content: { plan: 'second' } })
})

it('distinguishes a real recommended label from the synthetic follow-up action', async () => {
  const real = explain.label + ' (Recommended)'
  const plan = { ...choice, oneOf: [{ const: real, title: real }, ...choice.oneOf.slice(1)] }
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [askForNote] }))
  const answer = await bridge(ask).onElicitationRequest!(
    { ...request, requestedSchema: { type: 'object', properties: { plan, plan_note: note } } },
    undefined,
    undefined,
    undefined,
    { agentName: peer },
  )
  expect(ask).toHaveBeenCalledTimes(1)
  expect(ask.mock.calls[0]![0].questions[0]!.options!.at(-1)!.label).not.toBe(explain.label)
  expect(answer).toEqual({ action: 'accept', content: { plan: real } })
})

it('never folds a Codex-looking note into a host tool form', async () => {
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
  await bridge(ask).onElicitationRequest!(request, undefined, 'shell', undefined, { agentName: peer })
  expect(ask.mock.calls[0]![0].questions.map((q) => q.id)).toEqual(['plan', 'plan_note'])
})

it('passes a tool-less Codex form through ACP and returns one native text answer on the original wire fields', async () => {
  const script = `
    const send = value => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...value }) + '\\n')
    const params = ${JSON.stringify(request)}
    let prompt
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const msg = JSON.parse(line)
      if (msg.method === 'initialize') send({ id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: '${peer}', version: '2.15.0' } } })
      if (msg.method === 'session/new') send({ id: msg.id, result: { sessionId: params.sessionId } })
      if (msg.method === 'session/prompt') {
        prompt = msg.id
        send({ method: 'elicitation/create', id: 'ask', params })
      }
      if (msg.id === 'ask' && !msg.method) {
        const answer = msg.result?.content
        const ok = msg.result?.action === 'accept' && answer?.plan === '${other}' && answer?.plan_note === 'Try C'
        send(ok ? { id: prompt, result: { stopReason: 'end_turn' } } : { id: prompt, error: { code: -32603, message: JSON.stringify(msg) } })
      }
    })
  `
  const argv = [process.execPath, '-e', script]
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({
    answers: [{ id: 'plan', selected: [], custom: 'Try C' }],
  }))
  const runtime = new AcpSessionRuntime({
    profileId: 'codex',
    cwd: process.cwd(),
    config: { command: argv[0]!, args: argv.slice(1), env: {} },
    subprocess: (await sharedTestSubprocess()).seam,
    prepareLaunch: async () => ({ argv, env: {}, spawnPlan: { argv, env: {} } }),
    ...bridge(ask),
  })
  try {
    await runtime.prompt([{ type: 'text', text: 'Which plan?' }], () => {})
    expect(ask).toHaveBeenCalledTimes(1)
    expect(ask.mock.calls[0]![0].questions).toEqual([
      {
        id: 'plan',
        question: choice.title,
        header: 'Optional',
        options: [{ label: 'A (Recommended)' }, { label: 'B' }, explain],
      },
    ])
  } finally {
    await runtime.close()
  }
})

it.each([
  ['select', { selected: ['B'] }, { action: 'accept', content: { plan: 'B' } }],
  [
    'selection with note',
    { selected: ['B'], custom: 'Details' },
    { action: 'accept', content: { plan: 'B', plan_note: 'Details' } },
  ],
  ['custom', { selected: [], custom: 'C' }, { action: 'accept', content: { plan: other, plan_note: 'C' } }],
  ['skip required', { selected: [] }, { action: 'cancel' }],
] as const)('respects required Codex input on %s', async (_, answer, expected) => {
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [{ id: 'plan', ...answer }] }))
  const result = await bridge(ask).onElicitationRequest!(
    {
      ...request,
      toolCallId: 'call',
      _meta: { codex: { autoResolutionMs: null } },
      requestedSchema: { ...request.requestedSchema, required: ['plan'] },
    },
    undefined,
    undefined,
    undefined,
    { agentName: peer },
  )
  expect(ask.mock.calls[0]![0].questions).toHaveLength(1)
  expect(result).toEqual(expected)
})

function noteFor(questionId: string) {
  return { ...note, _meta: { codex: { ...note._meta.codex, questionId } } }
}

it('preserves the order and wire ids of choices, skipped questions, text and colliding note names', async () => {
  const properties = {
    plan: choice,
    plan_note1: note,
    plan_note: { type: 'string', title: 'Independent question' },
    next: choice,
    next_note: noteFor('next'),
    later: choice,
    later_note: noteFor('later'),
  }
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({
    answers: [
      { id: 'plan', selected: [], custom: 'Try C' },
      { id: 'plan_note', selected: [], custom: 'Independent' },
      { id: 'next', selected: ['A'] },
      { id: 'later', selected: [] },
    ],
  }))
  const result = await bridge(ask).onElicitationRequest!(
    { ...request, requestedSchema: { ...request.requestedSchema, properties } },
    undefined,
    undefined,
    undefined,
    { agentName: peer },
  )
  expect(ask.mock.calls[0]![0].questions.map((q) => q.id)).toEqual(['plan', 'plan_note', 'next', 'later'])
  expect(result).toEqual({
    action: 'accept',
    content: { plan: other, plan_note1: 'Try C', plan_note: 'Independent', next: 'A (Recommended)' },
  })
})

it('keeps a real fallback label on one question without breaking custom answers on another', async () => {
  const properties = {
    plan: choice,
    plan_note: note,
    next: {
      ...choice,
      oneOf: [
        { const: 'X', title: 'X' },
        { const: other, title: other },
      ],
    },
    next_note: noteFor('next'),
  }
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({
    answers: [
      { id: 'plan', selected: [], custom: 'Try C' },
      { id: 'next', selected: ['X'] },
    ],
  }))
  const result = await bridge(ask).onElicitationRequest!(
    { ...request, requestedSchema: { ...request.requestedSchema, properties } },
    undefined,
    undefined,
    undefined,
    { agentName: peer },
  )
  const questions = ask.mock.calls[0]![0].questions
  expect(result).toEqual({ action: 'accept', content: { plan: other, plan_note: 'Try C', next: 'X' } })
  expect(questions.map((q) => q.id)).toEqual(['plan', 'next'])
  expect(questions[1]!.options).toEqual([{ label: 'X' }, { label: other }, explain])
})

it.each([
  ['async', { selected: [other] }, { plan: other, plan_note: other }],
  ['async', { selected: [other], custom: 'Why' }, { plan: other, plan_note: other + '\n\nWhy' }],
  ['async', { selected: [], custom: 'Try C' }, { plan: other, plan_note: 'Try C' }],
  ['async', { selected: [] }, {}],
  ['required', { selected: [other] }, { plan: other }],
  ['required', { selected: [], custom: 'Try C' }, { plan: other, plan_note: 'Try C' }],
] as const)('keeps a real matching option selectable and editable (%s, %j)', async (mode, answer, content) => {
  const plan = {
    ...choice,
    oneOf: [
      { const: other, title: other },
      { const: 'X', title: 'X' },
    ],
  }
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [{ id: 'plan', ...answer }] }))
  const result = await bridge(ask).onElicitationRequest!(
    {
      ...request,
      ...(mode === 'required' && { toolCallId: 'call', _meta: { codex: { autoResolutionMs: null } } }),
      requestedSchema: {
        type: 'object',
        properties: { plan, plan_note: note },
        ...(mode === 'required' && { required: ['plan'] }),
      },
    },
    undefined,
    undefined,
    undefined,
    { agentName: peer },
  )
  expect(result).toEqual({ action: 'accept', content })
  const questions = ask.mock.calls[0]![0].questions
  expect(questions).toHaveLength(1)
  expect(questions[0]!.options).toEqual([{ label: other }, { label: 'X' }, explain])
})

it.each([
  ['different peer', 'other', request],
  ['generic form', peer, { ...request, _meta: {} }],
  ['conflicting delivery', peer, { ...request, _meta: { codex: { delivery: 'async', autoResolutionMs: null } } }],
  ['invalid timer', peer, { ...request, _meta: { codex: { autoResolutionMs: 'later' } } }],
  ['approval', peer, { ...request, _meta: { ...request._meta, codex_approval_kind: 'mcp_tool_call' } }],
  ['required note', peer, { ...request, requestedSchema: { ...request.requestedSchema, required: ['plan_note'] } }],
  [
    'unmarked note',
    peer,
    { ...request, requestedSchema: { properties: { plan: choice, plan_note: { type: 'string' } } } },
  ],
  [
    'constrained note',
    peer,
    { ...request, requestedSchema: { properties: { plan: choice, plan_note: { ...note, maxLength: 12 } } } },
  ],
  [
    'note pointing at an unknown question',
    peer,
    {
      ...request,
      requestedSchema: {
        properties: {
          plan: choice,
          plan_note: noteFor('missing'),
        },
      },
    },
  ],
  [
    'choice without the Codex fallback value',
    peer,
    {
      ...request,
      requestedSchema: {
        properties: {
          plan: { ...choice, oneOf: choice.oneOf.slice(0, 2) },
          plan_note: note,
        },
      },
    },
  ],
  [
    'duplicate notes',
    peer,
    { ...request, requestedSchema: { properties: { plan: choice, plan_note: note, extra: note } } },
  ],
] as const)('keeps independent fields for %s', async (_, agentName, form) => {
  const ask = vi.fn<AcpNativeUserQuestionService['ask']>(async () => ({ answers: [] }))
  await bridge(ask).onElicitationRequest!(form, undefined, undefined, undefined, { agentName })
  expect(ask.mock.calls[0]![0].questions.map((q) => q.id)).toEqual(Object.keys(form.requestedSchema.properties))
})

it.each(['delegated', 'allow-once', 'deny-once'] as const)(
  'keeps the %s Codex receipt attached up to delivery',
  async (source) => {
    for (const change of ['none', 'owner', 'admission', 'audit-failure'] as const) {
      let owner = {}
      const log = vi.fn(() => {
        throw new Error('retired logger')
      })
      const records: { phase: string; requestId: string }[] = []
      const handler = profilePermissionHandlers(
        'owner',
        { name: 'Test', command: 'unused', args: [], env: {} },
        'codex',
        {
          questions: () => ({
            userQuestions: {
              ask: async () => {
                throw Object.assign(new Error('delegated'), { code: 'DELEGATED_CALLER' })
              },
            },
            approval: {
              request: async () => 'allowed-once',
              ...(source === 'delegated' ? {} : { evaluateElicitation: async () => source }),
            },
            getAgent: () => owner,
          }),
          reviewScope: () => undefined,
          reviewActivity: new SessionReviewActivity(() => {}),
          reviewModels: () => undefined,
          sidecar: {
            append: async (_: unknown, { data }: { data: (typeof records)[number] }) => {
              records.push(data)
              if (change === 'audit-failure' && data.phase === 'decision-withdrawn')
                throw new Error('sensitive storage detail')
            },
          } as unknown as AcpSidecar,
          log,
        },
      )
      const toolCall = {
        toolCallId: 'target',
        title: 'Host tool',
        status: 'pending' as const,
        rawInput: { server: 'host', tool: 'target' },
        _meta: { is_mcp_tool_call: true },
      }
      const form = {
        sessionId: 'acp',
        toolCallId: 'target',
        mode: 'form' as const,
        message: 'Allow the tool?',
        _meta: { codex_approval_kind: 'mcp_tool_call' },
        requestedSchema: {
          type: 'object' as const,
          properties: { persist: { type: 'string' as const, enum: ['once'] } },
          required: ['persist'],
        },
      }
      const receipt = await handler.onElicitationRequest!(form, undefined, 'target', toolCall, {
        agentName: peer,
        toolCall,
      })
      const expected =
        source === 'deny-once' ? { action: 'decline' } : { action: 'accept', content: { persist: 'once' } }
      expect(receipt).toEqual(expected)
      const decision = records.at(-1)!
      expect(decision.phase).toBe(source === 'delegated' ? 'decided' : 'elicitation-policy')
      if (change === 'owner') owner = {}
      const actual = await deliverElicitationResponse(
        receipt,
        () => change !== 'admission' && change !== 'audit-failure',
      )
      expect(actual).toEqual(change === 'none' ? expected : { action: 'cancel' })
      expect(await deliverElicitationResponse(receipt, () => true)).toEqual({ action: 'cancel' })
      if (change === 'audit-failure')
        expect(log).toHaveBeenCalledExactlyOnceWith('dsh-acp: failed to persist a confirmed permission withdrawal', {
          operation: 'permission',
        })
      else expect(log).not.toHaveBeenCalled()
      expect(records.filter((e) => e.phase === 'decision-withdrawn')).toEqual(
        change === 'none'
          ? []
          : [
              expect.objectContaining({
                requestId: decision.requestId,
                agentSessionId: 'acp',
                toolCallId: 'target',
                outcome: 'cancelled',
              }),
            ],
      )
    }
  },
)
