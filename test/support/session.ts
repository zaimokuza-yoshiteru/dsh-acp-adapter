import type { Context } from '@deepseek-ai/cordis'
import { createLiveSession } from '@deepseek-ai/dsh-agent-loop-testkit'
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

/** A standalone Session for synchronous fixtures that own no Store or persistence. */
export function detachedSession(
  id: SessionId,
  seed?: readonly SessionEvent[],
  header?: SessionHeader,
  inheritedEventCount?: SessionLogOffset,
): Session {
  const log = checkSessionLog(id, header, seed, inheritedEventCount, 'snapshot')
  return SessionStoreEntry.fromData(new ArraySessionData(log), { mode: 'create' })
}

/** Use the Host's fork algorithm and publish the resulting child in the test Store. */
export function forkLiveSession(ctx: Context, source: Session, id: SessionId): Promise<Session> {
  const last = source.snapshotEvents().at(-1)
  if (!last) throw new Error('A fork requires an event boundary')
  const { header, options } = buildForkCreation(source.readonlyView(), id, { at: last.seq })
  return createLiveSession(ctx, { id, meta: header, ...options })
}
