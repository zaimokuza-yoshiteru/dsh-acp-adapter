import type { Locator } from 'playwright'
import { expect } from 'vitest'

/** A desktop dropdown must stay beside its own trigger and leave room in the composer. */
export async function expectAnchoredMenu(menu: Locator, trigger: Locator, composer: Locator) {
  const [list, anchor, card] = await Promise.all([menu.boundingBox(), trigger.boundingBox(), composer.boundingBox()])
  if (!list || !anchor || !card) throw new Error('Expected a visible dropdown, trigger and composer')
  expect(list.width).toBeLessThan(card.width * 0.7)
  expect(list.x).toBeLessThan(anchor.x + anchor.width)
  expect(list.x + list.width).toBeGreaterThan(anchor.x)
  expect(Math.min(Math.abs(list.y + list.height - anchor.y), Math.abs(list.y - anchor.y - anchor.height))).toBeLessThan(
    18,
  )
}
