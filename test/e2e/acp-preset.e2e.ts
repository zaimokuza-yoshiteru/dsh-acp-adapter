import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-compaction'
import { NativePermissionFixture } from './fixtures/native-permission.ts'
import { expectAnchoredMenu } from './composer-dropdown.ts'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import { openCompanion } from './companion.ts'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { firstTurnOptionsRecord } from '../../src/domain/session/first-turn-options.ts'

const isolationModes = ['default', 'scriptandstyle'] as const
it.each(isolationModes)('keeps Agent controls scoped to native DSH presets with %s isolation', async (isolation) => {
  const isolated = isolation === 'scriptandstyle'
  const host = await launchAdapterWorld({
    renderProbe: true,
    extraPatches: isolated ? ['- id: dsh-acp-adapter\n  __unstable_enable_client_isolation: scriptandstyle\n'] : [],
  })
  let browser: TestBrowser | undefined
  let restoreWrite: (() => void) | undefined
  const delayedWrite = Promise.withResolvers<void>()
  const durable = Promise.withResolvers<void>()
  const evidence = join(root, isolated ? '.local/e2e-acp-preset-isolated' : '.local/e2e-acp-preset')
  mkdirSync(evidence, { recursive: true })
  try {
    const roster = await host.ctx.agentPresets.remoteExportList()
    for (const id of ['standard', 'ptc']) {
      expect(roster.presets.find((row) => row.id === id)).toEqual(expect.objectContaining({ id }))
      expect(roster.presets.find((row) => row.id === id)?.broken).toBeUndefined()
    }
    expect(roster.presets.map(({ id }) => id)).not.toContain('acp-adapter')
    await expect(host.ctx.agentPresets.resolve('acp-adapter')).rejects.toMatchObject({ code: 'agent-preset/not-found' })
    expect(host.ctx.agentPresets.defaultId).toBe('standard')
    expect((await host.ctx.agentPresets.readDocument('standard')).content).toContain(
      '@deepseek-ai/dsh-compaction-basic',
    )
    expect(roster.unavailable).toMatchObject({ minimal: { id: 'minimal' }, cordis: { id: 'standard' } })
    expect((await host.ctx.agentPresets.readDocument('ptc')).content).toContain('@deepseek-ai/dsh-tool-registry-ptc')
    const skill = join(host.workspaceCwd, '.agents/skills/acp-preset-fixture')
    // Give the fixture its own project root rather than inheriting the scaffold checkout's skill root.
    execFileSync('git', ['init', '-q', host.workspaceCwd])
    mkdirSync(skill, { recursive: true })
    writeFileSync(
      join(skill, 'SKILL.md'),
      '---\nname: acp-preset-fixture\ndescription: Verify an ACP Agent in a standard DSH session.\n---\nACP_PRESET_SKILL_CONTENT\n',
    )
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        codex: {
          name: 'Preset fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          runtime: 'codex',
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'codex',
            MOCK_AGENT_NAME: 'OpenCode',
            MOCK_EXTRA_SETTING: '1',
            MOCK_LOG: join(host.workspaceCwd, 'agent.log'),
          },
        },
      },
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === 'acp-codex')).toBe(true))
    host.ctx.effect(() => host.ctx.llm.registerAdapter(['native-permission'], new NativePermissionFixture()))
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-codex', model: 'mock-model-a' })
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    await service.health({ agentId: 'codex', recheck: true })
    await expect.poll(async () => (await service.ownedProviderRoutes()).switchableProviders).toContain('acp-codex')
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const standardId = await page
      .locator('[data-conversation-session]')
      .first()
      .getAttribute('data-conversation-session')
    expect(standardId).not.toBeNull()
    const standard = host.ctx.agents.get(SessionId(standardId!))!
    expect(host.ctx.agentPresets.serviceFor(standard, 'compaction')).toBeDefined()
    const chooser = page.getByRole('button', { name: 'Legacy mode', exact: true })
    for (const theme of ['light', 'dark'] as const) {
      await page.setViewportSize({ width: 390, height: 844 })
      await page.emulateMedia({ colorScheme: theme })
      await chooser.click()
      const menu = page.getByRole('menu')
      await menu.waitFor()
      expect(await menu.getByRole('menuitem', { name: /^ACP\b/ }).count()).toBe(0)
      const bounds = await menu.boundingBox()
      expect(bounds).not.toBeNull()
      expect(bounds!.x).toBeGreaterThanOrEqual(0)
      expect(bounds!.x + bounds!.width).toBeLessThanOrEqual(390)
      expect(bounds!.y + bounds!.height).toBeLessThanOrEqual(844)
      await page.screenshot({ path: join(evidence, `preset-390-${theme}.png`) })
      await page.keyboard.press('Escape')
      await menu.waitFor({ state: 'hidden' })
    }
    await page.setViewportSize({ width: 1440, height: 1000 })
    const mainId = SessionId(standardId!)
    const card = page.locator(`[data-conversation-session="${mainId}"]`)
    const nativePermission = card.locator('[data-slot="conversation.input.permission"] button').first()
    const agentMode = card.locator('[data-acp-agent-menu-trigger]')
    if (isolated) {
      await expect.poll(() => page.locator('iframe[data-realm="@zaimokuza/dsh-acp-adapter"]').count()).toBe(1)
      expect(
        await page
          .locator('style[data-plugin="@zaimokuza/dsh-acp-adapter"]')
          .evaluateAll((styles) => styles.some((style) => style.textContent?.startsWith('@scope'))),
      ).toBe(true)
    }
    await expect.poll(() => agentMode.textContent()).toBe('Code · Brief')
    expect(await nativePermission.isVisible()).toBe(false)
    const extra = card.locator('[data-acp-expanded-setting]')
    expect(await extra.count()).toBe(0)
    await host.ctx.settings.update('dsh-acp-adapter', { expandAgentSettings: true })
    await extra.waitFor()
    await extra.click()
    await page.getByRole('menuitem', { name: 'Detailed', exact: true }).waitFor()
    await page.screenshot({ path: join(evidence, 'expanded-agent-settings.png') })
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 390, height: 844 })
    await extra.waitFor({ state: 'hidden' })
    await agentMode.click()
    await page.getByRole('menuitem', { name: /^Verbosity/ }).waitFor()
    await page.keyboard.press('Escape')
    await page.setViewportSize({ width: 1440, height: 1000 })
    await host.ctx.settings.update('dsh-acp-adapter', { expandAgentSettings: false })
    await extra.waitFor({ state: 'hidden' })
    // Mount a second real, independently bound composer in this document. A global
    // CSS rule or a global priority override would remove its DSH permission entry.
    for (const preset of ['ptc', 'minimal', 'cordis', 'standard']) {
      const other = await openCompanion(page, host.workspaceCwd, preset)
      await other.locator('[data-acp-agent-menu-trigger]').waitFor()
      expect(await other.locator('[data-slot="conversation.input.permission"] button').count()).toBe(0)
      expect(await agentMode.isVisible()).toBe(true)
    }
    const companion = page.locator('[data-test-companion="standard"]')
    await page.screenshot({ path: join(evidence, 'standard-composers.png') })
    await page.evaluate(() => globalThis.__DSH_ACP_COMPOSER_PROBE__!.shadowPermission(true))
    await expect.poll(() => page.getByRole('button', { name: 'External permission control' }).count()).toBe(2)
    await page.evaluate(() => globalThis.__DSH_ACP_COMPOSER_PROBE__!.shadowPermission(false))
    // Wait for the external permission control to disappear in both composers.
    await expect.poll(() => page.getByRole('button', { name: 'External permission control' }).count()).toBe(0)
    await expect.poll(() => agentMode.textContent()).toBe('Code · Brief')
    await agentMode.click()
    await expect.poll(() => agentMode.getAttribute('aria-expanded')).toBe('true')
    await page.getByRole('menuitem', { name: /^Plan\b/ }).waitFor()
    const description = page.getByRole('menuitem', { name: /^Plan\b/ }).locator('small')
    expect(await description.evaluate((el) => getComputedStyle(el).display)).toBe('block')
    await expectAnchoredMenu(page.getByRole('menu'), agentMode, card.locator('[data-composer-card]'))
    await page.screenshot({ path: join(evidence, 'agent-options-before-first-message.png') })
    expect(await page.getByRole('menuitem', { name: 'DSH tool permissions', exact: true }).count()).toBe(0)
    await page.keyboard.press('Escape')
    const mainDraft = card.locator('[data-composer-input]')
    await writeComposerDraft(page, mainDraft, '/permission')
    await mainDraft.press('Enter')
    await page.getByText(/Agent menu\..*DSH tool permissions.*\/permission <preset>/).waitFor()
    expect(await card.getByRole('option', { name: /Full access/i }).count()).toBe(0)
    await writeComposerDraft(page, mainDraft, '')
    const companionId = SessionId(
      (await companion.locator('[data-conversation-session]').getAttribute('data-conversation-session'))!,
    )
    expect(companionId).not.toBe(mainId)
    // Selecting a model also changes DSH's default for blank conversations.
    // Pin this conversation before selecting a different model in its neighbor.
    await host.ctx.sessionController.selectModel({ sessionId: mainId, provider: 'acp-codex', model: 'mock-model-a' })
    await host.ctx.sessionController.selectModel({ sessionId: companionId, provider: 'native-permission', model: 'a' })
    await vi.waitFor(() =>
      expect(host.ctx.agentDefaultModel.currentSelection()).toMatchObject({
        provider: 'native-permission',
        model: 'a',
      }),
    )
    const otherPermission = companion.locator('[data-slot="conversation.input.permission"] button').first()
    await otherPermission.click()
    const accessPicker = page.getByRole('menuitem', { name: /Full access/i })
    await accessPicker.waitFor()
    await expectAnchoredMenu(page.getByRole('menu'), otherPermission, companion.locator('[data-composer-card]'))
    await page.screenshot({ path: join(evidence, 'native-permission-dropdown.png') })
    await accessPicker.click()
    const risk = page.getByRole('dialog', { name: 'Enable Full access?' })
    await risk.waitFor()
    expect(await risk.getByRole('button', { name: 'Enable Full access', exact: true }).isDisabled()).toBe(true)
    await risk.getByRole('button', { name: 'Cancel', exact: true }).click()
    expect(await otherPermission.getAttribute('aria-label')).not.toMatch(/Full access/i)
    expect(await agentMode.textContent()).toBe('Code · Brief')
    expect(await nativePermission.count()).toBe(0)
    await host.ctx.sessionController.selectModel({
      sessionId: companionId,
      provider: 'acp-codex',
      model: 'mock-model-a',
    })
    await otherPermission.waitFor({ state: 'detached' })
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'E2E_ACP_PRESET')
    const send = card.getByRole('button', { name: 'Send message', exact: true })
    expect(await send.evaluate((button) => button.closest('[data-slot]')?.getAttribute('data-slot'))).toBe(
      'conversation.composer.bar',
    )
    const prototype: AcpRemoteService = Object.getPrototypeOf(service)
    const write = prototype.setAgentSessionOption
    const delayed = vi.spyOn(prototype, 'setAgentSessionOption').mockImplementationOnce(async function (
      this: AcpRemoteService,
      ...args
    ) {
      await delayedWrite.promise
      return write.apply(this, args)
    })
    restoreWrite = () => delayed.mockRestore()
    await agentMode.click()
    await page.getByRole('menuitem', { name: /^Plan\b/ }).click()
    await vi.waitFor(() => expect(delayed).toHaveBeenCalledOnce())
    await card.locator('[data-acp-intent-pending]').waitFor()
    const draft = card.locator('[data-composer-input]')
    const promptCount = () =>
      readFileSync(join(host.workspaceCwd, 'agent.log'), 'utf8').split('--> session/prompt ').length - 1
    await draft.press('Enter')
    await send.click()
    expect(promptCount()).toBe(0)
    await writeComposerDraft(page, companion.locator('[data-composer-input]'), 'Independent message')
    const companionTurn = host.whenTurnSettled()
    await companion.getByRole('button', { name: 'Send message', exact: true }).click()
    expect(await companionTurn).toBe(
      await companion.locator('[data-conversation-session]').getAttribute('data-conversation-session'),
    )
    expect(promptCount()).toBe(1)
    await expect.poll(() => agentMode.innerText(), { timeout: 10_000 }).toBe('Confirm Agent setting')
    // The deferred write must block submission without trapping users editing a long draft.
    await writeComposerDraft(page, draft, 'First')
    await draft.press('Shift+Enter')
    await page.keyboard.type('Second')
    await draft.press('Shift+Enter')
    await page.keyboard.type('Third')
    await card.getByRole('button', { name: 'Expand composer', exact: true }).click()
    await draft.press('Enter')
    await page.keyboard.type('Fourth')
    const multiline = 'First\nSecond\nThird\nFourth'
    await expect.poll(() => draft.innerText()).toBe(multiline)
    await page.screenshot({ path: join(evidence, 'expanded-pending-draft.png'), animations: 'disabled' })
    await draft.press('ControlOrMeta+Enter')
    await send.click()
    expect(await draft.innerText()).toBe(multiline)
    expect(promptCount()).toBe(1)
    await card.getByRole('button', { name: 'Collapse composer', exact: true }).click()
    await writeComposerDraft(page, draft, 'E2E_ACP_PRESET')
    await draft.press('Enter')
    await send.click()
    expect(promptCount()).toBe(1)
    await agentMode.click()
    await page.getByRole('menuitem', { name: 'Use current Agent settings' }).click()
    await card.locator('[data-acp-intent-pending]').waitFor({ state: 'hidden' })
    // The option was appended, but neither the write reply nor the live stream
    // may release this composer's Send until the Host durability checkpoint settles.
    const checkpoint = vi.fn()
    const offCheckpoint = host.ctx.on('session/flush', async (owner) => {
      if (owner.id !== mainId) return
      checkpoint()
      await durable.promise
    })
    await agentMode.click()
    await page.getByRole('menuitem', { name: /^Plan\b/ }).click()
    delayedWrite.resolve()
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalled(), { timeout: 5000 })
    await card.locator('[data-acp-intent-pending]').waitFor()
    await draft.press('Enter')
    await send.click()
    expect(promptCount()).toBe(1)
    durable.resolve()
    offCheckpoint()
    await card.locator('[data-acp-intent-pending]').waitFor({ state: 'hidden' })
    const stored = await host.ctx.sessionPersistence.open(mainId, 'read')
    try {
      const record = (await stored.read()).events
        .map(pluginRecordOf)
        .findLast((item) => item?.type === firstTurnOptionsRecord)
      expect(record?.data).toMatchObject({ choices: [{ kind: 'config', id: 'mode', value: 'plan' }] })
    } finally {
      await stored.close()
    }
    await expect.poll(() => agentMode.textContent()).toBe('Plan · Brief')
    restoreWrite()
    restoreWrite = undefined
    await page.evaluate(() => globalThis.__DSH_ACP_COMPOSER_PROBE__!.closeCompanion())
    let declaredTools: string[] | undefined
    host.ctx.on('llm/stream', (request, next) => {
      if (request.purpose === undefined && request.sessionId === mainId)
        declaredTools = request.tools?.map(({ name }) => name)
      return next()
    })
    const firstTurn = host.whenTurnSettled()
    await send.click()
    await page.getByText('E2E_ACP_PRESET_OK', { exact: true }).waitFor()
    const sessionId = await firstTurn
    const agent = host.ctx.agents.get(sessionId)!
    expect(sessionId).toBe(mainId)
    const log = readFileSync(join(host.workspaceCwd, 'agent.log'), 'utf8')
    expect(log).toContain('preset prompt mode=plan')
    // Standard owns delegation and conditionally exposes profile management.
    // The peer must see these capabilities only when the native step declared them.
    const wireTools: string[] = JSON.parse(/preset session=\S+ tools=(\[.*\])/.exec(log)![1]!)
    expect(declaredTools).toContain('subagent')
    for (const name of ['subagent', 'plugin_manager'])
      expect(wireTools.includes(name)).toBe(declaredTools!.includes(name))
    expect(host.ctx.agentPresets.presetForSession(agent.session)).toBe('standard')
    expect(host.ctx.agentPresets.serviceFor(agent, 'compaction')).toBeDefined()
    await page.reload()
    await page.getByText('E2E_ACP_PRESET_OK', { exact: true }).waitFor()
    expect(host.ctx.agentPresets.defaultId).toBe('standard')
    const manager = host.ctx.pluginManager
    const entry = (await manager.listPlugins()).find((row) => row.moduleName === '@zaimokuza/dsh-acp-adapter')!
    expect(await manager.setPluginEnabled(entry.entryId, false)).toMatchObject({ application: 'applied' })
    await nativePermission.waitFor()
    expect((await host.ctx.agentPresets.list()).some((row) => row.id === 'acp-adapter')).toBe(false)
    expect(host.ctx.agentPresets.presetForSession(agent.session)).toBe('standard')
    expect(await manager.setPluginEnabled(entry.entryId, true)).toMatchObject({ application: 'applied' })
    expect((await host.ctx.agentPresets.resolve('standard')).broken).toBeUndefined()
    expect(await manager.setBundleEnabled('@zaimokuza/dsh-acp-adapter', false)).toMatchObject({
      application: 'applied',
    })
    expect((await host.ctx.agentPresets.list()).some((row) => row.id === 'acp-adapter')).toBe(false)
    expect(host.ctx.agentPresets.presetForSession(agent.session)).toBe('standard')
    expect(await manager.setBundleEnabled('@zaimokuza/dsh-acp-adapter', true)).toMatchObject({
      application: 'applied',
    })
    expect((await host.ctx.agentPresets.resolve('standard')).broken).toBeUndefined()
    expect(host.ctx.agentPresets.defaultId).toBe('standard')
    await agentMode.waitFor()
    // The original ACP route remains selected while its control snapshot is stale.
    expect(await nativePermission.count()).toBe(0)
    await page.getByRole('button', { name: /^Select model, current Mock Model A/ }).click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page.getByRole('menuitemradio', { name: 'Mock Model B', exact: true }).click()
    await page
      .locator(`[data-conversation-session="${sessionId}"]`)
      .getByRole('button', { name: /^Select model, current Mock Model B/ })
      .waitFor()
    expect(agent.session.requestHeader()?.config.model).toBe('mock-model-a')
    const switched = host.whenTurnSettled()
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'E2E_ACP_PRESET_AFTER_MODEL_SWITCH')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    expect(await switched).toBe(sessionId)
    await expect.poll(() => page.getByText('E2E_ACP_PRESET_OK', { exact: true }).count()).toBe(2)
    expect(agent.session.requestHeader()?.config.model).toBe('mock-model-b')
    await expect.poll(() => nativePermission.count()).toBe(0)
    expect(host.ctx.agentPresets.defaultId).toBe('standard')
    expect(errors).toEqual([])
  } finally {
    durable.resolve()
    delayedWrite.resolve()
    restoreWrite?.()
    await browser?.close()
    await host.close()
  }
})

