import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Page } from 'playwright'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import {
  CREATOR_BUNDLE,
  CREATOR_PLAN,
  CREATOR_TOOL,
  type CreatorPlan,
  type CreatorRecord,
} from '../mock-agent/creator-turn.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { failAutomaticRecovery, loadFailureMarker } from './recovery-ui.helpers.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

/** A dependency-free disposable bundle uses the same public Host registration as an authored plugin. */
function writeFixture(directory: string): void {
  mkdirSync(directory, { recursive: true })
  writeFileSync(
    join(directory, 'package.json'),
    JSON.stringify({
      name: CREATOR_BUNDLE,
      version: '1.0.0',
      private: true,
      type: 'module',
      description: 'Disposable creator-flow regression tool',
      exports: { '.': './index.js' },
      dsh: { bundle: { patch: './cordis.patch.yml' } },
    }),
  )
  writeFileSync(
    join(directory, 'cordis.patch.yml'),
    JSON.stringify([{ insert: [{ id: 'acp-creator-fixture', name: CREATOR_BUNDLE }] }]),
  )
  // No dependencies or install scripts; this test-only inventory row intentionally has no display assets.
  writeFileSync(
    join(directory, 'index.js'),
    `
export const inject = ['tools'];
export function apply(ctx) {
  ctx.effect(() => ctx.tools.register({
    name: '${CREATOR_TOOL}', description: 'Return creator fixture evidence',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute: async () => 'E2E_CREATOR_CAPABILITY_OK',
  }));
}
`,
  )
}

it.each(['other-agent', 'opencode'] as const)(
  'keeps plugin development in Agent Mode through install, refresh and restore (%s)',
  verifyCreator,
  120_000,
)

