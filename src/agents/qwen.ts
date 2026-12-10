import type { CorrelatedMcpIdentity } from './mcp-tool.ts'
import type { ToolCallUpdate } from '@agentclientprotocol/sdk'

/** Qwen publishes reasoning choices only after selecting the corresponding model.
 * @deprecated Retained until the next RC. */
export function qwenHasModelSpecificConfiguration(agentName: string | undefined): boolean {
  return agentName === 'qwen-code'
}

/** Qwen first opens a generic tool_call. The permission RPC names the specific MCP operation
 * before its display update arrives. Bind that RPC to the still-active call in this prompt.
 * @deprecated Qwen-specific permission correlation is retained until the next RC. */
export function qwenPermissionIdentity(
  agentName: string | undefined,
  previous: ToolCallUpdate | undefined,
  request: ToolCallUpdate,
): CorrelatedMcpIdentity | undefined {
  if (agentName !== 'qwen-code' || request._meta?.toolName === undefined) return
  const qualified = request._meta.toolName
  if (
    typeof qualified !== 'string' ||
    !qualified.startsWith('mcp__') ||
    previous?.toolCallId !== request.toolCallId ||
    previous.status === 'completed' ||
    previous.status === 'failed' ||
    request.status === 'completed' ||
    request.status === 'failed' ||
    (previous._meta?.toolName !== 'tool_call' && previous._meta?.toolName !== qualified) ||
    (previous.name != null && previous.name !== qualified)
  )
    return { source: 'qwen-meta' }
  return { source: 'qwen-meta', qualifiedName: qualified }
}
