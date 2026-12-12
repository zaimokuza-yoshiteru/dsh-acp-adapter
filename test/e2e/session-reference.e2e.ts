import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { it, expect } from 'vitest'
import { encodeSessionReferenceUri } from '@deepseek-ai/dsh-session-reference/grammar'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchOptionalToolWorld } from './optional-tool-world.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { required } from './required.ts'

it('keeps a dropped native session reference in the ACP draft until the user sends it', async () => {
  const host = await launchOptionalToolWorld([], { profile: 'codex' })
  const browser = await launchBrowser({
    headless: true,
    ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
  })
  try {
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const input = page.locator('[data-composer-input][contenteditable="true"]:visible').first()
    const submit = page.getByRole('button', { name: 'Send message', exact: true })
    const prompts = () =>
      readFileSync(join(host.workspaceCwd, 'optional-agent.log'), 'utf8')
        .split('\n')
        .filter((line) => line.includes('regression prompt='))
    const send = async () => {
      const [id] = await Promise.all([host.whenTurnSettled(), submit.click()])
      return id
    }
    await writeComposerDraft(page, input, 'E2E_MESSAGE Source fact 6127')
    const source = await send()
    await page.getByRole('button', { name: 'New session', exact: true }).last().click()
    await expect
      .poll(() => page.locator('[data-conversation-session]:visible').first().getAttribute('data-conversation-session'))
      .not.toBe(source)
    await writeComposerDraft(page, input, 'E2E_MESSAGE Compare this')
    expect(prompts()).toHaveLength(1)
    // Drag over the composer (not the native right-sidebar drop zone).
    const row = required(await page.locator(`[data-row-key="session:${source}"]`).boundingBox())
    const composer = required(await page.locator('[data-composer-card]').filter({ has: input }).boundingBox())
    const x = composer.x + composer.width / 2,
      y = composer.y + composer.height / 2
    await page.mouse.move(row.x + 30, row.y + row.height / 2)
    await page.mouse.down()
    await page.mouse.move(row.x + 40, row.y + row.height / 2 + 10, { steps: 3 })
    const zone = page.locator('[data-drop-zone]').filter({ hasText: 'Reference this session' })
    await expect
      .poll(
        async () => {
          await page.mouse.move(x + 1, y)
          await page.mouse.move(x, y)
          return zone.locator(':scope > *').first().isVisible()
        },
        { timeout: 15000 },
      )
      .toBe(true)
    await page.mouse.up()
    await input.locator('[data-composer-chip]').waitFor()
    expect(prompts()).toHaveLength(1)
    const directory = process.env.DSH_E2E_EVIDENCE_DIR
    if (directory) await page.screenshot({ path: join(directory, 'reference-draft.png'), animations: 'disabled' })
    const notice = page.locator('[data-acp-reference-scope]:visible')
    expect(await notice.count()).toBe(0)
    const target = await send()
    expect(target).not.toBe(source)
    expect(prompts()).toHaveLength(2)
    expect(prompts()[1]).toContain('Compare this')
    expect(prompts()[1]).toContain('Source fact 6127')
    if (directory) await page.screenshot({ path: join(directory, 'reference-sent.png'), animations: 'disabled' })

    await connectFreshWorkspace(page, host.workspaceCwd, 'other-workspace')
    const mention = encodeSessionReferenceUri(source)
    await writeComposerDraft(page, input, 'E2E_MESSAGE Cross workspace ' + mention)
    await expect.poll(() => notice.getAttribute('data-acp-reference-scope', { timeout: 5000 })).toBe('cross')
    await expect.poll(() => notice.innerText()).toContain('Official optional tools fixture')
    expect(await notice.innerText()).toContain('conversation text')
    expect(prompts()).toHaveLength(2)
    if (directory)
      await page.screenshot({ path: join(directory, 'reference-cross-workspace.png'), animations: 'disabled' })
    await writeComposerDraft(page, input, 'No reference')
    await notice.waitFor({ state: 'hidden' })
    await writeComposerDraft(page, input, 'E2E_MESSAGE Cross workspace ' + mention)
    await notice.waitFor()
    expect(await send()).not.toBe(target)
    expect(prompts()).toHaveLength(3)
    expect(prompts()[2]).toContain('Source fact 6127')
    await notice.waitFor({ state: 'hidden' })
  } finally {
    await browser.close()
    await host.close()
  }
})
