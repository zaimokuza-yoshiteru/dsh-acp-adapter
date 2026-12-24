import { addAbortSignal, type Readable } from 'node:stream'
import { ApprovalReviewError } from '../../contract/approval-review.ts'

/** Bound the whole CLI response, including inventories and unterminated frames. Never forward parse diagnostics. */
export async function* reviewJsonLines(stdout: Readable, signal: AbortSignal): AsyncGenerator<Record<string, unknown>> {
  const invalid = () => new ApprovalReviewError('unverified-reviewer')
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let remaining = 512 * 1024
  let pending = ''
  try {
    for await (const chunk of addAbortSignal(signal, stdout)) {
      remaining -= Buffer.byteLength(chunk)
      if (remaining < 0) throw invalid()
      pending += decoder.decode(typeof chunk === 'string' ? Buffer.from(chunk) : chunk, { stream: true })
      let end: number
      while ((end = pending.indexOf('\n')) >= 0) {
        signal.throwIfAborted()
        const frame: unknown = JSON.parse(pending.slice(0, end))
        if (!frame || typeof frame !== 'object' || Array.isArray(frame)) throw invalid()
        pending = pending.slice(end + 1)
        yield frame as Record<string, unknown>
      }
    }
    signal.throwIfAborted()
    if (pending || decoder.decode()) throw invalid()
  } catch {
    signal.throwIfAborted()
    throw invalid()
  }
}
