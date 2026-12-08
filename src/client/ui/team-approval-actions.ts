import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { AcpApprovalChildView } from '../data/acp-remote.ts'
import { isAcpPermissionQuestion } from './permission-question-carrier.ts'
import type { SessionSummary } from '@deepseek-ai/dsh-api-session-controller/client'

/** Native cached lineage selects candidates. The Host still authorizes each original request. */
export function pendingChildCandidates(
  parent: SessionId,
  summaries: Readonly<Record<SessionId, Pick<SessionSummary, 'parentId' | 'origin'>>>,
  snapshot: Iterable<readonly [SessionId, { pendingInteraction?: SessionPendingInteractionBase | undefined }]>,
  readOnly: Pick<ReadonlySet<SessionId>, 'has'> = new Set(),
): SessionId[] {
  return [...snapshot].flatMap(([id, { pendingInteraction }]) => {
    if (id === parent || !pendingInteraction || !actionableChildRequest(pendingInteraction)) return []
    const visited = new Set<SessionId>()
    let current: SessionId | undefined = id
    while (current !== undefined && current !== parent) {
      if (visited.has(current) || readOnly.has(current)) return []
      visited.add(current)
      const row: Pick<SessionSummary, 'parentId' | 'origin'> | undefined = summaries[current]
      if (row?.origin !== 'subagent') return []
      current = row.parentId
    }
    return current === parent && !readOnly.has(parent) ? [id] : []
  })
}

type Source<T> = { getSnapshot(): T; subscribe(changed: () => void): () => void }
type TeamPending = ReadonlyMap<SessionId, SessionPendingInteractionBase>
type Sessions = import('@deepseek-ai/dsh-api-session-controller/client').SessionListState
type TeamRequestRow = { sessionId: SessionId; parentId?: SessionId | undefined; pending: SessionPendingInteractionBase }

/** Subscribe only to actual pending requests and their ancestry. Activity in another conversation retains the same snapshot. */
export function teamRequestSource(parent: SessionId, list: Source<Sessions>, pending: Source<TeamPending>) {
  let lastList: Sessions | undefined
  let lastPending: TeamPending | undefined
  let rows: readonly TeamRequestRow[] = []
  return {
    getSnapshot(): readonly TeamRequestRow[] {
      const sessions = list.getSnapshot()
      const requests = pending.getSnapshot()
      if (lastList === sessions && lastPending === requests) return rows
      lastList = sessions
      lastPending = requests
      const ids = pendingChildCandidates(
        parent,
        sessions.byId,
        Array.from(requests, ([id, pendingInteraction]) => [id, { pendingInteraction }] as const),
        { has: (id) => sessions.projectionsBySession[id]?.values.acpExecution?.externalSubagent === true },
      )
      if (
        ids.length !== rows.length ||
        ids.some(
          (id, i) =>
            rows[i]?.sessionId !== id ||
            rows[i]?.pending !== requests.get(id) ||
            rows[i]?.parentId !== sessions.byId[id]?.parentId,
        )
      )
        rows = ids.map((sessionId) => ({
          sessionId,
          pending: requests.get(sessionId)!,
          parentId: sessions.byId[sessionId]?.parentId,
        }))
      return rows
    },
    subscribe(changed: () => void) {
      const stopList = list.subscribe(changed)
      const stopPending = pending.subscribe(changed)
      return () => {
        stopList()
        stopPending()
      }
    },
  }
}

export function actionableChildRequest(pending: SessionPendingInteractionBase): boolean {
  // DSH republishes a settled question in the same seat when someone reviews its recorded answers.
  if ('answerable' in pending && pending.answerable === false) return false
  return !(
    (pending.kind === 'question' || pending.kind === 'plan-review') &&
    'review' in pending &&
    pending.review !== undefined
  )
}

export function childRequestKind(request: SessionPendingInteractionBase): 'approval' | 'question' | 'other' {
  if (request.kind === 'approval' || isAcpPermissionQuestion(request)) return 'approval'
  if (request.kind === 'question' || request.kind === 'plan-review') return 'question'
  return 'other'
}

