import type { AcpAgentConfig } from '../../src/contract/agent-config.ts'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { required } from './required.ts'
import type { Locator, Page } from 'playwright'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { it, expect, vi } from 'vitest'
import { connectFreshWorkspace, settleResponsiveLayout, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import { expectCatalogMenuFits } from './catalog-menu.helpers.ts'
import { leavePluginDetail, manageAgent, openAcpPluginDetail, openNativeSettings } from './plugin-panel.helpers.ts'

async function resizePlugins(page: Page, viewport: { width: number; height: number }) {
  await page.setViewportSize(viewport)
  await settleResponsiveLayout(page)
}

async function checkPluginGuide(detail: Locator, locale: 'en' | 'zh') {
  const english = locale === 'en'
  await detail.getByRole('tab', { name: english ? 'Overview' : '概述', exact: true }).click()
  await detail.getByRole('link', { name: english ? 'Connect an Agent' : '连接 Agent', exact: true }).waitFor()
  await detail.getByRole('tab', { name: english ? 'Settings' : '设置', exact: true }).click()
  await detail.locator('[data-dsh-acp-panel]').waitFor()
}

it('focuses the invalid executable and explains where to put arguments in both narrow-screen locales', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await browser.newPage({
      viewport: { width: 1440, height: 960 },
      locale: 'en-US',
      timezoneId: 'Asia/Shanghai',
      isMobile: true,
      hasTouch: true,
    })
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const detail = await openAcpPluginDetail(page)
    await resizePlugins(page, { width: 390, height: 844 })
    for (const [locale, add, settings, save, cancel, error] of [
      ['en', 'Add Agent', 'Connection settings', 'Save', 'Cancel', 'Enter each argument on its own line in Arguments.'],
      ['zh', '添加 Agent', '连接设置', '保存', '取消', '在“启动参数”中每行填写一个参数。'],
    ] as const) {
      await host.ctx.settings.replace('locale', { preference: locale })
      await detail.getByRole('button', { name: add, exact: true }).click()
      await page
        .getByRole('menuitem', { name: /^Codex/ })
        .first()
        .click()
      const advanced = detail.getByRole('button', { name: settings, exact: true })
      const executable = detail.locator('#dsh-acp-new-command')
      await advanced.click()
      await executable.fill('my-agent --acp')
      await advanced.click()
      await detail.getByRole('button', { name: save, exact: true }).click()
      await expect.poll(() => executable.evaluate((node) => node === document.activeElement)).toBe(true)
      expect(await advanced.getAttribute('aria-expanded')).toBe('true')
      expect(await executable.getAttribute('aria-invalid')).toBe('true')
      const description = required(await executable.getAttribute('aria-describedby'))
      const message = detail.locator(`[id="${description}"]`)
      expect(await message.innerText()).toContain(error)
      const box = required(await executable.boundingBox())
      expect(box.y).toBeGreaterThanOrEqual(0)
      expect(box.y + box.height).toBeLessThanOrEqual(844)
      if (process.env.DSH_E2E_SCREENSHOTS) {
        mkdirSync(process.env.DSH_E2E_SCREENSHOTS, { recursive: true })
        await page.screenshot({
          path: join(process.env.DSH_E2E_SCREENSHOTS, `command-error-390-${locale}.png`),
          animations: 'disabled',
        })
      }
      expect(
        await message.evaluate((node) => {
          const { left, top, bottom, width } = node.getBoundingClientRect()
          return [top + 1, bottom - 1].every((y) => node.contains(document.elementFromPoint(left + width / 2, y)))
        }),
      ).toBe(true)
      await executable.fill('/opt/My Agent/bin/agent')
      await expect.poll(() => executable.getAttribute('aria-invalid')).toBe(null)
      await detail.getByRole('button', { name: cancel, exact: true }).click()
    }
  } finally {
    await browser?.close()
    await host.close()
  }
})

