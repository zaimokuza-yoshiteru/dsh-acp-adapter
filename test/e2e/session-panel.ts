import type { Page, Locator } from 'playwright'
import { required } from './required.ts'

type ActivitySection = 'subagents' | 'shared-tasks' | 'background-jobs'

export function activityRow(panel: Locator, section: ActivitySection, id: string): Locator {
  return panel.locator(`[data-session-panel-section="${section}"] [data-activity-row="${id}"]`)
}

/** Opening the section and revealing extra rows are separate actions.
 * Keep activityRow side-effect free for assertions on detached or hidden items. */
export async function revealActivityRow(panel: Locator, section: ActivitySection, id: string): Promise<Locator> {
  const group = panel.locator(`[data-session-panel-section="${section}"]`)
  const heading = group.locator('[data-section-collapse]')
  if ((await heading.getAttribute('aria-expanded')) === 'false') await heading.click()
  const row = activityRow(panel, section, id)
  // A collapsed list can still show active rows. Wait for either the requested
  // row or a way to reveal it, never both, even while the projection loads.
  const fold = group
    .filter({ hasNot: panel.page().locator(`[data-activity-row="${id}"]`) })
    .locator('[data-activity-fold][aria-expanded="false"]')
  await row.or(fold).waitFor()
  if (await fold.isVisible()) await fold.click()
  await row.waitFor()
  return row
}

export async function stopActivity(row: Locator, beforeConfirmation: () => void): Promise<void> {
  await row.hover()
  await row.locator('button[data-stop-state="idle"]').click()
  const confirm = row.locator('button[data-stop-state="armed"]')
  await confirm.waitFor()
  beforeConfirmation()
  await confirm.click()
}

/** DSH mounts the header beside the main conversation. An embedded chat may
 * have its own panel, and aria-controls only exists while the toggle is open. */
async function sessionPanel(page: Page, sessionId?: string) {
  const id =
    sessionId ??
    required(
      await page
        .locator('[data-conversation-variant="main"][data-conversation-session]:visible')
        .getAttribute('data-conversation-session'),
    )
  const panelId = `dsh-session-panel-${id}`
  const trigger = page.locator(
    `[data-session-panel-toggle][id="dsh-session-panel-toggle-${id}"]:not([aria-disabled="true"]):visible`,
  )
  // RC.1 registers a probe as overlay-only before ResizeObserver measures its
  // docking space. Reading aria-expanded in that first frame can close a panel
  // that the Host has just restored. Wait for measurement and the ensuing paint.
  await trigger.evaluate(
    () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
  )
  const expanded = trigger.and(page.locator(`[aria-expanded="true"][aria-controls="${panelId}"]`))
  const panel = page.locator(`[data-session-panel][id="${panelId}"]`)
  return { trigger, expanded, panel }
}

export async function openSessionPanel(page: Page, sessionId?: string): Promise<Locator> {
  const { trigger, expanded, panel } = await sessionPanel(page, sessionId)
  if ((await trigger.getAttribute('aria-expanded')) !== 'true') await trigger.click()
  await expanded.waitFor()
  await panel.waitFor()
  return panel
}

export async function closeSessionPanel(page: Page, sessionId?: string): Promise<void> {
  const { trigger, expanded, panel } = await sessionPanel(page, sessionId)
  if ((await trigger.getAttribute('aria-expanded')) === 'true') await expanded.click()
  await panel.waitFor({ state: 'hidden' })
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
