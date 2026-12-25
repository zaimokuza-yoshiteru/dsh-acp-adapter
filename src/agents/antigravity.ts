import type { ToolCallUpdate } from '@agentclientprotocol/sdk'
import { plainToolRecord, qualifiedMcpTool } from './mcp-tool.ts'

/** Refined Antigravity wrapper's documented executable override. */
export const antigravityCompatibility = {
  executableOverrideEnv: 'REFINED_AGY_ACP_BIN',
  probeModelConfigOptions: true,
  // Adapter budget for serialized schemas, not an Agent limit or token estimate.
  eagerCatalogBytes: 32 * 1024,
} as const

/** Match only the observed Antigravity interaction transport signature; this is not permission authority. */
export function isAntigravityInteractionCall(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const call = value as Record<string, unknown>
  if (
    typeof call.toolCallId !== 'string' ||
    !/^interaction_[0-9a-f]{8}$/.test(call.toolCallId) ||
    typeof call.title !== 'string' ||
    call.title.trim() === '' ||
    call.name != null ||
    call.kind != null
  )
    return false

  const rawInput = call.rawInput
  if (typeof rawInput !== 'object' || rawInput === null || Array.isArray(rawInput)) return false
  const prototype = Object.getPrototypeOf(rawInput)
  if ((prototype !== Object.prototype && prototype !== null) || Reflect.ownKeys(rawInput).length !== 0) return false

  const meta = call._meta
  if (meta != null) {
    if (typeof meta !== 'object' || Array.isArray(meta)) return false
    const metadata = meta as Record<string, unknown>
    if (
      [
        'mcp',
        'is_mcp_tool_call',
        'server',
        'serverName',
        'tool',
        'toolName',
        'claudeCode',
        'cognition.ai/toolName',
      ].some((key) => key in metadata)
    )
      return false
  }
  return !['server', 'serverName', 'tool', 'toolName', 'mcp', 'is_mcp_tool_call'].some((key) => key in call)
}

// The nonce and tool names may both contain underscores. Never split or
// shorten the suffix before checking it against the live directory.
export function antigravityDirectTool(name: unknown, serverName: string): string | undefined {
  const prefix = `mcp_${serverName}_`
  return typeof name === 'string' && name.startsWith(prefix) ? name.slice(prefix.length) : undefined
}

function matchesToolInput(input: unknown, serverName: string, tool: string): boolean {
  const data = plainToolRecord(input)
  if (!data) return true
  return (
    (!Object.hasOwn(data, 'server') || data.server === serverName) &&
    (!Object.hasOwn(data, 'tool') || data.tool === tool) &&
    (!Object.hasOwn(data, 'serverName') || data.serverName === serverName) &&
    (!Object.hasOwn(data, 'toolName') || data.toolName === tool) &&
    (!Object.hasOwn(data, 'ServerName') || data.ServerName === serverName) &&
    (!Object.hasOwn(data, 'ToolName') || data.ToolName === tool)
  )
}

function isSafeAntigravityMeta(meta: unknown): boolean {
  if (meta === undefined) return true
  const metadata = plainToolRecord(meta)
  if (metadata === undefined) return false
  return Object.entries(metadata).every(([key, value]) => {
    if (key === 'is_mcp_tool_call') return value === true
    if (key === 'antigravity') {
      const agy = plainToolRecord(value)
      return (
        agy !== undefined && !['mcp', 'server', 'serverName', 'tool', 'toolName'].some((k) => Object.hasOwn(agy, k))
      )
    }
    return false
  })
}

/** Recognize Antigravity lazy-loaded MCP tool wrappers without trusting conflicting claims. */
export function antigravityDeferredInput(
  call: ToolCallUpdate,
  serverName: string,
): { tool?: string; args?: Record<string, unknown> } | undefined {
  const input = plainToolRecord(call.rawInput)
  if (call.name !== 'call_mcp_tool' && !(input && Object.hasOwn(input, 'ServerName'))) return undefined
  if (input?.ServerName !== serverName || typeof input.ToolName !== 'string' || input.ToolName.length === 0) return {}
  const tool = input.ToolName
  const args = input.Arguments === undefined ? {} : plainToolRecord(input.Arguments)
  if (args === undefined) return {}
  const nameMatches =
    call.name == null ||
    call.name === 'call_mcp_tool' ||
    call.name === tool ||
    antigravityDirectTool(call.name, serverName) === tool ||
    call.name === `mcp__${serverName}__${tool}` ||
    call.name === `${serverName}_${tool}`
  if (!nameMatches || call.title !== `MCP Tool ${tool}`) return {}
  return { tool, args }
}

/** Require an exact deferred wrapper envelope with no extra fields or conflicting metadata. */
export function exactAntigravityDeferredArguments(
  call: ToolCallUpdate,
  serverName: string,
  tool: string,
): Record<string, unknown> | undefined {
  const input = plainToolRecord(call.rawInput)
  if (!input || !Object.hasOwn(input, 'ServerName') || !Object.hasOwn(input, 'ToolName')) return undefined
  if (Object.keys(input).some((key) => key !== 'ServerName' && key !== 'ToolName' && key !== 'Arguments'))
    return undefined
  if (Object.hasOwn(input, 'Arguments') && plainToolRecord(input.Arguments) === undefined) return undefined
  if (!isSafeAntigravityMeta(call._meta)) return undefined
  const deferred = antigravityDeferredInput(call, serverName)
  return deferred?.tool === tool && deferred.args !== undefined ? deferred.args : undefined
}

