import type { Page } from 'playwright'
import type {} from './fixtures/render-probe/client.ts'

export async function openCompanion(page: Page, cwd: string, preset: string) {
  // The mount crosses a Host round trip. Chromium can collect a pending Promise
  // returned to DevTools. Start it once and wait for the actual composer instead.
  await page.evaluate(
    ({ cwd, preset }) => {
      void globalThis.__DSH_ACP_COMPOSER_PROBE__!.showCompanion(cwd, preset).catch((error) => window.reportError(error))
    },
    { cwd, preset },
  )
  const pane = page.locator(`[data-test-companion="${preset}"]`)
  await pane.locator('[data-composer-input]').waitFor()
  return pane
}
