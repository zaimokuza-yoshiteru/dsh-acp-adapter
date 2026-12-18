/** Workspace navigation for an independent session requested by this conversation. */
export interface AcpCreatedAgentSession {
  readonly sessionId: string
  readonly agent: string
  readonly model: string
  /** Display metadata only. Omitted when the original profile cannot be confirmed. */
  readonly profileMatches?: boolean
}
