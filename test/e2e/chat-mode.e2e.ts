import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { required } from './required.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

it.each([false, true])(
  'offers Agent controls in Chat mode and delivers a first turn (preselected=%s)',
  async (preselected) => {
    const host = await launchAdapterWorld({ sessionMode: 'ptc' })
    const { ctx } = host
    let browser: TestBrowser | undefined
    const evidence = process.env.DSH_E2E_EVIDENCE_DIR
    if (evidence) mkdirSync(evidence, { recursive: true })
    try {
      const log = join(host.workspaceCwd, 'mock.log')
      await ctx.settings.update('ui-agent-preset', { chatEnabled: true })
      await ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          codex: {
            name: 'Fixture Codex',
            command: process.execPath,
            args: [join(root, 'test/mock-agent/mock-agent.ts')],
            env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'codex', MOCK_LOG: log },
          },
        },
      })
      const provider = 'acp-codex'
      await expect.poll(() => ctx.llm.listProviders().some((p) => p.id === provider)).toBe(true)
      const service = ctx.get('dshAcp') as AcpRemoteService
      await service.health({ agentId: 'codex', recheck: true })
      await ctx.agentDefaultModel.saveSelection({ provider, model: 'mock-model-a' })
      browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
      const page = await newEnglishPage(browser)
      const errors: string[] = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(host.authenticatedUrl)
      await connectFreshWorkspace(page, host.workspaceCwd)
      const main = page.locator('[data-conversation-session]:visible').first()
      const trigger = main.locator('[data-acp-agent-menu-trigger]')
      const shot = async (name: string) => {
        if (evidence)
          await page.screenshot({
            path: join(evidence, (preselected ? 'retained' : 'fresh') + '-' + name + '.png'),
            animations: 'disabled',
          })
      }

      const notice = main.locator('[data-acp-chat-mode]')
      const choosePlan = async () => {
        await trigger.focus()
        await page.keyboard.press('Enter')
        await page.getByRole('menuitem', { name: /^Plan/ }).click()
        await expect.poll(() => trigger.innerText()).toMatch(/Plan/)
      }
      await trigger.waitFor()
      expect(await notice.count()).toBe(0)
      if (preselected) await choosePlan()
      await page.getByRole('button', { name: 'Agent Mode', exact: true }).click()
      await page.getByRole('menuitem', { name: /^Chat mode/ }).click()
      await page.getByRole('button', { name: 'Chat mode', exact: true }).waitFor()
      await page.getByRole('button', { name: /^Select model/ }).click()
      await page.getByRole('menuitem', { name: /^Model/ }).click()
      await page.getByRole('searchbox', { name: 'Search models…' }).fill('Mock Model A')
      const choice = page.getByRole('menuitemradio', { name: 'Mock Model A', exact: true })
      await choice.waitFor()
      await shot('models')
      await choice.click()
      await page.keyboard.press('Escape')
      await page.getByRole('button', { name: /^Select model, current Mock Model A/ }).waitFor()
      await notice.getByText(/Chat mode limits DSH tools only/).waitFor()
      await expect.poll(() => trigger.innerText()).toMatch(preselected ? /Plan/ : /Code/)
      await shot('composer')
      if (!preselected) await choosePlan()
      if (preselected) {
        await ctx.settings.replace('locale', { preference: 'zh' })
        await ctx.settings.replace('ui-theme', { preference: 'dark' })
        await page.setViewportSize({ width: 390, height: 844 })
        await notice.getByText(/聊天模式只限制 DSH 工具/).waitFor()
        await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
        expect(await notice.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true)
        await shot('narrow')
        await page.setViewportSize({ width: 1440, height: 960 })
        await ctx.settings.replace('locale', { preference: 'en' })
      }
      const settled = host.whenTurnSettled()
      await writeComposerDraft(page, main.locator('[data-composer-input]').first(), 'E2E_MESSAGE')
      await main.getByRole('button', { name: 'Send message', exact: true }).click()
      const sourceId = await settled
      await page.getByText('E2E_DONE mock-model-a', { exact: true }).waitFor()
      expect(ctx.agentPresets.presetForSession(required(ctx.sessions.get(sourceId)))).toBe('chat')
      const actual = await service.agentSessionSnapshot(sourceId)
      expect(actual.configOptions?.find((o) => o.id === 'mode')?.currentValue).toBe('plan')
      const logText = readFileSync(log, 'utf8')
      expect(logText.match(/regression prompt=/g)).toHaveLength(1)
      expect(logText).toMatch(
        /(?:set_config_option configId=mode value="plan"|set_mode modeId=plan)[\s\S]*regression prompt=/,
      )
      await expect.poll(() => trigger.innerText()).toMatch(/Plan/)
      await shot('result')
      expect(errors).toEqual([])
    } finally {
      try {
        await browser?.close()
      } finally {
        await host.close()
      }
    }
  },
)
