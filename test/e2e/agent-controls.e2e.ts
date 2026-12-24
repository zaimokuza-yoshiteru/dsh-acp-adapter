import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { Page } from 'playwright'
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { describe, it, expect, vi } from 'vitest'
import type { AcpRemoteService } from '../../src/remote/service.js'
import { SessionId } from '@deepseek-ai/dsh-session'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import { createAcpSidecar } from '../../src/persistence/sidecar.ts'
import { REVIEW_HISTORY_PAGE_SIZE } from '../../src/contract/review-history.ts'
import { required } from './required.ts'

// These use the real host and plugin UI. Only the ACP peer is deterministic/keyless.
const profiles = ['devin', 'codex', 'claude', 'codebuddy'] as const

describe.each(profiles)('Agent controls: %s', (profile) => {
  it.each(['response', 'deferred'])(
    'shows %s options during the first turn, follows changes and unlocks on stop',
    async (delivery) => {
      const host = await launchAdapterWorld()
      let browser!: TestBrowser
      let page!: Page
      const errors: string[] = []
      const consoleMessages: { type: string; text: string }[] = []
      let phase = 'setup'
      const readyFile = join(host.workspaceCwd, 'controls-ready')
      const provider = `acp-${profile}`
      try {
        const agentSettings = {
          agents: {
            [profile]: {
              name: `Fixture ${profile}`,
              command: process.execPath,
              args: [join(root, 'test/mock-agent/mock-agent.ts')],
              runtime: profile,
              env: {
                HOME: host.workspaceCwd,
                MOCK_SCENARIO: 'regression',
                MOCK_PROFILE: profile,
                ...(profile === 'codex' && delivery === 'response' && { MOCK_NATIVE_COMMANDS: '1' }),
                MOCK_CONTROLS_DELIVERY: delivery,
                MOCK_CONTROLS_READY_FILE: readyFile,
              },
            },
          },
        }
        await host.ctx.settings.replace('dsh-acp-adapter', agentSettings)
        const checkManualBadge = profile === 'codebuddy' && delivery === 'response'
        if (checkManualBadge) await host.ctx.settings.replace('dsh-acp-adapter', { ...agentSettings, aiApproval: true })
        await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === provider)).toBe(true))
        await host.ctx.agentDefaultModel.saveSelection({ provider, model: 'mock-model-a' })
        let failNextOptionWrite = false
        if (profile === 'codex' && delivery === 'response') {
          const service = host.ctx.get('dshAcp') as AcpRemoteService
          const writeOption = service.setAgentSessionOption.bind(service)
          vi.spyOn(service, 'setAgentSessionOption').mockImplementation(async (sessionId, request) => {
            if (failNextOptionWrite) {
              failNextOptionWrite = false
              throw new Error('test session option write failure ACP_OPTION_WRITE_FAILED')
            }
            return await writeOption(sessionId, request)
          })
        }
        browser = await launchBrowser({
          headless: true,
          ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
        })
        const touchReview = checkManualBadge && !process.env.DSH_E2E_ELECTRON
        page = touchReview
          ? await browser.newPage({
              viewport: { width: 1680, height: 1000 },
              locale: 'en-US',
              timezoneId: 'Asia/Shanghai',
              hasTouch: true,
            })
          : await newEnglishPage(browser)
        await page.context().tracing.start({ screenshots: true, snapshots: true, sources: true })
        page.on('pageerror', (error) => errors.push(error.message))
        page.on('console', (message) => {
          if (['warning', 'error'].includes(message.type()))
            consoleMessages.push({ type: message.type(), text: message.text() })
        })
        page.setDefaultTimeout(10000)
        await page.goto(host.authenticatedUrl)
        await connectFreshWorkspace(page, host.workspaceCwd)
        expect(await page.getByRole('button', { name: 'DSH tool approval', exact: true }).count()).toBe(0)
        const badge = page.locator('[data-acp-review-state]')
        expect(await badge.count()).toBe(0)
        const conversation = page
          .locator('[data-conversation-session]:visible')
          .filter({
            has: page.locator('[data-composer-card]'),
          })
          .first()
        const composer = conversation.locator('[data-composer-card]').first()
        const controls = () => composer.locator('[data-acp-agent-menu-trigger]')
        const expectFreshControls = async () => {
          if (delivery === 'response') {
            await expect.poll(() => controls().innerText()).toBe('Code')
            expect(await controls().isEnabled()).toBe(true)
          } else {
            // This peer reports only its model selector until the first prompt's live update.
            await composer
              .locator('[data-slot="conversation.input.permission"] button')
              .first()
              .waitFor({ state: 'hidden' })
            expect(await controls().count()).toBe(0)
          }
        }
        const openFreshSession = async () => {
          const previous = required(await conversation.getAttribute('data-conversation-session'))
          await page.getByRole('button', { name: 'New session', exact: true }).last().click()
          // The native permission control is hidden in both ACP conversations. Wait for DSH to mount the new owner.
          await expect
            .poll(async () => {
              const current = await conversation.getAttribute('data-conversation-session')
              return Boolean(current && current !== previous)
            })
            .toBe(true)
          await expectFreshControls()
        }
        await expectFreshControls()
        if (profile === 'codex' && delivery === 'response') {
          // Its ordinary catalog exposes one mode group. Opting into expansion cannot duplicate it.
          await host.ctx.settings.update('dsh-acp-adapter', { expandAgentSettings: true })
          await controls().click()
          await page.getByRole('menuitem', { name: /^Ask(?:\s|$)/ }).waitFor()
          expect(await composer.locator('[data-acp-expanded-setting]').count()).toBe(0)
          expect(await page.getByRole('menuitem', { name: /^Session Mode/ }).count()).toBe(0)
          await page.keyboard.press('Escape')
          await host.ctx.settings.update('dsh-acp-adapter', { expandAgentSettings: false })
        }
        const stop = page.getByRole('button', { name: 'Stop generating', exact: true })
        const ask = page.getByRole('menuitem', { name: /^Ask(?:\s|$)/ })
        const openControls = async () => {
          await expect.poll(() => controls().getAttribute('aria-expanded')).toBe('false')
          await expect.poll(() => controls().isEnabled()).toBe(true)
          await controls().click()
          await expect.poll(() => controls().getAttribute('aria-expanded')).toBe('true')
          if (profile === 'codex' && delivery === 'response') {
            const directory = join(root, '.local/ui-review')
            mkdirSync(directory, { recursive: true })
            await page.screenshot({ path: join(directory, 'session-settings.png') })
          }
          await ask.waitFor()
          if (profile === 'codex' && delivery === 'response')
            await page.screenshot({ path: join(root, '.local/ui-review/session-options.png') })
        }
        const send = async (text: string) => {
          await writeComposerDraft(page, page.locator('[data-composer-input]').first(), text)
          await page.getByRole('button', { name: 'Send message', exact: true }).click()
        }
        await send('E2E_CONTROLS_WAIT')
        await page.getByText('E2E_CONTROLS_RUNNING', { exact: true }).waitFor()
        if (profile === 'codex' && delivery === 'response') {
          const editor = composer.locator('[data-composer-input]').first()
          await writeComposerDraft(page, editor, 'Existing unsent draft')
          await controls().click()
          await page.getByRole('menuitem', { name: 'Agent commands', exact: true }).click()
          const directory = page.getByRole('dialog', { name: 'codex · Native commands' })
          await directory.getByText('/status', { exact: true }).waitFor()
          const search = directory.getByRole('searchbox')
          await expect.poll(() => search.evaluate((el) => el === el.ownerDocument.activeElement)).toBe(true)
          const initialSearch = required(await search.boundingBox())
          const plan = directory.getByText('/plan', { exact: true })
          const description = directory.getByText('Make a native plan', { exact: true })
          expect(required(await directory.boundingBox()).width).toBeGreaterThanOrEqual(560)
          expect(required(await description.boundingBox()).x).toBeGreaterThan(required(await plan.boundingBox()).x)
          expect(await directory.getByText('/review', { exact: true }).count()).toBe(2)
          await search.fill('native')
          expect(await directory.locator('li code').allTextContents()).toEqual(['/plan', '/status'])
          await search.fill('native plan')
          await plan.waitFor()
          expect(await directory.getByText('/status', { exact: true }).count()).toBe(0)
          await directory.getByText('Arguments: topic', { exact: true }).waitFor()
          await search.fill('topic')
          await plan.waitFor()
          expect(await directory.getByRole('listitem').count()).toBe(1)
          await search.fill('ＴＯＰＩＣ　／ＰＬＡＮ')
          expect(await directory.locator('li code').allTextContents()).toEqual(['/plan'])
          await search.fill('/review')
          expect(await directory.locator('li code').allTextContents()).toEqual(['/review', '/review'])
          await search.fill('branch review')
          expect(await directory.locator('li code').allTextContents()).toEqual(['/review'])
          await directory.getByText('Review a branch', { exact: true }).waitFor()
          await search.fill('no matching native command')
          await directory.getByText('No matching commands.').waitFor()
          expect(required(await search.boundingBox()).y).toBeCloseTo(initialSearch.y, 0)
          await search.fill('')

          const viewport = required(page.viewportSize())
          try {
            await page.setViewportSize({ width: 320, height: 360 })
            const box = required(await directory.boundingBox())
            expect(Math.min(box.x, box.y, 320 - box.x - box.width, 360 - box.y - box.height)).toBeGreaterThan(0)
            const label = required(await plan.boundingBox())
            const detail = required(await description.boundingBox())
            expect(detail.x).toBeCloseTo(label.x, 0)
            expect(detail.y).toBeGreaterThanOrEqual(label.y + label.height)
            const list = directory.getByRole('list')
            expect(
              await list.evaluate((el) => el.scrollWidth <= el.clientWidth && el.scrollHeight > el.clientHeight),
            ).toBe(true)
            await search.press('Tab')
            await expect.poll(() => list.evaluate((el) => el === el.ownerDocument.activeElement)).toBe(true)
            await page.keyboard.press('End')
            await expect
              .poll(() => list.evaluate((el) => el.scrollHeight - el.scrollTop - el.clientHeight))
              .toBeLessThanOrEqual(1)
            await search.fill('native')
            await expect.poll(() => list.evaluate((el) => el.scrollTop)).toBe(0)
            expect(await search.evaluate((el) => el === el.ownerDocument.activeElement)).toBe(true)
            expect(await list.locator('li code').allTextContents()).toEqual(['/plan', '/status'])
            // A late scroll frame must not move the filtered results after an initial zero.
            await page.evaluate(
              () => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))),
            )
            expect(await list.evaluate((el) => el.scrollTop)).toBe(0)
            await search.fill('')
          } finally {
            await page.setViewportSize(viewport)
          }
          if (process.env.DSH_E2E_EVIDENCE_DIR) {
            mkdirSync(process.env.DSH_E2E_EVIDENCE_DIR, { recursive: true })
            await page.screenshot({
              path: join(process.env.DSH_E2E_EVIDENCE_DIR, 'native-command-directory.png'),
              animations: 'disabled',
            })
          }
          await page.keyboard.press('Escape')
          await directory.waitFor({ state: 'hidden' })
          await expect.poll(() => controls().evaluate((el) => el === el.ownerDocument.activeElement)).toBe(true)
          expect(await editor.innerText()).toBe('Existing unsent draft')
          await writeComposerDraft(page, editor, '')
        }
        if (delivery === 'response') {
          // No session/update has carried any controls: only session/new provided them.
          await controls().waitFor()
          expect(await controls().innerText()).toContain('Code')
          if (checkManualBadge) {
            const label = 'AI approval is not supported in this session'
            const status = page.getByRole('button', { name: label, exact: true })
            const tooltip = page.getByRole('tooltip').filter({ hasText: label })
            await status.waitFor()
            const directory = process.env.DSH_E2E_EVIDENCE_DIR ?? join(root, '.local/ui-review')
            mkdirSync(directory, { recursive: true })
            await page.screenshot({ path: join(directory, 'manual-approval-codebuddy-en.png') })
            await status.focus()
            await page.keyboard.press('Shift+Tab')
            await page.keyboard.press('Tab')
            expect(await status.evaluate((node) => node === document.activeElement)).toBe(true)
            await tooltip.waitFor()
            await page.keyboard.press('Escape')
            await tooltip.waitFor({ state: 'hidden' })
            expect(await status.getAttribute('aria-haspopup')).toBe('dialog')
            if (touchReview) await status.tap()
            else await status.click()
            const audit = page.getByRole('dialog', { name: 'Recent AI approvals', exact: true })
            await audit.getByText('No AI reviews have been recorded in this chat.', { exact: true }).waitFor()
            await tooltip.waitFor({ state: 'hidden' })
            const session = SessionId(
              required(
                await page
                  .locator('[data-conversation-session]:visible')
                  .first()
                  .getAttribute('data-conversation-session'),
              ),
            )
            const sidecar = createAcpSidecar({ root: required(host.ctx.dshHomePath)('dsh-acp') })
            try {
              for (let i = 0; i <= REVIEW_HISTORY_PAGE_SIZE; i++) {
                const key = 'audit-ui-' + i
                const withdrawn = i === REVIEW_HISTORY_PAGE_SIZE
                await sidecar.append(session, {
                  kind: 'permission',
                  data: {
                    phase: 'ai-review-result',
                    requestId: key,
                    attemptId: key,
                    agentSessionId: 'fixture',
                    toolCallId: key,
                    model: 'fixture-reviewer',
                    policyVersion: 'fixture',
                    operationHash: key,
                    durationMs: 25,
                    operation: 'delete',
                    detail: { paths: [`notes/draft-${i}.md`] },
                    status: 'high',
                    taskScope: 'conflicts',
                    reason: 'The user requested a read-only review.',
                  },
                })
                await sidecar.append(session, {
                  kind: 'permission',
                  data: {
                    phase: 'decided',
                    requestId: key,
                    agentSessionId: 'fixture',
                    toolCallId: key,
                    outcome: 'selected',
                    optionId: withdrawn ? 'allow' : 'reject',
                    selectedOptionKind: withdrawn ? 'allow_once' : 'reject_once',
                    decisionVia: withdrawn ? 'native-question' : 'devin-ai',
                  },
                })
                if (withdrawn) {
                  await sidecar.append(session, {
                    kind: 'permission',
                    data: {
                      phase: 'decision-withdrawn',
                      outcome: 'cancelled',
                      requestId: key,
                      agentSessionId: 'fixture',
                      toolCallId: key,
                    },
                  })
                }
              }
              await sidecar.flush()
            } finally {
              await sidecar.dispose()
            }
            await audit.getByRole('button', { name: 'Refresh', exact: true }).click()
            const table = audit.getByRole('table')
            const entries = table.locator('tr[data-acp-review-row]')
            await expect.poll(() => entries.count()).toBe(REVIEW_HISTORY_PAGE_SIZE)
            await entries.first().getByText('Withdrawn', { exact: true }).waitFor()
            expect(await entries.first().getByText('DSH approval', { exact: true }).count()).toBe(0)
            await entries.first().getByRole('button').focus()
            await page.keyboard.press('Enter')
            const details = table.locator('tr[data-acp-review-detail]')
            await details.getByText('High risk · Conflicts with the authorized task', { exact: true }).waitFor()
            await details.getByText('Approval decision withdrawn', { exact: true }).waitFor()
            await details.getByText('Selection before withdrawal', { exact: true }).waitFor()
            await details.getByText('Allowed this operation', { exact: true }).waitFor()
            await details.getByText('Original response source', { exact: true }).waitFor()
            await details.getByText('DSH approval', { exact: true }).waitFor()
            await details.getByText('The user requested a read-only review.', { exact: true }).waitFor()
            await audit.getByRole('button', { name: 'Load more', exact: true }).click()
            await expect.poll(() => entries.count()).toBe(REVIEW_HISTORY_PAGE_SIZE + 1)
            await entries.last().getByText('notes/draft-0.md', { exact: false }).waitFor()
            await page.keyboard.press('Escape')
            await audit.waitFor({ state: 'hidden' })
            expect(await status.evaluate((node) => node === document.activeElement)).toBe(true)
            await page.locator('[data-composer-input]').first().focus()
            await host.ctx.settings.replace('dsh-acp-adapter', { ...agentSettings, aiApproval: false })
            await badge.waitFor({ state: 'hidden' })
          }
        } else {
          await composer
            .locator('[data-slot="conversation.input.permission"] button')
            .first()
            .waitFor({ state: 'hidden' })
        }
        writeFileSync(readyFile, 'ready')
        await page.getByText('E2E_CONTROLS_UPDATED', { exact: false }).waitFor()
        await expect.poll(() => controls().innerText()).toMatch(/plan/i)
        // Leaving an active conversation must detach its subscription without stopping the Agent.
        await openFreshSession()
        await page.getByText('E2E_CONTROLS_WAIT', { exact: true }).click()
        await expect.poll(() => controls().innerText()).toMatch(/plan/i)
        phase = 'running options'
        await openControls()
        expect(await ask.isDisabled()).toBe(true)
        await page.keyboard.press('Escape')
        await ask.waitFor({ state: 'hidden' })
        // Reconnect while the same first turn is still running; no new prompt or reload.
        phase = 'reconnect'
        try {
          await page.context().setOffline(true)
          await page.getByRole('button', { name: 'Disconnected, reconnect now', exact: true }).waitFor()
        } finally {
          await page.context().setOffline(false)
        }
        await page
          .getByRole('button', { name: /Disconnected, reconnect now|Reconnecting automatically, reconnect now/ })
          .waitFor({ state: 'hidden' })
        await expect.poll(() => controls().innerText()).toMatch(/plan/i)
        phase = 'stop'
        const stopped = host.whenTurnSettled(30000)
        await stop.click()
        await stopped
        // Host turn/end precedes the browser's running projection and composer
        // layout update. Wait for native idle UI before clicking the menu anchor.
        await stop.waitFor({ state: 'hidden' })
        await page.getByRole('button', { name: 'Send message', exact: true }).waitFor()
        if (profile === 'codebuddy') {
          // CodeBuddy retires its process after a confirmed cancellation. A
          // renderer reload must still show the same-session controls, and an
          // explicit mode change must reconnect that binding without a prompt.
          await page.reload()
          await controls().waitFor()
          await expect.poll(() => controls().innerText()).toMatch(/plan/i)
        }
        phase = 'stopped options'
        await openControls()
        await expect.poll(() => ask.isDisabled()).toBe(false)
        if (profile === 'codex' && delivery === 'response') {
          failNextOptionWrite = true
          await ask.click()
          await expect.poll(() => controls().getAttribute('aria-expanded')).toBe('false')
          const optionFailureToast = page.getByRole('alert').getByText('Saving failed. Try again.', { exact: true })
          await optionFailureToast.waitFor()
          expect(await page.getByRole('menuitem').count()).toBe(0)
          expect(await controls().innerText()).toMatch(/plan/i)
          await page.screenshot({ path: join(root, '.local/ui-review/session-option-write-error-closed-menu.png') })
          await openControls()
          await page
            .getByRole('menu')
            .getByText('Saving failed. Try again. (ACP_OPTION_WRITE_FAILED)', { exact: true })
            .waitFor()
          expect(await page.getByRole('menu').innerText()).not.toContain('test session option write failure')
          expect(
            await page
              .getByRole('menuitem', { name: /^Plan(?:\s|$)/ })
              .locator('[data-acp-choice-current]')
              .count(),
          ).toBe(1)
          expect(await ask.isEnabled()).toBe(true)
          expect(await optionFailureToast.innerText()).not.toContain('test session option write failure')
          await optionFailureToast.waitFor({ state: 'hidden' })
        }
        await ask.click()
        await ask.waitFor({ state: 'hidden' })
        await expect.poll(() => controls().getAttribute('aria-expanded')).toBe('false')
        await expect.poll(() => controls().innerText()).toMatch(/ask/i)
        if (profile === 'codex' && delivery === 'response') expect(await page.getByRole('alert').count()).toBe(0)
        // A blank conversation cannot inherit the previous session's options.
        phase = 'new session'
        await openFreshSession()
        const next = host.whenTurnSettled(30000)
        await send('E2E_MESSAGE')
        await next
        if (delivery === 'response') await expect.poll(() => controls().innerText()).toContain('Code')
        expect(errors).toEqual([])
        await page.context().tracing.stop()
      } catch (error) {
        if (page) {
          const directory = join(root, '.local/e2e-failures')
          mkdirSync(directory, { recursive: true })
          const prefix = join(directory, `controls-${profile}-${delivery}`)
          // Collect independently so a closed page cannot hide the original
          // failure or prevent the trace from being saved.
          const evidence = await Promise.allSettled([
            page
              .locator('body')
              .innerText()
              .then((body) =>
                writeFileSync(
                  `${prefix}.json`,
                  JSON.stringify({ phase, body, errors, consoleMessages, failure: String(error) }, null, 2),
                ),
              ),
            page.screenshot({ path: `${prefix}.png`, timeout: 5000 }),
            page.context().tracing.stop({ path: `${prefix}.trace.zip` }),
          ])
          for (const result of evidence)
            if (result.status === 'rejected') console.warn('Could not save controls failure evidence:', result.reason)
        }
        throw error
      } finally {
        try {
          await browser?.close()
        } finally {
          await host.close()
        }
      }
    },
  )
})

