import type { Session } from '@deepseek-ai/dsh-session'
import type { ProjectionSnapshot } from '@deepseek-ai/dsh-session-projection'
import type { Context } from '@deepseek-ai/cordis'

/** Fail at the missing fixture value, before a less useful property-access error. */
export function required<T>(value: T, label = 'Expected fixture value'): NonNullable<T> {
  if (value === null || value === undefined) throw new Error(label)
  return value
}

/** A missing registration or failed transition must never satisfy an absence check. */
export function requiredProjection<K extends Extract<keyof ProjectionSnapshot['values'], string>>(
  host: { ctx: Context },
  session: Session,
  key: K,
) {
  const snapshot = host.ctx.sessionProjections.getProjections(session, [key])
  const state = snapshot.meta[key]
  if (
    'error' in snapshot ||
    !state?.registered ||
    state.error ||
    state.seq !== snapshot.asOfSeq ||
    !Object.hasOwn(snapshot.values, key)
  )
    throw new Error(`Missing or stale projection: ${key}`, { cause: snapshot.error })
  return snapshot.values[key]
}
