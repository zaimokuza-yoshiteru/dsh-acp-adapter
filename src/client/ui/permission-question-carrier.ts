import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type { AcpQuestionItem } from '../../contract/permission-question.ts'

interface AcpPermissionAnswer {
  answers: { id: string; selected: string[]; custom?: string }[]
}

interface AcpPermissionSnapshot {
  readonly channel: 'waterfall' | 'rpc' | 'none'
  readonly closed: boolean
}

/** Public capability surface used here; no PendingQuestion class dependency. */
export interface AcpPermissionPendingQuestion extends SessionPendingInteractionBase {
  readonly kind: 'question'
  readonly questions: readonly AcpQuestionItem[]
  readonly callId: unknown
  readonly review: unknown
  subscribe(listener: () => void): () => void
  snapshot(): AcpPermissionSnapshot
  answer(answer: AcpPermissionAnswer): Promise<void>
  dismiss(): Promise<void>
}

/** Match only the blocking, fixed-option questions created by this adapter. */
export function isAcpPermissionQuestion(value: unknown): value is AcpPermissionPendingQuestion {
  if (typeof value !== 'object' || value === null) return false
  const pending = value as Partial<AcpPermissionPendingQuestion>
  const isRecord = (input: unknown): input is Record<string, unknown> =>
    typeof input === 'object' && input !== null && !Array.isArray(input)
  return (
    pending.kind === 'question' &&
    typeof pending.key === 'string' &&
    pending.key.length > 0 &&
    Array.isArray(pending.questions) &&
    pending.questions.length === 1 &&
    pending.questions.every((question: unknown) => {
      if (!isRecord(question) || typeof question.id !== 'string' || !question.id.startsWith('acp-permission:'))
        return false
      if (!Array.isArray(question.options) || question.options.length === 0 || question.multiSelect === true)
        return false
      return question.options.every(
        (option: unknown) => isRecord(option) && typeof option.label === 'string' && option.label.length > 0,
      )
    }) &&
    pending.callId === undefined &&
    pending.review === undefined &&
    typeof pending.subscribe === 'function' &&
    typeof pending.snapshot === 'function' &&
    typeof pending.answer === 'function' &&
    typeof pending.dismiss === 'function'
  )
}
