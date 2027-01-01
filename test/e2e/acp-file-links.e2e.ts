import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { launchOptionalToolWorld } from './optional-tool-world.ts'

it('opens settled ACP file URIs with the native preview and preserves the original Markdown', async () => {
  const host = await launchOptionalToolWorld([], { profile: 'antigravity' })
  const browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
  try {
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd, 'handoff')
    const project = join(host.workspaceCwd, 'handoff')
    const file = join(project, 'release notes.txt')
    writeFileSync(file, Array.from({ length: 24 }, (_, i) => 'Note ' + (i + 1)).join('\n'))
    const target = pathToFileURL(file).href + '#L10-L20'
    const link = page.getByRole('link', { name: 'Release notes', exact: true })
    const preview = page.locator('[data-rightbar-col] [data-textpreview-path]')
    const mark = (line: number) => page.locator(`[data-rightbar-col] [data-code-viewer-mark="${line}"]`)
    // Check cancellation at the browser boundary without ever following a file URI if the guard regresses.
    const cancelled = () =>
      link.evaluate((anchor) => {
        let prevented = false
        window.addEventListener(
          'click',
          (event) => {
            prevented = event.defaultPrevented
            event.preventDefault()
          },
          { once: true },
        )
        anchor.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true }))
        return prevented
      })
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'E2E_FILE_URI')
    const settled = host.whenTurnSettled(30_000)
    void settled.catch(() => {})
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    let streamingBody
    try {
      await link.waitFor({ timeout: 15_000 })
      streamingBody = await link.evaluateHandle((anchor) => anchor.closest('[data-streaming]'))
      expect(await link.getAttribute('href')).toBe(target)
      expect(await cancelled()).toBe(true)
      expect(await preview.count()).toBe(0)
    } finally {
      writeFileSync(join(project, 'settle'), '')
    }
    const session = host.ctx.sessions.get(await settled)!
    const message = session.snapshotEvents().find((event) => event.type === 'assistant/message')
    expect(JSON.stringify(message?.data)).toContain(target)
    await page.getByText(/Opening this resource is not supported in this DSH session/).waitFor()
    expect(await streamingBody.evaluate((body) => body?.isConnected)).toBe(true)
    expect(await link.count()).toBe(1)
    expect(await page.locator('pre').filter({ hasText: target }).count()).toBe(1)
    const copied = await page
      .locator('[data-turn-tail]')
      .getByRole('button', { name: 'Copy', exact: true })
      .evaluate(async (button) => {
        if (!(button instanceof HTMLButtonElement)) throw new Error('Missing native message copy button')
        const write = navigator.clipboard.writeText
        let text = ''
        navigator.clipboard.writeText = async (value) => {
          text = value
        }
        try {
          button.click()
          await Promise.resolve()
          return text
        } finally {
          navigator.clipboard.writeText = write
        }
      })
    expect(copied).toContain('[**Release notes**](' + target + ')')
    await page.getByRole('link', { name: 'Other workspace', exact: true }).click()
    await link.click({ modifiers: ['Control'] })
    await link.click({ button: 'middle' })
    expect(await preview.count()).toBe(0)
    expect(page.context().pages()).toHaveLength(1)
    const child = await host.ctx.sessionController.fork({ sessionId: session.id })
    await host.ctx.sessionController.rename({ sessionId: child.sessionId, title: 'Inherited file links' })
    const select = async (id: string) => {
      const row = `[data-row-key="session:${id}"]`
      await page.locator(row).click()
      await page.locator(row + '[aria-selected="true"]').waitFor()
      await link.waitFor()
    }
    await select(child.sessionId)
    expect(await cancelled()).toBe(true)
    expect(await preview.count()).toBe(0)
    await select(session.id)
    session.append('workspace-root/change', { cwd: project, host: { id: 'build', cwd: project } })
    await page.reload()
    expect(await cancelled()).toBe(true)
    expect(await preview.count()).toBe(0)
    session.append('workspace-root/change', { cwd: project })
    await page.reload()
    await link.locator('strong').click()
    expect(await mark(10).first().textContent({ timeout: 5000 })).toBe('Note 10')
    expect(await preview.first().textContent()).toContain('release notes.txt')
    await page.getByRole('button', { name: 'Native', exact: true }).click()
    expect(await mark(3).first().textContent({ timeout: 5000 })).toBe('Note 3')
    await page.reload()
    await link.press('Enter')
    expect(await mark(10).first().textContent({ timeout: 5000 })).toBe('Note 10')

    // A link must open the host's editable viewer without granting the Agent
    // any extra access. Only an explicit edit and save may change the file.
    const code = page.locator('[data-rightbar-col] [data-code-viewer]:visible')
    const original = readFileSync(file, 'utf8')
    expect(original.split('\n')[9]).toBe('Note 10')
    await code.locator('[data-code-viewer-edit]').click()
    const editor = code.getByRole('textbox', { name: 'Code', exact: true })
    await expect.poll(() => editor.evaluate((node) => node === document.activeElement)).toBe(true)
    await editor.press('ControlOrMeta+Home')
    await page.keyboard.insertText('Reviewed: ')
    const dirty = page.locator('[data-rightbar-col] [data-dockkit-tab-dirty]')
    await dirty.waitFor()
    expect(readFileSync(file, 'utf8')).toBe(original)
    await code.locator('[data-code-viewer-save]').click()
    await dirty.waitFor({ state: 'detached' })
    expect(readFileSync(file, 'utf8')).toBe('Reviewed: ' + original)
    expect(
      JSON.stringify(session.snapshotEvents().find((event) => event.type === 'assistant/message')?.data),
    ).toContain(target)
  } finally {
    await browser.close()
    await host.close()
  }
})
