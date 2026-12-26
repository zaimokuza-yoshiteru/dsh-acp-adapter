import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { manageAgent, openAcpPluginDetail } from './plugin-panel.helpers.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

it('keeps a draft across removal in another window, reload, canceled selection and same-id reinstallation', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const errors: string[] = []
  const log = (id: string) => join(host.workspaceCwd, id + '.log')
  const calls = (id: string) =>
    existsSync(log(id))
      ? readFileSync(log(id), 'utf8')
          .split('\n')
          .filter((line) => line.includes('regression prompt='))
      : []
  const profile = (id: 'a' | 'b') => ({
    name: 'Profile ' + id.toUpperCase(),
    command: process.execPath,
    args: [join(root, 'test/mock-agent/mock-agent.ts')],
    env: {
      HOME: host.workspaceCwd,
      MOCK_SCENARIO: 'regression',
      MOCK_PROFILE: id === 'a' ? 'devin' : 'codex',
      MOCK_LOG: log(id),
    },
  })
  const agents = { a: profile('a'), b: profile('b') }
  const selection = (id: string) => ({ provider: 'acp-' + id, model: 'mock-model-a' })
  const registered = (id: string) => host.ctx.llm.listProviders().some((row) => row.id === selection(id).provider)
  const evidence = process.env.DSH_E2E_EVIDENCE_DIR
  const capture = async (page: Page, name: string) => {
    if (!evidence) return
    mkdirSync(evidence, { recursive: true })
    await page.screenshot({ path: join(evidence, 'removed-agent-' + name + '.png'), animations: 'disabled' })
  }
  const input = (page: Page) => page.locator('[data-composer-input]').first()
  const submit = (page: Page) => page.getByRole('button', { name: 'Send message', exact: true })
  const picker = (page: Page) => page.getByRole('button', { name: /^Select model/ }).first()
  const send = async (page: Page, text?: string) => {
    if (text) await writeComposerDraft(page, input(page), text)
    const settled = host.whenTurnSettled(30_000)
    await submit(page).click()
    return await settled
  }
  const selectB = async (page: Page, provider = 'acp-b') => {
    await picker(page).click()
    const models = page.getByRole('menuitem', { name: /^Model/ })
    const target = page
      .getByRole('menuitemradio', { name: 'Mock Model B', exact: true })
      .filter({ has: page.locator('[data-provider-id="' + provider + '"]') })
    await models.or(target).first().waitFor()
    if (await models.isVisible()) await models.click()
    await target.click()
  }
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', { agents })
    await expect.poll(() => registered('a') && registered('b')).toBe(true)
    await host.ctx.agentDefaultModel.saveSelection(selection('a'))
    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
    })
    const chat = await newEnglishPage(browser)
    const owner = await newEnglishPage(browser)
    for (const page of [chat, owner]) page.on('pageerror', (error) => errors.push(error.message))
    await chat.goto(host.authenticatedUrl)
    await connectFreshWorkspace(chat, host.workspaceCwd)
    const original = await send(chat, 'E2E_MESSAGE A_HISTORY')
    const history = chat
      .locator('[data-conversation-session="' + original + '"]')
      .getByText('E2E_MESSAGE A_HISTORY', { exact: true })
    await history.last().waitFor()
    const draft = 'E2E_RECOVERED A_KEEP_DRAFT'
    await writeComposerDraft(chat, input(chat), draft)
    await expect.poll(() => submit(chat).isEnabled()).toBe(true)
    const turns = () =>
      host.ctx.sessions
        .get(original)
        ?.snapshotEvents()
        .filter((event) => event.type === 'turn/start').length
    expect(turns()).toBe(1)

    await owner.goto(host.authenticatedUrl)
    const panel = await openAcpPluginDetail(owner)
    const row = panel.locator('[data-dsh-acp-agent="a"]')
    await manageAgent(row, 'Delete')
    await row.getByText(/1 existing sessions use this Agent configuration/).waitFor()
    await row.getByRole('button', { name: 'Confirm deletion', exact: true }).click()
    await row.waitFor({ state: 'detached' })
    await expect.poll(() => registered('a')).toBe(false)
    expect(registered('b')).toBe(true)
    await chat.bringToFront()
    const assertProtected = async () => {
      await chat.locator('[data-acp-removed-agent="history"]').waitFor()
      await expect.poll(() => input(chat).innerText()).toBe(draft)
      expect(await input(chat).isEditable()).toBe(false)
      expect(await submit(chat).isDisabled()).toBe(true)
      expect(await picker(chat).isEnabled()).toBe(true)
      expect(await history.last().isVisible()).toBe(true)
      expect(turns()).toBe(1)
      expect(calls('a')).toHaveLength(1)
    }
    await assertProtected()
    await capture(chat, 'protected')
    await input(chat).press('Enter')
    await assertProtected()
    await chat.reload()
    await assertProtected()
    await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await chat.setViewportSize({ width: 390, height: 844 })
    await chat
      .locator('[data-acp-removed-agent="history"]')
      .getByText(/原 Agent 已移除/)
      .waitFor()
    await expect.poll(() => chat.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
    expect(await chat.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    expect(await input(chat).innerText()).toBe(draft)
    await capture(chat, 'protected-390-zh-dark')
    await chat.setViewportSize({ width: 1680, height: 1000 })
    await host.ctx.settings.replace('ui-theme', { preference: 'light' })
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await picker(chat).waitFor()
    await selectB(chat)
    const dialog = chat.getByRole('dialog', { name: /^Switch to .*Mock Model B$/ })
    await dialog.getByText(/The original Agent was removed/).waitFor()
    await chat.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await assertProtected()
    expect(host.ctx.agentDefaultModel.currentSelection()).toEqual(selection('a'))

    await owner.bringToFront()
    // The second window can start a blank session directly from Plugins. Its
    // workspace tree need not have expanded the original window's history.
    await owner.getByRole('button', { name: 'New session', exact: true }).filter({ hasText: 'New Session' }).click()
    await owner.locator('[data-acp-removed-agent="selection"]').waitFor()
    expect(await input(owner).isEditable()).toBe(false)
    await capture(owner, 'stale-default')
    await selectB(owner)
    await owner.locator('[data-acp-removed-agent]').waitFor({ state: 'detached' })
    await expect.poll(() => host.ctx.agentDefaultModel.currentSelection().provider).toBe('acp-b')
    expect(await send(owner, 'E2E_MESSAGE B_CONTINUES')).not.toBe(original)
    expect(calls('b')).toHaveLength(1)
    expect(calls('b')[0]).not.toContain('A_KEEP_DRAFT')
    await chat.bringToFront()
    await assertProtected()
    let started = 0
    let checks = 0
    let outage: 'temporary' | 'persistent' | 'recovered' = 'temporary'
    await chat.route('**/api/dshAcp/backendOf', async (route) => {
      started ||= Date.now()
      checks++
      if (outage === 'persistent' || (outage === 'temporary' && Date.now() - started < 2_200))
        return route.abort('failed')
      return route.continue()
    })
    await host.ctx.settings.replace('dsh-acp-adapter', { agents })
    await expect.poll(() => registered('a')).toBe(true)
    const replaced = chat.getByText(/The reinstalled Agent cannot resume this session/)
    await chat.locator('[data-acp-removed-agent="checking"]').waitFor()
    expect(await input(chat).innerText()).toBe(draft)
    expect(await submit(chat).isDisabled()).toBe(true)
    await replaced.waitFor()
    const automatic = { requests: checks, elapsedMs: Date.now() - started }
    expect(automatic.elapsedMs).toBeGreaterThanOrEqual(2_200)
    expect(automatic.requests).toBeGreaterThan(1)
    await assertProtected()
    await capture(chat, 'reinstalled')
    await input(chat).press('Enter')
    await assertProtected()
    const failure = chat.locator('[data-acp-removed-agent="failed"]')
    const retry = failure.getByRole('button', { name: 'Retry', exact: true })
    const originalDefault = host.ctx.agentDefaultModel.currentSelection()
    let picks = 0
    chat.on('request', (request) => {
      if (request.url().endsWith('/api/session/selectModel')) picks++
    })
    const assertUnverified = async () => {
      await selectB(chat, 'acp-a')
      await chat
        .getByText(/The original Agent is unverified/)
        .first()
        .waitFor()
      expect(picks).toBe(0)
      expect(await dialog.isVisible()).toBe(false)
      expect(host.ctx.agentDefaultModel.currentSelection()).toEqual(originalDefault)
      expect(await input(chat).innerText()).toBe(draft)
      expect(await submit(chat).isDisabled()).toBe(true)
    }
    // Exhaust the route catalog itself, independently of the session check.
    const catalog = '**/api/dshAcp/ownedProviderRoutes'
    let attempts = 0
    await chat.route(catalog, (route) => {
      attempts++
      return route.abort('failed')
    })
    await chat.reload()
    await retry.waitFor()
    expect(attempts).toBeGreaterThanOrEqual(4)
    await assertUnverified()
    await chat.unroute(catalog)
    await retry.press('Enter')
    await replaced.waitFor()
    await assertProtected()

    outage = 'persistent'
    checks = 0
    await chat.reload()
    await retry.waitFor()
    expect(await submit(chat).isDisabled()).toBe(true)
    expect(await input(chat).innerText()).toBe(draft)
    await capture(chat, 'retry-en')
    await assertUnverified()
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
    await chat.setViewportSize({ width: 390, height: 844 })
    const zhRetry = failure.getByRole('button', { name: '重试', exact: true })
    await zhRetry.waitFor()
    await expect.poll(() => chat.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
    expect(await chat.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true)
    await capture(chat, 'retry-390-zh-dark')
    expect(calls('a')).toHaveLength(1)
    expect(calls('b')).toHaveLength(1)
    const beforeRetry = checks
    outage = 'recovered'
    await zhRetry.press('Enter')
    await chat.getByText(/重新添加的 Agent 无法接续原会话/).waitFor()
    expect(checks).toBeGreaterThan(beforeRetry)
    const manual = {
      beforeRetry,
      afterRetry: checks,
      originalCalls: calls('a').length,
      draftPreserved: (await input(chat).innerText()) === draft,
    }
    expect(manual.draftPreserved).toBe(true)
    if (evidence) writeFileSync(join(evidence, 'removed-agent-retry.json'), JSON.stringify({ automatic, manual }))
    await chat.setViewportSize({ width: 1680, height: 1000 })
    await host.ctx.settings.replace('ui-theme', { preference: 'light' })
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await replaced.waitFor()
    await assertProtected()
    expect(host.ctx.agentDefaultModel.currentSelection().provider).toBe('acp-b')
    // The reinstalled Agent may receive a new message in a separate session,
    // never a retry or a copy of the draft from the original installation.
    await selectB(chat, 'acp-a')
    expect(turns()).toBe(1)
    await dialog.getByRole('button', { name: 'Start blank', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    await chat.getByRole('button', { name: /^Select model, current Mock Model B/ }).waitFor()
    await expect.poll(() => input(chat).isEditable()).toBe(true)
    expect(await input(chat).innerText()).not.toContain('A_KEEP_DRAFT')
    expect(calls('a')).toHaveLength(1)
    const independent = await send(chat, 'E2E_RECOVERED NEW_SESSION_AFTER_REINSTALL')
    expect(independent).not.toBe(original)
    await capture(chat, 'after-send')
    const reason = host.ctx.sessions
      .get(independent)
      ?.snapshotEvents()
      .findLast((event) => event.type === 'turn/end')?.data.reason
    const result = { errorCode: reason?.kind === 'error' ? reason.error.code : null, calls: calls('a').length }
    if (evidence) writeFileSync(join(evidence, 'removed-agent-after-send.json'), JSON.stringify(result))
    expect(result).toEqual({ errorCode: null, calls: 2 })
    expect(reason?.kind).toBe('completed')
    await chat.getByText('E2E_RECOVERED_DONE', { exact: true }).waitFor()
    expect(calls('a')[1]).toContain('NEW_SESSION_AFTER_REINSTALL')
    expect(calls('a')[1]).not.toContain('A_KEEP_DRAFT')
    expect(calls('b')).toHaveLength(1)
    await chat.reload()
    await chat.getByText('E2E_RECOVERED_DONE', { exact: true }).waitFor()
    await expect.poll(() => input(chat).isEditable()).toBe(true)
    expect(await chat.locator('[data-acp-removed-agent]').count()).toBe(0)
    expect(errors).toEqual([])
  } finally {
    await browser?.close()
    await host.close()
  }
}, 120_000)
