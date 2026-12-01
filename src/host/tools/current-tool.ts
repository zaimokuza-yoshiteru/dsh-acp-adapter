import type { Context } from '@deepseek-ai/cordis'
import { ToolRegistryUnavailableError } from '@deepseek-ai/dsh-tools'

// Removing the selected root withdraws its whole MCP directory, including run_code.
export function currentTool(tools: Pick<Context['tools'], 'get'>, ...args: Parameters<Context['tools']['get']>) {
  try {
    return tools.get(...args)
  } catch (error) {
    if (error instanceof ToolRegistryUnavailableError) return undefined
    throw error
  }
}
