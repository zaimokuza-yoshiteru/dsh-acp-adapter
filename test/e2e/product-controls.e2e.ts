import {
  waitForTeamReady,
  waitForMemberActions,
  openMemberSettings,
  closeMemberSettings,
  memberSettingsPane,
  openNativeMembers,
  openNativeMemberAside,
} from './native-team-ui.ts'
import { activityRow } from './session-panel.ts'
import { treeMembers } from './subagent-tree.ts'
import { basename, dirname, join } from 'node:path'
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { expect, it, vi } from 'vitest'
import type { Page } from 'playwright'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { TestBrowser } from './browser.ts'
import type { AcpRemoteService } from '../../src/remote/service.js'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import { required, requiredProjection } from './required.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { installTeamFixtureApprovals, teamMemberSetupSteps, teamStartSteps } from './team-fixture-approval.ts'

/** A lead can set and reset the policy before creating a member. */
async function expectRootMemberSettings(page: Page): Promise<void> {
  const pane = await openMemberSettings(page)
  const policy = pane.getByRole('combobox', { name: /When human input is needed/ })
  await policy.waitFor()
  expect(await policy.inputValue()).toBe('')
  expect(await page.locator('[data-acp-team-management], [data-acp-managed-member]').count()).toBe(0)
  await closeMemberSettings(page)
}

/** Native subagent creation returning does not mean the independent child has finished setup. */
async function waitForMemberSetup(gate: string, deadlineAt: number): Promise<void> {
  const directory = dirname(gate)
  const prefix = `${basename(gate)}.`
  await vi.waitFor(
    () => {
      const ready = readdirSync(directory).filter((name) => name.startsWith(prefix) && name.endsWith('.ready'))
      expect(ready).toHaveLength(1)
      expect(readFileSync(join(directory, ready[0]!), 'utf8')).toBe('ready')
    },
    { timeout: Math.max(1, deadlineAt - Date.now()) },
  )
}

