import { codexClockValue } from '../contract/codex-failure.ts'
import { isDeepStrictEqual } from 'node:util'
import type { ToolCallUpdate, CreateElicitationRequest } from '@agentclientprotocol/sdk'
import { conflictingFileTargets } from '../contract/operation-fields.ts'
import { plainToolRecord } from './mcp-tool.ts'

/** Identifies the AIR wire format only. Each historical child still needs replay verification. */
export function isCodexMessageForkPeer(
  agent: { readonly name?: string; readonly version?: string } | null | undefined,
): boolean {
  return agent?.name === '@agentclientprotocol/codex-acp'
}

export function codexMessageForkMeta(messageId: string): Record<string, unknown> {
  return { jetbrains: { air: { fork: { version: 1, messageId } } } }
}

// Recognize the retry suffix of Codex usage notices. Never display an
// approval rationale, link, or arbitrary substring as part of a retry time.
export function codexRetryClock(message: string): string | undefined {
  if (message.length > 8192) return
  // The CLI changed the usage URL and uses a 12-hour clock for same-day
  // resets. Final JSON-RPC diagnostics may already have their links redacted.
  const retry = message
    .replace(/https:\/\/chatgpt\.com\/explore\/\w+(?=\),)/i, '[URL]')
    .replace(/https:\/\/chatgpt\.com\/(?:codex\/)?settings\/usage(?= to purchase)/i, '[URL]')
    .replace(
      /^(?:(?:Upgrade to [\w +.-]{1,48} \(\[URL\]\), )?visit \[URL\] to purchase more credits|Upgrade to Plus to continue using Codex \(\[URL\]\),|To get more access now, send a request to your admin) or /i,
      '',
    )
  const value = /^try again at ([\w:, ]{4,48})\.?$/i.exec(retry)?.[1]
  return codexClockValue(value)
}

const usageNotice = /^You['’]ve hit your usage limit\.(?: |$)/

// codex-acp 2.7 can replace the error message with additionalDetails.
// Retain a clock only from the complete notice and only as corroboration.
export function codexUsageRetryClock(text: string): string | undefined {
  if (text.length <= 8192 && usageNotice.test(text))
    return codexRetryClock(text.replace(usageNotice, '').replace(/\n{1,2}$/, ''))
}

// codex-acp 2.14 emits this startup diagnostic as anonymous assistant text.
// Observe the delivered stream without delaying or removing any of its deltas.
const metadataWarning =
  /^Warning: Model metadata for `[A-Za-z0-9][A-Za-z0-9_./:-]{0,127}` not found\. Defaulting to fallback metadata; this can degrade performance and cause issues\.\n\n$/

export function codexMetadataWarnings() {
  let pending: string | undefined = ''
  let block: number | undefined
  let seen = false
  return {
    observe(text: string, position: number) {
      if (pending === undefined || (!pending && !text.trim())) return
      // Never assemble a notice across a tool, thought or steering boundary.
      if ((pending && position !== block) || pending.length + text.length > 512) {
        pending = undefined
        return
      }
      block = position
      pending += text
      if (metadataWarning.test(pending)) {
        seen = true
        pending = ''
      }
    },
    matches: () => seen && pending === '',
  }
}

const browserCompletionPrefix = '::browser-complete{title="'
const browserCompletionLimit = 512

// Return the minimum number of missing UTF-16 units, or Infinity on mismatch.
function browserCompletionRemaining(text: string): number {
  const body = text.replace(/^[ \t\r\n]+/, '')
  if (body.length < browserCompletionPrefix.length)
    return browserCompletionPrefix.startsWith(body) ? browserCompletionPrefix.length - body.length + 3 : Infinity
  if (!body.startsWith(browserCompletionPrefix)) return Infinity

  let nonblank = false
  for (let i = browserCompletionPrefix.length; i < body.length; i++) {
    const unit = body[i]!
    if (unit === '"') {
      if (!nonblank) return Infinity
      if (i + 1 === body.length) return 1
      return /^\}[ \t\r\n]*$/.test(body.slice(i + 1)) ? 0 : Infinity
    }
    if (unit === '\\') {
      if (++i === body.length) return 3
      if (body[i] !== '"' && body[i] !== '\\') return Infinity
    } else if (unit < ' ' || /[\x7f-\x9f\u2028\u2029]/.test(unit)) return Infinity
    if (unit.trim()) nonblank = true
  }
  return nonblank ? 2 : 3
}

/** Only a whole, standalone Codex message reserves this spelling. */
export class CodexBrowserCompletion {
  private pending = ''
  private complete = false
  private passthrough = false

