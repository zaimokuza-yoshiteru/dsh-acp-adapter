import { useSyncExternalStore } from 'react'
import type { ComposerDefaults } from '../coordinator/composer-catalog.ts'

export function useComposerDefault(defaults: ComposerDefaults) {
  return useSyncExternalStore(defaults.subscribe, defaults.getSnapshot)
}

function providerOf(value: unknown): string | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const provider = (value as { readonly provider?: unknown }).provider
  return typeof provider === 'string' ? provider : undefined
}

type SelectionProjection<T> = { readonly lastUsed?: T | null; readonly next?: T | null }

/** The host publishes pending ?? lastUsed as next. Older snapshots may carry only lastUsed.
 * An explicit clear alongside history gives no confirmed account or Agent to address. */
export function composerSelection<T>(
  view: SelectionProjection<T> | null | undefined,
  fallback: T | undefined,
): T | undefined {
  if (view?.next === undefined) return view?.lastUsed ?? fallback
  return view.next ?? (view.lastUsed == null ? fallback : undefined)
}

export function selectedAgentProvider(value: unknown, fallbackProvider?: string): string | undefined {
  const view = typeof value === 'object' && value !== null ? (value as SelectionProjection<unknown>) : undefined
  return providerOf(composerSelection(view, { provider: fallbackProvider }))
}
