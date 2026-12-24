import { describe, expect, it } from 'vitest'
import { createSystemMessage, createUserMessage, type SystemMessage } from '@deepseek-ai/dsh-llm'
import { renderToolsSdk, type ToolSdkSchema } from '@deepseek-ai/dsh-tool-registry-ptc'
import { hasPtcSkillDeclaration, hostSystemPrompt } from '../../../src/domain/session/host-system-prompt.ts'

function section(name: string, text: string): SystemMessage {
  return {
    ...createSystemMessage(text),
    source: { kind: 'system-prompt', sections: [{ name, state: 'active', contentIndex: 0, order: 1 }] },
  }
}

describe('native system prompt boundary', () => {
  const user = createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'user input' }] })
  it('reads each finalized leading system value, including removal', () => {
    expect(hostSystemPrompt({ messages: [createSystemMessage('A'), user] })).toBe('A')
    expect(hostSystemPrompt({ messages: [createSystemMessage('B'), user] })).toBe('B')
    expect(hostSystemPrompt({ messages: [createSystemMessage(''), user] })).toBe('')
    expect(hostSystemPrompt({ messages: [user] })).toBe('')
  })
  it('preserves explicit one-shot prompt precedence and whitespace', () => {
    const messages = [createSystemMessage('history')]
    expect(hostSystemPrompt({ messages, system: '' })).toBe('')
    expect(hostSystemPrompt({ messages, system: '  override\n' })).toBe('  override\n')
    expect(hostSystemPrompt({ messages: [createSystemMessage(' \n ')] })).toBe(' \n ')
  })
  it('attributes only the stock, sectioned Host identity to the ACP client', () => {
    const identity = 'You are an AI agent powered by DeepSeek Harness.'
    const stock = section('harness:identity', identity)
    expect(hostSystemPrompt({ messages: [stock] })).toBe('The client for this conversation is DeepSeek Harness.')
    expect(hostSystemPrompt({ messages: [stock], system: identity })).toBe(identity)
    expect(hostSystemPrompt({ messages: [createSystemMessage(identity)] })).toBe(identity)
    expect(hostSystemPrompt({ messages: [section('deployment:persona', identity)] })).toBe(identity)
    const custom = identity + ' Follow the deployment policy.'
    expect(hostSystemPrompt({ messages: [stock, section('harness:identity', custom)] })).toBe(custom)
  })
  it('applies ordered replacements and retirements without leaking notices or superseded text', () => {
    const node = (texts: string[], source: Omit<SystemMessage['source'], 'kind'>): SystemMessage => ({
      ...createSystemMessage(''),
      source: { kind: 'system-prompt', ...source },
      content: texts.map((text) => ({ type: 'text', text })),
    })
    const messages = [
      createSystemMessage('old unsectioned prompt'),
      user,
      node(['one', 'two'], {
        reset: true,
        sections: [
          { name: 'a', state: 'active', order: 1, contentIndex: 0 },
          { name: 'b', state: 'active', order: 2, contentIndex: 1 },
        ],
      }),
      user,
      node(['retired a', 'replaced b', 'new b', 'new c'], {
        sections: [
          { name: 'a', state: 'retired', noticeIndex: [0] },
          { name: 'c', state: 'active', order: 1, contentIndex: 3 },
          { name: 'b', state: 'active', order: 1, contentIndex: 2, noticeIndex: [1] },
        ],
      }),
    ]
    expect(hostSystemPrompt({ messages })).toBe('new b\n\nnew c')
    expect(hostSystemPrompt({ messages: [...messages, node([], { complete: true, sections: [] })] })).toBe('')
  })
  it('does not promote user input or a later system message on an incapable route', () => {
    expect(hostSystemPrompt({ messages: [user, createSystemMessage('late')] })).toBe('')
  })
})

describe('PTC skill guidance', () => {
  const skill: ToolSdkSchema = {
    name: 'skill',
    description: 'Load the skill.',
    parameters: {
      type: 'object',
      properties: { name: { type: 'string', description: 'Exact skill name.' } },
      required: ['name'],
    },
    output: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
  }
  const active = (text: string) => section('tools:sdk', text)
  const sdk = renderToolsSdk([skill])
  const available = (...messages: SystemMessage[]) => hasPtcSkillDeclaration(messages, skill, renderToolsSdk)

  it.each(['function-body', 'repl', 'script', 'scoped-repl'] as const)(
    'matches a live declaration among other tools (%s)',
    (format) => {
      const bash = {
        ...skill,
        name: 'bash',
        parameters: { type: 'object', properties: { command: { type: 'string' } } },
      }
      expect(available(active(renderToolsSdk([bash, skill, { ...skill, name: 'write' }], format)))).toBe(true)
    },
  )

  it('does not treat a matching SDK block for an unrelated same-name tool as a skill loader', () => {
    const shadow = { ...skill, parameters: { type: 'object', properties: {} } }
    const messages = [active(renderToolsSdk([shadow]))]
    expect(hasPtcSkillDeclaration(messages, shadow, renderToolsSdk)).toBe(false)
  })

  it('rejects near matches, quoted signatures, replaced registrations and malformed or duplicate bindings', () => {
    for (const text of [
      renderToolsSdk([{ ...skill, name: 'skill_search', description: sdk }]),
      renderToolsSdk([
        {
          ...skill,
          name: 'read',
          parameters: { type: 'object', properties: { skill: { type: 'string', description: sdk } } },
        },
      ]),
      renderToolsSdk([{ ...skill, parameters: { type: 'object', properties: { name: { type: 'number' } } } }]),
      renderToolsSdk([{ ...skill, description: 'Replaced loader' }]),
      renderToolsSdk([skill, skill]),
      sdk.slice(0, -2),
      'example' + sdk.slice(renderToolsSdk([]).length),
      'interface ToolArgsMap {\n  skill: { name: string };\n}',
    ])
      expect(available(active(text))).toBe(false)
  })

  it('ignores other sources and stale declarations after replacement or retirement', () => {
    expect(available(section('other', sdk), createSystemMessage(sdk))).toBe(false)
    expect(available(active(sdk), active(renderToolsSdk([])))).toBe(false)
    expect(available(active(sdk), { ...active(sdk), content: [] })).toBe(false)
    const retired: SystemMessage = {
      ...createSystemMessage('gone'),
      source: { kind: 'system-prompt', sections: [{ name: 'tools:sdk', state: 'retired', noticeIndex: [0] }] },
    }
    expect(available(active(sdk), retired)).toBe(false)
  })
})