  push(text: string): string {
    if (this.passthrough) return text
    const candidate = this.pending + text
    const missing = candidate.length > browserCompletionLimit ? Infinity : browserCompletionRemaining(candidate)
    if (candidate.length + missing > browserCompletionLimit) {
      this.pending = ''
      this.passthrough = true
      return candidate
    }
    this.pending = candidate
    this.complete = missing === 0
    return ''
  }

  get hasPendingText(): boolean {
    return !this.complete && this.pending.length > 0
  }

  finish(literal = false): string {
    const text = literal || this.hasPendingText ? this.pending : ''
    this.pending = ''
    return text
  }
}

/** A denial alone says nothing about quota. Only the reviewer's own failure
 * envelope can supply a display hint, never an error code or a retry decision. */
export function codexGuardianDenial(
  threadId: string,
  call: { callId: string; kind?: string | null; rawInput?: unknown; rawOutput?: unknown },
) {
  if (call.kind !== 'think' || !call.callId.startsWith('guardian_assessment:')) return
  const start = plainToolRecord(call.rawInput)
  const end = plainToolRecord(call.rawOutput)
  const review = plainToolRecord(end?.review)
  if (
    !start ||
    !end ||
    start.threadId !== threadId ||
    end.threadId !== threadId ||
    typeof end.reviewId !== 'string' ||
    !end.reviewId ||
    start.reviewId !== end.reviewId ||
    call.callId !== `guardian_assessment:${end.reviewId}` ||
    typeof end.turnId !== 'string' ||
    !end.turnId ||
    start.turnId !== end.turnId ||
    plainToolRecord(start.review)?.status !== 'inProgress' ||
    review?.status !== 'denied'
  )
    return
  const prefix = 'Automatic approval review failed: '
  const reason = review.rationale
  const limit =
    review.riskLevel == null &&
    review.userAuthorization == null &&
    typeof reason === 'string' &&
    reason.length <= 8192 &&
    reason.startsWith(prefix) &&
    usageNotice.test(reason.slice(prefix.length))
  return { turnId: end.turnId, limit, retryAt: limit ? codexUsageRetryClock(reason.slice(prefix.length)) : undefined }
}

/** Codex exposes model-dependent reasoning choices; discovery remains serial. */
export const codexModelProbeOptions = {
  probeModelConfigOptions: true,
  probeModelConfigConcurrency: 1,
} as const

/** Codex and CodeBuddy may corroborate an MCP call with structured input. */
export function codexMcpInput(call: ToolCallUpdate, serverName: string): { tool?: string } | undefined {
  if (call._meta?.is_mcp_tool_call !== true) return undefined
  const input = plainToolRecord(call.rawInput)
  return input?.server === serverName && typeof input.tool === 'string' ? { tool: input.tool } : {}
}

/** A plain request_permission envelope has no extra fields or approval context. */
export function exactCodexMcpArguments(call: ToolCallUpdate, serverName: string, tool: string) {
  const input = plainToolRecord(call.rawInput)
  if (
    !input ||
    Object.keys(input).length !== 3 ||
    !['server', 'tool', 'arguments'].every((key) => Object.hasOwn(input, key))
  )
    return
  if (!call._meta || Object.keys(call._meta).length !== 1) return
  if (codexMcpInput(call, serverName)?.tool === tool) return plainToolRecord(input.arguments)
}

export function codexElicitationTool(
  request: CreateElicitationRequest,
  call: ToolCallUpdate | undefined,
  serverName: string,
): string | undefined {
  const form = request as { toolCallId?: unknown }
  if (
    request.mode !== 'form' ||
    request._meta?.codex_approval_kind !== 'mcp_tool_call' ||
    call === undefined ||
    form.toolCallId === undefined ||
    call.toolCallId !== form.toolCallId
  )
    return undefined
  const tool = codexMcpInput(call, serverName)?.tool
  if (!tool || (call.name != null && call.name !== tool && call.name !== `mcp__${serverName}__${tool}`))
    return undefined
  if (call._meta?.claudeCode != null || call._meta?.['cognition.ai/toolName'] != null || call._meta?.mcp != null)
    return undefined
  return tool
}

