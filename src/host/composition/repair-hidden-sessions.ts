import { addAbortListener } from 'node:events'
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import {
  checkSessionLog,
  SessionId,
  SessionLogOffset,
  type CheckSessionLogResult,
  type Session,
  type SessionSeq,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData, ReadonlyArraySessionData } from '@deepseek-ai/dsh-session-data'
import { pluginRecordOf, Session as StoredSession } from '@deepseek-ai/dsh-session-store'
import {
  SessionAlreadyOwnedError,
  SessionFormatUnsupportedError,
  SessionPersistenceCorruptionError,
  SessionPersistenceNotFoundError,
  type SessionPersistenceSnapshot,
} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import { currentProjections } from './current-projections.ts'
import { handoffWorkspaces } from '../handoff/destination.ts'
import { firstTurnOptionsRecord } from '../../domain/session/first-turn-options.ts'
import { unsentModelSwitchRecord } from '../../domain/session/unsent-model-switch.ts'
import type { AcpSidecar } from '../../persistence/sidecar.ts'
import { acpCanonicalHash16 } from '../../persistence/sidecar-values.ts'

/**
 * Cache.write needs a Session. Its readonlyView and every state must end at the
 * physical log, even for an interrupted turn. Replay the surface in a separate
 * memory array so Session.fromData's resume marker cannot enter that log or view.
 * Neither array owns a persistence handle or enters the Session Store.
 */
class HistoricalSession extends ReadonlyArraySessionData implements Session {
  readonly id = this.header.id
  readonly firstLiveSeq = this.seq
  readonly firstLifecycleSeq = this.seq
  readonly currentBatchPublication = undefined
  readonly surface: Session['surface']
  readonly requestHeader: Session['requestHeader']
  readonly requestContext: Session['requestContext']
  readonly toolHistory: Session['toolHistory']
  readonly deriveMessages: Session['deriveMessages']
  readonly deriveEventMessage: Session['deriveEventMessage']

  constructor(ctx: Context, log: CheckSessionLogResult) {
    super(log, ctx.sessionData)
    const replay = StoredSession.fromData(new ArraySessionData({ ...log, events: [...log.events] }, ctx.sessionData), {
      mode: 'restore',
      projections: ctx.sessions.messageProjections,
    })
    this.surface = replay.surface
    this.requestHeader = replay.requestHeader.bind(replay)
    this.requestContext = replay.requestContext.bind(replay)
    this.toolHistory = replay.toolHistory.bind(replay)
    this.deriveMessages = replay.deriveMessages.bind(replay)
    this.deriveEventMessage = replay.deriveEventMessage.bind(replay)
  }

  ownEvents() {
    return this.events.slice(this.inheritedEventCount)
  }

  isOwnSeq(seq: SessionSeq) {
    return seq >= this.inheritedEventCount && seq < this.seq
  }

  override append(): never {
    throw new Error('A historical ACP session is read-only.')
  }
}

const listKeys = ['sessionListMetadata'] as const

// Directory enumeration and reads may outlive their signal. Drop late results,
// including rejections. Never detach a write open, cache commit or lease close.
async function readOnly<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  const stopped = Promise.withResolvers<never>()
  const listener = addAbortListener(signal, () => stopped.reject(signal.reason))
  try {
    const value = await Promise.race([operation, stopped.promise])
    signal.throwIfAborted()
    return value
  } finally {
    listener[Symbol.dispose]()
  }
}

// Native error messages can contain session paths or log fragments.
export function historyRepairError(error: unknown): string {
  if (error instanceof SessionPersistenceCorruptionError) return 'corrupt'
  if (error instanceof SessionFormatUnsupportedError) return 'unsupported-format'
  if (error instanceof DOMException && error.name === 'TimeoutError') return 'timeout'
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  if (
    typeof code === 'string' &&
    ['EACCES', 'EPERM', 'ENOSPC', 'EIO', 'EROFS', 'EMFILE', 'SESSION_DATA_CORRUPT'].includes(code)
  )
    return code
  return 'unknown'
}

