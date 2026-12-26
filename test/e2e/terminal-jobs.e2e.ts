import type { RemoteAccessService } from '@deepseek-ai/dsh-api-remote-access'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { activityRow, openSessionPanel, closeSessionPanel, stopActivity } from './session-panel.ts'
import { required } from './required.ts'
import type { GenerateOptions } from '@deepseek-ai/dsh-llm'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { Page } from 'playwright'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { describe, expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'

// All Agent profiles use the same real ACP terminal requests and native UI.
// File-controlled processes make completion independent of model speed.
function finishFixture(path: string, code: number) {
  // Publish the code atomically: the child must not read the transient empty
  // file between open/truncate and write (Number('') would exit with zero).
  writeFileSync(`${path}.pending`, String(code))
  renameSync(`${path}.pending`, path)
}

describe.each(['claude', 'codex', 'devin'])('native terminal jobs: %s', (profile) => {
  it('shows running jobs across reload, isolates owners, and settles without extra model turns', async () => {
    const host = await launchAdapterWorld()
    let browser!: TestBrowser
    let page!: Page
    const errors: string[] = []
    const observed: GenerateOptions[] = []
    const provider = `acp-${profile}`
    const agentLog = join(host.workspaceCwd, 'jobs-agent.log')
    const evidenceDirectory = join(root, '.local/e2e-terminal-jobs', profile)
    try {
      await host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          [profile]: {
            name: `Fixture ${profile}`,
            command: process.execPath,
            args: [join(root, 'test/mock-agent/mock-agent.ts')],
            env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: profile, MOCK_LOG: agentLog },
          },
        },
      })
      await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === provider)).toBe(true))
      await host.ctx.agentDefaultModel.saveSelection({ provider, model: 'mock-model-a' })
      host.ctx.on('llm/stream', (request, next) => {
        if (request.provider === provider) observed.push(request)
        return next()
      })
      browser = await launchBrowser({
        headless: true,
        ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
      })
      page = await newEnglishPage(browser)
      page.setDefaultTimeout(15_000)
      page.on('pageerror', (error) => errors.push(error.message))
      await page.goto(host.authenticatedUrl)
      await connectFreshWorkspace(page, host.workspaceCwd)
      let sent = 0
      async function send(target: Page, text: string) {
        await writeComposerDraft(target, target.locator('[data-composer-input]').first(), text)
        const settled = host.whenTurnSettled(30_000)
        await target.getByRole('button', { name: 'Send message', exact: true }).click()
        sent += 1
        const id = await settled
        expect(observed).toHaveLength(sent)
        return id
      }
      const id = await send(page, 'E2E_JOB_START')
      const owner = id
      const jobs = () => host.ctx.jobs.list(owner).filter((job) => job.kind === 'acp-terminal')
      const latestFixture = () =>
        JSON.parse(
          required(
            readFileSync(agentLog, 'utf8')
              .split('\n')
              .filter((line) => line.includes('regression job='))
              .at(-1),
          ).split('regression job=')[1],
        )
      await expect.poll(() => jobs().length).toBe(1)
      const first = jobs()[0]
      const fixture = latestFixture()
      await expect.poll(() => existsSync(fixture.readyFile)).toBe(true)
      expect(first.owner).toBe(id)
      const heading = `ACP · ${basename(process.execPath)}`
      expect(first.description).toBe(heading)
      expect(first.label).not.toContain(fixture.readyFile)
      expect(first.label).toContain('-e <redacted>')
      const running = page.getByRole('button', { name: 'Session panel Background jobs 1', exact: true })
      const panel = page.locator('[data-session-panel]:visible')
      const list = panel.locator('[data-session-panel-section="background-jobs"]')
      const row = (id: string) => activityRow(panel, 'background-jobs', id)
      const expectOutput = async (id: string) => {
        await row(id).locator('button[aria-expanded="false"]').click()
        await row(id).locator('button[aria-expanded="true"]').waitFor()
        await expect.poll(() => list.locator(`[data-job-output-panel="${id}"]`).innerText()).toContain('E2E_JOB_TICK')
      }
      const waitForRunning = async () => {
        await closeSessionPanel(page)
        await expect.poll(() => host.ctx.jobs.get(first.id, owner).status).toBe('running')
        await running.waitFor()
      }
      await waitForRunning()
      await openSessionPanel(page)
      await expect.poll(() => row(first.id).getAttribute('data-activity-status')).toBe('running')
      await row(first.id).locator('button[data-stop-state="idle"]').waitFor({ state: 'attached' })
      await row(first.id).hover()
      const details = page.locator('[data-session-panel-details]')
      await row(first.id).getByText(heading, { exact: true }).waitFor()
      await details.getByText(heading, { exact: true }).waitFor()
      await page.mouse.move(1, 1)
      await details.waitFor({ state: 'detached' })
      expect(first.label).not.toContain('E2E_JOB_TICK')
      await expectOutput(first.id)
      expect(host.ctx.jobs.get(first.id, owner).output.total).toBeGreaterThan(0)
      const modelRead = host.ctx.jobs.read(first.id, owner)
      expect(modelRead.chunks.map((chunk) => chunk.text).join('')).toContain('E2E_JOB_TICK')
      expect(host.ctx.jobs.read(first.id, owner).chunks).toEqual([])
      // UI observation must retain output even after the model consumes it.
      expect(
        host.ctx.jobs
          .readAt(first.id, 0, owner)
          .chunks.map((chunk) => chunk.text)
          .join(''),
      ).toContain('E2E_JOB_TICK')
      mkdirSync(evidenceDirectory, { recursive: true })
      await page.screenshot({ path: join(evidenceDirectory, 'running-output.png'), fullPage: true })
      // Narrow only this isolated client's advertised grants. The same running
      // row and observation must remain usable without offering job/kill.
      if (profile === 'claude') {
        const access = vi.spyOn(host.ctx.get('remoteAccess') as RemoteAccessService, 'snapshotFor').mockReturnValue({
          type: 'baseline',
          owner: false,
          grants: [
            {
              resource: { kind: 'session', id: owner },
              actions: ['job/list', 'job/follow', 'session/follow', 'session/events'],
            },
          ],
        })
        try {
          await page.reload()
          await openSessionPanel(page)
          await expectOutput(first.id)
          expect(access).toHaveBeenCalled()
          expect(await row(first.id).getAttribute('data-activity-status')).toBe('running')
          expect(await row(first.id).locator('[data-stop-state]').count()).toBe(0)
        } finally {
          access.mockRestore()
        }
      }
      await page.reload()
      await waitForRunning()
      expect(jobs().map((job) => job.id)).toEqual([first.id])

      // A different session must neither see nor be allowed to cancel this job.
      const otherPage = await newEnglishPage(browser)
      try {
        await otherPage.goto(host.authenticatedUrl)
        await otherPage.getByRole('button', { name: 'New session', exact: true }).last().click()
        const otherId = await send(otherPage, 'E2E_JOB_OTHER')
        expect(otherId).not.toBe(id)
        expect(host.ctx.jobs.list(otherId)).toEqual([])
        expect(() => host.ctx.jobs.kill(first.id, otherId)).toThrow()
        await openSessionPanel(otherPage)
        expect(
          await otherPage
            .locator('[data-session-panel-section="background-jobs"], [data-session-panel-toggle][data-running]')
            .count(),
        ).toBe(0)
      } finally {
        await otherPage.close()
      }

      // Finish while disconnected: the native control baseline must recover
      // the settled status without resending a prompt or creating a new job.
      try {
        await page.context().setOffline(true)
        await page.getByRole('button', { name: 'Disconnected, reconnect now', exact: true }).waitFor()
        finishFixture(fixture.stopFile, 0)
        await expect.poll(() => host.ctx.jobs.get(first.id, owner).status).toBe('completed')
      } finally {
        await page.context().setOffline(false)
      }
      await page
        .getByRole('button', { name: /Disconnected, reconnect now|Reconnecting automatically, reconnect now/ })
        .waitFor({ state: 'hidden' })
      await running.waitFor({ state: 'detached' })
      expect(jobs().map((job) => job.id)).toEqual([first.id])
      await page.reload()
      await openSessionPanel(page)
      await expect.poll(() => row(first.id).getAttribute('data-activity-status')).toBe('done')
      await row(first.id).getByRole('img', { name: 'exit code: 0', exact: true }).waitFor()
      expect(await row(first.id).locator('[data-stop-state]').count()).toBe(0)
      await expectOutput(first.id)
      expect(host.ctx.jobs.read(first.id, owner).result).toBeUndefined()
      writeFileSync(
        join(evidenceDirectory, 'output.json'),
        JSON.stringify(
          {
            job: host.ctx.jobs.get(first.id, owner),
            modelRead,
            observerAfterModelRead: host.ctx.jobs.readAt(first.id, 0, owner),
            nativePanel: await list.innerText(),
          },
          null,
          2,
        ),
      )
      await page.screenshot({ path: join(evidenceDirectory, 'completed-output.png'), fullPage: true })
      expect(observed).toHaveLength(sent)
      await send(page, 'E2E_JOB_READ')
      await expect.poll(() => page.locator('body').innerText()).toContain('E2E_JOB_OUTPUT {"output":"E2E_JOB_TICK')
      await expect.poll(() => jobs().length).toBe(0)
      expect(() => host.ctx.jobs.get(first.id, owner)).toThrow()
      await openSessionPanel(page)
      await list.waitFor({ state: 'detached' })
      const audit = await (host.ctx.get('dshAcp') as AcpRemoteService).auditTimeline(owner, { view: 'operations' })
      expect(
        audit.entries
          .filter((entry) => entry.kind === 'terminal' && entry.detail?.includes(fixture.terminalId))
          .map((entry) => entry.status),
      ).toEqual(expect.arrayContaining(['exited', 'output-summary', 'released']))

      // Nonzero exit is failure, not completion, and uses the same native row.
      await send(page, 'E2E_JOB_START')
      const failed = required(jobs().at(-1))
      const failFixture = latestFixture()
      await expect.poll(() => existsSync(failFixture.readyFile)).toBe(true)
      finishFixture(failFixture.stopFile, 7)
      await expect.poll(() => host.ctx.jobs.get(failed.id, owner).status).toBe('failed')
      expect(host.ctx.jobs.get(failed.id, owner).detail).toContain('7')
      await openSessionPanel(page)
      await expect.poll(() => row(failed.id).getAttribute('data-activity-status')).toBe('failed')
      await row(failed.id).getByRole('img', { name: 'exit code: 7', exact: true }).waitFor()
      await send(page, 'E2E_JOB_READ')
      await expect.poll(() => jobs().length).toBe(0)

      // Native cancellation operates on the same terminal still owned by ACP.
      await send(page, 'E2E_JOB_START')
      const nativeKilled = required(jobs().at(-1))
      await expect.poll(() => existsSync(latestFixture().readyFile)).toBe(true)
      await openSessionPanel(page)
      await stopActivity(row(nativeKilled.id), () =>
        expect(host.ctx.jobs.get(nativeKilled.id, owner).status).toBe('running'),
      )
      await expect.poll(() => host.ctx.jobs.get(nativeKilled.id, owner).status).toBe('killed')
      await expect.poll(() => row(nativeKilled.id).getAttribute('data-activity-status')).toBe('canceled')
      await send(page, 'E2E_JOB_READ')
      await expect.poll(() => jobs().length).toBe(0)

      // ACP cancellation publishes the same stopping/terminal lifecycle.
      await send(page, 'E2E_JOB_START')
      const acpKilled = required(jobs().at(-1))
      await expect.poll(() => existsSync(latestFixture().readyFile)).toBe(true)
      await send(page, 'E2E_JOB_STOP')
      await expect.poll(() => host.ctx.jobs.get(acpKilled.id, owner).status).toBe('killed')
      await send(page, 'E2E_JOB_READ')
      await expect.poll(() => jobs().length).toBe(0)

      // A foreground terminal can finish while the parent prompt is still
      // active. It must not inject a second step into that turn either.
      await send(page, 'E2E_JOB_START_IMMEDIATE')
      const immediate = required(jobs().at(-1))
      await expect.poll(() => host.ctx.jobs.get(immediate.id, owner).status).toBe('completed')
      // An exited but unreleased ACP handle still owns readable output. The
      // activity remains until ACP releases it, including across reload.
      await page.reload()
      await openSessionPanel(page)
      await expect.poll(() => row(immediate.id).getAttribute('data-activity-status')).toBe('done')
      expect(await list.locator('[data-activity-row]').count()).toBe(1)
      await expectOutput(immediate.id)
      expect(jobs().map((job) => job.id)).toEqual([immediate.id])
      await send(page, 'E2E_JOB_READ')
      await expect.poll(() => jobs().length).toBe(0)
      await list.waitFor({ state: 'detached' })
      await page.reload()
      expect(jobs()).toHaveLength(0)
      await openSessionPanel(page)
      expect(await list.count()).toBe(0)
      expect(observed).toHaveLength(sent)
      expect(errors).toEqual([])
    } catch (error) {
      if (page) {
        const dir = join(root, '.local/e2e-failures')
        mkdirSync(dir, { recursive: true })
        writeFileSync(
          join(dir, `jobs-${profile}.json`),
          JSON.stringify(
            {
              errors,
              body: await page.locator('body').innerText(),
              agent: existsSync(agentLog) ? readFileSync(agentLog, 'utf8') : '',
            },
            null,
            2,
          ),
        )
        await page.screenshot({ path: join(dir, `jobs-${profile}.png`), fullPage: true })
      }
      throw error
    } finally {
      try {
        await browser?.close()
      } finally {
        await host.close()
      }
    }
  })
})
