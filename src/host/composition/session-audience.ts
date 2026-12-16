import { symbols, type Context } from '@deepseek-ai/cordis'

interface ShareDirectory {
  list(): Promise<{ shares: readonly { sessionIds: readonly string[]; expiresAt?: string }[] }>
}

// Cordis returns a different proxy per lookup for a Service. Compare the
// underlying instance and distinguish an absent plugin from a failed lookup.
function directoryOf(ctx: Context) {
  try {
    const directory: ShareDirectory | undefined = ctx.get('liveshareShares')
    return { directory, identity: directory && (Reflect.get(directory, symbols.original) ?? directory) }
  } catch {
    return undefined
  }
}

/** Results enter the shared log even on the owner's turn. Keep one authority
 * across the read, including any await and the final synchronous dispatch.
 * An unbounded query is safe only in an unshared destination. */
export function sessionAudience(ctx: Context, destination: string, sources?: ReadonlySet<string>) {
  const initial = directoryOf(ctx)
  const current = () => {
    const live = directoryOf(ctx)
    return initial !== undefined && live !== undefined && live.identity === initial.identity
  }
  const canRead = async () => {
    if (!initial || !current()) return false
    if (!initial.directory) return true
    try {
      const { shares } = await initial.directory.list()
      if (!current() || !Array.isArray(shares)) return false
      for (const { sessionIds, expiresAt } of shares) {
        if (!Array.isArray(sessionIds)) return false
        if (!sessionIds.includes(destination)) continue
        // RC.2 closes viewer streams at expiry but keeps the directory entry.
        // Invalid deadlines and temporarily offline links still count.
        if (typeof expiresAt === 'string' && Date.parse(expiresAt) <= Date.now()) continue
        if (!sources) return false
        for (const id of sources) if (!sessionIds.includes(id)) return false
      }
      return true
    } catch {
      // Never include share, source, or service details in the refusal.
      return false
    }
  }
  return { canRead, current }
}
