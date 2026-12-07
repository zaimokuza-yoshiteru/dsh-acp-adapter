import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import type { Session } from '@deepseek-ai/dsh-session'

let selecting: Session | undefined

/** Agent.model.select emits synchronously. These plugin writes change only a session, never the profile. */
export function selectSessionModel(agent: Pick<Agent, 'session' | 'model'>, selection: Readonly<ModelSelection>): void {
  const previous = selecting
  selecting = agent.session
  try {
    agent.model.select(selection)
  } finally {
    selecting = previous
  }
}

export function isSessionOnlyModelSelection(session: Session): boolean {
  return selecting === session
}
