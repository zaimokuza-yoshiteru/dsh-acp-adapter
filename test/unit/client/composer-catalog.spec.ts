import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ModelCatalogState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { expect, it } from 'vitest'
import { createComposerCatalog } from '../../../src/client/coordinator/composer-catalog.ts'

function ready(provider: string): ModelCatalogState {
  return {
    status: 'ready',
    error: null,
    value: { default: { provider, model: 'm' }, groups: [], failures: [], routableProviders: [provider] },
  }
}

it('uses only current DSH defaults and withdraws them while an account change refreshes or fails', () => {
  const { defaults, connect, modelCatalog } = createComposerCatalog()
  expect(defaults.getSnapshot()).toBeNull()
  expect(modelCatalog.getSnapshot()).toBeNull()
  const before = ready('acp-codex')
  const after = ready('acp-devin')
  const catalogState = createSnapshotStore(before)
  const observed: unknown[] = []
  const unsubscribe = defaults.subscribe(() =>
    observed.push(defaults.getSnapshot()?.provider ?? defaults.getSnapshot()),
  )
  const disconnect = connect(catalogState)
  expect(defaults.getSnapshot()).toEqual(before.value?.default)
  catalogState.set({ ...before, status: 'loading' })
  expect(defaults.getSnapshot()).toBeUndefined()
  catalogState.set({ ...before, status: 'error', error: 'offline' })
  expect(defaults.getSnapshot()).toBeNull()
  expect(modelCatalog.getSnapshot()).toBeNull()
  catalogState.set(after)
  expect(modelCatalog.getSnapshot()).toEqual(after.value)
  disconnect()
  catalogState.set(before)
  expect(observed).toEqual(['acp-codex', undefined, null, 'acp-devin', null])
  unsubscribe()
})

it('keeps the new directory authoritative when the previous service updates or disconnects late', () => {
  const { defaults, connect, modelCatalog } = createComposerCatalog()
  const old = createSnapshotStore(ready('acp-codex'))
  const disconnect = connect(old)
  const next = ready('deepseek-account')
  const stop = connect(createSnapshotStore(next))
  old.set(ready('acp-devin'))
  disconnect()
  expect(defaults.getSnapshot()).toEqual(next.value?.default)
  expect(modelCatalog.getSnapshot()).toBe(next.value)
  stop()
  expect(modelCatalog.getSnapshot()).toBeNull()
})
