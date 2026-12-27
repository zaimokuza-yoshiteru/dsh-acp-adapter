import { mkdirSync, realpathSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { manageAgent, openAcpPluginDetail } from './plugin-panel.helpers.ts'
import { launchAdapterWorld } from './scaffold.ts'
import { en } from '../../src/client/ui/locales.ts'

it('chooses an OpenCode project directory from the Host and persists only the saved single-tool rule', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    // An absent fixture executable exercises the settings flow without opening an Agent account.
    const command = join(host.workspaceCwd, process.platform === 'win32' ? 'opencode.exe' : 'opencode')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: { local: { name: 'Project fixture', command, args: ['acp'] } },
    })
    const stored = () =>
      host.ctx.settings.describe().find((row) => row.ns === 'dsh-acp-adapter')?.value as {
        agents: { local: { openCodeProjectTools?: readonly { directory: string; tool: string }[] } }
      }
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    const folder = join(host.workspaceCwd, 'selected-project')
    mkdirSync(folder)
    const project = realpathSync(folder)
    const detail = await openAcpPluginDetail(page)
    await manageAgent(detail, 'Edit')
    await detail.getByText('OpenCode project tool permissions', { exact: true }).click()
    await detail.getByRole('button', { name: 'Add project tool permission' }).click()
    const field = detail.getByRole('textbox', { name: 'Project directory (rule 1)' })
    const choose = detail.getByRole('button', { name: 'Choose project directory' })
    const picker = page.getByRole('dialog', { name: 'Select folder', exact: true })
    await choose.click()
    await picker.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(await field.inputValue()).toBe('')
    await choose.click()
    await picker.getByRole('button', { name: 'Edit path' }).click()
    const path = picker.getByRole('textbox', { name: 'Edit path' })
    await path.fill(project)
    await path.press('Enter')
    await picker.getByRole('button', { name: 'Open', exact: true }).click()
    await expect.poll(() => field.inputValue()).toBe(project)
    await detail.getByRole('textbox', { name: 'DSH MCP tool name (rule 1)' }).fill('todo_write')
    expect(stored().agents.local.openCodeProjectTools ?? []).toEqual([])
    const evidence = process.env.DSH_E2E_EVIDENCE_DIR
    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      await field.scrollIntoViewIfNeeded()
      await page.screenshot({ path: join(evidence, 'opencode-project-directory.png'), animations: 'disabled' })
    }
    const save = detail.getByRole('button', { name: 'Save', exact: true })
    const settings = detail.getByRole('button', { name: 'Connection settings', exact: true })
    const executable = detail.locator('#dsh-acp-local-command')
    await detail.getByText(en.openCodeProjectPermissions, { exact: true }).click()
    if ((await settings.getAttribute('aria-expanded')) !== 'true') await settings.click()
    await executable.fill('my-wrapper')
    await settings.click()
    await save.click()
    const conflict = detail.getByText(en.errorOpenCodeProjectLauncher, { exact: true })
    await conflict.waitFor({ timeout: 5000 })
    await expect.poll(() => conflict.evaluate((node) => node === document.activeElement)).toBe(true)
    expect(stored().agents.local.openCodeProjectTools ?? []).toEqual([])
    await settings.click()
    await executable.fill(command)
    await save.click()
    await expect
      .poll(() => stored().agents.local.openCodeProjectTools)
      .toEqual([{ directory: project, tool: 'todo_write' }])
  } finally {
    await browser?.close()
    await host.close()
  }
}, 90_000)

it('keeps a native chooser failure actionable when switching the settings language', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    const command = join(host.workspaceCwd, process.platform === 'win32' ? 'opencode.exe' : 'opencode')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: { local: { name: 'Project fixture', command, args: ['acp'] } },
    })
    // The web scaffold always advertises browse. Exercise the shipped native
    // factory with a rejecting desktop bridge, without opening an OS dialog.
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.addInitScript(() => {
      Object.defineProperty(globalThis, '__DSH_DIRECTORY_PICKER_BACKEND__', { value: { kind: 'native' } })
      Object.assign(globalThis, {
        __DSH_DIRECTORY_PICKER__: {
          pick: async () => {
            throw new Error('fixture chooser failure')
          },
        },
      })
    })
    await page.goto(host.authenticatedUrl)
    const detail = await openAcpPluginDetail(page)
    await manageAgent(detail, 'Edit')
    await detail.getByText('OpenCode project tool permissions', { exact: true }).click()
    await detail.getByRole('button', { name: 'Add project tool permission' }).click()
    await detail.getByRole('button', { name: 'Choose project directory' }).click()
    const english = detail.getByText(/Could not open the directory chooser|Saving failed/)
    await english.waitFor()
    expect(await english.innerText()).toBe('Could not open the directory chooser. You can enter the project directory.')
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    const alert = detail.getByRole('alert').filter({ hasText: '无法打开目录选择器，可直接输入项目目录。' })
    await alert.waitFor()
    const evidence = process.env.DSH_E2E_EVIDENCE_DIR
    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      await alert.scrollIntoViewIfNeeded()
      await page.screenshot({ path: join(evidence, 'opencode-project-picker-error-zh.png'), animations: 'disabled' })
    }
    await detail.getByRole('textbox', { name: '项目目录（第 1 条）' }).fill(host.workspaceCwd)
    await alert.waitFor({ state: 'hidden' })
  } finally {
    await browser?.close()
    await host.close()
  }
}, 90_000)
