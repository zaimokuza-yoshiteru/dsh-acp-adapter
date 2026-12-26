// Headless Edge checks DSH's shipped sidebar renderers on the Windows Host. The fixture
// text and sheet name distinguish a completed render from a preview tab or loading shell.
import assert from 'node:assert/strict'
import { copyFile, mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { openNativeSidebar } from '../test/e2e/plugin-panel.helpers.ts'

export async function verifyOfficePreviews({ host, page, home }) {
  const cwd = join(home, 'Office preview')
  await mkdir(cwd)
  const extensions = ['docx', 'xlsx', 'pptx']
  const fixtures = fileURLToPath(new URL('../test/e2e/fixtures/office/', import.meta.url))
  for (const ext of extensions) {
    const name = 'color-blocks.' + ext
    await copyFile(join(fixtures, name), join(cwd, name))
  }
  const { workspace } = await host.ctx.workspaceController.create({ path: cwd })
  await page.reload()
  await openNativeSidebar(page)
  const group = page.locator(`[data-row-key="workspace:${workspace.workspaceId}"]`)
  // DSH hides every blank session except the selected one. Its workspace action
  // opens the new session in this browser and expands the owning tree section.
  await group.hover()
  await group.getByRole('button', { name: /^New session in / }).click()
  const selected = group.locator('xpath=ancestor::div[1]').locator('[data-row-key^="session:"][aria-selected="true"]')
  await selected.waitFor()
  const sessionId = (await selected.getAttribute('data-row-key')).slice('session:'.length)
  assert.ok(host.ctx.workspaceRegistry.get(workspace.workspaceId).sessionIds.includes(sessionId))
  await page.locator('[data-composer-input]').first().waitFor()
  const column = page.locator('[data-rightbar-col]')
  const expand = page.locator('[data-sidebar-right-expand]')
  if (await expand.isVisible()) await expand.click()
  const files = column.locator('[data-dockkit-tab]').filter({ has: page.getByText('Files', { exact: true }) })
  if (!(await files.count())) await column.locator('[data-sidebar-right-guide-entry="files"]').click()
  const preview = column.locator('[data-textpreview-url]')
  for (const ext of extensions) {
    const name = 'color-blocks.' + ext
    await files.click()
    await column.locator('[data-files-entry="file"]').getByRole('button', { name, exact: true }).click()
    await page.waitForFunction(
      (name) =>
        document
          .querySelector('[data-textpreview-url]')
          ?.getAttribute('data-textpreview-url')
          ?.replaceAll('\\', '/')
          .endsWith('/' + name),
      name,
      { timeout: 30_000 },
    )
    if (ext === 'xlsx') {
      const sheet = preview.locator('[data-excel-preview]')
      await sheet
        .locator('.luckysheet-sheets-item-name')
        .filter({ hasText: /^Render$/ })
        .waitFor({ timeout: 30_000 })
      await sheet.locator('.fortune-sheet-overlay').waitFor({ timeout: 30_000 })
    } else {
      // DSH renders Office pages with PDF.js. Check both the painted page and its searchable text.
      const firstPage = preview.locator('[data-pdf-preview] .page[data-page-number="1"][aria-label="PDF page 1"]')
      await firstPage.locator('.canvasWrapper > canvas').first().waitFor({ timeout: 60_000 })
      await firstPage
        .locator('.textLayer')
        .filter({ hasText: /Office\s*render\s*content\s*123/ })
        .waitFor({ timeout: 30_000 })
    }
    assert.deepEqual(
      await readFile(join(cwd, name)),
      await readFile(join(fixtures, name)),
      'Preview changed the source ' + ext,
    )
    console.log('Read-only Office sidebar preview passed: ' + ext)
  }
  if (process.platform === 'win32') {
    const { verifyWindowsCua } = await import('./check-windows-cua.mjs')
    return verifyWindowsCua({ host, page, home, sessionId })
  }
}
