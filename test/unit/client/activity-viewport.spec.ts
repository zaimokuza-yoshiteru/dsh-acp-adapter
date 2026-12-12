import { afterEach, expect, it, vi } from 'vitest'
import { activityViewport } from '../../../src/client/ui/activity-viewport.ts'

const rectangle = (left: number, top: number, width: number, height: number) => ({
  left,
  top,
  width,
  height,
  right: left + width,
  bottom: top + height,
})

/** DSH uses both a separate scroll container and a scrolling list. The composer covers the last 64px. */
function pane(session: string, left: number, firstTurn: number, separateScroll = true) {
  let scroll = 0
  const port = { getBoundingClientRect: vi.fn(() => rectangle(left, 100, 160, 256)) }
  const list = {
    getBoundingClientRect: port.getBoundingClientRect,
    closest: (selector: string) => (separateScroll && selector === '[data-conversation-scroll]' ? port : null),
  }
  const composer = { getBoundingClientRect: () => rectangle(left, 292, 160, 64) }
  const rows = Array.from({ length: 20 }, (_, index) => ({
    dataset: { chatTurn: String(firstTurn + index) },
    getBoundingClientRect: () => rectangle(left, 100 + index * 32 - scroll, 160, 32),
  }))
  const turnContainer = {
    querySelectorAll: (selector: string) => (selector.includes('[data-chat-turn]') ? rows : []),
  }
  const flow = {
    parentElement: list,
    closest: (selector: string) => (selector === '[data-conversation-session]' ? owner : null),
    querySelector: (selector: string) =>
      separateScroll && selector.includes('conversation.chat.flow') ? turnContainer : null,
    querySelectorAll: turnContainer.querySelectorAll,
  }
  const owner = {
    dataset: { conversationSession: session },
    querySelector: (selector: string) => {
      if (selector === '[data-chat-flow]') return flow
      if (selector === '[data-composer-card]') return composer
      return null
    },
  }
  return {
    owner,
    port,
    scrollTo(value: number) {
      scroll = value
    },
  }
}

function browser(...panes: Array<ReturnType<typeof pane>>) {
  vi.stubGlobal('document', {
    querySelectorAll: (selector: string) =>
      selector === '[data-conversation-session]' ? panes.map((p) => p.owner) : [],
  })
  vi.stubGlobal('innerHeight', 700)
  vi.stubGlobal('innerWidth', 900)
}

afterEach(() => {
  vi.unstubAllGlobals()
})

it('prioritizes short visible turns, excludes composer-covered rows and resamples after scrolling', async () => {
  const p = pane('current', 20, 1)
  browser(p)
  const visible = activityViewport('current')
  const initial = Array.from({ length: 8 }, (_, index) => index + 1).filter(visible)
  expect(initial).toEqual([1, 2, 3, 4, 5, 6])
  expect(p.port.getBoundingClientRect).toHaveBeenCalledTimes(1)
  p.scrollTo(191)
  await Promise.resolve()
  expect([5, 6, 7, 10, 12, 13].filter(visible)).toEqual([6, 7, 10, 12])
  expect(p.port.getBoundingClientRect).toHaveBeenCalledTimes(2)
  p.scrollTo(0)
  await Promise.resolve()
  expect(visible(2)).toBe(true)
  expect(visible(10)).toBe(false)
})

it('keeps two simultaneously mounted conversations independent across both DSH scroll containers', () => {
  browser(pane('left', 0, 1), pane('right', 200, 101, false))
  const left = activityViewport('left')
  const right = activityViewport('right')
  expect(left(1)).toBe(true)
  expect(left(101)).toBe(false)
  expect(right(1)).toBe(false)
  expect(right(101)).toBe(true)
})

it('returns no hint without a mounted view, usable geometry or an on-screen pane', () => {
  vi.stubGlobal('document', undefined)
  expect(activityViewport('missing')(1)).toBe(false)
  const collapsed = pane('collapsed', 0, 1)
  collapsed.port.getBoundingClientRect.mockReturnValue(rectangle(0, 100, 0, 0))
  browser(collapsed, pane('offscreen', 1000, 1))
  expect(activityViewport('collapsed')(1)).toBe(false)
  expect(activityViewport('offscreen')(1)).toBe(false)
  expect(activityViewport('missing')(1)).toBe(false)
})
