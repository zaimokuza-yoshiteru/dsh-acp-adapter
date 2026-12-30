import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import english from '../../locale/en.json' with { type: 'json' }
import chinese from '../../locale/zh.json' with { type: 'json' }
import { en, zh } from '../../src/client/ui/locales.ts'
import { supportsLocalApprovalReview } from '../../src/contract/approval-review.ts'
import type { AcpRemoteService } from '../../src/remote/service.js'
import type { Page } from 'playwright'
import { DatabaseSync } from 'node:sqlite'
import { createAcpSidecar } from '../../src/persistence/sidecar.ts'
import { required } from './required.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { TestBrowser } from './browser.ts'
import { connectFreshWorkspace } from '#host-support'
import { launchAdapterWorld, installedAdapterDirectory, root } from './scaffold.ts'
import {
  ACP_PACKAGE,
  leavePluginDetail,
  manageAgent,
  openAcpPluginDetail,
  openNativeSettings,
  returnToConversation,
} from './plugin-panel.helpers.ts'

function waitForBoundSessionsCount(page: Page, agentId: string, count: number) {
  return page.waitForResponse(async (response) => {
    if (new URL(response.url()).pathname !== '/api/dshAcp/boundSessions') return false
    const envelope = (await response.json()) as {
      readonly result?: {
        readonly ok?: boolean
        readonly value?: { readonly agentId?: string; readonly count?: number }
      }
    }
    return (
      envelope.result?.ok === true &&
      envelope.result.value?.agentId === agentId &&
      envelope.result.value.count === count
    )
  })
}

