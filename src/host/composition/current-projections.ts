import type { Session } from '@deepseek-ai/dsh-session'
import type { Context } from '@deepseek-ai/cordis'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import type { ProjectionKeySelection } from '@deepseek-ai/dsh-session-projection'

/** A failed transition still exposes its accepted prefix. Do not make a live
 * decision from that prefix or from a key whose owner has been unloaded. */
export function currentProjections(
  registry: Context['sessionProjections'] | undefined,
  session: Session | ReadonlySessionData,
  keys: ProjectionKeySelection,
) {
  const snapshot = registry?.getProjections(session, keys)
  if (!snapshot || 'error' in snapshot) return undefined
  for (const key of keys) {
    const state = snapshot.meta[key]
    if (!state?.registered || state.error || state.seq !== snapshot.asOfSeq || !Object.hasOwn(snapshot.values, key))
      return undefined
  }
  return snapshot.values
}
