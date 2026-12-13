import type { Locator, Page } from 'playwright'
import { en, zh } from '../../src/client/ui/locales.ts'

type Language = 'en' | 'zh'

export function sessionActions(page: Page, language: Language = 'en'): Locator {
  return page
    .locator('header')
    .getByRole('button', {
      name: language === 'zh' ? '更多操作' : 'More actions',
      exact: true,
    })
    .and(page.locator('[data-context-menu-trigger]'))
}

/** Exercise DSH's Session Header More, independent of the View tab overflow. */
export async function openAudit(
  page: Page,
  language: Language = 'en',
  activate: (target: Locator) => Promise<void> = (target) => target.click(),
): Promise<Locator> {
  const copy = language === 'zh' ? zh : en
  const trigger = sessionActions(page, language)
  await activate(trigger)
  await activate(page.getByRole('menuitem', { name: copy.auditOpen, exact: true }))
  const dialog = page.getByRole('dialog', { name: copy.auditTitle, exact: true })
  const content = dialog.getByRole('region', { name: copy.auditTitle, exact: true })
  await content.waitFor()
  return content
}

export async function closeAudit(page: Page, language: Language = 'en'): Promise<void> {
  const copy = language === 'zh' ? zh : en
  const dialog = page.getByRole('dialog', { name: copy.auditTitle, exact: true })
  await dialog.waitFor()
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'detached' })
}
