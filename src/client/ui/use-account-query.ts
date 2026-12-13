import { useEffect, useLayoutEffect, useState } from 'react'
import {
  accountPreviewExpiresAt,
  type AcpAccountProvider,
  type AcpAccountUsageView,
} from '../../contract/account-usage.ts'
import type { AcpSectionWire } from './agent-settings-types.ts'

// Only announce invalidation within the same client. Values never cross entry points.
type Read = AcpSectionWire['accountUsage']
const listeners = new Set<(source: Read, agent: string) => void>()

interface Result {
  view?: AcpAccountUsageView
  phase: 'reading' | 'done' | 'failed' | 'expired'
}

/** Only the Host can verify that a previous result still belongs to this login.
 * A passive peek must never start an Agent or initiate a billing request. */
export function useAccountQuery(
  scope: string | null,
  id: string | undefined,
  provider: AcpAccountProvider | undefined,
  read: AcpSectionWire['accountUsage'] | undefined,
  open: boolean,
  composer = false,
) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<Result>({ phase: 'reading' })
  const canPreview = provider === 'codex' || provider === 'devin'
  useLayoutEffect(() => {
    // Invalidate synchronously, including when the same component loses and regains access.
    setResult({ phase: 'reading' })
    if (!scope || !id || !provider || !read || (!open && !(composer && canPreview))) return
    let active = true
    let revision = 0
    let refreshing = open
    let verified = false
    const check = async (initial = false) => {
      if (!canPreview || (!initial && refreshing)) return
      const version = ++revision
      const previous = await read(id, false, true).catch(() => null)
      if (!active || version !== revision) return
      if (previous?.provider === provider && accountPreviewExpiresAt(previous) > Date.now()) {
        verified = true
        setResult({ phase: refreshing ? 'reading' : 'done', view: previous })
      } else if (!initial) {
        // A live result with no verified backing store cannot be reused on focus.
        setResult((state) =>
          state.view && (state.view.windows.length || state.view.plan !== null || state.view.credits !== null)
            ? { phase: 'expired' }
            : state,
        )
        verified = false
      }
    }
    const update = async () => {
      if (canPreview) await check(true)
      if (!open || !active) return
      const current = await read(id, true).catch(() => null)
      if (canPreview) for (const listener of listeners) listener(read, id)
      if (!active) return
      refreshing = false
      verified = current?.status === 'ready' || current?.stale === true
      // A failed RPC can mean revoked access. Only the Host can return a verified stale result.
      setResult(
        current && (!current.provider || current.provider === provider)
          ? { phase: 'done', view: current }
          : { phase: 'failed' },
      )
    }
    const focus = () => {
      void check()
    }
    const invalidate = (source: Read, agent: string) => {
      if (source === read && agent === id) void check()
    }
    if (canPreview) {
      listeners.add(invalidate)
      window.addEventListener('focus', focus)
    }
    const timer = canPreview
      ? setInterval(() => {
          if (verified && !document.hidden) void check()
        }, 30_000)
      : undefined
    void update()
    return () => {
      active = false
      listeners.delete(invalidate)
      window.removeEventListener('focus', focus)
      clearInterval(timer)
    }
  }, [scope, id, provider, read, open, composer, canPreview, attempt])

  const { view, phase } = result
  useEffect(() => {
    if (!view?.checkedAt || (!view.windows.length && view.plan === null && view.credits === null)) return
    const expires = accountPreviewExpiresAt(view)
    const expire = () =>
      setResult((state) => (state.view !== view ? state : { phase: state.phase === 'reading' ? 'reading' : 'expired' }))
    const timer = setTimeout(expire, Math.max(0, expires - Date.now()))
    return () => clearTimeout(timer)
  }, [view])

  return { view, phase, refresh: () => setAttempt((value) => value + 1) }
}

export type AccountQuery = ReturnType<typeof useAccountQuery>
