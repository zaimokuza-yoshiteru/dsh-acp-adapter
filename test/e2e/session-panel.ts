import type { Page, Locator } from 'playwright'

/** The session panel may already be open for this conversation. */
export async function openSessionPanel(page: Page): Promise<Locator> {
  const trigger = page.locator('[data-session-panel-toggle]').first()
  await trigger.waitFor()
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click()
  const catalog = page.locator('[data-session-panel]:visible')
  await catalog.waitFor()
  return catalog
}

export async function closeSessionPanel(page: Page): Promise<void> {
  const trigger = page.locator('[data-session-panel-toggle]').first()
  await trigger.waitFor()
  if ((await trigger.getAttribute('aria-expanded')) === 'true') await trigger.click()
  await page.locator('[data-session-panel]:visible').waitFor({ state: 'hidden' })
}

/** Drag the native session list row into DSH's sidebar conversation pane. */
export async function dockSessionBeside(page: Page, sessionId: string) {
  const row = page.locator(`[data-row-key="session:${sessionId}"]`)
  const transfer = await page.evaluateHandle(() => new DataTransfer())
  try {
    await row.dispatchEvent('dragstart', { dataTransfer: transfer })
    const zone = page.locator('[data-session-drop-zone]').first()
    await zone.waitFor()
    await zone.dispatchEvent('dragover', { dataTransfer: transfer })
    await zone.dispatchEvent('drop', { dataTransfer: transfer })
    await row.dispatchEvent('dragend', { dataTransfer: transfer })
  } finally {
    await transfer.dispose()
  }
  const conversation = page.locator(`[data-sidebar-chat] [data-conversation-session="${sessionId}"]:visible`)
  await conversation.waitFor()
  return conversation
}
