import { SessionId } from '@deepseek-ai/dsh-session'
import { writeComposerDraft } from '#host-support'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { expect } from 'vitest'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { expectAnchoredMenu } from './composer-dropdown.ts'
import { required } from './required.ts'
import type { launchAdapterWorld } from './scaffold.ts'

/** Exercise both picker modes and the hidden/aliased IDs with OpenCode's isolated loopback reply. */
export async function checkNativeModeControls(
  host: Awaited<ReturnType<typeof launchAdapterWorld>>,
  page: Page,
  evidence: string,
) {
  const service = host.ctx.get('dshAcp') as AcpRemoteService
  const roster = await host.ctx.agentPresets.remoteExportList()
  const nativePresets: string[] = []
  const compatibilityPresets: Record<string, string> = {}
  await page.setViewportSize({ width: 1680, height: 1000 })
  for (const preset of ['standard', 'ptc', 'minimal', 'cordis']) {
    const main = page.locator('[data-conversation-session]:visible:not([data-sidebar-chat] *)')
    const previous = await main.getAttribute('data-conversation-session')
    await page.getByRole('button', { name: 'New session', exact: true }).last().click()
    await expect.poll(() => main.getAttribute('data-conversation-session')).not.toBe(previous)
    const sessionId = SessionId(required(await main.getAttribute('data-conversation-session')))
    const agent = required(host.ctx.agents.get(sessionId))
    const effective = await host.ctx.agentPresets.select(agent, preset)
    expect(effective).toBe(preset === 'cordis' ? 'standard' : preset)
    expect(host.ctx.agentPresets.presetForSession(agent.session)).toBe(effective)
    if (preset === 'standard' || preset === 'ptc') {
      expect(roster.presets.some((row) => row.id === preset && !row.broken)).toBe(true)
      nativePresets.push(effective)
    } else {
      expect(roster.unavailable?.[preset]?.id).toBe(effective)
      compatibilityPresets[preset] = effective
    }
    await host.ctx.sessionController.selectModel({ sessionId, provider: 'acp-local', model: 'main/business' })
    const usage = main.getByRole('button', { name: 'View usage guide' })
    await usage.waitFor()
    expect(await main.locator('[data-acp-review-state]').count()).toBe(0)
    const mode = main.locator('[data-acp-agent-menu-trigger]')
    await mode.click()
    const planMode = page.getByRole('menuitem', { name: /^plan\b/i })
    await planMode.waitFor()
    await expectAnchoredMenu(page.getByRole('menu'), mode, main.locator('[data-composer-card]'))
    await page.screenshot({ path: join(evidence, 'agent-menu-' + preset + '.png'), animations: 'disabled' })
    await planMode.click()
    await expect.poll(() => mode.innerText()).toMatch(/plan/i)
    const done = host.whenTurnSettled(45_000)
    void done.catch(() => {})
    await writeComposerDraft(page, main.locator('[data-composer-input]'), 'Reply with a brief greeting.')
    await main.getByRole('button', { name: 'Send message', exact: true }).click()
    expect(await done).toBe(sessionId)
    await main.locator('[data-acp-review-state="ready"]').waitFor()
    expect(await main.locator('[data-slot="conversation.input.permission"] button').first().isVisible()).toBe(false)
    const actual = await service.agentSessionSnapshot(sessionId)
    expect(actual.freshness).toBe('live')
    expect(
      actual.currentModeId === 'plan' ||
        actual.configOptions?.some((o) => o.category === 'mode' && o.currentValue === 'plan'),
    ).toBe(true)
    if (preset === 'standard') {
      await host.ctx.settings.replace('locale', { preference: 'zh' })
      await main.getByRole('button', { name: 'AI 审批可用' }).waitFor()
      const draft = main.locator('[data-composer-input][contenteditable="true"]')
      const unsent = '保留这条草稿'
      await writeComposerDraft(page, draft, '')
      await draft.press('End')
      await page.keyboard.insertText(unsent)
      await expect.poll(() => draft.textContent()).toBe(unsent)
      await mode.click()
      await planMode.waitFor()
      expect(await draft.textContent()).toBe(unsent)
      expect(await page.getByRole('menuitem', { name: 'DSH 工具权限', exact: true }).count()).toBe(0)
      await page.screenshot({ path: join(evidence, 'agent-menu-zh.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      await planMode.waitFor({ state: 'hidden' })
      expect(await draft.textContent()).toBe(unsent)
      await writeComposerDraft(page, draft, '')
      await draft.press('End')
      await page.keyboard.insertText('/permission')
      await expect.poll(() => draft.textContent()).toBe('/permission')
      await draft.press('Enter')
      await page.getByText(/Agent 菜单.*DSH 工具权限.*\/permission <preset>/).waitFor()
      expect(await main.getByRole('option', { name: /完全/ }).count()).toBe(0)
      expect(await mode.innerText()).toMatch(/plan/i)
      await writeComposerDraft(page, draft, '')
      await page.mouse.move(0, 0)
      await page.screenshot({ path: join(evidence, 'composer-idle-zh.png'), animations: 'disabled' })
      await host.ctx.settings.replace('locale', { preference: 'en' })
    }
    await usage.click()
    const plan = page.getByRole('region', { name: /Usage guide/ })
    await plan.getByRole('link').first().waitFor()
    await plan.getByRole('button', { name: 'Close usage guide' }).click()
    await page.mouse.move(0, 0)
    await page.screenshot({ path: join(evidence, 'native-mode-' + preset + '.png'), animations: 'disabled' })
  }
  return { nativePresets, compatibilityPresets }
}
