import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { SessionId } from '@deepseek-ai/dsh-session'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import type { AcpAccountUsageView } from '../../src/contract/account-usage.ts'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { openCompanion } from './companion.ts'
import { openAcpPluginDetail } from './plugin-panel.helpers.ts'
import { required } from './required.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

it('keeps plan panels scoped to each composer across edits, Agent switches and hot stop/start', async () => {
  const host = await launchAdapterWorld({ renderProbe: true })
  let browser: TestBrowser | undefined
  let restore: (() => void) | undefined
  const late = Promise.withResolvers<void>()
  const firstBeta = Promise.withResolvers<void>()
  let refresh = Promise.withResolvers<void>()
  const detailRefresh = Promise.withResolvers<void>()
  try {
    // Direct local ACP launch makes these profiles eligible. The account RPC returns
    // synthetic plans, so this permanent regression uses no login or billing endpoint.
    const agent = join(root, 'test/mock-agent/mock-agent.ts')
    const suffix = process.platform === 'win32' ? '.exe' : ''
    const [command, buddy] = ['codex-acp', 'codebuddy'].map((name) => join(host.workspaceCwd, name + suffix))
    copyFileSync(process.execPath, command)
    const spawn = host.ctx.subprocess.spawn.bind(host.ctx.subprocess)
    vi.spyOn(host.ctx.subprocess, 'spawn').mockImplementation(({ argv: [exe, ...args], ...spec }) =>
      spawn({ ...spec, argv: [command, buddy, devinCli].includes(exe) ? [exe, agent, ...args] : [exe, ...args] }),
    )
    copyFileSync(command, buddy)
    const devinCli = join(host.workspaceCwd, 'devin')
    const directDevin = process.platform !== 'win32'
    if (directDevin) copyFileSync(command, devinCli)
    const profile = { command, args: [], env: { HOME: host.workspaceCwd } }
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        alpha: { ...profile, name: 'Alpha' },
        beta: { ...profile, name: 'Beta' },
        buddy: { ...profile, name: 'CodeBuddy', command: buddy, args: ['--acp'] },
        plans: { ...profile, name: 'Devin', command: devinCli, args: ['acp'] },
        usage: { ...profile, name: 'Antigravity', command: join(host.workspaceCwd, 'agy'), args: ['acp'] },
      },
    })
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    for (const id of directDevin ? ['alpha', 'beta', 'plans'] : ['alpha', 'beta']) {
      await service.health({ agentId: id, recheck: true })
      expect((await host.ctx.llm.listModels(`acp-${id}`)).some((model) => model.id === 'mock-model-a')).toBe(true)
    }
    await service.health({ agentId: 'buddy', recheck: true })
    const buddyModel = required((await host.ctx.llm.listModels('acp-buddy'))[0]).id
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-alpha', model: 'mock-model-a' })
    const prototype: AcpRemoteService = Object.getPrototypeOf(service)
    const calls: string[] = [] // Explicit reads only. Background requests must never consume the retry fixtures.
    const automaticReads: string[] = []
    let extended = false
    const nextBeta: AcpAccountUsageView[] = []
    const previews = new Map<string, AcpAccountUsageView>()
    let holdRefresh = false
    let holdDetails = false
    const plan = { checkedAt: Date.now(), plan: 'Pro', credits: null, windows: [] }
    const savePreview = (id: string, remainingPercent: number): AcpAccountUsageView => {
      const devin = id === 'plans'
      const snapshot: AcpAccountUsageView = {
        ...plan,
        provider: devin ? 'devin' : 'codex',
        status: 'ready',
        checkedAt: Date.now(),
        plan: devin ? 'Pro' : id === 'alpha' ? 'Alpha trial' : 'Beta team',
        windows: [{ key: 'primary', minutes: devin ? 1440 : 300, remainingPercent, resetsAt: null }],
      }
      previews.set(id, snapshot)
      return snapshot
    }
    const read = vi
      .spyOn(prototype, 'accountUsage')
      .mockImplementation(async (id, _active, peek, automatic): Promise<AcpAccountUsageView> => {
        if (peek) {
          return (
            previews.get(id) ?? {
              ...plan,
              plan: null,
              checkedAt: null,
              status: 'available',
              provider: id === 'plans' ? 'devin' : 'codex',
            }
          )
        }
        if (automatic) {
          automaticReads.push(id)
          if (id === 'alpha') await late.promise
          return savePreview(id, id === 'plans' ? 48 : id === 'alpha' ? 13 : 64)
        }
        calls.push(id)
        if (id === 'beta' && holdRefresh) await refresh.promise
        if (id === 'plans' && holdDetails) await detailRefresh.promise
        if (id === 'alpha') await late.promise
        if (id === 'beta' && calls.filter((agent) => agent === 'beta').length === 1) await firstBeta.promise
        if (id === 'beta' && nextBeta.length) return required(nextBeta.shift())
        if (id === 'plans' && extended)
          return {
            ...plan,
            status: 'ready',
            provider: 'devin',
            credits: '-0.001234',
            windows: [
              { key: 'primary', minutes: 1440, remainingPercent: 0, resetsAt: 1900000000000 },
              { key: 'secondary', minutes: 10080, remainingPercent: 72, resetsAt: 1900000000000 },
            ],
          }
        if (id === 'plans') return { ...plan, status: 'ready', provider: 'devin' }
        if (id === 'usage') return { ...plan, status: 'partial', provider: 'antigravity', reason: 'quota-not-reported' }
        return { ...savePreview(id, id === 'alpha' ? 13 : 72), credits: '24226.0462905000' }
      })
    // Deliver the menu after the meter. A moving target cancels DSH's native hover delay.
    const betaMenu = Promise.withResolvers<void>()
    const follow = prototype.agentSessionFollow
    const controls = vi.spyOn(prototype, 'agentSessionFollow').mockImplementation(async function* (
      this: AcpRemoteService,
      ...args: Parameters<AcpRemoteService['agentSessionFollow']>
    ) {
      for await (const frame of follow.apply(this, args)) {
        if (frame.snapshot?.profileId === 'beta') await betaMenu.promise
        yield frame
      }
    })
    restore = () => {
      betaMenu.resolve()
      controls.mockRestore()
      read.mockRestore()
    }
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const main = page.locator('[data-conversation-session]').first()
    const id = required(await main.getAttribute('data-conversation-session'))
    const trigger = main.getByRole('button', { name: 'View plan and quota' })
    const draft = main.locator('[data-composer-input]')
    const mainPanel = page.locator(`[role="region"][id^="dsh-acp-plan-${id}-"]`)
    const evidence = join(root, '.local/e2e-account-plan')
    mkdirSync(evidence, { recursive: true })
    const expectClosedMeter = async (value: number, period: string) => {
      await trigger.locator(`[data-dsh-acp-quota] progress[value="${value}"]`).waitFor()
      expect(await trigger.innerText()).toContain(`${value}%`)
      expect(await trigger.getAttribute('aria-description')).toContain(period)
      expect(await trigger.getAttribute('aria-expanded')).toBe('false')
      expect(await mainPanel.count()).toBe(0)
    }
    await trigger.waitFor()
    await vi.waitFor(() => expect(automaticReads).toContain('alpha'), { timeout: 10_000 })
    expect(await trigger.innerText()).toBe('')
    expect(await trigger.getAttribute('aria-busy')).toBe('true')
    expect(await trigger.getAttribute('aria-description')).toContain('Checking')
    await trigger.locator('[data-state="ongoing"]').waitFor()
    expect(await trigger.locator('progress').count()).toBe(0)
    const menu = main.locator('[data-acp-agent-menu-trigger]')
    await menu.waitFor()
    await trigger.hover()
    const tooltip = page.getByRole('tooltip').filter({ hasText: 'View plan and quota' })
    await tooltip.waitFor()
    expect(calls).toEqual([])
    await trigger.click()
    await tooltip.waitFor({ state: 'hidden' })
    await vi.waitFor(() => expect(calls).toEqual(['alpha']))
    await host.ctx.sessionController.selectModel({
      sessionId: SessionId(id),
      provider: 'acp-beta',
      model: 'mock-model-a',
    })
    await mainPanel.waitFor({ state: 'hidden' })
    // No click on Beta. A late automatic or explicit Alpha answer must not replace Beta's 5-hour quota.
    await expectClosedMeter(64, '5-hour')
    expect(automaticReads.filter((agent) => agent === 'beta')).toEqual(['beta'])
    expect(calls).toEqual(['alpha'])
    late.resolve()
    await vi.waitFor(() => expect(previews.has('alpha')).toBe(true))
    await page.mouse.move(0, 0)
    expect(await menu.count()).toBe(0)
    await trigger.hover()
    betaMenu.resolve()
    await menu.waitFor()
    expect(await trigger.evaluate((button) => button.matches(':hover'))).toBe(true)
    await tooltip.filter({ hasText: '64%' }).waitFor()
    await expectClosedMeter(64, '5-hour')
    await page.mouse.move(0, 0)
    await tooltip.waitFor({ state: 'hidden' })
    await main
      .locator('[data-composer-card]')
      .first()
      .screenshot({ path: join(evidence, 'codex-automatic.png') })
    // The click refreshes even a fresh preview. Closing mid-request keeps it until the new result arrives.
    const beforeOpen = read.mock.calls.length
    await trigger.click()
    await vi.waitFor(() => expect(calls).toEqual(['alpha', 'beta']))
    await mainPanel.getByText('Updating… Showing the last result').waitFor()
    expect(await trigger.getAttribute('aria-description')).toContain('Updating… Showing the last result')
    await mainPanel.getByRole('status').locator('[data-state="ongoing"]').waitFor()
    expect(read.mock.calls.slice(beforeOpen).map(([, active, peek]) => [active, !!peek])).toEqual([
      [false, true],
      [true, false],
    ])
    await trigger.click()
    await mainPanel.waitFor({ state: 'hidden' })
    await expectClosedMeter(64, '5-hour')
    firstBeta.resolve()
    await expectClosedMeter(72, '5-hour')
    expect(automaticReads.filter((agent) => agent === 'beta')).toEqual(['beta'])
    expect(calls).toEqual(['alpha', 'beta'])
    await trigger.click()
    await mainPanel.getByText('Beta team', { exact: true }).waitFor()
    await mainPanel.getByText('24,226.05', { exact: true }).waitFor()
    await main.locator('[data-slot="conversation.input.left"] [data-dsh-acp-quota]').waitFor()
    expect(await trigger.innerText()).toContain('72%')
    expect(await trigger.getAttribute('aria-description')).toContain('5-hour')
    expect(await mainPanel.getByText('24,226.05', { exact: true }).count()).toBe(1)
    const quota = mainPanel.getByRole('progressbar', { name: '5-hour', exact: true })
    expect(await quota.getAttribute('value')).toBe('72')
    await mainPanel.getByText(/Local CLI · As of/).waitFor()
    await page.emulateMedia({ forcedColors: 'active' })
    try {
      expect(await quota.evaluate((element) => getComputedStyle(element).appearance)).not.toBe('none')
    } finally {
      await page.emulateMedia({ forcedColors: null })
    }
    // A mid-turn quota failure can arrive before the next automatic check.
    await mainPanel.getByRole('button', { name: 'Refresh account information', exact: true }).waitFor()
    const assertButtonAnchor = async () => {
      // A responsive layout can move both elements between two DevTools calls.
      // Read the trigger and its controlled panel in the same layout frame.
      const { button, panel, viewportHeight } = await trigger.evaluate((trigger) => {
        const document = trigger.ownerDocument
        const panel = document.getElementById(trigger.getAttribute('aria-controls') ?? '')
        if (!panel) throw new Error('Plan trigger has no associated panel')
        const edges = (element: Element) => {
          const { top, bottom, left, right, height } = element.getBoundingClientRect()
          return { top, bottom, left, right, height }
        }
        return { button: edges(trigger), panel: edges(panel), viewportHeight: document.documentElement.clientHeight }
      })
      const gap = Math.min(Math.abs(button.top - panel.bottom), Math.abs(panel.top - button.bottom))
      expect(gap).toBeLessThanOrEqual(7)
      if (viewportHeight - button.bottom >= panel.height + 14) expect(panel.top).toBeGreaterThan(button.bottom)
      else if (button.top >= panel.height + 14) expect(panel.bottom).toBeLessThan(button.top)
      expect(panel.left).toBeLessThan(button.right)
      expect(panel.right).toBeGreaterThan(button.left)
    }
    await assertButtonAnchor()
    expect(await mainPanel.innerText()).not.toContain('Alpha')
    await draft.click()
    await mainPanel.waitFor({ state: 'hidden' })
    await expectClosedMeter(72, '5-hour')
    expect(await draft.evaluate((el) => el.contains(document.activeElement))).toBe(true)
    await writeComposerDraft(page, draft, 'Keep this draft')
    await main.locator('[data-slot="conversation.input.model"] button').first().click()
    await page.keyboard.press('Escape')
    expect(await mainPanel.isVisible()).toBe(false)
    const companion = await openCompanion(page, host.workspaceCwd, 'standard')
    const companionId = required(
      await companion.locator('[data-dsh-acp-plan-control]').getAttribute('data-dsh-acp-plan-control'),
    )
    await host.ctx.sessionController.selectModel({
      sessionId: SessionId(companionId),
      provider: 'acp-alpha',
      model: 'mock-model-a',
    })
    const secondTrigger = companion.getByRole('button', { name: 'View plan and quota' })
    await trigger.click()
    await mainPanel.waitFor()
    await secondTrigger.click()
    const secondPanel = page.getByRole('region', { name: 'Plan and quota' }).filter({ hasText: 'Alpha trial' })
    await secondPanel.waitFor()
    await page.evaluate(() => globalThis.__DSH_ACP_COMPOSER_PROBE__!.shadowPermission(true))
    expect(await main.getByRole('button', { name: 'External permission control' }).count()).toBe(1)
    expect(await mainPanel.isVisible()).toBe(false)
    await secondPanel.getByRole('button', { name: 'Close plan details' }).click()
    expect(await secondTrigger.evaluate((el) => el === document.activeElement)).toBe(true)
    expect(await mainPanel.isVisible()).toBe(false)
    await page.evaluate(() => globalThis.__DSH_ACP_COMPOSER_PROBE__!.closeCompanion())
    await page.evaluate(() => globalThis.__DSH_ACP_COMPOSER_PROBE__!.shadowPermission(false))
    holdRefresh = true
    await trigger.click()
    await mainPanel.getByText('Beta team', { exact: true }).waitFor()
    await mainPanel.getByText('Updating… Showing the last result').waitFor()
    expect(await quota.getAttribute('value')).toBe('72')
    await mainPanel.screenshot({ path: join(evidence, 'composer-updating.png'), animations: 'disabled' })
    holdRefresh = false
    refresh.resolve()
    await mainPanel.getByText('24,226.05', { exact: true }).waitFor()
    expect(await mainPanel.innerText()).not.toContain('Alpha trial')
    await mainPanel.screenshot({ path: join(evidence, 'composer-plan.png'), animations: 'disabled' })
    nextBeta.push({
      ...plan,
      status: 'ready',
      provider: 'codex',
      plan: 'Enterprise',
      windows: [
        { key: 'primary', minutes: 300, remainingPercent: 72, resetsAt: null },
        { key: 'secondary', minutes: 10080, remainingPercent: 45, resetsAt: null },
        { key: 'individualLimit', scope: 'seat', minutes: null, remainingPercent: 0, resetsAt: null },
        { key: 'primary:1', bucketName: 'Review', minutes: 15, remainingPercent: 80, resetsAt: null },
      ],
    })
    await trigger.click()
    await trigger.click()
    await mainPanel.getByText('Enterprise', { exact: true }).waitFor()
    expect(await mainPanel.getByRole('progressbar').count()).toBe(4)
    expect(await mainPanel.getByRole('progressbar', { name: 'Seat limit' }).getAttribute('value')).toBe('0')
    expect(await trigger.getAttribute('aria-description')).toContain('Seat limit')
    expect(await trigger.innerText()).toContain('0%')
    await mainPanel.screenshot({ path: join(evidence, 'composer-enterprise.png'), animations: 'disabled' })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('[data-sidebar-collapsed="true"]').waitFor()
    await trigger.locator('[data-dsh-acp-quota] progress[value="0"]').waitFor()
    await expect
      .poll(async () => {
        const box = await mainPanel.boundingBox()
        return box && box.x >= 0 && box.x + box.width <= 390
      })
      .toBe(true)
    // The four-row panel is exactly at the flip threshold on a 390px viewport.
    // Require a reachable panel on either side, then verify the short panel's preferred side below.
    const panelBox = required(await mainPanel.boundingBox())
    const anchorBox = required(await trigger.boundingBox())
    expect(panelBox.y).toBeGreaterThanOrEqual(0)
    expect(panelBox.y + panelBox.height).toBeLessThanOrEqual(844)
    expect(
      Math.min(
        Math.abs(panelBox.y - anchorBox.y - anchorBox.height),
        Math.abs(anchorBox.y - panelBox.y - panelBox.height),
      ),
    ).toBeLessThanOrEqual(7)
    await page.screenshot({ path: join(evidence, 'composer-enterprise-390.png'), animations: 'disabled' })
    // Changing the presentation of an open panel must not repeat a paid or manual lookup.
    const beforeLocale = calls.length
    await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
    const zhTrigger = main.getByRole('button', { name: '查看套餐与额度' })
    await mainPanel.getByText('Beta · 套餐与额度', { exact: true }).waitFor()
    expect(await mainPanel.getByRole('progressbar', { name: '席位额度' }).getAttribute('value')).toBe('0')
    expect(await zhTrigger.getAttribute('aria-description')).toContain('剩余 0%')
    await mainPanel.getByRole('button', { name: '刷新账户信息' }).waitFor()
    expect(await mainPanel.evaluate((panel) => panel.scrollWidth - panel.clientWidth)).toBeLessThanOrEqual(1)
    await page.screenshot({ path: join(evidence, 'composer-enterprise-390-zh-dark.png'), animations: 'disabled' })
    await host.ctx.settings.replace('locale', { preference: 'en' })
    await host.ctx.settings.replace('ui-theme', { preference: 'light' })
    await mainPanel.getByRole('button', { name: 'Refresh account information' }).waitFor()
    expect(await trigger.getAttribute('aria-description')).toContain('Seat limit')
    expect(calls).toHaveLength(beforeLocale)
    await trigger.click()
    await trigger.click()
    await mainPanel.getByText('24,226.05', { exact: true }).waitFor()
    await assertButtonAnchor()
    const stale = { ...required(previews.get('beta')), status: 'partial', stale: true, reason: 'quota-failed' } as const
    nextBeta.push(stale)
    await trigger.click()
    await trigger.click()
    await mainPanel.getByText('Update failed. Showing the last result').waitFor()
    expect(await trigger.getAttribute('aria-description')).toContain('Update failed. Showing the last result')
    expect(await quota.getAttribute('value')).toBe('72')
    await page.screenshot({ path: join(evidence, 'composer-stale-390.png'), animations: 'disabled' })
    previews.delete('beta')
    nextBeta.push(
      { ...plan, status: 'partial', provider: 'codex', reason: 'quota-failed' },
      {
        ...plan,
        status: 'ready',
        provider: 'codex',
        credits: '0',
        manualCheckId: 'one-shot',
        windows: [{ key: 'primary', minutes: 300, remainingPercent: 0, resetsAt: null }],
      },
    )
    const readsBeforeReopen = calls.length
    await trigger.click()
    expect(await trigger.getAttribute('aria-expanded')).toBe('false')
    // The Host no longer verifies this preview. Closing must neither retain the meter nor start a fallback query.
    await trigger.locator('[data-dsh-acp-quota]').waitFor({ state: 'hidden' })
    expect(automaticReads.filter((agent) => agent === 'beta')).toEqual(['beta'])
    await trigger.click()
    await vi.waitFor(() => expect(calls.slice(readsBeforeReopen)).toEqual(['beta']))
    await mainPanel.getByText('The quota check failed. Remaining quota is unknown.').waitFor()
    expect(await mainPanel.getByText('Pro', { exact: true }).count()).toBe(1)
    expect(await mainPanel.getByRole('progressbar').count()).toBe(0)
    expect(await mainPanel.locator('time').count()).toBe(1)
    await assertButtonAnchor()
    // During the native sidebar transition the panel may fit the viewport but still be covered.
    await expect
      .poll(() =>
        mainPanel.evaluate((panel) => {
          const { left, right, top } = panel.getBoundingClientRect()
          return [left + 12, right - 12].every((x) => panel.contains(document.elementFromPoint(x, top + 16)))
        }),
      )
      .toBe(true)
    await page.screenshot({ path: join(evidence, 'composer-partial-390.png'), animations: 'disabled' })
    previews.set('beta', {
      ...plan,
      provider: 'codex',
      plan: null,
      status: 'available',
      checkedAt: null,
      manualCheckId: 'one-shot',
    })
    await mainPanel.getByRole('button', { name: 'Retry', exact: true }).press('Enter')
    await mainPanel.getByText('0% remaining', { exact: true }).waitFor()
    expect(await mainPanel.getByText('0', { exact: true }).count()).toBe(1)
    expect(await quota.getAttribute('value')).toBe('0')
    expect(await mainPanel.getByRole('button', { name: 'Retry' }).count()).toBe(0)
    expect(calls.slice(readsBeforeReopen)).toEqual(['beta', 'beta'])
    expect(await trigger.innerText()).toContain('0%')
    expect(await mainPanel.evaluate((element) => element.contains(document.activeElement))).toBe(true)
    await mainPanel.getByText(/Manual refresh only/).waitFor()
    const beforeFocus = read.mock.calls.length
    await page.evaluate(() => {
      window.dispatchEvent(new Event('focus'))
    })
    await vi.waitFor(() =>
      expect(read.mock.calls.slice(beforeFocus).some(([agent, , peek]) => agent === 'beta' && peek)).toBe(true),
    )
    await mainPanel.getByRole('button', { name: 'Refresh account information' }).waitFor()
    expect(await quota.getAttribute('value')).toBe('0')
    await page.screenshot({ path: join(evidence, 'composer-manual-390.png'), animations: 'disabled' })
    await page.keyboard.press('Escape')
    expect(await trigger.getAttribute('aria-expanded')).toBe('false')
    await trigger.locator('[data-dsh-acp-quota]').waitFor({ state: 'hidden' })
    await trigger.press('Space')
    await expect
      .poll(() =>
        mainPanel.getByRole('button', { name: 'Close plan details' }).evaluate((el) => el === document.activeElement),
      )
      .toBe(true)
    await page.keyboard.press('Escape')
    expect(await trigger.getAttribute('aria-expanded')).toBe('false')
    await trigger.click()
    await mainPanel.getByText('24,226.05', { exact: true }).waitFor()
    // A keyboard user can enter the portaled account panel after opening it
    // with the mouse, and return to the original input row from either end.
    await trigger.press('Tab')
    const closeButton = mainPanel.getByRole('button', { name: 'Close plan details' })
    expect(await closeButton.evaluate((button) => button === document.activeElement)).toBe(true)
    await page.keyboard.press('Shift+Tab')
    await mainPanel.waitFor({ state: 'hidden' })
    expect(await trigger.evaluate((button) => button === document.activeElement)).toBe(true)
    await trigger.press('Enter')
    const refreshButton = mainPanel.getByRole('button', { name: 'Refresh account information' })
    await refreshButton.waitFor()
    await page.keyboard.press('Tab')
    expect(await refreshButton.evaluate((button) => button === document.activeElement)).toBe(true)
    await page.keyboard.press('Tab')
    await mainPanel.waitFor({ state: 'hidden' })
    expect(await trigger.evaluate((button) => button === document.activeElement)).toBe(true)
    await trigger.press('Enter')
    await refreshButton.waitFor()
    await refreshButton.focus()
    refresh = Promise.withResolvers<void>()
    holdRefresh = true
    await page.keyboard.press('Enter')
    await mainPanel.getByText('Updating… Showing the last result').waitFor()
    expect(
      await mainPanel.locator('[data-dsh-acp-account-details]').evaluate((group) => group === document.activeElement),
    ).toBe(true)
    await page.keyboard.press('Tab')
    await mainPanel.waitFor({ state: 'hidden' })
    expect(await trigger.evaluate((button) => button === document.activeElement)).toBe(true)
    holdRefresh = false
    refresh.resolve()
    await trigger.click()
    await mainPanel.getByText('24,226.05', { exact: true }).waitFor()
    // A remounted client must recover the fresh Host preview without another billing query.
    const beforeRemount = read.mock.calls.length
    const manager = host.ctx.pluginManager
    expect(await manager.setBundleEnabled('@zaimokuza/dsh-acp-adapter', false)).toMatchObject({
      application: 'applied',
    })
    await trigger.waitFor({ state: 'hidden' })
    expect(await page.getByRole('region', { name: 'Plan and quota' }).count()).toBe(0)
    expect(await draft.textContent()).toContain('Keep this draft')
    expect(await manager.setBundleEnabled('@zaimokuza/dsh-acp-adapter', true)).toMatchObject({ application: 'applied' })
    await expectClosedMeter(72, '5-hour')
    expect(read.mock.calls.slice(beforeRemount).some(([agent, , peek]) => agent === 'beta' && peek)).toBe(true)
    await trigger.click()
    await mainPanel.getByText('24,226.05', { exact: true }).waitFor()
    expect(automaticReads.filter((agent) => agent === 'beta')).toEqual(['beta'])
    if (directDevin) {
      const manualBeforeDevin = calls.length
      await host.ctx.sessionController.selectModel({
        sessionId: SessionId(id),
        provider: 'acp-plans',
        model: 'mock-model-a',
      })
      await expectClosedMeter(48, 'Daily')
      expect(automaticReads.filter((agent) => agent === 'plans')).toEqual(['plans'])
      expect(calls).toHaveLength(manualBeforeDevin)
      await main
        .locator('[data-composer-card]')
        .first()
        .screenshot({ path: join(evidence, 'devin-automatic.png') })
    }
    await host.ctx.sessionController.selectModel({ sessionId: SessionId(id), provider: 'acp-buddy', model: buddyModel })
    await mainPanel.waitFor({ state: 'hidden' })
    await main.getByRole('button', { name: 'View usage guide', exact: true }).click()
    await mainPanel.getByRole('link', { name: 'Plan and usage (China)', exact: true }).waitFor()
    await mainPanel.getByRole('link', { name: 'Plan and usage (International)', exact: true }).waitFor()
    expect(await mainPanel.innerText()).not.toContain('Beta team')
    await main.getByRole('button', { name: 'View usage guide', exact: true }).waitFor()
    await mainPanel.getByText('CodeBuddy · Usage guide', { exact: true }).waitFor()
    expect(await mainPanel.locator('time, progress').count()).toBe(0)
    await mainPanel.getByRole('button', { name: 'Close usage guide' }).click()
    expect(read.mock.calls.some(([agent]) => agent === 'buddy')).toBe(false)
    previews.delete('plans')
    const previousAutomatic = automaticReads.length
    const previousReads = calls.length
    const detail = await openAcpPluginDetail(page)
    const row = (name: string) => detail.locator(`[data-dsh-acp-account="${name}"]`)
    const devin = row('plans')
    const toggle = devin.getByRole('button', { name: 'View plan and quota with your local Devin sign-in', exact: true })
    await toggle.waitFor()
    // The collapsed trigger belongs to this Agent, not a separate full-width setting.
    const agentCard = detail.locator('[data-dsh-acp-agent="plans"]')
    const name = agentCard.getByText('Devin', { exact: true })
    const sameRow = async () => {
      const label = required(await name.boundingBox())
      const button = required(await toggle.boundingBox())
      return (
        label.x + label.width <= button.x && Math.abs(label.y + label.height / 2 - button.y - button.height / 2) < 2
      )
    }
    await page.setViewportSize({ width: 1280, height: 900 })
    await vi.waitFor(async () => expect(await sameRow()).toBe(true))
    await page.setViewportSize({ width: 390, height: 844 })
    await vi.waitFor(async () => expect(await sameRow()).toBe(true))
    expect(await toggle.getAttribute('aria-expanded')).toBe('false')
    expect(await detail.locator('[data-dsh-acp-account-details]').count()).toBe(0)
    await row('buddy').getByRole('button', { name: 'View usage guide' }).click()
    await row('buddy').getByRole('link', { name: 'Plan and usage (China)' }).waitFor()
    expect(calls).toHaveLength(previousReads)
    await toggle.press('Enter')
    const link = devin.getByRole('link', { name: 'View Devin usage', exact: true })
    await link.waitFor()
    const content = required(await devin.locator('[data-dsh-acp-account-details]').boundingBox())
    expect(content.width).toBeCloseTo(required(await agentCard.boundingBox()).width, 0)
    expect(await agentCard.evaluate((card) => card.scrollWidth <= card.clientWidth)).toBe(true)
    expect(await link.getAttribute('href')).toBe('https://app.devin.ai/settings/usage')
    expect(await link.getAttribute('rel')).toContain('noreferrer')
    await devin.getByText(/daily and weekly quotas and any on-demand balance/).waitFor()
    expect(await devin.locator('progress').count()).toBe(0)
    expect(await devin.locator('time').count()).toBe(1)
    expect(calls.slice(previousReads)).toEqual(['plans'])
    previews.set('plans', {
      ...plan,
      provider: 'devin',
      status: 'ready',
      windows: [{ key: 'primary', minutes: 1440, remainingPercent: 48, resetsAt: null }],
    })
    holdDetails = true
    extended = true
    await devin.getByRole('button', { name: 'Refresh account information' }).click()
    await devin.getByText('Updating… Showing the last result').waitFor()
    await devin.getByText('48% remaining').waitFor()
    await devin
      .locator('[data-dsh-acp-account-details]')
      .screenshot({ path: join(evidence, 'detail-updating-390.png') })
    holdDetails = false
    detailRefresh.resolve()
    await devin.getByText('On-demand balance (USD)', { exact: true }).waitFor()
    await devin.getByText('-0.001234', { exact: true }).waitFor()
    expect(await devin.getByRole('progressbar', { name: 'Daily' }).getAttribute('value')).toBe('0')
    expect(await devin.getByRole('progressbar', { name: 'Weekly' }).getAttribute('value')).toBe('72')
    expect(await devin.getByText(/Only your plan/).count()).toBe(0)
    await link.waitFor()
    expect(calls.slice(previousReads)).toEqual(['plans', 'plans'])
    await devin.locator('[data-dsh-acp-account-details]').screenshot({ path: join(evidence, 'devin-details-390.png') })
    await toggle.click()
    expect(await devin.locator('[data-dsh-acp-account-details]').count()).toBe(0)
    const agy = row('usage')
    await agy.getByRole('button', { name: 'View plan and quota' }).click()
    await agy.getByText('The CLI did not report a quota. Remaining quota is unknown.').waitFor()
    expect(await agy.locator('progress').count()).toBe(0)
    expect(await agy.getByRole('button', { name: 'Retry' }).count()).toBe(1)
    expect(calls.slice(previousReads)).toEqual(['plans', 'plans', 'usage'])
    expect(automaticReads).toHaveLength(previousAutomatic)
    // Check transport flags outside the stub. A rejected RPC could otherwise hide an assertion failure.
    const previewed = new Set<string>()
    for (const [agent, active, peek, automatic] of read.mock.calls) {
      if (automatic) {
        expect(previewed.has(agent)).toBe(true)
        expect([active, peek]).toEqual([false, false])
      } else if (peek) {
        expect(active).toBe(false)
        previewed.add(agent)
      } else expect(active).toBe(true)
    }
    expect(errors).toEqual([])
  } finally {
    firstBeta.resolve()
    late.resolve()
    refresh.resolve()
    detailRefresh.resolve()
    restore?.()
    await browser?.close()
    await host.close()
  }
}, 120_000)

