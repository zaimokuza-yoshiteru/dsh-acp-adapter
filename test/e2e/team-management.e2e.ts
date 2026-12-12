import {
  waitForTeamReady,
  waitForMemberActions,
  openMemberSettings,
  closeMemberSettings,
  memberSettingsPane,
  openNativeMemberAside,
} from './native-team-ui.ts'
import { treeMember, treeMembers } from './subagent-tree.ts'
import type { AcpRemoteService } from '../../src/remote/service.js'
import { required } from './required.ts'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { ObservedEvent } from './types.ts'
import type { Page } from 'playwright'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { join } from 'node:path'
import { copyFileSync, existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { it, expect, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import {
  installTeamFixtureApprovals,
  teamMemberSetupSteps,
  teamReplySteps,
  teamStartSteps,
} from './team-fixture-approval.ts'

it(
  'keeps dormant mode recovery in the member session and interrupts only running members from the lead menu',
  async () => {
    const host = await launchAdapterWorld({ teams: true })
    let browser!: TestBrowser
    let page!: Page
    const events: ObservedEvent[] = [],
      errors: string[] = []
    host.ctx.on('session/event', (session, event) => events.push({ sessionId: session.id, ...event }))
    const retain = process.env.DSH_E2E_RETAIN_MANAGEMENT === '1'
    const policyGate = join(host.workspaceCwd, 'team-management-policy-ready')
    type SetupCall = {
      owner: string
      callId: string
      tool: string
      args: Record<string, unknown> | ((agent: Agent) => Record<string, unknown>)
    }
    const calls = (owner: string, entries: readonly [string, SetupCall['args']][]): SetupCall[] =>
      entries.map(([tool, args], index) => ({ owner, callId: `team-${index + 1}`, tool, args }))
    const memberContinuation = (owner: string) =>
      calls(owner, [
        ['list_agents', {}],
        ['send_message', { agent: 'lead', message: 'E2E_TEAM_REPLY continued' }],
      ])
    const tasks = new Map<string, ReturnType<typeof host.ctx.agentTeams.listTasks>[number]>()
    const originalTask = (agent: Agent, subject: string) => {
      const key = `${agent.id}:${subject}`
      if (!tasks.has(key))
        tasks.set(
          key,
          structuredClone(required(host.ctx.agentTeams.listTasks(agent).find((task) => task.subject === subject))),
        )
      return required(tasks.get(key))
    }
    let setupAnswers: ReturnType<typeof installTeamFixtureApprovals> | undefined
    try {
      await host.ctx.settings.replace('dsh-acp-adapter', {
        delegationInteraction: 'interactive',
        agents: {
          devin: {
            name: 'ACP demo',
            command: process.execPath,
            args: [join(root, 'test/mock-agent/mock-agent.ts')],
            env: {
              HOME: host.workspaceCwd,
              MOCK_SCENARIO: 'regression',
              MOCK_PROFILE: 'devin',
              MOCK_MCP_HTTP: '1',
              MOCK_LOG: join(host.workspaceCwd, 'team-cli.log'),
              MOCK_SESSION_NEW_DELAY_MS: '5000',
              MOCK_TEAM_PERMISSION_GATE: policyGate,
            },
          },
        },
      })
      await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === 'acp-devin')).toBe(true))
      await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-devin', model: 'mock-model-a' })
      browser = await launchBrowser({
        channel: process.env.DSH_E2E_BROWSER_CHANNEL,
        headless: !retain,
        ...(retain ? { args: ['--window-size=1440,1000'] } : {}),
      })
      page = retain
        ? await browser.newPage({ viewport: null, locale: 'en-US', timezoneId: 'Asia/Shanghai' })
        : await newEnglishPage(browser)
      page.on('pageerror', (e) => errors.push(e.message))
      await page.goto(host.authenticatedUrl)
      await connectFreshWorkspace(page, host.workspaceCwd)
      const send = async (text: string) => {
        const leadComposer = page.locator('[data-composer-card]:visible:not([data-sidebar-chat] *)').first()
        const input = leadComposer.locator('[data-composer-input]')
        // Clear through the native editor first, then commit Unicode text as an
        // input event. keyboard.type() mixes insertText for CJK with key events
        // for ASCII and can outrun Lexical's select-all selection update.
        await writeComposerDraft(page, input, '')
        await input.press('End')
        await page.keyboard.insertText(text)
        await expect.poll(() => input.innerText()).toBe(text)
        await leadComposer.getByRole('button', { name: 'Send message', exact: true }).click()
      }
      setupAnswers = installTeamFixtureApprovals(host, {
        initialPrompt: 'E2E_TEAM_START',
        entries: [...teamStartSteps(host), ...teamMemberSetupSteps('calculator')],
      })
      await send('E2E_TEAM_START')
      await waitForTeamReady(page)
      const lead = required(host.ctx.agents.list().find((a) => treeMember(host.ctx, a)?.role === 'lead'))
      const childId = required((await treeMembers(host.ctx, lead)).find((m) => m.role === 'teammate')).id
      const url = page.url()
      const panel = memberSettingsPane(page)
      await openMemberSettings(page)
      await panel.getByRole('combobox', { name: /When human input is needed/ }).waitFor()
      expect(await panel.locator('[data-acp-managed-member],[data-acp-mode-group]').count()).toBe(0)
      expect(await page.getByRole('heading', { name: 'ACP member settings', exact: true }).count()).toBe(0)
      await closeMemberSettings(page)
      await vi.waitFor(
        () =>
          expect(
            readdirSync(host.workspaceCwd).filter(
              (name) => name.startsWith('team-management-policy-ready.') && name.endsWith('.ready'),
            ),
          ).toHaveLength(1),
        { timeout: 30000 },
      )
      setupAnswers.finish()
      setupAnswers = undefined
      writeFileSync(policyGate, 'ready')
      await expect(
        (host.ctx.get('dshAcp') as AcpRemoteService).setTeamMemberMode(lead.id, childId, 'plan'),
      ).rejects.toThrow()
      const memberApprovals = page.locator('[data-acp-team-approvals]')
      await memberApprovals.getByRole('button', { name: 'Allow once', exact: true }).waitFor()
      expect(await memberApprovals.getByRole('button', { name: 'Allow once', exact: true }).count()).toBe(1)
      const selectMemberMode = (value: string) =>
        (host.ctx.get('dshAcp') as AcpRemoteService).setAgentSessionOption(childId, {
          kind: 'config',
          id: 'mode',
          value,
        })
      await expect(selectMemberMode('smart')).rejects.toThrow()
      await memberApprovals.getByRole('button', { name: 'Allow once', exact: true }).click()
      await expect
        .poll(
          async () => {
            const snapshot = await (host.ctx.get('dshAcp') as AcpRemoteService).agentSessionSnapshot(childId)
            return {
              freshness: snapshot.freshness,
              modeWritable: snapshot.modeWritable,
              pendingModeId: snapshot.pendingModeId,
            }
          },
          { timeout: 15000 },
        )
        .toEqual({ freshness: 'stale', modeWritable: true, pendingModeId: null })
      rmSync(policyGate, { force: true })
      expect(page.url()).toBe(url)
      await page.reload()

      // A legacy pending mode can still be replaced through the member's own menu.
      await expect(selectMemberMode('plan')).resolves.toMatchObject({ pendingModeId: 'plan' })
      await openNativeMemberAside(page, childId)
      const sidebar = page.locator('[data-sidebar-chat]')
      const control = sidebar.locator('[data-acp-agent-menu-trigger]')
      await expect.poll(() => control.textContent()).toMatch(/Plan/i)
      await control.click()
      const modeMenu = page.getByRole('menu')
      // With one primary mode group, the menu lists the choices directly.
      await modeMenu.getByText('Session Mode', { exact: true }).waitFor()
      await modeMenu.getByRole('menuitem', { name: /^ask(?:\s|$)/i }).click()
      await expect
        .poll(
          async () => (await (host.ctx.get('dshAcp') as AcpRemoteService).agentSessionSnapshot(childId)).pendingModeId,
        )
        .toBe('ask')
      await page.reload()
      await page.locator('[data-composer-input]').first().waitFor()
      expect((await (host.ctx.get('dshAcp') as AcpRemoteService).agentSessionSnapshot(childId)).pendingModeId).toBe(
        'ask',
      )
      setupAnswers = installTeamFixtureApprovals(host, {
        root: lead,
        entries: [
          ...calls('lead', [
            ['list_agents', {}],
            ['send_message', { agent: 'calculator', message: 'E2E_TEAM_CONTINUE' }],
          ]),
          ...memberContinuation('calculator'),
          ...teamReplySteps(),
        ],
      })
      const wakeStart = events.length
      await send('E2E_TEAM_WAKE')
      await page.getByText('E2E_TEAM_WOKEN', { exact: true }).waitFor()
      await expect
        .poll(
          () =>
            events.some(
              (event) =>
                event.sessionId === childId &&
                event.type === 'assistant/message' &&
                JSON.stringify(event).includes('E2E_TEAM_MEMBER_MODE ask'),
            ),
          { timeout: 15000 },
        )
        .toBe(true)
      await expect
        .poll(
          () =>
            events
              .slice(wakeStart)
              .some(
                (event) =>
                  event.sessionId === lead.id &&
                  event.type === 'assistant/message' &&
                  JSON.stringify(event).includes('E2E_TEAM_LEAD_RECEIVED'),
              ),
          { timeout: 15000 },
        )
        .toBe(true)
      // Dormant children release their Agent runtime. Observe this wake's
      // actual completion rather than retaining the already-disposed instance.
      await expect
        .poll(
          () =>
            events
              .slice(wakeStart)
              .some(
                (event) =>
                  event.sessionId === childId && event.type === 'turn/end' && event.data.reason.kind === 'completed',
              ),
          { timeout: 15000 },
        )
        .toBe(true)
      await lead.whenIdle()
      setupAnswers.finish()
      setupAnswers = undefined

      expect(
        (await (host.ctx.get('dshAcp') as AcpRemoteService).agentSessionSnapshot(childId)).pendingModeId,
      ).toBeNull()
      await openMemberSettings(page)
      await waitForMemberActions(panel)
      expect(await panel.getByRole('button', { name: 'Interrupt all running members' }).count()).toBe(0)
      await closeMemberSettings(page)
      if (!retain) await page.setViewportSize({ width: 1440, height: 719 })
      await page.getByRole('button', { name: 'New session', exact: true }).last().click()
      // Navigation replaces the old composer asynchronously. Do not type into
      // that editor just before it is unmounted and loses the new draft.
      await page.getByText('E2E_TEAM_WOKEN', { exact: true }).waitFor({ state: 'detached' })
      await page
        .locator('[data-conversation-session][data-content-phase="hero"] [data-composer-input][contenteditable="true"]')
        .waitFor()
      setupAnswers = installTeamFixtureApprovals(host, {
        initialPrompt: '演示成员管理与集中审批 E2E_TEAM_DEMO',
        entries: [
          ...calls('lead', [
            ['list_agents', {}],
            ['team_task_create', { subject: '整理需求', description: '梳理成员管理和集中审批的验收要点' }],
            [
              'team_task_create',
              (agent) => ({
                subject: '复核方案',
                description: '等待需求整理完成，再检查边界',
                blocked_by: [originalTask(agent, '整理需求').id],
              }),
            ],
            [
              'subagent',
              {
                name: 'analyst',
                description: '整理需求与验收要点',
                prompt: 'E2E_TEAM_MEMBER calculate 1+1',
              },
            ],
            [
              'subagent',
              {
                name: 'reviewer',
                description: '检查实现与审批边界',
                prompt: 'E2E_TEAM_MEMBER calculate 1+1',
              },
            ],
          ]),
          ...teamMemberSetupSteps('analyst'),
          ...teamMemberSetupSteps('reviewer'),
        ],
      })
      await send('演示成员管理与集中审批 E2E_TEAM_DEMO')
      await page.getByText('团队演示已就绪。', { exact: false }).waitFor()
      await vi.waitFor(
        () =>
          expect(
            readdirSync(host.workspaceCwd).filter(
              (name) => name.startsWith('team-management-policy-ready.') && name.endsWith('.ready'),
            ),
          ).toHaveLength(3),
        { timeout: 30000 },
      )
      const demoLead = required(
        host.ctx.agents.list().find((a) => a.id !== lead.id && treeMember(host.ctx, a)?.role === 'lead'),
      )
      setupAnswers.finish()
      setupAnswers = undefined
      writeFileSync(policyGate, 'ready')
      expect(
        events
          .filter(
            (event) =>
              event.type === 'user/message' &&
              event.data.content.some(
                (block) => block.type === 'text' && block.text === '演示成员管理与集中审批 E2E_TEAM_DEMO',
              ),
          )
          .map((event) => event.sessionId),
      ).toEqual([demoLead.id])
      if (!retain) {
        await send('E2E_STOP')
        await page.getByText('E2E_RUNNING', { exact: true }).waitFor()
        expect(demoLead.status).toBe('running')
      }
      await openMemberSettings(page)
      await host.ctx.settings.replace('locale', { preference: 'zh' })
      await panel.getByRole('combobox', { name: '需要人工时', exact: true }).waitFor()
      const approvals = page.locator('[data-acp-team-approvals]')
      await approvals.getByText('2 项待审批', { exact: true }).waitFor()
      await expect.poll(() => approvals.locator('[data-team-pending-member]').count()).toBe(2)
      expect(
        await page.locator('[data-slot="conversation.session.header.utilities"] [data-acp-team-management]').count(),
      ).toBe(0)
      const popupBox = required(await memberSettingsPane(page).boundingBox())
      expect(popupBox.x).toBeGreaterThanOrEqual(0)
      expect(popupBox.x + popupBox.width).toBeLessThanOrEqual(await page.evaluate(() => innerWidth))
      expect(await panel.locator('[data-acp-managed-member],[data-acp-mode-group]').count()).toBe(0)
      await waitForMemberActions(panel)
      await closeMemberSettings(page)
      const allowAll = required(await approvals.getByRole('button', { name: '全部允许', exact: true }).boundingBox())
      const collapse = required(await approvals.getByRole('button', { name: '收起', exact: true }).boundingBox())
      expect(allowAll.x).toBeLessThan(collapse.x)
      expect(Math.abs(allowAll.y - collapse.y)).toBeLessThan(12)
      const first = approvals.locator('[data-team-pending-member]').first()
      const detail = first.locator('[data-team-approval-reason]')
      const one = required(await first.getByRole('button', { name: '允许一次', exact: true }).boundingBox())
      expect(required(await detail.boundingBox()).y).toBeGreaterThanOrEqual(one.y + one.height)
      const font = await detail.evaluate((el) => ({
        size: getComputedStyle(el).fontSize,
        line: getComputedStyle(el).lineHeight,
        family: getComputedStyle(el).fontFamily,
        parentFamily: getComputedStyle(el.parentElement!).fontFamily,
      }))
      expect(font).toMatchObject({ size: '15px', line: '24px' })
      expect(font.family).toBe(font.parentFamily)
      await openMemberSettings(page)
      expect(errors).toEqual([])
      if (!retain) {
        const interrupt = panel.getByRole('button', { name: '中断所有运行中的成员', exact: true })
        await interrupt.waitFor()
        const dshAcp = host.ctx.get('dshAcp') as AcpRemoteService
        const initialReadFailure = vi
          .spyOn(dshAcp, 'teamMembers')
          .mockRejectedValueOnce(new Error('fixture read failure'))
        const interruptSpy = vi.spyOn(host.ctx.subagents, 'interruptByUser')
        const failedLookupCount = initialReadFailure.mock.calls.length
        await interrupt.click()
        const teamPanel = memberSettingsPane(page)
        await teamPanel.getByText('无法读取成员状态，未发送中断，请重试。', { exact: true }).waitFor()
        await expect.poll(() => initialReadFailure.mock.calls.length).toBe(failedLookupCount + 1)
        expect(initialReadFailure.mock.calls).toHaveLength(failedLookupCount + 1)
        expect(interruptSpy).not.toHaveBeenCalled()
        expect(await interrupt.isEnabled()).toBe(true)
        initialReadFailure.mockRestore()

        const readMembers = dshAcp.teamMembers.bind(dshAcp)
        let membershipReads = 0
        let finishMetadataRefresh: () => void = () => undefined
        const metadataRefreshGate = new Promise<void>((resolve) => {
          finishMetadataRefresh = resolve
        })
        let allowMetadataRefresh = false
        let explicitRefreshReads = 0
        const refreshReadFailure = vi.spyOn(dshAcp, 'teamMembers').mockImplementation(async (leadId) => {
          membershipReads++
          if (membershipReads === 1) return readMembers(leadId)
          if (!allowMetadataRefresh) throw new Error('fixture refresh failure')
          explicitRefreshReads++
          await metadataRefreshGate
          return readMembers(leadId)
        })
        await interrupt.click()
        await teamPanel.getByRole('status').filter({ hasText: '已向 2 位成员发送中断请求。' }).waitFor()
        const retry = teamPanel.getByRole('button', { name: '无法读取成员状态，点击重试。', exact: true })
        await retry.waitFor()
        await expect.poll(() => membershipReads > 1).toBe(true)
        expect(await teamPanel.getByRole('status').filter({ hasText: '已向 2 位成员发送中断请求。' }).count()).toBe(1)
        expect(await retry.count()).toBe(1)
        const demoMembers = (await treeMembers(host.ctx, demoLead)).filter((m) => m.role === 'teammate')
        expect(interruptSpy.mock.calls.map((args) => args[0]).sort()).toEqual(demoMembers.map((m) => m.id).sort())
        expect(interruptSpy.mock.calls.every((args) => args.length === 1)).toBe(true)
        interruptSpy.mockRestore()
        allowMetadataRefresh = true
        try {
          await retry.click()
          await expect.poll(() => explicitRefreshReads > 0).toBe(true)
          expect(membershipReads).toBeGreaterThan(2)
          await teamPanel.locator(':scope > [aria-busy="true"]').waitFor({ state: 'attached' })
          await retry.waitFor({ state: 'detached' })
        } finally {
          finishMetadataRefresh()
        }
        await waitForMemberActions(teamPanel)
        expect(await retry.count()).toBe(0)
        await expect.poll(() => teamPanel.getByRole('alert').count()).toBe(0)
        refreshReadFailure.mockRestore()
        await expect.poll(() => approvals.locator('[data-team-pending-member]').count()).toBe(0)
        await expect(
          (host.ctx.get('dshAcp') as AcpRemoteService).setTeamMemberMode(lead.id, demoMembers[0].id, 'plan'),
        ).rejects.toThrow()
        await expect(
          (host.ctx.get('dshAcp') as AcpRemoteService).setTeamMemberMode(demoLead.id, demoLead.id, 'plan'),
        ).rejects.toThrow()
        // Interrupt acceptance does not include teardown; join the owners before checking dormant controls.
        await host.ctx.subagents.waitForTreeWork(demoLead)
        expect(
          await Promise.all(
            demoMembers.map(async (m) => {
              const snapshot = await (host.ctx.get('dshAcp') as AcpRemoteService).agentSessionSnapshot(m.id)
              return { freshness: snapshot.freshness, modeWritable: snapshot.modeWritable }
            }),
          ),
        ).toEqual([
          { freshness: 'stale', modeWritable: true },
          { freshness: 'stale', modeWritable: true },
        ])
        await expect.poll(() => interrupt.count()).toBe(0)
        expect(demoLead.status).toBe('running')
        const analyst = required(demoMembers.find((member) => member.name === 'analyst'))
        await dshAcp.setTeamMemberMode(demoLead.id, analyst.id, 'plan')
        expect((await dshAcp.agentSessionSnapshot(analyst.id)).pendingModeId).toBe('plan')
        // The other member is not included in a single-session change.
        const reviewer = required(demoMembers.find((member) => member.name === 'reviewer'))
        expect((await dshAcp.agentSessionSnapshot(reviewer.id)).pendingModeId).toBeNull()
        // With native Teams still installed, a fresh native-model session owns neither ACP control.
        class NativeFixture extends LlmAdapter {
          providerInfo(id: string) {
            return { id, name: 'Native fixture' }
          }
          async listModels(provider: string) {
            return [{ provider, id: 'native-model', name: 'Native Model' }]
          }
          async *stream(): ReturnType<LlmAdapter['stream']> {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            yield { type: 'text-delta', index: 0, text: 'E2E_NATIVE_MODE_ONLY' }
            yield { type: 'block-end', index: 0, block: { type: 'text', text: 'E2E_NATIVE_MODE_ONLY' } }
            yield { type: 'finish', reason: { kind: 'stop' } }
          }
        }
        host.ctx.effect(() => host.ctx.llm.registerAdapter(['native-mode-control'], new NativeFixture()))
        await host.ctx.settings.replace('locale', { preference: 'en' })
        await closeMemberSettings(page)
        await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
        await expect.poll(() => demoLead.status).toBe('idle')
        setupAnswers = installTeamFixtureApprovals(host, {
          root: demoLead,
          entries: [...memberContinuation('analyst'), ...teamReplySteps()],
        })
        const analystId = required(demoMembers.find((member) => member.name === 'analyst')).id
        const analystWakeStart = events.length
        await host.ctx.subagents.sendMessage(demoLead, analystId, [{ type: 'text', text: 'E2E_TEAM_CONTINUE' }], {
          signal: new AbortController().signal,
        })
        await expect
          .poll(
            () =>
              events
                .slice(analystWakeStart)
                .some(
                  (event) =>
                    event.sessionId === analystId &&
                    event.type === 'assistant/message' &&
                    JSON.stringify(event).includes('E2E_TEAM_MEMBER_MODE plan'),
                ),
            { timeout: 15000 },
          )
          .toBe(true)
        await expect
          .poll(
            () =>
              events
                .slice(analystWakeStart)
                .some(
                  (event) =>
                    event.sessionId === demoLead.id &&
                    event.type === 'assistant/message' &&
                    JSON.stringify(event).includes('E2E_TEAM_LEAD_RECEIVED'),
                ),
            { timeout: 15000 },
          )
          .toBe(true)
        // The interrupted child may already have released its runtime. Require
        // this wake's new native turn to complete on the same durable session.
        await expect
          .poll(
            () => {
              const wakeEvents = events.slice(analystWakeStart)
              const started = wakeEvents.find((event) => event.sessionId === analystId && event.type === 'turn/start')
              return (
                started?.type === 'turn/start' &&
                wakeEvents.some(
                  (event) =>
                    event.sessionId === analystId &&
                    event.type === 'turn/end' &&
                    event.data.turn === started.data.turn &&
                    event.seq > started.seq &&
                    event.data.reason.kind === 'completed',
                )
              )
            },
            { timeout: 15000 },
          )
          .toBe(true)
        await demoLead.whenIdle()
        setupAnswers.finish()
        setupAnswers = undefined
        await host.ctx.agentDefaultModel.saveSelection({ provider: 'native-mode-control', model: 'native-model' })
        await page.getByRole('button', { name: 'New session', exact: true }).last().click()
        await page.getByText('Into the Unknown', { exact: true }).waitFor()
        await send('Check native controls')
        await page.getByText('E2E_NATIVE_MODE_ONLY', { exact: true }).waitFor()
        expect(await panel.count()).toBe(0)
        const nativeLead = required(
          host.ctx.agents.list().find((agent) => agent.model.current()?.provider === 'native-mode-control'),
        )
        const nativeComposer = page.locator(
          `[data-conversation-session="${nativeLead.id}"] [data-composer-card]:visible`,
        )
        await nativeComposer.waitFor()
        expect(await nativeComposer.locator('[data-acp-agent-menu-trigger]').count()).toBe(0)
        expect(host.ctx.agentTeams.isEnabled(nativeLead)).toBe(true)
        const nativeSettings = await openMemberSettings(page)
        const inputPreference = nativeSettings.getByRole('combobox', { name: /When human input is needed/ })
        await inputPreference.waitFor()
        expect(await inputPreference.inputValue()).toBe('')
        expect(await nativeSettings.locator('[data-acp-managed-member]').count()).toBe(0)
        await closeMemberSettings(page)
      }
      if (retain) {
        await closeMemberSettings(page)
        await approvals.getByRole('button', { name: '拒绝', exact: true }).first().click()
        const demoChild = required((await treeMembers(host.ctx, demoLead)).find((m) => m.name === 'analyst'))
        await expect
          .poll(
            async () =>
              (await (host.ctx.get('dshAcp') as AcpRemoteService).agentSessionSnapshot(demoChild.id)).freshness,
          )
          .toBe('stale')
        await (host.ctx.get('dshAcp') as AcpRemoteService).setTeamMemberMode(demoLead.id, demoChild.id, 'smart')
        await openMemberSettings(page)
        mkdirSync(join(root, '.local/team-management'), { recursive: true })
        writeFileSync(
          join(root, '.local/team-management/instance.json'),
          JSON.stringify(
            { url: page.url(), leadId: demoLead.id, workspace: host.workspaceCwd, pid: process.pid },
            null,
            2,
          ),
        )
        await page.screenshot({ path: join(root, '.local/team-management/preview.png') })
        console.log('TEAM_MANAGEMENT_READY', page.url())
        await new Promise((resolve) => process.once('SIGTERM', resolve))
      }
    } catch (error) {
      if (page) {
        mkdirSync(join(root, '.local/e2e-failures'), { recursive: true })
        await page.screenshot({ path: join(root, '.local/e2e-failures/team-management.png') })
        const log = join(host.workspaceCwd, 'team-cli.log')
        if (existsSync(log)) copyFileSync(log, join(root, '.local/e2e-failures/team-management-cli.log'))
        writeFileSync(join(root, '.local/e2e-failures/team-management.json'), JSON.stringify(events, null, 2))
      }
      throw error
    } finally {
      setupAnswers?.dispose()
      await browser?.close()
      await host.close()
    }
  },
  process.env.DSH_E2E_RETAIN_MANAGEMENT === '1' ? 86400000 : 90000,
)
