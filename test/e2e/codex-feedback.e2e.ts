import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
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
            MOCK_REVIEW_GATE_DIR: host.workspaceCwd,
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

it('keeps MCP approval diagnostics separate from the original program output', async () => {
  await withCodex(async ({ host, page, screenshot, send, log }) => {
    const settled = host.whenTurnSettled(35_000)
    void settled.catch(() => {})
    await send('请检查 dsh-doc 的 MCP 授权状态。')
    await page.getByText('模拟工具调用已结束。', { exact: true }).waitFor()
    await settled
    const turn = page.locator('[data-turn-process="1"][data-turn-process-tool-calls]')
    await expect.poll(() => turn.isEnabled(), { timeout: 12_000 }).toBe(true)
    if ((await turn.getAttribute('aria-expanded')) === 'false') await turn.click()
    for (const step of await page.locator('[data-step-process][data-chat-turn="1"] > div > button').all()) {
      if ((await step.getAttribute('aria-expanded')) === 'false') await step.click()
    }
    const rejected = page.locator('[data-acp-mcp-approval="rejected"]')
    const cancelled = page.locator('[data-acp-mcp-approval="cancelled"]')
    await rejected.waitFor()
    expect(await rejected.innerText()).toContain('审批答复未送达')
    expect(await cancelled.innerText()).toContain('可能是请求被拒绝，也可能是审批流程中断')
    const program = page.locator('[data-program-call="run_code"]').first()
    for (const i of [0, 1]) {
      const disclosure = program.locator('[data-disclosure-row]').nth(i)
      if ((await disclosure.getAttribute('aria-expanded')) === 'false') await disclosure.press('Enter')
    }
    await expect.poll(() => program.innerText()).toContain('error: user rejected MCP tool call')
    expect(await program.innerText()).not.toContain('审批答复')
    await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
    await page.setViewportSize({ width: 390, height: 844 })
    for (const notice of [rejected, cancelled]) {
      await notice.scrollIntoViewIfNeeded()
      await expect
        .poll(() => notice.evaluate((el) => el.clientWidth > 0 && el.scrollWidth <= el.clientWidth + 1))
        .toBe(true)
    }
    await screenshot('mcp-approval-mobile')
    await page.setViewportSize({ width: 1280, height: 860 })
    await host.ctx.settings.replace('ui-theme', { preference: 'light' })
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await expect.poll(() => rejected.innerText()).toContain('MCP approval failed')
    expect(await cancelled.innerText()).toContain('The request may have been declined or interrupted')
    expect(readFileSync(log, 'utf8').match(/regression prompt=/g)).toHaveLength(1)
    await screenshot('mcp-approval')
  })
})

it('shows a single expandable quota notice while Codex is still running without retrying or interrupting it', async () => {
  await withCodex(async ({ host, page, screenshot, send, log }) => {
    const settled = host.whenTurnSettled(35_000)
    void settled.catch(() => {})
    await send('帮我检查当前项目的测试结果。')
    const summary = page.locator('[data-acp-review-limit]')
    await summary.getByText(/3 次审批失败/).waitFor()
    expect(await summary.count()).toBe(1)
    expect(await summary.innerText()).toContain('18:42')
    expect(await summary.innerText()).not.toContain('Guardian Review')
    expect(await page.getByText('请稍后再检查。', { exact: true }).count()).toBe(0)
    await screenshot('limit')
    await summary.getByText(/3 次审批失败/).click()
    await expect.poll(() => summary.getByText(/第 [123] 次自动审批/).count()).toBe(3)
    expect(await summary.innerText()).not.toContain('threadId')
    await summary.getByText('第 2 次自动审批', { exact: true }).click()
    await summary.getByText('rawOutput', { exact: false }).first().waitFor()
    await summary.getByText('第 2 次自动审批', { exact: true }).click()
    await screenshot('limit-expanded')
    await page.setViewportSize({ width: 390, height: 844 })
    await summary.getByText(/3 次审批失败/).click({ trial: true })
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await screenshot('limit-mobile')
    writeFileSync(join(host.workspaceCwd, 'review-continue'), '')
    await settled
    await page.getByText('请稍后再检查。', { exact: true }).first().waitFor()
    expect(readFileSync(log, 'utf8').match(/regression prompt=/g)).toHaveLength(1)
  })
})

it('distinguishes the review limit from a later, authoritative Codex error and its own retry time', async () => {
  await withCodex(async ({ host, page, screenshot, send, log }) => {
    const settled = host.whenTurnSettled(35_000)
    void settled.catch(() => {})
    await send('检查当前项目的测试结果，并确认额度。')
    const notice = page.locator('[data-acp-review-limit]')
    await notice.getByText('Codex 自动审批提示额度已用完', { exact: true }).waitFor()
    expect(await notice.innerText()).toContain('18:42')
    expect(await notice.innerText()).not.toContain('Rationale')
    writeFileSync(join(host.workspaceCwd, 'review-continue'), '')
    await settled
    const heading = 'Codex 额度已用完。请在 20:30 重试。'
    const row = page.getByRole('status').filter({ hasText: 'ACP_RESOURCE_EXHAUSTED' })
    await row.getByText(heading, { exact: true }).waitFor()
    expect(await row.getByRole('button', { name: '详情' }).getAttribute('aria-expanded')).toBe('false')
    expect(await row.innerText()).not.toMatch(/18:42|自动审批|E2E_CODEX_DETAIL_ONLY|Internal error/)
    expect(await page.getByText('Internal error', { exact: true }).count()).toBe(0)
    await screenshot('limit-final')
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await row.getByText('You’ve reached your Codex usage limit. Try again at 20:30.', { exact: true }).waitFor()
    expect(await row.innerText()).not.toMatch(/18:42|E2E_CODEX_DETAIL_ONLY/)
    await row.getByRole('button', { name: 'Details', exact: true }).click()
    await expect.poll(() => row.innerText()).toContain(heading + 'E2E_CODEX_DETAIL_ONLY.')
    expect(readFileSync(log, 'utf8').match(/regression prompt=/g)).toHaveLength(1)
  })
})
