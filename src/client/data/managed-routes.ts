import { createSnapshotStore, type SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { AcpOwnedRoutesView } from '../../contract/remote.ts'

const emptyRoutes: AcpOwnedRoutesView = { providers: [], historicalProviders: [] }
// Distinct snapshots let the composer offer a manual retry after the last
// automatic read. Neither grants ownership, even for a previously live route.
const failedRoutes: AcpOwnedRoutesView = { providers: [], historicalProviders: [] }
const retryDelays = [250, 1_000, 4_000] as const

export type UseRouteOwnership = SnapshotSelectorHook<AcpOwnedRoutesView>

export function includesRoute(providers: readonly string[], provider: string | undefined): boolean {
  return provider !== undefined && providers.includes(provider)
}

/** Only a live registration authorizes new actions. A historical route is a hint to check the session binding. */
export class ManagedAcpRouteCatalog {
  readonly store = createSnapshotStore(emptyRoutes)
  private revision = 0
  private disposed = false
  private retry?: ReturnType<typeof setTimeout>

  constructor(private readonly read: () => Promise<AcpOwnedRoutesView | undefined>) {}

  owns = (provider: string | undefined): boolean => includesRoute(this.store.getSnapshot().providers, provider)

  hasSnapshot(): boolean {
    return this.status === 'ready'
  }

  get status(): 'loading' | 'ready' | 'failed' {
    const current = this.store.getSnapshot()
    return current === emptyRoutes ? 'loading' : current === failedRoutes ? 'failed' : 'ready'
  }

  refresh(): Promise<void> {
    clearTimeout(this.retry)
    if (this.status === 'failed') this.store.set(emptyRoutes)
    return this.readRoutes(++this.revision, 0)
  }

  private async readRoutes(revision: number, attempt: number): Promise<void> {
    if (this.disposed || revision !== this.revision) return
    const routes = await this.read().catch(() => undefined)
    if (this.disposed || revision !== this.revision) return
    const delay = retryDelays[attempt]
    this.store.set(routes ?? (delay === undefined ? failedRoutes : emptyRoutes))
    if (routes === undefined && delay !== undefined) {
      this.retry = setTimeout(() => void this.readRoutes(revision, attempt + 1), delay)
    }
  }

  reset(): void {
    this.store.set(emptyRoutes)
    void this.refresh()
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.retry)
    this.store.set(emptyRoutes)
  }
}
