import { useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { supportsAccountPreview, type AcpAccountProvider } from '../../contract/account-usage.ts'
import { watchAccount, type AccountResult } from './account-query.ts'
import type { AcpSectionWire } from './agent-settings-types.ts'

export function useAccountQuery(
  scope: string | null,
  id: string | undefined,
  provider: AcpAccountProvider | undefined,
  read: AcpSectionWire['accountUsage'] | undefined,
  open: boolean,
  anchor?: RefObject<HTMLButtonElement | null>,
  manualKey?: string,
) {
  const [attempt, setAttempt] = useState(0)
  const [result, setResult] = useState<AccountResult>({ phase: 'idle' })
  const wasOpen = useRef(false)
  // Drop every field synchronously on a scope change, including loss of access.
  useLayoutEffect(() => {
    wasOpen.current = false
    setResult({ phase: 'idle' })
  }, [scope, id, provider, read])

  useLayoutEffect(() => {
    const preview = supportsAccountPreview(provider)
    if (!scope || !id || !provider || !read || (!open && !(anchor && preview))) {
      setResult({ phase: 'idle' })
      return
    }
    const node = anchor?.current
    const doc = node?.ownerDocument ?? document
    const win = doc.defaultView ?? window
    const mode = !anchor ? 'details' : open ? 'open' : wasOpen.current ? 'close' : 'mount'
    if (mode === 'close') setResult((current) => (current.view?.manualCheckId ? { phase: 'idle' } : current))
    wasOpen.current = open
    const query = watchAccount(id, provider, read, mode, setResult, manualKey)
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
      observer?.disconnect()
      doc.removeEventListener('visibilitychange', visibility)
      win.removeEventListener('focus', query.focus)
      query.dispose()
    }
  }, [scope, id, provider, read, open, anchor, attempt, manualKey])

  return { ...result, refresh: () => setAttempt((value) => value + 1) }
}

export type AccountQuery = ReturnType<typeof useAccountQuery>