it('requires a deliberate lookup for an inferred launcher and binds each lookup to the displayed settings', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const command = join(host.workspaceCwd, process.platform === 'win32' ? 'team-agent.exe' : 'team-agent')
  const launches: string[] = []
  const spawn = host.ctx.subprocess.spawn.bind(host.ctx.subprocess)
  const agent = join(root, 'test/mock-agent/mock-agent.ts')
  // Exercise the real settings, Remote, Host and CLI protocol, substituting only the vendor executable.
  const intercept = vi.spyOn(host.ctx.subprocess, 'spawn').mockImplementation(({ argv: [exe, ...args], ...spec }) => {
    if (exe !== command) return spawn({ ...spec, argv: [exe, ...args] })
    if (args.join(' ') !== 'cli app-server') return spawn({ ...spec, argv: [exe, agent, ...args] })
    launches.push(exe)
    const replies = {
      initialize: { codexHome: host.workspaceCwd },
      'config/read': { config: { cli_auth_credentials_store: 'file' } },
      'account/read': { account: { type: 'chatgpt', planType: 'Team' } },
      'account/rateLimits/read': {
        rateLimits: { primary: { usedPercent: launches.length * 10, windowDurationMins: 300 } },
      },
    }
    const program = `
      const replies = ${JSON.stringify(replies)}
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const { id, method } = JSON.parse(line)
        if (id) console.log(JSON.stringify({ id, result: replies[method] }))
      })`
    return spawn({ ...spec, argv: [exe, '-e', program] })
  })
  try {
    copyFileSync(process.execPath, command)
    const profile = {
      name: 'Office',
      command,
      args: [],
      env: {
        HOME: host.workspaceCwd,
        CODEX_HOME: host.workspaceCwd,
        DEFAULT_AUTH_REQUEST: '',
        MODEL_PROVIDER: '',
        CODEX_CONFIG: '',
        CODEX_PATH: '',
      },
    }
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: { codex: profile } })
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    await service.health({ agentId: 'codex', recheck: true })
    const revision = required(
      host.ctx.settings.describe({ redactSecrets: true }).find((form) => form.ns === 'dsh-acp-adapter'),
    ).revision
    await expect(service.accountUsage('codex', true)).rejects.toThrow()
    await expect(service.accountUsage('codex', true, false, false, revision + 1)).rejects.toThrow()
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-codex', model: 'mock-model-a' })
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const trigger = page.getByRole('button', { name: 'View plan and quota', exact: true }).first()
    const panel = page.getByRole('region', { name: 'Plan and quota' })
    const check = { name: 'Check account information' }
    await trigger.press('Enter')
    await panel.getByRole('button', check).waitFor()
    expect(await panel.innerText()).toContain('team-agent')
    expect(await panel.innerText()).not.toContain(host.workspaceCwd)
    expect(launches).toHaveLength(0)
    const evidence = join(root, '.local/e2e-account-plan')
    mkdirSync(evidence, { recursive: true })
    await page.screenshot({ path: join(evidence, 'manual-composer.png') })
    await panel.getByRole('button', check).press('Enter')
    await panel.getByText('90% remaining').waitFor()
    await panel.getByRole('button', { name: 'Refresh account information' }).press('Enter')
    await panel.getByText('80% remaining').waitFor()
    await page.keyboard.press('Escape')
    await panel.waitFor({ state: 'hidden' })
    expect(await trigger.locator('progress').count()).toBe(0)
    await trigger.click()
    await panel.getByRole('button', check).waitFor()
    expect(await panel.locator('progress').count()).toBe(0)
    await page.keyboard.press('Escape')
    const detail = await openAcpPluginDetail(page)
    const row = (id: string) => detail.locator(`[data-dsh-acp-account="${id}"]`)
    await row('codex').getByRole('button', { name: 'View plan and quota' }).click()
    await row('codex').getByRole('button', check).waitFor()
    expect(launches).toHaveLength(2)
    await row('codex').getByRole('button', check).click()
    await row('codex').getByText('70% remaining').waitFor()
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: { codex: { ...profile, runtime: 'codex' } } })
    await row('codex').getByText('70% remaining').waitFor({ state: 'hidden' })
    await expect(service.accountUsage('codex', true, false, false, revision)).rejects.toThrow()
    await row('codex').getByRole('button', { name: 'View plan and quota' }).click()
    await row('codex').getByText('60% remaining').waitFor()
    expect(launches).toHaveLength(4)

    // A user may opt in only for a fixed-account wrapper. Editing its
    // command must remove the previous permission immediately.
    writeFileSync(join(host.workspaceCwd, 'auth.json'), 'fixture-login')
    const fixed = { ...profile, runtime: 'codex', env: { CODEX_HOME: host.workspaceCwd } }
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: { codex: fixed } })
    await row('codex').getByText('60% remaining').waitFor({ state: 'hidden' })
    const card = detail.locator('[data-dsh-acp-agent="codex"]')
    const edit = async () => {
      await card.getByRole('button', { name: 'Edit', exact: true }).click()
    }
    await edit()
    const allow = card.getByRole('checkbox', { name: 'Allow automatic quota refresh' })
    await allow.waitFor()
    expect(await allow.isChecked()).toBe(false)
    await allow.press('Space')
    expect(await allow.isChecked()).toBe(true)
    await card.getByRole('button', { name: 'Save', exact: true }).click()
    await allow.waitFor({ state: 'hidden' })
    await edit()
    await expect.poll(() => allow.isChecked()).toBe(true)
    const executable = card.getByLabel('Executable', { exact: true })
    if (!(await executable.isVisible()))
      await card.getByRole('button', { name: 'Connection settings', exact: true }).click()
    await executable.fill(command + '-other')
    expect(await allow.isChecked()).toBe(false)
  } finally {
    intercept.mockRestore()
    await browser?.close()
    await host.close()
  }
}, 90_000)
