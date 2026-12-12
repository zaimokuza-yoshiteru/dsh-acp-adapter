import type { Page, Locator } from 'playwright'

import { openSessionPanel as openNativeMembers } from './session-panel.ts'

export { openNativeMembers }
export { closeSessionPanel as closeNativeMembers } from './session-panel.ts'

export function memberSettingsPane(page: Page): Locator {
  return page.locator('[data-model-menu] [data-acp-delegation]')
}

/** The native model dropdown owns focus, navigation and dismissal. */
export async function openMemberSettings(page: Page): Promise<Locator> {
  const pane = memberSettingsPane(page)
  if (await pane.isVisible()) return pane
  const root = page.locator('[data-model-menu]')
  if (!(await root.isVisible())) {
    await page
      .getByRole('button', { name: /^(Select model|选择模型)/ })
      .first()
      .click()
  }
  await root.locator('[data-model-menu-pane="acp-delegation"]').click()
  await pane.waitFor()
  return pane
}

export async function closeMemberSettings(page: Page): Promise<void> {
  const pane = memberSettingsPane(page)
  if (await pane.isVisible()) {
    await page.keyboard.press('Escape')
    await pane.waitFor({ state: 'hidden' })
  }
  const root = page.locator('[data-model-menu]')
  if (await root.isVisible()) await page.keyboard.press('Escape')
  await root.waitFor({ state: 'hidden' })
}

/** Open alongside the lead without replacing the native member directory. */
export async function openNativeMemberAside(page: Page, name: string): Promise<void> {
  const pane = await openMemberSettings(page)
  const single = pane.getByRole('button', { name: `Open ${name} in sidebar`, exact: true })
  const multiple = pane.getByRole('combobox', { name: 'Open a member in the sidebar', exact: true })
  await single.or(multiple).waitFor()
  if (await single.isVisible()) await single.click()
  else await multiple.selectOption({ label: name })
  await page.locator('[data-sidebar-chat]').waitFor()
}

/** Surface a fixture's protocol assertion immediately instead of timing out on its success marker. */
export async function waitForTeamReady(page: Page): Promise<void> {
  const marker = page.getByText(/^E2E_TEAM_(?:READY$|ERROR )/).first()
  await marker.waitFor()
  const text = await marker.innerText()
  if (text !== 'E2E_TEAM_READY') throw new Error(text)
}
