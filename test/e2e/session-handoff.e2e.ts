import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { LlmAdapter, type GenerateOptions, type StreamChunk } from '@deepseek-ai/dsh-llm'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { lanBrowserOptions, launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { launchAdapterWorld, root, type AdapterWorld } from './scaffold.ts'
import { required } from './required.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { handoffWorkspaces } from '../../src/host/handoff/destination.ts'
import { dockSessionBeside } from './session-panel.ts'
import { openAcpPluginDetail, returnToConversation } from './plugin-panel.helpers.ts'
import type { Page } from 'playwright'
import { CREATOR_PLAN, type CreatorRecord } from '../mock-agent/creator-turn.ts'
import { OPTIONAL_TOOL_PLAN, type OptionalToolRecord } from '../mock-agent/optional-tools-turn.ts'
import { callResult } from './optional-tool-world.ts'

class HandoffSource extends LlmAdapter {
  summaries = 0
  override providerInfo(provider: string) {
    return { id: provider, name: 'Handoff source' }
  }
  override async listModels(provider: string) {
    return ['source-model', 'other-default'].map((id) => ({ provider, id, name: id }))
  }
  override async resolveModel(provider: string, model: string) {
    return { provider, id: model, name: model, context: { contextWindow: 128000 } }
  }
  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const summary = options.messages.some(
      (m) => m.role === 'user' && m.source?.kind === 'acp-handoff' && m.source.part === 'summary',
    )
    if (summary) this.summaries++
    yield {
      type: 'text-delta',
      index: 0,
      text: summary ? 'Generated brief containing SOURCE_ONLY' : 'Source session ready.',
    }
    yield { type: 'finish', reason: { kind: 'stop' } }
  }
}

async function prepare(host: AdapterWorld, page: Page, scenario: string, browser: TestBrowser) {
  const provider = 'handoff-fixture'
  const log = join(host.workspaceCwd, 'handoff-target.log')
  const sourceAdapter = new HandoffSource()
  const targetPrompts = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter((line) => line.includes('regression prompt='))
      : []
  host.ctx.effect(() => host.ctx.llm.registerAdapter([provider], sourceAdapter))
  await host.ctx.settings.replace('dsh-acp-adapter', {
    agents: {
      codex: {
        name: 'Handoff target',
        command: process.execPath,
        args: [join(root, 'test/mock-agent/mock-agent.ts')],
        env: {
          HOME: host.workspaceCwd,
          MOCK_PROFILE: 'codex',
          MOCK_SCENARIO: 'regression',
          MOCK_LOG: log,
          ...(scenario === 'search' && { MOCK_OPTIONAL_TOOL_RESULTS: join(host.workspaceCwd, 'handoff-search.jsonl') }),
          ...(scenario.startsWith('history') && {
            MOCK_CREATOR_RESULTS: join(host.workspaceCwd, 'history-reads.jsonl'),
          }),
        },
      },
    },
  })
  await expect.poll(() => host.ctx.llm.listProviders().some((route) => route.id === 'acp-codex')).toBe(true)
  await host.ctx.agentDefaultModel.saveSelection({ provider, model: 'source-model' })
  const trace: string[] = []
  const evidence = process.env.DSH_E2E_EVIDENCE_DIR
  if (evidence) {
    mkdirSync(evidence, { recursive: true })
    page.on('pageerror', (err) => trace.push(err.message))
    page.on('response', (response) => {
      if (!response.url().includes('/api/dshAcp/handoff')) return
      void response
        .json()
        .then((frame) => {
          const result = frame.result
          trace.push(
            JSON.stringify({
              command: response.request().postDataJSON().payload.args.command.kind,
              phase: result?.value?.phase,
              target: result?.value?.destinationSessionId,
              error: result?.error?.code,
              message: result?.error?.message,
            }),
          )
          writeFileSync(join(evidence, `handoff-${scenario}-rpcs.jsonl`), trace.join('\n'))
        })
        .catch(() => {})
    })
  }
  const removeMode =
    scenario === 'removed-mode'
      ? await host.ctx.agentPresets.register({ id: 'temporary-handoff', name: 'Temporary mode', plugins: [] })
      : undefined
  await page.goto(host.authenticatedUrl)
  await connectFreshWorkspace(page, host.workspaceCwd)
  if (removeMode) {
    await page.getByRole('button', { name: 'Legacy mode', exact: true }).click()
    await page.getByRole('menuitem', { name: /^Temporary mode/ }).click()
    await page.getByRole('button', { name: 'Temporary mode', exact: true }).waitFor()
  }
  const settled = host.whenTurnSettled()
  await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'Please discuss SOURCE_ONLY.')
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  const sourceId = await settled
  await page.getByText('Source session ready.', { exact: true }).waitFor()
  await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'My unsent source draft')
  const originalDefault = { provider, model: 'other-default' }
  await host.ctx.agentDefaultModel.saveSelection(originalDefault)
  const defaultSettings = () =>
    required(host.ctx.settings.describe({ redactSecrets: true }).find((entry) => entry.ns === 'agent-default-model'))
  const source = page.locator(`[data-conversation-session="${sourceId}"]:visible`)
  const active = page.locator('[data-conversation-session]:visible').first()
  const dialog = page.getByRole('dialog', { name: /^Switch to .*Mock Model B$/ })
  const blank = dialog.getByRole('button', { name: 'Start blank', exact: true })
  const handoff = dialog.getByRole('button', { name: 'Hand off session', exact: true })
  const editor = page.locator('[data-acp-handoff-editor]')
  const documentField = editor.getByRole('textbox', { name: 'Handoff document', exact: true })
  const choose = async () => {
    const revision = defaultSettings().revision
    await source.getByRole('button', { name: /^Select model/ }).click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page.getByRole('menuitemradio', { name: 'Mock Model B', exact: true }).click()
    await blank.waitFor()
    // The native picker and its compensation each save the profile and reconcile the Loader.
    // A read between those two writes can still see either the initial or provisional default.
    await expect
      .poll(
        () => {
          const saved = defaultSettings()
          return {
            bothWritesObserved: saved.revision >= revision + 2,
            saved: saved.user,
            active: host.ctx.agentDefaultModel.currentSelection(),
          }
        },
        { timeout: 10_000, message: 'native model picker save and restoration' },
      )
      .toEqual({ bothWritesObserved: true, saved: originalDefault, active: originalDefault })
  }
  const expectOriginalDefault = (checkpoint: string) => {
    expect(defaultSettings().user, checkpoint).toEqual(originalDefault)
    expect(host.ctx.agentDefaultModel.currentSelection(), checkpoint).toEqual(originalDefault)
  }
  const backToSource = async () => {
    await page.locator(`[data-row-key="session:${sourceId}"]`).click()
    await source.getByRole('button', { name: /^Select model, current source-model/ }).waitFor()
    expect(await source.locator('[data-composer-input]').innerText()).toBe('My unsent source draft')
  }
  const hasHistoryTool = async (id: string) => {
    const agent = required(host.ctx.agents.get(SessionId(id)))
    return host.ctx.tools.get('read_handoff_history', agent) !== undefined
  }
  const preview = async () => {
    await handoff.click()
    await expect.poll(() => documentField.inputValue({ timeout: 10000 })).toBe('Generated brief containing SOURCE_ONLY')
    expect(await editor.getByRole('checkbox').isChecked()).toBe(false)
    const id = required(await active.getAttribute('data-conversation-session'))
    expect(id).not.toBe(sourceId)
    expect(await hasHistoryTool(id)).toBe(false)
    return id
  }

  return {
    host,
    browser,
    page,
    source,
    active,
    sourceId,
    dialog,
    blank,
    handoff,
    editor,
    documentField,
    sourceAdapter,
    removeMode,
    targetPrompts,
    choose,
    backToSource,
    hasHistoryTool,
    preview,
    expectOriginalDefault,
    evidence,
  }
}