/** A direct call needs the exact name and Run title, or an independently valid MCP envelope. */
export function antigravityToolIdentity(
  call: ToolCallUpdate,
  serverName: string,
): {
  tool?: string
  source?: 'antigravity-meta' | 'antigravity-deferred-input' | 'name'
} {
  if (isAntigravityInteractionCall(call)) return {}
  const metadata = plainToolRecord(call._meta)
  const mcp = plainToolRecord(metadata?.mcp)
  const hasMetadataIdentity =
    metadata !== undefined &&
    ['mcp', 'is_mcp_tool_call', 'server', 'serverName', 'tool', 'toolName'].some((key) => Object.hasOwn(metadata, key))
  const direct = antigravityDirectTool(call.name, serverName)
  if (metadata === undefined || mcp === undefined) {
    if (
      direct &&
      call.title === `Run ${call.name}` &&
      isSafeAntigravityMeta(call._meta) &&
      matchesToolInput(call.rawInput, serverName, direct)
    )
      return { tool: direct, source: 'name' }
    const deferred = antigravityDeferredInput(call, serverName)
    if (deferred !== undefined) {
      if (deferred.tool !== undefined && isSafeAntigravityMeta(call._meta))
        return { tool: deferred.tool, source: 'antigravity-deferred-input' }
      return { source: 'antigravity-deferred-input' }
    }
    return {
      ...(call.name == null ? {} : { source: 'name' }),
      ...(hasMetadataIdentity ? { source: 'antigravity-meta' } : {}),
    }
  }

  const server = mcp.server
  const tool = mcp.tool
  if (typeof server !== 'string' || server.length === 0 || server !== serverName) return { source: 'antigravity-meta' }
  if (typeof tool !== 'string' || tool.length === 0) return { source: 'antigravity-meta' }
  const metaMatches = (record: Record<string, unknown>, key: string, expected: string): boolean =>
    !Object.hasOwn(record, key) || record[key] === expected
  const nameMatches =
    call.name == null ||
    call.name === tool ||
    direct === tool ||
    call.name === `mcp__${serverName}__${tool}` ||
    call.name === `${serverName}_${tool}`
  const claudeCode = plainToolRecord(metadata.claudeCode)
  const claudeIdentityValid =
    !Object.hasOwn(metadata, 'claudeCode') ||
    (claudeCode !== undefined &&
      Object.hasOwn(claudeCode, 'toolName') &&
      qualifiedMcpTool(serverName, claudeCode.toolName) === tool &&
      (!Object.hasOwn(claudeCode, 'mcpServer') || plainToolRecord(claudeCode.mcpServer)?.name === serverName))
  const devinIdentityValid =
    !Object.hasOwn(metadata, 'cognition.ai/toolName') ||
    qualifiedMcpTool(serverName, metadata['cognition.ai/toolName']) === tool

  if (
    !nameMatches ||
    !matchesToolInput(call.rawInput, serverName, tool) ||
    (call.title != null &&
      (direct !== undefined || call.title.startsWith('Run mcp_') || call.title.startsWith(serverName + '_')) &&
      antigravityTitledTool(call.title, serverName) !== tool) ||
    Object.hasOwn(metadata, 'codebuddy.ai/toolName') ||
    (Object.hasOwn(metadata, 'is_mcp_tool_call') && metadata.is_mcp_tool_call !== true) ||
    !metaMatches(metadata, 'server', server) ||
    !metaMatches(metadata, 'serverName', server) ||
    !metaMatches(metadata, 'tool', tool) ||
    !metaMatches(metadata, 'toolName', tool) ||
    !metaMatches(mcp, 'serverName', server) ||
    !metaMatches(mcp, 'toolName', tool) ||
    !claudeIdentityValid ||
    !devinIdentityValid
  )
    return { source: 'antigravity-meta' }
  return { tool, source: 'antigravity-meta' }
}

/** An unqualified title may identify a presentation row, never a permission. */
export function antigravityTitledTool(title: unknown, serverName: string): string | undefined {
  if (typeof title === 'string' && title.startsWith('Run mcp_'))
    return antigravityDirectTool(title.slice(4), serverName)
  const prefix = `${serverName}_`
  return typeof title === 'string' && title.startsWith(prefix) ? title.slice(prefix.length) : undefined
}

export function antigravityPresentationTool(call: ToolCallUpdate, serverName: string): string | undefined {
  // A Run title alone may fence revocation but must not become a bare policy tool.
  if (call.title?.startsWith('Run mcp_')) return
  const name = antigravityTitledTool(call.title, serverName)
  return name !== undefined &&
    (call.name == null ||
      call.name === name ||
      call.name === `mcp__${serverName}__${name}` ||
      call.name === `${serverName}_${name}`)
    ? name
    : undefined
}
