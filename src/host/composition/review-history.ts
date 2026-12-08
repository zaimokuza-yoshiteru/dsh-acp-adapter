import type { AcpReviewHistoryEntry } from '../../contract/review-history.ts'
import { redactSecretText } from '../../domain/policy/events.ts'

interface LedgerEntry {
  readonly seq: number
  readonly time: number
  readonly kind: string
  readonly data: unknown
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined
}

function member<T extends string>(value: unknown, allowed: readonly T[]): T | undefined {
  return allowed.find((item) => item === value)
}

const operations = [
  'read',
  'edit',
  'delete',
  'move',
  'search',
  'execute',
  'think',
  'fetch',
  'switch_mode',
  'other',
] as const
const options = ['allow_once', 'allow_always', 'reject_once', 'reject_always'] as const
const risks = ['not_high', 'high', 'unknown', 'error', 'timeout', 'cancelled'] as const
const scopes = ['within_scope', 'conflicts', 'unclear'] as const

function replySource(via: unknown): AcpReviewHistoryEntry['source'] {
  if (via === 'devin-ai' || via === 'opencode-ai') return 'ai'
  if (via === 'native-question' || via === 'native-approval' || via === 'acp-ui' || via === 'native-fallback')
    return 'approval'
  if (via === 'external-policy') return 'policy'
  if (via === 'unattended-delegation') return 'delegation'
  return undefined
}

/** Fold the chronological facts for the selected approval requests. Never return prompt, option text, raw input, paths or raw IDs. */
export function projectApprovalReviews(entries: Iterable<LedgerEntry>, limit = 20): AcpReviewHistoryEntry[] {
  const requests = new Map<string, AcpReviewHistoryEntry>()
  const pendingOperations = new Map<string, NonNullable<AcpReviewHistoryEntry['operation']>>()
  for (const { kind, seq, time, data: raw } of entries) {
    if (kind !== 'permission' || !Number.isSafeInteger(seq) || !Number.isFinite(new Date(time).getTime())) continue
    const data = record(raw)
    if (!data || typeof data.requestId !== 'string' || !data.requestId) continue
    const id = data.requestId
    if (data.phase === 'asked') {
      const operation = member(record(data.toolCall)?.kind, operations)
      if (operation) pendingOperations.set(id, operation)
      continue
    }
    const previous = requests.get(id)
    if (previous && previous.seq >= seq) continue
    if (data.phase === 'ai-review-started' || data.phase === 'ai-review-result') {
      const operation = pendingOperations.get(id) ?? previous?.operation
      pendingOperations.delete(id)
      const model =
        typeof data.model === 'string' &&
        /^[\w.:-]+(?:\/[\w.:-]+)*$/.test(data.model) &&
        data.model.length <= 150 &&
        redactSecretText(data.model) === data.model
          ? data.model
          : undefined
      const reviewer =
        member(data.reviewAgent, ['devin', 'opencode'] as const) ??
        (data.reviewAgent === undefined ? 'devin' : undefined)
      const judgment = data.phase === 'ai-review-result' ? member(data.status, risks) : undefined
      const scope = data.phase === 'ai-review-result' ? member(data.taskScope, scopes) : undefined
      requests.set(id, {
        seq,
        time,
        ...(operation && { operation }),
        ...(model && { model }),
        ...(reviewer && { reviewer }),
        judgment: judgment ?? 'unrecorded',
        ...(scope && { scope }),
        reply: previous?.reply ?? 'unrecorded',
        ...(previous?.source && { source: previous.source }),
      })
    } else if (data.phase === 'decided') {
      const operation = pendingOperations.get(id)
      pendingOperations.delete(id)
      const source = replySource(data.decisionVia)
      if ((!previous && source !== 'ai') || previous?.reply === 'withdrawn') continue
      const reply =
        data.outcome === 'cancelled'
          ? 'cancelled'
          : data.outcome === 'selected'
            ? (member(data.selectedOptionKind, options) ?? 'selected')
            : 'unrecorded'
      const base = previous ?? {
        judgment: 'unrecorded' as const,
        reviewer: data.decisionVia === 'opencode-ai' ? ('opencode' as const) : ('devin' as const),
        ...(operation && { operation }),
      }
      requests.set(id, { ...base, seq, time, reply, ...(source && { source }) })
    } else if (data.phase === 'decision-withdrawn' && previous) {
      requests.set(id, { ...previous, seq, time, reply: 'withdrawn' })
    }
  }
  return [...requests.values()].sort((a, b) => b.seq - a.seq).slice(0, limit)
}
