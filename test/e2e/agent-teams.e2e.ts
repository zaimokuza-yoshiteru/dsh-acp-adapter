import { activityRow, closeSessionPanel } from './session-panel.ts'
import { checkEstablishedMemberModel } from './established-member-model.ts'
import { openNativeMemberAside, openNativeMembers } from './native-team-ui.ts'
import { treeMember, treeMembers } from './subagent-tree.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import {
  installTeamFixtureApprovals,
  teamMemberSetupSteps,
  teamReplySteps,
  teamStartSteps,
  type TeamFixtureApprovalStep,
} from './team-fixture-approval.ts'
import { required } from './required.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Locator } from 'playwright'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { ObservedEvent } from './types.ts'
import type { AdapterWorld } from './scaffold.ts'
import type { Page } from 'playwright'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft, expandOwningTurnProcess } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'

it.each(['queue', 'wake', 'steer'])(
  'keeps both file reviewers active during a progress question via %s',
  async (mode) => {
    const host = await launchAdapterWorld({ teams: true })
    const evidence = process.env.DSH_E2E_EVIDENCE_DIR
    if (evidence) mkdirSync(evidence, { recursive: true })
    const trace = join(host.workspaceCwd, 'trace.jsonl')
    const started = Date.now()
    type Event = { time: number; event: string; detail?: string }
    const events = (): Event[] =>
      existsSync(trace)
        ? readFileSync(trace, 'utf8')
            .split('\n')
            .filter(Boolean)
            .map((line) => JSON.parse(line) as Event)
        : []
    const records = (event: string) => events().filter((row) => row.event === event)
    const tools: Event[] = []
    const milestones: Event[] = []
    const prefix = 'team-progress-' + mode
    let browser: TestBrowser | undefined
    let page: Page | undefined
    const capture = async (name: string) => {
      if (evidence)
        await page?.screenshot({ path: join(evidence, prefix + '-' + name + '.png'), animations: 'disabled' })
    }
    const release = (member: string) => writeFileSync(join(host.workspaceCwd, member + '-release'), 'ready')
    try {
      host.ctx.on('tools/pre-execute', async (exec, next) => {
        if (['read', 'subagent', 'wait_agent'].includes(exec.name))
          tools.push({
            time: Date.now(),
            event: exec.name,
            detail: exec.agent ? (treeMember(host.ctx, exec.agent)?.name ?? 'unknown') : 'unknown',
          })
        return next()
      })
      await host.ctx.settings.replace('dsh-acp-adapter', {
        delegationInteraction: 'interactive',
        agents: {
          codex: {
            name: 'Controlled team',
            command: process.execPath,
            args: [join(root, 'test/mock-agent/mock-agent.ts')],
            env: {
              HOME: host.workspaceCwd,
              MOCK_PROFILE: 'codex',
              MOCK_SCENARIO: 'regression',
              MOCK_MCP_HTTP: '1',
              MOCK_TEAM_PROGRESS_DIR: host.workspaceCwd,
              MOCK_STEERING: mode === 'queue' ? '' : 'atomic',
              MOCK_HOLD_LEAD: mode === 'steer' ? '1' : '',
            },
          },
        },
      })
      await expect.poll(() => host.ctx.llm.listProviders().some((route) => route.id === 'acp-codex')).toBe(true)
      await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-codex', model: 'mock-model-a' })
      browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
      page = await newEnglishPage(browser)
      await page.goto(host.authenticatedUrl)
      await connectFreshWorkspace(page, host.workspaceCwd)
      for (const [name, value] of [
        ['amber', '17'],
        ['blue', '31'],
      ] as const)
        writeFileSync(join(host.workspaceCwd, 'workspace', name + '.txt'), 'Review SAMPLE-' + value + '\n')
      const input = page.locator('[data-composer-input]').first()
      await writeComposerDraft(page, input, 'E2E_TEAM_PROGRESS_START: create a team and review the two files.')
      await page.getByRole('button', { name: 'Send message', exact: true }).click()
      await expect.poll(() => records('read').length, { timeout: 20_000 }).toBe(2)
      await expect.poll(() => tools.filter((row) => row.event === 'wait_agent').length, { timeout: 15_000 }).toBe(1)
      const lead = required(host.ctx.agents.list().find((agent) => treeMember(host.ctx, agent)?.role === 'lead'))
      expect(host.ctx.agentTeams.isEnabled(lead)).toBe(true)
      const checkpoint = async (name: string, amber: string, blue: string) => {
        const states = async () =>
          (await treeMembers(host.ctx, lead))
            .filter((row) => row.role === 'teammate')
            .map((row) => row.name.split('/').at(-1) + '=' + row.status)
            .sort()
        await expect.poll(states, { timeout: 10_000 }).toEqual(['amber=' + amber, 'blue=' + blue])
        milestones.push({ time: Date.now(), event: name, detail: (await states()).join(', ') })
      }
      await checkpoint('waiting', 'running', 'running')
      expect(records('wait-returned')).toHaveLength(0)
      const query = 'E2E_TEAM_PROGRESS_QUERY: what is still pending?'
      await writeComposerDraft(page, input, query)
      const enqueued = Date.now()
      await input.press('Enter')
      const queued = page.getByRole('listitem').filter({ hasText: query })
      await queued.waitFor()
      await checkpoint('queued', 'running', 'running')
      await capture('queued')
      expect(records('finish')).toHaveLength(0)
      const expectProgress = async (pending: string) => {
        // The peer appends question and pending separately. Wait for the reply
        // before releasing a reviewer, even when steering arrived mid-request.
        await expect.poll(() => records('pending').map((row) => row.detail), { timeout: 10_000 }).toEqual([pending])
        expect(records('question')).toHaveLength(1)
      }
      if (mode !== 'queue') {
        await queued.getByRole('button', { name: 'Steer queued message' }).click()
        await expectProgress('amber, blue')
        if (mode === 'steer') expect(records('question')[0]?.detail).toBe('steering')
        await checkpoint('steered', 'running', 'running')
        await capture('steered')
        release('lead')
      } else expect(records('question')).toHaveLength(0)
      expect(records('summary')).toHaveLength(0)
      release('amber')
      await expect.poll(() => records('received').length, { timeout: 15_000 }).toBe(1)
      await checkpoint('first-review', 'inactive', 'running')
      expect(records('summary')).toHaveLength(0)
      if (mode === 'queue') {
        await expectProgress('blue')
        await checkpoint('queued-question-received', 'inactive', 'running')
      }
      release('blue')
      await expect.poll(() => records('summary').length, { timeout: 15_000 }).toBe(1)
      await expect.poll(() => records('question').length, { timeout: 15_000 }).toBe(1)
      await lead.whenIdle()
      await checkpoint('complete', 'inactive', 'inactive')
      expect(records('dispatch').map((row) => row.detail)).toEqual(['amber', 'blue'])
      expect(tools.filter((row) => row.event === 'subagent')).toHaveLength(2)
      expect(tools.filter((row) => row.event === 'read')).toHaveLength(2)
      expect(
        records('read')
          .map((row) => row.detail)
          .sort(),
      ).toEqual(['amber=SAMPLE-17', 'blue=SAMPLE-31'])
      expect(records('received').map((row) => row.detail)).toEqual(['amber=SAMPLE-17', 'blue=SAMPLE-31'])
      expect(records('summary').map((row) => row.detail)).toEqual(['amber=SAMPLE-17, blue=SAMPLE-31'])
      expect(records('question')).toHaveLength(1)
      expect(records('pending')).toHaveLength(1)
      if (mode === 'queue') expect(records('question')[0]?.detail).toBe('prompt')
      const received = required(records('question')[0]).time
      milestones.push({ time: received, event: 'question-latency-ms', detail: String(received - enqueued) })
      expect(
        lead.session
          .snapshotEvents()
          .filter((event) => event.type === 'user/message' && JSON.stringify(event.data).includes(query)),
      ).toHaveLength(1)
      await page
        .getByText(/Completed reviews: amber=SAMPLE-17, blue=SAMPLE-31\./)
        .first()
        .waitFor()
      await capture('complete')
    } catch (error) {
      await capture('error')
      throw error
    } finally {
      if (evidence) {
        const relative = (rows: Event[]) => rows.map((row) => ({ ...row, time: row.time - started }))
        writeFileSync(
          join(evidence, prefix + '.json'),
          JSON.stringify(
            {
              mode,
              peer: relative(events()),
              hostCalls: relative(tools),
              checkpoints: relative(milestones),
            },
            null,
            2,
          ),
        )
      }
      release('lead')
      release('amber')
      release('blue')
      await browser?.close()
      await host.close()
    }
  },
)

