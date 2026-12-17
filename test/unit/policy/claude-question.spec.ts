import { describe, expect, it } from 'vitest'
import type * as acp from '@agentclientprotocol/sdk'
import { isClaudeQuestion } from '../../../src/agents/compatibility.ts'
import {
  createAcpNativeElicitationHandler,
  type AcpNativeUserQuestionService,
} from '../../../src/domain/policy/elicitation.ts'
import { claudeQuestionFixture } from '../../fixtures/claude-question.ts'

const peer = '@agentclientprotocol/claude-agent-acp'
type Answer = { id: string; selected: string[]; custom?: string }

async function submit(
  { request, tool }: ReturnType<typeof claudeQuestionFixture>,
  answers: Answer[],
  agentName = peer,
) {
  let shown: Parameters<AcpNativeUserQuestionService['ask']>[0]['questions'] = []
  const agent = { id: 'claude' }
  const handle = createAcpNativeElicitationHandler({
    getAgent: () => agent,
    ...(isClaudeQuestion(agentName, request, tool) && { pairedQuestion: 'claude' }),
    userQuestions: {
      ask: async ({ questions }) => {
        shown = questions
        return { answers }
      },
    },
  })
  const response = await handle(request)
  return { shown, response }
}

describe('Claude AskUserQuestion (#133)', () => {
  it.each([
    { selected: [], custom: 'mine', content: { question_0_custom: 'mine' } },
    { selected: ['Two'], custom: '', content: { question_0: 'Two' } },
    { selected: ['One'], custom: 'note', content: { question_0: 'One', question_0_custom: 'note' } },
    { selected: [], custom: '  ', content: {} },
  ])('presents one question and returns $content', async ({ selected, custom, content }) => {
    const { shown, response } = await submit(claudeQuestionFixture('s'), [{ id: 'question_0', selected, custom }])
    expect(shown).toEqual([
      {
        id: 'question_0',
        question: 'Branch stack',
        detail: 'How place?',
        options: [
          { label: 'One', description: 'd1' },
          { label: 'Two', description: 'd2' },
        ],
      },
    ])
    expect(response).toEqual({ action: 'accept', content })
  })

  it.each([[], ['macOS', 'Linux']].map((selected) => ({ selected })))(
    'preserves multi-select picks $selected and typed text when another question is skipped',
    async ({ selected }) => {
      const { shown, response } = await submit(claudeQuestionFixture('s', true), [
        { id: 'question_1', selected, custom: 'other' },
      ])
      expect(shown.map(({ id, detail }) => [id, detail])).toEqual([
        ['question_0', 'How place?'],
        ['question_1', 'Which platforms?'],
      ])
      expect(shown[1]?.multiSelect).toBe(true)
      expect(response).toEqual({
        action: 'accept',
        content: { ...(selected.length && { question_1: selected }), question_1_custom: 'other' },
      })
    },
  )

  it('retains the 0.70.0 warning that typed answers replace all checked options', async () => {
    const fixture = claudeQuestionFixture('s', true)
    const other = fixture.request.requestedSchema.properties.question_1_custom!
    other.description = 'Type your own answer instead of choosing an option above (optional).'
    const { shown, response } = await submit(fixture, [{ id: 'question_1', selected: ['Linux'], custom: 'BSD' }])
    expect(shown).toHaveLength(2)
    expect(shown[1]?.detail).toContain('in place of all checked options')
    expect(response).toEqual({ action: 'accept', content: { question_1: ['Linux'], question_1_custom: 'BSD' } })
  })

  it('requires the correlated tool, tolerating partial input and the old metadata-only name', () => {
    const { tool, request } = claudeQuestionFixture('s')
    const legacy = { toolCallId: tool.toolCallId, _meta: { claudeCode: { toolName: 'AskUserQuestion' } } }
    expect(isClaudeQuestion(peer, request, legacy)).toBe(true)
    expect(isClaudeQuestion(peer, request, { ...tool, rawInput: {} })).toBe(true)
    expect(isClaudeQuestion(peer, request, undefined)).toBe(false)
    expect(isClaudeQuestion(peer, request, { ...legacy, name: 'AnotherTool' })).toBe(false)
    expect(isClaudeQuestion(peer, request, { ...tool, toolCallId: 'other' })).toBe(false)
    expect(isClaudeQuestion(peer, { ...request, _meta: { codex_approval_kind: 'mcp_tool_call' } }, tool)).toBe(false)
  })

  it('leaves incomplete, constrained and unrelated forms untouched', async () => {
    const fixture = claudeQuestionFixture('s')
    const { request, tool } = fixture
    const { properties } = request.requestedSchema
    const other = properties.question_0_custom
    const schemas: object[] = [
      { properties: { question_0: properties.question_0 } },
      { properties: { question_1: properties.question_0, question_1_custom: other } },
      { properties: { ...properties, notes: { type: 'string' } } },
      { properties: { ...properties, question_0: { type: 'string' } } },
      { properties: { ...properties, question_0_custom: { ...other, title: 'Comment' } } },
      { properties: { ...properties, question_0_custom: { ...other, maxLength: 5 } } },
      { properties, required: ['question_0_custom'] },
    ]
    for (const schema of schemas) {
      const form = { ...request, requestedSchema: { type: 'object', ...schema } } as acp.CreateElicitationRequest
      expect(isClaudeQuestion(peer, form, tool)).toBe(false)
    }
    const { shown, response } = await submit(
      fixture,
      [{ id: 'question_0', selected: [], custom: 'text' }],
      'another-peer',
    )
    expect(shown.map((q) => q.id)).toEqual(['question_0', 'question_0_custom'])
    expect(response).toEqual({ action: 'cancel' })
  })

  it.each(['One (Recommended)', 'One（推荐）'])('maps a unique DSH recommendation back to %s', async (label) => {
    const fixture = claudeQuestionFixture('s')
    const options = fixture.request.requestedSchema.properties.question_0.oneOf
    options[0] = { const: label, title: label, description: 'd1' }
    const answers = [{ id: 'question_0', selected: ['One'] }]
    expect((await submit(fixture, answers)).response).toEqual({ action: 'accept', content: { question_0: label } })
    options[1] = { const: 'One', title: 'One', description: 'd2' }
    expect((await submit(fixture, answers)).response).toEqual({ action: 'accept', content: { question_0: 'One' } })
    options[1] = { const: 'One (推荐)', title: 'One (推荐)', description: 'd2' }
    expect((await submit(fixture, answers)).response).toEqual({ action: 'cancel' })
  })

  it('rejects unknown choices and multiple picks for single select even with free text', async () => {
    for (const selected of [['missing'], ['One', 'Two']]) {
      const { response } = await submit(claudeQuestionFixture('s'), [{ id: 'question_0', selected, custom: 'text' }])
      expect(response).toEqual({ action: 'cancel' })
    }
  })
})
