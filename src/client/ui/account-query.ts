import {
  ACCOUNT_AUTO_REFRESH_MS,
  accountPreviewExpiresAt,
  accountUsageLinks,
  accountUsageProvider,
  customAccountProtocol,
  supportsAccountPreview,
  supportsCustomAccountRefresh,
  type AcpAccountProvider,
  type AcpAccountUsageView,
} from '../../contract/account-usage.ts'
import type { AcpSectionWire } from './agent-settings-types.ts'
import { acpProbeConfigKey } from '../../contract/agent-config.ts'
import type { AcpAgentConfig, AcpScopeSnapshot } from '../data/logic.ts'

/** The Host evaluates private overrides. Link targets still come exclusively
 * from the public catalog, never from the saved value or a remote URL. */
export function accountOptions(
  id: string,
  config: AcpAgentConfig,
  model?: string,
): {
  provider: ReturnType<typeof accountUsageProvider>
  links: ReturnType<typeof accountUsageLinks>
} {
  const policy = config.accountPolicy
  const provider = policy && !policy.query ? undefined : accountUsageProvider(id, config)
  const links = accountUsageLinks(id, config, model).filter(
    ({ site }) => !policy || (site !== 'cn' && site !== 'intl') || policy.sites.includes(site),
  )
  return { provider, links }
}

export function accountTarget(id: string, config: AcpAgentConfig) {
  const custom = !!customAccountProtocol(id, config)
  const manual =
    custom &&
    !(config.autoRefreshAccount === true && (config.accountPolicy?.refresh ?? supportsCustomAccountRefresh(id, config)))
  const prompt = custom && !config.runtime ? config.command.split(/[\\/]/).at(-1) : undefined
  return {
    id,
    key: JSON.stringify([acpProbeConfigKey(config), manual, config.savedEnv?.revision]),
    custom,
    manual,
    prompt,
  }
}

export type AccountTarget = ReturnType<typeof accountTarget>

/** Never attach a new launcher's revision to an old click, including after awaiting a preview. */
export function accountRevision({ id, key }: AccountTarget, snapshot: AcpScopeSnapshot) {
  const config = snapshot.status === 'ready' && snapshot.writable && snapshot.value?.agents[id]
  if (!config || snapshot.revision === undefined || accountTarget(id, config).key !== key)
    throw new Error('Account configuration changed')
  return snapshot.revision
}

type Read = AcpSectionWire['accountUsage']
export interface AccountResult {
  view?: AcpAccountUsageView
  phase: 'idle' | 'reading' | 'done' | 'failed' | 'expired' | 'unverified'
}

/** Per control and authorization. An absent retry time means the RPC is pending. */
export interface AccountRefreshState {
  preview?: { checkedAt: number; retryAt?: number }
}

// Only announce invalidation within this client. Never exchange values between entry points.
const listeners = new Set<(source: Read, agent: string, supersede?: boolean) => void>()

/** One lifetime per authorization, selection and display mode. Only the Host can
 * establish that the current login still owns a snapshot. */
