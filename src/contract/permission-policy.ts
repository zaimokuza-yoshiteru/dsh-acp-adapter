import type * as acp from '@agentclientprotocol/sdk'
import type { Agent } from '@deepseek-ai/dsh-agent'

/** A policy can decide only this request; standing grants remain human choices. */
export type AcpExternalPolicyOutcome = 'allow-once' | 'deny-once' | 'not-applicable' | 'cancelled' | 'failed'

export interface AcpExternalPolicyExplanation {
  readonly decision: AcpExternalPolicyOutcome
  /** Short, user-facing explanation. Providers must omit secrets and private reasoning. */
  readonly reason?: string
}
export type AcpExternalPolicyDecision = AcpExternalPolicyOutcome | AcpExternalPolicyExplanation

/** Snapshot the provider result once. Malformed integrations must fail closed. */
export function readExternalPolicyDecision(value: unknown): AcpExternalPolicyExplanation {
  const fields = typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined
  const decision = fields === undefined ? value : Object.hasOwn(fields, 'decision') ? fields.decision : undefined
  const reason = fields?.reason
  if (
    (decision !== 'allow-once' &&
      decision !== 'deny-once' &&
      decision !== 'not-applicable' &&
      decision !== 'cancelled' &&
      decision !== 'failed') ||
    (reason !== undefined && typeof reason !== 'string')
  )
    return { decision: 'failed' }
  return reason === undefined ? { decision } : { decision, reason }
}

/** Read-only JSON facts received from the external Agent. */
export type AcpPermissionFacts<T> = T extends object ? { readonly [Key in keyof T]: AcpPermissionFacts<T[Key]> } : T

/**
 * Host-local facts for an explicitly registered, non-interactive policy.
 * `agent` is the original executing Agent, not the parent displaying a card.
 * Its object identity is live; only the ACP JSON facts are cloned and frozen.
 */
export interface AcpExternalPolicyRequest {
  readonly agent: Agent
  readonly requestId: string
  /** Adapter-resolved runtime profile, or generic when unavailable; not a configured profile ID. */
  readonly profile: string
  /** Definition on the current DSH bridge, verified for this request. */
  readonly dshTool?: {
    readonly name: string
    /** Live DSH membership, when the executor belongs to a team or a local subagent tree. */
    readonly team?: { readonly rootSessionId: string; readonly role: 'lead' | 'teammate' }
  }
  /** Kind on this permission request, before streaming context or verified tool classification. */
  readonly transportKind?: acp.ToolCallUpdate['kind']
  readonly params: AcpPermissionFacts<acp.RequestPermissionRequest>
  readonly signal?: AbortSignal
}

/** Unmodified Codex approval form and its live, same-ID tool announcement. */
export interface AcpElicitationPolicyRequest extends Omit<
  AcpExternalPolicyRequest,
  'profile' | 'params' | 'dshTool' | 'transportKind'
> {
  readonly profile: 'codex'
  readonly dshTool: NonNullable<AcpExternalPolicyRequest['dshTool']>
  readonly params: AcpPermissionFacts<acp.CreateElicitationRequest>
  readonly toolCall: AcpPermissionFacts<acp.ToolCallUpdate>
}

/** The official agy CLI reports the operation before creating an ACP permission request. */
export interface AcpPreToolPolicyRequest {
  readonly agent: Agent
  readonly profile: 'antigravity'
  readonly params: AcpPermissionFacts<{ sessionId: string; toolCall: acp.ToolCallUpdate }>
  readonly signal: AbortSignal
}

export type AcpPreToolPolicyDecision = 'not-applicable' | { readonly decision: 'deny-once'; readonly reason: string }
