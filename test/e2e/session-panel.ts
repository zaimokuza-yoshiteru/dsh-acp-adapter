import type { Page, Locator } from 'playwright'

export function activityRow(
  panel: Locator,
  section: 'subagents' | 'shared-tasks' | 'background-jobs',
  id: string,
): Locator {
  return panel.locator(`[data-session-panel-section="${section}"] [data-activity-row="${id}"]`)
}

export async function stopActivity(row: Locator, beforeConfirmation: () => void): Promise<void> {
  await row.hover()
  await row.locator('button[data-stop-state="idle"]').click()
  const confirm = row.locator('button[data-stop-state="armed"]')
  await confirm.waitFor()
  beforeConfirmation()
  await confirm.click()
}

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
    // Sidebar and composer now share DropZone. Target the sidebar explicitly
    // so the drag cannot insert a reference into the current draft.
    const zone = page
      .locator('[data-drop-zone]')
      .filter({ hasText: /^(?:Open in sidebar|在侧边栏打开)$/ })
      .first()
    await zone.waitFor()
    await zone.dispatchEvent('dragover', { dataTransfer: transfer })
    await zone.dispatchEvent('drop', { dataTransfer: transfer })
    await row.dispatchEvent('dragend', { dataTransfer: transfer })
    await zone.waitFor({ state: 'detached' })
  } finally {
    await transfer.dispose()
  }
  const conversation = page.locator(`[data-sidebar-chat] [data-conversation-session="${sessionId}"]:visible`)
  await conversation.waitFor()
  return conversation
}
