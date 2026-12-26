import { matchesAgentPeer, type ReviewAgent } from '../../contract/agent-peer.ts'
import type { AcpSessionApprovalReviewView } from '../../contract/remote.ts'
import type { Implementation } from '@agentclientprotocol/sdk'

export interface ApprovalReviewConnection {
  readonly peer: Implementation | null | undefined
  readonly originVerified: boolean
}

export type ReviewerFailure =
  'model-unavailable' | 'unverified-reviewer' | 'unverified-review-account' | 'review-unavailable'

/** Owned by one adapter. A late cleanup can release only the exact attempt it started. */
export class SessionReviewActivity {
  private readonly active = new Map<string, Set<symbol>>()
  private readonly unavailable = new Set<string>()
  private readonly historyRevisions = new Map<string, number>()

  constructor(private readonly changed: (sessionId: string) => void) {}

  start(sessionId: string, signal: AbortSignal) {
    const token = Symbol()
    const attempts = this.active.get(sessionId) ?? new Set<symbol>()
    const finish = (failure?: ReviewerFailure) => {
      signal.removeEventListener('abort', cancel)
      if (this.active.get(sessionId) !== attempts || !attempts.delete(token)) return
      if (!attempts.size) this.active.delete(sessionId)
      if (!signal.aborted) {
        if (failure) this.unavailable.add(sessionId)
        else this.unavailable.delete(sessionId)
      }
      this.changed(sessionId)
    }
    const cancel = () => finish()
    if (!signal.aborted) {
      attempts.add(token)
      this.active.set(sessionId, attempts)
      signal.addEventListener('abort', cancel, { once: true })
      this.changed(sessionId)
    }
    return { finish }
  }

  recorded(sessionId: string): void {
    this.historyRevisions.set(sessionId, (this.historyRevisions.get(sessionId) ?? 0) + 1)
    this.changed(sessionId)
  }

  historyRevision(sessionId: string): number | undefined {
    return this.historyRevisions.get(sessionId)
  }

  forget(sessionId: string): void {
    this.historyRevisions.delete(sessionId)
    this.active.delete(sessionId)
    this.unavailable.delete(sessionId)
  }

  reset(): void {
    this.historyRevisions.clear()
    this.active.clear()
    this.unavailable.clear()
  }

  snapshot(
    sessionId: string,
    connection: ApprovalReviewConnection,
    actor: ReviewAgent | undefined,
    local: boolean,
    model: string | undefined,
    reviewerUnavailable: boolean,
    includeClaude = false,
  ): AcpSessionApprovalReviewView {
    if (!local) return { state: 'manual', reason: 'environment' }
    if (!actor) return { state: 'manual', reason: 'agent' }
    if (!matchesAgentPeer(actor, connection.peer)) return { state: 'manual', reason: 'agent' }
    if (actor === 'claude' && !includeClaude) return { state: 'manual', reason: 'claude-opt-in' }
    if (actor === 'opencode' && !connection.originVerified) return { state: 'manual', reason: 'reconnect' }
    if (reviewerUnavailable || !model) return { state: 'model-unavailable' }
    if (this.active.has(sessionId)) return { state: 'reviewing', model }
    if (this.unavailable.has(sessionId)) return { state: 'model-unavailable' }
    return { state: 'ready', model }
  }
}
