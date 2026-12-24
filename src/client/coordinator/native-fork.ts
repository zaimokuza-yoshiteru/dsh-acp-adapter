import { SessionForkError, type ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpNativeForkRejection } from '../../contract/remote.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import { NativeForkJournalError, sameForkIntent, type NativeForkJournal } from './native-fork-journal.ts'

export type NativeForkFailure =
  | 'workspace-attach'
  | 'storage'
  | 'access-denied'
  | 'fork-unsupported'
  | 'fork-history-unsupported'
  | AcpNativeForkRejection

export interface NativeForkRecovery {
  readonly kind: 'unknown' | 'abandoned' | 'cleanup'
  readonly scope: string
  readonly source: SessionId
  readonly atSeq: number
  readonly child?: SessionId
  readonly attempt?: string
  readonly storageFailed?: boolean
}

interface NativeForkDependencies {
  readonly sessions: Pick<ISessions, 'fork'>
  readonly scope: AcpRemoteLike['nativeForkScope']
  readonly unsupported: AcpRemoteLike['nativeForkUnsupported']
  readonly register: AcpRemoteLike['registerNativeFork']
  readonly journal: (scope: string, source: string, atSeq: number) => NativeForkJournal
  readonly open: (child: SessionId) => void
  readonly failed: (source: SessionId, child?: SessionId, reason?: NativeForkFailure) => void
}

/** Native creation/catalog/title ownership, with recoverable ACP provenance registration. */
export class AcpNativeForkCoordinator {
  private disposed = false
  private readonly pending = new Map<string, Promise<void>>()
  private recovery: NativeForkRecovery | null = null
  private readonly listeners = new Set<() => void>()

  constructor(private readonly deps: NativeForkDependencies) {}