/** Codex marks the owning question explicitly. Its wire field name can change on id collisions. */
export function codexQuestionNotes(peer: string | undefined, request: CreateElicitationRequest) {
  if (
    peer !== '@agentclientprotocol/codex-acp' ||
    request.mode !== 'form' ||
    request._meta?.codex_approval_kind !== undefined
  )
    return
  const delivery = plainToolRecord(request._meta?.codex)
  if (!delivery) return
  const timeout = delivery.autoResolutionMs
  const asyncDelivery = delivery.delivery === 'async' && !Object.hasOwn(delivery, 'autoResolutionMs')
  const blocking =
    !Object.hasOwn(delivery, 'delivery') &&
    (timeout === null || (typeof timeout === 'number' && Number.isSafeInteger(timeout) && timeout >= 0))
  if (!asyncDelivery && !blocking) return
  const schema = plainToolRecord(request.requestedSchema)
  const fields = plainToolRecord(schema?.properties)
  if (!fields) return
  const notes = new Map<string, { name: string; other: string; hideOther: boolean; copyOtherToNote: boolean }>()
  const seen = new Set<string>()
  for (const [name, raw] of Object.entries(fields)) {
    const note = plainToolRecord(raw)
    const meta = plainToolRecord(plainToolRecord(note?._meta)?.codex)
    if (meta?.role !== 'user_note') continue
    const id = meta.questionId
    if (typeof id !== 'string' || !id || !Object.hasOwn(fields, id)) continue
    // An ambiguous pair must not hide either note or affect other questions.
    if (seen.has(id)) {
      notes.delete(id)
      continue
    }
    seen.add(id)
    if (
      meta.isSecret !== false ||
      note?.type !== 'string' ||
      Object.keys(note).some((key) => !['type', 'title', '_meta'].includes(key)) ||
      (Array.isArray(schema?.required) && schema.required.includes(name))
    )
      continue
    const choice = plainToolRecord(fields[id])
    const question = plainToolRecord(plainToolRecord(choice?._meta)?.codex)
    if (
      question?.isOther !== true ||
      question.role !== undefined ||
      question.isSecret !== false ||
      choice?.type !== 'string' ||
      !Array.isArray(choice.oneOf)
    )
      continue
    // Codex reuses a real option with this label instead of appending its placeholder.
    const other = choice.oneOf.map(plainToolRecord).find((option) => option?.const === 'None of the above')
    if (!other || typeof other.const !== 'string' || other.title !== other.const) continue
    const hideOther =
      other === choice.oneOf.at(-1) && other.description === 'Provide a different answer in the note field.'
    if (hideOther && choice.oneOf.length < 2) continue
    // The async reply formatter drops the reserved label but retains user_note text.
    notes.set(id, { name, other: other.const, hideOther, copyOtherToNote: !hideOther && asyncDelivery })
  }
  return notes.size ? notes : undefined
}

/** A captured bridge approval must describe the live operation, even when
 * extended metadata or wording requires a person instead of a policy. */
export function codexElicitationMatchesCall(params: CreateElicitationRequest, call: ToolCallUpdate): boolean {
  if (call.status === 'completed' || call.status === 'failed') return false
  const meta = params._meta
  if (meta?.codex_approval_kind !== 'mcp_tool_call' || call._meta?.is_mcp_tool_call !== true) return false
  const input = plainToolRecord(call.rawInput)
  return (
    input !== undefined &&
    !conflictingFileTargets(input.tool, input, plainToolRecord(input.arguments)) &&
    (!Object.hasOwn(meta, 'tool_params') || isDeepStrictEqual(meta.tool_params, input.arguments))
  )
}

/** Additional approval context, e.g. a connector or mandated reviewer, stays with the native form. */
export function codexElicitationPolicyAvailable(
  peer: string | undefined,
  params: CreateElicitationRequest,
  call: ToolCallUpdate,
): boolean {
  if (peer !== '@agentclientprotocol/codex-acp' || !codexElicitationMatchesCall(params, call)) return false
  if (!call._meta || Object.keys(call._meta).some((key) => key !== 'is_mcp_tool_call')) return false
  const meta = params._meta
  if (!meta) return false
  const recognized = [
    'codex_approval_kind',
    'persist',
    'tool_title',
    'tool_description',
    'tool_params',
    'tool_params_display',
  ]
  return Object.keys(meta).every((key) => recognized.includes(key))
}

export function codexConflictsWithTool(call: ToolCallUpdate, serverName: string, tool: string): boolean {
  const input = plainToolRecord(call.rawInput)
  return (
    (input !== undefined &&
      ((Object.hasOwn(input, 'server') && input.server !== serverName) ||
        (Object.hasOwn(input, 'tool') && input.tool !== tool))) ||
    (call._meta != null && Object.hasOwn(call._meta, 'is_mcp_tool_call') && call._meta.is_mcp_tool_call !== true)
  )
}
