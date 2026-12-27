import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { expect, it } from 'vitest'
import { connectFreshWorkspace } from '#host-support'
import { ACP_SETTINGS_NS } from '../../src/contract/agent-config.ts'
import { en } from '../../src/client/ui/locales.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { ACP_PACKAGE, manageAgent, openAcpPluginDetail } from './plugin-panel.helpers.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

it('keeps saved variables on the Host across authorized boot, live edits, ID changes and conflicts', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const marker = 'env_fixture_' + randomUUID()
  const log = join(host.workspaceCwd, 'environment-probe.jsonl')
  const wrapper = join(host.workspaceCwd, 'environment-probe.mjs')
  const peer = pathToFileURL(join(root, 'test/mock-agent/mock-agent.ts')).href
  let prompts = 0
  const stop = host.ctx.on('session/event', (_, event) => {
    if (event.type === 'request/header') prompts++
  })
  try {
    // The subprocess reports only comparisons. Never include its environment in failure diagnostics.
    writeFileSync(
      wrapper,
      `
      import { appendFileSync } from 'node:fs'
      const marker = ${JSON.stringify(marker)}
      const env = process.env
      appendFileSync(${JSON.stringify(log)}, JSON.stringify({
        key: env.API_KEY === marker + 'first' ? 'first' : env.API_KEY === marker + 'rotated' ? 'rotated' :
          env.API_KEY === undefined ? 'removed' : 'unexpected',
        custom: env.LAB_TAG === marker + 'custom',
        empty: env.LAB_EMPTY === '',
        single: process.argv.length === 3 && process.argv[2] === '项目 甲'
      }) + '\\n')
      await import(${JSON.stringify(peer)})
    `,
    )
    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL && { channel: process.env.DSH_E2E_BROWSER_CHANNEL }),
    })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.name))
    const visibleLeaks = (data: unknown) => JSON.stringify(data).includes(marker)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const panel = await openAcpPluginDetail(page)
    const button = (name: string) => panel.getByRole('button', { name, exact: true })
    const field = (name: string) => panel.getByLabel(name, { exact: true })
    const row = (id: string) => panel.locator('[data-dsh-acp-agent="' + id + '"]')
    const editor = panel.locator('[data-dsh-acp-editor]')
    const environment = field(en.fieldEnv)
    const evidence = process.env.DSH_E2E_EVIDENCE_DIR
    const capture = async (file: string, staged = false) => {
      if (!evidence) return
      mkdirSync(evidence, { recursive: true })
      await page.screenshot({
        path: join(evidence, file),
        animations: 'disabled',
        mask: [
          field(en.fieldCommand),
          field(en.fieldArgs),
          page.getByText(/(?:file:|\/Users\/|\/home\/|[A-Z]:\\)/),
          ...(staged ? [environment] : []),
        ],
        maskColor: '#8794a6',
      })
    }
    const toggle = panel.getByRole('button', { name: /^Environment variables/ })
    const receipt = () => (existsSync(log) ? JSON.parse(readFileSync(log, 'utf8').trim().split('\n').at(-1)!) : null)
    const inspect = async (id: string) => {
      const view = host.ctx.settingsController.describe().namespaces.find(({ ns }) => ns === ACP_SETTINGS_NS)
      expect(view?.secrets.some(({ path, set }) => set && path[1] === id && path[3] === 'LAB_TAG')).toBe(true)
      expect(visibleLeaks(view)).toBe(false)
      const modules = (
        host.ctx as unknown as {
          clientModules: { graph(): { entries: { id: string; config?: { agents?: Record<string, unknown> } }[] } }
        }
      ).clientModules
      const graph = modules.graph().entries.find((entry) => entry.id === ACP_PACKAGE)
      expect(Object.hasOwn(graph?.config?.agents ?? {}, id)).toBe(true)
      expect(visibleLeaks(graph)).toBe(false)
      // A fresh authorized HTML response exercises the actual __DSH_BOOT__ injection.
      const response = await host.hostFetch('/')
      expect(response.status).toBe(200)
      const html = await response.text()
      expect(html.includes('__DSH_BOOT__') && html.includes(ACP_PACKAGE)).toBe(true)
      expect(html.includes(marker)).toBe(false)
    }
    const save = async (id: string, rename = false) => {
      const path = rename ? '/api/dshAcp/renameAgent' : '/api/settings/mutate'
      const response = page.waitForResponse((reply) => new URL(reply.url()).pathname === path)
      await button('Save').click()
      const envelope = (await (await response).json()) as { result?: { ok: boolean; error?: { code?: string } } }
      expect(visibleLeaks(envelope)).toBe(false)
      expect(envelope.result?.ok, envelope.result?.error?.code).toBe(true)
      await editor.waitFor({ state: 'detached' })
      await inspect(id)
    }
    const edit = async (id: string) => {
      await manageAgent(row(id), 'Edit')
      await toggle.click()
      await panel.getByText(en.fieldEnvMasked, { exact: true }).waitFor()
      expect(await environment.inputValue()).toBe('')
      expect((await page.content()).includes(marker)).toBe(false)
    }
    await button('Add Agent').click()
    await page.getByRole('menuitem', { name: 'Add manually', exact: true }).click()
    await field('ID').fill('lab')
    await field('Display name').fill('Fixture')
    await field('Executable').fill(process.execPath)
    await field('Arguments').fill(wrapper + '\n项目 甲')
    await toggle.click()
    await environment.fill(
      'API_KEY=' + marker + 'first\nLAB_TAG=' + marker + 'custom\nLAB_EMPTY=\nMOCK_SCENARIO=regression',
    )
    await save('lab')
    await row('lab').getByText(en.stateReady, { exact: true }).waitFor()
    expect(receipt()).toEqual({ key: 'first', custom: true, empty: true, single: true })

    await edit('lab')
    if (evidence) {
      await button('Remove variable MOCK_SCENARIO').scrollIntoViewIfNeeded()
      await capture('saved-variables.png')
    }
    await field('Display name').fill('Fixture renamed')
    await save('lab')
    await edit('lab')
    await field('ID').fill('moved')
    await save('moved', true)
    expect(await row('lab').count()).toBe(0)
    await row('moved').getByText(en.stateReady, { exact: true }).waitFor()
    expect(receipt()).toEqual({ key: 'first', custom: true, empty: true, single: true })

    await edit('moved')
    await environment.fill('API_KEY')
    expect(await environment.getAttribute('aria-invalid')).toBe('true')
    expect(await button('Save').isDisabled()).toBe(true)
    if (evidence) {
      await environment.evaluate((field) => field.scrollIntoView({ block: 'center' }))
      await capture('missing-equals.png')
    }
    await environment.fill('API_KEY=' + marker + 'rotated')
    await field('Display name').fill('Pending edit')
    await panel.getByText(en.sessionSettings, { exact: true }).click()
    const pref = panel.getByRole('switch', { name: en.expandAgentSettings, exact: true })
    const before = await pref.getAttribute('aria-checked')
    await pref.click()
    await expect.poll(() => pref.getAttribute('aria-checked')).not.toBe(before)
    expect((await environment.inputValue()) === 'API_KEY=' + marker + 'rotated').toBe(true)
    expect(await field('Display name').inputValue()).toBe('Pending edit')
    expect(await button('Save').isEnabled()).toBe(true)
    expect(await panel.getByText(en.draftStale, { exact: true }).count()).toBe(0)
    await capture('preference-changed.png', true)
    await save('moved')
    await row('moved').getByText('Pending edit', { exact: true }).waitFor()
    await expect.poll(receipt, { timeout: 15000 }).toEqual({ key: 'rotated', custom: true, empty: true, single: true })
    await edit('moved')
    const name = field('Display name')
    await name.fill('Unsaved draft')
    await environment.fill('LAB_TAG=' + marker + 'unsaved')
    await host.ctx.settings.mutate(ACP_SETTINGS_NS, [
      { op: 'set', path: ['agents', 'moved', 'env', 'API_KEY'], value: marker + 'external' },
    ])
    await panel.getByText(en.draftStale, { exact: true }).waitFor()
    expect(await button('Save').isDisabled()).toBe(true)
    expect(await environment.inputValue()).toBe('')
    await editor.focus()
    await page.keyboard.press('Tab')
    await page.keyboard.press('ControlOrMeta+a')
    expect(
      await name.evaluate(
        (input: HTMLInputElement) =>
          document.activeElement === input &&
          input.readOnly &&
          input.value.slice(input.selectionStart!, input.selectionEnd!) === 'Unsaved draft',
      ),
    ).toBe(true)
    await capture('conflict-readonly.png')
    await button('Cancel').click()

    await edit('moved')
    await button('Remove variable API_KEY').click()
    await save('moved')
    await expect.poll(receipt, { timeout: 15000 }).toEqual({ key: 'removed', custom: true, empty: true, single: true })
    await edit('moved')
    expect(await button('Remove variable API_KEY').count()).toBe(0)
    expect(prompts).toBe(0)
    expect(errors).toEqual([])
  } finally {
    stop()
    await browser?.close()
    await host.close()
  }
}, 120_000)
