import type * as acp from '@agentclientprotocol/sdk'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { conflictingFileTargets } from '../../contract/operation-fields.ts'
import type { AcpPermissionCheck } from '../../domain/policy/permission-check.ts'
import { permissionEvidence, type AcpMcpLease, type PermissionInspection } from '../../runtime/session/mcp-lease.ts'
import type { ToolDirectoryOwner } from './tool-directory-owner.ts'
import { rejectPermissionOnce } from '../../domain/policy/permissions.ts'
import {
  antigravityFileTarget,
  antigravityDirectTool,
  antigravityTitledTool,
  hasDirectAntigravityArguments,
  antigravityToolIdentity,
} from '../../agents/antigravity.ts'
import {
  codeBuddyConflictsWithTool,
  codeBuddyDeferredInput,
  exactCodeBuddyDeferredArguments,
} from '../../agents/codebuddy.ts'
import {
  codexMcpInput,
  codexElicitationTool,
  codexConflictsWithTool,
  exactCodexMcpArguments,
} from '../../agents/codex.ts'
import { devinTitledTool, devinToolTitleHint } from '../../agents/devin.ts'
import { plainToolRecord, qualifiedMcpTool, type CorrelatedMcpIdentity } from '../../agents/mcp-tool.ts'

/**
 * Preserve the Antigravity kinds understood by existing policy plugins.
 * The activity renderer uses the same classification, never the reverse:
 * permission decisions must not read remembered names or consume receipts.
 */
export function antigravityToolKind(
  name: string,
  deferred: boolean,
  kind: acp.ToolCallUpdate['kind'],
): acp.ToolCallUpdate['kind'] {
  if (name === 'bash' || name === 'pwsh' || name.startsWith('terminal_')) return 'execute'
  if (name === 'read' || name === 'read_image') return 'read'
  if (name === 'edit' || name === 'write' || name === 'str_replace_editor' || (deferred && name === 'apply_patch'))
    return 'edit'
  if (name === 'glob' || name === 'grep') return 'search'
  if (name === 'web_fetch' || name === 'web_search') return 'fetch'
  return deferred && kind === 'execute' ? 'other' : kind
}

// A second peer's explicit MCP claim can disqualify a target, never establish it.
// Do not interpret application arguments as transport fields without a dispatch marker.
function secondaryTargets(call: acp.ToolCallUpdate) {
  const meta = call._meta
  const input = meta?.is_mcp_tool_call === true ? plainToolRecord(call.rawInput) : undefined
  return {
    qualified: [
      meta?.['codebuddy.ai/toolName'],
      meta?.['cognition.ai/permissionRule'],
      meta?.['cognition.ai/inferenceToolName'],
    ].filter((name): name is string => typeof name === 'string' && name.startsWith('mcp__')),
    pairs: [plainToolRecord(meta?.mcp), input].filter(
      (entry): entry is Record<string, unknown> => !!entry && ('server' in entry || 'tool' in entry),
    ),
  }
}

