import type {} from '@deepseek-ai/dsh-agent-default-model'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { required } from './required.ts'
import { expect, it } from 'vitest'
import type {} from '@deepseek-ai/dsh-api-workspace-controller'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { openAcpPluginDetail } from './plugin-panel.helpers.ts'
import { launchAdapterWorld } from './scaffold.ts'

// Opt in only with existing accounts. Do not record account values or capture the account page.
it.skipIf(process.env.DSH_E2E_LIVE_ACCOUNT_DETAILS !== '1')(
  'reads existing CLI plans on the plugin page and starts the Antigravity quota reader only on request',
  async () => {
    const host = await launchAdapterWorld()
    let browser: Awaited<ReturnType<typeof launchBrowser>> | undefined
    try {
      const agents = {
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
      await service.health({ agentId: 'codex', recheck: true })
      const [first] = await host.ctx.llm.listModels('acp-codex')
      await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-codex', model: required(first).id })
      // Start from an existing workspace. Concurrent account probes can rerender the directory picker.
      await host.ctx.workspaceController.create({ path: host.workspaceCwd })
      browser = await launchBrowser({
        headless: true,
        ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
      })
      const page = await newEnglishPage(browser)
      await page.goto(host.authenticatedUrl)
      await page.getByRole('button', { name: /^Select model, current / }).waitFor({ timeout: 90_000 })
      await page.getByRole('button', { name: 'View plan and quota' }).click()
      const panel = page.getByRole('region', { name: 'Plan and quota' })
      await panel.getByText('Plan', { exact: true }).waitFor({ timeout: 35_000 })
      await panel.getByRole('progressbar').first().waitFor({ timeout: 35_000 })
      await panel.getByRole('button', { name: 'Close plan details' }).click()
      const detail = await openAcpPluginDetail(page)
      const row = (id: string) => detail.locator(`[data-dsh-acp-account="${id}"]`)
      const buddy = row('codebuddy-code')
      await buddy
        .getByRole('link', { name: /usage guide/i })
        .first()
        .waitFor()
      expect(await buddy.locator('dt').count()).toBe(0)
      for (const id of ['codex', 'devin']) {
        await row(id).getByText('Plan', { exact: true }).waitFor({ timeout: 35_000 })
        if (id === 'codex') await row(id).getByRole('progressbar').first().waitFor({ timeout: 35_000 })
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
        expect(await service.accountUsage('antigravity')).toMatchObject({
          provider: 'antigravity',
          status: 'unavailable',
          reason: expected,
          windows: [],
        })
        return
      }
      await antigravity.locator('li').first().waitFor({ timeout: 65_000 })
      const usage = await service.accountUsage('antigravity')
      expect(usage.status).toBe('ready')
      expect(usage.provider).toBe('antigravity')
      expect(usage.windows.length).toBeGreaterThan(0)
      expect(await antigravity.locator('li').count()).toBe(usage.windows.length)
      expect(await antigravity.getByText('Plan', { exact: true }).isVisible()).toBe(usage.plan !== null)
    } finally {
      await browser?.close()
      await host.close()
    }
  },
  165_000,
)
