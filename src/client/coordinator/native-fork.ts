import { SessionForkError } from '@deepseek-ai/dsh-api-session-controller/client'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpNativeForkRejection } from '../../contract/remote.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import {
  NativeForkJournalError,
  sameForkIntent,
  type NativeForkIntent,
  type NativeForkJournal,
} from './native-fork-journal.ts'

export type NativeForkFailure =
  | 'workspace-attach'
  | 'storage'
  | 'access-denied'
  | 'auth-required'
  | 'fork-unsupported'
  | 'fork-history-unsupported'
  | AcpNativeForkRejection

function forkFailure(code?: string): NativeForkFailure | undefined {
  if (code === 'dsh-acp/auth-required') return 'auth-required'
  if (code === 'dsh-acp/user-rejected' || code === 'remote-access/denied') return 'access-denied'
}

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
  readonly fork: UiWorkspace['forkSession']
  readonly scope: AcpRemoteLike['nativeForkScope']
  readonly unsupported: AcpRemoteLike['nativeForkUnsupported']
  readonly prepare?: AcpRemoteLike['prepareNativeFork']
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

  private async perform(
    source: SessionId,
    atSeq: number,
    restart?: NativeForkRecovery,
    expected?: { scope: string; intent?: NativeForkIntent },
  ): Promise<void> {
    let child: SessionId | undefined
    let reason: NativeForkFailure | undefined
    let outcomeUnknown = false
    const failed = (reason?: NativeForkFailure): void => {
      if (!this.disposed) this.deps.failed(source, child, reason)
    }
    try {
      const scope = await this.deps.scope(source)
      if (!scope.ok) {
        failed(forkFailure(scope.error.code) ?? 'unavailable')
        return
      }
      if (!/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(scope.value)) {
        failed('unavailable')
        return
      }
      if (this.disposed) return
      if (expected && scope.value !== expected.scope) {
        failed('unavailable')
        return
      }
      const journal = this.deps.journal(scope.value, source, atSeq)
      const intent = journal.read()
      // A rebuild owns only an empty slot. Recovery may adopt only the exact record just observed.
      if (expected && !sameForkIntent(intent, expected.intent)) return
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
      if (intent?.phase === 'opened' && !this.deps.prepare) {
        failed('unavailable')
        return
      }
      let operationId: string | undefined
      let registeredAlready = false
      let needsPrepare = child !== undefined && !!this.deps.prepare
      if (child === undefined) {
        const check = await this.deps.unsupported(source, atSeq, scope.value).catch(() => undefined)
        if (this.disposed) return
        // A recovered child or an unresolved creation always takes precedence,
        // including when another coordinator updated this tab during the query.
        const latest = journal.read()
        if (!sameForkIntent(latest, intent)) {
          if (expected || restart || !latest || latest.phase === 'opened') return
          return this.perform(source, atSeq, undefined, { scope: scope.value, intent: latest })
        }
        if (!check?.ok) {
          failed(forkFailure(check?.error.code) ?? 'unavailable')
          return
        }
        if (check.value === 'needs-prepare') needsPrepare = true
        else if (check.value !== false) {
          failed(
            check.value === 'historical-position'
              ? 'fork-history-unsupported'
              : check.value === true
                ? 'fork-unsupported'
                : 'unavailable',
          )
          return
        }
      }
      if (needsPrepare) {
        const id = randomUUID()
        const result = await this.deps.prepare?.(source, atSeq, scope.value, id, child)
        if (this.disposed || !sameForkIntent(journal.read(), intent)) return
        if (!result?.ok) {
          failed(forkFailure(result?.error.code) ?? 'unavailable')
          return
        }
        if (result.value === 'ready') operationId = id
        else if (child && result.value === 'bound' && intent?.phase === 'opened') {
          // Only a confirmed open followed by a durable binding completes the previous branch.
          if (!journal.replace(intent, undefined)) return
          return this.perform(source, atSeq, undefined, { scope: scope.value })
        } else if (child && (result.value === 'registered' || result.value === 'bound')) registeredAlready = true
        else if (!child || result.value !== 'ordinary') {
          failed(
            result.value === 'fork-unsupported'
              ? 'fork-unsupported'
              : result.value === 'historical-position'
                ? 'fork-history-unsupported'
                : 'unavailable',
          )
          return
        }
      }
      if (child === undefined) {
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
          // Workspace places the child and increments the inherited title after
          // remember runs. It leaves navigation to us until registration succeeds.
          const result = await this.deps.fork(source, remember, { atSeq })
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
      const created = intent?.phase === 'opened' ? intent : ({ phase: 'created', child } as const)
      if (!sameForkIntent(journal.read(), created)) return
      const registered = registeredAlready
        ? { ok: true as const }
        : operationId
          ? await this.deps.register(child, source, atSeq, operationId, scope.value)
          : await this.deps.register(child, source, atSeq)
      if (this.disposed || !sameForkIntent(journal.read(), created)) return
      if (!registered.ok) {
        reason =
          registered.error.code === 'dsh-acp/native-fork-rejected'
            ? registered.error.details.reason
            : forkFailure(registered.error.code)
        throw registered.error
      }
      this.deps.open(child)
      // Keep the seed addressable for an explicit recheck until the first
      // remote binding exists. No grant or operation ID is persisted.
      if (created.phase === 'opened') return
      if (operationId) {
        journal.replace(created, { phase: 'opened', child })
        return
      }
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
