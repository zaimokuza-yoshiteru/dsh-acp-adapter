import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { waitForMemberActions, openMemberSettings, openNativeMembers } from './native-team-ui.ts'
import { activityRow } from './session-panel.ts'
import { treeMember, treeMembers } from './subagent-tree.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { teamBoundaryDiagnostics } from './team-boundary-diagnostics.ts'
import { waitForTeamSettlement } from './team-settlement.ts'
import {
  installTeamFixtureApprovals,
  teamMemberSetupSteps,
  teamReplySteps,
  teamStartSteps,
} from './team-fixture-approval.ts'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { required } from './required.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { ObservedEvent } from './types.ts'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { LlmAdapter, ToolCallId } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'

class NativeTeamControl extends LlmAdapter {
  providerInfo(id: string) {
    return { id, name: 'Native team control' }
  }
  async listModels(provider: string) {
    return ['native-a', 'native-b'].map((id) => ({ provider, id, name: id }))
  }
  override async resolveModel(provider: string, model: string) {
    // This deterministic native fixture has its own bounded context. ACP Agents
    // retain unknown capacity and are never assigned this value.
    return { provider, id: model, name: model, context: { contextWindow: 128_000 } }
  }
  providerRetryPolicy(): ReturnType<LlmAdapter['providerRetryPolicy']> {
    return { mode: 'normal', maxRetries: 0, retryableCodes: [], initialDelayMs: 0, maxDelayMs: 0, jitterRatio: 0 }
  }
  async *stream(options: Parameters<LlmAdapter['stream']>[0]): ReturnType<LlmAdapter['stream']> {
    expect((options.tools ?? []).some((tool) => tool.name === 'subagent')).toBe(true)
    if (options.messages.some((message) => JSON.stringify(message.content).includes('Calculate 1+1'))) {
      expect(JSON.stringify(options.messages)).toContain('Approval prompts are disabled in this session')
    }
    const text = `NATIVE_TEAM_DONE ${options.model}`
    yield { type: 'block-start', index: 0, blockType: 'text' }
    yield { type: 'text-delta', index: 0, text }
    yield { type: 'block-end', index: 0, block: { type: 'text', text } }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function setup(teams: boolean, native = false, mockLog?: string) {
  const host = await launchAdapterWorld({ teams })
  const profile = (id: string) => ({
    name: `Fixture ${id}`,
    command: process.execPath,
    args: [join(root, 'test/mock-agent/mock-agent.ts')],
    env: {
      HOME: host.workspaceCwd,
      MOCK_SCENARIO: 'regression',
      MOCK_PROFILE: id,
      MOCK_MCP_HTTP: '1',
      ...(mockLog === undefined ? {} : { MOCK_LOG: mockLog }),
    },
  })
  await host.ctx.settings.replace('dsh-acp-adapter', {
    delegationInteraction: 'interactive',
    agents: { devin: profile('devin'), codex: profile('codex') },
  })
  await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === 'acp-devin')).toBe(true))
  if (native) host.ctx.effect(() => host.ctx.llm.registerAdapter(['native-control'], new NativeTeamControl()))
  await host.ctx.agentDefaultModel.saveSelection(
    native ? { provider: 'native-control', model: 'native-a' } : { provider: 'acp-devin', model: 'mock-model-a' },
  )
  const browser = await launchBrowser({ channel: process.env.DSH_E2E_BROWSER_CHANNEL, headless: true })
  const page = await newEnglishPage(browser)
  await page.goto(host.authenticatedUrl)
  await connectFreshWorkspace(page, host.workspaceCwd)
  const send = async (text: string) => {
    const main = page.locator('[data-conversation-session]:visible:not([data-sidebar-chat] *)')
    await writeComposerDraft(page, main.locator('[data-composer-input]'), text)
    await main.getByRole('button', { name: 'Send message', exact: true }).click()
  }
  return { host, browser, page, send }
}

