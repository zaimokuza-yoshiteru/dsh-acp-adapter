import { currentProjections } from '../composition/current-projections.ts'
/** Publish durable external-child discovery through DSH's parent-owned catalog. */
import type { Context } from '@deepseek-ai/cordis'
import type { Session, SessionHeader } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-subagent'
import type {} from '@deepseek-ai/dsh-workspace'
import type { AcpSidecar } from '../../persistence/sidecar.ts'

export function installExternalChildCatalog(
  ctx: Context,
  store: {
    get(id: string): Session | undefined
    flush(session: Session): Promise<boolean>
  },
  sidecar: Pick<AcpSidecar, 'isSessionDeleted'>,
): (header: SessionHeader, label: string) => Promise<void> {
  const pending = new Map<string, Map<string, { header: SessionHeader; label: string }>>()
  const publishing = new Map<string, Promise<void>>()
  let disposed = false
  ctx.effect(() => async () => {
    disposed = true
    pending.clear()
    await Promise.allSettled([...publishing.values()])
  })
  const publishPending = async (parent: Session): Promise<void> => {
    const children = pending.get(parent.id)
    if (children === undefined) return
    for (const [id, child] of children) {
      // Queued turns can outlive the Session that scheduled them. The new
      // session/created turn owns any facts still pending for that id.
      if (disposed || store.get(parent.id) !== parent) return
      if (sidecar.isSessionDeleted(parent.id) || sidecar.isSessionDeleted(id)) {
        children.delete(id)
        continue
      }
      const rows = currentProjections(ctx.sessionProjections, parent, ['subagentCatalog'])?.subagentCatalog
      // The native Subagent plugin may be absent or still loading. Keep facts
      // queued until it can own discovery; never start an Agent just to list it.
      if (!Array.isArray(rows)) return
      if (!rows.some((row) => row.id === id))
        parent.append('subagent/catalog', {
          version: 0,
          childId: child.header.id,
          childCreatedAt: child.header.createdAt,
          mode: 'one-shot',
          label: child.label,
        })
      if (!(await store.flush(parent))) throw new Error('ACP_SUBAGENT_CATALOG_NOT_DURABLE')
      if (store.get(parent.id) !== parent) return
      children.delete(id)
    }
    if (children.size === 0 && pending.get(parent.id) === children) pending.delete(parent.id)
  }
  const publish = (parent: Session): Promise<void> => {
    const previous = publishing.get(parent.id) ?? Promise.resolve()
    const task = previous.catch(() => {}).then(() => publishPending(parent))
    publishing.set(parent.id, task)
    const release = (): void => {
      if (publishing.get(parent.id) === task) publishing.delete(parent.id)
    }
    void task.then(release, release)
    return task
  }
  const resume = (parent: Session): void => {
    void publish(parent).catch(() =>
      ctx.logger.warn('ACP external-child catalog publication will be retried when the parent is reopened.'),
    )
  }
  ctx.on('workspace/session-deleted', ({ sessionIds }) => {
    const deleted = new Set<string>(sessionIds)
    for (const [id, children] of pending) {
      if (deleted.has(id)) children.clear()
      else for (const child of children.keys()) if (deleted.has(child)) children.delete(child)
      if (!children.size) pending.delete(id)
    }
  })
  ctx.on('session/created', resume)
  ctx.inject(['subagents'], () => {
    for (const id of pending.keys()) {
      const parent = store.get(id)
      if (parent !== undefined) resume(parent)
    }
  })
  return async (header, label) => {
    if (
      disposed ||
      header.parentSession === undefined ||
      sidecar.isSessionDeleted(header.id) ||
      sidecar.isSessionDeleted(header.parentSession)
    )
      return
    const children = pending.get(header.parentSession) ?? new Map()
    children.set(header.id, { header, label })
    pending.set(header.parentSession, children)
    const parent = store.get(header.parentSession)
    if (parent !== undefined) await publish(parent)
  }
}
