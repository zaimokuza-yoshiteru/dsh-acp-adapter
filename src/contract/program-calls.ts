// Also bounded by the activity redactor's maximum array length.
export const maxProgramCalls = 64

/** Compact display facts taken only from DSH's settled PTC dispatch events. */
export interface AcpProgramCalls {
  readonly rootCallId: string
  readonly omitted?: number
  readonly calls: readonly {
    readonly parentCallId: string
    readonly callId: string
    readonly name: string
    readonly file?: string
    readonly isError: boolean
    readonly daemonIncompatible?: true
    readonly fileVersionIssue?: 'unread' | 'conflict'
    readonly seq: number
    readonly time: number
  }[]
}
