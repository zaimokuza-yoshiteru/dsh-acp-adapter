import { isDeepStrictEqual } from 'node:util'
import type { ToolCallUpdate, CreateElicitationRequest } from '@agentclientprotocol/sdk'
import { plainToolRecord } from './mcp-tool.ts'

/** Historical AIR forks are verified against this adapter, not a profile name. */
export function supportsCodexMessageFork(
  agent: { readonly name?: string; readonly version?: string } | null | undefined,
): boolean {
  return agent?.name === '@agentclientprotocol/codex-acp' && /^2\.6\.\d+$/.test(agent.version ?? '')
}

export function codexMessageForkMeta(messageId: string): Record<string, unknown> {
  return { jetbrains: { air: { fork: { version: 1, messageId } } } }
}

/** Codex exposes model-dependent reasoning choices; discovery remains serial. */
export const codexModelProbeOptions = {
  probeModelConfigOptions: true,
  probeModelConfigConcurrency: 1,
} as const

/** Codex and CodeBuddy may corroborate an MCP call with structured input. */
export function codexMcpInput(call: ToolCallUpdate, serverName: string): { tool?: string } | undefined {
  if (call._meta?.is_mcp_tool_call !== true) return undefined
  const input = plainToolRecord(call.rawInput)
  return input?.server === serverName && typeof input.tool === 'string' ? { tool: input.tool } : {}
}

export function codexElicitationTool(
  request: CreateElicitationRequest,
  call: ToolCallUpdate | undefined,
  serverName: string,
): string | undefined {
  const form = request as { toolCallId?: unknown }
  if (
    request.mode !== 'form' ||
    request._meta?.codex_approval_kind !== 'mcp_tool_call' ||
    call === undefined ||
    form.toolCallId === undefined ||
    call.toolCallId !== form.toolCallId
  )
    return undefined
  const tool = codexMcpInput(call, serverName)?.tool
  if (!tool || (call.name != null && call.name !== tool && call.name !== `mcp__${serverName}__${tool}`))
    return undefined
  if (call._meta?.claudeCode != null || call._meta?.['cognition.ai/toolName'] != null || call._meta?.mcp != null)
    return undefined
  return tool
}

/** Additional approval context, e.g. a connector or mandated reviewer, stays with the native form. */
export function codexElicitationPolicyAvailable(
  peer: string | undefined,
  params: CreateElicitationRequest,
  call: ToolCallUpdate,
): boolean {
  if (peer !== '@agentclientprotocol/codex-acp' || call.status === 'completed' || call.status === 'failed') return false
  if (!call._meta || Object.keys(call._meta).some((key) => key !== 'is_mcp_tool_call')) return false
  const meta = params._meta
  if (!meta || meta.codex_approval_kind !== 'mcp_tool_call') return false
  const recognized = [
    'codex_approval_kind',
    'persist',
    'tool_title',
    'tool_description',
    'tool_params',
    'tool_params_display',
  ]
  if (Object.keys(meta).some((key) => !recognized.includes(key))) return false
  const input = plainToolRecord(call.rawInput)
  return (
    input !== undefined &&
    call._meta.is_mcp_tool_call === true &&
    (!Object.hasOwn(meta, 'tool_params') || isDeepStrictEqual(meta.tool_params, input.arguments))
  )
}

export function codexConflictsWithTool(call: ToolCallUpdate, serverName: string, tool: string): boolean {
  const input = plainToolRecord(call.rawInput)
  return (
    (input !== undefined &&
      ((Object.hasOwn(input, 'server') && input.server !== serverName) ||
        (Object.hasOwn(input, 'tool') && input.tool !== tool))) ||
    (call._meta != null && Object.hasOwn(call._meta, 'is_mcp_tool_call') && call._meta.is_mcp_tool_call !== true)
  )
}