it('keeps ordinary subagents available while native Team task mode is off', async () => {
  const { host, browser, page, send } = await setup(false)
  try {
    await send('E2E_MESSAGE')
    await page.getByText('E2E_DONE mock-model-a', { exact: true }).waitFor()
    const lead = required(host.ctx.agents.list().find((agent) => treeMember(host.ctx, agent)?.role === 'lead'))
    expect(host.ctx.agentTeams.isEnabled(lead)).toBe(false)
    const signal = new AbortController().signal
    const modelSelection = required(lead.model.current())
    const toolStep = ToolStep.capture(host.ctx.tools, lead)
    const assembly = await host.ctx.systemPrompt.assemble({
      scope: lead,
      agent: lead,
      modelSelection,
      signal,
      toolStep,
    })
    const names = assembly.tools.map((tool) => tool.name)
    expect(names).toContain('subagent')
    for (const name of ['team_task_create', 'team_task_list', 'team_task_get', 'team_task_update'])
      expect(names).not.toContain(name)
    const result = await host.ctx.tools.execute({
      agent: lead,
      signal,
      toolStep,
      calls: [{ type: 'tool-call', id: ToolCallId('team-off-task-list'), name: 'team_task_list', arguments: '{}' }],
    })
    expect(result.results[0]?.result).toMatchObject({ isError: true, error: { info: { code: 'UNKNOWN_TOOL' } } })
    const panel = await openNativeMembers(page)
    expect(await panel.locator('[data-session-panel-section="shared-tasks"]').count()).toBe(0)
  } finally {
    await browser.close()
    await host.close()
  }
})

