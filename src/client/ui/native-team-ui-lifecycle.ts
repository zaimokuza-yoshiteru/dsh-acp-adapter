import type { SlotCore, StoredEntry } from '@deepseek-ai/dsh-client-ui-slots/client'

// The panel hides empty activities. The keyed icon stays registered even before
// the first member and identifies the native owner independently of any icon override.
const ACTIVITY_ICONS = 'conversation.session.panel.activity.icon'

/** Follow the native subagent catalog owner; a cached roster does not keep its UI alive. */
export function followNativeSubagentUi(
  slots: Pick<SlotCore, 'entries' | 'subscribe'>,
  mount: () => () => void,
): () => void {
  let stopped = false
  let owner: StoredEntry | undefined
  let unmount: (() => void) | undefined
  const reconcile = (): void => {
    if (stopped) return
    const next = slots
      .entries(ACTIVITY_ICONS)
      .find((entry) => entry.options.key === 'subagents' && entry.module === '@deepseek-ai/dsh-client-ui-subagent')
    if (next === owner) return
    owner = next
    const previous = unmount
    unmount = undefined
    previous?.()
    if (next !== undefined) unmount = mount()
  }
  const unsubscribe = slots.subscribe(ACTIVITY_ICONS, reconcile)
  try {
    reconcile()
  } catch (error) {
    unsubscribe()
    throw error
  }
  return () => {
    if (stopped) return
    stopped = true
    unsubscribe()
    owner = undefined
    const previous = unmount
    unmount = undefined
    previous?.()
  }
}
