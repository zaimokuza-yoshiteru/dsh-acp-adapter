import type { DeliveredReviewDecline } from '../../domain/policy/permissions.ts'
import { reviewPeerStatus } from '../../contract/review-peer.ts'
import type { ReviewAgent } from '../../contract/review-peer.ts'
import type { AcpSessionApprovalReviewView } from '../../contract/remote.ts'
import type { Implementation } from '@agentclientprotocol/sdk'

export interface ApprovalReviewConnection {
  readonly peer: Implementation | null | undefined
  readonly originVerified: boolean
  readonly latestDecline?: string
}

export type ReviewerFailure = 'model-unavailable' | 'unverified-reviewer' | 'review-unavailable'

interface ReviewTurn {
  decline?: DeliveredReviewDecline & { bindingKey: string }
}

/** Owned by one adapter. A late cleanup can release only the exact attempt it started. */
export class SessionReviewActivity {
  private readonly active = new Map<string, Set<symbol>>()
  private readonly unavailable = new Set<string>()
  private turns = new WeakMap<object, ReviewTurn>()

  constructor(private readonly changed: (sessionId: string) => void) {}

  /** The native Session survives its AgentLoop. A new input or settings reset revokes this turn's writer. */
  beginTurn(sessionId: string, owner: object) {
    const previous = this.turns.get(owner)
    const turn: ReviewTurn = {}
    this.turns.set(owner, turn)
    if (previous?.decline) this.changed(sessionId)
    return (bindingKey: string, decline: DeliveredReviewDecline) => {
      if (this.turns.get(owner) !== turn) return
      turn.decline = { bindingKey, ...decline }
      this.changed(sessionId)
    }
  }

  clearTurn(sessionId: string, owner: object): void {
    const turn = this.turns.get(owner)
    this.turns.delete(owner)
    if (turn?.decline) this.changed(sessionId)
  }

  remoteDecline(owner: object | undefined) {
    return owner && this.turns.get(owner)?.decline
  }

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

  forget(sessionId: string): void {
    this.active.delete(sessionId)
    this.unavailable.delete(sessionId)
  }

  reset(): void {
    this.active.clear()
    this.unavailable.clear()
    this.turns = new WeakMap()
  }

  snapshot(
    sessionId: string,
    connection: ApprovalReviewConnection,
    actor: ReviewAgent | undefined,
    local: boolean,
    model: string | undefined,
    reviewerUnavailable: boolean,
  ): AcpSessionApprovalReviewView {
    if (!local) return { state: 'manual', reason: 'environment' }
    if (!actor) return { state: 'manual', reason: 'agent' }
    const peer = reviewPeerStatus(actor, connection.peer)
    if (peer === 'unsupported-version' && connection.peer)
      return { state: 'manual', reason: 'version', version: connection.peer.version }
    if (peer !== 'verified') return { state: 'manual', reason: 'agent' }
    if (actor === 'opencode' && !connection.originVerified) return { state: 'manual', reason: 'reconnect' }
    if (reviewerUnavailable || !model) return { state: 'model-unavailable' }
    if (this.active.has(sessionId)) return { state: 'reviewing', model }
    if (this.unavailable.has(sessionId)) return { state: 'model-unavailable' }
    if (connection.latestDecline) return { state: 'declined', model, explanation: connection.latestDecline }
    return { state: 'ready', model }
  }
}
