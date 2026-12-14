import type * as acp from '@agentclientprotocol/sdk'

/** AskUserQuestion input and the corresponding non-AIR form from claude-agent-acp 0.113.0. */
export function claudeQuestionFixture(sessionId: string, batch = false) {
  const branch = {
    header: 'Branch stack',
    question: 'How place?',
    multiSelect: false,
    options: [
      { label: 'One', description: 'd1' },
      { label: 'Two', description: 'd2' },
    ],
  }
  const targets = {
    header: 'Targets',
    question: 'Which platforms?',
    multiSelect: true,
    options: [
      { label: 'Linux', description: 'Linux build' },
      { label: 'macOS', description: 'macOS build' },
    ],
  }
  const tool = {
    toolCallId: batch ? 'toolu_batch' : 'toolu_single',
    name: 'AskUserQuestion',
    title: batch ? 'Asking for your input' : branch.question,
    kind: 'other',
    status: 'pending',
    rawInput: { questions: batch ? [branch, targets] : [branch] },
  } satisfies acp.ToolCallUpdate
  const request = {
    mode: 'form',
    sessionId,
    toolCallId: tool.toolCallId,
    message: batch ? 'Please answer the following questions.' : branch.question,
    requestedSchema: {
      type: 'object',
      properties: {
        question_0: {
          type: 'string',
          title: branch.header,
          ...(batch && { description: branch.question }),
          oneOf: [
            { const: 'One', title: 'One', description: 'd1' },
            { const: 'Two', title: 'Two', description: 'd2' },
          ],
        },
        question_0_custom: {
          type: 'string',
          title: 'Other',
          description: 'Type your own answer, or add a note to the option you chose above (optional).',
        },
        ...(batch && {
          question_1: {
            type: 'array' as const,
            title: targets.header,
            description: targets.question,
            items: {
              anyOf: [
                { const: 'Linux', title: 'Linux', description: 'Linux build' },
                { const: 'macOS', title: 'macOS', description: 'macOS build' },
              ],
            },
          },
          question_1_custom: {
            type: 'string' as const,
            title: 'Other',
            description: 'Type your own answer to add to your selection above (optional).',
          },
        }),
      },
    },
  } satisfies acp.CreateElicitationRequest
  return { tool, request }
}
