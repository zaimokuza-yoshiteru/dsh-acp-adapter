import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-persistence'

/** Match the exact selection append in the durable child before retiring a fallback or reporting recovery. */
export async function hasPersistedModelSelection(
  ctx: Context,
  agent: Agent,
  seq: number,
  selection: Readonly<ModelSelection>,
): Promise<boolean> {
  const persistence = ctx.get('sessionPersistence', false)
  if (persistence === undefined) return false
  const session = agent.session
  await using stored = await persistence.open(session.id, 'read')
  const event = (await stored.read(seq, 1)).events[0]
  return (
    ctx.get('sessions', false)?.get(session.id) === session &&
    isDeepStrictEqual(stored.header, session.header) &&
    event?.seq === seq &&
    event.type === 'model/selection' &&
    isDeepStrictEqual(event.data, selection)
  )
}