async function verifyCreator(route: 'other-agent' | 'opencode') {
  // The fixture is local. A pnpm release check can keep the install process
  // alive after it prints "Done" and obscure the real plugin activation.
  const host = await launchAdapterWorld({ packageManager: { command: 'pnpm', args: ['--offline'], env: {} } })
  let browser: TestBrowser | undefined
  let observedPage: Page | undefined
  let lastPlan: string | undefined
  let approvalStage: 'waiting' | 'visible' | 'clicked' | undefined
  const packageExits: (number | null)[] = []
  const unsubscribePackageLog = host.ctx.on('plugin-manager/install-log', (chunk) => {
    if (chunk.exitCode !== undefined) packageExits.push(chunk.exitCode)
  })
  const errors: string[] = []
  const evidence = join(root, '.local/e2e-creator-flow', route)
  mkdirSync(evidence, { recursive: true })
  const results = join(host.workspaceCwd, 'creator-results.jsonl')
  const agentLog = join(host.workspaceCwd, 'creator-agent.log')
  const fixture = join(host.workspaceCwd, 'creator-fixture')
  writeFixture(fixture)
  const records = (label: string): CreatorRecord[] =>
    (existsSync(results) ? readFileSync(results, 'utf8').trim().split('\n').filter(Boolean) : [])
      .map((line) => JSON.parse(line) as CreatorRecord)
      .filter((record) => record.label === label)
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        codex: {
          name: 'Creator fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          runtime: 'codex',
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'codex',
            ...(route === 'opencode' ? { MOCK_AGENT_NAME: 'OpenCode' } : {}),
            MOCK_CREATOR_RESULTS: results,
            MOCK_UNIQUE_SESSION_IDS: '1',
            MOCK_LOG: agentLog,
            MOCK_LOAD_FAILURE_FILE: loadFailureMarker(host.workspaceCwd),
          },
        },
      },
    })
    const routed = () => host.ctx.llm.listProviders().some((item) => item.id === 'acp-codex')
    await vi.waitFor(() => expect(routed()).toBe(true))
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-codex', model: 'mock-model-a' })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    observedPage = page
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const standardId = await page
      .locator('[data-conversation-session]')
      .last()
      .getAttribute('data-conversation-session')
    if (standardId === null) throw new Error('Legacy blank session is missing')
    const draft = 'Keep this unsent plugin idea.'
    await writeComposerDraft(
      page,
      page.locator(`[data-conversation-session="${standardId}"] [data-composer-input]`),
      draft,
    )
    await page
      .getByRole('navigation', { name: 'Global panels' })
      .getByRole('button', { name: 'Plugins', exact: true })
      .click()
    await page.getByRole('button', { name: 'Choose how to add a plugin', exact: true }).click()
    const [creation] = await Promise.all([
      page.waitForResponse('**/api/session/create'),
      page.getByRole('menuitem', { name: /^Let the agent create a plugin/ }).click(),
    ])
    expect(creation.request().postDataJSON()).toHaveProperty('payload.args.request.agentPreset', 'ptc')
    expect(creation.request().postDataJSON()).not.toHaveProperty('payload.args.request.sessionId')
    const created = (await creation.json()) as {
      result: { ok: boolean; value: { sessionId: string; agentPreset: string } }
    }
    expect(created).toMatchObject({ result: { ok: true, value: { agentPreset: 'ptc' } } })
    const owner = created.result.value.sessionId
    expect(owner).not.toBe(standardId)
    const conversation = page.locator(`[data-conversation-session="${owner}"]`)
    const composer = conversation.locator('[data-composer-input][contenteditable="true"]')
    await composer.waitFor()
    await page.getByRole('button', { name: 'Agent Mode', exact: true }).waitFor()
    await expect.poll(async () => (await composer.innerText()).trim()).toBe('Help me create a DSH plugin.')
    expect(host.ctx.agentPresets.defaultId).toBe('standard')
    await page.screenshot({ path: join(evidence, 'plugin-draft.png'), animations: 'disabled' })
    const run = async (plan: CreatorPlan, sessionId = owner) => {
      lastPlan = plan.label
      approvalStage = undefined
      const active = page.locator(`[data-conversation-session="${sessionId}"]`)
      const settled = host.whenTurnSettled()
      void settled.catch(() => undefined)
      await writeComposerDraft(
        page,
        active.locator('[data-composer-input]'),
        `${CREATOR_PLAN}${JSON.stringify({ ...plan, program: true })}`,
      )
      await active.getByRole('button', { name: 'Send message', exact: true }).click()
      const managesPlugin = plan.calls.some((call) => call.name === 'plugin_manager')
      if (managesPlugin) {
        // Approve this exact native escalation in the isolated UI; never mutate the session's permission mode.
        approvalStage = 'waiting'
        const approval = page.getByRole('button', { name: 'Allow once', exact: true }).last()
        const ready = await Promise.race([
          settled.then(() => 'settled' as const),
          approval.waitFor({ state: 'visible' }).then(() => 'approval' as const),
        ])
        if (ready === 'approval') {
          approvalStage = 'visible'
          await approval.click()
          approvalStage = 'clicked'
        }
      }
      const id = await settled
      expect(id).toBe(sessionId)
      expect(records(plan.label).filter((row) => row.kind === 'failure')).toEqual([])
      const reason = host.ctx.sessions
        .get(id)
        ?.snapshotEvents()
        .findLast((event) => event.type === 'turn/end')?.data.reason
      expect(reason?.kind, plan.label + ' ' + JSON.stringify(reason)).toBe('completed')
      if (managesPlugin) expect(approvalStage).toBe('clicked')
      expect(
        records(plan.label).filter((row) => row.kind === 'complete'),
        plan.label,
      ).toHaveLength(1)
      if (route === 'opencode' && plan.label !== 'official-skill') {
        expect(records(plan.label)[0]).toMatchObject({ model: 'mock-model-b', sessionId: initialRemote })
      }
      await page.getByText(`E2E_CREATOR_DONE ${plan.label}`, { exact: true }).waitFor()
      return records(plan.label)
    }
    const initial = await run({
      label: 'official-skill',
      fixtureAvailable: false,
      calls: [
        { name: 'skill', arguments: { name: 'dsh-doc' } },
        { name: 'skill', arguments: { name: 'dsh-upgrade-plugin' } },
        { name: 'cordis_inspect' },
      ],
    })
    const initialRemote = initial[0]!.sessionId
    if (route === 'opencode') {
      await conversation.getByRole('button', { name: /Mock Model A/ }).click()
      await page.getByRole('menuitem', { name: /^Model\b/ }).click()
      await page.getByRole('menuitemradio', { name: 'Mock Model B', exact: true }).click()
      await conversation.getByRole('button', { name: /Mock Model B/ }).waitFor()
    }
    const skills = initial.filter((row) => row.kind === 'call' && row.name === 'skill').map((row) => row.text)
    expect(skills).toHaveLength(2)
    const [docs, upgrade] = skills
    expect(docs).toContain('<skill_content name="dsh-doc">')
    expect(docs).toContain('references/plugin-development.md')
    expect(upgrade).toContain('<skill_content name="dsh-upgrade-plugin">')
    expect(upgrade).toContain('dsh: disabling profile plugin')
    expect(upgrade).toContain('dsh: skipping profile bundle')
    const skillDirectory = docs?.match(/Base directory for this skill: ([^\n]+)/)?.[1]
    if (skillDirectory === undefined) throw new Error('Official skill did not identify its resource directory')
    const reference = await run({
      label: 'plugin-reference',
      fixtureAvailable: false,
      calls: [{ name: 'read', arguments: { file_path: join(skillDirectory, 'references/plugin-development.md') } }],
    })
    expect(reference.find((row) => row.kind === 'call' && row.name === 'read')?.text).toContain(
      'Persistent Harness plugins',
    )
    await run({
      label: 'install',
      fixtureAvailable: false,
      calls: [{ name: 'plugin_manager', arguments: { action: 'install_bundle', target: fixture } }],
    })
    expect((await host.ctx.pluginManager.listBundles()).find((row) => row.name === CREATOR_BUNDLE)).toMatchObject({
      enabled: true,
    })
    await run({ label: 'installed-call', fixtureAvailable: true, calls: [{ name: CREATOR_TOOL }] })
    await run({
      label: 'disable',
      fixtureAvailable: true,
      calls: [{ name: 'plugin_manager', arguments: { action: 'set_bundle', target: CREATOR_BUNDLE, enabled: false } }],
    })
    await run({ label: 'disabled-directory', fixtureAvailable: false, calls: [] })
    await run({
      label: 'enable',
      fixtureAvailable: false,
      calls: [{ name: 'plugin_manager', arguments: { action: 'set_bundle', target: CREATOR_BUNDLE, enabled: true } }],
    })
    await run({ label: 'enabled-call', fixtureAvailable: true, calls: [{ name: CREATOR_TOOL }] })
    const entry = (await host.ctx.pluginManager.listPlugins()).find(
      (row) => row.moduleName === '@zaimokuza/dsh-acp-adapter',
    )
    if (entry === undefined) throw new Error('ACP plugin entry missing')
    expect(await host.ctx.pluginManager.setPluginEnabled(entry.entryId, false)).toMatchObject({
      application: 'applied',
    })
    await vi.waitFor(() => expect(routed()).toBe(false))
    expect(await host.ctx.pluginManager.setPluginEnabled(entry.entryId, true)).toMatchObject({ application: 'applied' })
    await vi.waitFor(() => expect(routed()).toBe(true))
    const resumed = await run({ label: 'restored-call', fixtureAvailable: true, calls: [{ name: CREATOR_TOOL }] })
    expect(resumed[0]!.sessionId).toBe(initialRemote)
    expect(readFileSync(agentLog, 'utf8')).toContain(`session/load ${initialRemote}`)
    expect(host.ctx.agentPresets.defaultId).toBe('standard')
    expect(errors).toEqual([])
    await page.screenshot({ path: join(evidence, 'creator-restored.png') })
    if (route === 'opencode') return
    const [reopening] = await Promise.all([
      page.waitForResponse('**/api/session/create'),
      page.getByRole('button', { name: 'New session', exact: true }).filter({ hasText: 'New Session' }).click(),
    ])
    expect(await reopening.json()).toMatchObject({
      result: { ok: true, value: { sessionId: standardId, agentPreset: 'standard' } },
    })
    const previousComposer = page.locator(`[data-conversation-session="${standardId}"] [data-composer-input]`)
    await previousComposer.filter({ hasText: draft }).waitFor()
    expect(await previousComposer.innerText()).toBe(draft)

    await page.locator(`[data-row-key="session:${owner}"]`).click()
    const creatorDraft = 'Keep this unsent idea in the original Agent Mode session.'
    await writeComposerDraft(page, composer, creatorDraft)
    await conversation.getByRole('button', { name: /^Select model, current Mock Model A/ }).click()
    await page.getByRole('menuitem', { name: /^Model/ }).click()
    await page.getByRole('menuitemradio', { name: 'Mock Model B', exact: true }).click()
    const dialog = page.getByRole('dialog', { name: /^Switch to .*Mock Model B$/ })
    const [handoff] = await Promise.all([
      page.waitForResponse('**/api/session/create'),
      dialog.getByRole('button', { name: 'Start blank', exact: true }).click(),
    ])
    const child = (await handoff.json()).result.value as { sessionId: string; agentPreset: string }
    expect(child.agentPreset).toBe('ptc')
    expect(child.sessionId).not.toBe(owner)
    const blank = page.locator(`[data-conversation-session="${child.sessionId}"]`)
    await blank.getByRole('button', { name: /^Select model, current Mock Model B/ }).waitFor()
    expect(await blank.getAttribute('data-content-phase')).toBe('hero')
    expect((await blank.locator('[data-composer-input]').innerText()).trim()).toBe('')
    const switched = await run(
      { label: 'switched-creator', fixtureAvailable: true, calls: [{ name: CREATOR_TOOL }] },
      child.sessionId,
    )
    expect(switched[0]).toMatchObject({ kind: 'directory', model: 'mock-model-b' })
    expect(switched[0]!.sessionId).not.toBe(initialRemote)
    expect(switched.find((row) => row.name === CREATOR_TOOL)?.text).toContain('E2E_CREATOR_CAPABILITY_OK')
    expect(host.ctx.agentPresets.defaultId).toBe('standard')

    await writeComposerDraft(page, blank.locator('[data-composer-input]'), 'E2E_CRASH')
    await blank.getByRole('button', { name: 'Send message', exact: true }).click()
    await failAutomaticRecovery(page, host.workspaceCwd)
    await blank.getByRole('button', { name: 'Recovery options', exact: true }).click()
    const recovery = page.getByRole('dialog')
    expect(await recovery.getByRole('button', { name: 'Create an independent session', exact: true }).count()).toBe(0)
    await recovery.getByRole('button', { name: 'Reconnect original session', exact: true }).click()
    await recovery.waitFor({ state: 'hidden' })
    await blank.getByRole('button', { name: /^Select model, current Mock Model B/ }).waitFor()
    const reconnected = await run(
      { label: 'reconnected-creator', fixtureAvailable: true, calls: [{ name: CREATOR_TOOL }] },
      child.sessionId,
    )
    expect(reconnected[0]).toMatchObject({
      kind: 'directory',
      sessionId: switched[0]!.sessionId,
      model: 'mock-model-b',
    })
    expect(reconnected.find((row) => row.name === CREATOR_TOOL)?.text).toContain('E2E_CREATOR_CAPABILITY_OK')
    await page.locator(`[data-row-key="session:${owner}"]`).click()
    await conversation.getByRole('button', { name: /^Select model, current Mock Model A/ }).waitFor()
    await conversation.getByText('E2E_CREATOR_DONE restored-call', { exact: true }).waitFor()
    expect(await composer.innerText()).toBe(creatorDraft)
    expect(errors).toEqual([])
  } catch (error) {
    // The host closes and removes its temporary profile in finally. Preserve the
    // actual failing UI and package operation before that teardown.
    const directory = mkdtempSync(join(evidence, 'failure-'))
    writeFileSync(
      join(directory, 'failure.json'),
      JSON.stringify({ lastPlan, approvalStage, message: String(error), pageErrors: errors, packageExits }, null, 2),
    )
    if (existsSync(results)) copyFileSync(results, join(directory, 'results.jsonl'))
    const profile = join(host.harnessHome, 'profiles', 'scaffold')
    const runRecord = join(profile, '.plugin-manager', 'run.json')
    if (existsSync(runRecord)) copyFileSync(runRecord, join(directory, 'package-run.json'))
    if (existsSync(join(profile, 'package.json')))
      copyFileSync(join(profile, 'package.json'), join(directory, 'profile.json'))
    const logs = join(profile, '.plugin-manager', 'logs')
    if (existsSync(logs)) {
      for (const operation of readdirSync(logs, { withFileTypes: true })) {
        const log = join(logs, operation.name, 'pnpm.log')
        if (operation.isDirectory() && existsSync(log)) copyFileSync(log, join(directory, operation.name + '-pnpm.log'))
      }
    }
    if (observedPage !== undefined && !observedPage.isClosed()) {
      await Promise.allSettled([
        observedPage.screenshot({ path: join(directory, 'desktop.png'), timeout: 5_000 }),
        observedPage
          .locator('body')
          .ariaSnapshot({ timeout: 5_000 })
          .then((snapshot) => {
            writeFileSync(join(directory, 'accessibility.txt'), snapshot)
          }),
      ])
    }
    throw error
  } finally {
    unsubscribePackageLog()
    if (existsSync(results)) writeFileSync(join(evidence, 'results.jsonl'), readFileSync(results))
    await browser?.close()
    await host.close()
  }
}
