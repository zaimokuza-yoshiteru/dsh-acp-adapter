import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import { isAnonymousCodeBuddyLaunch } from '../contract/codebuddy-profile.ts'
import { plainToolRecord, qualifiedMcpTool } from './mcp-tool.ts'
import type { AcpAgentId, AcpStubAgentConfig } from '../contract/agent-config.ts'

/** CodeBuddy resets its remote session after cancelling a prompt. The shared
 * runtime still owns cancellation, replacement, and durable binding updates. */
export function codebuddySessionOptions(
  runtime: AcpAgentId | undefined,
  profile?: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'>,
): { refreshSessionAfterCancelledPrompt?: (agentName: string | undefined) => boolean } {
  if (runtime !== undefined && runtime !== 'codebuddy') return {}
  if (!profile && !runtime) return {}
  return {
    // Older explicitly configured wrappers may omit agentInfo. This fallback is specific to restoring
    // after Stop; model switching and tool interpretation still require a verified launch or named peer.
    refreshSessionAfterCancelledPrompt: (agentName) =>
      (agentName === undefined && runtime === 'codebuddy') || isCodeBuddyConnection(profile, agentName),
  }
}

/** Handshake identity also covers manually configured generic profiles. */
export function isCodeBuddyPeer(agentName: string | undefined): boolean {
  return agentName === 'codebuddy-code'
}

/** An empty result marks a conflicting or incomplete wrapper, preventing fallback to a remembered presentation. */
export function codeBuddyDeferredInput(
  call: ToolCallUpdate,
  serverName: string,
):
  | {
      tool?: string
      params?: Record<string, unknown>
    }
  | undefined {
  const input = plainToolRecord(call.rawInput)
  if (call.name !== 'DeferExecuteTool' && !(input && Object.hasOwn(input, 'toolName'))) return undefined
  const tool = qualifiedMcpTool(serverName, input?.toolName)
  const params = plainToolRecord(input?.params)
  if (tool === undefined || params === undefined) return {}
  if (call.name != null && call.name !== 'DeferExecuteTool' && qualifiedMcpTool(serverName, call.name) !== tool)
    return {}
  return { tool, params }
}

/** For preflight, a deferred request must contain only the named tool and its arguments. */
export function exactCodeBuddyDeferredArguments(call: ToolCallUpdate, serverName: string, tool: string) {
  const input = plainToolRecord(call.rawInput)
  if (!input || Object.keys(input).length !== 2 || !Object.hasOwn(input, 'toolName') || !Object.hasOwn(input, 'params'))
    return
  if (Object.keys(call._meta ?? {}).some((key) => key !== 'codebuddy.ai/toolName')) return
  const deferred = codeBuddyDeferredInput(call, serverName)
  if (deferred?.tool === tool) return deferred.params
}

/** The CLI can identify a native tool separately from the displayed ACP name. */
export function codeBuddyConflictsWithTool(call: ToolCallUpdate, serverName: string, tool: string): boolean {
  const meta = call._meta
  if (!meta) return false
  if (Object.hasOwn(meta, 'is_mcp_tool_call') && meta.is_mcp_tool_call !== true) return true
  if (!Object.hasOwn(meta, 'codebuddy.ai/toolName')) return false
  const name = meta['codebuddy.ai/toolName']
  if (name === 'DeferExecuteTool') return codeBuddyDeferredInput(call, serverName)?.tool !== tool
  return qualifiedMcpTool(serverName, name) !== tool
}

export function isCodeBuddyConnection(
  profile: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'> | undefined,
  agentName: string | undefined,
): boolean {
  return (
    (profile?.runtime === undefined || profile.runtime === 'codebuddy') &&
    (agentName === undefined ? isAnonymousCodeBuddyLaunch(profile) : isCodeBuddyPeer(agentName))
  )
}

/** CodeBuddy marks a finished Bash process completed even when the command failed. */
export function codeBuddyBashFailed(call: ToolCallUpdate): boolean {
  if (call.status !== 'completed' || call._meta?.['codebuddy.ai/toolName'] !== 'Bash') return false
  const exitCode = plainToolRecord(call._meta['codebuddy.ai/rawResponse'])?.exitCode
  return typeof exitCode === 'number' && Number.isSafeInteger(exitCode) && exitCode !== 0
}