it('schedules and cancels lossless local storage maintenance in the plugin details and runs it on reload', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    const directory = required(host.ctx.dshHomePath)('dsh-acp')
    const seed = createAcpSidecar({ root: directory })
    await host.ctx.workspaceController.create({ path: host.workspaceCwd })
    const { sessionId: session } = await host.ctx.sessionController.create({ cwd: host.workspaceCwd })
    const detail = 'original detail '.repeat(500)
    try {
      for (let revision = 0; revision < 80; revision++)
        await seed.upsertActivity({
          dshSessionId: session,
          ownerDshSessionId: session,
          promptAnchorMessageId: 'turn',
          activityId: 'tool',
          kind: 'tool',
          status: 'running',
          presentation: 'tool',
          time: revision,
          rawDetail: detail + revision,
        })
      await seed.append(session, {
        kind: 'permission',
        data: {
          phase: 'decided',
          requestId: 'request',
          toolCallId: 'tool',
          agentSessionId: 'agent',
          outcome: 'selected',
          optionId: 'allow_once',
        },
      })
    } finally {
      await seed.dispose()
    }
    const db = new DatabaseSync(join(directory, 'sidecar.sqlite'), { readOnly: true })
    try {
      expect(db.prepare('SELECT count(*) AS n FROM activity_journal WHERE detail_frame IS NOT NULL').get()?.n).toBe(80)
    } finally {
      db.close()
    }
    const archived = await host.ctx.workspaceController.archiveSession({ sessionId: session })
    expect(archived.archivedSessionIds).toContain(session)
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    const panel = await openAcpPluginDetail(page)
    await panel.getByText(en.maintenanceSettings, { exact: true }).click()
    const schedule = panel.getByRole('button', { name: en.storageSchedule })
    await schedule.click()
    await panel.getByText(en.storagePending, { exact: true }).waitFor()
    await panel.getByRole('button', { name: en.storageCancel }).click()
    await schedule.click()
    await panel.getByText(en.storagePending, { exact: true }).waitFor()
    const evidence = join(root, '.local/issue115-ui')
    mkdirSync(evidence, { recursive: true })
    await panel
      .locator('details[open]')
      .filter({ hasText: en.storageTitle })
      .screenshot({ path: join(evidence, 'scheduled.png') })
    const manager = host.ctx.pluginManager
    const plugin = required(
      (await manager.listPlugins()).find((row) => row.moduleName === '@zaimokuza/dsh-acp-adapter'),
    )
    await manager.setPluginEnabled(plugin.entryId, false)
    await manager.setPluginEnabled(plugin.entryId, true)
    const reclaimedBytes = await vi.waitFor(
      async () => {
        const remote = required(host.ctx.get('dshAcp')) as AcpRemoteService
        const usage = await remote.storageUsage()
        expect(usage.state).toBe('completed')
        return usage.reclaimedBytes
      },
      { timeout: 15000 },
    )
    await host.ctx.workspaceController.unarchiveSession({ sessionId: session })
    const check = createAcpSidecar({ root: directory })
    try {
      const rows = await check.activityPage(session, 0, 100)
      expect(rows.map((row) => row.rawDetail)).toEqual(Array.from({ length: 80 }, (_, i) => detail + i))
      expect((await check.list(session)).map((row) => row.kind)).toContain('permission')
    } finally {
      await check.dispose()
    }
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await page.reload()
    const after = await openAcpPluginDetail(page, 'zh')
    await after.getByText(zh.maintenanceSettings, { exact: true }).click()
    await after.getByText(reclaimedBytes > 0 ? /上次整理释放了/ : zh.storageNoSavings).waitFor()
    const storagePanel = after.locator('details[open]').filter({ hasText: zh.storageTitle })
    const expectMaintenanceLayout = async () => {
      expect(await storagePanel.locator('section').count()).toBe(1)
      expect(await storagePanel.getByRole('region', { name: zh.storageTitle, exact: true }).count()).toBe(1)
      const layout = await storagePanel.evaluate((panel) => {
        const title = panel.querySelector('summary > span')!.getBoundingClientRect()
        const help = panel.querySelector('section > p')!.getBoundingClientRect()
        const usage = panel.querySelector('section span[role="status"]')!.getBoundingClientRect()
        const action = panel.querySelector('section button')!.getBoundingClientRect()
        return {
          left: title.left,
          description: help.left,
          usage: usage.left,
          right: panel.getBoundingClientRect().right,
          action: action.right,
          before: help.top - title.bottom,
          after: Math.min(usage.top, action.top) - help.bottom,
          gap: action.top >= usage.bottom ? action.top - usage.bottom : action.left - usage.right,
        }
      })
      expect(layout.description).toBeCloseTo(layout.left, 0)
      expect(layout.usage).toBeCloseTo(layout.left, 0)
      expect(layout.action).toBeCloseTo(layout.right, 0)
      expect(layout.before).toBeGreaterThanOrEqual(7)
      expect(layout.after).toBeGreaterThanOrEqual(7)
      expect(layout.gap).toBeGreaterThanOrEqual(7)
    }
    await expectMaintenanceLayout()
    await storagePanel.screenshot({ path: join(evidence, 'completed.png'), animations: 'disabled' })
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('[data-sidebar-collapsed="true"]').waitFor()
    await expect.poll(() => after.evaluate((el) => el.clientWidth)).toBeGreaterThan(300)
    expect(await storagePanel.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
    await expectMaintenanceLayout()
    await storagePanel.screenshot({ path: join(evidence, 'completed-narrow.png'), animations: 'disabled' })
    await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
    await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
    await storagePanel.screenshot({ path: join(evidence, 'completed-dark.png'), animations: 'disabled' })
  } finally {
    await browser?.close()
    await host.close()
  }
}, 120_000)

