import { mkdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { it, expect } from 'vitest'
import { connectFreshWorkspaceZh } from '#host-support'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

async function withCodex(
  run: (context: {
    host: Awaited<ReturnType<typeof launchAdapterWorld>>
    page: Page
    log: string
    screenshot: (name: string) => Promise<void>
    send: (task: string) => Promise<void>
  }) => Promise<void>,
) {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const log = join(host.workspaceCwd, 'codex.log')
  const evidence = join(root, '.local/codex-feedback', process.env.DSH_E2E_ELECTRON ? 'electron' : 'web')
  mkdirSync(evidence, { recursive: true })
  try {
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        codex: {
          name: 'Codex',
          runtime: 'codex',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'codex',
            MOCK_AGENT_NAME: '@agentclientprotocol/codex-acp',
            MOCK_AGENT_VERSION: '2.18.0',
            MOCK_LOG: log,
          },
        },
      },
    })
    const provider = 'acp-codex'
    await expect.poll(() => host.ctx.llm.listProviders().some((entry) => entry.id === provider)).toBe(true)
    await host.ctx.agentDefaultModel.saveSelection({ provider, model: 'mock-model-a' })
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    page.setDefaultTimeout(12_000)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspaceZh(page, host.workspaceCwd)
    const screenshot = async (name: string) => {
      await page.screenshot({ path: join(evidence, name + '.png'), animations: 'disabled' })
    }
    const send = async (task: string) => {
      const input = page.locator('[data-composer-input][contenteditable="true"]').first()
      await input.click()
      await page.keyboard.insertText(task)
      await expect.poll(() => input.innerText()).toContain(task)
      await page.getByRole('button', { name: '发送消息', exact: true }).click()
    }
    try {
      await run({ host, page, log, screenshot, send })
    } catch (error) {
      await screenshot('failure').catch(() => {})
      throw error
    }
  } finally {
    await browser?.close()
    await host.close()
  }
}

it('returns a Codex choice, free answer and opt-in structured note through the native composer', async () => {
  await withCodex(async ({ host, page, log, screenshot, send }) => {
    const card = page.locator('div[data-question-key] > section')
    const radio = (name: string) => card.getByRole('radio', { name, exact: true })
    const type = () => card.getByPlaceholder('输入你的答案')
    const choices = [
      { plan: '预览版' },
      { plan: 'None of the above', plan_note: '先做本地验证' },
      { plan: '正式版', plan_note: '等回归通过再发布' },
    ]
    for (const [i, expected] of choices.entries()) {
      if (i === 2) await page.setViewportSize({ width: 390, height: 844 })
      const settled = host.whenTurnSettled(35_000)
      void settled.catch(() => {})
      await send(['请让我选择发布策略。', '我想自定义发布策略。', '我想为发布策略补充说明。'][i]!)
      const add = radio('选择并补充说明')
      await add.waitFor()
      expect(await card.getByText('1 / 1', { exact: true }).count()).toBe(1)
      expect(await card.getByText('None of the above', { exact: true }).count()).toBe(0)
      if (i === 0) await radio('预览版').click()
      if (i === 1) await type().fill('先做本地验证')
      if (i === 2) {
        await screenshot('question')
        await add.click()
        await card.locator('footer button').last().click()
        await add.waitFor({ state: 'hidden' })
        await radio('正式版').click()
        await card.locator('h2').filter({ hasText: '补充说明' }).waitFor()
        await type().fill('等回归通过再发布')
        await screenshot('note')
        expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      }
      if (i === 1) await type().press('Enter')
      else await card.locator('footer button').last().click()
      await settled
      await card.waitFor({ state: 'hidden' })
      await page.locator('[data-composer-input][contenteditable="true"]').waitFor()
      const answers = [...readFileSync(log, 'utf8').matchAll(/codex answer=(.+)/g)].map((m) => JSON.parse(m[1]!))
      expect(answers).toHaveLength(i + 1)
      expect(answers.at(-1)).toEqual({ action: 'accept', content: expected })
    }
  })
})
