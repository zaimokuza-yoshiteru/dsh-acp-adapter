import { isDeepStrictEqual } from 'node:util'
import type { AcpBindingData } from '../../persistence/sidecar.ts'
import type { AcpNativeForkSource } from '../../persistence/native-fork-source.ts'
import type { resolveAntigravityCut } from './antigravity-legacy-fork.ts'

export function requireForkState(ok: unknown): asserts ok {
  if (!ok) throw new Error('ACP fork state is unavailable')
}

export type ForkAuthority = { principal: unknown; scope: string; authorize: () => void }
type Cut = Awaited<ReturnType<typeof resolveAntigravityCut>>
export interface PreparedFork {
  source: string
  at: number
  owner: object
  seq: number
  binding: AcpBindingData
  cut: Cut
  authority: ForkAuthority
  current: () => boolean
  recheck: () => Promise<void>
  reload: (signal?: AbortSignal) => Promise<string>
}
type Grant = PreparedFork & { expires: number; operationId: string; child: string | undefined }

export class ForkGrants {
  private readonly pending = new Map<string, Grant>()
  private readonly registered = new Map<string, Grant>()
  private closed = false
  private prune() {
    for (const map of [this.pending, this.registered])
      for (const [k, g] of map) if (g.expires <= Date.now()) map.delete(k)
  }
  private readonly active = new Map<string, string>()
  private reserve(id: string, source: string) {
    this.prune()
    requireForkState(
      !this.closed &&
        id &&
        !this.pending.has(id) &&
        !this.active.has(id) &&
        ![...this.registered.values()].some((g) => g.operationId === id) &&
        ![...this.active.values()].includes(source) &&
        this.pending.size + this.registered.size + this.active.size < 64,
    )
    this.active.set(id, source)
  }
  async prepare(operationId: string, source: string, work: () => Promise<PreparedFork>, child?: string) {
    this.reserve(operationId, source)
    try {
      const prepared = await work()
      prepared.authority.authorize()
      requireForkState(!this.closed && prepared.source === source && prepared.current())
      this.pending.set(operationId, { ...prepared, operationId, child, expires: Date.now() + 120000 })
    } finally {
      this.active.delete(operationId)
    }
  }
  async register(
    operationId: string,
    authority: ForkAuthority,
    source: AcpNativeForkSource,
    write: () => Promise<void>,
  ) {
    this.prune()
    const grant = this.pending.get(operationId)
    requireForkState(
      grant &&
        !this.closed &&
        ![...this.active.values()].includes(grant.source) &&
        (!grant.child || grant.child === source.dshSessionId) &&
        grant.source === source.sourceSessionId &&
        grant.at === source.atSeq &&
        authority.scope === grant.authority.scope &&
        isDeepStrictEqual(authority.principal, grant.authority.principal),
    )
    // Transfer the slot synchronously. It remains reserved throughout durable registration.
    this.pending.delete(operationId)
    this.active.set(operationId, grant.source)
    try {
      const check = async () => {
        authority.authorize()
        requireForkState(!this.closed && grant.expires > Date.now() && grant.current())
        await grant.recheck()
        authority.authorize()
        requireForkState(!this.closed && grant.expires > Date.now() && grant.current())
      }
      await check()
      await write()
      await check()
      this.registered.set(source.dshSessionId, {
        ...grant,
        child: source.dshSessionId,
        authority,
        current: () => {
          try {
            authority.authorize()
            return !this.closed && grant.current()
          } catch {
            return false
          }
        },
      })
    } finally {
      this.active.delete(operationId)
    }
  }
  take(source: AcpNativeForkSource, binding: AcpBindingData) {
    this.prune()
    const g = this.registered.get(source.dshSessionId)
    if (!g) return
    requireForkState(![...this.active.values()].includes(g.source))
    this.registered.delete(source.dshSessionId)
    requireForkState(
      g.source === source.sourceSessionId && g.at === source.atSeq && isDeepStrictEqual(g.binding, binding),
    )
    // Transfer ownership without an await. The caller disposes unused leases
    // on early refusal. Once reload starts only its finally can release it.
    this.active.set(g.operationId, g.source)
    let started = false
    const release = () => this.active.delete(g.operationId)
    const authorized = () => {
      try {
        g.authority.authorize()
        return true
      } catch {
        return false
      }
    }
    return {
      ...g,
      authorized,
      [Symbol.dispose]: () => {
        if (!started) release()
      },
      reload: async (signal?: AbortSignal) => {
        requireForkState(!started && this.active.get(g.operationId) === g.source)
        started = true
        try {
          requireForkState(!this.closed && g.expires > Date.now())
          try {
            g.authority.authorize()
            return await g.reload(signal)
          } finally {
            g.authority.authorize()
          }
        } finally {
          release()
        }
      },
    }
  }
  clear() {
    this.closed = true
    this.pending.clear()
    this.registered.clear()
  }
}