async function enterSourceCheckout(host: AdapterWorld, sourceId: string) {
  const registry = required(handoffWorkspaces(host.ctx))
  const project = required(registry.resolveBySession(SessionId(sourceId)))
  const cwd = registry.environments.mainDirectory(project.defaultEnvironmentId)
  const reference = join(host.workspaceCwd, 'handoff-reference')
  mkdirSync(reference)
  await registry.environments.setResources(project.defaultEnvironmentId, [
    { kind: 'dir', path: cwd },
    { kind: 'dir', path: reference },
  ])
  const git = (...args: string[]) => execFileSync('git', args, { cwd, stdio: 'pipe' })
  git('init', '--quiet')
  git(
    '-c',
    'user.name=DSH Fixture',
    '-c',
    'user.email=fixture@example.invalid',
    'commit',
    '--allow-empty',
    '-qm',
    'base',
  )
  const checkout = join(cwd, 'feature-checkout')
  git('worktree', 'add', '--quiet', '--detach', checkout)
  const agent = required(host.ctx.agents.get(SessionId(sourceId)))
  return { project, cwd, checkout: await host.ctx.workingDirectory.set(agent, checkout) }
}

async function withHandoff(scenario: string, run: (fixture: Awaited<ReturnType<typeof prepare>>) => Promise<void>) {
  const remoteAuthority = scenario === 'blank' && !process.env.DSH_E2E_ELECTRON ? 'acp-lan.test' : undefined
  const host = await launchAdapterWorld({
    remoteAuthority,
    optionalBundles: scenario === 'search' ? ['session-search'] : [],
  })
  let browser: TestBrowser | undefined
  try {
    browser = await launchBrowser({
      headless: true,
      ...lanBrowserOptions(remoteAuthority),
    })
    const page = await newEnglishPage(browser)
    const fixture = await prepare(host, page, scenario, browser)
    if (remoteAuthority)
      expect(await page.evaluate(() => [window.isSecureContext, typeof window.crypto.randomUUID])).toEqual([
        false,
        'undefined',
      ])
    await run(fixture)
  } finally {
    await browser?.close()
    await host.close()
  }
}

it('preserves a Devin draft through cancel and blank before delivering only the edited handoff to Codex', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    const evidence = process.env.DSH_E2E_EVIDENCE_DIR
    if (evidence) mkdirSync(evidence, { recursive: true })
    const log = (profile: string) => join(host.workspaceCwd, profile + '-handoff.log')
    const prompts = (profile: string) =>
      existsSync(log(profile))
        ? readFileSync(log(profile), 'utf8')
            .split('\n')
            .filter((line) => line.includes('regression prompt='))
        : []
    const fixture = (id: 'devin' | 'codex') => ({
      name: id === 'devin' ? 'Devin' : 'Codex',
      command: process.execPath,
      args: [join(root, 'test/mock-agent/mock-agent.ts')],
      env: { HOME: host.workspaceCwd, MOCK_PROFILE: id, MOCK_SCENARIO: 'regression', MOCK_LOG: log(id) },
    })
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: { devin: fixture('devin'), codex: fixture('codex') } })
    await expect
      .poll(() => host.ctx.llm.listProviders().map((row) => row.id))
      .toEqual(expect.arrayContaining(['acp-devin', 'acp-codex']))
    const original = { provider: 'acp-devin', model: 'mock-model-a' }
    await host.ctx.agentDefaultModel.saveSelection(original)
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    const capture = async (name: string) => {
      if (evidence) await page.screenshot({ path: join(evidence, 'handoff-' + name + '.png'), animations: 'disabled' })
    }
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const active = page.locator('[data-conversation-session]:visible').first()
    const input = active.locator('[data-composer-input]')
    await writeComposerDraft(page, input, 'Review the patch marked SOURCE_ONLY.')
    const settled = host.whenTurnSettled()
    await active.getByRole('button', { name: 'Send message', exact: true }).click()
    const source = await settled
    await active.getByText('E2E_DONE mock-model-a', { exact: true }).waitFor()
    await writeComposerDraft(page, input, 'DRAFT-A')
    const dialog = page.getByRole('dialog', { name: /^Switch to .*Mock Model B$/ })
    const checkSource = async () => {
      await active.getByRole('button', { name: /^Select model, current Mock Model A/ }).waitFor()
      expect(await active.getAttribute('data-conversation-session')).toBe(source)
      await expect.poll(() => input.innerText()).toBe('DRAFT-A')
      expect(await input.isEditable()).toBe(true)
      await expect.poll(() => host.ctx.agentDefaultModel.currentSelection()).toEqual(original)
    }
    const choose = async () => {
      await active.getByRole('button', { name: /^Select model/ }).click()
      await page.getByRole('menuitem', { name: /^Model/ }).click()
      await page
        .getByRole('menuitemradio', { name: 'Mock Model B', exact: true })
        .filter({ has: page.locator('[data-provider-id="acp-codex"]') })
        .click()
      await dialog.waitFor()
    }
    const restore = async () => {
      await page.locator('[data-row-key="session:' + source + '"]').click()
      await checkSource()
    }
    await choose()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    await checkSource()
    await capture('cancel')
    await choose()
    await dialog.getByRole('button', { name: 'Start blank', exact: true }).click()
    await active.getByRole('button', { name: /^Select model, current Mock Model B/ }).waitFor()
    const blank = required(await active.getAttribute('data-conversation-session'))
    expect(blank).not.toBe(source)
    expect((await input.innerText()).trim()).toBe('')
    expect(await active.getByText(/SOURCE_ONLY|DRAFT-A/).count()).toBe(0)
    expect(prompts('codex')).toHaveLength(0)
    expect(prompts('devin')).toHaveLength(1)
    await capture('blank')
    await restore()
    await choose()
    await dialog.getByRole('button', { name: 'Hand off session', exact: true }).click()
    const editor = page.locator('[data-acp-handoff-editor]')
    const document = editor.getByRole('textbox', { name: 'Handoff document', exact: true })
    await document.waitFor()
    await expect.poll(() => document.inputValue(), { timeout: 15_000 }).toContain('E2E_DONE mock-model-a')
    const destination = SessionId(required(await active.getAttribute('data-conversation-session')))
    expect(destination).not.toBe(source)
    await document.fill('SUMMARY-B')
    expect(await editor.getByRole('checkbox').isChecked()).toBe(false)
    expect(prompts('codex')).toHaveLength(0)
    await capture('edited')
    await editor.getByRole('button', { name: 'Send', exact: true }).click()
    await active.getByText('E2E_DONE mock-model-b', { exact: true }).waitFor()
    expect(host.ctx.tools.get('read_handoff_history', required(host.ctx.agents.get(destination)))).toBeUndefined()
    await restore()
    await capture('returned')
    expect(prompts('devin')).toHaveLength(2)
    expect(prompts('devin').join('')).not.toContain('DRAFT-A')
    const received = prompts('codex')
    expect(received).toHaveLength(1)
    expect(received[0]?.match(/SUMMARY-B/g)).toHaveLength(1)
    expect(received[0]).not.toMatch(/DRAFT-A|SOURCE_ONLY|E2E_DONE mock-model-a|read_handoff_history/)
    if (evidence)
      writeFileSync(
        join(evidence, 'handoff-result.json'),
        JSON.stringify(
          {
            originalCalls: prompts('devin').length,
            blankCalls: 0,
            acceptedSummaries: received.length,
            draftPreserved: (await input.innerText()) === 'DRAFT-A',
            editable: await input.isEditable(),
            historyGranted: false,
            draftSent: false,
            sourceTextSent: false,
          },
          null,
          2,
        ),
      )
  } finally {
    await browser?.close()
    await host.close()
  }
})

