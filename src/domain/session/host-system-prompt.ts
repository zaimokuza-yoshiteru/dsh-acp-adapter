import type { GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'

function systemSources(messages: readonly RequestMessage[]) {
  let legacy = ''
  const sections = new Map<string, { order: number; text: string }>()
  for (const [index, message] of messages.entries()) {
    if (message.role !== 'system') continue
    const source = message.source
    if (!source.sections) {
      // Old sessions carried a whole prompt on their leading node. Compaction can
      // leave empty replacement nodes later on the surface.
      if (index === 0)
        legacy = message.content.flatMap((block) => (block.type === 'text' ? [block.text] : [])).join('\n')
      continue
    }
    if (source.reset || source.complete) {
      legacy = ''
      sections.clear()
    }
    for (const section of source.sections) {
      if (section.state === 'retired') sections.delete(section.name)
      else {
        const block = message.content[section.contentIndex]
        if (block?.type === 'text') sections.set(section.name, { order: section.order, text: block.text })
      }
    }
  }
  return { legacy, sections }
}

/** The public PTC root exposes only run_code. Its scoped SDK declares the exact bindings
 * the Host showed this step. Read its top-level argument names only for skill guidance. */
export function hasPtcSkillDeclaration(messages: readonly RequestMessage[]): boolean {
  const sdk = systemSources(messages).sections.get('tools:sdk')?.text
  const args = sdk?.match(/^interface ToolArgsMap \{\n([\s\S]*?)^\}/m)?.[1]
  return args !== undefined && /^  skill: /m.test(args)
}

/** Render the Host's projected system sources once for the external Agent's current context. */
export function hostSystemPrompt(options: Pick<GenerateOptions, 'system' | 'messages'>): string {
  if (options.system !== undefined) return options.system
  const { legacy, sections } = systemSources(options.messages)
  const ordered = [...sections].sort(
    ([a, left], [b, right]) => left.order - right.order || (a < b ? -1 : a > b ? 1 : 0),
  )
  const instructions = ordered.map(([name, section]) => {
    // ACP already has its own Agent identity. Attribute only the stock Host opener to its client.
    if (name === 'harness:identity' && section.text === 'You are an AI agent powered by DeepSeek Harness.')
      return 'The client for this conversation is DeepSeek Harness.'
    return section.text
  })
  return [legacy, ...instructions].filter((text) => text !== '').join('\n\n')
}