describe.each([
  ['claude', false],
  ['devin', true],
  ['codex', true],
])('native Teams over ACP: %s, HTTP=%s', (profile, http) => {
  it.each(['allow', 'deny', 'cancel'])(
    'creates matching members, uses native roster/tasks, routes %s on the original approval and continues messaging',
    async (decision) => {
      let host!: AdapterWorld
      let browser!: TestBrowser
      let page!: Page
      let log!: string
      const errors: string[] = []
      const events: ObservedEvent[] = []
      const executions: { name: string; isError: boolean }[] = []
      const drivers: ReturnType<typeof installTeamFixtureApprovals>[] = []
      const setupDecisions = (entries: TeamFixtureApprovalStep[], lead?: Agent, initialPrompt?: string) => {
        if (profile !== 'devin') return undefined
        const driver = installTeamFixtureApprovals(host, { root: lead, initialPrompt, entries })
        drivers.push(driver)
        return driver
      }
      const finishSetup = (driver: ReturnType<typeof installTeamFixtureApprovals> | undefined) => {
        driver?.finish()
      }
      const memberAudit = <P extends 'asked' | 'decided'>(phase: P, memberId: string) =>
        acpPermissionAudit(host, phase).filter((entry) => {
          const requestId = 'requestId' in entry.data ? entry.data.requestId : undefined
          return (
            entry.sessionId === memberId &&
            requestId !== undefined &&
            !drivers.some((driver) => driver.requestIds.has(requestId))
          )
        })
      try {
        host = await launchAdapterWorld({ teams: true })
        host.ctx.on('session/event', (session, event) => {
          events.push({ sessionId: session.id, ...event })
        })
        host.ctx.on('tools/result', (execution, result) => {
          executions.push({ name: execution.name, isError: result.isError })
        })
        log = join(host.workspaceCwd, 'teams-agent.log')
        const policyGate = join(host.workspaceCwd, 'teams-policy-ready')
        const provider = `acp-${profile}`
        await host.ctx.settings.replace('dsh-acp-adapter', {
          delegationInteraction: 'interactive',
          agents: {
            [profile]: {
              name: `Fixture ${profile}`,
              command: process.execPath,
              args: [join(root, 'test/mock-agent/mock-agent.ts')],
              env: {
                HOME: host.workspaceCwd,
                MOCK_SCENARIO: 'regression',
                MOCK_PROFILE: profile,
                MOCK_MCP_HTTP: http ? '1' : '0',
                MOCK_LOG: log,
                MOCK_TEAM_POLICY_GATE: policyGate,
              },
            },
          },
        })
        await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === provider)).toBe(true))
        await host.ctx.agentDefaultModel.saveSelection({ provider, model: 'mock-model-a' })
        browser = await launchBrowser({
          headless: true,
          ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
        })
        page = await newEnglishPage(browser)
        page.on('pageerror', (error) => errors.push(error.message))
        await page.goto(host.authenticatedUrl)
        await connectFreshWorkspace(page, host.workspaceCwd)
        const send = async (text: string) => {
          await writeComposerDraft(page, page.locator('[data-composer-input]').first(), text)
          await page.getByRole('button', { name: 'Send message', exact: true }).click()
        }
        const initialPrompt = 'E2E_TEAM_START: explicitly create an Agent Team to compute 1+1'
        const bootstrap = setupDecisions(
          [...teamStartSteps(host), ...teamMemberSetupSteps('calculator')],
          undefined,
          initialPrompt,
        )
        await send(initialPrompt)
        await page.getByText('E2E_TEAM_READY', { exact: true }).waitFor({ timeout: 30_000 })
        const spawn = page.locator('[data-tool="subagent"]').first()
        await spawn.waitFor({ state: 'attached' })
        await expandOwningTurnProcess(page, spawn)
        await spawn.waitFor()
        expect(await page.locator('body').innerText()).not.toMatch(/mcp__dshteam_[a-f0-9]+__/)
        const lead = required(host.ctx.agents.list().find((agent) => treeMember(host.ctx, agent)?.role === 'lead'))
        expect(lead).toBeDefined()
        await vi.waitFor(async () => expect(await treeMembers(host.ctx, lead)).toHaveLength(2))
        const member = required((await treeMembers(host.ctx, lead)).find((member) => member.role === 'teammate'))
        await vi.waitFor(
          () =>
            expect(
              readdirSync(host.workspaceCwd).filter(
                (name) => name.startsWith('teams-policy-ready.') && name.endsWith('.ready'),
              ),
            ).toHaveLength(1),
          { timeout: 30000 },
        )
        finishSetup(bootstrap)
        await openNativeMemberAside(page, member.id)
        const sidebar = page.locator('[data-sidebar-chat]')
        await sidebar.waitFor()
        const memberSettings = sidebar.locator('[data-acp-agent-menu-trigger]')
        await memberSettings.waitFor()
        await memberSettings.click()
        expect(await page.getByRole('menuitem', { name: /^DSH tool approval/ }).count()).toBe(0)
        await page.keyboard.press('Escape')
        // Coordination setup itself produced no cards before the gated tool request.
        expect(await page.locator('[data-approval-key], [data-question-key]').count()).toBe(0)
        writeFileSync(policyGate, 'ready')
        await vi.waitFor(() => {
          const initial = events.find(
            (event) =>
              event.sessionId === member.id &&
              event.type === 'user/message' &&
              'form' in event.data.source &&
              event.data.source.form === 'snapshot',
          )
          expect(JSON.stringify(initial)).toContain('Approval prompts are disabled in this session')
          expect(JSON.stringify(initial)).toContain('Agent <name> sent a message:')
          expect(JSON.stringify(initial)).toContain('For your own Agent tools, request permission as usual')
          expect(JSON.stringify(initial)).not.toContain('operations that require approval are rejected automatically')
        })
        const child = required(host.ctx.agents.get(member.id))
        expect(child.options).toMatchObject({ provider, model: 'mock-model-a' })
        expect(child.session.header.cwd).toBe(lead.session.header.cwd)
        const scopeQuestion = page.locator('[data-question-key]').filter({ hasText: 'Child permission: calculator' })
        if (profile === 'codex') {
          await scopeQuestion.waitFor({ timeout: 20_000 })
          expect(await scopeQuestion.getByRole('radio').count()).toBe(3)
          for (const label of ['Allow once', 'Allow for this session', "Always allow, don't ask again"])
            expect(await scopeQuestion.getByRole('radio', { name: label, exact: true }).count()).toBe(1)
          await scopeQuestion.getByText('Request details', { exact: true }).click()
          expect(await scopeQuestion.innerText()).toContain('Source child session: calculator')
          await scopeQuestion.getByText('Request details', { exact: true }).click()
          expect(await scopeQuestion.innerText()).toContain('DSH tool "bash"')
          expect(readFileSync(log, 'utf8')).not.toContain('member elicitation ')
        } else
          await page
            .getByRole('button', { name: 'View request · calculator', exact: true })
            .waitFor({ timeout: 20_000 })
        const panel = await openNativeMembers(page)
        await panel
          .locator('[data-session-panel-section="shared-tasks"] [data-activity-row]')
          .getByText('Compute fixture', { exact: true })
          .waitFor()
        await activityRow(panel, 'subagents', member.id).locator('[data-subagent-open-aside]').waitFor()
        if (profile === 'devin' && decision === 'allow') await verifyTaskBoard(panel, host, lead)
        await closeSessionPanel(page)
        if (profile !== 'codex') {
          await page.getByRole('button', { name: 'View request · calculator', exact: true }).click()
          await page.locator('[data-acp-team-approvals]').waitFor()
        }
        await sidebar.waitFor()
        const approval = profile === 'codex' ? scopeQuestion : sidebar.locator('[data-approval-key]')
        await approval.waitFor()
        expect(await approval.innerText()).toContain('echo E2E_TEAM_PERMISSION')
        expect(
          await approval
            .getByRole(profile === 'codex' ? 'radio' : 'button', { name: 'Allow once', exact: true })
            .isVisible(),
        ).toBe(true)
        if (profile === 'codex') {
          // The parent owns this question. The continuable child's normal composer still has its native model selector.
          await sidebar.getByRole('button', { name: 'Select model, current Mock Model A', exact: true }).waitFor()
          // The native multi-scope overlay hides the parent's fallback composer
          // without unmounting it. Only the child's composer remains visible.
          expect(await scopeQuestion.isVisible()).toBe(true)
          expect(await scopeQuestion.evaluate((element) => element.closest('[data-sidebar-chat]') === null)).toBe(true)
          expect(readFileSync(log, 'utf8')).not.toContain('member elicitation ')
          expect(await page.locator('[data-composer-input]:visible').count()).toBe(1)
          const parentFallback = page
            .locator(`[data-conversation-session="${lead.id}"]`)
            .locator('[data-chain-overlay-fallback="conversation.composer"]')
          expect(await parentFallback.count()).toBe(1)
          expect(await parentFallback.isVisible()).toBe(false)
          const childComposer = sidebar.locator('[data-composer-input]')
          expect(await childComposer.count()).toBe(1)
          expect(await childComposer.isVisible()).toBe(true)
          expect(await childComposer.isEditable()).toBe(true)
        } else expect(await page.locator('[data-composer-input]').count()).toBeGreaterThanOrEqual(2)
        const finishDecision =
          decision === 'allow'
            ? undefined
            : setupDecisions(
                [{ owner: 'lead', callId: 'team-1', tool: 'list_agents', args: {}, optional: decision === 'cancel' }],
                lead,
              )
        if (decision === 'deny') {
          await approval.getByRole('button', { name: profile === 'codex' ? 'Cancel' : 'Reject', exact: true }).click()
          await page.getByText('E2E_TEAM_MEMBER_DENIED', { exact: true }).waitFor()
        } else if (decision === 'cancel') {
          expect(host.ctx.subagents.interruptByUser(child.id)).toEqual({ accepted: true })
          await vi.waitFor(
            () => expect(events.some((event) => event.sessionId === child.id && event.type === 'turn/end')).toBe(true),
            { timeout: 20_000 },
          )
        }
        if (decision === 'cancel') expect(readFileSync(log, 'utf8')).toContain('session/cancel')
        if (decision !== 'allow') {
          await vi.waitFor(
            async () =>
              expect(
                required((await treeMembers(host.ctx, lead)).find((item) => item.id === child.id)).status,
              ).not.toBe('running'),
            { timeout: 20_000 },
          )
          expect(readFileSync(log, 'utf8')).not.toContain('E2E_TEAM_MEMBER_DONE')
          if (profile === 'devin') {
            await vi.waitFor(() => expect(readFileSync(log, 'utf8')).toContain('E2E_TEAM_NOTICE_RECEIVED'), {
              timeout: 20_000,
            })
            await lead.whenIdle()
          }
          finishSetup(finishDecision)
          if (profile === 'codex') {
            if (decision === 'deny')
              expect(readFileSync(log, 'utf8')).toContain('member elicitation {"action":"cancel"}')
            expect(await scopeQuestion.count()).toBe(0)
            expect(errors).toEqual([])
            return
          }
          const asked = memberAudit('asked', child.id)
          expect(asked).toHaveLength(1)
          expect(asked[0]?.data.toolCall).toMatchObject({ kind: 'execute' })
          expect(asked[0]?.data.toolCall.rawInputSummary).toContain('E2E_TEAM_PERMISSION')
          const decided = memberAudit('decided', child.id)
          expect(decided).toHaveLength(1)
          expect(decided[0]?.data).toMatchObject(
            decision === 'deny' ? { outcome: 'selected', selectedOptionKind: 'reject_once' } : { outcome: 'cancelled' },
          )
          expect(errors).toEqual([])
          return
        }
        writeFileSync(`${policyGate}.continue`, 'ready')
        expect(
          await approval
            .getByRole(profile === 'codex' ? 'radio' : 'button', { name: 'Allow once', exact: true })
            .isVisible(),
        ).toBe(true)
        const completion = setupDecisions(
          [
            {
              owner: 'calculator',
              callId: 'team-3',
              tool: 'send_message',
              args: { agent: 'lead', message: 'E2E_TEAM_REPLY result=2' },
            },
            ...teamReplySteps(),
          ],
          lead,
        )
        if (profile === 'codex') {
          await approval.getByRole('radio', { name: 'Allow once', exact: true }).click()
          await approval.getByRole('button', { name: 'Submit', exact: true }).click()
        } else await approval.getByRole('button', { name: 'Allow once', exact: true }).click()
        await page.getByText('E2E_TEAM_MEMBER_DONE', { exact: true }).waitFor({ timeout: 30_000 })
        const decidedAudit = memberAudit('decided', child.id)
        if (profile === 'codex') {
          expect(readFileSync(log, 'utf8')).toContain(
            'member elicitation {"action":"accept","content":{"persist":"once"}}',
          )
          expect(await scopeQuestion.count()).toBe(0)
        } else {
          expect(decidedAudit).toHaveLength(1)
          expect(decidedAudit[0]?.data).toMatchObject({ outcome: 'selected', selectedOptionKind: 'allow_once' })
          expect(memberAudit('asked', child.id).map((entry) => entry.data.requestId)).toEqual(
            decidedAudit.map((entry) => entry.data.requestId),
          )
        }
        await vi.waitFor(() => expect(readFileSync(log, 'utf8')).toContain('E2E_TEAM_LEAD_RECEIVED'), {
          timeout: 30_000,
        })
        await vi.waitFor(
          () => {
            const receipt = required(
              events
                .filter((event) => event.type === 'user/message')
                .find(
                  (event) =>
                    event.sessionId === lead.id &&
                    event.data.source.kind === 'agent-message' &&
                    event.data.source.form === 'relay' &&
                    event.data.source.senderSessionId === child.id &&
                    event.data.content.some((block) => block.type === 'text' && block.text.includes('E2E_TEAM_REPLY')),
                ),
              'Expected the Lead to receive the calculator relay',
            )
            const accepted = required(
              events
                .filter((event) => event.type === 'agent/inbox/spliced')
                .find(
                  (event) =>
                    event.sessionId === lead.id &&
                    event.data.inserted.some((message) => message.id === receipt.data.id),
                ),
              'Expected the relay to be accepted into the Lead inbox',
            )
            expect(accepted.seq).toBeLessThan(receipt.seq)
            expect(
              events.some(
                (event) =>
                  event.sessionId === lead.id &&
                  event.type === 'assistant/message' &&
                  event.seq > receipt.seq &&
                  event.data.message.content.some(
                    (block) => block.type === 'text' && block.text.includes('E2E_TEAM_LEAD_RECEIVED'),
                  ),
              ),
              'Expected the Lead model to process the accepted relay',
            ).toBe(true)
          },
          { timeout: 30_000 },
        )
        // Native steering while viewing the child verifies background Team continuation.
        const { createUserMessage } = await import('@deepseek-ai/dsh-llm')
        await lead.whenIdle()
        finishSetup(completion)
        const pendingInput =
          profile === 'codex' ? await checkEstablishedMemberModel(host, page, sidebar, child, events) : undefined
        const wake = setupDecisions(
          [
            { owner: 'lead', callId: 'team-1', tool: 'list_agents', args: {} },
            {
              owner: 'lead',
              callId: 'team-2',
              tool: 'send_message',
              args: { agent: 'calculator', message: 'E2E_TEAM_CONTINUE' },
            },
            { owner: 'calculator', callId: 'team-1', tool: 'list_agents', args: {} },
            {
              owner: 'calculator',
              callId: 'team-2',
              tool: 'send_message',
              args: { agent: 'lead', message: 'E2E_TEAM_REPLY continued' },
            },
            ...teamReplySteps(),
          ],
          lead,
        )
        lead.steer(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'E2E_TEAM_WAKE' }] }))
        await vi.waitFor(() => expect(readFileSync(log, 'utf8')).toContain('E2E_TEAM_MEMBER_CONTINUED'), {
          timeout: 30_000,
        })
        await child.whenIdle()
        await lead.whenIdle()
        finishSetup(wake)
        if (pendingInput !== undefined) {
          const admitted = events.filter(
            (e) => e.sessionId === child.id && e.type === 'user/message' && e.data.id === pendingInput,
          )
          expect(admitted).toHaveLength(1)
        }
        expect(host.ctx.tools.get('interrupt_agent', lead)).toBeUndefined()
        expect(host.ctx.subagents.interruptByUser(child.id)).toEqual({ accepted: true })
        await child.whenIdle()
        expect(new Set(executions.filter((item) => !item.isError).map((item) => item.name))).toEqual(
          new Set([
            'list_agents',
            'subagent',
            'send_message',
            'team_task_create',
            'team_task_get',
            'team_task_update',
            'team_task_list',
          ]),
        )
        const finalAsked = memberAudit('asked', child.id)
        expect(finalAsked).toHaveLength(profile === 'codex' ? 0 : 1)
        if (profile !== 'codex') expect(finalAsked[0]?.data.toolCall.rawInputSummary).toContain('E2E_TEAM_PERMISSION')
        expect(memberAudit('decided', child.id)).toEqual(decidedAudit)
        expect(readFileSync(log, 'utf8')).not.toContain('team failed')
        expect(errors).toEqual([])
      } catch (error) {
        const directory = join(root, '.local/e2e-failures')
        mkdirSync(directory, { recursive: true })
        writeFileSync(
          join(directory, `teams-${profile}-${decision}.json`),
          JSON.stringify(
            {
              error: String(error),
              errors,
              events,
              body: await page?.locator('body').innerText(),
              dom: await page?.locator('body').innerHTML(),
              log: log && existsSync(log) ? readFileSync(log, 'utf8') : '',
            },
            null,
            2,
          ),
        )
        if (page) await page.screenshot({ path: join(directory, `teams-${profile}-${decision}.png`), fullPage: true })
        throw error
      } finally {
        for (const driver of drivers) driver.dispose()
        await browser?.close()
        await host?.close()
      }
    },
    120_000,
  )
})