export function watchAccount(
  target: AccountTarget,
  provider: AcpAccountProvider,
  read: Read,
  mode: 'mount' | 'open' | 'close' | 'details',
  emit: (result: AccountResult) => void,
  refreshState: AccountRefreshState = {},
) {
  const scope = JSON.stringify([target.id, target.key])
  const canPreview = !target.manual && supportsAccountPreview(provider)
  let automatic = mode !== 'details' && canPreview
  let visible = mode === 'details'
  let active = true
  let refreshing = false
  let emitted = false
  let revision = 0
  let last: AcpAccountUsageView | undefined
  let attemptedPreview: number | null | undefined
  // Closing an explicit lookup must not issue a second live request. The
  // outstanding read will announce its completion to the collapsed control.
  let due = mode === 'close' ? Date.now() + ACCOUNT_AUTO_REFRESH_MS : 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let expiry: ReturnType<typeof setTimeout> | undefined

  function reusable() {
    return last?.status === 'ready' || last?.stale === true
  }

  function schedule() {
    clearTimeout(timer)
    if (!automatic || !visible || !active || refreshing) return
    timer = setTimeout(() => void sync('auto'), Math.max(0, due - Date.now()))
  }

  function display(view: AcpAccountUsageView | undefined, phase: AccountResult['phase']): void {
    clearTimeout(expiry)
    last = view
    if (view?.checkedAt && (view.windows.length || view.plan !== null || view.credits !== null)) {
      const expires = accountPreviewExpiresAt(view)
      if (expires <= Date.now()) return display(undefined, refreshing ? 'reading' : 'expired')
      expiry = setTimeout(() => {
        if (!active || last !== view) return
        display(undefined, refreshing ? 'reading' : 'expired')
        due = 0
        schedule()
      }, expires - Date.now())
    }
    emitted = true
    emit(view ? { phase, view } : { phase })
  }

  async function sync(reason: 'manual' | 'auto' | 'verify') {
    if (!active || refreshing || (reason !== 'manual' && !visible)) return
    const version = ++revision
    const manual = reason === 'manual'
    let previewAt: number | null = null
    refreshing = manual
    if (manual) {
      display(undefined, 'reading')
      if (target.custom) for (const listener of listeners) if (listener !== invalidate) listener(read, scope, true)
    }
    if (canPreview && !(manual && target.custom)) {
      const previous = await read(target, false, true).catch(() => null)
      if (!active || version !== revision) return
      const now = Date.now()
      // A one-shot read has no server-side snapshot. Only this still-open watcher
      // can keep it, and only while the Host confirms the same check and scope.
      if (
        !manual &&
        last?.manualCheckId &&
        previous?.provider === provider &&
        previous.status === 'available' &&
        previous.manualCheckId === last.manualCheckId &&
        accountPreviewExpiresAt(last) > now
      )
        return
      const usable = previous?.provider === provider && accountPreviewExpiresAt(previous) > now
      if (usable) {
        previewAt = previous.checkedAt
        // A failed RPC can leave the Host's old snapshot intact. Closing or
        // refocusing must neither relabel it as fresh nor restart the cooldown.
        const attempt = refreshState.preview
        if (!manual && !previous.stale && attempt && previous.checkedAt === attempt.checkedAt) {
          if (attempt.retryAt === undefined) return display(previous, 'reading')
          due = attempt.retryAt
          if (mode === 'open' && now >= due) automatic = true
          display(undefined, 'failed')
        } else {
          delete refreshState.preview
          // A sibling composer may invalidate us after the Host returns an unchanged
          // preview. Keep our local deadline for a snapshot we already tried.
          if (mode === 'close' && !emitted) attemptedPreview = previous.checkedAt
          if (previous.stale) {
            if (!last?.stale) due = now + ACCOUNT_AUTO_REFRESH_MS
          } else if (previous.checkedAt !== attemptedPreview) {
            due = (previous.checkedAt ?? now) + ACCOUNT_AUTO_REFRESH_MS
          }
          if (mode === 'open') automatic = true
          display(previous, manual ? 'reading' : 'done')
        }
      } else if (last && (last.windows.length || last.plan !== null || last.credits !== null)) {
        // An empty preview cannot prove that this login still owns the result.
        // Drop all values immediately, but only report a reset or TTL if one elapsed.
        due = 0
        display(undefined, manual ? 'reading' : accountPreviewExpiresAt(last) <= now ? 'expired' : 'unverified')
      } else if (!emitted) {
        // A newly closed popover still shares React state with its prior watcher.
        // Clear that old meter once without overwriting later verification failures.
        display(undefined, 'idle')
      }
      if (!manual) {
        if (!previous || previous.provider !== provider) {
          // Transport errors may mean the caller lost access. Never fall through to a live lookup.
          display(undefined, 'failed')
          due = now + ACCOUNT_AUTO_REFRESH_MS
          return schedule()
        }
        if (reason === 'verify' || !automatic || !visible || due > now) return schedule()
      }
    }
    if (!manual && (!automatic || !visible)) return
    refreshing = true
    if (!manual) {
      attemptedPreview = last?.checkedAt
      display(last, 'reading')
    }
    // The panel may close before the reply. Only its own attempt may settle
    // the timestamp handed to the collapsed control, even on a same-ms retry.
    const attempt = previewAt === null ? undefined : { checkedAt: previewAt }
    if (attempt) refreshState.preview = attempt
    else delete refreshState.preview
    const current = await (manual ? read(target, true) : read(target, false, false, true)).catch(() => null)
    const accepted = current && (current.provider === provider || (manual && !current.provider)) ? current : undefined
    const retryAt = Date.now() + ACCOUNT_AUTO_REFRESH_MS
    if (canPreview && version === revision) {
      if (attempt && refreshState.preview === attempt) {
        if (accepted) delete refreshState.preview
        else refreshState.preview = { ...attempt, retryAt }
      }
      for (const listener of listeners) if (listener !== invalidate) listener(read, scope)
    }
    if (!active || version !== revision) return
    refreshing = false
    if (!manual && !visible) {
      display(undefined, 'idle')
      return
    }
    due = retryAt
    display(accepted, accepted ? 'done' : 'failed')
    // A manual partial result can include a valid week or plan without a
    // reusable preview. Do not replace it with an empty automatic result.
    if (manual && mode === 'open') {
      // A transport failure can hide a previously verified preview. Keep its
      // next scheduled check, which must revalidate access before a live read.
      automatic = canPreview && ((reusable() && !last?.manualCheckId) || (!accepted && attempt !== undefined))
    }
    schedule()
  }

  function invalidate(source: Read, agent: string, supersede = false) {
    if (source !== read || agent !== scope) return
    if (!supersede) return void sync('verify')
    // Two panels may share a launcher but never a previous manual result.
    revision++
    delete refreshState.preview
    refreshing = false
    clearTimeout(timer)
    if (emitted) display(undefined, 'unverified')
  }
  if (canPreview || target.custom) listeners.add(invalidate)
  // Revalidate the login without fetching usage. Only visible composers may
  // replenish an expired/missing snapshot, and never on the 30s metadata tick.
  const check = canPreview
    ? setInterval(() => {
        if (visible && (reusable() || last?.manualCheckId)) void sync('verify')
      }, 30_000)
    : undefined
  if (!target.prompt && (mode === 'open' || mode === 'details')) void sync('manual')
  return {
    refresh: () => void sync('manual'),
    visible(next: boolean) {
      if (visible === next) return
      visible = next
      if (visible) {
        if (canPreview && !refreshing) void sync(automatic ? 'auto' : 'verify')
      } else {
        clearTimeout(timer)
        if (!refreshing) revision++
      }
    },
    focus() {
      if (visible && canPreview) void sync(automatic ? 'auto' : 'verify')
    },
    dispose() {
      active = false
      listeners.delete(invalidate)
      clearInterval(check)
      clearTimeout(timer)
      clearTimeout(expiry)
    },
  }
}
