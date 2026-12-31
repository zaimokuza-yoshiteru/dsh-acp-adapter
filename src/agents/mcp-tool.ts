import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import { devinMcpDispatch } from './devin.ts'

/** Peer-specific evidence bound to a tool call in the current prompt. A missing name
 * means the peer supplied conflicting or incomplete identity for that operation. */
export interface CorrelatedMcpIdentity {
  readonly source: 'devin-meta'
  readonly qualifiedName?: string
}

/** Wire evidence is accepted only from ordinary ACP JSON objects. */
export function plainToolRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null ? (value as Record<string, unknown>) : undefined
}

export function qualifiedMcpTool(serverName: string, value: unknown): string | undefined {
  const prefix = `mcp__${serverName}__`
  return typeof value === 'string' && value.startsWith(prefix) ? value.slice(prefix.length) : undefined
}

/** Presentation only. A dispatch marker makes fields opaque, never a verified tool or a grant. */
export function mcpDispatchHint(profile: string | undefined, call: ToolCallUpdate): boolean {
  if (!profile) return false
  const qualified = (name: unknown) => typeof name === 'string' && /^mcp__\S+__\S+$/u.test(name)
  const meta = call._meta
  if (qualified(call.name) || meta?.is_mcp_tool_call === true) return true
  if (profile === 'devin') return devinMcpDispatch(call)
  if (profile === 'claude') return qualified(plainToolRecord(meta?.claudeCode)?.toolName)
  if (profile === 'codebuddy') {
    const name = meta?.['codebuddy.ai/toolName']
    const input = plainToolRecord(call.rawInput)
    const deferred =
      call.name === 'DeferExecuteTool' ||
      name === 'DeferExecuteTool' ||
      (call.name == null && !!plainToolRecord(input?.params))
    return qualified(name) || (deferred && qualified(input?.toolName))
  }
  return false
}
