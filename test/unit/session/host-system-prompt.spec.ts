import { describe, expect, it } from 'vitest'
import { createSystemMessage, createUserMessage, type SystemMessage } from '@deepseek-ai/dsh-llm'
import { hasPtcSkillDeclaration, hostSystemPrompt } from '../../../src/domain/session/host-system-prompt.ts'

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
  it('takes PTC skill guidance only from the current SDK declaration of the exact binding', () => {
    const declaration = 'interface ToolArgsMap {\n  skill: { name: string };\n}'
    const section = (name: string, text: string): SystemMessage => ({
      ...createSystemMessage(text),
      source: { kind: 'system-prompt', sections: [{ name, state: 'active', contentIndex: 0, order: 1 }] },
    })
    const initial = section('tools:sdk', declaration)
    expect(hasPtcSkillDeclaration([initial])).toBe(true)
    expect(
      hasPtcSkillDeclaration([
        initial,
        section('tools:sdk', 'interface ToolArgsMap {\n  skill_search: {\n    skill: string;\n  };\n}'),
      ]),
    ).toBe(false)
    expect(
      hasPtcSkillDeclaration([
        section('other', declaration),
        createSystemMessage(declaration),
        createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: declaration }] }),
      ]),
    ).toBe(false)
  })

  it('does not promote user input or a later system message on an incapable route', () => {
    expect(hostSystemPrompt({ messages: [user, createSystemMessage('late')] })).toBe('')
  })
})
