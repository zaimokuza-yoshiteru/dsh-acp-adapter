import type { SessionListState } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** Refresh ACP settings when the native descendant catalogs or model selections change.
 * This key never grants membership: the Host's live ACP roster remains authoritative.
 */
export function projectionRevision(
  root: SessionId,
  projections: SessionListState['projectionsBySession'],
  runtime?: (id: SessionId) => unknown,
): string {
  const visited = new Set<SessionId>()
  const revisions: unknown[] = []
  const visit = (id: SessionId): void => {
    if (visited.has(id)) return
    visited.add(id)
    const projection = projections[id]
    const catalog = projection?.values.subagentCatalog
    revisions.push([
      id,
      projection?.state,
      catalog,
      projection?.values.modelSelection,
      runtime?.(id),
      ...(id === root && projection?.values.agentTeam?.enabled ? [true] : []),
    ])
    for (const child of catalog ?? []) if (child.mode === 'continuable') visit(child.id)
  }
  visit(root)
  return JSON.stringify(revisions)
}

/** Resolve the native direct parent only inside this lead's current, continuable branch.
 * The caller separately checks the Host roster and follow permission. */
export function memberAddress(
  root: SessionId,
  member: SessionId,
  projections: SessionListState['projectionsBySession'],
): SubagentAddress | undefined {
  const pending = new Set([root])
  for (const parent of pending) {
    const projection = projections[parent]
    // state tracks explicit baseline reads. A live catalog can already be
    // populated by session/follow while that independent read is idle.
    if (!projection || projection.state === 'error' || projection.state === 'migration-required') continue
    for (const child of projection.values.subagentCatalog ?? []) {
      if (child.mode !== 'continuable' || pending.has(child.id)) continue
      if (child.id === member) return { parentSessionId: parent, childSessionId: member, mode: child.mode }
      pending.add(child.id)
    }
  }
  return undefined
}
