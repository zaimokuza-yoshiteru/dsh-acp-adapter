import { openMemberSettings, closeMemberSettings, memberSettingsPane, openNativeMembers } from './native-team-ui.ts'
import { activityRow } from './session-panel.ts'
import { treeMembers } from './subagent-tree.ts'
import type { AcpRemoteService } from '../../src/remote/service.js'
import { required } from './required.ts'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { it, expect, vi } from 'vitest'
import { join } from 'node:path'
import { appendFileSync, copyFileSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import { installTeamFixtureApprovals, teamMemberSetupSteps } from './team-fixture-approval.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'

it('renders the native delegation pane without duplicate member cards at narrow and desktop widths', async () => {
  let hostToClose: Awaited<ReturnType<typeof launchAdapterWorld>> | undefined
  let browser!: TestBrowser
  let passed = false
  const drivers: ReturnType<typeof installTeamFixtureApprovals>[] = []
  let evidencePage: Awaited<ReturnType<typeof newEnglishPage>> | undefined
  const screenshotDir = process.env.DSH_E2E_SCREENSHOTS
  const browserName = process.env.DSH_E2E_ELECTRON ? 'electron' : (process.env.DSH_E2E_BROWSER_CHANNEL ?? 'default')
  const failureDir = join(root, '.local/e2e-failures/team-card-layout', browserName)
  const stagePath = join(failureDir, 'team-card-layout.stage.log')
  let stage = 'launch host'
  let localeTheme = 'initial'
  const setStage = (nextStage: string) => {
    stage = nextStage
    mkdirSync(failureDir, { recursive: true })
    appendFileSync(stagePath, `${new Date().toISOString()} stage: ${stage}; locale/theme: ${localeTheme}\n`)
  }
  mkdirSync(failureDir, { recursive: true })
  rmSync(stagePath, { force: true })
  try {
    setStage('launch host')
    const host = await launchAdapterWorld({ teams: true })
    hostToClose = host
    setStage('host launched')
    setStage('configure fixture')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      delegationInteraction: 'interactive',
      agents: {
        devin: {
          name: 'Layout fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'devin',
            MOCK_MCP_HTTP: '1',
            MOCK_SESSION_NEW_DELAY_MS: '2500',
          },
        },
      },
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === 'acp-devin')).toBe(true))
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-devin', model: 'mock-model-a' })
    setStage('launch browser')
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    evidencePage = page
    page.setDefaultTimeout(10_000)
    setStage('load app')
    await page.goto(host.authenticatedUrl)
    setStage('connect workspace')
    await connectFreshWorkspace(page, host.workspaceCwd)
    const names = [
      [
        'worker-deepseek-harness',
        'Owner worker for reference/deepseek-harness (DSH agent harness, TypeScript monorepo). Review native message rendering and plugin compatibility.',
      ],
      [
        'worker-deer-flow',
        'Owner worker for reference/deer-flow (Python LangGraph + Node frontend). Review streaming, tools and approval boundaries.',
      ],
    ] as const
    const bootstrap = installTeamFixtureApprovals(host, {
      initialPrompt: 'E2E_TEAM_LAYOUT',
      entries: [
        { owner: 'lead', callId: 'team-1', tool: 'list_agents', args: {} },
        ...names.map(([name, description], index) => ({
          owner: 'lead',
          callId: `team-${index + 2}`,
          tool: 'subagent',
          args: { name, description, prompt: 'E2E_TEAM_MEMBER calculate 1+1' },
        })),
        ...names.flatMap(([name]) => teamMemberSetupSteps(name)),
      ],
    })
    drivers.push(bootstrap)
    setStage('send fixture message')
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'E2E_TEAM_LAYOUT')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    setStage('wait for fixture response')
    await page.getByText('E2E_TEAM_LAYOUT_READY', { exact: true }).waitFor()
    const approvals = page.locator('[data-acp-team-approvals]')
    // The lead's marker only confirms spawn requests. Each child still has its own ACP startup.
    setStage('wait for teammate approvals')
    await expect.poll(() => approvals.locator('[data-team-pending-member]').count(), { timeout: 30_000 }).toBe(2)
    bootstrap.finish()
    const lead = bootstrap.root()
    const notices = installTeamFixtureApprovals(host, {
      root: lead,
      entries: [
        { owner: 'lead', callId: 'team-1', tool: 'list_agents', args: {}, optional: true },
        { owner: 'lead', callId: 'team-1', tool: 'list_agents', args: {}, optional: true },
      ],
    })
    drivers.push(notices)
    const members = (await treeMembers(host.ctx, lead)).filter((m) => m.role === 'teammate')
    const memberIds = new Set<string>(members.map((member) => member.id))
    const pendingShells = acpPermissionAudit(host, 'asked').filter(
      (entry) => memberIds.has(entry.sessionId) && entry.data.toolCall.toolCallId === 'member-shell',
    )
    expect(pendingShells).toHaveLength(2)
    expect(new Set(pendingShells.map((entry) => entry.sessionId)).size).toBe(2)
    setStage('reject teammate approvals')
    await approvals.getByRole('button', { name: 'Reject all', exact: true }).click()
    setStage('wait for teammate sessions to stop')
    // A stale snapshot can precede process teardown; join the owning activations before checking writability.
    await host.ctx.subagents.waitForTreeWork(lead)
    expect(
      await Promise.all(
        members.map(async (m) => {
          const snapshot = await (host.ctx.get('dshAcp') as AcpRemoteService).agentSessionSnapshot(m.id)
          return { freshness: snapshot.freshness, modeWritable: snapshot.modeWritable }
        }),
      ),
    ).toEqual([
      { freshness: 'stale', modeWritable: true },
      { freshness: 'stale', modeWritable: true },
    ])
    await lead.whenIdle()
    notices.finish()
    for (const pending of pendingShells) {
      const decided = required(
        acpPermissionAudit(host, 'decided').find((entry) => entry.data.requestId === pending.data.requestId),
      )
      expect(decided.sessionId).toBe(pending.sessionId)
      expect(decided.data).toMatchObject({
        toolCallId: 'member-shell',
        outcome: 'selected',
        optionId: 'deny',
        selectedOptionKind: 'reject_once',
        decisionVia: 'native-approval',
      })
    }

    const savedModels = () =>
      host.ctx.settings.describe().find((item) => item.ns === 'subagent-model-selection-settings')?.value
    const defaults = structuredClone(savedModels())
    expect(defaults).toBeDefined()
    const panel = memberSettingsPane(page)
    setStage('open delegation through native model menu')
    const scrollEvidence: unknown[] = []
    for (const [locale, theme] of [
      ['en', 'light'],
      ['en', 'dark'],
      ['zh', 'light'],
      ['zh', 'dark'],
    ] as const) {
      localeTheme = `${locale}.${theme}`
      await host.ctx.settings.replace('locale', { preference: locale })
      await host.ctx.settings.replace('ui-theme', { preference: theme })
      await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe(theme)
      for (const width of [1440, 390]) {
        setStage(`verify settings and menus ${width}px (${localeTheme})`)
        await page.setViewportSize({ width, height: 640 })

        await openMemberSettings(page)
        const modelLink = panel.getByRole('button', {
          name: locale === 'en' ? /Plugins → Subagent/ : /插件 → 子智能体/,
        })
        await modelLink.waitFor()
        const aside = panel.getByRole('combobox', {
          name: locale === 'en' ? 'Open a member in the sidebar' : '在侧边栏打开成员会话',
          exact: true,
        })
        await aside.waitFor()
        expect(await panel.locator('[data-acp-managed-member], [data-acp-member-model]').count()).toBe(0)
        expect(await panel.getByRole('button', { name: /Interrupt all|中断所有/ }).count()).toBe(0)
        expect(await panel.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
        const input = panel.getByRole('combobox', {
          name: locale === 'en' ? 'When human input is needed' : '需要人工时',
          exact: true,
        })
        expect(await input.inputValue()).toBe('')
        const layout = await input.evaluate((select: HTMLSelectElement) => {
          const style = getComputedStyle(select)
          const canvas = select.ownerDocument.createElement('canvas').getContext('2d')!
          canvas.font = style.font
          return {
            width: select.clientWidth - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight),
            longest: Math.max(...Array.from(select.options, (option) => canvas.measureText(option.text).width)),
            selected: select.selectedOptions[0]?.text,
          }
        })
        expect(layout.selected).toBe(locale === 'en' ? 'Global · Lead and members' : '沿用全局设置 · Lead 和成员')
        expect(layout.width).toBeGreaterThanOrEqual(layout.longest + 12)

        const bounds = required(await page.locator('[data-model-menu]').boundingBox())
        expect(bounds.x).toBeGreaterThanOrEqual(0)
        expect(bounds.x + bounds.width).toBeLessThanOrEqual(width)
        await aside.scrollIntoViewIfNeeded()
        scrollEvidence.push({ locale, theme, width, bounds, layout })
        if (screenshotDir !== undefined) {
          mkdirSync(screenshotDir, { recursive: true })
          await page.screenshot({
            path: join(screenshotDir, `team-settings.${locale}.${theme}.${width}.png`),
            fullPage: true,
            animations: 'disabled',
          })
        }

        await closeMemberSettings(page)
      }
    }
    if (screenshotDir !== undefined)
      writeFileSync(join(screenshotDir, 'team-settings.scroll-geometry.json'), JSON.stringify(scrollEvidence, null, 2))
    await closeMemberSettings(page)
    await page.setViewportSize({ width: 1440, height: 800 })
    const native = await openNativeMembers(page)
    for (const [name, description] of names) {
      const member = required(members.find((entry) => entry.name === name))
      const row = activityRow(native, 'subagents', member.id)
      await row.getByText(description, { exact: true }).waitFor()
    }

    expect(await native.locator('[data-acp-team-management]').count()).toBe(0)
    await openMemberSettings(page)
    const choices = panel.getByRole('combobox', { name: '在侧边栏打开成员会话', exact: true })
    await choices.waitFor()
    for (const [name] of names) expect(await choices.locator('option').allTextContents()).toContain(name)
    await choices.selectOption({ label: names[1][0] })
    const target = required(members.find((entry) => entry.name === names[1][0]))
    await page.locator(`[data-sidebar-chat] [data-conversation-session="${target.id}"]`).waitFor()
    setStage('check read-only navigation to native Subagent model settings')
    const composer = page.locator(`[data-conversation-session="${lead.id}"] [data-composer-card]:visible`)
    await composer.getByRole('button', { name: /^选择模型/ }).click()
    await page.locator('[data-model-menu-pane="acp-delegation"]').click()
    await panel.getByRole('button', { name: /插件 → 子智能体/ }).click()
    const plugins = page.locator('[data-plugin-panel]')
    await plugins.getByRole('button', { name: '查看 子智能体', exact: true }).click()
    await plugins.getByRole('button', { name: /^子智能体默认模型/ }).waitFor()
    await plugins.getByRole('switch', { name: '允许 Agent 为子智能体选择模型' }).waitFor()
    expect(savedModels()).toEqual(defaults)
    if (screenshotDir)
      await page.screenshot({ path: join(screenshotDir, 'team-native-model-settings.zh.png'), animations: 'disabled' })
    setStage('test assertions passed')
    passed = true
  } catch (error) {
    const failedStage = stage
    setStage('capture failure diagnostics')
    mkdirSync(failureDir, { recursive: true })
    const failureDetails = await Promise.all([
      evidencePage
        ?.locator('body')
        .innerText()
        .catch((cause) => `Could not read page text: ${String(cause)}`) ?? Promise.resolve('No page was created'),
      evidencePage
        ?.locator('[data-acp-delegation]')
        .count()
        .catch(() => -1) ?? Promise.resolve(-1),
      evidencePage
        ?.locator('[data-model-menu-pane="acp-delegation"]')
        .count()
        .catch(() => -1) ?? Promise.resolve(-1),
      evidencePage
        ?.getByRole('menu')
        .count()
        .catch(() => -1) ?? Promise.resolve(-1),
    ])
    writeFileSync(
      join(failureDir, 'team-card-layout.failure.log'),
      [
        `stage: ${failedStage}`,
        `locale/theme: ${localeTheme}`,
        `error: ${String(error)}`,
        `team panel count: ${failureDetails[1]}`,
        `model trigger count: ${failureDetails[2]}`,
        `menu count: ${failureDetails[3]}`,
        'page text:',
        failureDetails[0],
      ].join('\n'),
    )
    await evidencePage
      ?.screenshot({ path: join(failureDir, 'team-card-layout.failure.png'), fullPage: true })
      .catch(() => undefined)
    throw error
  } finally {
    setStage('close browser')
    try {
      for (const driver of drivers) driver.dispose()
      await browser?.close()
    } finally {
      setStage('close host')
      await hostToClose?.close()
    }
    setStage('teardown complete')
    if (passed) {
      if (screenshotDir !== undefined) {
        mkdirSync(screenshotDir, { recursive: true })
        copyFileSync(stagePath, join(screenshotDir, 'team-card-layout.stages.log'))
      }
      rmSync(stagePath, { force: true })
    }
  }
})
