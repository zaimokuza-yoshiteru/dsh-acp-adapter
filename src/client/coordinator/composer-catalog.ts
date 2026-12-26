import type { ModelCatalogState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { ModelCatalog, ModelCatalogSelection } from '@deepseek-ai/dsh-api-settings-controller/types'
import { createSnapshotStore, type ObservableSnapshot } from '@deepseek-ai/dsh-client-store'

// undefined while discovery is pending, null when no directory/default is available.
export type ComposerDefaults = ObservableSnapshot<ModelCatalogSelection | null | undefined>
export type DisplayCatalog = ObservableSnapshot<ModelCatalog | null | undefined>

/** The optional DSH directory owns discovery, retries, credentials and connection
 * changes. Share its current ready value. Never expose a previous account's
 * retained data during a refresh, after an error or after the service leaves. */
export function createComposerCatalog() {
  const modelCatalog = createSnapshotStore<ModelCatalog | null | undefined>(null)
  const defaults: ComposerDefaults = {
    subscribe: modelCatalog.subscribe,
    getSnapshot() {
      const catalog = modelCatalog.getSnapshot()
      return catalog ? catalog.default : catalog
    },
  }
  let current: ObservableSnapshot<ModelCatalogState> | undefined
  function connect(source: ObservableSnapshot<ModelCatalogState>) {
    current = source
    const sync = () => {
      if (current !== source) return
      const { status, value } = source.getSnapshot()
      modelCatalog.set(status === 'ready' ? value : status === 'error' ? null : undefined)
    }
    const unsubscribe = source.subscribe(sync)
    sync()
    return () => {
      unsubscribe()
      if (current !== source) return
      current = undefined
      modelCatalog.set(null)
    }
  }
  return { modelCatalog, defaults, connect }
}
