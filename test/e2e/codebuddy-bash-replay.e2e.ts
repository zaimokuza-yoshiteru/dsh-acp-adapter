import { existsSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

it.each(['finish', 'cancel'] as const)('plays a recorded CodeBuddy Bash result across a desktop %s', async (action) => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const release = join(host.workspaceCwd, 'release-bash-terminal')
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        codebuddy: {
          name: 'CodeBuddy replay',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_AGENT_NAME: 'codebuddy-code',
            MOCK_PROFILE: 'codebuddy',
            MOCK_BASH_GATE_DIR: host.workspaceCwd,
          },
        },
      },
    })
    await expect.poll(() => host.ctx.llm.listProviders().some((row) => row.id === 'acp-codebuddy')).toBe(true)
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-codebuddy', model: 'mock-model-a' })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'E2E_CODEBUDDY_BASH_REPLAY')
    const settled = host.whenTurnSettled(35_000)
    void settled.catch(() => undefined)
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await expect.poll(() => existsSync(join(host.workspaceCwd, 'bash-terminal-ready')), { timeout: 20_000 }).toBe(true)
    if (action === 'cancel') await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
    else writeFileSync(release, '')
    const sessionId = await settled
    const service = host.ctx.get('dshAcp') as AcpRemoteService
    const read = async () =>
      (await service.activitySnapshot(sessionId)).activities.find((row) => row.activityId.endsWith(':bash-replay'))
    if (action === 'finish') {
      await expect.poll(async () => (await read())?.status).toBe('failed')
      await page.getByText('Bash replay complete', { exact: true }).first().waitFor()
    } else {
      writeFileSync(release, '')
      const session = host.ctx.sessions.get(sessionId)!
      expect(session.snapshotEvents().findLast((e) => e.type === 'turn/end')?.data.reason.kind).toBe('aborted')
      await expect.poll(async () => (await read())?.status).toBe('unfinished')
      expect(await page.getByText('Bash replay complete', { exact: true }).count()).toBe(0)
    }
  } finally {
    writeFileSync(release, '')
    await browser?.close()
    await host.close()
  }
})
