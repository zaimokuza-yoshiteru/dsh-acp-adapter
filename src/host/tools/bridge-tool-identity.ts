import type * as acp from '@agentclientprotocol/sdk'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AcpPermissionCheck } from '../../domain/policy/permission-check.ts'
import type { AcpMcpLease } from '../../runtime/session/mcp-lease.ts'
import type { ToolDirectoryOwner } from './tool-directory-owner.ts'
import { antigravityFileTarget } from './antigravity.ts'
import { rejectPermissionOnce } from '../../domain/policy/permissions.ts'
import { antigravityDirectTool, antigravityTitledTool, antigravityToolIdentity } from '../../agents/antigravity.ts'
import {
  codeBuddyConflictsWithTool,
  codeBuddyDeferredInput,
  exactCodeBuddyDeferredArguments,
} from '../../agents/codebuddy.ts'
import { codexMcpInput, codexElicitationTool, codexConflictsWithTool } from '../../agents/codex.ts'
import { devinTitledTool, devinToolTitleHint } from '../../agents/devin.ts'
import { plainToolRecord, qualifiedMcpTool, type CorrelatedMcpIdentity } from '../../agents/mcp-tool.ts'

/** Resolve wire evidence against the advertised directory of this specific connection. */
export function bridgeToolIdentity(
  wireProfile: string | undefined,
  serverName: string,
  definitions: ReadonlyMap<string, ToolDefinition>,
  directory: ToolDirectoryOwner,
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
    add(qualifiedMcpTool(serverName, peerIdentity?.qualifiedName))
    add(qualifiedMcpTool(serverName, call._meta?.['cognition.ai/toolName']))
    add(qualifiedMcpTool(serverName, plainToolRecord(call._meta?.claudeCode)?.toolName))
    const input = plainToolRecord(call.rawInput)
    if (wireProfile === 'devin') {
      add(qualifiedMcpTool(serverName, call._meta?.['cognition.ai/permissionRule']))
      add(qualifiedMcpTool(serverName, call._meta?.['cognition.ai/inferenceToolName']))
    }
    if (wireProfile === 'codebuddy') {
      add(qualifiedMcpTool(serverName, input?.toolName))
      add(qualifiedMcpTool(serverName, call._meta?.['codebuddy.ai/toolName']))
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
      if (mcp?.server === serverName) add(mcp.tool)
      if (input?.ServerName === serverName || mcp?.server === serverName || missingServer) {
        // A conflicting lazy title can identify a second local target for
        // revocation. An unrelated server's unqualified title cannot.
        if (call.title?.startsWith('MCP Tool ')) add(call.title.slice('MCP Tool '.length))
        if (call.name !== 'call_mcp_tool') add(call.name)
      }
    }
    return targets
  }
  const inspectPermission: NonNullable<AcpMcpLease['inspectPermission']> = async (request, peerIdentity) => {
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
        meta?.toolName != null ||
        call._meta?.['cognition.ai/toolName'] != null ||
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
    if (ambiguous?.size === 0)
      return { ...facts, reason: 'identity-unmatched', ...((identity.ambiguous || conflict) && { ambiguous: true }) }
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
    const verified =
      !conflict &&
      source !== undefined &&
      source !== 'devin-title' &&
      source !== 'antigravity-title' &&
      // Presentation unwraps params. Never drop additional approval context.
      (source !== 'codebuddy-deferred-input' ||
        exactCodeBuddyDeferredArguments(call, serverName, definition.name) !== undefined) &&
      !(wireProfile === 'codebuddy' && codeBuddyConflictsWithTool(call, serverName, definition.name)) &&
      !(wireProfile === 'codex' && codexConflictsWithTool(call, serverName, definition.name))
    directory.capturePermission(
      request,
      captured,
      verified ? definition : ambiguousTargets(call, titleName, peerIdentity).add(definition),
    )
    return {
      ...facts,
      toolName: definition.name,
      reason: 'approval-required',
      ...(verified && { verifiedToolName: definition.name }),
    }
  }
  return { identityOf, definitionOf, elicitationTarget, inspectPermission }
}
