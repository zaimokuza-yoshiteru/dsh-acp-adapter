import type { Context } from '@deepseek-ai/cordis'
import type { PaneId } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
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
    return (child) => {
      if (
        origin &&
        (origin.getAttribute('data-conversation-session') !== source ||
          !origin.isConnected ||
          origin.ownerDocument.visibilityState === 'hidden' ||
          origin.getClientRects().length === 0)
      )
        throw new Error('Source conversation is no longer visible')
      // Dockkit keeps the same conversation mounted when a tab moves during creation.
      const panel = origin?.closest('[data-dockkit-pane], [data-dockkit-float]')
      if (this.ctx.sidebarRight.mounted.getSnapshot() !== displayed || (!panel && displayed !== source))
        throw new Error('Source conversation changed')
      if (!panel) return openIndependentChild(this.ctx, child)
      if (panel.hasAttribute('data-dockkit-float'))
        return openIndependentChild(this.ctx, child, { destination: 'float' })
      const paneId = panel.getAttribute('data-dockkit-pane')
      if (!paneId) throw new Error('Source pane is unavailable')
      openIndependentChild(this.ctx, child, { paneId: paneId as PaneId })
    }
  }
}
