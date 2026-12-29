import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { required } from './required.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

/** Real Loader, slots and native model selector. ACP and account data are controlled fixtures. */
it('tracks model-specific speed through selection, acknowledgement, reload, reset and withdrawal', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  let restore: (() => void) | undefined
  const evidence = process.env.DSH_E2E_EVIDENCE_DIR ?? join(root, '.local/composer-options')
  mkdirSync(evidence, { recursive: true })
  try {
    const peer = join(root, 'test/mock-agent/mock-agent.ts')
    const wrapper = join(host.workspaceCwd, 'devin')
    const direct = process.platform !== 'win32'
    if (direct)
      writeFileSync(wrapper, '#!/usr/bin/env node\nimport(' + JSON.stringify(pathToFileURL(peer).href) + ')\n', {
        mode: 0o755,
      })
    const reply = join(host.workspaceCwd, 'speed-response')
    const provider = 'acp-devin'
    const luna = 'gpt-5-6-luna-medium'
    const flash = 'deepseek-v4-flash-high'
    writeFileSync(reply, 'confirm')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        devin: {
          command: direct ? wrapper : process.execPath,
          args: direct ? ['acp'] : [peer],
          name: 'Devin',
          runtime: 'devin',
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'devin',
            MOCK_NATIVE_COMMANDS: '1',
            MOCK_SPEED_RESPONSE: reply,
            MOCK_MODEL_OPTIONS: JSON.stringify([
              { value: 'swe-2-high', name: 'SWE-2 High' },
              { value: luna, name: 'GPT-5.6 Luna Medium' },
              { value: flash, name: 'DeepSeek V4 Flash' },
            ]),
            MOCK_MODEL_THOUGHT_LEVELS: JSON.stringify({
              'swe-2-high': ['high'],
              [luna]: ['medium', 'high'],
              [flash]: ['high'],
            }),
          },
        },
      },
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === provider)).toBe(true))
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    const proto: AcpRemoteService = Object.getPrototypeOf(service)
    const account = vi.spyOn(proto, 'accountUsage').mockImplementation(async () => ({
      provider: 'devin',
      status: 'ready',
      plan: 'Pro',
      credits: null,
      checkedAt: Date.now(),
      windows: [
        { key: 'primary', minutes: 1440, remainingPercent: 100, resetsAt: null },
        { key: 'secondary', minutes: 10080, remainingPercent: 45, resetsAt: null },
      ],
    }))
    restore = () => account.mockRestore()
    await service.health({ agentId: 'devin', recheck: true })
    expect((await host.ctx.llm.listModels(provider)).map((item) => item.id)).toContain(luna)
    await host.ctx.agentDefaultModel.saveSelection({ provider, model: luna })
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    const capture = async (name: string) => {
      await page.mouse.move(0, 0)
      const box = required(await card.boundingBox())
      const screen = required(page.viewportSize())
      const x = Math.max(0, Math.floor(box.x) - 12)
      const y = Math.max(0, Math.floor(box.y) - (/menu|speed|withdrawn/.test(name) ? 415 : 12))
      const clip =
        screen.width > 720
          ? { x, y, width: Math.min(screen.width - x, Math.ceil(box.width) + 24), height: screen.height - y }
          : undefined
      await page.screenshot({ path: join(evidence, name + '.png'), animations: 'disabled', ...(clip ? { clip } : {}) })
    }
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const main = page.locator('[data-conversation-session]:visible').first()
    const sessionId = SessionId(required(await main.getAttribute('data-conversation-session')))
    const card = main.locator('[data-composer-card]').first()
    const trigger = card.locator('[data-acp-agent-menu-trigger]')
    const speed = page.getByRole('menuitem', { name: /^Speed/ })
    const choice = (name: string) => page.getByRole('menuitem', { name, exact: true })
    const expectLabel = async (text: string) => {
      await expect.poll(() => trigger.textContent()).toBe(text)
      await expect.poll(() => trigger.isEnabled()).toBe(true)
    }
    const setSpeed = async (value: string) => {
      await trigger.click()
      await speed.click()
      await choice(value).click()
      await expect.poll(() => trigger.getAttribute('aria-expanded')).toBe('false')
    }
    const send = async (marker: string) => {
      await writeComposerDraft(page, card.locator('[data-composer-input]'), marker)
      const done = host.whenTurnSettled()
      await main.getByRole('button', { name: 'Send message', exact: true }).click()
      expect(await done).toBe(sessionId)
    }
    const readSpeed = async () =>
      (await service.agentSessionSnapshot(sessionId)).configOptions?.find((o) => o.id === 'speed')?.currentValue
    await expectLabel('Code · Standard')
    const chevron = '[data-icon*="chevron-down-outline"]'
    await trigger.locator(chevron).waitFor()
    const model = card.locator('[data-slot="conversation.input.model"] button').first()
    const expectSameRow = async () => {
      await expect
        .poll(async () => {
          const controls = required(await trigger.boundingBox())
          const picker = required(await model.boundingBox())
          return Math.abs(controls.y + controls.height / 2 - picker.y - picker.height / 2)
        })
        .toBeLessThan(2)
    }
    const expectVisibleSpeed = async (value: string) => {
      const summary = trigger.locator('[data-acp-option-summary="config:speed"]')
      await summary.waitFor({ state: 'visible' })
      expect(await summary.innerText()).toContain(value)
      expect(await summary.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
      expect(await trigger.evaluate((el) => el.scrollHeight - el.clientHeight)).toBeLessThanOrEqual(1)
      await expectSameRow()
    }
    const mark = '[data-acp-agent-icon="devin"]'
    const sliders = trigger.locator('[data-icon*="sliders-two-outline"]')
    await model.locator(mark).waitFor()
    await sliders.waitFor()
    await expect.poll(() => model.textContent()).toMatch(/GPT-5\.6 Luna Medium\s*· Effort\s*Medium/)
    await model.click()
    await page.getByRole('menuitem', { name: /^Model\s*GPT-5\.6 Luna Medium$/ }).waitFor()
    await page.getByRole('menuitem', { name: /^Effort\s*Medium$/ }).waitFor()
    await page.keyboard.press('Escape')
    expect(await trigger.locator(mark).isVisible()).toBe(false)
    await trigger.click()
    await page.getByRole('menuitem', { name: /^Smart/ }).click()
    await expectLabel('Smart · Standard')
    // Keep the pointer off the parent menu during keyboard navigation.
    // Hovering Smart again collapses the native Speed submenu.
    await page.mouse.move(0, 0)
    await trigger.focus()
    await page.keyboard.press('Enter')
    await speed.focus()
    await page.keyboard.press('ArrowRight')
    const focused = page.locator(':focus')
    await expect.poll(() => choice('Standard').and(focused).count()).toBe(1)
    expect(await choice('Ultrafast').count()).toBe(0)
    await page.keyboard.press('ArrowDown')
    await expect.poll(() => choice('Fast').and(focused).count()).toBe(1)
    await page.keyboard.press('Enter')
    await expectLabel('Smart · Fast')
    await expect.poll(() => trigger.evaluate((el) => el === document.activeElement)).toBe(true)
    await host.ctx.sessionController.selectModel({ sessionId, provider, model: flash })
    await expectLabel('Smart')
    await expect.poll(() => model.textContent()).toMatch(/DeepSeek V4 Flash\s*High/)
    // A model without a secondary control must not bring back a hidden label and wrap the send button.
    const desktop = required(page.viewportSize())
    await page.setViewportSize({ width: 320, height: 844 })
    await trigger.locator(mark).waitFor()
    expect(await sliders.isVisible()).toBe(false)
    expect(await model.locator(mark).isVisible()).toBe(false)
    if (direct) await card.locator('[data-dsh-acp-quota] progress').waitFor()
    await expectSameRow()
    await capture('composer-320')
    await page.setViewportSize(desktop)
    await model.locator(mark).waitFor()
    await sliders.waitFor()
    expect(await trigger.locator(mark).isVisible()).toBe(false)
    await trigger.click()
    expect(await speed.count()).toBe(0)
    await page.keyboard.press('Escape')
    await host.ctx.sessionController.selectModel({ sessionId, provider, model: luna })
    await expectLabel('Smart · Standard')
    await send('E2E_SPEED_INITIAL')
    await page.getByText('Selected speed standard', { exact: true }).first().waitFor()
    await expectLabel('Smart · Standard')
    if (direct) await card.locator('[data-dsh-acp-quota]').waitFor()
    expect(await card.locator('[data-slot="conversation.input.permission"] button').count()).toBe(0)
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await expect.poll(() => model.textContent()).toMatch(/GPT-5\.6 Luna Medium\s*· 推理等级\s*Medium/)
    await trigger.click()
    await page.getByRole('menuitem', { name: 'Agent 命令', exact: true }).waitFor()
    await capture('composer-menu-zh')
    await speed.click()
    await choice('Fast').waitFor()
    await capture('composer-speed-zh')
    await choice('Fast').click()
    await expectLabel('Smart · Fast')
    expect(await readSpeed()).toBe('fast')
    await capture('composer-fast-zh')
    await page.reload()
    await expectLabel('Smart · Fast')
    await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
    await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
    await host.ctx.settings.update('dsh-acp-adapter', { expandAgentSettings: true })
    const expanded = card.locator('[data-acp-expanded-setting="config:speed"]')
    await expanded.waitFor()
    await trigger.locator(chevron).waitFor()
    await expanded.locator(chevron).waitFor()
    await expectLabel('Smart')
    expect(await expanded.textContent()).toBe('Fast')
    await capture('composer-expanded-zh-dark')
    await expanded.focus()
    await page.setViewportSize({ width: 390, height: 844 })
    await expanded.waitFor({ state: 'hidden' })
    await expectLabel('Smart · Fast')
    await expect.poll(() => trigger.evaluate((el) => el === document.activeElement)).toBe(true)
    await trigger.locator(mark).waitFor()
    expect(await sliders.isVisible()).toBe(false)
    expect(await model.locator(mark).isVisible()).toBe(false)
    expect(await trigger.getAttribute('aria-label')).toContain('Fast')
    await expectVisibleSpeed('Fast')
    await capture('composer-390-zh-dark')
    await trigger.click()
    await speed.waitFor()
    await capture('composer-menu-390-zh-dark')
    await speed.click()
    await choice('Standard').waitFor()
    const bounds = required(await choice('Standard').boundingBox())
    expect(bounds.x).toBeGreaterThanOrEqual(0)
    expect(bounds.x + bounds.width).toBeLessThanOrEqual(390)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    await setSpeed('Standard')
    await expectLabel('Smart · Standard')
    await expectVisibleSpeed('Standard')
    await capture('composer-standard-390-zh-dark')
    await setSpeed('Fast')
    await expectLabel('Smart · Fast')
    // Only the isolated mock changes mode. No message is sent in this mode.
    await trigger.click()
    await page.getByRole('menuitem', { name: /^Bypass Permissions/ }).click()
    await expectLabel('Bypass Permissions · Fast')
    expect(await trigger.locator(mark).count()).toBe(0)
    await trigger.locator('[data-icon*="warning-triangle-outline"]').waitFor()
    await expectVisibleSpeed('Fast')
    await capture('composer-warning-390-zh-dark')
    await trigger.click()
    await page.getByRole('menuitem', { name: /^Smart/ }).click()
    await expectLabel('Smart · Fast')
    await host.ctx.settings.update('dsh-acp-adapter', { expandAgentSettings: false })
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await page.setViewportSize({ width: 1440, height: 960 })
    await main.getByRole('button', { name: 'Send message', exact: true }).waitFor()
    for (const fault of ['reject', 'unconfirmed']) {
      writeFileSync(reply, fault)
      await setSpeed('Standard')
      const failed = page.getByRole('alert').getByText('Saving failed. Try again.', { exact: true })
      await failed.waitFor()
      await expectLabel('Smart · Fast')
      expect(await readSpeed()).toBe('fast')
      await failed.waitFor({ state: 'hidden' })
    }
    writeFileSync(reply, 'confirm')
    await send('E2E_SPEED_RESET')
    await expectLabel('Smart · Standard')
    expect(await readSpeed()).toBe('standard')
    await setSpeed('Fast')
    await expectLabel('Smart · Fast')
    await send('E2E_SPEED_WITHDRAW')
    await expectLabel('Smart')
    expect(await readSpeed()).toBeUndefined()
    await trigger.click()
    await page.getByRole('menuitem', { name: /^Smart/ }).waitFor()
    expect(await speed.count()).toBe(0)
    await capture('composer-withdrawn-en-dark')
    expect(errors).toEqual([])
  } finally {
    restore?.()
    try {
      await browser?.close()
    } finally {
      await host.close()
    }
  }
})
