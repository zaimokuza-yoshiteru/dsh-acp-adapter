/** Durable ACP dispatch facts shared by the runtime and the sidecar decoder. */
export type DispatchState = 'dispatch-uncertain' | 'settled'

export type DispatchProvenance = {
  readonly turn: number
  readonly step: number
  readonly startSeq: number
  readonly endSeq: number | null
  readonly anchorMessageId: string
  readonly acceptedMessageIds: readonly string[]
  /** Absent on dispatch rows written before bounded filtering provenance. */
  readonly historyBindingKey?: string
  readonly projectionFiltered?: boolean
  /** Model confirmed on this ACP prompt's final lease before the dispatch attempt. */
  readonly confirmedAgentModel?: string
}

export interface DispatchRecord {
  readonly key: string
  readonly dshSessionId: string
  readonly provider: string
  readonly model: string
  readonly state: DispatchState
  readonly createdAt: number
  readonly settledAt?: number
  readonly provenance?: DispatchProvenance
}
