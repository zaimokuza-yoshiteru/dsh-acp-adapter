import type { AuthMethod, ContentBlock, ToolCallUpdate } from '@agentclientprotocol/sdk'
import { singleTargetPathKeys } from '../contract/operation-fields.ts'
import { plainToolRecord, qualifiedMcpTool } from './mcp-tool.ts'

export interface AntigravityIdentity {
  descriptorId: unknown
  runtime: unknown
  agent?: { readonly name?: string; readonly version?: string } | undefined
  protocolVersion?: number | undefined
}

export function antigravityCandidate(identity: AntigravityIdentity): boolean {
  const v = identity.agent?.version
  if (
    identity.descriptorId !== 'antigravity' ||
    identity.runtime !== 'antigravity' ||
    identity.protocolVersion !== 1 ||
    identity.agent?.name !== 'Antigravity ACP Server' ||
    !v ||
    v.length > 256
  )
    return false
  const parsed = /^1\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(v)
  return !!parsed && (Number(parsed[1]) > 5 || (parsed[1] === '5' && Number(parsed[2]) >= 28))
}

export function antigravityPeer(
  identity: AntigravityIdentity | undefined,
  live: {
    readonly agentInfo?: { readonly name?: string; readonly version?: string } | null | undefined
    readonly protocolVersion?: number | undefined
    readonly agentCapabilities?: import('@agentclientprotocol/sdk/unstable').AgentCapabilities | undefined
  },
): boolean {
  return (
    !!identity &&
    antigravityCandidate(identity) &&
    live.protocolVersion === 1 &&
    live.agentInfo?.name === identity.agent?.name &&
    live.agentInfo?.version === identity.agent?.version &&
    live.agentCapabilities?.sessionCapabilities?.fork != null &&
    live.agentCapabilities.loadSession === true
  )
}

// agy 1.5.30 can terminate successfully with only this notice. Match the entire
// assistant reply, never a fragment inside a normal response or tool output.
export function antigravityVerificationNotice() {
  const notice = '⚠ Verification Required'
  let text: string | undefined = ''
  return {
    observe(content: ContentBlock) {
      if (text === undefined) return
      text = content.type === 'text' && text.length + content.text.length <= 80 ? text + content.text : undefined
    },
    matches: () => text?.trim() === notice,
  }
}

/** Refined Antigravity wrapper's documented executable override. */
export const antigravityCompatibility = {
  authMethod: 'oauth-personal',
  executableOverrideEnv: 'REFINED_AGY_ACP_BIN',
  probeModelConfigOptions: true,
  // Adapter budget for serialized schemas, not an Agent limit or token estimate.
  eagerCatalogBytes: 32 * 1024,
} as const

/** Use the same target for display and approval. Never overwrite a conflicting wire alias. */
export function antigravityFileTarget(name: unknown, rawInput: unknown): { path?: string; conflict?: true } {
  if (name !== 'read' && name !== 'edit') return {}
  const input = plainToolRecord(rawInput)
  if (!input) return {}
  const keys =
    name === 'read'
      ? ['path', 'file_path', 'AbsolutePath', 'absolute_path']
      : ['path', 'file_path', 'TargetFile', 'target_file']
  const path = keys
    .map((key) => input[key])
    .find((value): value is string => typeof value === 'string' && value.length > 0)
  if (path === undefined) return {}
  // Other display aliases can contradict a target but cannot establish one.
  return singleTargetPathKeys.some((key) => Object.hasOwn(input, key) && input[key] !== path)
    ? { conflict: true }
    : { path }
}

// Presentation only. A wire name may explain an ambiguity, never authorize a tool.
export function antigravityPathConflict(call: ToolCallUpdate): boolean {
  const input = plainToolRecord(call.rawInput)
  const wrapped = typeof input?.ToolName === 'string' && Object.hasOwn(input, 'Arguments')
  const name = wrapped ? input.ToolName : /(?:^|_)(read|edit)$/.exec(call.name ?? '')?.[1]
  return antigravityFileTarget(name, wrapped ? input.Arguments : input).conflict === true
}

export function supportsPersonalOAuth(methods: readonly AuthMethod[]): boolean {
  return methods.some(
    (method) => method.id === antigravityCompatibility.authMethod && !('type' in method && method.type === 'terminal'),
  )
}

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

// Native Auto has already handed the operation back to a person. Older agy versions
// can use the same fallback reason for an explicit Ask and a default prompt.
// Inspect both wire locations before an external rule or reviewer can answer.
export function antigravityEscalated(meta: unknown): boolean {
  const agy = plainToolRecord(plainToolRecord(meta)?.antigravity)
  const review = plainToolRecord(agy?.autoReview)
  return review?.decision === 'escalated' || review?.escalated === true
}

