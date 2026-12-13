import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'
import type { MenuContribution } from '@deepseek-ai/dsh-client-ui-context-menu/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionAccessSource } from './session-action-access.ts'

export interface AuditTarget {
  readonly sessionId: SessionId
  readonly canExport: boolean
  readonly canReadRecovery: boolean
}

/** Recheck every grant used by this occurrence before reading or downloading,
 * including the time between a permission change and the next render. */
export function auditAccessCurrent(target: AuditTarget, source: SessionAccessSource): boolean {
  const allows = (action: string) => source(target.sessionId, action)?.getSnapshot() === true
  return (
    allows('dshAcp/backendOf') &&
    allows('dshAcp/auditTimeline') &&
    (!target.canExport || allows('dshAcp/activityPage')) &&
    (!target.canReadRecovery || allows('dshAcp/recoverySnapshot'))
  )
}

/** One verified main header owns the menu and recovery shortcut for this window.
 * Identity distinguishes a previous occurrence of the same Session after remount. */
export class AcpAuditNavigation {
  readonly target = createSnapshotStore<AuditTarget | null>(null)
  private present?: (isCurrent: () => boolean) => void
  private disposed = false

  constructor(private readonly canRead: (target: AuditTarget) => boolean) {}

  readonly claim = (target: AuditTarget, present: (isCurrent: () => boolean) => void): (() => void) => {
    if (this.disposed || !this.canRead(target)) return () => {}
    const owner = { ...target }
    this.present = present
    this.target.set(owner)
    return () => {
      if (this.target.getSnapshot() === owner) this.clear()
    }
  }

  readonly open = (owner: AuditTarget): void => {
    const isCurrent = () => this.target.getSnapshot() === owner && this.canRead(owner)
    if (isCurrent()) this.present?.(isCurrent)
  }

  menu(locale: ObservableSnapshot<unknown>, label: () => string): MenuContribution<'sessionHeader'> {
    return {
      id: 'dsh-acp.troubleshooting',
      target: 'sessionHeader',
      order: 300,
      observe: () => [locale, this.target],
      resolve: ({ sessionId }) => {
        const owner = this.target.getSnapshot()
        if (owner?.sessionId !== sessionId || !this.canRead(owner)) return []
        return [
          {
            id: 'troubleshooting',
            label: label(),
            icon: { key: 'dsh-acp.troubleshooting' },
            // Let the closing DSH Menu return focus to its trigger before Modal captures it.
            run: () => {
              requestAnimationFrame(() => this.open(owner))
            },
          },
        ]
      },
    }
  }

  private clear(): void {
    delete this.present
    this.target.set(null)
  }

  dispose(): void {
    this.disposed = true
    this.clear()
  }
}
