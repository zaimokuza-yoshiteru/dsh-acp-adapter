import type { GenerateOptions, RequestMessage, ToolSchema } from '@deepseek-ai/dsh-llm'
import { assertObjectJsonSchema, JsonSchemaError } from '@deepseek-ai/dsh-tools'
import type { renderToolsSdk, ToolSdkSchema } from '@deepseek-ai/dsh-tool-registry-ptc'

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
        else sections.delete(section.name)
      }
    }
  }
  return { legacy, sections }
}

/** A scoped tool may shadow the shipped loader. Only describe skill({name})
 * when the declared schema accepts an arbitrary skill name by itself. This
 * checks the call shape only; the Host still owns all execution decisions. */
export function isSkillLoader(tool: Pick<ToolSchema, 'name' | 'parameters'> | undefined): boolean {
  if (tool?.name !== 'skill') return false
  const { parameters } = tool
  try {
    assertObjectJsonSchema(parameters)
  } catch (error) {
    if (error instanceof JsonSchemaError) return false
    throw error
  }
  const name = parameters.properties?.name
  if (!name || parameters.required?.some((key) => key !== 'name')) return false
  // A nullable string also works. Reject ambiguous or constrained alternatives.
  const variants = name.oneOf ?? [name]
  const strings = variants.filter((variant) => variant.type === 'string')
  return (
    variants.every((variant) => variant.type !== undefined) &&
    strings.length === 1 &&
    strings[0]!.const === undefined &&
    strings[0]!.enum === undefined
  )
}

/** PTC exposes only its program entry through the root. A live registration may
 * have changed since the step was assembled. Compare its DSH-rendered block
 * with the effective SDK before including skill guidance, never to grant access. */
export function hasPtcSkillDeclaration(
  messages: readonly RequestMessage[],
  skill: ToolSdkSchema,
  render: typeof renderToolsSdk,
): boolean {
  const sdk = systemSources(messages).sections.get('tools:sdk')?.text
  if (!sdk || !isSkillLoader(skill)) return false
  // The runtime and bash examples affect the introduction, not the per-tool blocks.
  const empty = render([])
  const single = render([skill])
  if (!single.startsWith(empty) || single === empty || !sdk.startsWith(empty.split('\n', 1)[0]!)) return false
  const parts = sdk.split(single.slice(empty.length))
  return parts.length === 2 && (parts[1] === '' || parts[1]!.startsWith('\n\n'))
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
