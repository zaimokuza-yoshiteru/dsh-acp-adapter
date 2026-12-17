import type { Page, Locator } from 'playwright'

import { revealActivityRow, openSessionPanel as openNativeMembers } from './session-panel.ts'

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
      .locator('[data-conversation-variant="main"]:visible')
      .getByRole('button', { name: /^(Select model|选择模型)/ })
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

// An idle team can have no actions. Match a completed read and the absence of
// its retry button together, so a retry cannot expose the previous error.
export async function waitForMemberActions(pane: Locator): Promise<void> {
  const retry = pane.page().getByRole('button', { name: /Cannot read member state|无法读取成员状态/ })
  await pane.locator(':scope > [aria-busy="false"]').filter({ hasNot: retry }).waitFor({ state: 'attached' })
}

/** DSH owns both navigation targets. Identify the row by session, even for repeated labels. */
export async function openNativeMemberAside(page: Page, id: string, ownerId?: string): Promise<void> {
  const panel = await openNativeMembers(page, ownerId)
  const member = await revealActivityRow(panel, 'subagents', id)
  await member.locator('[data-subagent-open-aside]').click()
  await page.locator(`[data-sidebar-chat] [data-conversation-session="${id}"]:visible`).waitFor()
}

/** Surface a fixture's protocol assertion immediately instead of timing out on its success marker. */
export async function waitForTeamReady(page: Page): Promise<void> {
  const marker = page.getByText(/^E2E_TEAM_(?:READY$|ERROR )/).first()
  await marker.waitFor()
  const text = await marker.innerText()
  if (text !== 'E2E_TEAM_READY') throw new Error(text)
}
