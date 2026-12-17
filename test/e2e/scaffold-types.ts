import type { LaunchOptions } from '#host-scaffold'

// Typecheck only. Missing replay declarations must not silently turn the fixture API into any.
type Route<T extends NonNullable<LaunchOptions['replayProviders']>[number]> = T
export type ValidRoute = Route<{ id: 'fixture'; models: [{ id: 'model' }] }>
// @ts-expect-error Provider IDs must be strings.
export type InvalidProvider = Route<{ id: 42 }>
// @ts-expect-error Model IDs must be strings.
export type InvalidModel = Route<{ id: 'fixture'; models: [{ id: 99 }] }>