it('can resend the original message after the Agent refuses the pending model', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    const directory = join(host.workspaceCwd, 'switch-store')
    mkdirSync(directory)
    const fault = join(directory, 'fault')
    writeFileSync(fault, 'none')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        'switch-fixture': {
          name: 'Switch fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/model-switch-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SWITCH_DIRECTORY: directory, MOCK_SWITCH_AGENT_NAME: 'OpenCode' },
        },
      },
    })
    const provider = 'acp-switch-fixture'
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === provider)).toBe(true))
    await host.ctx.agentDefaultModel.saveSelection({ provider, model: 'a' })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    await page.getByRole('button', { name: 'Legacy mode', exact: true }).waitFor()
    const draft = page.locator('[data-composer-input]').first()
    const send = page.getByRole('button', { name: 'Send message', exact: true })
    const first = host.whenTurnSettled()
    await writeComposerDraft(page, draft, 'SWITCH_TEST_FIRST')
    await send.click()
    await page.getByText('Accepted SWITCH_TEST_FIRST', { exact: true }).waitFor()
    const id = await first
    const session = host.ctx.agents.get(id)!.session
    writeFileSync(fault, 'refuse')
    await page.getByRole('button', { name: /^Select model, current A\b/ }).click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page.getByRole('menuitemradio', { name: 'B', exact: true }).click()
    const selected = page.getByRole('button', { name: /^Select model, current B\b/ })
    await selected.waitFor()
    const upload = page.locator('input[type="file"]').first()
    await upload.setInputFiles({
      name: 'switch-original.txt',
      mimeType: 'text/plain',
      buffer: Buffer.from('original file'),
    })
    const failed = host.whenTurnSettled()
    await writeComposerDraft(page, draft, 'SWITCH_TEST_RETRY')
    await send.click()
    expect(await failed).toBe(id)
    expect(session.requestHeader()?.config.model).toBe('a')
    const original = session
      .snapshotEvents()
      .flatMap((event) =>
        event.type === 'agent/inbox/spliced'
          ? event.data.inserted.filter((message) =>
              message.content.some((part) => part.type === 'text' && part.text === 'SWITCH_TEST_RETRY'),
            )
          : [],
      )[0]
    expect(original?.content).toContainEqual(expect.objectContaining({ type: 'file' }))
    const resend = page.getByRole('button', { name: 'Resend unsent message', exact: true })
    await resend.waitFor()
    expect(await selected.isVisible()).toBe(true)
    await writeComposerDraft(page, draft, 'A different draft')
    await upload.setInputFiles({ name: 'switch-later.txt', mimeType: 'text/plain', buffer: Buffer.from('later file') })
    writeFileSync(fault, 'none')
    const resumed = host.whenTurnSettled()
    await resend.click()
    await page.getByText('Accepted SWITCH_TEST_RETRY', { exact: true }).waitFor()
    expect(await resumed).toBe(id)
    expect(session.requestHeader()?.config.model).toBe('b')
    const delivered = session
      .snapshotEvents()
      .filter(
        (event) =>
          event.type === 'user/message' &&
          event.data.content.some((part) => part.type === 'text' && part.text === 'SWITCH_TEST_RETRY'),
      )
    expect(delivered).toHaveLength(1)
    expect(delivered[0]?.data).toMatchObject({ content: original!.content })
    expect(await draft.innerText()).toContain('A different draft')
    expect(await page.getByText('switch-later.txt', { exact: true }).isVisible()).toBe(true)
    await resend.waitFor({ state: 'hidden' })
  } finally {
    await browser?.close()
    await host.close()
  }
})