/** Older option and retry checkpoints could leave a completed ACP conversation listed as blank. */
export async function repairHiddenAcpSessions(
  ctx: Context,
  sidecar: Pick<AcpSidecar, 'listBindings'>,
  signal: AbortSignal,
): Promise<void> {
  if (signal.aborted) return
  const workspaces = handoffWorkspaces(ctx)
  if (!workspaces) return
  // Resolve the optional peer separately so a failure inside an installed provider still surfaces.
  try {
    import.meta.resolve('@deepseek-ai/dsh-session-persistence-jsonl')
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ERR_MODULE_NOT_FOUND') return
    throw error
  }
  const { JsonlSessionPersistence } = await import('@deepseek-ai/dsh-session-persistence-jsonl')
  if (signal.aborted) return
  // SQLite may migrate a JSONL on open, or rehydrate cold storage even for an existing SQLite row.
  const storage = ctx.sessionPersistence
  if (!(storage instanceof JsonlSessionPersistence)) return
  const bindings = await sidecar.listBindings()
  if (bindings.length === 0 || signal.aborted) return
  const cache = ctx.sessionProjectionCache
  const projections = ctx.sessionProjections
  const repaired = new Set<SessionId>()
  const archived = new Set(workspaces.archivedSessionIds)
  const candidates = new Set<SessionId>()
  for (const { dshSessionId } of bindings) {
    const id = SessionId(dshSessionId)
    if (!archived.has(id) && !ctx.sessions.get(id)) candidates.add(id)
  }
  if (candidates.size === 0) return

  // JSONL stat searches every project for one ID. One concurrency-limited native
  // listing instead skips deleted IDs across restarts, without pruning bindings
  // or delaying the rediscovery of a restored log.
  let records: Map<SessionId, SessionPersistenceSnapshot> | undefined
  try {
    const snapshots = await readOnly(storage.list({ signal }), signal)
    records = new Map()
    for (const record of snapshots) {
      if (candidates.has(record.header.id)) records.set(record.header.id, record)
    }
  } catch (error) {
    if (signal.aborted) return
    // Another project's broken directory must not hide healthy ACP sessions.
    ctx.logger.warn(
      `Could not list historical ACP sessions [stage=list error=${historyRepairError(error)}]. Checking bound sessions individually.`,
    )
  }
  const warned = new Set<string>()
  for (const id of records?.keys() ?? candidates) {
    if (signal.aborted) return
    const unavailable = () => ctx.sessions.get(id) || workspaces.archivedSessionIds.includes(id)
    if (unavailable()) continue
    let stage = 'stat'
    try {
      const record = records ? records.get(id) : await readOnly(storage.stat(id, { signal }), signal)
      if (signal.aborted) return
      if (record?.formatStatus !== 'current' || record.location?.kind !== 'jsonl') continue
      stage = 'metadata'
      const metadata = () => projections.getProjectionsFromCache(record.header, listKeys)
      const previous = metadata()
      const row = previous?.meta.sessionListMetadata
      if (!row?.registered || row.error || previous?.values.sessionListMetadata?.blank !== true) continue
      const readSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      const unchanged = async () => {
        stage = 'stat'
        const current = await readOnly(storage.stat(id, { signal: readSignal }), readSignal)
        return (
          current?.formatStatus === 'current' &&
          current.revision === record.revision &&
          current.location?.path === record.location?.path &&
          !readSignal.aborted &&
          !unavailable()
        )
      }
      // The listing can be older than an individual lookup by the time we
      // reach this candidate. Revalidate before opening even a read handle.
      if (records && !(await unchanged())) continue
      if (readSignal.aborted) continue
      stage = 'read'
      const data = await readOnly(ctx.sessionData.open(id, { mode: 'read', signal: readSignal }), readSignal)
      // A read open can synthesize turn closers. Ignore those and refold without
      // the stale checkpoint that the persisted provider may have seeded.
      const end = data.persistedEventCount
      if (end === undefined || end > data.seq || readSignal.aborted) continue
      const events = await readOnly(data.readEvents(SessionLogOffset(0), end), readSignal)
      const own = (event: { seq: number }) => event.seq >= data.inheritedEventCount
      const firstTurn = events.find((event) => own(event) && event.type === 'turn/start')
      if (
        !firstTurn ||
        row.seq >= firstTurn.seq ||
        !events.some(
          (event) =>
            own(event) &&
            event.type === 'user/message' &&
            event.data.source.kind === 'user' &&
            event.data.content.some((part) => part.type !== 'text' || part.text.trim().length > 0),
        ) ||
        !events.some((event) => {
          const record = own(event) && pluginRecordOf(event)
          return record && (record.type === firstTurnOptionsRecord || record.type === unsentModelSwitchRecord)
        })
      )
        continue
      if (readSignal.aborted || unavailable()) continue
      stage = 'replay'
      const log = checkSessionLog(id, data.header, events, data.inheritedEventCount, 'shared-frozen')
      const session = new HistoricalSession(ctx, log)
      if (
        session.seq !== end ||
        currentProjections(projections, session, listKeys)?.sessionListMetadata?.blank !== false
      )
        continue

      // A *persistence* handle only holds exclusive ownership on a current
      // JSONL. A sessionData write open would persist interrupted-turn closers.
      // Recheck before claiming ownership (a legacy artifact can migrate on open)
      // and again inside the lease to catch a concurrent writer.
      if (!(await unchanged()) || readSignal.aborted) continue
      {
        stage = 'lease'
        await using lease = await storage.open(id, 'write', { signal: readSignal })
        if (readSignal.aborted || lease.inheritedEventCount !== data.inheritedEventCount) continue
        if (!(await unchanged()) || readSignal.aborted) continue
        stage = 'write'
        const beforeWrite = metadata()
        if (
          beforeWrite?.meta.sessionListMetadata?.seq !== row.seq ||
          beforeWrite.values.sessionListMetadata?.blank !== true
        )
          continue
        await cache.write(session)
      }
      if (signal.aborted) return
      const confirmed = metadata()
      if (confirmed?.meta.sessionListMetadata?.seq === end - 1 && confirmed.values.sessionListMetadata?.blank === false)
        repaired.add(id)
    } catch (error) {
      if (signal.aborted) return
      if (error instanceof SessionAlreadyOwnedError || error instanceof SessionPersistenceNotFoundError) continue
      const reason = `stage=${stage} error=${historyRepairError(error)}`
      if (warned.has(reason)) continue
      warned.add(reason)
      ctx.logger.warn(`Could not refresh a historical ACP session [${reason} session=${acpCanonicalHash16(id)}].`)
    }
  }
  if (repaired.size === 0 || signal.aborted) return
  const listed = await readOnly(ctx.sessionController.list({}, signal), signal).catch((error: unknown) => {
    if (!signal.aborted) throw error
  })
  if (!listed) return
  for (const summary of listed.items) {
    if (signal.aborted) return
    // The native visibility event upserts the actual list row and checks Session access per recipient.
    if (
      summary.blank ||
      !repaired.has(summary.sessionId) ||
      ctx.sessions.get(summary.sessionId) ||
      workspaces.archivedSessionIds.includes(summary.sessionId)
    )
      continue
    try {
      ctx.emit('api-session/added', summary)
    } catch (error) {
      if (!(error instanceof AggregateError)) throw error
      ctx.logger.warn('A session list listener failed while publishing a repaired conversation.')
    }
  }
}
