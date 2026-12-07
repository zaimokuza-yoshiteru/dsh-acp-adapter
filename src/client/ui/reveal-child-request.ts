import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'
import css from './AcpTeamApprovals.module.css'

/** DSH's fixed sidebar Chat has no pending-request focus API. Its composers expose their exact render key. */
export function nativeRequestAttribute(kind: string): string | undefined {
  if (kind === 'approval') return 'data-approval-key'
  if (kind === 'plan-review') return 'data-plan-review-key'
  if (kind === 'question') return 'data-question-key'
  return undefined
}

export function focusRequestSurface(element: HTMLElement): void {
  if (!element.hasAttribute('tabindex')) element.tabIndex = -1
  element.focus({ preventScroll: true })
  element.scrollIntoView({ block: 'nearest', inline: 'nearest' })
}

/** Wait only for the occurrence opened by this user action. Navigation never invokes a decision. */
export async function revealChildRequest(
  doc: Document,
  pending: SessionPendingInteractionBase,
  current: () => boolean,
  signal: AbortSignal,
): Promise<void> {
  const attribute = nativeRequestAttribute(pending.kind)
  const win = doc.defaultView
  if (!attribute || !win || signal.aborted || !current()) return
  const selector = `[data-sidebar-chat] [data-conversation-session="${CSS.escape(pending.sessionId)}"] [${attribute}="${CSS.escape(pending.key)}"]`
  const focused = () => {
    if (signal.aborted || !current()) return true
    const cards = Array.from(doc.querySelectorAll<HTMLElement>(selector)).filter((card) =>
      card.checkVisibility({ visibilityProperty: true, opacityProperty: true }),
    )
    if (cards.length !== 1) return false
    const card = cards[0]!
    if (pending.kind === 'approval') card.classList.add(css.revealedApproval!)
    focusRequestSurface(card)
    return true
  }
  if (focused()) return
  await new Promise<void>((resolve) => {
    const observer = new win.MutationObserver(() => {
      if (focused()) finish()
    })
    const finish = () => {
      observer.disconnect()
      win.clearTimeout(deadline)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    // A third-party composer can supersede the native card; leave its sidebar usable.
    const deadline = win.setTimeout(finish, 5_000)
    observer.observe(doc.body, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['hidden', attribute],
    })
    signal.addEventListener('abort', finish, { once: true })
    if (signal.aborted || focused()) finish()
  })
}
