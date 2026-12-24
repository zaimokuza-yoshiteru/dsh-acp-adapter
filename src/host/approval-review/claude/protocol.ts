import type { Writable } from 'node:stream'
import { z } from 'zod'
import { ApprovalReviewError } from '../../../contract/approval-review.ts'
import type { ReviewInferenceObserver } from '../backend.ts'
import { MAX_REVIEW_OUTPUT_BYTES, readReviewDecision } from '../decision.ts'

const unavailable = () => new ApprovalReviewError('unverified-reviewer')
const empty = z.array(z.never()).length(0)
const ok = z.object({
  response: z.object({ subtype: z.literal('success'), request_id: z.string(), response: z.unknown() }),
})
const preflight = z.object({
  initialize: z.object({
    models: z.array(z.object({ value: z.string(), resolvedModel: z.string().optional() })),
    account: z.object({ apiProvider: z.literal('firstParty') }),
    current_permission_mode: z.literal('default'),
  }),
  get_settings: z.object({
    applied: z.object({
      model: z.string(),
      apiProvider: z.literal('firstParty'),
      advisor: z.null(),
      ultracode: z.literal(false),
    }),
    effective: z.record(z.string(), z.unknown()),
    errors: empty.optional(),
  }),
  mcp_status: z.object({ mcpServers: empty }),
  get_hooks_listing: z.object({
    hooks: empty,
    errors: empty.optional(),
    safeMode: z.object({ managedHooksStillApply: z.literal(false) }),
    policy: z.object({ policyHookCount: z.literal(0), policyUnreadable: z.literal(false).optional() }),
  }),
})

function checkedModel(replies: Record<string, unknown>, model: string) {
  const result = preflight.safeParse(replies)
  if (!result.success) throw unavailable()
  const {
    initialize,
    get_settings: { applied, effective },
  } = result.data
  if (
    Object.keys(effective).some((key) =>
      /Helper$|^aws|^gcp|^env$|^fallbackModel$|^enabledPlugins$|^modelOverrides$/.test(key),
    )
  )
    throw unavailable()
  // [1m] is a context-window modifier. Recent CLIs fold it into some built-in aliases.
  const exact = initialize.models.filter((m) => m.value === model)
  const matches = exact.length ? exact : initialize.models.filter((m) => m.value === model.replace(/\[1m\]$/i, ''))
  if (matches.length > 1) throw unavailable()
  const resolved = matches[0]?.resolvedModel ?? model
  if (!matches.length && !initialize.models.some((m) => m.resolvedModel === model))
    throw new ApprovalReviewError('model-unavailable')
  if (resolved !== applied.model) throw new ApprovalReviewError('model-unavailable')
  return applied.model
}

const initialized = z.object({
  tools: empty,
  mcp_servers: empty,
  skills: empty,
  plugins: z.array(z.object({ path: z.literal('builtin') })),
  permissionMode: z.literal('default'),
  model: z.string(),
})
const message = z.object({
  parent_tool_use_id: z.null(),
  message: z.object({
    role: z.literal('assistant'),
    model: z.string(),
    content: z
      .array(
        z.union([
          z.object({ type: z.literal('text'), text: z.string() }),
          z.object({ type: z.enum(['thinking', 'redacted_thinking']) }),
        ]),
      )
      .min(1),
  }),
})
const count = z.number().int().nonnegative()
const usage = z.object({
  input_tokens: count,
  output_tokens: count,
  cache_creation_input_tokens: count,
  cache_read_input_tokens: count,
  server_tool_use: z.record(z.string(), z.literal(0)).optional(),
})
const success = z.object({
  subtype: z.literal('success'),
  is_error: z.literal(false),
  num_turns: z.literal(1),
  stop_reason: z.literal('end_turn'),
  permission_denials: empty,
  modelUsage: z.record(z.string(), z.unknown()),
  result: z.string().max(MAX_REVIEW_OUTPUT_BYTES),
  usage,
})

/** No user message until all four SDK control replies arrive on this private transport.
 * In particular, --safe-mode alone leaves managed hooks enabled. */
export async function reviewConversation(
  lines: AsyncIterable<Record<string, unknown>>,
  stdin: Writable,
  sessionId: string,
  model: string,
  prompt: string,
  signal: AbortSignal,
  beforeInference: () => Promise<void>,
  inference?: ReviewInferenceObserver,
) {
  const pending = new Set<string>(Object.keys(preflight.shape))
  const replies: Record<string, unknown> = {}
  for (const subtype of pending)
    stdin.write(JSON.stringify({ type: 'control_request', request_id: subtype, request: { subtype } }) + '\n')
  let resolved: string | undefined
  let started = false
  let answer: string | undefined
  let final: string | undefined
  for await (const event of lines) {
    if (event.type === 'control_response') {
      const parsed = ok.safeParse(event)
      if (!parsed.success || !pending.delete(parsed.data.response.request_id)) throw unavailable()
      replies[parsed.data.response.request_id] = parsed.data.response.response
      if (pending.size > 0) continue
      resolved = checkedModel(replies, model)
      await beforeInference()
      signal.throwIfAborted()
      if (stdin.destroyed || !stdin.writable) throw unavailable()
      stdin.end(
        JSON.stringify({
          type: 'user',
          message: { role: 'user', content: prompt },
          session_id: sessionId,
          parent_tool_use_id: null,
        }) + '\n',
      )
      inference?.requestAttempt()
      continue
    }
    if (event.session_id !== sessionId) throw unavailable()
    if (event.type === 'system' && event.subtype === 'ui_invalidate') continue
    if (!resolved || final !== undefined) throw unavailable()
    if (event.type === 'system' && event.subtype === 'init') {
      const init = initialized.safeParse(event)
      if (started || !init.success) throw unavailable()
      if (init.data.model !== resolved) throw new ApprovalReviewError('model-unavailable')
      started = true
      continue
    }
    if (!started) throw unavailable()
    if (event.type === 'rate_limit_event') continue
    if (event.type === 'assistant') {
      const parsed = message.safeParse(event)
      if (!parsed.success) throw unavailable()
      // The Messages API omits [1m], while system.init and modelUsage retain it.
      if (parsed.data.message.model !== resolved && parsed.data.message.model !== resolved.replace(/\[1m\]$/i, ''))
        throw new ApprovalReviewError('model-unavailable')
      for (const block of parsed.data.message.content) {
        if (answer !== undefined) throw new ApprovalReviewError('invalid-response')
        if (block.type === 'text') answer = block.text
      }
      continue
    }
    if (event.type !== 'result') throw unavailable()
    const parsed = success.safeParse(event)
    if (!parsed.success) throw new ApprovalReviewError('invalid-response')
    const { result, modelUsage, usage: u } = parsed.data
    const models = Object.keys(modelUsage)
    if (models.length !== 1 || models[0] !== resolved) throw new ApprovalReviewError('model-unavailable')
    const inputTokens = u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens
    const totalTokens = inputTokens + u.output_tokens
    if (Number.isSafeInteger(totalTokens)) inference?.usage({ inputTokens, outputTokens: u.output_tokens, totalTokens })
    if (result !== answer || Buffer.byteLength(result) > MAX_REVIEW_OUTPUT_BYTES)
      throw new ApprovalReviewError('invalid-response')
    final = result
  }
  if (!started) throw unavailable()
  if (final === undefined) throw new ApprovalReviewError('invalid-response')
  return readReviewDecision(final)
}
