/** Descriptor provider for local, read-only records of an external Agent's delegation. */
export const EXTERNAL_SUBAGENT_DESCRIPTOR_PROVIDER = 'dsh-acp-adapter'

/** Durable activity anchor shared by projection recovery and its partial SQLite index. */
export const EXTERNAL_SUBAGENT_ACTIVITY_ANCHOR = 'external-subagent-record'

export interface AcpExecutionView {
  /** Proven by this Session's own external-record descriptor, never an inherited prefix. */
  readonly externalSubagent: boolean
  /** An older remote execution selection still needs a current host choice. */
  readonly legacyToolEnvironment?: true | undefined
  /** Completed history with no recorded model request, including DeepSeek chat imports. */
  readonly completedWithoutModel?: true | undefined
  /** Own request, with ACP provenance when its single provider produced an ACP reply. */
  readonly ownModelRequest?: 'recorded' | 'acp' | undefined
  /** The latest automatic continuation only. Never a receipt for the interrupted input. */
  readonly autoResume?:
    { readonly provider: string; readonly status: 'pending' | 'delivered' | 'unconfirmed' } | undefined
  /** A claimed user input that the Agent has not received. */
  readonly unsentModelSwitch?:
    | {
        readonly failureSeq: number
        readonly modelConfirmation?: { readonly provider: string; readonly model: string } | undefined
      }
    | undefined
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    acpExecution: AcpExecutionView
  }
}