it('refreshes member controls during a running lead, retries metadata failures and opens the native sidebar', async () => {
  const host = await launchAdapterWorld({ teams: true })
  let browser: TestBrowser | undefined
  let setup: ReturnType<typeof installTeamFixtureApprovals> | undefined
  const permissionGate = join(host.workspaceCwd, 'teams-controls-permission.ready')
  const diagnostics = process.env.DSH_E2E_NATIVE_CATALOG_DIAGNOSTICS === '1'
  const evidenceDirectory = join(
    process.env.DSH_E2E_EVIDENCE_DIR ?? join(root, '.local/e2e-evidence'),
    'native-catalog',
  )
  const observations: Record<string, unknown> = {}
  mkdirSync(evidenceDirectory, { recursive: true })
  const saveObservations = () =>
    writeFileSync(join(evidenceDirectory, 'contracts.json'), JSON.stringify({ observations }, null, 2))
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', {
      delegationInteraction: 'interactive',
      agents: {
        devin: {
          name: 'ACP controls',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'devin',
            MOCK_MCP_HTTP: '1',
            MOCK_TEAM_PERMISSION_GATE: permissionGate,
            MOCK_SESSION_NEW_DELAY_MS: '3000',
          },
        },
      },
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === 'acp-devin')).toBe(true))
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-devin', model: 'mock-model-a' })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    // A blank composer has no session-header extension point yet.
    const initialTurn = host.whenTurnSettled(30_000)
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'E2E_MESSAGE')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    const lead = required(host.ctx.agents.get(await initialTurn))
    const leadControl = page.locator(
      `[data-conversation-session="${lead.id}"] [data-composer-card] [data-acp-agent-menu-trigger]`,
    )
    // The ACP root can configure future members before the native catalog has any rows.
    await expectRootMemberSettings(page)
    const plugins = await host.ctx.pluginManager.listPlugins()
    const nativeTeamUi = required(plugins.find((entry) => entry.moduleName === '@deepseek-ai/dsh-client-ui-agent-team'))
    const adapterEntry = required(plugins.find((entry) => entry.moduleName === '@zaimokuza/dsh-acp-adapter'))
    expect(await host.ctx.pluginManager.setPluginEnabled(nativeTeamUi.entryId, false)).toMatchObject({
      application: 'applied',
    })
    await page.reload()
    await page.locator('[data-composer-input]').first().waitFor()
    await leadControl.waitFor()
    const emptyCatalog = await openNativeMembers(page)
    expect(await emptyCatalog.locator('[data-session-panel-section="subagents"]').count()).toBe(0)
    expect(await emptyCatalog.locator('[data-acp-team-management]').count()).toBe(0)
    await expectRootMemberSettings(page)
    const styles = page.locator('head style[data-plugin="@zaimokuza/dsh-acp-adapter"][data-path]')
    const activeStyles = await styles.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-path')).sort())
    expect(activeStyles).toContain('src/client/ui/AcpTeamManagement.module.css')
    if (diagnostics) await page.screenshot({ path: join(evidenceDirectory, 'empty-team-panel.png') })
    expect(await host.ctx.pluginManager.setPluginEnabled(adapterEntry.entryId, false)).toMatchObject({
      application: 'applied',
    })
    await page.reload()
    await page.locator('[data-composer-input]').first().waitFor()
    await expect.poll(() => leadControl.count()).toBe(0)
    await expect.poll(() => styles.count()).toBe(0)
    expect(await host.ctx.pluginManager.setPluginEnabled(adapterEntry.entryId, true)).toMatchObject({
      application: 'applied',
    })
    expect(await host.ctx.pluginManager.setPluginEnabled(nativeTeamUi.entryId, true)).toMatchObject({
      application: 'applied',
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === 'acp-devin')).toBe(true))
    await page.reload()
    await page.locator('[data-composer-input]').first().waitFor()
    await leadControl.waitFor()
    await expect
      .poll(() => styles.evaluateAll((nodes) => nodes.map((node) => node.getAttribute('data-path')).sort()))
      .toEqual(activeStyles)
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    const input = page.locator('[data-composer-input]').first()
    const steps = [...teamStartSteps(host), ...teamMemberSetupSteps('calculator')]
    setup = installTeamFixtureApprovals(host, { root: lead, entries: steps })
    const setupDeadline = Date.now() + 30_000
    await writeComposerDraft(page, input, 'E2E_TEAM_START_HOLD')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await waitForTeamReady(page)
    await waitForMemberSetup(permissionGate, setupDeadline)
    expect(
      acpPermissionAudit(host, 'decided').filter((entry) => setup!.requestIds.has(entry.data.requestId)),
    ).toHaveLength(steps.length)
    setup.finish()
    setup = undefined
    writeFileSync(permissionGate, 'ready')
    await page.getByRole('button', { name: 'Stop generating', exact: true }).first().waitFor()
    const trigger = page.getByRole('button', { name: /^Select model/ }).first()
    // The held lead cannot finish on its own. The control must update before it stops.
    const url = page.url()
    const failedMetadata = vi.spyOn(service, 'teamMembers').mockRejectedValue(new Error('E2E_METADATA_UNAVAILABLE'))
    await trigger.click()
    const entry = page.locator('[data-model-menu-pane="acp-delegation"]')
    await entry.press('Enter')
    const panel = memberSettingsPane(page)
    const retry = panel.getByRole('button', { name: 'Cannot read member state. Try again.', exact: true })
    try {
      await retry.waitFor()
      expect((await treeMembers(host.ctx, lead)).some((member) => member.name === 'calculator')).toBe(true)
      expect(await panel.locator('[data-acp-managed-member]').count()).toBe(0)
    } finally {
      failedMetadata.mockRestore()
    }
    await retry.click()
    await waitForMemberActions(panel)
    await retry.waitFor({ state: 'detached' })
    expect(await panel.locator('[data-acp-mode-group]').count()).toBe(0)
    const settings = panel.getByRole('button', { name: /Plugins → Subagent/ })
    await settings.focus()
    await page.keyboard.press('Tab')
    const interaction = panel.getByRole('combobox', { name: /When human input is needed/ })
    expect(await interaction.evaluate((el) => el === document.activeElement)).toBe(true)
    await page.keyboard.press('Shift+Tab')
    expect(await settings.evaluate((el) => el === document.activeElement)).toBe(true)
    // Escape returns to the native root menu; a second Escape restores trigger focus.
    await page.keyboard.press('Escape')
    await entry.waitFor()
    await page.keyboard.press('Escape')
    await page.locator('[data-model-menu]').waitFor({ state: 'hidden' })
    await expect.poll(() => trigger.evaluate((el) => document.activeElement === el)).toBe(true)
    observations['model-menu'] = { returnedToTrigger: true }
    saveObservations()
    const calculator = required((await treeMembers(host.ctx, lead)).find((member) => member.name === 'calculator'))
    await openNativeMemberAside(page, calculator.id)
    expect(page.url()).toBe(url)
    expect(await memberSettingsPane(page).count()).toBe(0)
    expect(
      await page.locator('[data-slot="conversation.session.header.utilities"] [data-acp-team-management]').count(),
    ).toBe(0)
  } finally {
    setup?.dispose()
    await browser?.close()
    await host.close()
  }
})

