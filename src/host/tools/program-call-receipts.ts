import { randomUUID } from 'node:crypto'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import type { AcpProgramCalls } from '../../contract/program-calls.ts'
import { plainToolRecord } from '../../agents/mcp-tool.ts'

const PROGRAM_RECEIPT = 'zaimokuza.dsh/program-call'

/** A Host-only property: JSON received from an ACP peer cannot supply this symbol. */
export const hostProgramCalls = Symbol('dsh-acp-program-calls')

/** Each committed Host program may be identified by exactly one ACP call in this prompt. */
export class ProgramCallReceipts {
  private readonly issued = new Map<string, { program: AcpProgramCalls; claimedBy?: string }>()
  private readonly claimed = new Map<string, string>()

  clear(): void {
    this.issued.clear()
    this.claimed.clear()
  }

  issue(rootCallId: string, events: readonly SessionEvent[]): Record<string, string> | undefined {
    if (this.issued.size >= 256) return
    // The native tree keeps first-appearance order when asynchronous result logging settles out of order.
    const children = new Map<string, AcpProgramCalls['calls'][number] | undefined>()
    for (const event of events) {
      if (event.type !== 'tool/ptc-dispatch-start' && event.type !== 'tool/ptc-dispatch') continue
      if (event.data.rootCallId !== rootCallId) continue
      const id = event.data.subCallId
      if (!children.has(id)) {
        if (children.size >= 32) return
        children.set(id, undefined)
      }
      if (event.type === 'tool/ptc-dispatch-start') continue
      const data = event.data
      if (data.name.length > 128) return
      children.set(id, {
        parentCallId: data.parentCallId,
        callId: data.subCallId,
        name: data.name,
        isError: data.isError,
        seq: event.seq,
        time: event.time,
      })
    }
    const calls = [...children.values()].filter((child) => child !== undefined)
    if (calls.length === 0 || calls.length !== children.size) return
    const receipt = randomUUID()
    this.issued.set(receipt, { program: { rootCallId, calls } })
    return { [PROGRAM_RECEIPT]: receipt }
  }

  claim(toolCallId: string, rawOutput: unknown): AcpProgramCalls | undefined {
    const payload = plainToolRecord(rawOutput)
    const result = payload?.error === null ? plainToolRecord(payload.result) : payload
    const receipt = plainToolRecord(result?._meta)?.[PROGRAM_RECEIPT]
    if (!toolCallId || typeof receipt !== 'string') return
    const entry = this.issued.get(receipt)
    if (!entry || (entry.claimedBy !== undefined && entry.claimedBy !== toolCallId)) return
    const prior = this.claimed.get(toolCallId)
    if (prior !== undefined && prior !== receipt) return
    entry.claimedBy = toolCallId
    this.claimed.set(toolCallId, receipt)
    return entry.program
  }
}
