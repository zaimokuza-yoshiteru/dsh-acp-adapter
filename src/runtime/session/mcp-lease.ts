import type { CorrelatedMcpIdentity } from '../../agents/mcp-tool.ts'
import type * as acp from '@agentclientprotocol/sdk'
import type { AcpPatchTarget, AcpPermissionFeedback } from '../../domain/policy/permissions.ts'
import type { AcpPermissionCheck } from '../../domain/policy/permission-check.ts'
import type { AcpHostToolControlOutcome } from '../../contract/tool-control-outcome.ts'

/** Local to the checked request. Never serialize tool arguments into the bridge audit. */
export const permissionEvidence = Symbol('permission-evidence')

export interface PermissionInspection extends AcpPermissionCheck {
  /** Conflicting declarations can require a human even without a local tool to revoke. */
  readonly ambiguous?: true
  readonly [permissionEvidence]?: {
    readonly call: acp.ToolCallUpdate
    readonly wrappedArguments?: Record<string, unknown>
  }
  /** An explicit MCP claim without a matching local target cannot grant identity. */
  readonly unverifiedMcp?: true
  /** Only a live definition with matching structured MCP identity qualifies. */
  readonly verifiedToolName?: string
  readonly response?: acp.RequestPermissionResponse
}

export interface WorktreeRefusal extends AcpPermissionFeedback {
  /** Notify only after audit and the final owner/target checks. */
  notify(): void
}

export type AcpHostSettlementFailure =
  | 'ACP_HOST_TOOL_RECONCILIATION_REQUIRED'
  | 'ACP_HOST_TOOL_NOT_DISPATCHED'
  | 'ACP_HOST_GENERATION_STILL_ACTIVE'
  | 'ACP_HOST_FEEDBACK_COMMIT_FAILED'

export class AcpHostSettlementError extends Error {
  readonly code: AcpHostSettlementFailure
  readonly remoteOutcomeKnown: boolean | undefined
  readonly remoteResponse: acp.PromptResponse | undefined
  constructor(
    code: AcpHostSettlementFailure,
    options?: {
      readonly remoteOutcomeKnown?: boolean
      readonly remoteResponse?: acp.PromptResponse
    },
  ) {
    super(code)
    this.code = code
    this.remoteOutcomeKnown = options?.remoteOutcomeKnown
    this.remoteResponse = options?.remoteResponse
    this.name = 'AcpHostSettlementError'
  }
}

/** A host capability scoped to one ACP connection and its active prompt. */
export interface AcpMcpLease {
  readonly signal: AbortSignal
  /** Run-local HMAC alias exposed only to the opt-in live-test trace sink. */
  readonly diagnosticLeaseId?: string
  readonly instructions?: string
  readonly servers: readonly acp.McpServer[]
  /** Current, unambiguous Host definitions covered by this project's explicit OpenCode choices. */
  openCodeProjectToolNames?(): readonly string[]
  /** A withdrawn directory must be rebuilt between prompts, even if the same names return. */
  needsRefresh?(): boolean
  /** Host-only evidence callback for a successful native teammate report in this prompt. */
  beginPrompt(
    signal: AbortSignal,
    onTeamReport?: () => void,
    adapterPromptOrdinal?: number,
    onTurnConcluded?: () => void,
    bodySignal?: AbortSignal,
    onSuccessfulToolResult?: () => void,
  ): void
  endPrompt(options?: {
    readonly stopReason?: string
    readonly externallyAborted?: boolean
    readonly remoteOutcomeKnown?: boolean
  }): void
  /** Wait for the generation just closed by endPrompt; it never admits new work. */
  drainPrompt?(): Promise<void>
  /** Retry only locally retained feedback; never reexecute the Host tool. */
  flushHostFeedback?(): Promise<void>
  hasPendingCalls?(): boolean
  hasUncommittedFeedback?(): boolean
  hasRetainedFeedback?(): boolean
  waitForCallsSettled?(): Promise<void>
  inspectPermission?(
    request: acp.RequestPermissionRequest,
    peerIdentity?: CorrelatedMcpIdentity,
    /** Fields present on this permission request before merging streaming updates. */
    directCall?: acp.ToolCallUpdate,
  ): Promise<PermissionInspection> | PermissionInspection
  /** Only for verified DSH apply_patch calls with direct permission arguments. */
  inspectPatch?(
    call: acp.ToolCallUpdate,
    wrapped?: Record<string, unknown>,
  ):
    | {
        readonly denial?: AcpPermissionFeedback
        readonly ambiguous?: true
        readonly humanReviewOnly?: true
        readonly arguments?: Record<string, unknown>
        readonly targets?: readonly AcpPatchTarget[]
      }
    | undefined
  /** Only after the live ACP connection confirms it cannot fork. */
  worktreeRefusal?(name: 'enter_worktree' | 'exit_worktree', call: acp.ToolCallUpdate): WorktreeRefusal | undefined
  /** Captured target/prompt lifetime while an approval decision is pending. */
  permissionSignal?(request: acp.RequestPermissionRequest): AbortSignal | undefined
  /** Revalidate the captured target after audit or a manual answer. */
  validatePermissionDecision?(request: acp.RequestPermissionRequest, peerIdentity?: CorrelatedMcpIdentity): boolean
  /** Capture the target, prompt, and Host admission of a Codex tool approval once. */
  elicitationSignal?(
    request: acp.CreateElicitationRequest,
    toolCall: acp.ToolCallUpdate | undefined,
  ): AbortSignal | undefined
  /** Revalidate the captured approval without rebinding it to a newer Host step. */
  validateElicitationDecision?(
    request: acp.CreateElicitationRequest,
    toolCall: acp.ToolCallUpdate | undefined,
  ): boolean | undefined
  elicitationToolName?(
    request: acp.CreateElicitationRequest,
    toolCall: acp.ToolCallUpdate | undefined,
  ): string | undefined
  presentTool?(toolCall: acp.ToolCallUpdate): acp.ToolCallUpdate
  /** Host-proven non-execution for an exactly correlated tool reply, not a successful tool result. */
  toolControlOutcome?(toolCallId: string): AcpHostToolControlOutcome | undefined
  close(graceMs?: number): Promise<void>
}
