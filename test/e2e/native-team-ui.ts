import type { Page, Locator } from 'playwright'

import { activityRow, openSessionPanel as openNativeMembers } from './session-panel.ts'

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

// Wait for the member read itself, even when there are no actions for an idle team.
export async function waitForMemberActions(pane: Locator): Promise<void> {
  const actions = pane.locator(':scope > [aria-busy="false"]')
  await actions.waitFor({ state: 'attached' })
  const retry = actions.getByRole('button', { name: /Cannot read member state|无法读取成员状态/ })
  if (await retry.isVisible()) throw new Error(await retry.innerText())
}

/** DSH owns both navigation targets. Identify the row by session, even for repeated labels. */
export async function openNativeMemberAside(page: Page, id: string): Promise<void> {
  const panel = await openNativeMembers(page)
  await activityRow(panel, 'subagents', id).locator('[data-subagent-open-aside]').click()
  await page.locator(`[data-sidebar-chat] [data-conversation-session="${id}"]:visible`).waitFor()
}

/** Surface a fixture's protocol assertion immediately instead of timing out on its success marker. */
export async function waitForTeamReady(page: Page): Promise<void> {
  const marker = page.getByText(/^E2E_TEAM_(?:READY$|ERROR )/).first()
  await marker.waitFor()
  const text = await marker.innerText()
  if (text !== 'E2E_TEAM_READY') throw new Error(text)
}