it('adds catalog presets, preserves edited defaults, and runs a generic Agent through native UI', async () => {
  const host = await launchAdapterWorld()
  let browser!: TestBrowser
  try {
    for (const [language, path, help] of [
      ['en-US', 'docs/plugin-detail.en.md', 'Connect an Agent'],
      ['zh-CN', 'docs/plugin-detail.md', '连接 Agent'],
    ] as const) {
      const document = await host.ctx.pluginManager.readBundleDetail('@zaimokuza/dsh-acp-adapter', language)
      expect(document).toMatchObject({ status: 'found', origin: 'locale', path })
      if (document.status === 'found') expect(document.markdown).toContain(`[${help}](`)
    }
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    let detail = await openAcpPluginDetail(page)
    const health = vi.spyOn(host.ctx.get('dshAcp') as AcpRemoteService, 'health')
    // The Host also discovers models in the background. Count only checks requested by the panel.
    const checkedAgents = () => health.mock.calls.flatMap(([request]) => (request?.recheck ? [request.agentId] : []))
    await checkPluginGuide(detail, 'en')
    await detail.getByText('Install the CLI where the Agent runs and sign in if required.', { exact: true }).waitFor()
    const addButton = detail.getByRole('button', { name: 'Add Agent', exact: true })
    await resizePlugins(page, { width: 390, height: 844 })
    // A fresh user can reach the primary task without scrolling past repository docs.
    const addBounds = required(await addButton.boundingBox(), 'Add Agent bounds')
    expect(addBounds.y).toBeGreaterThanOrEqual(0)
    expect(addBounds.y + addBounds.height).toBeLessThanOrEqual(844)
    mkdirSync(join(root, '.local/registry-ui'), { recursive: true })
    await page.screenshot({ path: join(root, '.local/registry-ui/get-started-390-en.png'), animations: 'disabled' })
    const scan = vi.spyOn(host.ctx.get('dshAcp') as AcpRemoteService, 'scanLocalAgents').mockResolvedValue([
      { id: 'codex-acp', command: 'codex-acp' },
      { id: 'codebuddy-code', command: 'codebuddy' },
    ])
    const setup = detail.getByText('Install the CLI where the Agent runs and sign in if required.', {
      exact: true,
    })
    const setupTop = required(await setup.boundingBox()).y
    const scanButton = detail.getByRole('button', { name: 'Find commands', exact: true })
    expect(await scanButton.getAttribute('title')).toContain('without running the commands')
    await scanButton.press('Enter')
    const detected = page.getByRole('menuitem', { name: /^Codex/ })
    await detected.waitFor()
    expect(required(await setup.boundingBox()).y).toBe(setupTop)
    await expectCatalogMenuFits(page.getByRole('menu'))
    await detected.focus()
    const scanBounds = required(await scanButton.boundingBox(), 'scan trigger')
    await page.setViewportSize({ width: 390, height: Math.max(1, Math.floor(scanBounds.y) - 1) })
    await page.getByRole('menu').waitFor({ state: 'detached' })
    expect(await scanButton.evaluate((node) => node === document.activeElement)).toBe(true)
    await resizePlugins(page, { width: 390, height: 844 })
    await scanButton.press('Enter')
    await page.getByRole('menuitem', { name: /^Codebuddy Code/ }).press('Enter')
    await detail.getByRole('button', { name: 'Connection settings', exact: true }).click()
    expect(await detail.locator('#dsh-acp-new-command').inputValue()).toBe('codebuddy')
    expect(checkedAgents()).toEqual([])
    expect(scan).toHaveBeenCalledTimes(2)
    scan.mockRestore()
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await expect.poll(() => scanButton.evaluate((node) => node === document.activeElement)).toBe(true)
    await resizePlugins(page, { width: 1680, height: 1000 })
    await addButton.click()
    const menu = page.getByRole('menu')
    const testedNames = ['Devin', 'Codebuddy Code', 'Codex', 'Claude Agent', 'Google Antigravity', 'OpenCode']
    const verifiedHeading = `Verified adapters · ${testedNames.length}`
    await menu.getByText(verifiedHeading, { exact: true }).waitFor()
    await menu.getByText(/^Catalog entries · Unverified ·/).waitFor()
    expect(await detail.getByRole('textbox').count()).toBe(0)
    expect(await menu.getByRole('textbox').count()).toBe(0)
    const search = page.getByRole('searchbox', { name: 'Search names or commands' })
    await expect.poll(() => search.evaluate((el) => el === document.activeElement)).toBe(true)
    await expectCatalogMenuFits(menu)
    await search.fill('  AgY  ')
    await expect
      .poll(() => menu.getByRole('menuitem').allTextContents())
      .toEqual(['Google Antigravity', 'Add manually'])
    await expectCatalogMenuFits(menu)
    await search.fill('ＡＧＹ　Ｇｏｏｇｌｅ')
    await expect
      .poll(() => menu.getByRole('menuitem').allTextContents())
      .toEqual(['Google Antigravity', 'Add manually'])
    await search.fill('no-such-cli')
    await page.getByText('No matches. You can add an Agent manually.').waitFor()
    await expectCatalogMenuFits(menu)
    await page.getByRole('button', { name: 'Clear search', exact: true }).click()
    await menu.getByText(verifiedHeading, { exact: true }).waitFor()
    const items = await menu.locator('[data-acp-catalog-name]').allTextContents()
    expect(items.slice(0, testedNames.length)).toEqual(testedNames)
    const icons = await menu
      .locator('[data-acp-agent-icon]')
      .evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-acp-agent-icon')))
    expect(icons.slice(0, testedNames.length)).toEqual([
      'devin',
      'codebuddy-code',
      'codex-acp',
      'claude-acp',
      'antigravity-acp',
      'opencode',
    ])
    expect(icons).toHaveLength(items.length)
    // Exercise the browser decoder and Host CSP for the bundled SVG and PNG marks.
    for (const id of ['kimchi', 'minimax-code']) {
      if (icons.includes(id))
        expect(await menu.locator(`[data-acp-agent-icon="${id}"]`).getAttribute('src')).toMatch(
          /^data:image\/png;base64,/,
        )
    }
    await menu.locator('img[data-acp-agent-icon]').evaluateAll(async (nodes) => {
      await Promise.all(nodes.map((node) => (node as HTMLImageElement).decode()))
    })
    const menuText = await menu.innerText()
    expect(menuText.indexOf('OpenCode')).toBeGreaterThan(menuText.indexOf(verifiedHeading))
    expect(menuText.indexOf('OpenCode')).toBeLessThan(menuText.indexOf('Catalog entries · Unverified ·'))
    expect(menuText.indexOf('Qwen Code')).toBeGreaterThan(menuText.indexOf('Catalog entries · Unverified ·'))
    await menu.getByRole('menuitem', { name: 'Google Antigravity', exact: true }).waitFor()
    expect(items.some((text) => /^Kimi(?: CLI| Code)?(?:$| \(Legacy\))/.test(text))).toBe(false)
    const evidence = join(root, '.local/rc1-catalog-menu')
    mkdirSync(evidence, { recursive: true })
    mkdirSync(join(root, '.local/registry-ui'), { recursive: true })
    // A clipped CSS anchor hides the native portal even if its footer still holds focus.
    await menu.getByRole('menuitem').last().focus()
    const trigger = required(await addButton.boundingBox(), 'open catalog trigger')
    await page.screenshot({
      path: join(evidence, 'catalog-verified.png'),
      animations: 'disabled',
    })
    await page.setViewportSize({ width: 1680, height: Math.floor(trigger.y) - 1 })
    await menu.waitFor({ state: 'detached' })
    expect(await addButton.getAttribute('aria-expanded')).toBe('false')
    expect(await addButton.evaluate((node) => node === document.activeElement)).toBe(true)
    expect(await detail.getByText('AI approval off', { exact: true }).count()).toBe(1)
    await page.keyboard.press('Tab')
    expect(
      await detail
        .getByRole('button', { name: 'Find commands', exact: true })
        .evaluate((node) => node === document.activeElement),
    ).toBe(true)
    await page.keyboard.press('Shift+Tab')
    expect(await addButton.evaluate((node) => node === document.activeElement)).toBe(true)
    expect(await detail.getByRole('textbox').count()).toBe(0)
    for (const viewport of [
      { width: 1680, height: 1000 },
      { width: 900, height: 600 },
      { width: 390, height: 500 },
    ]) {
      await resizePlugins(page, viewport)
      await addButton.click()
      await expectCatalogMenuFits(menu)
      const rowsViewport = menu.locator(':scope > [role="presentation"]').first()
      expect(
        await rowsViewport.evaluate((element) => element.scrollHeight > element.clientHeight),
        `catalog rows should scroll within ${viewport.width}x${viewport.height}`,
      ).toBe(true)
      // Every entry stays in the native scrollport; its pinned footer remains
      // reachable even when the viewport clamp places the card over its anchor.
      await menu.getByRole('menuitem').first().focus()
      await page.keyboard.press('End')
      expect(
        await menu
          .getByRole('menuitem')
          .last()
          .evaluate((node) => node === document.activeElement),
      ).toBe(true)
      await expectCatalogMenuFits(menu)
      await page.screenshot({
        path: join(evidence, `menu-${viewport.width}x${viewport.height}.png`),
        animations: 'disabled',
      })
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'hidden' })
      expect(await addButton.evaluate((node) => node === document.activeElement)).toBe(true)
    }
    // Deliver a real scroll and click in one task so the panel's scroll event is still queued on open.
    const opening = await addButton.evaluate((button: HTMLButtonElement) => {
      button.scrollIntoView({ block: 'start', behavior: 'instant' })
      const before = button.getBoundingClientRect().top
      button.scrollIntoView({ block: 'center', behavior: 'instant' })
      const atClick = button.getBoundingClientRect().top
      button.click()
      return { before, atClick }
    })
    expect(opening.atClick).not.toBe(opening.before)
    await expectCatalogMenuFits(menu)
    // Moving the anchor again after the menu opened must dismiss it and restore focus.
    await addButton.evaluate((button) => button.scrollIntoView({ block: 'start', behavior: 'instant' }))
    await menu.waitFor({ state: 'detached' })
    const afterScroll = required(await addButton.boundingBox(), 'catalog trigger after panel scroll')
    expect(afterScroll.y).not.toBe(opening.atClick)
    expect(afterScroll.y).toBeGreaterThanOrEqual(0)
    expect(afterScroll.y + afterScroll.height).toBeLessThanOrEqual(500)
    expect(await addButton.evaluate((button) => button === document.activeElement)).toBe(true)
    await addButton.click()
    await expectCatalogMenuFits(menu)
    await page.screenshot({ path: join(evidence, 'menu-after-scroll.png'), animations: 'disabled' })
    await page.keyboard.press('Escape')
    // Escape closes the foreground catalog menu; return to the Plugins inventory.
    await menu.waitFor({ state: 'hidden' })
    await detail.waitFor({ state: 'visible' })
    await resizePlugins(page, { width: 1680, height: 1000 })
    await leavePluginDetail(detail)
    detail = await openAcpPluginDetail(page)
    const select = async (name: string | RegExp) => {
      await detail.getByRole('button', { name: 'Add Agent', exact: true }).click()
      await page.getByRole('menuitem', { name }).click()
    }
    await addButton.click()
    expect(await search.inputValue()).toBe('')
    await search.fill('claude-agent-acp')
    await search.press('Enter')
    await detail.getByLabel('Display name', { exact: true }).waitFor()
    expect(await addButton.count()).toBe(0)
    await detail.getByRole('button', { name: 'Connection settings', exact: true }).click()
    expect(await detail.getByLabel('Executable', { exact: true }).inputValue()).toBe('claude-agent-acp')
    const guide = detail.getByRole('link', { name: 'View installation guide', exact: true })
    expect(await guide.getAttribute('href')).toBe('https://github.com/agentclientprotocol/claude-agent-acp')
    expect(await detail.innerText()).not.toContain('claude-agent-acp-darwin-')
    await resizePlugins(page, { width: 390, height: 844 })
    await guide.scrollIntoViewIfNeeded()
    await page.screenshot({ path: join(root, '.local/registry-ui/claude-binary-390-en.png'), animations: 'disabled' })
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await resizePlugins(page, { width: 1680, height: 1000 })
    await select(/^Google Antigravity$/)
    const agyGuideUrl = 'https://antigravity.google/docs/cli/acp'
    expect(await guide.getAttribute('href')).toBe(agyGuideUrl)
    expect(await guide.getAttribute('target')).toBe('_blank')
    expect(await guide.getAttribute('rel')).toBe('noopener noreferrer')
    // Exercise native link activation without contacting the vendor during UI regression.
    await page.context().route(agyGuideUrl, (route) => route.fulfill({ contentType: 'text/plain', body: 'guide' }))
    const popupReady = page.context().waitForEvent('page')
    await guide.click()
    const popup = await popupReady
    await popup.waitForURL(agyGuideUrl)
    await popup.close()
    await page.context().unroute(agyGuideUrl)
    await detail.getByRole('button', { name: 'Connection settings', exact: true }).click()
    const agyCommand = detail.getByLabel('Executable', { exact: true })
    expect(await agyCommand.inputValue()).toBe('agy')
    expect(await detail.getByLabel('Arguments', { exact: true }).inputValue()).toBe('acp')
    await detail.getByText(/If sign-in is required.*\s+agy login --status\s+agy login/).waitFor()
    await agyCommand.fill('/opt/Agent Tools/agy')
    await detail
      .getByText(
        "If sign-in is required, run this in a terminal on the machine running the Agent: '/opt/Agent Tools/agy' login --status '/opt/Agent Tools/agy' login",
        { exact: true },
      )
      .waitFor()
    await agyCommand.fill('agy_acp_server.par')
    expect(await detail.getByText(/login --status/).count()).toBe(0)
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await select(/^Codex\s+\S/)
    expect(await detail.getByLabel('Environment', { exact: true }).count()).toBe(0)
    expect(await detail.getByLabel('Login hint', { exact: true }).count()).toBe(0)
    await detail.getByRole('button', { name: 'Connection settings', exact: true }).click()
    await detail.getByText(/If sign-in is required.*codex login/).waitFor()
    await page.screenshot({ path: join(root, '.local/registry-ui/login-guidance-en.png'), fullPage: true })
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await select(/^Minion Code\s+\S/)
    await detail.getByText(/^Install: uv tool install minion-code@/).waitFor()
    expect(await guide.count()).toBe(0)
    expect(await detail.getByLabel('Arguments', { exact: true }).inputValue()).toBe('acp')
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await select(/^VT Code\s+\S/)
    expect(await detail.getByLabel('Executable', { exact: true }).inputValue()).toBe('')
    // Save stays usable and names the missing command instead of being silently disabled.
    await detail.getByRole('button', { name: 'Save', exact: true }).click()
    await detail.getByText('Executable must not be empty.', { exact: true }).waitFor()
    expect(await detail.getByLabel('Environment', { exact: true }).count()).toBe(0)
    const command = detail.getByLabel('Executable', { exact: true })
    expect(await command.evaluate((field) => field === document.activeElement)).toBe(true)
    expect(await command.getAttribute('aria-describedby')).toBe(
      await detail.getByText('Executable must not be empty.', { exact: true }).getAttribute('id'),
    )
    await detail.getByRole('button', { name: 'Environment variables (2)', exact: true }).waitFor()
    await detail.getByRole('button', { name: /^Environment variables(?: \(\d+\))?$/ }).click()
    expect(await detail.getByText('DSH plugin tools', { exact: true }).count()).toBe(0)
    expect(await detail.getByLabel('Environment', { exact: true }).inputValue()).toBe(
      'VT_ACP_ENABLED=1\nVT_ACP_ZED_ENABLED=1',
    )
    await detail.getByText(/Install the executable for the machine running the Agent/).waitFor()
    mkdirSync(join(root, '.local/registry-ui'), { recursive: true })
    await page.screenshot({ path: join(root, '.local/registry-ui/manual-en.png'), fullPage: true })
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await select(/^fast-agent\s+\S/i)
    expect(await detail.getByLabel('Arguments', { exact: true }).inputValue()).toBe('-x')
    await detail.getByRole('button', { name: /^Environment variables(?: \(\d+\))?$/ }).click()
    expect(await detail.getByLabel('Environment', { exact: true }).inputValue()).toBe('FAST_AGENT_MODEL=codexplan')
    await detail.getByLabel('ID', { exact: true }).fill('my-fast')
    await detail
      .getByLabel('Environment', { exact: true })
      .fill(
        `HOME=${host.workspaceCwd}\nFAST_AGENT_MODEL=my-choice\nMOCK_SCENARIO=regression\nMOCK_MODEL_THOUGHT_LEVELS={"mock-model-a":["high","medium","low"]}`,
      )
    await resizePlugins(page, { width: 390, height: 844 })
    await detail.getByText('Default reasoning effort', { exact: true }).click()
    await detail.getByLabel('Default effort ID for this Agent').fill('medium')
    await detail.getByRole('button', { name: 'Set effort for a model' }).click()
    const modelId = detail.getByLabel('Model ID (rule 1)', { exact: true })
    const effortId = detail.getByLabel('Effort ID (rule 1)', { exact: true })
    await modelId.fill('mock-model-b')
    await detail.getByText('Default reasoning effort', { exact: true }).click()
    await detail.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(() => effortId.evaluate((node) => node === node.ownerDocument.activeElement)).toBe(true)
    await effortId.fill('low')
    expect(await effortId.evaluate((node) => node.getBoundingClientRect().right)).toBeLessThanOrEqual(390)
    if (process.env.DSH_E2E_EVIDENCE_DIR) {
      mkdirSync(process.env.DSH_E2E_EVIDENCE_DIR, { recursive: true })
      await page.screenshot({
        path: join(process.env.DSH_E2E_EVIDENCE_DIR, 'reasoning-defaults-390.png'),
        animations: 'disabled',
      })
    }
    await resizePlugins(page, { width: 1680, height: 1000 })
    await detail.getByLabel('Executable', { exact: true }).fill(process.execPath)
    await detail.getByLabel('Arguments', { exact: true }).fill(join(root, 'test/mock-agent/mock-agent.ts'))
    await detail.getByRole('button', { name: 'Save', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: 'Saved' }).waitFor()
    await detail
      .locator('[data-dsh-acp-agent="my-fast"]')
      .getByText('Connection check passed', { exact: true })
      .waitFor()
    expect(checkedAgents()).toEqual(['my-fast'])
    const savedAgent = (id: string) =>
      (
        host.ctx.settings.describe().find((row) => row.ns === 'dsh-acp-adapter')?.value as {
          agents: Record<string, AcpAgentConfig>
        }
      ).agents[id]
    const saved = savedAgent('my-fast')
    expect(saved.runtime).toBeUndefined()
    expect(saved.catalogId).toBe('fast-agent')
    expect(saved.env.FAST_AGENT_MODEL).toBe('my-choice')
    expect(saved.defaultReasoningEffort).toBe('medium')
    expect(saved.modelDefaultReasoningEfforts).toEqual({ 'mock-model-b': 'low' })
    await manageAgent(detail, 'Edit')
    await detail.getByText('Default reasoning effort', { exact: true }).click()
    const model = detail.getByRole('combobox', { name: 'Model (rule 1)', exact: true })
    const level = detail.getByRole('combobox', { name: 'Reasoning effort (rule 1)', exact: true })
    await model.waitFor()
    expect(await model.inputValue()).toBe('mock-model-b')
    expect(await level.inputValue()).toBe('low')
    expect(await level.getByRole('option').allTextContents()).toEqual(['Choose an effort', 'High', 'Medium', 'Low'])
    await detail.getByRole('button', { name: 'Connection settings', exact: true }).click()
    for (const [locale, theme, width] of [
      ['en', 'light', 1440],
      ['zh', 'dark', 390],
    ] as const) {
      await host.ctx.settings.replace('locale', { preference: locale })
      await host.ctx.settings.replace('ui-theme', { preference: theme })
      await resizePlugins(page, { width, height: width === 390 ? 844 : 940 })
      await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe(theme)
      const select = detail.getByRole('combobox', {
        name: locale === 'en' ? 'Default for this Agent' : '通用档位',
        exact: true,
      })
      await select.waitFor()
      await select.evaluate((el) => el.closest('details')!.scrollIntoView({ block: 'center' }))
      expect(await select.inputValue()).toBe('medium')
      expect(await select.evaluate((el) => el.getBoundingClientRect().right <= innerWidth)).toBe(true)
      if (process.env.DSH_E2E_EVIDENCE_DIR)
        await page.screenshot({
          path: join(process.env.DSH_E2E_EVIDENCE_DIR, `efforts-${locale}-${theme}.png`),
          animations: 'disabled',
        })
    }
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await host.ctx.settings.replace('ui-theme', { preference: 'light' })
    await resizePlugins(page, { width: 1680, height: 1000 })
    await model.selectOption({ label: 'Mock Model A' })
    await level.selectOption({ label: 'High' })
    await detail.getByRole('button', { name: 'Set effort for a model' }).click()
    const second = detail.getByRole('combobox', { name: 'Model (rule 2)', exact: true })
    await expect.poll(() => second.evaluate((el) => el === document.activeElement)).toBe(true)
    expect(await second.getByRole('option').allTextContents()).not.toContain('Mock Model A')
    await detail.getByRole('button', { name: 'Remove effort rule 2' }).click()
    await detail.getByRole('button', { name: 'Enter IDs manually' }).click()
    expect(await modelId.inputValue()).toBe('mock-model-a')
    expect(await effortId.inputValue()).toBe('high')
    await detail.getByRole('button', { name: 'Choose from list' }).click()
    await detail.getByRole('button', { name: 'Reset defaults' }).click()
    expect(await model.count()).toBe(0)
    expect(await detail.getByRole('combobox', { name: 'Default for this Agent' }).inputValue()).toBe('')
    await detail.getByRole('button', { name: 'Connection settings', exact: true }).click()
    expect(await detail.getByLabel('Environment', { exact: true }).count()).toBe(0)
    await detail.getByRole('button', { name: /^Environment variables(?: \(\d+\))?$/ }).click()
    // Catalog defaults are editable on creation. Saved values stay on the Host.
    await detail.getByText('FAST_AGENT_MODEL', { exact: true }).waitFor()
    expect(await detail.getByLabel('Environment', { exact: true }).inputValue()).toBe('')
    expect((await page.content()).includes('my-choice')).toBe(false)
    expect(await detail.getByLabel('Arguments', { exact: true }).inputValue()).toBe(
      join(root, 'test/mock-agent/mock-agent.ts'),
    )
    await detail.getByRole('button', { name: 'Cancel', exact: true }).click()
    await leavePluginDetail(detail)
    const settings = await openNativeSettings(page)
    await settings.getByRole('button', { name: 'General', exact: true }).click()
    await settings.getByRole('button', { name: 'English', exact: true }).click()
    await page.getByRole('menuitem', { name: '中文', exact: true }).click()
    await page.getByRole('button', { name: '关闭', exact: true }).click()
    detail = await openAcpPluginDetail(page, 'zh')
    await checkPluginGuide(detail, 'zh')
    expect(await detail.getByText('在运行 Agent 的主机上安装 CLI，按需登录。', { exact: true }).count()).toBe(0)
    await detail.getByRole('button', { name: '添加 Agent', exact: true }).click()
    const chineseVerifiedHeading = `已验证适配 · ${testedNames.length}`
    await page.getByRole('menu').getByText(chineseVerifiedHeading, { exact: true }).waitFor()
    const chineseMenuText = await page.getByRole('menu').innerText()
    expect(chineseMenuText.indexOf('OpenCode')).toBeGreaterThan(chineseMenuText.indexOf(chineseVerifiedHeading))
    expect(chineseMenuText.indexOf('OpenCode')).toBeLessThan(chineseMenuText.indexOf('目录收录 · 未验证 ·'))
    expect(chineseMenuText.indexOf('Qwen Code')).toBeGreaterThan(chineseMenuText.indexOf('目录收录 · 未验证 ·'))
    await page
      .getByRole('menu')
      .getByText(/^目录收录 · 未验证 ·/)
      .waitFor()
    await page.getByRole('menuitem', { name: 'Google Antigravity', exact: true }).click()
    expect(await detail.getByRole('link', { name: '查看安装指南', exact: true }).getAttribute('href')).toBe(agyGuideUrl)
    await resizePlugins(page, { width: 390, height: 844 })
    await detail.getByRole('button', { name: '连接设置', exact: true }).click()
    const login = detail.getByText(/如需登录.*\s+agy login --status\s+agy login/)
    await login.scrollIntoViewIfNeeded()
    const bounds = required(await login.boundingBox(), 'Chinese CLI sign-in hint')
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
    await page.screenshot({ path: join(root, '.local/registry-ui/antigravity-390-zh.png'), animations: 'disabled' })
    const cacheKey = 'baf3119c'.repeat(8)
    const longCommand = join(host.workspaceCwd, cacheKey, 'agy')
    await detail.getByLabel('可执行命令', { exact: true }).fill(longCommand)
    const longLogin = detail.getByText(/如需登录/).filter({ hasText: cacheKey })
    expect(await longLogin.textContent()).toContain('login --status')
    expect(await longLogin.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    await detail.getByRole('button', { name: '保存', exact: true }).click()
    const launchError = detail.getByRole('alert').filter({ hasText: cacheKey })
    await launchError.waitFor()
    await manageAgent(detail.locator('[data-dsh-acp-agent]').filter({ hasText: cacheKey }), '编辑')
    expect(await detail.getByLabel('可执行命令', { exact: true }).inputValue()).toBe(longCommand)
    await detail.getByRole('button', { name: '取消', exact: true }).click()
    expect(await launchError.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
    await resizePlugins(page, { width: 1680, height: 1000 })
    await detail.getByRole('button', { name: '添加 Agent', exact: true }).click()
    await page.getByRole('menuitem', { name: /^VT Code\s+\S/ }).click()
    await detail.getByText(/请在运行 Agent 的主机安装对应平台的程序/).waitFor()
    expect(await detail.getByLabel('登录指引', { exact: true }).count()).toBe(0)
    expect(await detail.getByLabel('环境变量', { exact: true }).count()).toBe(0)
    await detail.getByRole('button', { name: /^环境变量(?:（\d+）)?$/ }).click()
    expect(await detail.getByText('DSH 插件工具', { exact: true }).count()).toBe(0)
    expect(await detail.getByLabel('环境变量', { exact: true }).inputValue()).toContain('VT_ACP_ENABLED=1')
    await page.screenshot({ path: join(root, '.local/registry-ui/manual-zh.png'), fullPage: true })
    await detail.getByRole('button', { name: '取消', exact: true }).click()
    const authFile = join(host.workspaceCwd, 'manual-login-state')
    writeFileSync(authFile, 'signed-out')
    await detail.getByRole('button', { name: '添加 Agent', exact: true }).click()
    await page.getByRole('menuitem', { name: '手动添加', exact: true }).click()
    await detail.getByLabel('ID', { exact: true }).fill('manual-agent')
    await detail.getByLabel('显示名称', { exact: true }).fill('Manual Agent')
    await detail.getByLabel('可执行命令', { exact: true }).fill(process.execPath)
    await detail.getByLabel('启动参数', { exact: true }).fill(join(root, 'test/mock-agent/probe-refresh-agent.ts'))
    await detail.getByRole('button', { name: '环境变量', exact: true }).click()
    await detail
      .getByLabel('环境变量', { exact: true })
      .fill(
        `HOME=${host.workspaceCwd}\nMOCK_PROBE_AUTH_FILE=${authFile}\nMOCK_PROBE_LOG_FILE=${join(host.workspaceCwd, 'manual-probe.jsonl')}`,
      )
    await detail.getByRole('button', { name: '保存', exact: true }).click()
    const manual = detail.locator('[data-dsh-acp-agent="manual-agent"]')
    await manual.getByText('上次检查未通过', { exact: true }).waitFor()
    await manual.getByRole('alert').filter({ hasText: 'Agent 尚未登录' }).waitFor()
    expect(checkedAgents()).toEqual(['my-fast', 'antigravity-acp', 'manual-agent'])
    writeFileSync(authFile, 'authenticated')
    await manual.getByRole('button', { name: '重新检查', exact: true }).click()
    const ready = manual.getByText('连接检查通过', { exact: true })
    await ready.waitFor()
    const centers = await Promise.all(
      [
        ready,
        manual.getByRole('button', { name: '重新检查', exact: true }),
        manual.getByRole('button', { name: '编辑', exact: true }),
      ].map((control) =>
        control.evaluate((element) => {
          const rect = element.getBoundingClientRect()
          return rect.top + rect.height / 2
        }),
      ),
    )
    expect(Math.max(...centers) - Math.min(...centers)).toBeLessThan(2)
    expect(checkedAgents()).toEqual(['my-fast', 'antigravity-acp', 'manual-agent', 'manual-agent'])
    const signedOut = join(host.workspaceCwd, 'replacement-login-state')
    writeFileSync(signedOut, 'signed-out')
    await manageAgent(manual, '编辑')
    await detail.getByRole('button', { name: /^环境变量(?:（\d+）)?$/ }).click()
    const env = detail.getByLabel('环境变量', { exact: true })
    await manual.getByText('MOCK_PROBE_AUTH_FILE', { exact: true }).waitFor()
    expect(await env.inputValue()).toBe('')
    expect((await page.content()).includes('manual-login-state')).toBe(false)
    await env.fill(`MOCK_PROBE_AUTH_FILE=${signedOut}`)
    await detail.getByRole('button', { name: '保存', exact: true }).click()
    await manual.getByText('上次检查未通过', { exact: true }).waitFor()
    expect(await ready.count()).toBe(0)
    expect(savedAgent('manual-agent').env).toEqual({
      HOME: host.workspaceCwd,
      MOCK_PROBE_AUTH_FILE: signedOut,
      MOCK_PROBE_LOG_FILE: join(host.workspaceCwd, 'manual-probe.jsonl'),
    })
    expect(checkedAgents()).toEqual(['my-fast', 'antigravity-acp', 'manual-agent', 'manual-agent', 'manual-agent'])
    await leavePluginDetail(detail, 'zh')
    const currentSettings = await openNativeSettings(page, 'zh')
    await currentSettings.getByRole('button', { name: '通用设置', exact: true }).click()
    await currentSettings.getByRole('button', { name: '中文', exact: true }).click()
    await page.getByRole('menuitem', { name: 'English', exact: true }).click()
    await page
      .getByRole('dialog', { name: 'Settings', exact: true })
      .getByRole('button', { name: 'Close', exact: true })
      .click()
    // Reload in English with the generic profile as the native default model.
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-my-fast', model: 'mock-model-a' })
    const chat = page
    await chat.reload()
    const settled = host.whenTurnSettled(30_000)
    await writeComposerDraft(chat, chat.locator('[data-composer-input]').first(), 'E2E_MESSAGE')
    await chat.getByRole('button', { name: 'Send message', exact: true }).click()
    const id = await settled
    expect(
      required(
        required(host.ctx.sessions.get(id))
          .snapshotEvents()
          .findLast((event) => event.type === 'turn/end'),
      ).data.reason.kind,
    ).toBe('completed')
    detail = await openAcpPluginDetail(page)
    await checkPluginGuide(detail, 'en')
    expect(
      await detail.getByText('Install the CLI where the Agent runs and sign in if required.', { exact: true }).count(),
    ).toBe(0)
    const profile = page.locator('[data-dsh-acp-agent="my-fast"]')
    await manageAgent(profile, 'Delete')
    await profile
      .getByText(/^Delete Agent ".+"\? It will be removed from the model menu\. Chat history is kept\.$/)
      .waitFor()
    expect(
      await profile
        .getByRole('button', { name: 'Cancel', exact: true })
        .evaluate((button) => button === button.ownerDocument.activeElement),
    ).toBe(true)
    await page.keyboard.press('Escape')
    expect(
      await profile
        .getByRole('button', { name: /^Manage / })
        .evaluate((button) => button === button.ownerDocument.activeElement),
    ).toBe(true)
    await page.keyboard.press('Enter')
    await page.getByRole('menuitem', { name: 'Delete', exact: true }).press('Enter')
    await profile.getByRole('button', { name: 'Confirm deletion', exact: true }).click()
    await page.getByRole('alert').filter({ hasText: 'Deleted' }).waitFor()
    await leavePluginDetail(detail)
    await page.getByRole('alert').filter({ hasText: 'Deleted' }).waitFor()
    expect(errors).toEqual([])
  } finally {
    await browser?.close()
    await host.close()
  }
})