it('creates a blank session by default without requesting source content or changing the default model', async () => {
  await withHandoff(
    'blank',
    async ({
      host,
      page,
      active,
      source,
      sourceId,
      dialog,
      blank,
      choose,
      backToSource,
      targetPrompts,
      sourceAdapter,
      hasHistoryTool,
      expectOriginalDefault,
      evidence,
    }) => {
      const { project, cwd } = await enterSourceCheckout(host, sourceId)
      await choose()
      expect(sourceAdapter.summaries).toBe(0)
      expect(targetPrompts()).toHaveLength(0)
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      expect(await source.locator('[data-composer-input]').innerText()).toBe('My unsent source draft')
      await choose()
      await expect.poll(() => blank.evaluate((element) => element === window.document.activeElement)).toBe(true)
      expect(await dialog.getByText(/may use quota/).isVisible()).toBe(true)
      if (evidence) await page.screenshot({ path: join(evidence, 'handoff-blank-default.png'), animations: 'disabled' })
      const original = required(page.viewportSize())
      await page.setViewportSize({ width: 390, height: 844 })
      expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      if (evidence) await page.screenshot({ path: join(evidence, 'handoff-blank-390.png'), animations: 'disabled' })
      await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
      await host.ctx.settings.replace('locale', { preference: 'zh' })
      await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
      await page
        .getByRole('dialog')
        .getByText(/可能消耗额度/)
        .waitFor()
      if (evidence) await page.screenshot({ path: join(evidence, 'handoff-choice-zh.png'), animations: 'disabled' })
      await host.ctx.settings.replace('locale', { preference: 'en' })
      await host.ctx.settings.replace('ui-theme', { preference: 'light' })
      await blank.waitFor()
      await page.setViewportSize(original)
      await blank.focus()
      await page.keyboard.press('Enter')
      await dialog.waitFor({ state: 'hidden' })
      await active.getByRole('button', { name: /^Select model, current Mock Model B/ }).waitFor()
      const blankId = required(await active.getAttribute('data-conversation-session'))
      expect(blankId).not.toBe(sourceId)
      const blankAgent = required(host.ctx.agents.get(SessionId(blankId)))
      expect(host.ctx.workingDirectory.get(blankAgent.session)).toBe(cwd)
      expect(project.sessionIds).toContain(blankAgent.id)
      expect(await active.getAttribute('data-content-phase')).toBe('hero')
      expect(await active.getByText(/SOURCE_ONLY/).count()).toBe(0)
      expect((await active.locator('[data-composer-input]').innerText()).trim()).toBe('')
      expect(sourceAdapter.summaries).toBe(0)
      expect(targetPrompts()).toHaveLength(0)
      expectOriginalDefault('after creating the blank destination, before its first message')
      const blankTurn = host.whenTurnSettled()
      await writeComposerDraft(page, active.locator('[data-composer-input]'), 'Please handle this standalone task.')
      await active.getByRole('button', { name: 'Send message', exact: true }).click()
      expect(await blankTurn).toBe(blankId)
      await active.getByText('E2E_DONE mock-model-b', { exact: true }).waitFor()
      expectOriginalDefault('after the first independent user message in the blank destination')
      expect(await hasHistoryTool(blankId)).toBe(false)
      expect(targetPrompts()).toHaveLength(1)
      expect(targetPrompts()[0]).not.toMatch(/SOURCE_ONLY|My unsent source draft|read_handoff_history/)
      await backToSource()
    },
  )
})

async function captureHandoffClipboard(page: Page) {
  const clipboard: string[] = []
  await page.exposeFunction('captureHandoff', (text: string) => clipboard.push(text))
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: {
        writeText: async (text: string) =>
          (window as unknown as { captureHandoff: (text: string) => Promise<void> }).captureHandoff(text),
      },
    })
  })
  return clipboard
}

it('keeps legacy SSH delivery manual and copies the edited draft without history or active references', async () => {
  await withHandoff(
    'legacy-ssh',
    async ({ host, page, choose, preview, editor, documentField, targetPrompts, hasHistoryTool, evidence }) => {
      await choose()
      const id = await preview()
      const agent = required(host.ctx.agents.get(SessionId(id)))
      const cwd = host.ctx.workingDirectory.get(agent.session)
      const legacy = { cwd, environment: { id: 'legacy-test-host', cwd } }
      agent.session.append('workspace-root/change', legacy)
      const clipboard = await captureHandoffClipboard(page)
      const document = 'Edited draft @[source](dsh-session:Ingi) with /review example'
      const instruction = 'Verify /review with pnpm --filter @scope/app test and check dsh-session:Ingi'
      await documentField.fill(document)
      await editor.getByRole('textbox', { name: /What should happen next/ }).fill(instruction)
      await editor.getByRole('checkbox').check()
      await editor.getByRole('button', { name: 'Send', exact: true }).click()
      const copy = editor.getByRole('button', { name: 'Copy handoff', exact: true })
      await copy.waitFor()
      expect(clipboard).toHaveLength(0)
      await copy.click()
      await editor.getByText(/Document and task copied/).waitFor()
      expect(clipboard).toHaveLength(1)
      expect(clipboard[0]).toContain('Decode each JSON object once.')
      const blocks = clipboard[0]!.split(/\r?\n\r?\n/u)
      expect(JSON.parse(blocks[1]!)).toEqual({ document })
      expect(JSON.parse(blocks[3]!)).toEqual({ instruction })
      expect(clipboard[0]).not.toMatch(/SOURCE_ONLY|dsh-session:|@|read_handoff_history|\s\/review\s/)
      expect(targetPrompts()).toHaveLength(0)
      expect(await hasHistoryTool(id)).toBe(false)
      if (evidence) await page.screenshot({ path: join(evidence, 'handoff-manual-copy.png'), animations: 'disabled' })
      const originalSize = required(page.viewportSize())
      await page.setViewportSize({ width: 390, height: 844 })
      await expect.poll(() => editor.evaluate((form) => form.scrollWidth <= form.clientWidth + 1)).toBe(true)
      await documentField.focus()
      expect(await documentField.evaluate((field) => field.closest('label')?.firstChild?.textContent?.trim())).toBe(
        'Handoff document',
      )
      await page.keyboard.press('Tab')
      const task = editor.getByRole('textbox', { name: /What should happen next/ })
      expect(await task.evaluate((field) => window.document.activeElement === field)).toBe(true)
      await copy.scrollIntoViewIfNeeded()
      if (evidence)
        await page.screenshot({ path: join(evidence, 'handoff-manual-copy-390.png'), animations: 'disabled' })
      await page.setViewportSize(originalSize)
      await editor.getByRole('button', { name: 'Discard handoff', exact: true }).click()
      await page
        .getByRole('dialog', { name: 'Discard this handoff draft?' })
        .getByRole('button', { name: 'Discard handoff', exact: true })
        .click()
      await editor.waitFor({ state: 'hidden' })
      const migration = page.locator('[data-acp-legacy-tool-environment]:visible')
      await migration.waitFor()
      if (evidence) await page.screenshot({ path: join(evidence, 'handoff-legacy-host.png'), animations: 'disabled' })
      agent.session.append('workspace-root/change', { cwd })
      await migration.waitFor({ state: 'hidden' })
      expect(targetPrompts()).toHaveLength(0)
    },
  )
})

