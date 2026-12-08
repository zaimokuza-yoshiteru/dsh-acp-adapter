import { required } from './required.ts'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { join } from 'node:path'
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { createHash } from 'node:crypto'
import { createRequire } from 'node:module'
import { expect, it, vi } from 'vitest'
import { launchWebScaffold } from '#host-scaffold'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import type { AcpRemoteService } from '../../src/remote/service.js'
import { installedAdapterDirectory, root } from './scaffold.ts'

it('unloads and remounts ACP through the native plugin manager without restarting DSH', async () => {
  const host = await launchWebScaffold({
    profile: { packages: [{ dir: installedAdapterDirectory, enabled: true }] },
  })
  let browser!: TestBrowser
  const errors: string[] = []
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        devin: {
          name: 'Lifecycle fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'devin' },
        },
      },
    })
    const routed = () => host.ctx.llm.listProviders().some((row) => row.id === 'acp-devin')
    await vi.waitFor(() => expect(routed()).toBe(true))
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-devin', model: 'mock-model-a' })
    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
    })
    const page = await newEnglishPage(browser)
    page.on('pageerror', (error) => errors.push(error.message))
    const packageName = '@zaimokuza/dsh-acp-adapter'
    const installed = createRequire(join(host.harnessHome, 'profiles/scaffold/package.json'))
    const hostEntry = installed.resolve(packageName)
    const clientEntry = installed.resolve(packageName + '/client')
    expect(realpathSync(hostEntry)).toBe(realpathSync(join(installedAdapterDirectory, 'lib/index.js')))
    expect(realpathSync(clientEntry)).toBe(realpathSync(join(installedAdapterDirectory, 'lib/client.js')))
    const served = page.waitForResponse(
      (response) =>
        response.url().includes(packageName + '/client.js') && response.request().resourceType() === 'script',
    )
    await page.goto(host.authenticatedUrl)
    const script = await served
    const body = await script.body()
    // DSH concatenates factory scripts and writes one source map trailer for the whole HTTP response.
    const factory = readFileSync(clientEntry, 'utf8')
      .replace(/\s*\/\/# sourceMappingURL=[^\r\n]*\s*$/, '')
      .trimEnd()
    expect(script.ok()).toBe(true)
    expect(body.includes(factory)).toBe(true)
    const evidence = process.env.DSH_E2E_EVIDENCE_DIR
    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      const digest = (bytes: Buffer | string) => createHash('sha256').update(bytes).digest('hex')
      writeFileSync(
        join(evidence, 'adapter-package-origin.json'),
        JSON.stringify(
          {
            packageVersion: installed(packageName + '/package.json').version,
            hostEntry: realpathSync(hostEntry),
            hostSha256: digest(readFileSync(hostEntry)),
            clientEntry: realpathSync(clientEntry),
            clientSha256: digest(readFileSync(clientEntry)),
            clientFactorySha256: digest(factory),
            scriptResponseSha256: digest(body),
            scriptContainsCompleteFactory: true,
            scriptStatus: script.status(),
          },
          null,
          2,
        ),
      )
    }
    await connectFreshWorkspace(page, host.workspaceCwd)
    const send = async (text: string) => {
      await writeComposerDraft(page, page.locator('[data-composer-input]').first(), text)
      await page.getByRole('button', { name: 'Send message', exact: true }).click()
    }
    let settled = host.whenTurnSettled()
    await send('E2E_MESSAGE')
    let previousSessionId = await settled
    const controls = page.locator('[data-acp-agent-menu-trigger]')
    await controls.waitFor()
    const manager = host.ctx.pluginManager
    const entry = required((await manager.listPlugins()).find((row) => row.moduleName === '@zaimokuza/dsh-acp-adapter'))
    expect(entry.readOnlyReason).toBeUndefined()
    for (const active of [false, true]) {
      if (active) {
        settled = host.whenTurnSettled()
        await send('E2E_CONTROLS_WAIT')
        await page.getByText('E2E_CONTROLS_RUNNING', { exact: true }).waitFor()
      }
      expect(await manager.setPluginEnabled(entry.entryId, false)).toMatchObject({ application: 'applied' })
      await vi.waitFor(() => expect(routed()).toBe(false))
      await controls.waitFor({ state: 'hidden' })
      if (active) expect(await settled).toBe(previousSessionId)
      expect(await manager.setPluginEnabled(entry.entryId, true)).toMatchObject({ application: 'applied' })
      await vi.waitFor(() => expect(routed()).toBe(true))
      const [creation] = await Promise.all([
        page.waitForResponse('**/api/session/create'),
        page.getByRole('button', { name: 'New session', exact: true }).filter({ hasText: 'New Session' }).click(),
      ])
      const created = (await creation.json()) as { result: { ok: boolean; value: { sessionId: string } } }
      expect(created).toMatchObject({ result: { ok: true, value: { sessionId: expect.any(String) } } })
      const sessionId = created.result.value.sessionId
      expect(sessionId).not.toBe(previousSessionId)
      expect(sessionId.length).toBeGreaterThan(0)
      const conversation = page.locator(`[data-conversation-session="${sessionId}"]`)
      const composer = conversation.locator('[data-composer-input][contenteditable="true"]')
      await composer.waitFor({ state: 'visible' })
      settled = host.whenTurnSettled()
      await writeComposerDraft(page, composer, 'E2E_MESSAGE')
      await conversation.getByRole('button', { name: 'Send message', exact: true }).click()
      const settledSessionId = await settled
      expect(settledSessionId).toBe(sessionId)
      await conversation.getByText('E2E_DONE mock-model-a', { exact: true }).waitFor()
      const snapshot = await (host.ctx.get('dshAcp') as AcpRemoteService).agentSessionSnapshot(settledSessionId)
      expect(snapshot.freshness).toBe('live')
      const remountedControls = conversation.locator('[data-acp-agent-menu-trigger]')
      await remountedControls.waitFor()
      await page.locator(`[data-row-key="session:${sessionId}"][aria-selected="true"]`).waitFor()
      previousSessionId = settledSessionId
    }
    expect(errors).toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await host.close()
    }
  }
}, 120_000)