it('keeps one ACP Agent across multiple models, isolates approvals and prevents cross-Agent teams', async (context) => {
  const diagnostics = teamBoundaryDiagnostics(join(root, '.local/teams-review'), context.signal)
  const { host, browser, page, send } = await setup(true, false, diagnostics.logPath)
  const screenshot = async (name: string) => {
    const directory = process.env.DSH_E2E_EVIDENCE_DIR
    if (directory) {
      mkdirSync(directory, { recursive: true })
      await page.screenshot({ path: join(directory, name + '.png'), animations: 'disabled' })
    }
  }
  const drivers: ReturnType<typeof installTeamFixtureApprovals>[] = []
  const setupDecisions = (options: Parameters<typeof installTeamFixtureApprovals>[1]) => {
    const driver = installTeamFixtureApprovals(host, options)
    drivers.push(driver)
    return driver
  }
  const memberAudit = <P extends 'asked' | 'decided'>(phase: P) =>
    acpPermissionAudit(host, phase).filter((entry) => {
      const requestId = 'requestId' in entry.data ? entry.data.requestId : undefined
      return requestId !== undefined && !drivers.some((driver) => driver.requestIds.has(requestId))
    })
  const evidence: Record<string, unknown> = {},
    events: ObservedEvent[] = []
  diagnostics.attach(host, () => new Set(drivers.flatMap((driver) => [...driver.requestIds])))
  const stopEvents = host.ctx.on('session/event', (session, event) => {
    const observed = { sessionId: session.id, ...event }
    events.push(observed)
    diagnostics.event(observed)
  })
  let cleanupPromise: Promise<void> | undefined
  const cleanup = () =>
    (cleanupPromise ??= (async () => {
      try {
        diagnostics.capture('teardown')
        diagnostics.dispose()
        stopEvents()
        for (const driver of drivers) driver.dispose()
        writeFileSync(join(root, '.local/teams-review/routing.json'), JSON.stringify({ ...evidence, events }, null, 2))
      } finally {
        try {
          await browser.close()
        } finally {
          await host.close()
        }
      }
    })())
  // Vitest's deadline does not unwind a pending body promise. Preserve the
  // same fixture teardown even when its ordinary finally cannot be reached.
  context.onTestFinished(cleanup)
  try {
    diagnostics.stage('bootstrap-send')
    const bootstrap = setupDecisions({
      initialPrompt: 'E2E_TEAM_START',
      entries: [...teamStartSteps(host), ...teamMemberSetupSteps('calculator')],
    })
    await send('E2E_TEAM_START')
    diagnostics.stage('bootstrap-ready')
    await page.getByText('E2E_TEAM_READY', { exact: true }).waitFor()
    const lead = required(host.ctx.agents.list().find((agent) => treeMember(host.ctx, agent)?.role === 'lead'))
    const leadChat = page.locator(`[data-conversation-session="${lead.id}"]:visible`)
    const childAId = required((await treeMembers(host.ctx, lead)).find((member) => member.role === 'teammate')).id
    diagnostics.stage('bootstrap-member-permission')
    await expect
      .poll(
        () =>
          memberAudit('asked').filter(
            (entry) => entry.sessionId === childAId && entry.data.toolCall.toolCallId === 'member-shell',
          ),
        { timeout: 30000 },
      )
      .toHaveLength(1)
    bootstrap.finish()
    diagnostics.stage('lead-select-model-b')
    await leadChat.getByRole('button', { name: /^Select model/ }).click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page
      .getByLabel('Fixture devin · ACP', { exact: true })
      .getByRole('menuitemradio', { name: 'Mock Model B', exact: true })
      .click()
    await page.getByRole('dialog').getByRole('button', { name: 'Keep the current model', exact: true }).last().click()
    await leadChat.getByRole('button', { name: /^Select model, current Mock Model A/ }).waitFor()
    expect(await page.getByRole('dialog').count()).toBe(0)
    const pendingCard = page.locator('[data-acp-team-approvals]')
    await pendingCard.getByRole('button', { name: 'Collapse', exact: true }).click()
    await pendingCard.getByRole('button', { name: 'View request · calculator', exact: true }).waitFor()
    expect(await pendingCard.locator('[data-team-pending-member]').count()).toBe(0)
    expect(memberAudit('decided')).toHaveLength(0)
    // A waiting child must not disable the lead, and ordinary messages must not approve it.
    const siblingSetup = setupDecisions({
      root: lead,
      entries: [
        { owner: 'lead', callId: 'team-1', tool: 'list_agents', args: {} },
        {
          owner: 'lead',
          callId: 'team-2',
          tool: 'subagent',
          args: {
            name: 'calculator-b',
            description: 'Model B member',
            prompt: 'E2E_TEAM_MEMBER calculate 1+1',
          },
        },
        ...teamMemberSetupSteps('calculator-b'),
      ],
    })
    diagnostics.stage('sibling-send')
    await send('E2E_TEAM_SECOND')
    diagnostics.stage('sibling-ready')
    await page.getByText('E2E_TEAM_SECOND_READY', { exact: true }).waitFor()
    const childBId = required((await treeMembers(host.ctx, lead)).find((member) => member.name === 'calculator-b')).id
    diagnostics.stage('sibling-member-permission')
    await expect
      .poll(
        () =>
          memberAudit('asked').filter(
            (entry) => entry.sessionId === childBId && entry.data.toolCall.toolCallId === 'member-shell',
          ),
        { timeout: 30000 },
      )
      .toHaveLength(1)
    siblingSetup.finish()
    diagnostics.stage('two-pending-layout')
    expect(required(host.ctx.agents.get(childBId)).options).toMatchObject({
      provider: 'acp-devin',
      model: 'mock-model-a',
    })
    expect(required(host.ctx.agents.get(childAId)).options).toMatchObject({
      provider: 'acp-devin',
      model: 'mock-model-a',
    })
    await page.getByRole('button', { name: 'View request · calculator', exact: true }).waitFor()
    await page.getByRole('button', { name: 'View request · calculator-b', exact: true }).waitFor()
    expect(await pendingCard.locator('[data-team-pending-member]').count()).toBe(2)
    expect(await pendingCard.getByRole('button', { name: 'Collapse', exact: true }).getAttribute('aria-expanded')).toBe(
      'true',
    )
    const approvalIds = async () => {
      const service = host.ctx.get('dshAcp') as AcpRemoteService
      return (await service.approvalChildren(lead.id))
        .flatMap((child) => (child.pendingApproval ? [child.pendingApproval.requestId] : []))
        .sort()
    }
    const wireIds = memberAudit('asked')
      .map((entry) => entry.data.requestId)
      .sort()
    // Both members can reuse the same tool call id. Each original ask keeps its own receipt.
    expect(wireIds).toHaveLength(2)
    expect(new Set(wireIds).size).toBe(2)
    expect(await approvalIds()).toEqual(wireIds)
    expect(memberAudit('decided')).toHaveLength(0)
    const cardBox = required(await pendingCard.boundingBox())
    const composerBox = required(await page.locator('[data-composer-input]').first().boundingBox())
    expect(cardBox.y + cardBox.height).toBeLessThanOrEqual(composerBox.y + 1)
    await page.reload()
    diagnostics.stage('reload-pending')
    await pendingCard.getByRole('button', { name: 'View request · calculator-b', exact: true }).waitFor()
    expect(await pendingCard.locator('[data-team-pending-member]').count()).toBe(2)
    expect(await approvalIds()).toEqual(wireIds)
    await host.ctx.settings.replace('locale', { preference: 'zh' })
    diagnostics.stage('locale-zh-pending')
    await expect
      .poll(async () => {
        const [title, approvals, members] = await Promise.all([
          pendingCard.getByText('2 项待审批', { exact: true }).count(),
          pendingCard.getByText('等待审批', { exact: true }).count(),
          pendingCard.locator('[data-team-pending-member]').count(),
        ])
        return { title, approvals, members }
      })
      .toEqual({ title: 1, approvals: 2, members: 2 })
    diagnostics.stage('locale-zh-layout')
    await page.setViewportSize({ width: 1440, height: 900 })
    await screenshot('teams-expanded-zh')
    await pendingCard.getByRole('button', { name: '收起', exact: true }).click()
    await pendingCard.getByRole('button', { name: '展开', exact: true }).waitFor()
    expect(await pendingCard.getByText('2 项待审批', { exact: true }).count()).toBe(1)
    expect(await pendingCard.getByRole('button', { name: '全部允许', exact: true }).count()).toBe(0)
    await screenshot('teams-collapsed-zh')
    await page.setViewportSize({ width: 390, height: 844 })
    await page.locator('[data-sidebar-collapsed="true"]').waitFor()
    await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
    await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
    expect(await pendingCard.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
    await screenshot('teams-collapsed-390-zh-dark')
    await host.ctx.settings.replace('ui-theme', { preference: 'light' })
    await pendingCard.getByRole('button', { name: '展开', exact: true }).click()
    await page.setViewportSize({ width: 680, height: 720 })
    const narrow = required(await pendingCard.boundingBox())
    expect(narrow.x).toBeGreaterThanOrEqual(0)
    expect(narrow.x + narrow.width).toBeLessThanOrEqual(680)
    expect(await pendingCard.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)
    await pendingCard.getByRole('button', { name: '收起', exact: true }).click()
    await pendingCard.getByRole('button', { name: '展开', exact: true }).click()
    await page.setViewportSize({ width: 1680, height: 1000 })
    await host.ctx.settings.replace('locale', { preference: 'en' })
    diagnostics.stage('locale-en-restored')
    const leadUrl = page.url()
    const viewRequest = (member: string) =>
      pendingCard.getByRole('button', { name: `View request · ${member}`, exact: true }).click()
    const memberTabFor = (member: string) =>
      page.getByRole('tab').filter({
        has: page.getByText(member === 'calculator' ? 'Compute fixture' : 'Model B member', { exact: true }),
      })
    await viewRequest('calculator')
    const firstMemberCard = page.locator(
      `[data-sidebar-chat] [data-conversation-session="${childAId}"] [data-approval-key]`,
    )
    await expect.poll(() => firstMemberCard.evaluate((el) => el === document.activeElement)).toBe(true)
    const previewTabs = await page.locator('[data-dockkit-tab]').count()
    const previewPanes = await page.locator('[data-dockkit-pane]').count()
    const memberDraft = 'Check the rounding before sending the result.'
    expect(memberAudit('decided')).toHaveLength(0)
    await screenshot('teams-approval-preview-first-en')
    for (const name of ['calculator-b', 'calculator']) {
      diagnostics.stage(`${name}-open-approval`)
      await viewRequest(name)
      const memberTab = memberTabFor(name).and(page.getByRole('tab', { selected: true }))
      const sidebar = page
        .locator('[data-dockkit-pane]')
        .filter({ has: memberTab })
        .locator('[data-sidebar-chat]:visible')
      const originalCard = sidebar.locator('[data-approval-key]')
      await originalCard.waitFor()
      await expect.poll(() => originalCard.evaluate((el) => el === document.activeElement)).toBe(true)
      if (name === 'calculator-b') {
        await memberTabFor('calculator').waitFor({ state: 'detached' })
        expect(await page.locator('[data-dockkit-tab]').count()).toBe(previewTabs)
        expect(await page.locator('[data-dockkit-pane]').count()).toBe(previewPanes)
        await screenshot('teams-approval-preview-next-en')
      } else {
        await memberTabFor('calculator-b').waitFor()
      }
      const tabsBefore = await page.locator('[data-dockkit-tab]').count()
      await viewRequest(name)
      await expect.poll(() => originalCard.evaluate((el) => el === document.activeElement)).toBe(true)
      expect(await page.locator('[data-dockkit-tab]').count()).toBe(tabsBefore)
      expect(memberAudit('decided')).toHaveLength(name === 'calculator-b' ? 0 : 1)
      await screenshot(name === 'calculator-b' ? 'teams-original-card-en' : 'teams-two-members-en')
      expect(await sidebar.getByRole('button', { name: /^Select model/ }).count()).toBe(0)
      expect(page.url()).toBe(leadUrl)
      const id = name === 'calculator' ? childAId : childBId
      const completion = setupDecisions({
        root: lead,
        entries: [
          {
            owner: name,
            callId: 'team-3',
            tool: 'send_message',
            args: { agent: 'lead', message: 'E2E_TEAM_REPLY result=2' },
          },
          ...teamReplySteps(),
        ],
      })
      const completionStart = events.length
      await sidebar.locator('[data-approval-key]').getByRole('button', { name: 'Allow once', exact: true }).click()
      diagnostics.stage(`${name}-member-done`)
      await sidebar.getByText('E2E_TEAM_MEMBER_DONE', { exact: true }).waitFor()
      diagnostics.stage(`${name}-member-turn-end`)
      await vi.waitFor(
        () => expect(events.some((event) => event.sessionId === id && event.type === 'turn/end')).toBe(true),
        { timeout: 20_000 },
      )
      diagnostics.stage(`${name}-parent-settlement`)
      await waitForTeamSettlement(events, { parentId: lead.id, childId: id, after: completionStart })
      diagnostics.stage(`${name}-lead-idle`)
      await lead.whenIdle()
      diagnostics.stage(`${name}-completion-plan`)
      completion.finish()
      expect(page.url()).toBe(leadUrl)
      if (name === 'calculator-b') {
        await writeComposerDraft(page, sidebar.locator('[data-composer-input]'), memberDraft)
        await page.getByRole('button', { name: 'View request · calculator', exact: true }).waitFor()
        expect(events.some((event) => event.sessionId === childAId && event.type === 'turn/end')).toBe(false)
      }
    }
    diagnostics.stage('all-members-idle')
    await vi.waitFor(async () => expect(await pendingCard.count()).toBe(0))
    await memberTabFor('calculator-b').click()
    const savedDraft = page.locator(
      `[data-sidebar-chat] [data-conversation-session="${childBId}"] [data-composer-input]:visible`,
    )
    expect(await savedDraft.innerText()).toBe(memberDraft)
    await screenshot('teams-kept-member-draft-en')
    await memberTabFor('calculator').click()
    await vi.waitFor(
      async () =>
        expect(
          (await treeMembers(host.ctx, lead)).every((member) => ['idle', 'inactive'].includes(member.status)),
        ).toBe(true),
      { timeout: 30_000 },
    )
    // Cold resume A after the Lead changed to B: A must keep its own configuration.
    const before = events
      .filter((event) => event.type === 'request/header')
      .filter((event) => event.sessionId === childAId).length
    const continuation = setupDecisions({
      root: lead,
      entries: [
        { owner: 'calculator', callId: 'team-1', tool: 'list_agents', args: {} },
        {
          owner: 'calculator',
          callId: 'team-2',
          tool: 'send_message',
          args: { agent: 'lead', message: 'E2E_TEAM_REPLY continued' },
        },
        ...teamReplySteps(),
      ],
    })
    const continuationStart = events.length
    diagnostics.stage('continuation-send')
    await host.ctx.subagents.sendMessage(lead, childAId, [{ type: 'text', text: 'E2E_TEAM_CONTINUE' }], {
      signal: new AbortController().signal,
    })
    diagnostics.stage('continuation-header')
    await vi.waitFor(
      () =>
        expect(
          events.filter((event) => event.type === 'request/header').filter((event) => event.sessionId === childAId)
            .length,
        ).toBeGreaterThan(before),
      { timeout: 30_000 },
    )
    expect(
      required(
        events.filter((event) => event.type === 'request/header').findLast((event) => event.sessionId === childAId),
      ).data.header.config,
    ).toMatchObject({ provider: 'acp-devin', model: 'mock-model-a' })
    diagnostics.stage('continuation-child-idle')
    await required(host.ctx.agents.get(childAId)).whenIdle()
    diagnostics.stage('continuation-parent-settlement')
    await waitForTeamSettlement(events, { parentId: lead.id, childId: childAId, after: continuationStart })
    diagnostics.stage('continuation-lead-idle')
    await lead.whenIdle()
    diagnostics.stage('continuation-plan')
    continuation.finish()
    diagnostics.stage('cross-agent-restore-dialog')
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    const failedSourceRestore = vi
      .spyOn(service, 'restoreHandoffSource')
      .mockRejectedValueOnce(new Error('E2E_CROSS_BACKEND_RESTORE_RAW'))
    await leadChat.getByRole('button', { name: /^Select model/ }).click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page
      .getByLabel('Fixture codex · ACP', { exact: true })
      .getByRole('menuitemradio', { name: 'Mock Model B', exact: true })
      .click()
    const dialog = page.getByRole('dialog').last()
    try {
      await dialog.getByRole('heading', { name: /^Switch to .*Mock Model B$/ }).waitFor()
      await host.ctx.settings.replace('locale', { preference: 'zh' })
      await expect.poll(() => dialog.getByText('无法恢复当前会话原先使用的模型', { exact: true }).count()).toBe(1)
      expect(await dialog.locator('pre').count()).toBe(0)
      const diagnostics = dialog.getByRole('button', { name: '查看技术详情', exact: true })
      await diagnostics.click()
      await expect.poll(() => diagnostics.getAttribute('aria-expanded')).toBe('true')
      await dialog.locator('pre').waitFor({ state: 'visible' })
      await expect.poll(() => dialog.locator('pre').textContent()).toBe('restore-source\nE2E_CROSS_BACKEND_RESTORE_RAW')
      await dialog.getByRole('button', { name: '取消', exact: true }).last().click()
    } finally {
      failedSourceRestore.mockRestore()
      await host.ctx.settings.replace('locale', { preference: 'en' })
    }
    const selected = required(lead.model.current())
    expect(selected).toMatchObject({ provider: 'acp-devin', model: 'mock-model-a' })
    Object.assign(evidence, {
      leadId: lead.id,
      childAId,
      childBId,
      selected,
      roster: await treeMembers(host.ctx, lead),
      ordinaryApprovals: memberAudit('asked')
        .filter((entry) => entry.sessionId === childAId || entry.sessionId === childBId)
        .map((entry) => ({ sessionId: entry.sessionId, tool: entry.data.toolCall })),
    })
    expect(evidence.ordinaryApprovals).toHaveLength(2)
    await page.screenshot({ path: join(root, '.local/teams-review/multiple-models.png'), fullPage: true })
    diagnostics.stage('cross-agent-new-session')
    await leadChat.getByRole('button', { name: /^Select model/ }).click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page
      .getByLabel('Fixture codex · ACP', { exact: true })
      .getByRole('menuitemradio', { name: 'Mock Model B', exact: true })
      .click()
    await dialog.getByRole('button', { name: 'Start blank', exact: true }).click()
    await send('E2E_MESSAGE')
    diagnostics.stage('cross-agent-new-session-done')
    await page.getByText('E2E_DONE mock-model-b', { exact: true }).waitFor()
    const destinationId = required(
      events.findLast((event) => event.type === 'request/header' && event.data.header.config.provider === 'acp-codex'),
    ).sessionId
    expect(destinationId).not.toBe(lead.id)
    expect(await treeMembers(host.ctx, required(host.ctx.agents.get(destinationId)))).toHaveLength(1)
    expect(await treeMembers(host.ctx, lead)).toHaveLength(3)
    evidence.crossAgentDestinationId = destinationId
    // No browser coordinator is present: a direct Remote selection must not bypass host execution policy.
    await page.goto('about:blank')
    diagnostics.stage('cross-agent-negative-idle')
    await vi.waitFor(() => expect(lead.status).toBe('idle'), { timeout: 30_000 })
    await host.ctx.sessionController.selectModel({ sessionId: lead.id, provider: 'acp-codex', model: 'mock-model-a' })
    diagnostics.stage('cross-agent-negative-prompt')
    await host.ctx.sessionController.prompt(
      {
        requestId: 'cross-agent-negative' as SessionRequestId,
        sessionId: lead.id,
        mode: 'queue',
        content: [{ type: 'text', text: 'E2E_MESSAGE' }],
      },
      new AbortController().signal,
    )
    diagnostics.stage('cross-agent-negative-error')
    await vi.waitFor(
      () =>
        expect(
          events.some(
            (event) =>
              event.sessionId === lead.id &&
              event.type === 'turn/end' &&
              event.data.reason.kind === 'error' &&
              event.data.reason.error.code === 'ACP_BACKEND_NEW_SESSION_REQUIRED',
          ),
        ).toBe(true),
      { timeout: 20_000 },
    )
    expect(
      events.some(
        (event) =>
          event.sessionId === lead.id &&
          event.type === 'request/header' &&
          event.data.header.config.provider === 'acp-codex',
      ),
    ).toBe(false)
    expect(
      lead.inbox.nextTurn.filter(
        ({ source }) => source.kind === 'user' && 'rpcId' in source && source.rpcId === 'cross-agent-negative',
      ),
    ).toHaveLength(1)
    evidence.crossAgentExecutionRejected = true
    diagnostics.stage('complete')
  } finally {
    await cleanup()
  }
}, 120_000)

it('keeps navigation native and limits ACP controls to the managed child on a mixed team', async () => {
  const { host, browser, page, send } = await setup(true, true)
  try {
    const ready = host.whenTurnSettled(30_000)
    await send('Prepare the review team')
    const lead = required(host.ctx.agents.get(await ready))
    expect(lead.session.requestHeader()?.config.provider).toBe('native-control')
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    const spawn = (name: string, provider: string, model: string) =>
      host.ctx.subagents.startActivation({
        parent: lead,
        delivery: 'caller',
        name,
        label: name,
        provider: 'spawn',
        prompt: [{ type: 'text', text: 'E2E_MESSAGE' }],
        agentOptions: { provider, model },
        signal: new AbortController().signal,
      })
    const native = await spawn('native-reviewer', 'native-control', 'native-a')
    expect((await native.result).stopReason).toBe('completed')
    const catalog = await openNativeMembers(page)
    await activityRow(catalog, 'subagents', native.childId).getByText('native-reviewer', { exact: true }).waitFor()
    expect(await service.teamMembers(lead.id)).toEqual([])
    expect(await catalog.locator('[data-acp-team-management]').count()).toBe(0)

    const acp = await spawn('acp-reviewer', 'acp-devin', 'mock-model-a')
    expect((await acp.result).stopReason).toBe('completed')
    await activityRow(catalog, 'subagents', acp.childId).getByText('acp-reviewer', { exact: true }).waitFor()
    for (const id of [acp.childId, native.childId]) {
      await activityRow(catalog, 'subagents', id).locator('[data-subagent-open-aside]').waitFor()
    }
    expect((await service.teamMembers(lead.id)).map((member) => member.sessionId)).toEqual([acp.childId])
    const dialog = await openMemberSettings(page)
    await waitForMemberActions(dialog)
    expect(await dialog.locator('[data-acp-managed-member]').count()).toBe(0)
    expect(await service.teamMemberModels(lead.id, acp.childId)).toMatchObject({ currentModel: 'mock-model-a' })
    expect(await service.backendOf(lead.id)).toEqual({ state: 'established', provider: 'native-control' })
  } finally {
    try {
      await browser.close()
    } finally {
      await host.close()
    }
  }
}, 90_000)

it('preserves native Teams model inheritance and switching with the ACP plugin installed', async () => {
  const { host, browser, page, send } = await setup(true, true)
  const headers: { id: string; config: { provider: string; model: string } }[] = [],
    settled: { id: string; reason: unknown }[] = []
  host.ctx.on('session/event', (session, event) => {
    if (event.type === 'request/header') headers.push({ id: session.id, config: event.data.header.config })
    if (event.type === 'turn/end') settled.push({ id: session.id, reason: event.data.reason })
  })
  try {
    await send('native baseline')
    await page.getByText('NATIVE_TEAM_DONE native-a', { exact: true }).first().waitFor()
    const lead = host.ctx.agents.list().find((agent) => treeMember(host.ctx, agent)?.role === 'lead')
    const spawn = (name: string) =>
      host.ctx.subagents.startActivation({
        parent: required(lead),
        delivery: 'caller',
        name,
        label: name,
        prompt: [{ type: 'text', text: 'Calculate 1+1' }],
        provider: 'spawn',
        signal: new AbortController().signal,
      })
    const first = await spawn('native-first')
    await vi.waitFor(
      () => expect(headers.some((item) => item.id === first.childId && item.config.model === 'native-a')).toBe(true),
      { timeout: 20_000 },
    )
    await page.getByRole('button', { name: /^Select model/ }).click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page.getByRole('menuitemradio', { name: 'native-b', exact: true }).click()
    await send('use model B')
    await page.getByText('NATIVE_TEAM_DONE native-b', { exact: true }).first().waitFor()
    const second = await spawn('native-second')
    await vi.waitFor(
      () => expect(headers.some((item) => item.id === second.childId && item.config.model === 'native-b')).toBe(true),
      { timeout: 20_000 },
    )
    await vi.waitFor(
      () => {
        for (const id of [first.childId, second.childId])
          expect(settled.find((item) => item.id === id)?.reason).toMatchObject({ kind: 'completed' })
      },
      { timeout: 20_000 },
    )
    expect(headers.filter((item) => item.id === first.childId).every((item) => item.config.model === 'native-a')).toBe(
      true,
    )
    expect(await page.getByRole('dialog').count()).toBe(0)
    const panel = await openNativeMembers(page)
    await activityRow(panel, 'subagents', first.childId).getByText('native-first', { exact: true }).waitFor()
    await activityRow(panel, 'subagents', second.childId).getByText('native-second', { exact: true }).waitFor()
    expect(host.ctx.tools.get('subagent', lead)).toBeDefined()
    expect(host.ctx.tools.get('subagent_fork', lead)).toBeDefined()
  } finally {
    await browser.close()
    await host.close()
  }
}, 90_000)