it('checks a removed source mode before requesting a handoff summary', async () => {
  await withHandoff(
    'removed-mode',
    async ({
      host,
      page,
      source,
      choose,
      handoff,
      dialog,
      blank,
      sourceAdapter,
      targetPrompts,
      removeMode,
      evidence,
    }) => {
      await choose()
      await required(removeMode)()
      await handoff.click()
      await dialog.getByRole('alert').filter({ hasText: 'No summary was requested.' }).waitFor({ timeout: 10000 })
      expect(sourceAdapter.summaries).toBe(0)
      expect(targetPrompts()).toHaveLength(0)
      if (evidence) await page.screenshot({ path: join(evidence, 'removed-mode-after.png'), animations: 'disabled' })
      await page.setViewportSize({ width: 390, height: 844 })
      await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
      await host.ctx.settings.replace('locale', { preference: 'zh' })
      const narrow = page.getByRole('dialog')
      await narrow.getByRole('alert').filter({ hasText: '未请求摘要' }).waitFor()
      await expect.poll(() => page.evaluate(() => document.documentElement.style.colorScheme)).toBe('dark')
      expect(await narrow.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      if (evidence) await page.screenshot({ path: join(evidence, 'removed-mode-zh-390.png'), animations: 'disabled' })
      await host.ctx.settings.replace('locale', { preference: 'en' })
      await blank.click()
      await dialog.getByRole('button', { name: 'Create with the default mode', exact: true }).waitFor()
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
      expect(await source.locator('[data-composer-input]').innerText()).toBe('My unsent source draft')
      expect(sourceAdapter.summaries).toBe(0)
    },
  )
})

it('discards a handoff preview without delivering content or granting access to history', async () => {
  await withHandoff(
    'discard',
    async ({ page, choose, preview, editor, targetPrompts, sourceAdapter, hasHistoryTool, backToSource, evidence }) => {
      await choose()
      const discardedId = await preview()
      await editor.getByRole('button', { name: 'Discard handoff', exact: true }).click()
      const confirm = page.getByRole('dialog', { name: 'Discard this handoff draft?' })
      await expect
        .poll(() =>
          confirm.getByRole('button', { name: 'Continue editing' }).evaluate((el) => el === document.activeElement),
        )
        .toBe(true)
      if (evidence) await page.screenshot({ path: join(evidence, 'handoff-discard.png'), animations: 'disabled' })
      await page.keyboard.press('Escape')
      await confirm.waitFor({ state: 'hidden' })
      expect(await editor.isVisible()).toBe(true)
      expect(sourceAdapter.summaries).toBe(1)
      expect(targetPrompts()).toHaveLength(0)
      await editor.getByRole('button', { name: 'Discard handoff', exact: true }).click()
      await page
        .getByRole('dialog', { name: 'Discard this handoff draft?' })
        .getByRole('button', { name: 'Discard handoff', exact: true })
        .click()
      await editor.waitFor({ state: 'hidden' })
      expect(await hasHistoryTool(discardedId)).toBe(false)
      expect(targetPrompts()).toHaveLength(0)
      await backToSource()
    },
  )
})

it('sends only the edited handoff once when history access is off, including after a lost acknowledgement', async () => {
  await withHandoff(
    'edited',
    async ({
      host,
      choose,
      preview,
      page,
      active,
      editor,
      documentField,
      targetPrompts,
      hasHistoryTool,
      backToSource,
      expectOriginalDefault,
      evidence,
    }) => {
      await choose()
      const destinationId = await preview()
      expect(targetPrompts()).toHaveLength(0)
      const consent = editor.getByRole('checkbox')
      await editor.getByText(/DSH session search has separate permissions/).waitFor()
      const task = editor.getByRole('textbox', { name: /what should happen next/i })
      const originalSize = required(page.viewportSize())
      await page.setViewportSize({ width: 390, height: 844 })
      await documentField.fill('Short handoff')
      const briefHeight = required(await documentField.boundingBox()).height
      const taskHeight = required(await task.boundingBox()).height
      await documentField.fill(Array.from({ length: 30 }, (_, i) => `Change ${i + 1}`).join('\n'))
      await task.fill('Review changes\nEdit code\nRun tests\nReport results')
      expect(required(await documentField.boundingBox()).height).toBeGreaterThan(briefHeight)
      expect(await documentField.evaluate((el) => el.scrollHeight > el.clientHeight)).toBe(true)
      expect(required(await task.boundingBox()).height).toBeGreaterThan(taskHeight)
      const submit = required(await editor.getByRole('button', { name: 'Send', exact: true }).boundingBox())
      expect(submit.y + submit.height).toBeLessThanOrEqual(844)
      expect(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      if (evidence) await page.screenshot({ path: join(evidence, 'handoff-long-390.png'), animations: 'disabled' })
      await page.setViewportSize(originalSize)
      await consent.check()
      await documentField.fill('SHARED_BRIEF')
      expect(await consent.isChecked()).toBe(false)
      await consent.check()
      await editor.getByText(/details you removed/).waitFor()
      const saved = page.waitForResponse(
        (response) =>
          response.url().includes('/api/dshAcp/handoff') &&
          response.request().postDataJSON()?.payload?.args?.command?.kind === 'save' &&
          response.request().postDataJSON()?.payload?.args?.command?.instruction === 'Only review the tests.',
      )
      await task.fill('Only review the tests.')
      expect(await consent.isChecked()).toBe(false)
      expect((await (await saved).json()).result.value).toMatchObject({ document: 'SHARED_BRIEF', allowHistory: false })
      await editor.getByText('Draft saved', { exact: true }).waitFor()
      await consent.check()
      await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
      await host.ctx.settings.replace('locale', { preference: 'zh' })
      await page.setViewportSize({ width: 390, height: 844 })
      await editor.getByText(/接收方能查到从摘要中删去的内容/).waitFor()
      await editor.getByText(/另行批准 DSH 搜索后/).waitFor()
      expect(await editor.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
      if (evidence) await page.screenshot({ path: join(evidence, 'handoff-consent-zh.png'), animations: 'disabled' })
      await page.setViewportSize({ width: 1680, height: 1000 })
      await host.ctx.settings.replace('locale', { preference: 'en' })
      await host.ctx.settings.replace('ui-theme', { preference: 'light' })
      await editor.getByText('Draft saved', { exact: true }).waitFor()
      await page.reload()
      await expect.poll(() => documentField.inputValue()).toBe('SHARED_BRIEF')
      expect(await editor.getByRole('checkbox').isChecked()).toBe(false)
      expect(await task.inputValue()).toBe('Only review the tests.')
      expect(targetPrompts()).toHaveLength(0)
      if (evidence)
        await page.screenshot({ path: join(evidence, 'handoff-edited-preview.png'), animations: 'disabled' })
      // The server accepts Send but the browser misses its response. Refresh must not resubmit it.
      let dropped = false
      await page.route('**/api/dshAcp/handoff', async (route) => {
        if (dropped || route.request().postDataJSON()?.payload?.args?.command?.kind !== 'send') return route.continue()
        const response = await route.fetch()
        expect((await response.json()).result.value.phase).toBe('queued')
        dropped = true
        return route.abort('connectionreset')
      })
      await editor.getByRole('button', { name: 'Send', exact: true }).click()
      await active.getByText('E2E_DONE mock-model-b', { exact: true }).waitFor()
      expect(dropped).toBe(true)
      expect(targetPrompts()).toHaveLength(1)
      expect(targetPrompts()[0]).toContain('SHARED_BRIEF')
      expect(targetPrompts()[0]).toContain('Only review the tests.')
      expect(targetPrompts()[0]).not.toMatch(/SOURCE_ONLY|My unsent source draft|read_handoff_history/)
      expect(await hasHistoryTool(destinationId)).toBe(false)
      expect(
        host.ctx.tools.get('session_search', required(host.ctx.agents.get(SessionId(destinationId)))),
      ).toBeUndefined()
      expectOriginalDefault('after delivering the edited handoff')
      await backToSource()
    },
  )
})

it('keeps an independently approved DSH search separate from a handoff without history', async () => {
  await withHandoff('search', async (f) => {
    const { host, page, sourceId, active, editor, evidence } = f
    await f.choose()
    const id = await f.preview()
    await f.documentField.fill('SHARED_BRIEF')
    const [delivered] = await Promise.all([
      host.whenTurnSettled(),
      editor.getByRole('button', { name: 'Send', exact: true }).click(),
    ])
    expect(delivered).toBe(id)
    expect(await f.hasHistoryTool(id)).toBe(false)
    expect(f.targetPrompts()[0]).toContain('SHARED_BRIEF')
    expect(f.targetPrompts()[0]).not.toMatch(/SOURCE_ONLY|My unsent source draft|read_handoff_history/)
    const plan = { label: 'SEPARATESEARCH', calls: [{ name: 'session_search', arguments: { query: 'SOURCE_ONLY' } }] }
    const records = () =>
      readFileSync(join(host.workspaceCwd, 'handoff-search.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as OptionalToolRecord)
    await writeComposerDraft(
      page,
      active.locator('[data-composer-input]').first(),
      OPTIONAL_TOOL_PLAN + JSON.stringify(plan),
    )
    const settled = host.whenTurnSettled(30_000)
    void settled.catch(() => {})
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    const approval = page.locator('[data-approval-key]').filter({ hasText: 'SOURCE_ONLY' })
    await approval.getByText(/separate permissions from handoff history/).waitFor()
    expect(await approval.innerText()).toContain('Search for "SOURCE_ONLY"')
    expect(await approval.innerText()).not.toContain('Allow once: Allow this operation')
    expect(records().some((entry) => entry.kind === 'call')).toBe(false)
    if (evidence) await page.screenshot({ path: join(evidence, 'handoff-search-approval.png'), animations: 'disabled' })
    await approval.getByRole('button', { name: 'Allow once', exact: true }).click()
    expect(await settled).toBe(id)
    const result = callResult(records(), 'session_search')
    expect(result.isError).toBe(false)
    expect(result.text).toContain(sourceId)
    expect(result.text).not.toContain('My unsent source draft')
    expect(await f.hasHistoryTool(id)).toBe(false)
  })
})

it('changes optional tools from plugin details and hands off only the summary', async () => {
  await withHandoff('optional-tools', async (f) => {
    const { host, page, editor } = f
    const sourceAgent = required(host.ctx.agents.get(SessionId(f.sourceId)))
    const canCreate = () => Boolean(host.ctx.tools.get('create_agent_session', sourceAgent))
    const detail = await openAcpPluginDetail(page)
    await detail.getByText('Sessions and collaboration', { exact: true }).click()
    const create = detail.getByRole('switch', { name: 'Allow models to start Agent chats' })
    const history = detail.getByRole('switch', { name: 'Offer the option to share chat history at handoff' })
    expect(await create.getAttribute('aria-checked')).toBe('true')
    expect(await history.getAttribute('aria-checked')).toBe('true')
    expect(canCreate()).toBe(true)
    await create.click()
    await expect.poll(canCreate).toBe(false)
    expect(await history.getAttribute('aria-checked')).toBe('true')
    await history.click()
    await expect.poll(() => history.getAttribute('aria-checked')).toBe('false')
    if (f.evidence)
      await page.screenshot({ path: join(f.evidence, 'optional-session-tools.png'), animations: 'disabled' })

    await returnToConversation(page, f.sourceId)
    await f.choose()
    await f.handoff.click()
    await expect.poll(() => f.documentField.inputValue()).toBe('Generated brief containing SOURCE_ONLY')
    expect(await editor.getByRole('checkbox').count()).toBe(0)
    await editor.getByText(/DSH session search has separate permissions/).waitFor()
    const targetId = required(await f.active.getAttribute('data-conversation-session'))
    await editor.getByRole('button', { name: 'Send', exact: true }).click()
    await f.active.getByText('E2E_DONE mock-model-b', { exact: true }).waitFor()
    expect(f.targetPrompts()).toHaveLength(1)
    expect(f.targetPrompts()[0]).toContain('Generated brief containing SOURCE_ONLY')
    expect(f.targetPrompts()[0]).not.toContain('read_handoff_history')
    expect(await f.hasHistoryTool(targetId)).toBe(false)

    const settings = await openAcpPluginDetail(page)
    const heading = settings.getByText('Sessions and collaboration', { exact: true })
    await heading.waitFor()
    if (!(await create.isVisible())) await heading.click()
    await create.click()
    await expect.poll(canCreate).toBe(true)
    await history.click()
    await expect.poll(() => history.getAttribute('aria-checked')).toBe('true')
    expect(await f.hasHistoryTool(targetId)).toBe(false)
  })
}, 120000)

it('grants history access only after the handoff is explicitly sent', async () => {
  await withHandoff(
    'history',
    async ({
      host,
      page,
      sourceId,
      choose,
      preview,
      active,
      editor,
      hasHistoryTool,
      targetPrompts,
      expectOriginalDefault,
      backToSource,
    }) => {
      const { project, checkout } = await enterSourceCheckout(host, sourceId)
      await choose()
      const grantedId = await preview()
      await editor.getByRole('checkbox').check()
      expect(await hasHistoryTool(grantedId)).toBe(false)
      const target = required(host.ctx.agents.get(SessionId(grantedId)))
      expect(host.ctx.workingDirectory.get(target.session)).toBe(checkout)
      expect(project.sessionIds).toContain(target.id)
      expect(targetPrompts()).toHaveLength(0)
      const [deliveredTo] = await Promise.all([
        host.whenTurnSettled(),
        editor.getByRole('button', { name: 'Send', exact: true }).click(),
      ])
      expect(deliveredTo).toBe(grantedId)
      await active.getByText('E2E_DONE mock-model-b', { exact: true }).waitFor()
      expect(targetPrompts()).toHaveLength(1)
      expect(targetPrompts()[0]).toContain('Generated brief containing SOURCE_ONLY')
      expect(targetPrompts()[0]).toContain('read_handoff_history')
      expect(targetPrompts()[0]).not.toContain('My unsent source draft')
      expect(await hasHistoryTool(grantedId)).toBe(true)
      expectOriginalDefault('after delivering the handoff with history access')
      const name = 'read_handoff_history'
      const calls = [
        { name, arguments: { query: 'source_only', role: 'user' } },
        // The handoff summary was produced after the source cut, and an unsent draft is never a turn.
        { name, arguments: { query: 'source_only', role: 'assistant' } },
        { name, arguments: { query: 'unsent source draft' } },
      ]
      const plan = { label: 'history-search', fixtureAvailable: false, requiredTools: [name], calls }
      const settled = host.whenTurnSettled()
      await writeComposerDraft(page, active.locator('[data-composer-input]'), CREATOR_PLAN + JSON.stringify(plan))
      await active.getByRole('button', { name: 'Send message', exact: true }).click()
      expect(await settled).toBe(grantedId)
      await active.getByText(`E2E_CREATOR_DONE ${plan.label}`, { exact: true }).waitFor()
      const reads: CreatorRecord[] = readFileSync(join(host.workspaceCwd, 'history-reads.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line))
      expect(reads.filter((row) => row.kind === 'failure')).toEqual([])
      expect(reads.filter((row) => row.kind === 'call').map((row) => JSON.parse(row.text!))).toEqual([
        { messages: [{ role: 'user', text: 'Please discuss SOURCE_ONLY.' }], nextCursor: null },
        { messages: [], nextCursor: null },
        { messages: [], nextCursor: null },
      ])
      await backToSource()
    },
  )
})

it('rechecks an issued history cursor after the native workspace archive action', async () => {
  await withHandoff('history-archive', async ({ host, page, active, sourceId, choose, preview, editor, evidence }) => {
    const registry = required(handoffWorkspaces(host.ctx))
    const project = required(registry.resolveBySession(SessionId(sourceId)))
    const composer = active.locator('[data-composer-input]')
    const sendButton = active.getByRole('button', { name: 'Send message', exact: true })
    const send = async (text: string, continuation = '') => {
      await writeComposerDraft(page, composer, text)
      if (continuation) {
        // The prefix establishes Lexical's selection; insert the pagination fixture in one edit.
        await page.keyboard.insertText(continuation)
        expect(await composer.innerText()).toBe(text + continuation)
      }
      const [sessionId] = await Promise.all([host.whenTurnSettled(), sendButton.click()])
      return sessionId
    }
    const tail = 'ARCHIVE_SECOND_PAGE'
    expect(await send('ARCHIVE_FIRST_PAGE ', 'a'.repeat(9000) + tail)).toBe(sourceId)
    await choose()
    const target = await preview()
    await editor.getByRole('checkbox').check()
    const [deliveredTo] = await Promise.all([
      host.whenTurnSettled(),
      editor.getByRole('button', { name: 'Send', exact: true }).click(),
    ])
    expect(deliveredTo).toBe(target)
    await active.getByText('E2E_DONE mock-model-b', { exact: true }).waitFor()

    const history = 'read_handoff_history'
    const read = async (label: string, args: Record<string, unknown>) => {
      const plan = { label, fixtureAvailable: false, requiredTools: [], calls: [{ name: history, arguments: args }] }
      expect(await send(CREATOR_PLAN + JSON.stringify(plan))).toBe(target)
      const records: CreatorRecord[] = readFileSync(join(host.workspaceCwd, 'history-reads.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((row) => JSON.parse(row))
      return records.filter((row) => row.label === label)
    }
    const first = await read('first', { role: 'user' })
    expect(first.find((row) => row.kind === 'complete')).toBeDefined()
    const firstText = required(first.find((row) => row.kind === 'call')?.text)
    expect(firstText).toContain('ARCHIVE_FIRST_PAGE')
    expect(firstText).not.toContain(tail)
    const cursor = JSON.parse(firstText).nextCursor
    expect(typeof cursor).toBe('string')
    const access = await read('before-archive', { cursor })
    expect(access.find((row) => row.kind === 'call')?.text).toContain(tail)

    const archive = async () => {
      await page.locator(`[data-row-key="workspace:${project.id}"]`).click({ button: 'right' })
      await page.getByRole('menuitem', { name: 'Archive all sessions', exact: true }).click()
    }
    await writeComposerDraft(page, composer, 'E2E_STOP')
    await sendButton.click()
    await active.getByText('E2E_RUNNING', { exact: true }).waitFor()
    await archive()
    await page.getByText('1 session is still running. Stop it and try again.', { exact: true }).waitFor()
    expect(registry.archivedSessionIds).not.toContain(SessionId(sourceId))
    expect(registry.archivedSessionIds).not.toContain(SessionId(target))
    if (evidence) await page.screenshot({ path: join(evidence, 'archive-active.png'), animations: 'disabled' })
    const [stoppedId] = await Promise.all([
      host.whenTurnSettled(),
      page.getByRole('button', { name: 'Stop generating', exact: true }).click(),
    ])
    expect(stoppedId).toBe(target)
    await archive()
    await expect.poll(() => registry.archivedSessionIds).toEqual(expect.arrayContaining([sourceId, target]))
    if (evidence) await page.screenshot({ path: join(evidence, 'archive-idle.png'), animations: 'disabled' })

    // Reopen only the recipient so it can actually present the same cursor over MCP.
    await host.ctx.workspaceController.unarchiveSession({ sessionId: SessionId(target) })
    await page.locator(`[data-row-key="session:${target}"]`).click()
    expect(registry.archivedSessionIds).toContain(SessionId(sourceId))
    const firstPageDenied = await read('after-archive-first-page', { role: 'user' })
    const nextPageDenied = await read('after-archive-next-page', { cursor })
    for (const refused of [firstPageDenied, nextPageDenied]) {
      expect(refused.find((row) => row.kind === 'directory')?.names).not.toContain(history)
      expect(refused.find((row) => row.kind === 'call')?.text).toBe('ACP_TEAM_TOOL_UNAVAILABLE')
      expect(refused.find((row) => row.kind === 'failure')).toBeDefined()
      expect(refused.find((row) => row.kind === 'complete')).toBeUndefined()
    }
    if (evidence)
      writeFileSync(
        join(evidence, 'archive-handoff.json'),
        JSON.stringify(
          {
            sourceId,
            target,
            cursor,
            secondPageContainedTailBeforeArchive: true,
            sourceRemainsArchived: true,
            firstPageDenied,
            nextPageDenied,
          },
          null,
          2,
        ),
      )
  })
})

async function disconnectHandoffOnSend(page: Page) {
  let offline = false
  let sends = 0
  await page.route('**/api/dshAcp/handoff', async (route) => {
    const command = route.request().postDataJSON()?.payload?.args?.command
    if (command?.kind === 'send') {
      sends++
      offline = true
    }
    if (offline) return route.abort('connectionreset')
    return route.continue()
  })
  return {
    reconnect() {
      offline = false
    },
    get sends() {
      return sends
    },
  }
}

it.each([
  ['blank', 'sidebar'],
  ['handoff', 'sidebar'],
  ['blank', 'float'],
  ['handoff', 'float'],
] as const)(
  'keeps a %s transition in its current %s without replacing the main conversation',
  async (choice, surface) => {
    await withHandoff(
      surface + '-' + choice,
      async ({
        page,
        choose,
        sourceId,
        blank,
        handoff,
        targetPrompts,
        sourceAdapter,
        editor,
        hasHistoryTool,
        evidence,
      }) => {
        await page.getByRole('button', { name: 'New session', exact: true }).last().click()
        const main = page.locator('[data-conversation-session]:visible').first()
        await expect.poll(() => main.getAttribute('data-conversation-session')).not.toBe(sourceId)
        const mainId = await main.getAttribute('data-conversation-session')
        const sourcePane = await dockSessionBeside(page, sourceId)
        const pane = page.locator('[data-dockkit-pane]').filter({ has: sourcePane })
        const paneId = required(await pane.getAttribute('data-dockkit-pane'))
        if (surface === 'float') {
          const tab = pane.locator('[data-dockkit-tab][aria-selected="true"]:visible')
          // The tab can pass Playwright's stability check mid-slide. Its dock host owns
          // the opening transform, so wait for that host before taking drag coordinates.
          const dockHost = page.locator('[data-dockkit-host="dock"]').filter({ has: sourcePane })
          await expect.poll(() => dockHost.evaluate((el) => getComputedStyle(el).transform)).toBe('none')
          await tab.hover()
          const bounds = required(await tab.boundingBox())
          const dock = required(
            await tab.evaluate((el) => el.closest('[data-dockkit-surface]')?.getBoundingClientRect().toJSON()),
          )
          await page.mouse.move(bounds.x + 6, bounds.y + bounds.height / 2)
          await page.mouse.down()
          try {
            await page.mouse.move(Math.max(190, dock.x - 240), dock.y + dock.height / 2, { steps: 8 })
          } finally {
            await page.mouse.up()
          }
          await page.locator('[data-dockkit-float]').filter({ has: sourcePane }).waitFor()
        }
        await choose()
        if (choice === 'blank') await blank.click()
        else {
          await handoff.click()
          await editor.waitFor()
        }
        const destination = page.locator(
          surface === 'float'
            ? `[data-dockkit-float] [data-sidebar-chat] [data-conversation-session]:not([data-conversation-session="${sourceId}"]):visible`
            : `[data-dockkit-pane="${paneId}"] [data-sidebar-chat] [data-conversation-session]:visible`,
        )
        await destination.waitFor()
        if (surface === 'float') {
          expect(await sourcePane.isVisible()).toBe(true)
          if (choice === 'handoff') {
            const doc = editor.getByRole('textbox', { name: 'Handoff document' })
            const submit = editor.locator('button[type="submit"]')
            const insidePanel = () =>
              editor.evaluate((el) => {
                const panel = el.closest('[data-dockkit-float]')!.getBoundingClientRect()
                const box = el.getBoundingClientRect()
                const button = el.querySelector('button[type="submit"]')!.getBoundingClientRect()
                return (
                  box.top >= panel.top &&
                  box.bottom <= panel.bottom + 1 &&
                  button.bottom <= panel.bottom + 1 &&
                  button.top > panel.top
                )
              })
            await expect.poll(insidePanel).toBe(true)
            await doc.focus()
            await page.keyboard.press('Tab')
            await expect
              .poll(() =>
                editor
                  .getByRole('textbox')
                  .nth(1)
                  .evaluate((e) => document.activeElement === e),
              )
              .toBe(true)
            await submit.focus()
            expect(await insidePanel()).toBe(true)
            await doc.focus()
            // The first field should not scroll the recipient out of view.
            await expect
              .poll(() =>
                editor.locator('strong').evaluate((title) => {
                  const box = title.getBoundingClientRect()
                  const fields = title.parentElement!.parentElement!.getBoundingClientRect()
                  return box.top >= fields.top && box.bottom <= fields.bottom
                }),
              )
              .toBe(true)
          }
        }
        await expect.poll(() => destination.getAttribute('data-conversation-session')).not.toBe(sourceId)
        const id = required(await destination.getAttribute('data-conversation-session'))
        expect(await main.getAttribute('data-conversation-session')).toBe(mainId)
        expect(sourceAdapter.summaries).toBe(choice === 'blank' ? 0 : 1)
        if (evidence)
          await page.screenshot({ path: join(evidence, surface + '-' + choice + '.png'), animations: 'disabled' })
        expect(targetPrompts()).toEqual([])
        expect(await hasHistoryTool(id)).toBe(false)
        if (choice === 'handoff') {
          expect(await editor.getByRole('textbox', { name: 'Handoff document' }).inputValue()).toContain('SOURCE_ONLY')
          if (surface === 'float') {
            const connection = await disconnectHandoffOnSend(page)
            await editor.getByRole('button', { name: 'Send', exact: true }).click()
            const alert = editor.getByRole('alert')
            const verify = alert.getByRole('button', { name: 'Check status' })
            await verify.waitFor()
            // Check actual visibility before any Playwright action can scroll to the button.
            await expect
              .poll(() =>
                alert.evaluate((notice) => {
                  const box = notice.getBoundingClientRect()
                  const panel = notice.closest('[data-dockkit-float]')!.getBoundingClientRect()
                  const button = notice.querySelector('button')!.getBoundingClientRect()
                  const hit = document.elementFromPoint(button.x + button.width / 2, button.y + button.height / 2)
                  return box.top >= panel.top && box.bottom <= panel.bottom && notice.contains(hit)
                }),
              )
              .toBe(true)
            expect(await editor.locator('button[type="submit"]').count()).toBe(0)
            if (evidence)
              await page.screenshot({ path: join(evidence, 'float-handoff-offline.png'), animations: 'disabled' })
            connection.reconnect()
            await verify.press('Enter')
            await editor.getByText('Draft saved', { exact: true }).waitFor()
            expect(connection.sends).toBe(1)
            expect(targetPrompts()).toEqual([])
            expect(await hasHistoryTool(id)).toBe(false)
          }
        } else {
          expect(await destination.locator('[data-composer-input]').innerText()).not.toContain('SOURCE_ONLY')
        }
      },
    )
  },
)

it('checks an unknown delivery before retry and retains edits made just before a disconnect', async () => {
  await withHandoff('offline', async ({ choose, preview, editor, page, documentField, targetPrompts, evidence }) => {
    await choose()
    await preview()
    const connection = await disconnectHandoffOnSend(page)
    await documentField.fill('Last edit before disconnect')
    const consent = editor.getByRole('checkbox')
    await consent.check()
    await editor.getByRole('button', { name: 'Send', exact: true }).click()
    const verify = editor.getByRole('button', { name: 'Check status' })
    await verify.waitFor()
    expect(await consent.isChecked()).toBe(false)
    expect(await editor.getByRole('button', { name: 'Send', exact: true }).count()).toBe(0)
    expect(await editor.getByRole('button', { name: 'Copy handoff' }).isEnabled()).toBe(true)
    if (evidence) await page.screenshot({ path: join(evidence, 'handoff-offline.png'), animations: 'disabled' })
    connection.reconnect()
    await verify.click()
    await editor.getByText('Draft saved', { exact: true }).waitFor()
    expect(await consent.isChecked()).toBe(false)
    await page.reload()
    await expect.poll(() => documentField.inputValue()).toBe('Last edit before disconnect')
    expect(connection.sends).toBe(1)
    expect(targetPrompts()).toHaveLength(0)
  })
})

it('protects local edits when another window has already saved a different handoff', async () => {
  await withHandoff(
    'conflict',
    async ({ browser, host, choose, preview, page, editor, documentField, targetPrompts, evidence }) => {
      await choose()
      const id = await preview()
      const other = await newEnglishPage(browser)
      try {
        await other.goto(host.authenticatedUrl)
        await other.locator(`[data-row-key="session:${id}"]`).click()
        const otherEditor = other.locator('[data-acp-handoff-editor]')
        const otherField = otherEditor.getByRole('textbox', { name: 'Handoff document', exact: true })
        await otherField.waitFor()
        await page.bringToFront()
        await documentField.fill('Draft from the first window')
        await editor.getByText('Draft saved', { exact: true }).waitFor()
        // The second editor may learn of this through focus or a refused save.
        await otherField.fill('Edits in the second window')
        await other.bringToFront()
        await otherEditor.getByText(/Another window changed/).waitFor()
        expect(await otherField.inputValue()).toBe('Edits in the second window')
        expect(await otherEditor.getByRole('button', { name: 'Send', exact: true }).count()).toBe(0)
        expect(await otherEditor.getByRole('button', { name: 'Copy handoff' }).isEnabled()).toBe(true)
        if (evidence) await other.screenshot({ path: join(evidence, 'handoff-conflict.png'), animations: 'disabled' })
        await otherEditor.getByRole('button', { name: 'Load saved draft' }).click()
        await expect.poll(() => otherField.inputValue()).toBe('Draft from the first window')
        expect(await otherEditor.getByRole('checkbox').isChecked()).toBe(false)
        expect(targetPrompts()).toHaveLength(0)

        // A newer save can also arrive while the other window is about to discard.
        const originalSize = required(other.viewportSize())
        await other.setViewportSize({ width: 390, height: 540 })
        await otherEditor.getByRole('button', { name: 'Discard handoff', exact: true }).click()
        const discard = other.getByRole('dialog', { name: 'Discard this handoff draft?' })
        await discard.getByRole('button', { name: 'Discard handoff', exact: true }).focus()
        await page.bringToFront()
        await documentField.fill('Updated while confirming discard')
        await editor.getByText('Draft saved', { exact: true }).waitFor()
        await other.bringToFront()
        // Headless windows can both retain focus. Trigger the same refresh as switching windows.
        await other.evaluate(() => window.dispatchEvent(new Event('focus')))
        const conflict = otherEditor.getByRole('alert').filter({ hasText: /Another window changed/ })
        await conflict.waitFor()
        expect(await discard.isVisible()).toBe(false)
        expect(
          await conflict.evaluate((alert) => {
            const box = alert.getBoundingClientRect()
            const editor = alert.closest('form')!.getBoundingClientRect()
            return alert === document.activeElement && box.top >= editor.top - 1 && box.bottom <= editor.bottom + 1
          }),
        ).toBe(true)
        await other.keyboard.press('Enter')
        expect(await otherField.inputValue()).toBe('Draft from the first window')
        await other.keyboard.press('Tab')
        const reload = otherEditor.getByRole('button', { name: 'Load saved draft' })
        expect(await reload.evaluate((el) => el === document.activeElement)).toBe(true)
        await other.keyboard.press('Enter')
        await expect.poll(() => otherField.inputValue()).toBe('Updated while confirming discard')
        await other.setViewportSize(originalSize)

        // Hold B's autosave behind A's final action. Its late reply contains A's
        // terminal state, never an acknowledgement of B's pending text.
        const clipboard = await captureHandoffClipboard(other)
        const resume = Promise.withResolvers<void>()
        let saves = 0
        await other.route('**/api/dshAcp/handoff', async (route) => {
          if (route.request().postDataJSON()?.payload?.args?.command?.kind === 'save') {
            saves++
            await resume.promise
          }
          return route.continue()
        })
        const task = otherEditor.getByRole('textbox', { name: /What should happen next/ })
        try {
          await otherEditor.getByRole('checkbox').check()
          await task.fill('Unsaved task /review')
          await expect.poll(() => saves).toBe(1)
          await page.bringToFront()
          await editor.getByRole('button', { name: 'Discard handoff', exact: true }).click()
          await page
            .getByRole('dialog', { name: 'Discard this handoff draft?' })
            .getByRole('button', { name: 'Discard handoff', exact: true })
            .click()
          await editor.waitFor({ state: 'hidden' })
        } finally {
          resume.resolve()
        }
        await other.bringToFront()
        await otherEditor.getByText(/Another window discarded/).waitFor()
        expect(await task.inputValue()).toBe('Unsaved task /review')
        expect(await task.isEditable()).toBe(false)
        expect(await otherField.isEditable()).toBe(false)
        expect(await otherEditor.getByRole('checkbox').count()).toBe(0)
        expect(await otherEditor.getByRole('button').allTextContents()).toEqual(['Close copy', 'Copy handoff'])
        await otherEditor.getByRole('button', { name: 'Copy handoff' }).click()
        await otherEditor.getByText(/Document and task copied/).waitFor()
        expect(clipboard).toHaveLength(1)
        expect(clipboard[0]).toContain('Unsaved task')
        expect(clipboard[0]).not.toMatch(/read_handoff_history|\/review/)
        if (evidence) await other.screenshot({ path: join(evidence, 'handoff-local-copy.png'), animations: 'disabled' })
        await otherEditor.getByRole('button', { name: 'Close copy' }).click()
        await otherEditor.waitFor({ state: 'hidden' })
        expect(saves).toBe(1)
        expect(targetPrompts()).toHaveLength(0)
      } finally {
        await other.close()
      }
    },
  )
})

it('shows the transfer choice only in the window that used the model picker', async () => {
  await withHandoff(
    'two-windows',
    async ({ browser, host, sourceId, choose, page, dialog, targetPrompts, sourceAdapter }) => {
      const observer = await newEnglishPage(browser)
      try {
        await observer.goto(host.authenticatedUrl)
        await observer.locator(`[data-row-key="session:${sourceId}"]`).click()
        const sameSource = observer.locator(`[data-conversation-session="${sourceId}"]:visible`)
        await sameSource.getByText('Source session ready.', { exact: true }).waitFor()
        await page.bringToFront()
        await choose()
        await sameSource.getByRole('button', { name: /^Select model, current source-model/ }).waitFor()
        expect(await observer.getByRole('dialog', { name: /^Switch to / }).count()).toBe(0)
        expect(await dialog.isVisible()).toBe(true)
        await page.keyboard.press('Escape')
        await dialog.waitFor({ state: 'hidden' })
        expect(targetPrompts()).toHaveLength(0)
        expect(sourceAdapter.summaries).toBe(0)
      } finally {
        await observer.close()
      }
    },
  )
})