it('edits and removes exact OpenCode project tool permissions in native settings', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    // The editor only needs a launch shape. A missing executable keeps this scenario offline.
    const profile = { name: 'OpenCode', command: join(host.workspaceCwd, 'opencode'), args: ['acp'], env: {} }
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: { work: profile } })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    const detail = await openAcpPluginDetail(page)
    const open = async () => {
      await manageAgent(detail, 'Edit')
      await detail.getByText(en.openCodeProjectPermissions, { exact: true }).click()
    }
    const readSettings = () => host.ctx.settings.describe().find((row) => row.ns === 'dsh-acp-adapter')?.value
    const rowOne = detail.getByLabel('DSH MCP tool name (rule 1)', { exact: true })
    await open()
    await detail.getByText(/OpenCode keeps its native permissions/).waitFor()
    expect(await rowOne.count()).toBe(0)
    await detail.getByRole('button', { name: en.addOpenCodeProjectTool }).click()
    await detail.getByLabel('Project directory (rule 1)', { exact: true }).fill(host.workspaceCwd)
    await rowOne.fill('todo*')
    await detail.getByText(en.errorOpenCodeProjectTool, { exact: true }).waitFor()
    await rowOne.fill('todo_write')
    await detail.getByRole('button', { name: en.addOpenCodeProjectTool }).click()
    const other = join(host.workspaceCwd, 'other')
    await detail.getByLabel('Project directory (rule 2)', { exact: true }).fill(other)
    await detail.getByLabel('DSH MCP tool name (rule 2)', { exact: true }).fill('grep')
    const evidence = join(root, '.local/plugin-panel')
    mkdirSync(evidence, { recursive: true })
    await page.screenshot({ path: join(evidence, 'opencode-project-tools.png'), animations: 'disabled' })
    await detail.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(readSettings).toMatchObject({
      agents: {
        work: {
          openCodeProjectTools: [
            { directory: host.workspaceCwd, tool: 'todo_write' },
            { directory: other, tool: 'grep' },
          ],
        },
      },
    })
    await open()
    expect(await rowOne.inputValue()).toBe('todo_write')
    await detail.getByRole('button', { name: 'Remove rule 1', exact: true }).click()
    expect(await rowOne.inputValue()).toBe('grep')
    await detail.getByRole('button', { name: 'Remove rule 1', exact: true }).click()
    await detail.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(readSettings).not.toHaveProperty('agents.work.openCodeProjectTools')
  } finally {
    await browser?.close()
    await host.close()
  }
})

