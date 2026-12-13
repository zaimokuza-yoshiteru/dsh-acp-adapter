import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { required } from './required.ts'
import { expect, it, vi } from 'vitest'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { openAcpPluginDetail } from './plugin-panel.helpers.ts'
import { launchAdapterWorld } from './scaffold.ts'

// Opt in only with existing accounts. Do not record account values or capture the account page.
it.skipIf(process.env.DSH_E2E_LIVE_ACCOUNT_DETAILS !== '1')(
  'reads existing CLI plans on demand and distinguishes Devin plan-only from live quota windows',
  async () => {
    const host = await launchAdapterWorld()
    let restore: (() => void) | undefined
    let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined
    try {
      const agents = {
        ...(process.env.DSH_E2E_LIVE_CLAUDE_NO_QUOTA === '1'
          ? { claude: { name: 'Claude Agent', command: 'claude-agent-acp', args: [], env: {} } }
          : {}),
        ...(process.env.DSH_E2E_LIVE_OPENCODE_NO_QUOTA
          ? {
              opencode: {
                name: 'OpenCode',
                command: process.env.DSH_E2E_LIVE_OPENCODE_NO_QUOTA,
                args: ['acp'],
                env: {},
              },
            }
          : {}),
        'codebuddy-code': { name: 'CodeBuddy', command: 'codebuddy', args: ['--acp'], env: {} },
        codex: { name: 'Codex', command: process.env.DSH_E2E_LIVE_CODEX_ACP ?? 'codex-acp', args: [], env: {} },
        devin: { name: 'Devin', command: process.env.DSH_E2E_LIVE_DEVIN_COMMAND ?? 'devin', args: ['acp'], env: {} },
        antigravity: {
          name: 'Antigravity',
          command: process.env.DSH_E2E_LIVE_AGY_COMMAND ?? 'agy',
          args: ['acp'],
          env: {},
        },
      }
      await host.ctx.settings.replace('dsh-acp-adapter', { agents })
      const service = host.ctx.get('dshAcp') as AcpRemoteService
      // Observe the actual UI read instead of making a second credentialed call.
      const prototype: AcpRemoteService = Object.getPrototypeOf(service)
      const calls = vi.spyOn(prototype, 'accountUsage')
      restore = () => calls.mockRestore()
      const lastRead = async (agent: string) => {
        const index = calls.mock.calls.findLastIndex(([id, active]) => id === agent && active)
        const result = required(calls.mock.results[index])
        if (result.type !== 'return') throw new Error('Account RPC did not complete')
        return await result.value
      }
      await service.health({ agentId: 'codex', recheck: true })
      const [first] = await host.ctx.llm.listModels('acp-codex')
      await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-codex', model: required(first).id })
      // Start from an existing workspace to keep this probe independent of the directory picker.
      await host.ctx.workspaceController.create({ path: host.workspaceCwd })
      browser = await launchBrowser({
        headless: true,
        ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
      })
      const page = await newEnglishPage(browser)
      try {
        await page.goto(host.authenticatedUrl)
      } catch {
        // Navigation errors can contain the Host's authenticated startup URL.
        throw new Error('The account details test could not open DSH Web')
      }
      await page.getByRole('button', { name: /^Select model, current / }).waitFor({ timeout: 90_000 })
      await page.getByRole('button', { name: 'View plan and quota' }).click()
      const panel = page.getByRole('region', { name: 'Plan and quota' })
      await panel.getByText('Plan', { exact: true }).waitFor({ timeout: 35_000 })
      await panel.getByRole('progressbar').first().waitFor({ timeout: 35_000 })
      await panel.getByRole('button', { name: 'Close plan details' }).click()
      if (process.env.DSH_E2E_LIVE_ACCOUNT_PREVIEW === '1') {
        await page.locator('[data-dsh-acp-quota]').first().waitFor()
        const preview = await service.accountUsage('codex', false, true)
        expect(preview.provider).toBe('codex')
        expect(preview.windows.length).toBeGreaterThan(0)
      }
      const detail = await openAcpPluginDetail(page)
      const row = (id: string) => detail.locator(`[data-dsh-acp-account="${id}"]`)
      const buddy = row('codebuddy-code')
      await buddy.getByRole('button', { name: 'View usage guide' }).click()
      await buddy
        .getByRole('link', { name: /plan and usage/i })
        .first()
        .waitFor()
      expect(await buddy.locator('dt').count()).toBe(0)
      for (const id of ['codex', 'devin']) {
        const name = id === 'codex' ? 'View plan and quota' : 'View plan and quota with your local Devin sign-in'
        await row(id).getByRole('button', { name, exact: true }).click()
        await row(id).locator('[data-updating]').waitFor({ state: 'detached', timeout: 35000 })
        await row(id).getByText('Plan', { exact: true }).waitFor({ timeout: 35_000 })
        await row(id).locator('time').waitFor()
        if (id === 'codex') {
          await row(id).getByRole('progressbar').first().waitFor({ timeout: 35_000 })
        } else {
          const usage = row(id).getByRole('link', { name: 'View Devin usage' })
          expect(await usage.getAttribute('href')).toBe('https://app.devin.ai/settings/usage')
          const view = await lastRead('devin')
          expect(view.provider).toBe('devin')
          if (process.env.DSH_E2E_LIVE_DEVIN_EXPECT === 'plan-only') {
            expect(view.windows).toHaveLength(0)
            expect(view.credits).toBeNull()
          } else {
            expect(view.status).toBe('ready')
            expect(view.windows.length > 0 || view.credits !== null).toBe(true)
            if (view.plan?.toLowerCase() === 'pro') expect(view.windows.map((w) => w.minutes)).toEqual([1440, 10080])
            if (process.env.DSH_E2E_LIVE_DEVIN_EXPECT === 'with-balance') expect(typeof view.credits).toBe('string')
          }
          if (process.env.DSH_E2E_LIVE_ACCOUNT_PREVIEW === '1') {
            const cached = await service.accountUsage('devin', false, true)
            expect(cached.provider).toBe('devin')
            expect(cached.windows.length).toBeGreaterThan(0)
            expect(cached.checkedAt === view.checkedAt).toBe(true)
          }
          expect(await row(id).getByRole('progressbar').count()).toBe(view.windows.length)
          expect(await row(id).locator('dt').count()).toBe(view.credits === null ? 1 : 2)
        }
      }
      for (const id of ['claude', 'opencode']) {
        if (!(id in agents)) continue
        const section = row(id)
        await section.getByRole('button', { name: id === 'claude' ? 'View plan and quota' : /View Go quota/ }).click()
        await section
          .getByText(id === 'claude' ? /No Claude subscription limits/ : /CLI reported no Go quota/)
          .waitFor({ timeout: 35000 })
        const view = await lastRead(id)
        expect(view.reason).toBe('quota-not-reported')
        expect(view.windows.length).toBe(0)
        expect(await section.locator('progress').count()).toBe(0)
      }
      const antigravity = row('antigravity')
      await antigravity.getByRole('button', { name: 'View plan and quota' }).click()
      // Opt into a negative account fixture explicitly. A missing quota can never
      // satisfy the default positive account test.
      const expected = process.env.DSH_E2E_LIVE_AGY_EXPECT
      if (expected === 'location' || expected === 'ineligible') {
        const message =
          expected === 'location'
            ? 'Antigravity CLI could not retrieve quota due to a regional restriction. This check does not test chat access.'
            : 'Antigravity CLI reports that this account failed the quota eligibility check.'
        await antigravity.getByText(message, { exact: true }).waitFor({ timeout: 65000 })
        expect(await antigravity.locator('li').count()).toBe(0)
        const view = await lastRead('antigravity')
        expect(view.provider).toBe('antigravity')
        expect(view.status).toBe('unavailable')
        expect(view.reason).toBe(expected)
        expect(view.windows.length).toBe(0)
        return
      }
      await antigravity.locator('li').first().waitFor({ timeout: 65_000 })
      const usage = await lastRead('antigravity')
      expect(usage.status).toBe('ready')
      expect(usage.provider).toBe('antigravity')
      expect(usage.windows.length).toBeGreaterThan(0)
      expect(await antigravity.locator('li').count()).toBe(usage.windows.length)
      expect(await antigravity.getByText('Plan', { exact: true }).isVisible()).toBe(usage.plan !== null)
    } finally {
      restore?.()
      await browser?.close()
      await host.close()
    }
  },
  165_000,
)