it('keeps ACP child controls and approvals across Team mode changes and native catalog hot restart', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  let setup: ReturnType<typeof installTeamFixtureApprovals> | undefined
  const permissionGate = join(host.workspaceCwd, 'teams-lifecycle-permission.ready')
  const errors: string[] = []
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', {
      delegationInteraction: 'interactive',
      agents: {
        devin: {
          name: 'ACP Teams lifecycle',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'devin',
            MOCK_MCP_HTTP: '1',
            MOCK_TEAM_PERMISSION_GATE: permissionGate,
            MOCK_SESSION_NEW_DELAY_MS: '3000',
          },
        },
      },
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === 'acp-devin')).toBe(true))
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-devin', model: 'mock-model-a' })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const send = async (text: string) => {
      await writeComposerDraft(page, page.locator('[data-composer-input]').first(), text)
      await page.getByRole('button', { name: 'Send message', exact: true }).click()
    }
    const firstTurn = host.whenTurnSettled()
    await send('E2E_MESSAGE')
    const leadId = await firstTurn
    const lead = required(host.ctx.agents.get(leadId))
    const url = page.url()
    expect(host.ctx.agentTeams.isEnabled(lead)).toBe(false)
    await expectRootMemberSettings(page)
    await host.ctx.agentTeams.setEnabled(lead, true)
    const steps = [...teamStartSteps(host), ...teamMemberSetupSteps('calculator')]
    setup = installTeamFixtureApprovals(host, { root: lead, entries: steps })
    const deadline = Date.now() + 30_000
    await send('E2E_TEAM_START')
    await waitForTeamReady(page)
    await waitForMemberSetup(permissionGate, deadline)
    expect(
      acpPermissionAudit(host, 'decided').filter((entry) => setup!.requestIds.has(entry.data.requestId)),
    ).toHaveLength(steps.length)
    setup.finish()
    setup = undefined
    const child = required((await treeMembers(host.ctx, lead)).find((member) => member.name === 'calculator'))
    writeFileSync(permissionGate, 'ready')
    const approvals = page.locator('[data-acp-team-approvals]')
    const childApproval = approvals.locator('[data-team-pending-member="calculator"]')
    await childApproval.getByRole('button', { name: 'Reject', exact: true }).waitFor()
    // Disabling Team removes task capability, never the established child or its pending user decision.
    const tasks = host.ctx.agentTeams.listTasks(lead)
    const projectedTasks = required(requiredProjection(host, lead.session, 'agentTeam')).tasks
    expect(projectedTasks).toHaveLength(tasks.length)
    const catalog = await openNativeMembers(page)
    const member = activityRow(catalog, 'subagents', child.id)
    const task = activityRow(
      catalog,
      'shared-tasks',
      required(tasks.find((item) => item.subject === 'Compute fixture')).id,
    )
    await member.locator('[data-subagent-open-aside]').waitFor()
    await task.waitFor()
    await host.ctx.agentTeams.setEnabled(lead, false)
    await task.waitFor({ state: 'detached' })
    await member.locator('[data-subagent-open-aside]').waitFor()
    expect(host.ctx.agentTeams.isEnabled(lead)).toBe(false)
    expect(() => host.ctx.agentTeams.listTasks(lead)).toThrow(expect.objectContaining({ code: 'TEAM_DISABLED' }))
    expect(requiredProjection(host, lead.session, 'agentTeam')?.tasks).toEqual(projectedTasks)
    expect((await treeMembers(host.ctx, lead)).some((member) => member.id === child.id)).toBe(true)
    expect(await childApproval.getByRole('button', { name: 'Reject', exact: true }).count()).toBe(1)
    await openMemberSettings(page)
    await waitForMemberActions(memberSettingsPane(page))
    expect(
      await page.locator('[data-slot="conversation.session.header.utilities"] [data-acp-team-management]').count(),
    ).toBe(0)
    const nativeUi = required(
      (await host.ctx.pluginManager.listPlugins()).find(
        (entry) => entry.moduleName === '@deepseek-ai/dsh-client-ui-subagent',
      ),
    )
    expect(await member.count()).toBe(1)
    expect(await host.ctx.pluginManager.setPluginEnabled(nativeUi.entryId, false)).toMatchObject({
      application: 'applied',
    })
    await member.waitFor({ state: 'detached' })
    expect(await catalog.isVisible()).toBe(true)
    expect(await catalog.locator('[data-session-panel-section="subagents"]').count()).toBe(0)
    await expect.poll(() => memberSettingsPane(page).count()).toBe(0)
    await page.locator('[data-model-menu]').waitFor({ state: 'hidden' })
    await expect.poll(() => page.locator('[data-acp-team-management]').count()).toBe(0)
    expect(await childApproval.getByRole('button', { name: 'Reject', exact: true }).count()).toBe(1)
    expect((await treeMembers(host.ctx, lead)).some((member) => member.id === child.id)).toBe(true)
    expect(await host.ctx.pluginManager.setPluginEnabled(nativeUi.entryId, true)).toMatchObject({
      application: 'applied',
    })
    await openMemberSettings(page)
    await waitForMemberActions(memberSettingsPane(page))
    await closeMemberSettings(page)
    await openNativeMembers(page)
    await member.locator('[data-subagent-open-aside]').waitFor()
    expect(await catalog.locator('[data-acp-team-management]').count()).toBe(0)
    await childApproval.getByRole('button', { name: 'Reject', exact: true }).click()
    await expect
      .poll(
        () =>
          acpPermissionAudit(host, 'decided').find(
            (entry) => entry.sessionId === child.id && entry.data.toolCallId === 'member-shell',
          )?.data,
      )
      .toMatchObject({ optionId: 'deny', selectedOptionKind: 'reject_once' })
    await host.ctx.subagents.waitForTreeWork(lead)
    await lead.whenIdle()
    await host.ctx.agentTeams.setEnabled(lead, true)
    expect(host.ctx.agentTeams.listTasks(lead)).toEqual(tasks)
    await openNativeMembers(page)
    await task.waitFor()
    await member.locator('[data-subagent-open-aside]').waitFor()
    expect((await treeMembers(host.ctx, lead)).some((member) => member.id === child.id)).toBe(true)
    expect(page.url()).toBe(url)
    expect(errors).toEqual([])
  } finally {
    setup?.dispose()
    await browser?.close()
    await host.close()
  }
}, 120_000)