/** The native task board observes Host mutations and owns expansion and readiness display. */
async function verifyTaskBoard(panel: Locator, host: AdapterWorld, lead: Agent) {
  const task = required(host.ctx.agentTeams.listTasks(lead).find((task) => task.subject === 'Compute fixture'))
  const compute = activityRow(panel, 'shared-tasks', task.id)
  const blockedTask = required(host.ctx.agentTeams.listTasks(lead).find((item) => item.subject === 'Blocked fixture'))
  const blocked = activityRow(panel, 'shared-tasks', blockedTask.id)
  await expect.poll(() => blocked.getAttribute('data-activity-status')).toBe('waiting')
  expect(await panel.getByRole('button', { name: 'Complete', exact: true }).count()).toBe(0)
  await blocked.getByRole('img', { name: 'Blocked by dependencies', exact: true }).waitFor()
  const toggle = compute.locator('button[aria-expanded]')
  if ((await toggle.getAttribute('aria-expanded')) !== 'true') await toggle.click()
  await expect.poll(() => toggle.getAttribute('aria-expanded')).toBe('true')
  await host.ctx.agentTeams.updateTask(lead, {
    taskId: task.id,
    expectedRevision: task.revision,
    action: 'edit',
    description: 'Concurrent update',
  })
  await expect(
    host.ctx.agentTeams.updateTask(lead, { taskId: task.id, expectedRevision: task.revision, action: 'complete' }),
  ).rejects.toThrow()
  await panel
    .locator(`[data-activity-content="${task.id}"] [data-team-task-details]`)
    .getByText('Concurrent update', { exact: true })
    .waitFor()
  const current = () => required(host.ctx.agentTeams.listTasks(lead).find((item) => item.id === task.id))
  await host.ctx.agentTeams.updateTask(lead, {
    taskId: task.id,
    expectedRevision: current().revision,
    action: 'complete',
  })
  await compute.getByRole('img', { name: 'Completed', exact: true }).waitFor()
  expect(await compute.getAttribute('data-activity-status')).toBe('done')
  await blocked.getByRole('img', { name: 'Pending', exact: true }).waitFor()
  expect(await blocked.getByRole('img', { name: 'Blocked by dependencies', exact: true }).count()).toBe(0)
  await host.ctx.agentTeams.updateTask(lead, {
    taskId: task.id,
    expectedRevision: current().revision,
    action: 'reopen',
  })
  await compute.getByRole('img', { name: 'Pending', exact: true }).waitFor()
  expect(await compute.getAttribute('data-activity-status')).toBe('waiting')
  await blocked.getByRole('img', { name: 'Blocked by dependencies', exact: true }).waitFor()
}