/** Stable display identity. A tool call may ask several times; it never identifies a decision by itself. */
export function childRequestDisplayKey(request: SessionPendingInteractionBase, child: AcpApprovalChildView): string {
  const receipt = child.pendingApproval
  if (request.kind === 'approval' && receipt && 'callId' in request && request.callId === receipt.toolCallId)
    return JSON.stringify([child.sessionId, 'acp-approval', receipt.requestId])
  if (isAcpPermissionQuestion(request))
    return JSON.stringify([child.sessionId, 'acp-question', request.questions[0]!.id])
  return JSON.stringify([child.sessionId, 'native', request.kind, request.key])
}

const memberReadRetryDelays = [500, 1_000, 2_000, 4_000, 8_000] as const
const stableMemberReadErrorCodes = new Set([
  'dsh-acp/config',
  'dsh-acp/not-installed',
  'dsh-acp/auth-required',
  'dsh-acp/protocol-incompatible',
  'dsh-acp/user-rejected',
  'gateway/bad-request',
  'remote-access/denied',
])

export function isStableTeamMemberReadError(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    stableMemberReadErrorCodes.has(error.code)
  )
}

async function waitForMemberReadRetry(delayMs: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return
  await new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', finish)
      resolve()
    }
    timer = setTimeout(finish, delayMs)
    signal?.addEventListener('abort', finish, { once: true })
    if (signal?.aborted) finish()
  })
}

/** Retry only the read while its captured session/request remains live. */
export async function readTeamMembersUntilAvailable<T>(
  sessionId: SessionId,
  loadMembers: (sessionId: SessionId) => Promise<readonly T[]>,
  active: () => boolean,
  options: {
    readonly signal?: AbortSignal
    readonly onAttempt?: () => void
    readonly onFailure?: () => void
  } = {},
): Promise<readonly T[] | undefined> {
  let attempt = 0
  while (!options.signal?.aborted && active()) {
    options.onAttempt?.()
    try {
      const members = await loadMembers(sessionId)
      return !options.signal?.aborted && active() ? members : undefined
    } catch (error) {
      if (options.signal?.aborted || !active()) return undefined
      if (isStableTeamMemberReadError(error)) throw error
      options.onFailure?.()
      const delay = memberReadRetryDelays[Math.min(attempt, memberReadRetryDelays.length - 1)]!
      attempt++
      await waitForMemberReadRetry(delay, options.signal)
    }
  }
  return undefined
}

/** Structural subsets of the host's public pending carriers; no second approval broker. */
export interface TeamApproval extends SessionPendingInteractionBase {
  readonly kind: 'approval'
  readonly reason?: string
  readonly toolName: string
  readonly answerable?: boolean
  readonly displayReason?: { readonly en: string; readonly [locale: string]: string }
  answer(outcome: 'allowed-once' | 'rejected'): Promise<void>
}
export function teamApproval(value: SessionPendingInteractionBase): TeamApproval | undefined {
  return value.kind === 'approval' &&
    'answer' in value &&
    typeof value.answer === 'function' &&
    'toolName' in value &&
    typeof value.toolName === 'string'
    ? (value as TeamApproval)
    : undefined
}
/** Settle only the captured, still-current requests. New arrivals never join a batch. */
export async function answerTeamRequests(
  requests: readonly { pending: SessionPendingInteractionBase; answer: () => Promise<void> }[],
  current: () => SessionStatusSnapshot,
  allowedMembers: ReadonlySet<SessionId>,
  active: () => boolean,
  inFlight: Set<SessionPendingInteractionBase>,
): Promise<number> {
  const outcomes = await Promise.allSettled(
    requests.map(async (request) => {
      const pending = request.pending
      if (
        !active() ||
        !allowedMembers.has(pending.sessionId) ||
        current().get(pending.sessionId)?.pendingInteraction !== pending ||
        ('answerable' in pending && pending.answerable === false) ||
        inFlight.has(pending)
      )
        return
      inFlight.add(pending)
      try {
        await request.answer()
      } finally {
        inFlight.delete(pending)
      }
    }),
  )
  return outcomes.filter((outcome) => outcome.status === 'rejected').length
}