it.each([
  { titleKind: 'ordinary', sourceTitle: 'Late outcome source', evidencePrefix: 'late' },
  { titleKind: 'unbroken', sourceTitle: 'W'.repeat(80), evidencePrefix: 'late-long' },
])(
  'keeps failed option writes after navigation or locale changes ($titleKind title)',
  async ({ sourceTitle, evidencePrefix }) => {
    const host = await launchAdapterWorld()
    let browser!: TestBrowser
    let releaseWrite: (() => void) | undefined
    let restoreWrite: (() => void) | undefined
    try {
      await host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          codex: {
            name: 'Late outcome fixture',
            command: process.execPath,
            args: [join(root, 'test/mock-agent/mock-agent.ts')],
            runtime: 'codex',
            env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'codex' },
          },
        },
      })
      await vi.waitFor(() =>
        expect(host.ctx.llm.listProviders().some((provider) => provider.id === 'acp-codex')).toBe(true),
      )
      await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-codex', model: 'mock-model-a' })
      browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
      const page = await newEnglishPage(browser)
      await page.goto(host.authenticatedUrl)
      await connectFreshWorkspace(page, host.workspaceCwd)
      const settled = host.whenTurnSettled(30000)
      await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'E2E_MESSAGE')
      await page.getByRole('button', { name: 'Send message', exact: true }).click()
      await settled
      const conversation = page.locator('[data-conversation-session]').last()
      const sourceId = await conversation.getAttribute('data-conversation-session')
      if (sourceId === null) throw new Error('The source conversation did not publish its Session ID')
      await host.ctx.sessionController.rename({ sessionId: SessionId(sourceId), title: sourceTitle })
      await page.getByText(sourceTitle, { exact: true }).first().waitFor()
      const controls = () => conversation.locator('[data-acp-agent-menu-trigger]')
      await controls().waitFor()
      const service = host.ctx.get('dshAcp') as AcpRemoteService
      let held: { entered(): void; wait: Promise<void> } | undefined
      const option = service.setAgentSessionOption.bind(service)
      const optionSpy = vi.spyOn(service, 'setAgentSessionOption').mockImplementation(async (sessionId, request) => {
        if (held) {
          const pending = held
          held = undefined
          pending.entered()
          await pending.wait
          throw new Error('PRIVATE_LATE_OPTION_FAILURE')
        }
        return await option(sessionId, request)
      })
      restoreWrite = () => optionSpy.mockRestore()
      for (const change of ['session', 'locale'] as const) {
        const before = await service.agentSessionSnapshot(sourceId)
        const callsBefore = optionSpy.mock.calls.length
        let entered!: () => void
        const started = new Promise<void>((resolve) => {
          entered = resolve
        })
        const wait = new Promise<void>((resolve) => {
          releaseWrite = resolve
        })
        held = { entered, wait }
        await expect.poll(() => controls().isEnabled()).toBe(true)
        await controls().click()
        await page.getByRole('menuitem', { name: /^Plan(?:\s|$)/ }).click()
        await started
        expect(optionSpy).toHaveBeenCalledTimes(callsBefore + 1)
        expect(await controls().isDisabled()).toBe(true)
        expect(await page.getByRole('alert').count()).toBe(0)

        if (change === 'session') {
          await page.getByRole('button', { name: 'New session', exact: true }).last().click()
          await expect.poll(() => conversation.getAttribute('data-conversation-session')).not.toBe(sourceId)
          await expect.poll(() => controls().innerText()).toBe('Code')
          expect(await controls().isEnabled()).toBe(true)
        } else {
          await host.ctx.settings.replace('locale', { preference: 'zh' })
          await host.ctx.settings.replace('ui-theme', { preference: 'dark' })
          await page.getByRole('button', { name: '新建会话', exact: true }).last().waitFor()
          // Locale updates presentation within the same session; it must not
          // release an in-flight write or restart the control subscriptions.
          expect(await controls().isDisabled()).toBe(true)
          expect(await conversation.getAttribute('data-conversation-session')).toBe(sourceId)
        }
        releaseWrite!()
        releaseWrite = undefined
        const toast =
          change === 'session' ? page.getByRole('alert').filter({ hasText: sourceTitle }) : page.getByRole('alert')
        await toast.waitFor()
        expect(await toast.count()).toBe(1)
        const text = await toast.innerText()
        expect(text).toContain(change === 'locale' ? '请重试' : 'Try again')
        expect(text).not.toContain('PRIVATE_LATE_')
        if (change === 'session') expect(text).toContain(sourceTitle)
        else expect(text).not.toContain(sourceTitle)
        expect(optionSpy).toHaveBeenCalledTimes(callsBefore + 1)
        await page.setViewportSize({ width: 390, height: 900 })
        // Capture the native Toast's full-opacity hold, not its entrance/fade frame.
        await expect.poll(() => toast.evaluate((element) => getComputedStyle(element).opacity)).toBe('1')
        const geometry = await toast.evaluate((element) => {
          const box = element.getBoundingClientRect()
          const text = element.lastElementChild as HTMLElement
          const range = document.createRange()
          range.selectNodeContents(text)
          return {
            left: box.left,
            right: box.right,
            viewport: innerWidth,
            textWidth: text.clientWidth,
            textScrollWidth: text.scrollWidth,
            textRight: range.getBoundingClientRect().right,
            overflowWrap: getComputedStyle(text).overflowWrap,
          }
        })
        mkdirSync(join(root, '.local/ui-review'), { recursive: true })
        const evidence = join(root, `.local/ui-review/${evidencePrefix}-option-${change}-390`)
        writeFileSync(`${evidence}.json`, JSON.stringify(geometry, null, 2))
        await page.screenshot({ path: `${evidence}.png` })
        expect(geometry.left).toBeGreaterThanOrEqual(0)
        expect(geometry.right).toBeLessThanOrEqual(geometry.viewport)
        expect(geometry.textScrollWidth).toBeLessThanOrEqual(geometry.textWidth + 1)
        expect(geometry.textRight).toBeLessThanOrEqual(geometry.viewport)
        expect((await service.agentSessionSnapshot(sourceId)).configOptions).toEqual(before.configOptions)
        expect((await service.agentSessionSnapshot(sourceId)).currentModeId).toBe(before.currentModeId)
        await page.setViewportSize({ width: 1280, height: 900 })
        await toast.waitFor({ state: 'hidden' })
        if (change === 'session') {
          await page.getByText(sourceTitle, { exact: true }).first().click()
          await expect.poll(() => conversation.getAttribute('data-conversation-session')).toBe(sourceId)
        } else {
          await host.ctx.settings.replace('locale', { preference: 'en' })
          await host.ctx.settings.replace('ui-theme', { preference: 'light' })
        }
        await page.locator('[data-acp-agent-menu-trigger]').waitFor()
        await expect.poll(() => controls().isEnabled()).toBe(true)
        await controls().click()
        const menuText = await page.getByRole('menu').innerText()
        expect(menuText).not.toContain('PRIVATE_LATE_')
        if (change === 'locale') expect(menuText).toContain('Saving failed. Try again.')
        expect(optionSpy).toHaveBeenCalledTimes(callsBefore + 1)
        await page.keyboard.press('Escape')
      }
    } finally {
      releaseWrite?.()
      restoreWrite?.()
      try {
        await browser?.close()
      } finally {
        await host.close()
      }
    }
  },
)