// These names can only reject inconsistent identity evidence. They grant no permissions.
const boardReads = new Set([
  'taskboard_list',
  'taskboard_get',
  'taskboard_comments',
  'list_agents',
  'team_task_list',
  'team_task_get',
])

// A command or file operation cannot be a board query, even when MCP
// metadata claims a live name. Check before presentation changes the kind.
function conflictsWithBoardRead(call: ToolCallUpdate, tool: string, args: unknown): boolean {
  if (!boardReads.has(tool)) return false
  if (call.kind != null && call.kind !== 'execute' && call.kind !== 'other') return true
  if (args === undefined) return false
  const data = plainToolRecord(args)
  return (
    !data ||
    ['CommandLine', 'commandLine', 'command', 'AbsolutePath', 'TargetFile', 'TargetContent', 'CodeContent'].some(
      (key) => Object.hasOwn(data, key),
    )
  )
}

function matchesToolInput(input: unknown, serverName: string, tool: string): boolean {
  const data = plainToolRecord(input)
  if (!data) return true
  return (
    (!Object.hasOwn(data, 'server') || data.server === serverName) &&
    (!Object.hasOwn(data, 'tool') || data.tool === tool) &&
    (!Object.hasOwn(data, 'serverName') || data.serverName === serverName) &&
    (!Object.hasOwn(data, 'toolName') || data.toolName === tool)
  )
}

function isAntigravityReviewMeta(value: unknown): boolean {
  const agy = plainToolRecord(value)
  // The review result is informational. Never accept another tool or server claim here.
  return agy !== undefined && Object.keys(agy).every((key) => key === 'autoReview')
}

function isSafeAntigravityMeta(meta: unknown): boolean {
  if (meta === undefined) return true
  const metadata = plainToolRecord(meta)
  if (metadata === undefined) return false
  return Object.entries(metadata).every(([key, value]) => {
    if (key === 'is_mcp_tool_call') return value === true
    return key === 'antigravity' && isAntigravityReviewMeta(value)
  })
}

const mcpKeys = new Set([
  'server',
  'serverName',
  'ServerName',
  'tool',
  'toolName',
  'ToolName',
  'mcp',
  'is_mcp_tool_call',
  'Arguments',
  'claudeCode',
])

function isMcpIdentityKey(key: string): boolean {
  return mcpKeys.has(key) || key.startsWith('cognition.ai/') || key.startsWith('codebuddy.ai/')
}

/** Restore the native AGY execution kind without rewriting any argument or MCP envelope. */
export function nativeAntigravityPermission(call: ToolCallUpdate): ToolCallUpdate {
  const input = plainToolRecord(call.rawInput)
  const bash = call.name === 'bash' && call.kind === 'other'
  const unnamed = call.name == null && call.kind == null && typeof input?.CommandLine === 'string'
  if (!bash && !unnamed) return call
  if (
    call.title?.startsWith('MCP Tool ') ||
    call.title?.startsWith('Run mcp_') ||
    call.title?.startsWith('mcp_') ||
    call.title === 'Run call_mcp_tool' ||
    call.title === 'call_mcp_tool' ||
    call.title?.startsWith('dshteam_') ||
    [input, call._meta].some((record) => record && Object.keys(record).some(isMcpIdentityKey))
  )
    return call
  return { ...call, kind: 'execute' }
}

function deferredEnvelope(input: Record<string, unknown> | undefined) {
  if (
    !input ||
    !Object.hasOwn(input, 'ServerName') ||
    typeof input.ServerName !== 'string' ||
    !input.ServerName.trim() ||
    !Object.hasOwn(input, 'ToolName') ||
    typeof input.ToolName !== 'string' ||
    !input.ToolName ||
    input.ToolName.trim() !== input.ToolName ||
    Object.keys(input).some((key) => key !== 'ServerName' && key !== 'ToolName' && key !== 'Arguments')
  )
    return
  const explicit = Object.hasOwn(input, 'Arguments')
  const args = explicit ? plainToolRecord(input.Arguments) : {}
  if (args) return { server: input.ServerName, tool: input.ToolName, args, explicit }
}

