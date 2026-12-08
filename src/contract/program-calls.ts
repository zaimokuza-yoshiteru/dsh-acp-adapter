/** Compact display facts taken only from DSH's settled PTC dispatch events. */
export interface AcpProgramCalls {
  readonly rootCallId: string
  readonly calls: readonly {
    readonly parentCallId: string
    readonly callId: string
    readonly name: string
    readonly isError: boolean
    readonly seq: number
    readonly time: number
  }[]
}
