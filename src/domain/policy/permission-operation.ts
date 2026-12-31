import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import { isCommandOperation } from '../../contract/review-operation-detail.ts'

export interface PermissionOperation {
  readonly channel: 'shell' | 'generic-mcp' | 'other'
  readonly displayKind: ToolCallUpdate['kind']
}

/** A transport execute envelope says nothing about a verified MCP tool's arguments. */
export function permissionOperation(
  call: ToolCallUpdate,
  verifiedToolName?: string,
  hint?: 'mcp' | 'native-kind',
): PermissionOperation {
  if (verifiedToolName === undefined) {
    if (hint === 'mcp' && (call.kind == null || call.kind === 'execute' || call.kind === 'other'))
      return { channel: 'generic-mcp', displayKind: 'other' }
    // A peer with its own native signatures already classified the command.
    if (isCommandOperation(call.kind, hint === 'native-kind' ? undefined : call.name))
      return { channel: 'shell', displayKind: 'execute' }
    return { channel: 'other', displayKind: call.kind }
  }
  switch (verifiedToolName) {
    case 'bash':
    case 'pwsh':
      return { channel: 'shell', displayKind: 'execute' }
    case 'read':
    case 'read_image':
      return { channel: 'other', displayKind: 'read' }
    case 'edit':
    case 'write':
    case 'str_replace_editor':
    case 'apply_patch':
      return { channel: 'other', displayKind: 'edit' }
    case 'terminal_send':
    case 'subagent':
    case 'subagent_fork':
    case 'subagent_oar':
    case 'send_message':
      return { channel: 'other', displayKind: 'other' }
    case 'glob':
    case 'grep':
      return { channel: 'generic-mcp', displayKind: 'search' }
    case 'web_search':
    case 'web_fetch':
      return { channel: 'generic-mcp', displayKind: 'fetch' }
    default:
      return { channel: 'generic-mcp', displayKind: 'other' }
  }
}
