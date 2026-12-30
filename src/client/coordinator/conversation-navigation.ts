import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { openIndependentChild } from './native-session-navigation.ts'

export type OpenDestination = (id: SessionId) => void

/** The native model menu is portalled and its directory is shared by all occurrences
 * of a Session. Remember the conversation that opened it before focus enters the menu. */
export class ConversationNavigation {
  private last: WeakRef<Element> | undefined
  constructor(private readonly ctx: Context) {}

  readonly attachDocument = (marker: HTMLTemplateElement | null): (() => void) | undefined => {
    if (!marker) return
    const doc = marker.ownerDocument
    const remember = (event: Event) => {
      const target = event.target
      if (!doc.defaultView || !(target instanceof doc.defaultView.Element)) return
      const occurrence = target.closest('[data-conversation-session]')
      if (occurrence) this.last = new WeakRef(occurrence)
    }
    doc.addEventListener('pointerdown', remember, true)
    doc.addEventListener('focusin', remember, true)
    return () => {
      doc.removeEventListener('pointerdown', remember, true)
      doc.removeEventListener('focusin', remember, true)
      if (this.last?.deref()?.ownerDocument === doc) this.last = undefined
    }
  }

  readonly from = (source: string): OpenDestination => {
    const last = this.last?.deref()
    const origin = last?.getAttribute('data-conversation-session') === source ? last : undefined
    const displayed = this.ctx.sidebarRight.mounted.getSnapshot()
    const captured = origin && this.ctx.sidebarRight.focusedTarget(origin)
    // Stale sidebar markup must not redirect a same-session action to the main view.
    const main = displayed === source && !origin?.closest('[data-sidebar-right-session]')
    return (child) => {
      if (
        origin &&
        (origin.getAttribute('data-conversation-session') !== source ||
          !origin.isConnected ||
          origin.ownerDocument.visibilityState === 'hidden' ||
          origin.getClientRects().length === 0)
      )
        throw new Error('Source conversation is no longer visible')
      const sidebar = this.ctx.sidebarRight
      if (sidebar.mounted.getSnapshot() !== displayed) throw new Error('Source conversation changed')
      // A tab may move between panes or float without changing its lifetime or navigation.
      const target = origin && sidebar.focusedTarget(origin)
      if (main && !captured && !target) return openIndependentChild(this.ctx, child)
      if (
        !captured?.occurrence ||
        target?.occurrence !== captured.occurrence ||
        target.navigationRevision !== captured.navigationRevision ||
        !sidebar.isTargetCurrent(target)
      )
        throw new Error('Source pane is unavailable')
      openIndependentChild(
        this.ctx,
        child,
        target.host === 'float' ? { destination: 'float' } : { paneId: target.paneId },
      )
    }
  }
}
