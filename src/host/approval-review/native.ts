import { BlockAssembler, createUserMessage, type StreamChunk } from '@deepseek-ai/dsh-llm'
import type LlmRuntime from '@deepseek-ai/dsh-llm'
import { ApprovalReviewError, type ApprovalReviewDecision } from '../../contract/approval-review.ts'
import type { ReviewInput } from './backend.ts'
import { MAX_REVIEW_OUTPUT_BYTES, readReviewDecision, reviewPrompt } from './decision.ts'
import { reviewDeadline, withReviewSignal } from './deadline.ts'

// Match RC.5's review purpose even when DSH's experimental approval plugin is disabled.
declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'auto-review': true
  }
}

export interface NativeReviewBinding {
  current(): boolean
  review(request: ReviewInput): Promise<ApprovalReviewDecision>
}

async function readNativeResult(stream: AsyncIterable<StreamChunk>, request: ReviewInput, signal: AbortSignal) {
  const assembler = new BlockAssembler()
  let size = 0
  let textBytes = 0
  let finished = false
  for await (const chunk of stream) {
    signal.throwIfAborted()
    if (finished) throw new ApprovalReviewError('invalid-response')
    size += Buffer.byteLength(JSON.stringify(chunk))
    if (chunk.type === 'text-delta') textBytes += Buffer.byteLength(chunk.text)
    if (
      size > 512 * 1024 ||
      textBytes > MAX_REVIEW_OUTPUT_BYTES ||
      chunk.type === 'tool-call-delta' ||
      (chunk.type === 'block-start' && !['reasoning', 'text'].includes(chunk.blockType)) ||
      (chunk.type === 'block-end' && !['reasoning', 'text'].includes(chunk.block.type))
    ) {
      throw new ApprovalReviewError('invalid-response')
    }
    if (chunk.type === 'finish') {
      if (chunk.reason.kind === 'error' || chunk.reason.kind === 'aborted')
        throw new ApprovalReviewError('review-unavailable')
      if (chunk.reason.kind !== 'stop') throw new ApprovalReviewError('invalid-response')
      finished = true
    }
    assembler.push(chunk)
  }
  signal.throwIfAborted()
  const usage = assembler.usage
  if (usage?.totalTokens !== undefined)
    request.inference?.usage({
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      totalTokens: usage.totalTokens,
    })
  const blocks = assembler.blocks()
  const answer = blocks.at(-1)
  if (
    !finished ||
    answer?.type !== 'text' ||
    Buffer.byteLength(answer.text) > MAX_REVIEW_OUTPUT_BYTES ||
    blocks.slice(0, -1).some((block) => block.type !== 'reasoning')
  )
    throw new ApprovalReviewError('invalid-response')
  return readReviewDecision(answer.text)
}

/** One registration-bound model call, with no session, history, tools, or Agent loop. */
export async function reviewNativeText(
  llm: LlmRuntime,
  provider: string,
  request: ReviewInput,
  current: () => boolean,
): Promise<ApprovalReviewDecision> {
  const lifetime = new AbortController()
  const deadline = reviewDeadline(request.signal, lifetime.signal, 30_000)
  const { signal } = deadline
  const verify = () => {
    signal.throwIfAborted()
    if (!current()) throw new ApprovalReviewError('model-unavailable')
  }
  const run = async () => {
    verify()
    const prompt = reviewPrompt(request.task, request.toolCall, request.locale)
    const { model } = request
    const confirmModel = async () => {
      const catalog = await llm.listModels(provider)
      verify()
      if (!catalog.some((m) => m.id === model && (!m.inputModalities || m.inputModalities.includes('text'))))
        throw new ApprovalReviewError('model-unavailable')
    }
    await confirmModel()
    const prepared = await llm.prepareCall({ provider, model, temperature: 0 }, signal)
    if (
      prepared.config.provider !== provider ||
      prepared.config.model !== model ||
      (prepared.inputModalities && !prepared.inputModalities.includes('text'))
    )
      throw new ApprovalReviewError('model-unavailable')
    await deadline.beforeInference(request.beforeInference)
    await confirmModel()
    verify()
    const stream = prepared.stream({
      ...prepared.config,
      purpose: 'auto-review',
      messages: [createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: prompt }] })],
      signal,
    })
    request.inference?.requestAttempt()
    const result = await readNativeResult(stream, request, signal)
    await confirmModel()
    verify()
    return result
  }
  // Some providers cannot cancel listModels(). Never dispatch after timeout or revocation.
  try {
    return await withReviewSignal(signal, run)
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof ApprovalReviewError) throw error
    throw new ApprovalReviewError('review-unavailable')
  } finally {
    deadline.close()
    lifetime.abort()
  }
}
