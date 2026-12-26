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

function bridge(ask: AcpNativeUserQuestionService['ask']) {
  const owner = {}
  return profilePermissionHandlers('owner', { name: 'Test', command: 'unused', args: [], env: {} }, 'codex', {
    questions: () => ({ userQuestions: { ask }, getAgent: () => owner }),
    reviewScope: () => undefined,
    reviewActivity: new SessionReviewActivity(() => {}),
    reviewModels: () => undefined,
    sidecar: undefined,
    log: undefined,
  })
}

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
        options: [{ label: 'A (Recommended)' }, { label: 'B' }],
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
  expect(questions[1]!.options).toEqual([{ label: 'X' }, { label: other }])
})

it.each([
  ['async', { selected: [other] }, { plan: other, plan_note: other }],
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
  expect(questions[0]!.options).toEqual([{ label: other }, { label: 'X' }])
})

it.each([
  ['different peer', 'other', request],
  ['generic form', peer, { ...request, _meta: {} }],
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
