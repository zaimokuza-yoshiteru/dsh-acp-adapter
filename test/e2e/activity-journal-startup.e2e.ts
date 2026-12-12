import { existsSync } from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld } from './scaffold.ts'
import { openNativeSettings } from './plugin-panel.helpers.ts'
import type { AcpRemoteService, AcpRemoteServiceDeps } from '../../src/remote/service.js'

it.each(['en', 'zh'] as const)('keeps %s activity quiet while the initial ACP binding is committed', async (locale) => {
  const host = await launchAdapterWorld()
  const browser = await launchBrowser({ headless: true })
  const page = await newEnglishPage(browser)
  const gateDirectory = join(host.workspaceCwd, 'activity-journal-render-gate')
  const bindingGate = join(host.workspaceCwd, 'activity-binding-gate')
  const workspace = join(host.workspaceCwd, 'activity-startup')
  const agentLog = join(host.workspaceCwd, 'activity-journal-agent.log')
  await mkdir(gateDirectory, { recursive: true })
  await mkdir(bindingGate, { recursive: true })
  await host.ctx.settings.replace('dsh-acp-adapter', {
    agents: {
      codex: {
        name: 'Activity startup fixture',
        command: process.execPath,
        args: [join(process.cwd(), 'test/mock-agent/mock-agent.ts')],
        env: {
          HOME: host.workspaceCwd,
          MOCK_SCENARIO: 'regression',
          MOCK_PROFILE: 'codex',
          MOCK_LOG: agentLog,
          MOCK_RENDER_GATE_DIR: gateDirectory,
          MOCK_SESSION_NEW_GATE_DIR: bindingGate,
          MOCK_SESSION_NEW_GATE_CWD: workspace,
        },
      },
    },
  })
  await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-codex', model: 'mock-model-a' })

  // Hold the real first binding pending. In the Chinese run, also fail its first
  // ownership read once to exercise the shipped RPC mapping and client retry.
  const service = host.ctx.get('dshAcp') as AcpRemoteService
  const gates = (
    service as unknown as { resolved: { activityReadStatus: NonNullable<AcpRemoteServiceDeps['activityReadStatus']> } }
  ).resolved
  const firstRead =
    locale === 'zh'
      ? vi.spyOn(gates, 'activityReadStatus').mockImplementationOnce(async () => {
          throw new Error('temporary binding read failure')
        })
      : undefined
  const follow = service.activityFollow.bind(service)
  let opened = false
  let pendingReads = 0
  let failedOwnerReads = 0
  const observedFollow = vi.spyOn(service, 'activityFollow').mockImplementation(async function* (...args) {
    try {
      for await (const frame of follow(...args)) {
        if (frame.type === 'opened') opened = true
        yield frame
      }
    } catch (error) {
      if (typeof error === 'object' && error !== null && 'code' in error) {
        if (error.code === 'dsh-acp/activity-binding-pending') pendingReads++
        if (error.code === 'dsh-acp/activity-owner-unavailable') failedOwnerReads++
      }
      throw error
    }
  })

  try {
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd, 'activity-startup')
    if (locale === 'zh') {
      const settings = await openNativeSettings(page)
      await settings.getByRole('button', { name: 'General', exact: true }).click()
      await settings.getByRole('button', { name: 'English', exact: true }).click()
      await page.getByRole('menuitem', { name: '中文', exact: true }).click()
      await page
        .getByRole('dialog', { name: '设置', exact: true })
        .getByRole('button', { name: '关闭', exact: true })
        .click()
    }
    await page.evaluate(() => {
      const target = window as typeof window & { startupActivityHints?: string[] }
      target.startupActivityHints = []
      const capture = () => {
        for (const element of document.querySelectorAll('[data-acp-activity]')) {
          const text = element.textContent ?? ''
          if (/reconnecting|unavailable|retrying|重新连接|不可用|重试/i.test(text))
            target.startupActivityHints!.push(text)
        }
      }
      new MutationObserver(capture).observe(document.body, { subtree: true, childList: true, characterData: true })
    })
    const composer = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, composer, 'E2E_RENDER_STREAM')
    const send = page.getByRole('button', { name: locale === 'en' ? 'Send message' : '发送消息', exact: true })
    await expect.poll(() => send.isEnabled()).toBe(true)
    const settled = host.whenTurnSettled(30_000)
    void settled.catch(() => {})
    await send.click()

    // Starting the ACP process and reading ownership can take longer than Vitest's default poll.
    const startupWait = { timeout: 10_000 }
    await expect.poll(() => existsSync(join(bindingGate, 'waiting')), startupWait).toBe(true)
    await expect.poll(() => pendingReads, startupWait).toBeGreaterThanOrEqual(2)
    expect(opened).toBe(false)
    expect(failedOwnerReads).toBe(locale === 'zh' ? 1 : 0)
    expect(
      await page.evaluate(() => (window as typeof window & { startupActivityHints?: string[] }).startupActivityHints),
    ).toEqual([])
    expect(await page.locator('[data-acp-activity]').count()).toBe(0)
    await writeFile(join(bindingGate, 'continue'), 'continue')
    await page.getByText('E2E_RENDER_READY', { exact: true }).waitFor()
    await expect.poll(() => opened, startupWait).toBe(true)
    expect(
      await page.evaluate(() => (window as typeof window & { startupActivityHints?: string[] }).startupActivityHints),
    ).toEqual([])
    expect(
      await page
        .getByText(locale === 'en' ? 'Agent activity is temporarily unavailable.' : 'Agent 活动暂时不可用。', {
          exact: true,
        })
        .count(),
    ).toBe(0)
    const responseBlock = page.locator('[data-chat-flow-kind="assistant-step"]:not([hidden]) [data-streaming]')
    const renderedResponse = () => responseBlock.evaluateAll((elements) => elements.at(-1)?.textContent?.trim() ?? null)
    let expectedResponse = 'E2E_RENDER_READY'
    await expect.poll(renderedResponse).toBe(expectedResponse)
    await writeFile(join(gateDirectory, 'continue--1'), 'continue')
    for (let index = 0; index < 5; index += 1) {
      expectedResponse += `E2E_RENDER_CHUNK_${index}`
      await expect.poll(renderedResponse).toBe(expectedResponse)
      expect(
        await page
          .getByText(locale === 'en' ? 'Agent activity is temporarily unavailable.' : 'Agent 活动暂时不可用。', {
            exact: true,
          })
          .count(),
      ).toBe(0)
      await writeFile(join(gateDirectory, `continue-${index}`), 'continue')
    }
    await settled
  } finally {
    observedFollow.mockRestore()
    firstRead?.mockRestore()
    await writeFile(join(bindingGate, 'continue'), 'cleanup')
    await page.close()
    await browser.close()
    await host.close()
  }
})
