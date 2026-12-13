import type { Page, Locator } from 'playwright'

export const ACP_PACKAGE = '@zaimokuza/dsh-acp-adapter'

/** RC.1 keeps the closed narrow sidebar inert; enter it through its native opener. */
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

/** Open ACP through the real Plugins inventory and bundle detail page. */
export async function openAcpPluginDetail(page: Page, locale: 'en' | 'zh' = 'en'): Promise<Locator> {
  await openNativeSidebar(page)
  await page.getByRole('button', { name: locale === 'en' ? 'Plugins' : '插件', exact: true }).click()
  const card = page.locator(`[data-plugin-package="${ACP_PACKAGE}"]`)
  await card.waitFor({ state: 'visible' })
  await card.getByRole('button').first().click()
  const detail = page.locator(`[data-plugin-detail="${ACP_PACKAGE}"]`)
  await detail.waitFor({ state: 'visible' })
  return detail
}

/** Return to the real Plugins inventory while retaining the current session. */
export async function backToPluginList(detail: Locator, locale: 'en' | 'zh' = 'en'): Promise<void> {
  await detail.getByRole('button', { name: locale === 'en' ? 'Back to plugins' : '返回插件', exact: true }).click()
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
  await row.getByRole('button', { name: action === '编辑' ? /^管理 / : /^Manage / }).click()
  await row.page().getByRole('menuitem', { name: action, exact: true }).click()
}