it('hosts ACP configuration on the native bundle detail page', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const evidence = join(root, '.local/plugin-panel')
  const errors: string[] = []
  const originalName =
    'Panel-fixture-with-a-very-long-unbroken-agent-display-name-to-check-natural-wrapping-and-horizontal-overflow'
  mkdirSync(evidence, { recursive: true })
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        devin: {
          name: originalName,
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'devin' },
        },
      },
    })
    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
    })
    const page = await newEnglishPage(browser)
    page.on('pageerror', (error) => errors.push(`pageerror: ${error.message}`))
    page.on('console', (message) => {
      if (message.type() === 'error') errors.push(`console: ${message.text()}`)
    })
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)

    const nativeSettings = await openNativeSettings(page)
    expect(await nativeSettings.getByRole('button', { name: 'ACP adapter', exact: true }).count()).toBe(0)
    await nativeSettings.getByRole('button', { name: 'Close', exact: true }).click()

    const detail = await openAcpPluginDetail(page)
    const iconSource = `data:image/svg+xml;base64,${readFileSync(join(root, 'icon.svg')).toString('base64')}`
    const artwork = detail.locator('img').filter({ visible: true }).first()
    await expect.poll(() => artwork.getAttribute('src')).toBe(iconSource)
    await expect
      .poll(() => artwork.evaluate((image: HTMLImageElement) => image.complete && image.naturalWidth > 0))
      .toBe(true)
    await detail.locator('p').getByText(english.meta.description, { exact: true }).waitFor()
    await detail.getByRole('heading', { name: 'Agent configuration', exact: true }).waitFor()
    const panel = detail.locator('[data-dsh-acp-panel]')
    await panel.getByText(/Panel-fixture-with-a-very-long-unbroken-agent-display-name/, { exact: false }).waitFor()
    expect(await panel.count()).toBe(1)
    await expect.poll(() => panel.getByRole('button', { name: 'Re-check', exact: true }).count()).toBe(1)
    expect(await panel.getByRole('button', { name: 'Check all Agents', exact: true }).count()).toBe(0)
    expect(await detail.getByRole('heading', { name: 'ACP adapter', exact: true }).count()).toBe(1)
    expect(await panel.getByRole('heading', { name: 'ACP adapter', exact: true }).count()).toBe(0)
    const version = JSON.parse(readFileSync(join(installedAdapterDirectory, 'package.json'), 'utf8')).version as string
    expect(await detail.getByText(`v${version}`, { exact: true }).count()).toBe(1)
    expect(await panel.getByText(`v${version}`, { exact: true }).count()).toBe(0)
    await panel.getByText(en.sessionSettings, { exact: true }).click()
    await panel.getByRole('combobox', { name: en.delegationInput, exact: true }).selectOption('team')
    // The controlled select reverts until the Host has acknowledged its revision.
    // Wait for the visible summary before changing a second field in that namespace.
    await panel.locator('summary').getByText(en.delegationTeam, { exact: true }).waitFor()
    const follow = panel.getByRole('switch', { name: en.delegationFollowMode, exact: true })
    await follow.click()
    await expect.poll(() => follow.getAttribute('aria-checked')).toBe('true')
    const readAdapterSettings = () => host.ctx.settings.describe().find((row) => row.ns === 'dsh-acp-adapter')?.value
    await expect.poll(readAdapterSettings).toMatchObject({ delegationInteraction: 'team', followParentMode: true })
    const expanded = panel.getByRole('switch', { name: en.expandAgentSettings, exact: true })
    expect(await expanded.getAttribute('aria-checked')).toBe('false')
    await expanded.click()
    await expect.poll(() => expanded.getAttribute('aria-checked')).toBe('true')
    await expanded.click()
    await expect.poll(() => expanded.getAttribute('aria-checked')).toBe('false')
    const components = detail.locator('[data-plugin-row]')
    await components.getByText('dsh-acp-adapter', { exact: true }).waitFor()
    expect(await components.count()).toBe(1)
    expect(await detail.getByText('preset-acp-adapter', { exact: true }).count()).toBe(0)
    expect((await host.ctx.agentPresets.list()).some(({ id }) => id === 'acp-adapter')).toBe(false)
    await panel.getByText(en.maintenanceSettings, { exact: true }).click()
    await panel.getByText(en.storageDescription, { exact: true }).waitFor()
    expect(await panel.getByRole('combobox', { name: 'Legacy ACP mode' }).count()).toBe(0)
    await panel.getByText(en.maintenanceSettings, { exact: true }).click()
    await panel.getByText(en.approvalSettings, { exact: true }).click()
    const approval = panel.getByRole('switch', { name: 'AI approval', exact: true })
    await approval.waitFor()
    expect(await approval.getAttribute('aria-checked')).toBe('false')
    expect(await approval.isDisabled()).toBe(true)
    const supportsReview = supportsLocalApprovalReview(process.platform)
    await panel.getByText(supportsReview ? en.reviewCatalogEmpty : en.aiApprovalUnavailable, { exact: true }).waitFor()
    expect(await approval.count()).toBe(1)
    expect(await panel.getByRole('button', { name: 'Default DSH tool approval', exact: true }).count()).toBe(0)
    await host.ctx.settings.mutate('dsh-acp-adapter', [{ op: 'set', path: ['aiApproval'], value: true }])
    await expect.poll(() => approval.getAttribute('aria-checked')).toBe('true')
    await approval.click()
    await expect
      .poll(() => host.ctx.settings.describe().find((row) => row.ns === 'dsh-acp-adapter')?.value)
      .toMatchObject({ aiApproval: false })
    await page.screenshot({ path: join(evidence, 'light.png'), fullPage: true, animations: 'disabled' })

    const card = panel.locator('[data-dsh-acp-agent="devin"]')
    await manageAgent(panel, 'Edit')
    const name = detail.getByLabel('Display name', { exact: true })
    expect(await name.inputValue()).toBe(originalName)
    await name.fill('Unsaved name')
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
    await manageAgent(panel, 'Edit')
    expect(await name.inputValue()).toBe(originalName)
    await name.fill('')
    await panel.getByRole('button', { name: 'Save', exact: true }).click()
    await detail.getByText('Display name must not be empty.', { exact: true }).waitFor()
    const savedName = originalName + '-saved'
    await name.fill(savedName)
    await page.screenshot({ path: join(evidence, 'edit.png'), fullPage: true, animations: 'disabled' })
    await detail.getByText(en.profileExecutionPreferences, { exact: true }).click()
    await detail.getByLabel(en.delegatedNativeMode, { exact: true }).fill('plan')
    await detail.getByLabel('read', { exact: true }).check()
    await detail.getByLabel(en.nativeFileWorkspaces, { exact: true }).fill(host.workspaceCwd)
    const restoredWrites = detail.getByRole('checkbox', { name: en.allowUnobservedRestoredWrites, exact: true })
    expect(await restoredWrites.isChecked()).toBe(false)
    await restoredWrites.check()
    await panel.getByRole('button', { name: 'Save', exact: true }).click()
    await expect.poll(readAdapterSettings).toMatchObject({
      agents: {
        devin: {
          delegatedMode: 'plan',
          nativeFileTools: ['read'],
          nativeFileWorkspaces: [host.workspaceCwd],
          allowUnobservedRestoredWrites: true,
        },
      },
    })
    await page.getByRole('alert').filter({ hasText: 'Saved' }).waitFor()
    await leavePluginDetail(detail)
    await page.getByRole('alert').filter({ hasText: 'Saved' }).waitFor()
    await returnToConversation(page)
    await openAcpPluginDetail(page)
    await card.getByText(savedName, { exact: true }).waitFor()
    await manageAgent(panel, 'Edit')
    await detail.getByText(en.profileExecutionPreferences, { exact: true }).click()
    expect(await detail.getByLabel(en.delegatedNativeMode, { exact: true }).inputValue()).toBe('plan')
    expect(await detail.getByLabel('read', { exact: true }).isChecked()).toBe(true)
    expect(await restoredWrites.isChecked()).toBe(true)
    await restoredWrites.uncheck()
    await panel.getByRole('button', { name: 'Save', exact: true }).click()
    await expect
      .poll(readAdapterSettings)
      .toMatchObject({ agents: { devin: { allowUnobservedRestoredWrites: false } } })
    await card.waitFor()

    await panel.getByRole('button', { name: 'Add Agent', exact: true }).click()
    const menu = page.getByRole('menu')
    await menu.waitFor()
    await page.screenshot({ path: join(evidence, 'menu.png'), fullPage: true, animations: 'disabled' })
    await page.keyboard.press('Escape')
    await menu.waitFor({ state: 'hidden' })

    await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
    await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
    await page.screenshot({ path: join(evidence, 'dark.png'), fullPage: true, animations: 'disabled' })

    // DSH switches from side-by-side to list/detail at 767px. Going back
    // preserves the active editor, and the keyboard returns to the selected item.
    const entry = page.locator(`[data-plugin-package="${ACP_PACKAGE}"]`).getByRole('button')
    const back = page.getByRole('button', { name: 'Back to plugins', exact: true })
    await page.setViewportSize({ width: 768, height: 900 })
    await entry.waitFor({ state: 'visible' })
    expect(await entry.getAttribute('aria-current')).toBe('page')
    await panel.waitFor({ state: 'visible' })
    expect(await back.count()).toBe(0)
    await page.screenshot({ path: join(evidence, 'two-column-768.png'), animations: 'disabled' })
    await manageAgent(panel, 'Edit')
    const displayName = panel.getByLabel('Display name', { exact: true })
    await displayName.fill('Unsaved compact draft')
    await page.setViewportSize({ width: 767, height: 900 })
    await back.click()
    await entry.waitFor({ state: 'visible' })
    expect(await detail.isVisible()).toBe(false)
    expect(await entry.evaluate((button) => button === document.activeElement)).toBe(true)
    await page.keyboard.press('Enter')
    await displayName.waitFor({ state: 'visible' })
    expect(await displayName.inputValue()).toBe('Unsaved compact draft')
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
    await card.waitFor()

    for (const width of [420, 390]) {
      await page.setViewportSize({ width, height: 900 })
      await page.locator('[data-sidebar-collapsed="true"]').waitFor()
      await expect.poll(() => detail.evaluate((element) => element.clientWidth)).toBeGreaterThan(300)
      const geometry = await detail.evaluate((element) => {
        const rows = [element, ...Array.from(element.querySelectorAll<HTMLElement>('*'))]
          .map((node) => {
            const rect = node.getBoundingClientRect()
            return {
              tag: node.tagName,
              className: typeof node.className === 'string' ? node.className : '',
              text: (node.textContent ?? '').slice(0, 120),
              clientWidth: node.clientWidth,
              scrollWidth: node.scrollWidth,
              left: Math.round(rect.left),
              right: Math.round(rect.right),
            }
          })
          .filter(
            (row) =>
              row.scrollWidth > row.clientWidth + 1 || row.left < 0 || row.right > document.documentElement.clientWidth,
          )
        return {
          detail: { clientWidth: element.clientWidth, scrollWidth: element.scrollWidth },
          document: {
            clientWidth: document.documentElement.clientWidth,
            scrollWidth: document.documentElement.scrollWidth,
          },
          offenders: rows,
        }
      })
      writeFileSync(join(evidence, `narrow-${width}-geometry.json`), JSON.stringify(geometry, null, 2))
      await page.screenshot({
        path: join(evidence, `narrow-${width}-before-assert.png`),
        fullPage: true,
        animations: 'disabled',
      })
      // Native source facts own their overflow. Check the
      // detail's viewport bounds and keep strict checks for the adapter surface.
      const detailBounds = await detail.boundingBox()
      expect(detailBounds).not.toBeNull()
      expect(detailBounds!.x).toBeGreaterThanOrEqual(0)
      expect(detailBounds!.x + detailBounds!.width).toBeLessThanOrEqual(width)
      expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
      expect(
        await panel.locator('button:visible').evaluateAll((buttons) =>
          buttons.every((button) => {
            const rect = button.getBoundingClientRect()
            return rect.width > 0 && rect.left >= 0 && rect.right <= innerWidth
          }),
        ),
      ).toBe(true)
      expect(
        await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth),
      ).toBe(true)
      await page.screenshot({ path: join(evidence, `narrow-${width}.png`), fullPage: true, animations: 'disabled' })
    }

    await manageAgent(panel, 'Edit')
    await name.fill('Draft that must survive removal')
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: {} })
    await panel.getByText(en.draftStale, { exact: true }).waitFor()
    expect(await name.inputValue()).toBe('Draft that must survive removal')
    expect(await panel.getByRole('button', { name: 'Save', exact: true }).isDisabled()).toBe(true)
    await panel.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(await panel.getByRole('button', { name: 'Add Agent', exact: true }).isEnabled()).toBe(true)
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        devin: {
          name: '面板预览 Agent',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'devin' },
        },
      },
    })
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    await page.setViewportSize({ width: 1280, height: 900 })
    await page.reload()
    const chineseDetail = await openAcpPluginDetail(page, 'zh')
    const chinesePanel = chineseDetail.locator('[data-dsh-acp-panel]')
    await chinesePanel.getByRole('heading', { name: 'Agent 配置', exact: true }).waitFor()
    await chinesePanel.getByText(zh.approvalSettings, { exact: true }).click()
    const aiApproval = chinesePanel.getByRole('switch', { name: 'AI 审批', exact: true })
    await aiApproval.waitFor()
    expect(await aiApproval.getAttribute('aria-checked')).toBe('false')
    expect(await aiApproval.isDisabled()).toBe(true)
    await chinesePanel
      .getByText(supportsReview ? zh.reviewCatalogEmpty : zh.aiApprovalUnavailable, { exact: true })
      .waitFor()
    expect(await aiApproval.count()).toBe(1)
    await chineseDetail.locator('p').getByText(chinese.meta.description, { exact: true }).waitFor()
    expect(await chineseDetail.locator('img').first().getAttribute('src')).toBe(iconSource)
    await page.screenshot({ path: join(evidence, 'normal-zh.png'), fullPage: true, animations: 'disabled' })
    expect(errors).toEqual([])
  } finally {
    await browser?.close()
    await host.close()
  }
}, 120_000)

