import { randomUUID } from '@deepseek-ai/dsh-util-crypto'
export type NativeForkIntent =
  | { readonly phase: 'creating' | 'abandoned'; readonly attempt?: string }
  | { readonly phase: 'created' | 'opened' | 'workspace-attach'; readonly child: string }

export interface NativeForkJournal {
  read(): NativeForkIntent | undefined
  /** Update only the operation the caller observed. A newer owner wins. */
  replace(expected: NativeForkIntent | undefined, next: NativeForkIntent | undefined): boolean
}

export class NativeForkJournalError extends Error {
  override readonly name = 'NativeForkJournalError'

  constructor(cause: unknown) {
    super('ACP fork recovery journal is unavailable', { cause })
  }
}

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem' | 'removeItem'>

function decode(raw: string | null): NativeForkIntent | undefined {
  if (raw === null) return undefined
  const value: unknown = JSON.parse(raw)
  if (typeof value !== 'object' || value === null || !('phase' in value)) throw new Error('Invalid fork intent')
  const fields = Object.keys(value).length
  if (value.phase === 'creating' || value.phase === 'abandoned') {
    // Keep existing tab records readable after an in-place plugin update.
    if (fields === 1) return { phase: value.phase }
    if (
      fields === 2 &&
      'attempt' in value &&
      typeof value.attempt === 'string' &&
      /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(value.attempt)
    )
      return { phase: value.phase, attempt: value.attempt }
  }
  if (
    (value.phase === 'created' || value.phase === 'opened' || value.phase === 'workspace-attach') &&
    'child' in value &&
    typeof value.child === 'string' &&
    /^[A-Za-z0-9._-]{1,256}$/.test(value.child) &&
    fields === 2
  )
    return { phase: value.phase, child: value.child }
  throw new Error('Invalid fork intent')
}

/** Before a child id exists, even two requests for exactly the same cut must stay distinct. */
export function sameForkIntent(left: NativeForkIntent | undefined, right: NativeForkIntent | undefined): boolean {
  if (!left || !right) return left === right
  if (left.phase !== right.phase) return false
  return 'child' in left
    ? 'child' in right && left.child === right.child
    : !('child' in right) && left.attempt === right.attempt
}

/**
 * Recovery facts for one tab, Host Sidecar and exact fork request. They are never
 * authorization: every recovered child still passes the Host's resource and seed
 * checks. Unlike a viewing-store preference, failed persistence must stop dispatch.
 */
export function createNativeForkJournal(
  storage: () => Storage,
  scope: string,
  source: string,
  atSeq: number,
): NativeForkJournal {
  const key = `dsh.acp.native-fork.v1:${JSON.stringify([scope, source, atSeq])}`
  const checked = <T>(operation: (storage: Storage) => T): T => {
    try {
      return operation(storage())
    } catch (cause) {
      throw new NativeForkJournalError(cause)
    }
  }
  return {
    read: () => checked((storage) => decode(storage.getItem(key))),
    replace: (expected, next) =>
      checked((storage) => {
        const raw = storage.getItem(key)
        if (!sameForkIntent(decode(raw), expected)) return false
        if (next?.phase === 'abandoned') {
          if (raw === null || expected?.phase !== 'creating') throw new Error('Fork creation is no longer unknown')
          const archivedKey = `${key}:abandoned:${randomUUID()}`
          storage.setItem(archivedKey, raw)
          if (storage.getItem(archivedKey) !== raw) throw new Error('Unknown fork outcome was not retained')
        }
        const replacement = next === undefined ? null : JSON.stringify(next)
        if (replacement === null) storage.removeItem(key)
        else storage.setItem(key, replacement)
        if (storage.getItem(key) !== replacement) throw new Error('Fork journal update was not retained')
        return true
      }),
  }
}
