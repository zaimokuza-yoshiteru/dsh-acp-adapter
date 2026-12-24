import { join, resolve } from 'node:path'
import { mkdirSync, readFileSync } from 'node:fs'
import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { TestBrowser } from './browser.ts'
import { launchAdapterWorld, root } from './scaffold.ts'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'

class SearchFixture extends LlmAdapter {
  offerModelOne = true
  override providerInfo(provider: string) {
    return { id: provider, name: 'Search fixture' }
  }
  override listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return Promise.resolve([
      ...(this.offerModelOne ? [{ provider, id: 'one', name: 'Model One' }] : []),
      { provider, id: 'two', name: 'Model Two' },
      { provider, id: 'three', name: 'Model Three' },
      { provider, id: 'four', name: 'Model Four' },
      { provider, id: 'five', name: '中文实验模型' },
    ])
  }
  override resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return Promise.resolve({ provider, id: model, name: model === 'five' ? '中文实验模型' : model })
  }
  override async *stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    yield { type: 'text-delta', index: 0, text: 'NATIVE_SEARCH_DONE' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

it('keeps native search and reasoning usable while model changes offer an independent ACP session', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    const evidenceDir = process.env.DSH_E2E_EVIDENCE_DIR
    const logDir = evidenceDir ?? join(root, '.local/rc2-adaptation/evidence')
    mkdirSync(logDir, { recursive: true })
    const agentLog = resolve(host.workspaceCwd, 'native-model-picker-agent.log')
    const capture = async (page: import('playwright').Page, name: string): Promise<void> => {
      if (evidenceDir !== undefined) await page.screenshot({ path: join(evidenceDir, name), animations: 'disabled' })
    }
    const provider = 'acp-codex'
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        codex: {
          name: 'Fixture codex',
          defaultReasoningEffort: 'high',
          modelDefaultReasoningEfforts: { 'mock-model-b': 'low' },
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'codex',
            MOCK_LOG: agentLog,
            MOCK_MODEL_THOUGHT_LEVELS: JSON.stringify({
              'mock-model-a': ['low', 'high'],
              'mock-model-b': ['high', 'low'],
            }),
          },
        },
      },
    })
    await expect.poll(() => host.ctx.llm.listProviders().some((route) => route.id === provider)).toBe(true)
    const searchFixture = new SearchFixture()
    host.ctx.effect(() => host.ctx.llm.registerAdapter(['native-search-fixture'], searchFixture))
    await host.ctx.agentDefaultModel.saveSelection({ provider, model: 'mock-model-a' })
    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
    })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const send = async (text: string) => {
      const settled = host.whenTurnSettled(30_000)
      await writeComposerDraft(page, page.locator('[data-composer-input]').first(), text)
      await page.getByRole('button', { name: 'Send message', exact: true }).click()
      return settled
    }
    const sessionId = await send('E2E_MESSAGE')
    await page.getByText('E2E_DONE mock-model-a', { exact: true }).waitFor()
    expect(readFileSync(agentLog, 'utf8')).toContain('model=mock-model-a thought_level=high')
    // A belongs to the current chat, B requires a new one. Neither is the
    // separately selected default for future chats.
    const preferred = { provider: 'native-search-fixture', model: 'three' }
    await host.ctx.agentDefaultModel.saveSelection(preferred)
    const draft = 'E2E_MESSAGE_AFTER_NATIVE_SELECTION'
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), draft)
    const trigger = page.getByRole('button', { name: /^Select model/ })
    await trigger.click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    const search = page.getByRole('searchbox', { name: 'Search models…', exact: true })
    await search.waitFor()
    const icon = '[data-acp-agent-icon="codex-acp"]'
    await trigger.locator(icon).waitFor()
    await page.getByRole('menuitemradio', { name: 'Mock Model B', exact: true }).locator(icon).waitFor()
    await capture(page, 'native-search-pane.png')
    await search.fill('中文')
    const chineseModel = page.getByRole('menuitemradio', { name: '中文实验模型', exact: true })
    await chineseModel.waitFor()
    expect(await chineseModel.locator('[data-acp-agent-icon]').count()).toBe(0)
    await capture(page, 'native-search-results.png')
    await search.evaluate((input) => {
      input.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true, data: '中' }))
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }))
      input.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true, data: '中文' }))
    })
    await search.waitFor()
    await page.getByRole('button', { name: /^Select model, current Mock Model A/ }).waitFor()
    await search.fill('Mock Model B')
    await page.getByRole('menuitemradio', { name: 'Mock Model B', exact: true }).waitFor()
    await search.press('ArrowDown')
    await search.press('Enter')
    const dialog = page.getByRole('dialog', { name: /^Switch to .*Mock Model B$/ })
    await dialog.waitFor()
    await dialog
      .getByText('Your history and draft stay here when you start a blank session.', { exact: true })
      .waitFor()
    await page.getByRole('button', { name: /^Select model, current Mock Model A/ }).waitFor()
    expect(await page.locator('[data-composer-input]').first().innerText()).toBe(draft)
    for (const theme of ['light', 'dark']) {
      await host.ctx.settings.replace('ui-theme', { preference: theme })
      await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe(theme)
      await page.setViewportSize({ width: 390, height: 844 })
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
      const box = await dialog.boundingBox()
      expect(box).not.toBeNull()
      expect(box!.x).toBeGreaterThanOrEqual(0)
      expect(box!.x + box!.width).toBeLessThanOrEqual(390)
      await capture(page, `model-switch-390-${theme}.png`)
    }
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    const zhDialog = page.getByRole('dialog', { name: /^切换到 .*Mock Model B$/ })
    await zhDialog.getByText('新建空白会话后，对话历史和草稿会留在这里。', { exact: true }).waitFor()
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await capture(page, 'model-switch-390-zh.png')
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await page.setViewportSize({ width: 1680, height: 1000 })
    await host.ctx.settings.replace('ui-theme', { preference: 'light' })
    await dialog.getByRole('button', { name: 'Keep the current model', exact: true }).last().click()
    await dialog.waitFor({ state: 'hidden' })
    await expect.poll(() => host.ctx.agentDefaultModel.currentSelection()).toEqual(preferred)
    expect(await page.locator('[data-composer-input]').first().innerText()).toBe(draft)
    expect(readFileSync(agentLog, 'utf8').split('regression prompt=').length - 1).toBe(1)
    await trigger.click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page.getByRole('searchbox', { name: 'Search models…', exact: true }).fill('Mock Model B')
    await page.getByRole('menuitemradio', { name: 'Mock Model B', exact: true }).click()
    await dialog.getByRole('button', { name: 'Start blank', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    const selected = page.getByRole('button', { name: /^Select model, current Mock Model B/ })
    await selected.waitFor()
    await expect.poll(() => host.ctx.agentDefaultModel.currentSelection()).toEqual(preferred)
    await expect.poll(() => selected.getAttribute('aria-expanded')).toBe('false')
    await selected.click()
    await page.getByRole('menuitem', { name: /^Effort/ }).click()
    // The model preference wins over the Agent default. A user selection still wins over both.
    await page.getByRole('menuitemradio', { name: 'Low', exact: true, checked: true }).waitFor()
    await capture(page, 'native-reasoning-levels.png')
    await page.getByRole('menuitemradio', { name: 'High', exact: true }).click()
    const independent = await send(draft)
    expect(independent).not.toBe(sessionId)
    expect(host.ctx.sessions.get(sessionId)?.requestHeader()?.config.model).toBe('mock-model-a')
    await page.getByText('E2E_DONE mock-model-b', { exact: true }).waitFor()
    const selectedTurn = readFileSync(agentLog, 'utf8')
      .split('\n')
      .find((line) => line.includes('E2E_MESSAGE_AFTER_NATIVE_SELECTION'))
    expect(selectedTurn).toContain('model=mock-model-b thought_level=high')

    // The native picker accepted Model One on the source. Withdraw only that
    // model before the destination tries to select it, leaving its provider live.
    const sourceDraft = 'Keep this draft in Model B'
    const composer = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, composer, sourceDraft)
    await selected.click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page.getByRole('searchbox', { name: 'Search models…' }).fill('Model One')
    await page.route('**/api/dshAcp/handoff', async (route) => {
      if (route.request().postDataJSON()?.payload?.args?.command?.kind !== 'begin') return route.continue()
      const response = await route.fetch()
      expect((await response.json()).result.value.phase).toBe('summarizing')
      searchFixture.offerModelOne = false
      return route.fulfill({ response })
    })
    await page.getByRole('menuitemradio', { name: 'Model One', exact: true }).click()
    const crossAgent = page.getByRole('dialog', { name: /^Switch to .*Model One$/ })
    await crossAgent.getByRole('button', { name: 'Hand off session', exact: true }).click()
    await page.locator('[data-acp-handoff="interrupted"]').waitFor()
    expect(await composer.innerText()).toBe(sourceDraft)
    expect(await page.locator('[data-conversation-session="' + independent + '"]').count()).toBe(1)
    expect(await page.getByText('NATIVE_SEARCH_DONE', { exact: true }).count()).toBe(0)
    expect(errors).toEqual([])
  } finally {
    await browser?.close()
    await host.close()
  }
}, 120_000)
