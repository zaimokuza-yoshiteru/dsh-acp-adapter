import type { Page, Locator } from 'playwright'

export const ACP_PACKAGE = '@zaimokuza/dsh-acp-adapter'

/** DSH keeps the closed narrow sidebar inert; enter it through its native opener. */
export async function openNativeSidebar(page: Page): Promise<void> {
  const opener = page.locator('[data-sidebar-collapsed] [data-sidebar-opener]:visible')
  if ((await opener.count()) > 0) await opener.click()
}

/** Open native Settings through the pinned Host account menu launcher. */
export async function openNativeSettings(page: Page, locale: 'en' | 'zh' = 'en'): Promise<Locator> {
  await openNativeSidebar(page)
  const settingsLabel = locale === 'en' ? 'Settings' : '设置'
  await page.getByRole('button', { name: locale === 'en' ? 'Account menu' : '账号菜单', exact: true }).click()
  await page.getByRole('menuitem', { name: settingsLabel, exact: true }).click()
  const dialog = page.getByRole('dialog', { name: settingsLabel, exact: true })
  await dialog.waitFor({ state: 'visible' })
  return dialog
}

/** A narrow layout hides the inventory behind its selected detail. */
async function showPluginList(panel: Locator, locale: 'en' | 'zh'): Promise<void> {
  const back = panel.getByRole('button', { name: locale === 'en' ? 'Back to plugins' : '返回插件列表', exact: true })
  // A resize may leave the previous Back button in React's tree for one frame.
  if (await panel.page().evaluate(() => matchMedia('(max-width: 767px)').matches)) {
    await panel.locator('[data-mine-group="builtin"]:visible').or(back).first().waitFor()
    if (await back.isVisible()) await back.click()
  }
  await panel.locator('[data-mine-group="builtin"]').waitFor({ state: 'visible' })
}

export async function openPluginInventory(page: Page, locale: 'en' | 'zh' = 'en'): Promise<Locator> {
  await openNativeSidebar(page)
  await page.getByRole('button', { name: locale === 'en' ? 'Plugins' : '插件', exact: true }).click()
  const panel = page.locator('[data-plugin-panel]')
  await panel.waitFor({ state: 'visible' })
  await showPluginList(panel, locale)
  return panel
}

/** Open ACP through the real Plugins inventory and bundle detail page. */
export async function openAcpPluginDetail(page: Page, locale: 'en' | 'zh' = 'en'): Promise<Locator> {
  const panel = await openPluginInventory(page, locale)
  await panel.locator(`[data-plugin-package="${ACP_PACKAGE}"]`).getByRole('button').click()
  const detail = panel.locator(`[data-plugin-detail="${ACP_PACKAGE}"]`)
  await detail.waitFor({ state: 'visible' })
  return detail
}

/** On desktop there is no Back button. On mobile Back only hides the form.
 * Select a different native entry to actually unmount the previous detail. */
export async function leavePluginDetail(detail: Locator, locale: 'en' | 'zh' = 'en'): Promise<void> {
  const panel = detail.page().locator('[data-plugin-panel]')
  await showPluginList(panel, locale)
  await panel.locator('[data-plugin-item="subagent"]').getByRole('button').click()
  await detail.waitFor({ state: 'detached' })
}

/** Return to the same visible chat after using the app's Plugins navigation. */
export async function returnToConversation(page: Page, sessionId?: string): Promise<void> {
  if (sessionId !== undefined) {
    await openNativeSidebar(page)
    await page.locator(`[data-row-key="session:${sessionId}"]`).click()
  } else {
    // Panel selection is in-memory and does not create a browser history entry.
    // Reload restores the last selected conversation without starting a session.
    await page.reload()
  }
  await page.locator('[data-composer-input]').first().waitFor({ state: 'visible' })
}

/** Management commands are in the native menu portal, outside the row. */
export async function manageAgent(row: Locator, action: 'Edit' | 'Delete' | '编辑') {
  if (action !== 'Delete') return row.getByRole('button', { name: action, exact: true }).click()
  await row.getByRole('button', { name: /^Manage / }).click()
  await row.page().getByRole('menuitem', { name: action, exact: true }).click()
}