/** Resolve wire evidence against the advertised directory of this specific connection. */
export function bridgeToolIdentity(
  wireProfile: string | undefined,
  serverName: string,
  definitions: ReadonlyMap<string, ToolDefinition>,
  directory: ToolDirectoryOwner,
  presentTeam: (call: acp.ToolCallUpdate, definition: ToolDefinition) => acp.ToolCallUpdate = (call) => call,
) {
  const identityOf = (
    call: acp.ToolCallUpdate,
    peerIdentity?: CorrelatedMcpIdentity,
  ): {
    tool?: string
    source?: AcpPermissionCheck['identitySource']
    args?: Record<string, unknown>
    ambiguous?: true
  } => {
    if (wireProfile === 'antigravity') return antigravityToolIdentity(call, serverName)
    const meta = plainToolRecord(call._meta?.claudeCode)
    // Foreign labels can contradict another claim, never identify a local tool.
    if (wireProfile !== 'claude' && (meta?.toolName != null || meta?.mcpServer != null))
      return { source: 'claude-meta' }
    if (wireProfile !== 'devin' && (peerIdentity || call._meta?.['cognition.ai/toolName'] != null))
      return { source: 'devin-meta' }
    const candidates: Array<{ tool: string | undefined; source: AcpPermissionCheck['identitySource'] }> = []
    if (peerIdentity)
      candidates.push({ tool: qualifiedMcpTool(serverName, peerIdentity.qualifiedName), source: peerIdentity.source })
    const deferred = wireProfile === 'codebuddy' ? codeBuddyDeferredInput(call, serverName) : undefined
    if (deferred) candidates.push({ tool: deferred.tool, source: 'codebuddy-deferred-input' })
    if (wireProfile === 'codex' || wireProfile === 'codebuddy') {
      const input = codexMcpInput(call, serverName)
      if (input) candidates.push({ tool: input.tool, source: 'codex-input' })
    }
    if (meta?.toolName != null)
      candidates.push({ tool: qualifiedMcpTool(serverName, meta.toolName), source: 'claude-meta' })
    if (call._meta?.['cognition.ai/toolName'] != null)
      candidates.push({ tool: qualifiedMcpTool(serverName, call._meta['cognition.ai/toolName']), source: 'devin-meta' })
    if (typeof call.name === 'string' && call.name.startsWith('mcp__'))
      candidates.push({ tool: qualifiedMcpTool(serverName, call.name), source: 'name' })
    // Only runtime-specific, complete labels identify a server. A bare native
    // name alone never grants approval; Devin may also repeat the exact native
    // name alongside its complete server label, which must agree byte-for-byte.
    const title = wireProfile === 'devin' ? devinTitledTool(call.title) : undefined
    if (candidates.length === 0 && title !== undefined && (call.name == null || call.name === title))
      candidates.push({ tool: title, source: 'devin-title' })
    const first = candidates[0]
    if (first === undefined) return call.name == null ? {} : { source: 'name' }
    // A CodeBuddy connection may also send ordinary ACP-qualified calls; keep
    // that pre-existing exact-name path. Codex metadata alone is not a
    // substitute for CodeBuddy's deferred envelope on this runtime.
    if (
      wireProfile === 'codebuddy' &&
      deferred === undefined &&
      !candidates.some((candidate) => candidate.source === 'name')
    )
      return { source: first.source }
    if (
      first.tool === undefined ||
      (title !== undefined && title !== first.tool) ||
      (meta && Object.hasOwn(meta, 'mcpServer') && plainToolRecord(meta.mcpServer)?.name !== serverName) ||
      candidates.some((candidate) => candidate.tool !== first.tool) ||
      (call.name != null &&
        call.name !== first.tool &&
        qualifiedMcpTool(serverName, call.name) !== first.tool &&
        !(wireProfile === 'codebuddy' && deferred !== undefined && call.name === 'DeferExecuteTool'))
    )
      return { source: first.source }
    return { tool: first.tool, source: first.source }
  }
  const definitionOf = (call: acp.ToolCallUpdate, peerIdentity?: CorrelatedMcpIdentity): ToolDefinition | undefined => {
    const tool = identityOf(call, peerIdentity).tool
    return tool === undefined ? undefined : definitions.get(tool)
  }
  const elicitationTarget = (request: acp.CreateElicitationRequest, call: acp.ToolCallUpdate | undefined) => {
    const tool = wireProfile === 'codex' ? codexElicitationTool(request, call, serverName) : undefined
    return tool === undefined ? undefined : definitions.get(tool)
  }
  // An incomplete envelope can identify this connection without proving a tool.
  // Keep all local claims revocable. None can provide authority for a grant.
  const ambiguousTargets = (
    call: acp.ToolCallUpdate,
    title: string | undefined,
    peerIdentity?: CorrelatedMcpIdentity,
  ): Set<ToolDefinition> => {
    const targets = new Set<ToolDefinition>()
    const add = (name: unknown) => {
      const target = typeof name === 'string' ? definitions.get(name) : undefined
      if (target) targets.add(target)
    }
    add(title)
    add(qualifiedMcpTool(serverName, call.name))
    if (wireProfile === 'claude' || wireProfile === 'antigravity')
      add(qualifiedMcpTool(serverName, plainToolRecord(call._meta?.claudeCode)?.toolName))
    if (wireProfile === 'devin' || wireProfile === 'antigravity') {
      add(qualifiedMcpTool(serverName, peerIdentity?.qualifiedName))
      add(qualifiedMcpTool(serverName, call._meta?.['cognition.ai/toolName']))
    }
    const input = plainToolRecord(call.rawInput)
    const secondary = secondaryTargets(call)
    for (const name of secondary.qualified) add(qualifiedMcpTool(serverName, name))
    for (const entry of secondary.pairs) if (entry.server === serverName) add(entry.tool)
    if (wireProfile === 'codebuddy') {
      add(qualifiedMcpTool(serverName, input?.toolName))
    }
    if (wireProfile === 'codex' || wireProfile === 'codebuddy' || wireProfile === 'antigravity') {
      if (input?.server === serverName) add(input.tool)
    }
    if (wireProfile === 'antigravity') {
      add(antigravityDirectTool(call.name, serverName))
      add(antigravityTitledTool(call.name, serverName))
      if (input?.serverName === serverName) add(input.toolName)
      const missingServer =
        call.name === 'call_mcp_tool' && (typeof input?.ServerName !== 'string' || !input.ServerName.trim())
      if (input?.ServerName === serverName || missingServer) add(input?.ToolName)
      const mcp = plainToolRecord(call._meta?.mcp)
      if (input?.ServerName === serverName || mcp?.server === serverName || missingServer) {
        // A conflicting lazy title can identify a second local target for
        // revocation. An unrelated server's unqualified title cannot.
        if (call.title?.startsWith('MCP Tool ')) add(call.title.slice('MCP Tool '.length))
        if (call.name !== 'call_mcp_tool') add(call.name)
      }
    }
    return targets
  }
  const inspectPermission: NonNullable<AcpMcpLease['inspectPermission']> = async (
    request,
    peerIdentity,
    directCall = request.toolCall,
  ) => {
    directory.clearPermission(request)
    const captured = directory.capturePrompt()
    const capturedPrompt = captured.signal
    const call = request.toolCall
    const identity = identityOf(call, peerIdentity)
    const meta = plainToolRecord(call._meta?.claudeCode)
    const source = identity.source
    const titleName =
      wireProfile === 'devin'
        ? devinToolTitleHint(call.title)
        : wireProfile === 'antigravity'
          ? antigravityTitledTool(call.title, serverName)
          : undefined
    const facts: Omit<AcpPermissionCheck, 'reason'> = {
      ...(source === undefined ? {} : { identitySource: source }),
      structuredIdentityPresent:
        call.name != null ||
        (wireProfile === 'claude' && meta?.toolName != null) ||
        (wireProfile === 'devin' && call._meta?.['cognition.ai/toolName'] != null) ||
        source === 'codex-input' ||
        source === 'codebuddy-deferred-input' ||
        source === 'antigravity-deferred-input' ||
        source === 'antigravity-meta',
      titleMatchesCurrentTool: titleName !== undefined && definitions.has(titleName),
    }
    // This lease owns only its advertised DSH tools. A native Agent tool has
    // the ACP prompt/connection lifetime even when an unrelated Host tool
    // registration has retired this bridge. A matching DSH title remains
    // ambiguous evidence and must not bypass the bridge's liveness fence.
    const ambiguous = identity.tool === undefined ? ambiguousTargets(call, titleName, peerIdentity) : undefined
    const conflict =
      wireProfile === 'antigravity' &&
      antigravityFileTarget(identity.tool ?? call.name, identity.args ?? call.rawInput).conflict
    if (ambiguous?.size === 0) {
      // Native Claude and Devin tools also use these metadata keys. Only a
      // qualified MCP claim requires human review in the absence of a target.
      const unverifiedMcp = [
        call.name,
        meta?.toolName,
        call._meta?.['cognition.ai/toolName'],
        call._meta?.['cognition.ai/permissionRule'],
        call._meta?.['cognition.ai/inferenceToolName'],
      ].some((value) => typeof value === 'string' && value.startsWith('mcp__'))
      return {
        ...facts,
        reason: 'identity-unmatched',
        ...((identity.ambiguous || conflict) && { ambiguous: true }),
        ...(unverifiedMcp && { unverifiedMcp: true as const }),
      }
    }
    if (!directory.isLive()) return { ...facts, reason: 'inactive-connection' }
    if (capturedPrompt === undefined || capturedPrompt.aborted) return { ...facts, reason: 'inactive-prompt' }
    if (ambiguous) {
      directory.capturePermission(request, captured, ambiguous)
      return { ...facts, reason: 'identity-unmatched' }
    }
    // A tool on our server with an unknown name cannot execute, even after approval.
    const definition = identity.tool === undefined ? undefined : definitions.get(identity.tool)
    if (!definition) return { ...facts, reason: 'invalid-tool-name', response: rejectPermissionOnce(request) }
    // The tool was replaced or revoked after this connection advertised it.
    // Approval could not make it executable, so refuse this one request and
    // leave the connection's remaining tools usable.
    if (!directory.isDefinitionLive(definition))
      return {
        ...facts,
        toolName: definition.name,
        reason: 'invalid-tool-name',
        response: rejectPermissionOnce(request),
      }
    const wrapped =
      source === 'codebuddy-deferred-input'
        ? exactCodeBuddyDeferredArguments(call, serverName, definition.name)
        : wireProfile === 'codex' && definition.name === 'apply_patch'
          ? exactCodexMcpArguments(call, serverName, definition.name)
          : identity.args
    const secondary = secondaryTargets(call)
    const mismatched =
      secondary.qualified.some((name) => qualifiedMcpTool(serverName, name) !== definition.name) ||
      secondary.pairs.some(({ server, tool }) => server !== serverName || tool !== definition.name)
    const raw = plainToolRecord(call.rawInput)
    const operands = wrapped ?? (source === 'codex-input' ? plainToolRecord(raw?.arguments) : undefined)
    // Activity can display omitted Arguments as {}, but approval requires the complete wire envelope.
    const verified =
      !conflict &&
      !mismatched &&
      !conflictingFileTargets(definition.name, raw, operands) &&
      (source !== 'antigravity-deferred-input' || hasDirectAntigravityArguments(directCall, definition.name)) &&
      source !== undefined &&
      source !== 'devin-title' &&
      source !== 'antigravity-title' &&
      (source !== 'codebuddy-deferred-input' || wrapped !== undefined) &&
      !(wireProfile === 'codebuddy' && codeBuddyConflictsWithTool(call, serverName, definition.name)) &&
      !(wireProfile === 'codex' && codexConflictsWithTool(call, serverName, definition.name))
    directory.capturePermission(
      request,
      captured,
      verified ? definition : ambiguousTargets(call, titleName, peerIdentity).add(definition),
    )
    const inspection: PermissionInspection = {
      ...facts,
      toolName: definition.name,
      reason: 'approval-required',
      ...(verified && { verifiedToolName: definition.name }),
    }
    if (verified) {
      const name = definition.name
      // Preserve the policy's exact envelope semantics (including non-patch
      // Codex requests). Never synthesize path aliases from activity output.
      const kind =
        name === 'apply_patch' && call.kind !== 'execute'
          ? 'edit'
          : wireProfile === 'antigravity'
            ? antigravityToolKind(name, source === 'antigravity-deferred-input', call.kind)
            : name === 'bash'
              ? 'execute'
              : call.kind
      const effective: acp.ToolCallUpdate = {
        ...call,
        name,
        title: name,
        ...(wrapped && { rawInput: wrapped }),
        ...(kind !== undefined && { kind }),
      }
      Object.defineProperty(inspection, permissionEvidence, {
        value: Object.freeze({
          call: presentTeam(effective, definition),
          ...(wrapped && { wrappedArguments: wrapped }),
        }),
      })
    }
    return inspection
  }
  return { identityOf, definitionOf, elicitationTarget, inspectPermission }
}
