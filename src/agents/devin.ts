import type { Implementation, ToolCallUpdate } from '@agentclientprotocol/sdk'
import { matchesAgentPeer } from '../contract/agent-peer.ts'
import type { CorrelatedMcpIdentity } from './mcp-tool.ts'

/** Devin's MCP notification identifies the operation. Its separate approval names the
 * permission rule. Neither the display title nor a standing server rule identifies a call. */
export function devinPermissionIdentity(
  peer: Implementation | null | undefined,
  previous: ToolCallUpdate | undefined,
  request: ToolCallUpdate,
): CorrelatedMcpIdentity | undefined {
  const rule = request._meta?.['cognition.ai/permissionRule']
  if (!matchesAgentPeer('devin', peer) || typeof rule !== 'string' || !rule.startsWith('mcp__')) return
  const meta = previous?._meta
  const matches =
    previous?.toolCallId === request.toolCallId &&
    previous.status !== 'completed' &&
    previous.status !== 'failed' &&
    request.status !== 'completed' &&
    request.status !== 'failed' &&
    meta?.['cognition.ai/eventType'] === 'mcp_tool_call' &&
    meta['cognition.ai/toolName'] === rule &&
    (meta['cognition.ai/inferenceToolName'] === undefined || meta['cognition.ai/inferenceToolName'] === rule) &&
    (previous.name == null || previous.name === rule) &&
    (request._meta?.['cognition.ai/toolName'] === undefined || request._meta['cognition.ai/toolName'] === rule) &&
    (request._meta?.['cognition.ai/inferenceToolName'] === undefined ||
      request._meta['cognition.ai/inferenceToolName'] === rule) &&
    (request._meta?.['cognition.ai/eventType'] === undefined ||
      request._meta['cognition.ai/eventType'] === 'mcp_tool_call')
  return matches ? { source: 'devin-meta', qualifiedName: rule } : { source: 'devin-meta' }
}

/** A reported MCP action needs a registered Host tool before AI can answer for it. */
export function isDevinMcpRequest(peer: Implementation | null | undefined, call: ToolCallUpdate): boolean {
  return matchesAgentPeer('devin', peer) && devinMcpDispatch(call)
}

export function devinMcpDispatch(call: ToolCallUpdate): boolean {
  const meta = call._meta
  return (
    meta?.['cognition.ai/eventType'] === 'mcp_tool_call' ||
    devinTitledTool(call.title) !== undefined ||
    [
      call.name,
      meta?.['cognition.ai/permissionRule'],
      meta?.['cognition.ai/toolName'],
      meta?.['cognition.ai/inferenceToolName'],
    ].some((name) => typeof name === 'string' && name.startsWith('mcp__'))
  )
}

/** Devin's separate model sessions permit bounded parallel discovery. */
export const devinModelProbeOptions = {
  probeModelConfigOptions: true,
  probeModelConfigConcurrency: 8,
} as const

/** Publish large directories early only for the negotiated Devin peer. */
export function isLargeDevinCatalog(peer: Implementation | null | undefined, distinctModels: number): boolean {
  return distinctModels > 64 && matchesAgentPeer('devin', peer)
}

/** Devin retains large discovery results in its own files, outside DSH tool output. */
export const devinToolDiscoveryInstructions =
  'To discover this server’s tools, use mcp_list_tools. If Devin saves the catalog to an overflow file, use Devin’s built-in grep to locate the needed definitions and read to inspect bounded sections of that exact returned file. Use those native tools directly. Never use exec, shell commands or DSH file tools to inspect the catalog. Your native tool permissions still apply. Use the discovered DSH tools through this MCP connection.'

/** Devin may identify an MCP call by its exact server-qualified display title. */
export function devinTitledTool(title: unknown): string | undefined {
  if (typeof title !== 'string') return undefined
  const match = /^(?:Calling|Called) (.+) from dsh$/.exec(title)
  return match?.[0] === title ? match[1] : undefined
}

/** Only a plain native tool name can appear in the title-match audit indicator. */
export function devinToolTitleHint(title: unknown): string | undefined {
  const name = devinTitledTool(title)
  return name !== undefined && /^[a-zA-Z0-9_]+$/.test(name) ? name : undefined
}
