/** Resolve the visible turns once per journal admission. DSH owns layout and scroll restoration. */
export function activityViewport(sessionId: string): (turn: number) => boolean {
  let visible: Set<number> | undefined
  return (turn) => {
    if (!visible) {
      visible = visibleTurns(sessionId)
      queueMicrotask(() => {
        visible = undefined
      })
    }
    return visible.has(turn)
  }
}

function visibleTurns(sessionId: string): Set<number> {
  const turns = new Set<number>()
  if (typeof document === 'undefined') return turns
  for (const pane of document.querySelectorAll<HTMLElement>('[data-conversation-session]')) {
    if (pane.dataset.conversationSession !== sessionId) continue
    const flow = pane.querySelector<HTMLElement>('[data-chat-flow]')
    const list = flow?.parentElement
    if (!flow || !list || flow.closest('[data-conversation-session]') !== pane) continue
    const port = (list.closest('[data-conversation-scroll]') ?? list).getBoundingClientRect()
    const composer = pane.querySelector('[data-composer-card]')?.getBoundingClientRect()
    const x = (port.left + port.right) / 2
    const top = Math.max(0, port.top)
    const bottom = Math.min(
      innerHeight,
      port.bottom,
      composer && composer.left < x && x < composer.right && composer.top >= top ? composer.top : Infinity,
    )
    if (top >= bottom || port.right <= Math.max(0, port.left) || port.left >= innerWidth) continue

    // DSH places top-level seats in a display:contents slot. Nested group rows share their parent's turn.
    const slot = flow.querySelector(':scope > [data-slot="conversation.chat.flow"]') ?? flow
    const rows = slot.querySelectorAll<HTMLElement>(':scope > [data-chat-turn]:not([hidden])')
    let low = 0
    let high = rows.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (rows[middle]!.getBoundingClientRect().bottom > top) high = middle
      else low = middle + 1
    }
    for (let i = low; i < rows.length; i++) {
      const row = rows[i]!
      const rect = row.getBoundingClientRect()
      if (rect.top >= bottom) break
      const turn = Number(row.dataset.chatTurn)
      if (rect.height > 0 && rect.bottom > top && Number.isSafeInteger(turn)) turns.add(turn)
    }
  }
  return turns
}
