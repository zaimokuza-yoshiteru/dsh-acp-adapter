import { randomUUID } from 'node:crypto'
import { RUN_CODE_NAME } from '@deepseek-ai/dsh-tools'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import { isToolFileLabel } from '../../contract/tool-files.ts'
import { maxProgramCalls, type AcpProgramCalls } from '../../contract/program-calls.ts'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { fileVersionIssue, incompatibleDaemon } from './tool-notice.ts'

const PROGRAM_RECEIPT = 'zaimokuza.dsh/program-call'

/** A Host-only property: JSON received from an ACP peer cannot supply this symbol. */
export const hostProgramCalls = Symbol('dsh-acp-program-calls')

type ProgramTool = typeof RUN_CODE_NAME | 'cua_run_code'
export function isProgramTool(name: string): name is ProgramTool {
  return name === RUN_CODE_NAME || name === 'cua_run_code'
}

interface ProgramReceipt {
  readonly toolName: ProgramTool
  readonly program: AcpProgramCalls
}

/** Each committed Host program may be identified by exactly one ACP call in this prompt. */
export class ProgramCallReceipts {
  private readonly issued = new Map<string, ProgramReceipt & { claimedBy?: string }>()
  private readonly roots = new Map<string, { name: ProgramTool; receipt?: string } | null>()

  clear(): void {
    this.issued.clear()
    this.roots.clear()
  }

  issue(
    toolName: ProgramTool,
    rootCallId: string,
    events: readonly SessionEvent[],
  ): Record<string, string> | undefined {
    if (this.issued.size >= 256) return
    // The native tree keeps first-appearance order when asynchronous result logging settles out of order.
    const children = new Map<string, AcpProgramCalls['calls'][number] | undefined>()
    let omitted = 0
    for (const event of events) {
      if (event.type !== 'tool/ptc-dispatch-start' && event.type !== 'tool/ptc-dispatch') continue
      if (event.data.rootCallId !== rootCallId) continue
      const id = event.data.subCallId
      if (!children.has(id)) {
        if (children.size >= maxProgramCalls) {
          if (event.type === 'tool/ptc-dispatch') omitted++
          continue
        }
        children.set(id, undefined)
      }
      if (event.type === 'tool/ptc-dispatch-start') continue
      const data = event.data
      if (data.name.length > 128) return
      const path = ['read', 'write', 'edit'].includes(data.name)
        ? (plainToolRecord(data.meta)?.path ?? plainToolRecord(data.arguments)?.file_path)
        : undefined
      const file = typeof path === 'string' ? path.split(/[\\/]/).at(-1) : undefined
      const issue = data.isError && fileVersionIssue(data.name, data.error)
      children.set(id, {
        parentCallId: data.parentCallId,
        callId: data.subCallId,
        name: data.name,
        ...(isToolFileLabel(file) && { file }),
        isError: data.isError,
        ...(issue && { fileVersionIssue: issue }),
        // A program may catch this failure. Keep a display flag on the child, never its error details.
        ...(data.isError &&
          data.error &&
          incompatibleDaemon(data.error.name, data.error.code) && {
            daemonIncompatible: true,
          }),
        seq: event.seq,
        time: event.time,
      })
    }
    // Keep a connected prefix within the journal envelope, leaving space for
    // the root. A later settlement never displaces its earlier parent.
    const calls: AcpProgramCalls['calls'][number][] = []
    let remaining = 12_288
    for (const child of children.values()) {
      if (!child) return
      remaining -= JSON.stringify(child).length + 1
      if (remaining < 0) {
        omitted += children.size - calls.length
        break
      }
      calls.push(child)
    }
    if (calls.length === 0) return
    const receipt = randomUUID()
    this.issued.set(receipt, { toolName, program: { rootCallId, calls, ...(omitted && { omitted }) } })
    return { [PROGRAM_RECEIPT]: receipt }
  }

  // A tool's identity and its receipt can arrive in separate ACP updates.
  // null invalidates a previously rendered tree. Absence leaves it alone.
  claim(toolCallId: string, rawOutput: unknown, reported?: string | null): ProgramReceipt | null | undefined {
    if (!toolCallId) return
    const prior = this.roots.get(toolCallId)
    if (prior === null) return
    if (reported !== undefined) {
      if (reported === null || !isProgramTool(reported) || (prior && prior.name !== reported)) {
        this.roots.set(toolCallId, null)
        return prior?.receipt ? null : undefined
      }
      if (!prior) this.roots.set(toolCallId, { name: reported })
    }
    const payload = plainToolRecord(rawOutput)
    const result = payload?.error === null ? plainToolRecord(payload.result) : payload
    const receipt = plainToolRecord(result?._meta)?.[PROGRAM_RECEIPT]
    if (typeof receipt !== 'string') return
    const entry = this.issued.get(receipt)
    if (!entry || (entry.claimedBy !== undefined && entry.claimedBy !== toolCallId)) return
    if ((reported ?? prior?.name ?? entry.toolName) !== entry.toolName) return
    if (prior?.receipt !== undefined && prior.receipt !== receipt) return
    entry.claimedBy = toolCallId
    this.roots.set(toolCallId, { name: entry.toolName, receipt })
    return { toolName: entry.toolName, program: entry.program }
  }
}
