import type { ToolCallBlock } from '@deepseek-ai/dsh-client-ui-chat/client'
import { forkDisplayCopy } from '../../contract/fork-messages.ts'

/** Preserve the native call tree and raw results. Only adapter-owned directory denials have display copy. */
export function createForkToolDisplay(resolveLanguage: () => 'zh' | 'en') {
  const cache = { en: new WeakMap<ToolCallBlock, ToolCallBlock>(), zh: new WeakMap<ToolCallBlock, ToolCallBlock>() }
  const directoryError = (code: string | undefined) =>
    code === 'ACP_WORKING_DIRECTORY_UNSUPPORTED' || code === 'ACP_WORKING_DIRECTORY_UNAVAILABLE'
  const prefix = 'Error: '

  function localize(block: ToolCallBlock, language: 'zh' | 'en'): ToolCallBlock {
    const previous = cache[language].get(block)
    if (previous !== undefined) return previous
    let result = block
    if ('kind' in block && block.isError && directoryError(block.error?.code) && block.content.length === 1) {
      const part = block.content[0]
      if (part?.type === 'text' && part.text.startsWith(prefix)) {
        const copy = forkDisplayCopy(block.error?.code, part.text.slice(prefix.length))
        if (copy !== undefined) result = { ...block, content: [{ ...part, text: copy[language] }] }
      }
    }
    if (block.subCalls.length > 0) {
      const children = block.subCalls.map((child) => localize(child, language))
      if (children.some((child, index) => child !== block.subCalls[index])) result = { ...result, subCalls: children }
    }
    cache[language].set(block, result)
    return result
  }

  return (block: ToolCallBlock): ToolCallBlock =>
    block.subCalls.length > 0 || ('kind' in block && directoryError(block.error?.code))
      ? localize(block, resolveLanguage())
      : block
}
