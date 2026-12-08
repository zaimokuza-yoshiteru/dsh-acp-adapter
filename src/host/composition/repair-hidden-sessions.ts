import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { SessionId, SessionLogOffset } from '@deepseek-ai/dsh-session'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { SessionAlreadyOwnedError, SessionPersistenceNotFoundError } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import { handoffWorkspaces } from '../handoff/destination.ts'
import { firstTurnOptionsRecord } from '../../domain/session/first-turn-options.ts'
import { unsentModelSwitchRecord } from '../../domain/session/unsent-model-switch.ts'
import type { AcpSidecar } from '../../persistence/sidecar.ts'

/** Older option and retry checkpoints could leave a completed ACP conversation listed as blank. */
export async function repairHiddenAcpSessions(
  ctx: Context,
  sidecar: Pick<AcpSidecar, 'listBindings'>,
  signal: AbortSignal,
): Promise<void> {
  const storage = ctx.sessionPersistence
  const cache = ctx.sessionProjectionCache
  const workspaces = handoffWorkspaces(ctx)
  if (!workspaces) return
  const repaired = new Set<SessionId>()
  const bindings = await sidecar.listBindings()
  if (bindings.length === 0 || signal.aborted) return
  // SQLite may migrate a JSONL on open, or rehydrate cold storage even for an existing SQLite row.
  const { JsonlSessionPersistence } = await import('@deepseek-ai/dsh-session-persistence-jsonl')
  if (!(storage instanceof JsonlSessionPersistence)) return
  for (const { dshSessionId } of bindings) {
    if (signal.aborted) return
    const id = SessionId(dshSessionId)
    if (ctx.sessions.get(id) || workspaces.archivedSessionIds.includes(id)) continue
    try {
      const record = await storage.stat(id, { signal })
      if (record?.formatStatus !== 'current' || record.location?.kind !== 'jsonl') continue
      const metadata = () => cache.cachedSnapshot(record.header, ['sessionListMetadata'])
      const previous = metadata()
      if (previous?.values.sessionListMetadata?.blank !== true) continue
      const readSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      const reader = await storage.open(id, 'read', { signal: readSignal })
      let physical
      try {
        physical = await reader.read(undefined, undefined, { signal: readSignal })
      } finally {
        await reader.close()
      }
      const own = (event: { seq: number }) => event.seq >= reader.inheritedEventCount
      const firstTurn = physical.events.find((event) => own(event) && event.type === 'turn/start')
      if (
        !firstTurn ||
        previous.asOfSeq >= firstTurn.seq ||
        !physical.events.some(
          (event) =>
            own(event) &&
            event.type === 'user/message' &&
            event.data.source.kind === 'user' &&
            event.data.content.some((part) => part.type !== 'text' || part.text.trim().length > 0),
        ) ||
        !physical.events.some((event) => {
          const record = own(event) && pluginRecordOf(event)
          return record && (record.type === firstTurnOptionsRecord || record.type === unsentModelSwitchRecord)
        })
      )
        continue
      if (readSignal.aborted || ctx.sessions.get(id)) continue
      // Recompute the physical cut independently. A prepared Session would append a synthetic end-seed.
      const rebuilt = ctx.sessionProjections.restore(
        {},
        physical.events,
        SessionLogOffset(0),
        reader.header,
        reader.inheritedEventCount,
      ).snapshot
      if (rebuilt.values.sessionListMetadata?.blank !== false) continue
      const lease = await storage.open(id, 'write', { signal: readSignal })
      try {
        const current = await storage.stat(id, { signal: readSignal })
        if (
          current?.revision !== record.revision ||
          readSignal.aborted ||
          ctx.sessions.get(id) ||
          workspaces.archivedSessionIds.includes(id) ||
          metadata()?.asOfSeq !== previous.asOfSeq ||
          metadata()?.values.sessionListMetadata?.blank !== true
        )
          continue
        const confirmed = () => {
          const row = metadata()
          return row?.asOfSeq === rebuilt.asOfSeq && row.values.sessionListMetadata?.blank === false
        }
        const settled = Promise.withResolvers<void>()
        const wake = () => settled.resolve()
        const off = ctx.on('domain/changed', (change) => {
          if (change.key === id && confirmed()) wake()
        })
        readSignal.addEventListener('abort', wake, { once: true })
        try {
          const projected = cache.coldSnapshot(reader.header, reader.inheritedEventCount, physical.events)
          if (projected.asOfSeq !== rebuilt.asOfSeq || projected.values.sessionListMetadata?.blank !== false) continue
          if (!confirmed() && !readSignal.aborted) await settled.promise
          if (confirmed()) repaired.add(id)
        } finally {
          off()
          readSignal.removeEventListener('abort', wake)
        }
      } finally {
        await lease.close()
      }
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof SessionAlreadyOwnedError || error instanceof SessionPersistenceNotFoundError) continue
      ctx.logger.warn('Could not refresh a historical ACP session in the session list.')
    }
  }
  if (repaired.size === 0 || signal.aborted) return
  const listed = await ctx.sessionController.list({}, signal)
  for (const summary of listed.items) {
    if (signal.aborted) return
    // The native visibility event upserts the actual list row and checks Session access per recipient.
    if (summary.blank || !repaired.has(summary.sessionId) || workspaces.archivedSessionIds.includes(summary.sessionId))
      continue
    try {
      ctx.emit('api-session/added', summary)
    } catch (error) {
      if (!(error instanceof AggregateError)) throw error
      ctx.logger.warn('A session list listener failed while publishing a repaired conversation.')
    }
  }
}
