import type { Context } from '@deepseek-ai/cordis'
import type { SidebarRightTarget } from '@deepseek-ai/dsh-client-ui-sidebar-right/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentAddress } from '@deepseek-ai/dsh-subagent/client'
import { subagentResourceAddress } from './native-session-navigation.ts'
import type { InputState } from '@deepseek-ai/dsh-client-ui-conversation/client'

type Sidebar = Pick<
  Context['sidebarRight'],
  'mounted' | 'tabsIn' | 'commandTarget' | 'focusedTarget' | 'isTargetCurrent' | 'openResource'
>

/** A nonempty or submitting draft already belongs to the user; an unmounted input has no known revision yet. */
export function approvalDraftRevision(input: InputState | undefined): number | null | undefined {
  if (!input) return undefined
  if (input.phase !== 'plain' || input.draft !== '' || input.attachmentIds.length || input.occurrences.length)
    return null
  return input.draftRev
}

/** Keep just the native tab created by this parent/window eligible for a later preview. */
export function createApprovalPreview(
  sidebar: Sidebar,
  emptyDraftRevision: (child: SessionId) => number | null | undefined,
) {
  let preview:
    | {
        parent: SessionId
        child: SessionId
        target: SidebarRightTarget
        revision: number | undefined
        listeners: AbortController
      }
    | undefined
  const forget = () => {
    preview?.listeners.abort()
    preview = undefined
  }
  const lifetime = new AbortController()
  const unsubscribe = sidebar.mounted.subscribe(forget)
  return {
    signal: lifetime.signal,
    open(parent: SessionId, address: SubagentAddress, button: HTMLElement) {
      if (lifetime.signal.aborted) return
      const main = sidebar.mounted.getSnapshot()
      if (main === undefined) return
      const source = sidebar.focusedTarget(button)
      const wire = subagentResourceAddress(address)
      const before = sidebar.tabsIn(main)
      if (preview && (preview.parent !== parent || !sidebar.isTargetCurrent(preview.target))) forget()
      if (preview) {
        const revision = emptyDraftRevision(preview.child)
        // The input shell may mount after the tab. Only an untouched, empty shell can then be reclaimed.
        if (revision === undefined || revision !== (preview.revision ?? 0)) forget()
      }
      const previous = preview
      sidebar.openResource(wire, {
        kind: 'subagentchat',
        ...(previous?.target.tabId !== undefined && previous.target.tabId !== source?.tabId
          ? { replaceTab: previous.target.tabId }
          : source
            ? { preferNewPane: true }
            : {}),
      })
      const target = sidebar.commandTarget(null)
      if (
        !target?.occurrence ||
        !target.tabId ||
        target.host !== 'dock' ||
        target.sessionId !== main ||
        target.occurrence.navigation.getSnapshot().address !== wire
      )
        return
      // A native reveal advances the navigation revision, including when it reopens our own preview.
      if (previous && previous.child === address.childSessionId && previous.target.occurrence === target.occurrence) {
        previous.target = target
        return
      }
      if (before.some((tab) => tab.id === target.tabId)) return
      forget()
      const revision = emptyDraftRevision(address.childSessionId)
      if (revision === null) return
      const listeners = new AbortController()
      preview = { parent, child: address.childSessionId, target, revision, listeners }
      target.occurrence.signal.addEventListener('abort', forget, { once: true, signal: listeners.signal })
      // An explicit click on the tab, an edit, or another action inside the chat claims it.
      // Operating the request itself is the purpose of the preview.
      const claim = (event: Event) => {
        const element = event.target as Element | null
        if (
          typeof element?.closest !== 'function' ||
          element.closest('[data-approval-key], [data-question-key], [data-plan-review-key]')
        )
          return
        if (sidebar.focusedTarget(element)?.occurrence === target.occurrence) forget()
      }
      for (const name of ['pointerdown', 'click', 'keydown', 'beforeinput', 'drop'])
        button.ownerDocument.addEventListener(name, claim, { capture: true, signal: listeners.signal })
    },
    dispose() {
      if (lifetime.signal.aborted) return
      lifetime.abort()
      unsubscribe()
      forget()
    },
  }
}