it('ignores stale bound-session counts after cancelling, switching agents, and unmounting', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const errors: string[] = []
  const pending: Array<{
    readonly agentId: string
    readonly resolve: (value: { readonly agentId: string; readonly count: number }) => void
    readonly returned: Promise<{ readonly agentId: string; readonly count: number }>
  }> = []
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        devin: {
          name: 'Devin fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'devin' },
        },
        codex: {
          name: 'Codex fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'codex' },
        },
      },
    })
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    vi.spyOn(service, 'boundSessions').mockImplementation((agentId) => {
      let resolve!: (value: { readonly agentId: string; readonly count: number }) => void
      const returned = new Promise<{ readonly agentId: string; readonly count: number }>((finish) => {
        resolve = finish
      })
      pending.push({ agentId, resolve, returned })
      return returned
    })

    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
    })
    const page = await newEnglishPage(browser)
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const detail = await openAcpPluginDetail(page)
    const devin = detail.locator('[data-dsh-acp-agent="devin"]')
    const codex = detail.locator('[data-dsh-acp-agent="codex"]')
    await detail.getByRole('button', { name: 'Check all Agents', exact: true }).waitFor()

    await manageAgent(devin, 'Delete')
    await expect.poll(() => pending.length).toBe(1)
    await devin.getByText(en.removeChecking, { exact: true }).waitFor()
    const confirm = devin.getByRole('button', { name: en.confirmRemoveAgent })
    expect(await confirm.isDisabled()).toBe(true)
    await devin.getByRole('button', { name: 'Cancel', exact: true }).click()

    // Reopen the same card. Resolve request two first, then the cancelled
    // request one; the newer count must remain visible.
    await manageAgent(devin, 'Delete')
    await expect.poll(() => pending.length).toBe(2)
    expect(pending.map((request) => request.agentId)).toEqual(['devin', 'devin'])
    pending[1]!.resolve({ agentId: 'devin', count: 23 })
    await devin.getByText(/23 existing sessions/).waitFor()
    expect(await confirm.isEnabled()).toBe(true)
    const firstResponse = waitForBoundSessionsCount(page, 'devin', 11)
    pending[0]!.resolve({ agentId: 'devin', count: 11 })
    await pending[0]!.returned
    await firstResponse
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await devin.getByText(/23 existing sessions/).waitFor()
    expect(await devin.getByText(/11 existing sessions/).count()).toBe(0)

    await devin.getByRole('button', { name: 'Cancel', exact: true }).click()
    await manageAgent(devin, 'Delete')
    await expect.poll(() => pending.length).toBe(3)
    await devin.getByRole('button', { name: 'Cancel', exact: true }).click()
    await manageAgent(codex, 'Delete')
    await expect.poll(() => pending.length).toBe(4)
    pending[3]!.resolve({ agentId: 'codex', count: 31 })
    await codex.getByText(/31 existing sessions/).waitFor()
    const switchedResponse = waitForBoundSessionsCount(page, 'devin', 17)
    pending[2]!.resolve({ agentId: 'devin', count: 17 })
    await pending[2]!.returned
    await switchedResponse
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    await codex.getByText(/31 existing sessions/).waitFor()
    expect(await codex.getByText(/17 existing sessions/).count()).toBe(0)

    await codex.getByRole('button', { name: 'Cancel', exact: true }).click()
    await manageAgent(devin, 'Delete')
    await expect.poll(() => pending.length).toBe(5)
    pending[4]!.resolve({ agentId: 'codex', count: 0 })
    await devin.getByText(en.removeUnknown, { exact: true }).waitFor()
    expect(await confirm.isEnabled()).toBe(true)
    await devin.getByRole('button', { name: 'Retry', exact: true }).click()
    await expect.poll(() => pending.length).toBe(6)
    expect(await confirm.isDisabled()).toBe(true)
    await leavePluginDetail(detail)
    const unmountedResponse = waitForBoundSessionsCount(page, 'devin', 45)
    pending[5]!.resolve({ agentId: 'devin', count: 45 })
    await pending[5]!.returned
    await unmountedResponse
    await page.evaluate(
      () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
    )
    expect(errors).toEqual([])
  } finally {
    await browser?.close()
    await host.close()
  }
}, 120_000)
