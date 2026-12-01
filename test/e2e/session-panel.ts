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