/** Display only. Foreign dispatches carry data even when the transport kind is execute. */
export function antigravityMcpDispatch(call: ToolCallUpdate): boolean {
  if (call._meta?.is_mcp_tool_call === true || plainToolRecord(call._meta?.mcp)) return true
  if (call.name?.startsWith('mcp_') && call.title === `Run ${call.name}`) return true
  if (call.name === 'call_mcp_tool') return true
  const envelope = deferredEnvelope(plainToolRecord(call.rawInput))
  return (
    envelope !== undefined &&
    call.title === `MCP Tool ${envelope.tool}` &&
    (call.name == null || (call.name === envelope.tool && envelope.explicit))
  )
}

/** A snapshot may supply context for display, never the request's required arguments. */
export function hasDirectAntigravityArguments(call: ToolCallUpdate, tool: string): boolean {
  return call.title === `MCP Tool ${tool}` && Object.hasOwn(plainToolRecord(call.rawInput) ?? {}, 'Arguments')
}

/** A malformed wrapper can fence a local tool, but cannot fall through to a
 * direct name or metadata claim. Never unwrap partial approval context. */
function antigravityDeferredInput(
  call: ToolCallUpdate,
  serverName: string,
): { tool?: string; args?: Record<string, unknown>; ambiguous?: true } | undefined {
  const input = plainToolRecord(call.rawInput)
  if (
    call.name !== 'call_mcp_tool' &&
    !(input && ['ServerName', 'ToolName', 'Arguments'].some((key) => Object.hasOwn(input, key)))
  )
    return undefined
  const malformed = call.name === 'call_mcp_tool' ? { ambiguous: true as const } : {}
  const envelope = deferredEnvelope(input)
  if (!envelope || !isSafeAntigravityMeta(call._meta)) return malformed
  const { tool, args, server } = envelope
  const nameMatches =
    call.name == null ||
    call.name === 'call_mcp_tool' ||
    call.name === tool ||
    antigravityDirectTool(call.name, serverName) === tool ||
    call.name === `mcp__${serverName}__${tool}` ||
    call.name === `${serverName}_${tool}`
  if (!nameMatches || call.title !== `MCP Tool ${tool}`) return malformed
  if (boardReads.has(tool) && (!envelope.explicit || conflictsWithBoardRead(call, tool, args)))
    return { ambiguous: true }
  // Another DSH connection cannot lend its identity to this request.
  // Unrelated MCP servers keep their own policy.
  if (server !== serverName) return server.startsWith('dshteam_') ? { ambiguous: true } : {}
  return { tool, args }
}

/** Match a deferred envelope before considering a direct name or MCP metadata. */
export function antigravityToolIdentity(
  call: ToolCallUpdate,
  serverName: string,
): {
  tool?: string
  source?: 'antigravity-meta' | 'antigravity-deferred-input' | 'name'
  args?: Record<string, unknown>
  ambiguous?: true
} {
  if (isAntigravityInteractionCall(call)) return {}
  const deferred = antigravityDeferredInput(call, serverName)
  if (deferred !== undefined) return { source: 'antigravity-deferred-input', ...deferred }
  if (call.name == null && call.title?.startsWith('MCP Tool ') && call._meta?.mcp === undefined)
    return { ambiguous: true }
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
      !conflictsWithBoardRead(call, direct, call.rawInput) &&
      matchesToolInput(call.rawInput, serverName, direct)
    )
      return { tool: direct, source: 'name' }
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
    conflictsWithBoardRead(call, tool, call.rawInput) ||
    !matchesToolInput(call.rawInput, serverName, tool) ||
    (call.title != null &&
      (direct !== undefined || call.title.startsWith('Run mcp_') || call.title.startsWith(serverName + '_')) &&
      antigravityTitledTool(call.title, serverName) !== tool) ||
    (call.title?.startsWith('MCP Tool ') && call.title !== `MCP Tool ${tool}`) ||
    (Object.hasOwn(metadata, 'antigravity') && !isAntigravityReviewMeta(metadata.antigravity)) ||
    ['codebuddy.ai/toolName', 'cognition.ai/permissionRule', 'cognition.ai/inferenceToolName'].some((key) =>
      Object.hasOwn(metadata, key),
    ) ||
    (Object.hasOwn(metadata, 'is_mcp_tool_call') && metadata.is_mcp_tool_call !== true) ||
    !metaMatches(metadata, 'server', server) ||
    !metaMatches(metadata, 'serverName', server) ||
    !metaMatches(metadata, 'tool', tool) ||
    !metaMatches(metadata, 'toolName', tool) ||
    !metaMatches(metadata, 'ServerName', server) ||
    !metaMatches(metadata, 'ToolName', tool) ||
    !metaMatches(mcp, 'ServerName', server) ||
    !metaMatches(mcp, 'ToolName', tool) ||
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
