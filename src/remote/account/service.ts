import { randomUUID } from 'node:crypto'
import {
  ACCOUNT_AUTO_REFRESH_MS,
  standardAccountEnvironment,
  supportsAccountPreview,
  customAccountProtocol,
  supportsCustomAccountRefresh,
  accountUsageProvider,
  accountPreviewExpiresAt,
  type AcpAccountProvider,
  type AcpAccountUsageView,
} from '../../contract/account-usage.ts'
import { profileLaunchIdentityHash } from '../../domain/session/launch-fingerprint.ts'
import { loginRevision, type AccountRead } from './login.ts'
import { acpRouteId, type AcpAgentConfig } from '../../contract/agent-config.ts'
import type { SubprocessSeam, SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import { readClaudeAccount } from './claude.ts'
import { readOpenCodeAccount } from './opencode.ts'
import { readAccountCli } from './cli.ts'
import { readAntigravityAccount } from './antigravity.ts'
import { hasAccountFields } from './fields.ts'

const SUPERSEDED = Symbol('new manual account check')
const EMPTY = { checkedAt: null, plan: null, credits: null, windows: [] } as const
const UNSUPPORTED: AcpAccountUsageView = { ...EMPTY, provider: null, status: 'unsupported' }

interface AccountEntry {
  key: string
  snapshot?: { revision: string; loginDigest: string | undefined; value: AcpAccountUsageView }
  // Invalidate a currently open manual view without retaining its contents or inferring the login.
  manual?: { id: string; revision: string | undefined; checkedAt: number; expires: number }
  // Failed automatic checks share only their cooldown, never account data.
  failure?: { revision: string; at: number }
  pending?: { promise: Promise<AcpAccountUsageView>; request: AccountRead }
  stop: AbortController
}

function manualCheck(entry: AccountEntry, revision: string | undefined, now: number) {
  const check = entry.manual
  if (!check) return
  if (check.revision !== revision || now < check.checkedAt || now >= check.expires) {
    delete entry.manual
    return
  }
  return check.id
}

function preview(entry: AccountEntry, revision: string | undefined): AcpAccountUsageView | undefined {
  const snapshot = entry.snapshot
  if (!snapshot) return
  const now = Date.now()
  const { value } = snapshot
  if (
    revision !== snapshot.revision ||
    value.checkedAt === null ||
    value.checkedAt > now ||
    accountPreviewExpiresAt(value) <= now
  ) {
    delete entry.snapshot
    return
  }
  return value
}

/** One Host owner; account evidence stays in memory and is invalidated with its profile. */
export class AccountUsageService {
  private readonly entries = new Map<string, AccountEntry>()
  private closed = false
  private readonly inFlight = new Set<Promise<AcpAccountUsageView>>()
  constructor(
    private readonly subprocess: SubprocessSeamResolution,
    private readonly profiles: () => ReadonlyMap<string, AcpAgentConfig>,
    private readonly platform: string = process.platform,
    private readonly generations?: () => Readonly<Record<string, string>>,
  ) {}

  async read(
    id: string,
    refresh: boolean,
    peek = false,
    automatic = false,
    authorize?: () => void,
  ): Promise<AcpAccountUsageView> {
    const profiles = this.profiles()
    const generations = this.generations?.()
    const key = (agent: string, profile: AcpAgentConfig, versions = generations) =>
      JSON.stringify([
        versions?.[acpRouteId(agent)],
        profileLaunchIdentityHash(agent, profile),
        profile.autoRefreshAccount === true,
      ])
    for (const [other, entry] of this.entries) {
      const config = profiles.get(other)
      if (
        !config ||
        key(other, config) !== entry.key ||
        !accountUsageProvider(other, config, this.platform, process.env)
      ) {
        entry.stop.abort()
        this.entries.delete(other)
      }
    }
    const profile = profiles.get(id)
    if (!profile || this.closed) return UNSUPPORTED
    const provider = accountUsageProvider(id, profile, this.platform, process.env)
    if (!provider) return UNSUPPORTED
    if (!this.subprocess.ok || this.subprocess.seam.localExecution !== true)
      return { ...UNSUPPORTED, provider, reason: 'local-only' }
    const empty = { ...EMPTY, status: 'available' as const, provider }
    const custom = customAccountProtocol(id, profile, this.platform)
    const manualOnly =
      custom && !(profile.autoRefreshAccount === true && supportsCustomAccountRefresh(id, profile, this.platform))
    if (custom) {
      // A legacy ID, a passive read or a previous manual click cannot authorize a new process.
      if ((!refresh && !automatic && !peek) || (manualOnly && (!refresh || automatic || peek))) return empty
      // The launcher's own account can change without a new profile or login file.
      // Never join an earlier request or fall back to its snapshot on an explicit click.
      if (refresh && !automatic && !peek) {
        this.entries.get(id)?.stop.abort(SUPERSEDED)
        this.entries.delete(id)
      }
    }
    const entry: AccountEntry = this.entries.get(id) ?? { key: key(id, profile), stop: new AbortController() }
    const current = () => {
      const active = this.profiles().get(id)
      return (
        !entry.stop.signal.aborted &&
        active &&
        key(id, active, this.generations?.()) === entry.key &&
        accountUsageProvider(id, active, this.platform, process.env) === provider
      )
    }
    // A preview never starts, joins or waits for a live account query.
    if (peek) {
      if (!entry.snapshot && !entry.manual) return empty
      const revision = await loginRevision(provider, profile)
      if (!current()) return UNSUPPORTED
      const manualCheckId = manualCheck(entry, revision, Date.now())
      if (manualCheckId) return { ...empty, manualCheckId }
      return preview(entry, revision) ?? empty
    }
    if (automatic && (!supportsAccountPreview(provider) || !standardAccountEnvironment(profile.env, this.platform)))
      return empty
    if (entry.pending) {
      const pending = entry.pending
      // A manual read can show an uncacheable plan; a background caller may
      // only see the verified snapshot that survives it, never its raw result.
      if (!pending.request.automatic && (automatic || (refresh && authorize && !pending.request.explicit))) {
        await pending.promise
        authorize?.()
        return current() ? this.read(id, !automatic && refresh, false, automatic, authorize) : UNSUPPORTED
      }
      if (!pending.request.automatic) pending.request.explicit ||= refresh
      const value = await pending.promise
      // A different caller may own the shared query. Check this caller again
      // before returning its result or retrying with a more permissive mode.
      authorize?.()
      if (!current()) return UNSUPPORTED
      // A click bypasses cache hits, cooldowns and automatic eligibility checks.
      if (refresh && (pending.request.passive || (pending.request.automatic && value.status === 'available')))
        return this.read(id, true, false, false, authorize)
      return value
    }
    if (!refresh && !supportsAccountPreview(provider)) return empty
    this.entries.set(id, entry)
    const host = this.subprocess.seam
    const checked = () => {
      if (!current()) throw new Error('Account launcher changed')
      authorize?.()
      return host
    }
    const request: AccountRead = { explicit: refresh, automatic, checkAccess: checked }
    const run = async (): Promise<AcpAccountUsageView> => {
      const revision = await loginRevision(provider, profile)
      if (!current()) return UNSUPPORTED
      const previous = preview(entry, revision)
      const now = Date.now()
      if (
        entry.failure &&
        (entry.failure.revision !== revision ||
          entry.failure.at > now ||
          now - entry.failure.at >= ACCOUNT_AUTO_REFRESH_MS)
      )
        delete entry.failure
      if (automatic) {
        if (!revision) return empty
        // A sibling composer must not evict a manual check or inherit its values.
        if (
          manualCheck(entry, revision, now) ||
          entry.failure ||
          (previous && now - (previous.checkedAt ?? 0) < ACCOUNT_AUTO_REFRESH_MS)
        ) {
          request.passive = true
          return previous ?? empty
        }
      }
      if (automatic || request.explicit) {
        request.confirmLogin = async () => {
          const latest = await loginRevision(provider, profile)
          if (!current() || latest !== revision) throw new Error('Account source changed')
          authorize?.()
        }
      } else if (!request.explicit && previous && now - (previous.checkedAt ?? 0) < 60_000) {
        request.passive = true
        return previous
      }
      authorize?.()
      request.checkFileStore = revision !== undefined
      const value = await this.query(profile, provider, entry.stop.signal, request, {
        ...host,
        spawn: (spec) => checked().spawn(spec),
        ...(host.spawnTerminal && { spawnTerminal: (spec) => checked().spawnTerminal!(spec) }),
      })
      const latest = await loginRevision(provider, profile)
      if (!current()) return UNSUPPORTED
      delete entry.manual
      if (revision !== latest) {
        delete entry.snapshot
        delete entry.failure
        return automatic ? empty : { ...EMPTY, provider, status: 'unavailable', checkedAt: Date.now() }
      }
      authorize?.()
      if (manualOnly) return value
      if (
        latest &&
        request.fileBacked &&
        hasAccountFields(value) &&
        value.status === 'ready' &&
        accountPreviewExpiresAt(value) > Date.now()
      ) {
        delete entry.failure
        entry.snapshot = { revision: latest, loginDigest: request.loginDigest, value }
        return value
      }
      if (latest && (automatic || request.explicit)) entry.failure = { revision: latest, at: Date.now() }
      const prior = preview(entry, latest)
      // Only a classified transport failure can leave the old snapshot visible.
      // In particular a missing meter, rejected token, new plan or unclassified
      // JSON-RPC failure must replace the entire result, even on the same CLI.
      const loginDigest = request.loginDigest
      if (
        prior &&
        latest &&
        request.temporaryFailure &&
        loginDigest &&
        entry.snapshot?.loginDigest === loginDigest &&
        value.plan &&
        value.plan === prior.plan
      ) {
        const stale = { ...prior, status: 'partial' as const, reason: 'quota-failed' as const, stale: true as const }
        entry.snapshot = { revision: latest, loginDigest, value: stale }
        return stale
      }
      delete entry.snapshot
      // Explicit requests can display the current CLI's diagnostics or plan
      // alone. Automatic reads require proven ownership of usable data.
      if (automatic) return empty
      if (request.explicit && supportsAccountPreview(provider) && hasAccountFields(value) && value.checkedAt !== null) {
        const id = randomUUID()
        entry.manual = { id, revision: latest, checkedAt: value.checkedAt, expires: accountPreviewExpiresAt(value) }
        return { ...value, manualCheckId: id }
      }
      return value
    }
    const operation = run().finally(() => {
      this.inFlight.delete(operation)
      delete entry.pending
      if (manualOnly && this.entries.get(id) === entry) this.entries.delete(id)
    })
    this.inFlight.add(operation)
    entry.pending = { promise: operation, request }
    const result = await operation
    return entry.stop.signal.reason === SUPERSEDED ? { ...empty, status: 'unavailable' } : result
  }

  async close(): Promise<void> {
    this.closed = true
    const entries = [...this.entries.values()]
    this.entries.clear()
    for (const entry of entries) entry.stop.abort()
    await Promise.allSettled(this.inFlight)
  }

  private async query(
    profile: AcpAgentConfig,
    provider: AcpAccountProvider,
    lifetime: AbortSignal,
    request: AccountRead,
    seam: SubprocessSeam,
  ): Promise<AcpAccountUsageView> {
    const signal = AbortSignal.any([
      lifetime,
      AbortSignal.timeout(provider === 'antigravity' || provider === 'opencode' ? 25_000 : 10_000),
    ])
    try {
      const query = async () => {
        switch (provider) {
          case 'antigravity':
            return readAntigravityAccount(seam, profile, signal, this.platform)
          case 'claude':
            return readClaudeAccount(seam, profile, signal, this.platform, request.checkAccess)
          case 'opencode':
            return readOpenCodeAccount(seam, profile, signal, this.platform)
          default:
            return readAccountCli(seam, profile, provider, signal, request, this.platform)
        }
      }
      const fields = await query()
      lifetime.throwIfAborted()
      if (fields.signInRequired) return { ...EMPTY, provider, status: 'signin-required', checkedAt: Date.now() }
      // One elapsed interval cannot invalidate unrelated periods, seats or the balance.
      const checkedAt = Date.now()
      const windows = fields.windows.filter((window) => window.resetsAt === null || window.resetsAt > checkedAt)
      if (windows.length !== fields.windows.length)
        return { ...fields, windows, provider, status: 'partial', reason: 'window-expired', checkedAt }
      if (fields.reason) {
        const status = hasAccountFields(fields) ? 'partial' : 'unavailable'
        return { ...fields, provider, status, checkedAt: Date.now() }
      }
      if (hasAccountFields(fields)) return { ...fields, provider, status: 'ready', checkedAt: Date.now() }
    } catch {
      // CLI diagnostics may include account identities or credentials. Return only the stable state.
    }
    return { ...EMPTY, provider, status: 'unavailable', checkedAt: Date.now() }
  }
}
