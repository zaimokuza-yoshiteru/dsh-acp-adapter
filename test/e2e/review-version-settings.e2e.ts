import { copyFileSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { connectFreshWorkspace } from '#host-support'
import { supportsLocalApprovalReview } from '../../src/contract/approval-review.ts'
import { en, zh } from '../../src/client/ui/locales.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { openAcpPluginDetail } from './plugin-panel.helpers.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

it.skipIf(!supportsLocalApprovalReview(process.platform))(
  'offers review after the same CLI reports an eligible model and persists its high-risk preference',
  async () => {
    const host = await launchAdapterWorld()
    let browser: TestBrowser | undefined
    try {
      const output = process.env.DSH_E2E_EVIDENCE_DIR ?? join(root, '.local/review-version-settings')
      mkdirSync(output, { recursive: true })
      const command = join(host.workspaceCwd, 'opencode')
      const fixture = pathToFileURL(join(root, 'test/mock-agent/mock-agent.ts')).href
      writeFileSync(
        command,
        [
          '#!' + process.execPath,
          "if (process.argv[2] === '--version') console.log('fixture launcher')",
          'else import(' + JSON.stringify(fixture) + ')',
        ].join('\n'),
        { mode: 0o700 },
      )
      const name = 'OpenCode'
      await host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          local: {
            name,
            command,
            args: ['acp'],
            env: {
              HOME: host.workspaceCwd,
              MOCK_AGENT_NAME: 'OpenCode',
              MOCK_AGENT_VERSION: '2.99.0',
              MOCK_SCENARIO: 'regression',
            },
          },
        },
      })

      browser = await launchBrowser({ headless: true })
      const page = await newEnglishPage(browser)
      await page.setViewportSize({ width: 1280, height: 900 })
      await page.goto(host.authenticatedUrl)
      await connectFreshWorkspace(page, host.workspaceCwd)
      const english = await openAcpPluginDetail(page)
      await english.getByText(en.approvalSettings, { exact: true }).click()
      const englishRegion = english.getByRole('region', { name: en.aiApproval, exact: true })
      const toggle = englishRegion.getByRole('switch', { name: en.aiApproval, exact: true })
      await toggle.waitFor()
      expect(await toggle.getAttribute('aria-checked')).toBe('false')
      const card = english.locator('[data-dsh-acp-agent="local"]')
      await card.getByRole('button', { name: 'Re-check', exact: true }).click()
      await card.getByText('Connection check passed', { exact: true }).waitFor()
      const notice = englishRegion.getByText(en.reviewNoModels, { exact: true })
      expect(await toggle.isDisabled()).toBe(true)
      await notice.waitFor()
      expect(await englishRegion.getByRole('button', { name: en.reviewModel }).count()).toBe(0)
      await notice.scrollIntoViewIfNeeded()
      await page.screenshot({ path: join(output, 'review-version-en.png'), animations: 'disabled' })

      const openModels = englishRegion.getByRole('button', { name: en.openModelSettings, exact: true })
      await openModels.press('Enter')
      const settings = page.getByRole('dialog', { name: 'Settings', exact: true })
      await settings.getByText('Add model provider', { exact: true }).first().waitFor({ timeout: 6000 })
      await page.screenshot({ path: join(output, 'review-model-settings.png'), animations: 'disabled' })

      await host.ctx.settings.replace('locale', { preference: 'zh' })
      await page.setViewportSize({ width: 390, height: 844 })
      await page.reload()
      const chinese = await openAcpPluginDetail(page, 'zh')
      await chinese.getByText(zh.approvalSettings, { exact: true }).click()
      const chineseRegion = chinese.getByRole('region', { name: zh.aiApproval, exact: true })
      const chineseNotice = chineseRegion.getByText(zh.reviewNoModels, { exact: true })
      await chineseNotice.waitFor()
      const chineseShortcut = chineseRegion.getByRole('button', { name: zh.openModelSettings, exact: true })
      await chineseShortcut.focus()
      await chineseShortcut.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      expect(await chineseRegion.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true)
      await page.screenshot({ path: join(output, 'review-version-zh.png'), animations: 'disabled' })
      expect(await chineseRegion.getByRole('switch', { name: zh.aiApproval, exact: true }).isDisabled()).toBe(true)
      expect(await chineseRegion.getByRole('switch', { name: zh.reviewAskHighRisk }).count()).toBe(0)

      // Only the catalog and settings are exercised. No request is sent to this protocol fixture for review.
      await host.ctx.settings.mutate('dsh-acp-adapter', [
        {
          op: 'set',
          path: ['agents', 'local', 'env', 'MOCK_MODEL_OPTIONS'],
          value: JSON.stringify([{ value: 'local/review', name: 'Review' }]),
        },
      ])
      const chineseCard = chinese.locator('[data-dsh-acp-agent="local"]')
      await chineseCard.getByRole('button', { name: zh.refresh, exact: true }).click()
      const enabled = chineseRegion.getByRole('switch', { name: zh.aiApproval, exact: true })
      await enabled.click()
      const disposition = chineseRegion.getByRole('switch', { name: zh.reviewAskHighRisk, exact: true })
      await expect.poll(() => disposition.getAttribute('aria-checked')).toBe('false')
      await disposition.click()
      await expect
        .poll(() => host.ctx.settings.describe().find((section) => section.ns === 'dsh-acp-adapter')?.value)
        .toMatchObject({ aiApproval: true, highRiskAction: 'ask' })
      await page.reload()
      const reopened = await openAcpPluginDetail(page, 'zh')
      await reopened.getByText(zh.approvalSettings, { exact: true }).click()
      await expect
        .poll(() =>
          reopened.getByRole('switch', { name: zh.reviewAskHighRisk, exact: true }).getAttribute('aria-checked'),
        )
        .toBe('true')
      await page.screenshot({ path: join(output, 'review-disposition-zh.png'), animations: 'disabled' })

      // A new actor is opt-in per destination, including after upgrading an existing selection.
      const claude = join(host.workspaceCwd, 'claude-agent-acp')
      copyFileSync(command, claude)
      await host.ctx.settings.mutate('dsh-acp-adapter', [
        {
          op: 'set',
          path: ['agents', 'claude'],
          value: {
            name: 'Claude Agent',
            command: claude,
            args: [],
            env: {
              HOME: host.workspaceCwd,
              CLAUDE_CONFIG_DIR: host.workspaceCwd,
              MOCK_AGENT_NAME: '@agentclientprotocol/claude-agent-acp',
              MOCK_AGENT_TITLE: 'Claude Agent',
              MOCK_AGENT_VERSION: '0.119.2',
              MOCK_SCENARIO: 'regression',
              MOCK_MODEL_OPTIONS: JSON.stringify([{ value: 'sonnet', name: 'Sonnet' }]),
            },
            runtime: 'claude',
          },
        },
      ])
      const claudeCard = reopened.locator('[data-dsh-acp-agent="claude"]')
      await claudeCard.getByRole('button', { name: zh.refresh, exact: true }).click()
      const alsoClaude = reopened.getByRole('switch', { name: zh.reviewClaude, exact: true })
      await expect.poll(() => alsoClaude.getAttribute('aria-checked')).toBe('false')
      await alsoClaude.click()
      await expect.poll(() => alsoClaude.getAttribute('aria-checked')).toBe('true')
      await expect
        .poll(() =>
          reopened
            .getByRole('region', { name: zh.aiApproval, exact: true })
            .evaluate((el) => el.scrollWidth <= el.clientWidth),
        )
        .toBe(true)
      await alsoClaude.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await page.screenshot({ path: join(output, 'review-opt-in-zh.png'), animations: 'disabled' })

      // A configured native provider shares the same selector without becoming an ACP profile.
      const native = new (class extends LlmAdapter {
        override providerInfo(id: string) {
          return { id, name: 'Local AI' }
        }
        override async listModels(provider: string) {
          return Array.from({ length: 9 }, (_, i) => ({ provider, id: 'review-' + i, name: 'Review ' + i }))
        }
        async *stream(): ReturnType<LlmAdapter['stream']> {
          throw new Error('settings must not infer')
        }
      })()
      const dispose = host.ctx.llm.registerAdapter(['review-local'], native)
      const directory = host.ctx.llm.registerConfigurableProviders([
        { provider: 'review-local', displayName: 'Local AI', settingsNs: 'review-local', settingsPath: [] },
      ])
      await page.reload()
      const withNative = await openAcpPluginDetail(page, 'zh')
      await withNative.getByText(zh.approvalSettings, { exact: true }).click()
      const picker = withNative.getByRole('button', { name: zh.reviewModel, exact: true })
      await picker.click()
      const search = page.getByRole('searchbox', { name: zh.reviewSearch })
      const checkMenuWidth = async () => {
        const menuWidth = await search.evaluate(
          (input) => input.closest('[data-match-anchor-width]')?.getBoundingClientRect().width,
        )
        const width = await picker.evaluate((anchor) => anchor.getBoundingClientRect().width)
        expect(Math.abs((menuWidth ?? 0) - width)).toBeLessThan(2)
      }
      await search.fill('７　Ｌｏｃａｌ')
      const chosen = 'DSH · Local AI · Review 7'
      await page.getByText(chosen, { exact: true }).waitFor()
      await checkMenuWidth()
      await page.screenshot({ path: join(output, 'review-native-search-zh.png'), animations: 'disabled' })
      await search.press('ArrowDown')
      await page.keyboard.press('Enter')
      await expect
        .poll(() => host.ctx.settings.describe().find((section) => section.ns === 'dsh-acp-adapter')?.value)
        .toMatchObject({
          aiApproval: true,
          reviewSelection: {
            profileId: 'dsh:review-local',
            model: 'review-7',
            identity: expect.stringMatching(/^[a-f0-9]{16}$/),
          },
        })
      await expect.poll(() => picker.textContent()).toContain(chosen)
      await expect
        .poll(() => withNative.getByRole('switch', { name: zh.reviewClaude, exact: true }).getAttribute('aria-checked'))
        .toBe('false')
      await page.setViewportSize({ width: 1280, height: 862 })
      await picker.evaluate((el) => el.scrollIntoView({ block: 'center' }))
      await picker.click()
      await page.getByRole('searchbox', { name: zh.reviewSearch }).waitFor()
      await checkMenuWidth()
      await page.screenshot({ path: join(output, 'review-native-menu-zh.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      directory()
      dispose()
      await page.reload()
      const withdrawn = await openAcpPluginDetail(page, 'zh')
      await withdrawn.getByText(zh.approvalSettings, { exact: true }).click()
      await withdrawn.getByText(zh.reviewModelMissing, { exact: true }).waitFor()
    } finally {
      try {
        await browser?.close()
      } finally {
        await host.close()
      }
    }
  },
  120_000,
)
