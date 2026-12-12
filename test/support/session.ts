import { Context } from '@deepseek-ai/cordis'
import { createLiveSession, MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import {
  checkSessionLog,
  type Session,
  type SessionEvent,
  type SessionHeader,
  type SessionId,
  type SessionLogOffset,
} from '@deepseek-ai/dsh-session'
import { ArraySessionData, buildForkCreation } from '@deepseek-ai/dsh-session-data'
import { Session as SessionStoreEntry } from '@deepseek-ai/dsh-session-store'

// Only isolated, unregistered logs share this provider. Context-owned projections
// must be evaluated against the same service on which they were registered.
const detached = new Context()
new MemorySessionDataService(detached)

/** A standalone Session for synchronous fixtures that own no Store or persistence. */
export function detachedSession(
  id: SessionId,
  seed?: readonly SessionEvent[],
  header?: SessionHeader,
  inheritedEventCount?: SessionLogOffset,
): Session {
  return boundSession(detached, id, seed, header, inheritedEventCount)
}

/** Use the Host's fork algorithm and publish the resulting child in the test Store. */
export function forkLiveSession(ctx: Context, source: Session, id: SessionId): Promise<Session> {
  const last = source.snapshotEvents().at(-1)
  if (!last) throw new Error('A fork requires an event boundary')
  const { header, options } = buildForkCreation(source.readonlyView(), id, { at: last.seq })
  return createLiveSession(ctx, { id, meta: header, ...options })
}

export function boundSession(
  ctx: Context,
  ...[id, seed, header, inheritedEventCount]: Parameters<typeof detachedSession>
): Session {
  const log = checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot')
  return SessionStoreEntry.fromData(new ArraySessionData(log, ctx.sessionData), { mode: 'create' })
}

/** Reopen an isolated, already checked journal using the host's normal restore path. */
export function restoreDetachedSession(log: ReturnType<typeof checkSessionLog>): Session {
  return SessionStoreEntry.fromData(new ArraySessionData(log, detached.sessionData), { mode: 'restore' })
}
