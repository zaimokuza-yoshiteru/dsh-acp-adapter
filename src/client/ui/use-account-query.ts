import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { supportsAccountPreview, type AcpAccountProvider } from '../../contract/account-usage.ts'
import { watchAccount, type AccountRefreshState, type AccountResult, type AccountTarget } from './account-query.ts'
import type { AcpSectionWire } from './agent-settings-types.ts'

export function useAccountQuery(
  scope: string | null,
  target: AccountTarget | undefined,
  provider: AcpAccountProvider | undefined,
  read: AcpSectionWire['accountUsage'] | undefined,
  open: boolean,
  anchor?: RefObject<HTMLButtonElement | null>,
) {
  const { id, key, custom, manual, prompt } = target ?? {}
  const refresh = useRef<(() => void) | undefined>(undefined)
  const [result, setResult] = useState<AccountResult>({ phase: 'idle' })
  const wasOpen = useRef(false)
  const refreshState = useRef<AccountRefreshState>({})
  // Drop every field synchronously on a scope change, including loss of access.
  useLayoutEffect(() => {
    wasOpen.current = false
    refreshState.current = {}
    setResult({ phase: 'idle' })
  }, [scope, id, key, provider, read])

  useLayoutEffect(() => {
    const preview = !manual && supportsAccountPreview(provider)
    if (!scope || !id || !key || !provider || !read || (!open && !(anchor && preview))) {
      setResult({ phase: 'idle' })
      return
    }
    const node = anchor?.current
    const doc = node?.ownerDocument ?? document
    const win = doc.defaultView ?? window
    const mode = !anchor ? 'details' : open ? 'open' : wasOpen.current ? 'close' : 'mount'
    if (mode === 'close') setResult((current) => (current.view?.manualCheckId ? { phase: 'idle' } : current))
    wasOpen.current = open
    const query = watchAccount(
      { id, key, custom: !!custom, manual: !!manual, prompt },
      provider,
      read,
      mode,
      setResult,
      refreshState.current,
    )
    refresh.current = query.refresh
    let inView = !anchor
    const visibility = () => query.visible(!doc.hidden && inView)
    const observer =
      node && preview
        ? new IntersectionObserver(([entry]) => {
            inView = entry?.isIntersecting === true
            visibility()
          })
        : undefined
    if (node) observer?.observe(node)
    visibility()
    doc.addEventListener('visibilitychange', visibility)
    win.addEventListener('focus', query.focus)
    return () => {
      refresh.current = undefined
      observer?.disconnect()
      doc.removeEventListener('visibilitychange', visibility)
      win.removeEventListener('focus', query.focus)
      query.dispose()
    }
  }, [scope, id, key, custom, manual, prompt, provider, read, open, anchor])

  return { ...result, refresh: () => refresh.current?.() }
}

export type AccountQuery = ReturnType<typeof useAccountQuery>