  readonly getSnapshot = (): NativeForkRecovery | null => this.recovery
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener)
    return () => this.listeners.delete(listener)
  }
  readonly dismissRecovery = (): void => this.publishRecovery(null)

  private publishRecovery(recovery: NativeForkRecovery | null): void {
    if (this.disposed) return
    this.recovery = recovery
    for (const listener of this.listeners) listener()
  }

  abandon(expected: NativeForkRecovery): void {
    if (this.disposed || this.recovery !== expected || expected.kind !== 'unknown') return
    try {
      const journal = this.deps.journal(expected.scope, expected.source, expected.atSeq)
      const attempt = expected.attempt === undefined ? {} : { attempt: expected.attempt }
      const archived = journal.replace({ phase: 'creating', ...attempt }, { phase: 'abandoned', ...attempt })
      this.publishRecovery(archived ? { ...expected, kind: 'abandoned', storageFailed: false } : null)
    } catch {
      this.publishRecovery({ ...expected, storageFailed: true })
    }
  }

  /** A separate explicit confirmation starts a new operation; abandonment itself never dispatches. */
  restart(expected: NativeForkRecovery): Promise<void> {
    if (this.disposed || this.recovery !== expected || expected.kind !== 'abandoned') return Promise.resolve()
    this.publishRecovery(null)
    return this.admit(expected.source, expected.atSeq, expected)
  }

  retryCleanup(expected: NativeForkRecovery): void {
    if (this.disposed || this.recovery !== expected || expected.kind !== 'cleanup' || !expected.child) return
    try {
      const journal = this.deps.journal(expected.scope, expected.source, expected.atSeq)
      journal.replace({ phase: 'created', child: expected.child }, undefined)
      this.publishRecovery(null)
    } catch {
      this.publishRecovery({ ...expected, storageFailed: true })
    }
  }

  /**
   * Stop admission and await native calls already sent. Host/Remote withdrawal can
   * happen concurrently; the journal, rather than that Remote's availability,
   * preserves a returned child for an explicit retry after reactivation.
   */
  readonly dispose = async (): Promise<void> => {
    this.disposed = true
    await Promise.allSettled(this.pending.values())
    this.listeners.clear()
  }

  fork(source: SessionId, atSeq: number): Promise<void> {
    return this.admit(source, atSeq)
  }

  private admit(source: SessionId, atSeq: number, restart?: NativeForkRecovery): Promise<void> {
    if (this.disposed) return Promise.resolve()
    const key = JSON.stringify([source, atSeq])
    const pending = this.pending.get(key)
    if (pending !== undefined) return pending
    const operation = this.perform(source, atSeq, restart).finally(() => {
      this.pending.delete(key)
    })
    this.pending.set(key, operation)
    return operation
  }

  private async perform(source: SessionId, atSeq: number, restart?: NativeForkRecovery): Promise<void> {
    let child: SessionId | undefined
    let reason: NativeForkFailure | undefined
    let outcomeUnknown = false
    const failed = (reason?: NativeForkFailure): void => {
      if (!this.disposed) this.deps.failed(source, child, reason)
    }
    try {
      const scope = await this.deps.scope(source)
      if (!scope.ok) {
        failed(
          scope.error.code === 'remote-access/denied' || scope.error.code === 'dsh-acp/user-rejected'
            ? 'access-denied'
            : 'unavailable',
        )
        return
      }
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(scope.value)) {
        failed('unavailable')
        return
      }
      if (this.disposed) return
      const journal = this.deps.journal(scope.value, source, atSeq)
      const intent = journal.read()
      if (
        intent?.phase === 'creating' ||
        (intent?.phase === 'abandoned' && (restart?.scope !== scope.value || restart.attempt !== intent.attempt))
      ) {
        this.publishRecovery({
          kind: intent.phase === 'creating' ? 'unknown' : 'abandoned',
          scope: scope.value,
          source,
          atSeq,
          ...(intent.attempt && { attempt: intent.attempt }),
        })
        return
      }
      if (restart && (restart.scope !== scope.value || intent?.phase !== 'abandoned')) return
      if (intent !== undefined && 'child' in intent) child = intent.child as SessionId
      if (intent?.phase === 'workspace-attach') {
        failed('workspace-attach')
        return
      }
      if (child === undefined) {
        const check = await this.deps.unsupported(source, atSeq, scope.value).catch(() => undefined)
        if (this.disposed) return
        // A recovered child or an unresolved creation always takes precedence,
        // including when another coordinator updated this tab during the query.
        if (!sameForkIntent(journal.read(), intent)) return this.perform(source, atSeq, restart)
        if (check?.ok && check.value) {
          failed(check.value === 'historical-position' ? 'fork-history-unsupported' : 'fork-unsupported')
          return
        }
        if (check?.ok === false && check.error.code === 'dsh-acp/native-fork-scope-unavailable') {
          failed('unavailable')
          return
        }
        if (check?.ok === false && check.error.code === 'dsh-acp/user-rejected') {
          failed('access-denied')
          return
        }
        // Missing evidence (including a peer without this optional read grant)
        // leaves native admission in charge of the operation and its permissions.
        // A lost native response cannot be retried as another creation. Persist
        // uncertainty before dispatch, then refine it as soon as Native names a child.
        const creating = { phase: 'creating', attempt: randomUUID() } as const
        if (!journal.replace(intent, creating)) return
        try {
          let retained = false
          const remember = (id: SessionId) => {
            child = id
            retained = journal.replace(creating, { phase: 'created', child: id })
          }
          const result = await this.deps.sessions.fork({
            sessionId: source,
            atSeq,
            increaseTitle: true,
            onCreated: remember,
          })
          if (child === undefined) remember(result)
          if (!retained || child !== result) return
        } catch (error) {
          if (
            error instanceof SessionForkError &&
            error.sourceSessionId === source &&
            error.rpcError.code === 'session/workspace-attach-failed'
          ) {
            child = error.rpcError.details.sessionId
            if (!journal.replace(creating, { phase: 'workspace-attach', child })) return
            reason = 'workspace-attach'
          } else if (child === undefined) {
            // These native refusals occur before creation. An internal/transport
            // failure has no such guarantee and leaves the intent unresolved.
            const rejected =
              error instanceof SessionForkError &&
              error.sourceSessionId === source &&
              [
                'gateway/bad-request',
                'remote-access/denied',
                'session/not-found',
                'session/fork-unavailable',
                'session/migration-required',
              ].includes(error.rpcError.code)
            if (rejected) {
              if (!journal.replace(creating, undefined)) return
              if (error.rpcError.code === 'remote-access/denied') reason = 'access-denied'
            } else {
              if (!sameForkIntent(journal.read(), creating)) return
              outcomeUnknown = true
              this.publishRecovery({ kind: 'unknown', scope: scope.value, source, atSeq, attempt: creating.attempt })
            }
          }
          throw error
        }
      }
      if (this.disposed || child === undefined) return
      const created = { phase: 'created', child } as const
      if (!sameForkIntent(journal.read(), created)) return
      const registered = await this.deps.register(child, source, atSeq)
      if (this.disposed || !sameForkIntent(journal.read(), created)) return
      if (!registered.ok) {
        reason =
          registered.error.code === 'dsh-acp/native-fork-rejected'
            ? registered.error.details.reason
            : registered.error.code === 'remote-access/denied' || registered.error.code === 'dsh-acp/user-rejected'
              ? 'access-denied'
              : undefined
        throw registered.error
      }
      this.deps.open(child)
      try {
        journal.replace(created, undefined)
      } catch {
        // Creation, durable provenance and navigation already succeeded. Only
        // recovery-record cleanup remains; retrying it must not create or open.
        this.publishRecovery({ kind: 'cleanup', scope: scope.value, source, atSeq, child })
      }
    } catch (error) {
      if (error instanceof NativeForkJournalError) reason = 'storage'
      if (!outcomeUnknown) failed(reason)
    }
  }
}
