import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import type { AcpHealthRegistryLike, AcpRemoteService } from '../../src/remote/service.ts'
import { ACP_PROBE_CACHE_OK_TTL_MS } from '../../src/domain/session/agent-config.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import type { TestBrowser } from './browser.ts'
import { launchAdapterWorld, root } from './scaffold.ts'
import { manageAgent, openAcpPluginDetail, returnToConversation } from './plugin-panel.helpers.ts'
import { required } from './required.ts'

it('follows model discovery already in progress without requiring or starting another check', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const gate = join(host.workspaceCwd, 'allow-discovery')
  const auth = join(host.workspaceCwd, 'discovery-auth')
  const log = join(host.workspaceCwd, 'discovery-protocol.jsonl')
  try {
    writeFileSync(auth, 'authenticated')
    writeFileSync(gate, 'ready')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        cold: {
          name: 'Cold discovery',
          command: process.execPath,
          args: [join(root, 'test/e2e/rename-probe-agent.ts'), gate],
          env: { MOCK_PROBE_AUTH_FILE: auth, MOCK_PROBE_LOG_FILE: log },
        },
      },
    })
    const remote = host.ctx.get('dshAcp') as AcpRemoteService
    const registry = (remote as unknown as { resolved: { registry: AcpHealthRegistryLike } }).resolved.registry
    const cache = required(registry.probeCacheFor('cold'))
    expect(cache.probeSnapshot('acp-cold')).toBeUndefined()
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    const rechecks: string[] = []
    page.on('request', (req) => {
      if (new URL(req.url()).pathname === '/api/dshAcp/health' && req.postDataJSON()?.payload?.args?.request?.recheck)
        rechecks.push('recheck')
    })
    await page.goto(host.authenticatedUrl)
    // The native model directory discovers the route before the user visits Plugins.
    await expect.poll(() => cache.probeSnapshot('acp-cold')?.result.kind, { timeout: 15000 }).toBe('ok')

    // Hold a second directory read across panel mount. This avoids relying on the
    // browser's connection limit allowing plugin inventory to load during startup.
    renameSync(gate, gate + '.previous')
    writeFileSync(auth, 'signed-out')
    cache.invalidateProbe('acp-cold')
    const discovery = host.ctx.llm.listModels('acp-cold').catch(() => undefined)
    try {
      const detail = await openAcpPluginDetail(page)
      const row = detail.locator('[data-dsh-acp-agent="cold"]')
      await row.getByRole('status').getByText('Checking…', { exact: true }).waitFor()
      expect(await row.getByRole('button', { name: 'Re-check', exact: true }).isDisabled()).toBe(true)
      writeFileSync(gate, 'ready')
      await row.getByText('Last check failed', { exact: true }).waitFor()
      await row.getByRole('alert').filter({ hasText: 'not signed in' }).waitFor()
      expect(rechecks).toEqual([])
      const events = readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line).event)
      expect(events.filter((name) => name === 'initialize')).toHaveLength(2)
      expect(events).not.toContain('session/prompt')
    } finally {
      writeFileSync(gate, 'ready')
      await discovery
    }
  } finally {
    await browser?.close()
    await host.close()
  }
})

it('rechecks the edited Agent exactly once under its new ID in plugin details', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const oldAuth = join(host.workspaceCwd, 'old-login')
  const newAuth = join(host.workspaceCwd, 'new-login')
  const oldLog = join(host.workspaceCwd, 'old-protocol.jsonl')
  const newLog = join(host.workspaceCwd, 'new-protocol.jsonl')
  const gate = join(host.workspaceCwd, 'rename-check-started')
  const oldId = 'original-probe'
  const newId = 'renamed-probe'
  const checked: Array<string | undefined> = []
  try {
    writeFileSync(oldAuth, 'signed-out')
    writeFileSync(newAuth, 'authenticated')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        [oldId]: {
          name: 'Rename probe fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/probe-refresh-agent.ts')],
          env: { MOCK_PROBE_AUTH_FILE: oldAuth, MOCK_PROBE_LOG_FILE: oldLog },
        },
      },
    })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)
    const detail = await openAcpPluginDetail(page)
    const oldRow = detail.locator(`[data-dsh-acp-agent="${oldId}"]`)
    await oldRow.getByRole('button', { name: 'Re-check', exact: true }).click()
    await oldRow.getByText('Last check failed', { exact: true }).waitFor()
    await oldRow.getByRole('alert').filter({ hasText: 'not signed in' }).waitFor()
    // The Host may queue the health RPC behind reconfiguration. Count the
    // user's request at the transport boundary before releasing the probe.
    page.on('request', (request) => {
      if (new URL(request.url()).pathname !== '/api/dshAcp/health') return
      const args = request.postDataJSON()?.payload?.args?.request
      if (args?.recheck === true) checked.push(args.agentId)
    })

    await manageAgent(oldRow, 'Edit')
    await detail.getByLabel('ID', { exact: true }).fill(newId)
    await detail
      .getByLabel('Arguments', { exact: true })
      .fill([join(root, 'test/e2e/rename-probe-agent.ts'), gate].join('\n'))
    await detail.getByRole('button', { name: /^Environment variables(?: \(\d+\))?$/ }).click()
    await detail
      .getByLabel('Environment', { exact: true })
      .fill(`MOCK_PROBE_AUTH_FILE=${newAuth}\nMOCK_PROBE_LOG_FILE=${newLog}`)
    const renamed = page.waitForResponse('**/api/dshAcp/renameAgent')
    await detail.getByRole('button', { name: 'Save', exact: true }).click()
    const { result } = (await (await renamed).json()) as { result?: { ok: boolean; error?: { code?: string } } }
    expect(result?.ok, result?.error?.code).toBe(true)
    await expect.poll(() => [...checked]).toEqual([newId])
    writeFileSync(gate, 'ready')
    const newRow = detail.locator(`[data-dsh-acp-agent="${newId}"]`)
    await newRow.getByText('Connection check passed', { exact: true }).waitFor()
    expect(await oldRow.count()).toBe(0)
    expect(checked).toEqual([newId])
    const protocol = readFileSync(newLog, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { event: string; authenticated: boolean })
    const evidence = process.env.DSH_E2E_EVIDENCE_DIR
    if (evidence) {
      mkdirSync(evidence, { recursive: true })
      await newRow.screenshot({ path: join(evidence, 'renamed-agent.png') })
      writeFileSync(join(evidence, 'renamed-agent.json'), JSON.stringify({ checked, protocol }, null, 2))
    }
    expect(protocol.filter((entry) => entry.authenticated && entry.event === 'session/new')).toHaveLength(1)
  } finally {
    writeFileSync(gate, 'ready')
    try {
      await browser?.close()
    } finally {
      await host.close()
    }
  }
})

it('keeps a verified catalog and live session usable while reporting failed refresh and login recovery', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  const profile = 'probe-refresh'
  const provider = `acp-${profile}`
  const authFile = join(host.workspaceCwd, 'probe-auth-state')
  const logFile = join(host.workspaceCwd, 'probe-protocol.jsonl')
  const evidence = join(root, '.local/probe-refresh-health', process.env.DSH_E2E_EVIDENCE_LABEL ?? 'current')
  mkdirSync(evidence, { recursive: true })
  const remote = host.ctx.get('dshAcp') as AcpRemoteService
  const errors: string[] = []
  try {
    writeFileSync(authFile, 'authenticated')
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        [profile]: {
          name: 'Probe refresh fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/probe-refresh-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_PROBE_AUTH_FILE: authFile, MOCK_PROBE_LOG_FILE: logFile },
          loginHint: 'fixture-agent login',
        },
      },
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((entry) => entry.id === provider)).toBe(true))
    await host.ctx.agentDefaultModel.saveSelection({ provider, model: 'probe-model' })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    page.on('pageerror', (error) => errors.push(error.message))
    await page.context().tracing.start({ screenshots: true, snapshots: true })
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd, 'probe-refresh')
    const send = async (marker: string) => {
      const settled = host.whenTurnSettled(30_000)
      void settled.catch(() => {})
      await writeComposerDraft(page, page.locator('[data-composer-input]').first(), marker)
      await page.getByRole('button', { name: 'Send message', exact: true }).click()
      const sessionId = await settled
      await page.getByText(`${marker}_DONE`, { exact: true }).waitFor()
      return sessionId
    }
    const sessionId = await send('E2E_PROBE_INITIAL')
    const initial = required((await remote.health()).providers.find((entry) => entry.id === profile))
    expect(initial.probe.status).toBe('ok')

    // Only the cache clock is controlled: do not wait ten real minutes. The
    // registered, built adapter still launches the actual protocol process and
    // health/UI read its actual result; no probe return or runtime is replaced.
    const registry = (remote as unknown as { resolved: { registry: AcpHealthRegistryLike } }).resolved.registry
    const cache = required(registry.probeCacheFor(profile))
    const snapshot = required(cache.probeSnapshot(provider))
    const originalAt = snapshot.at
    const expiredAt = Date.now() - ACP_PROBE_CACHE_OK_TTL_MS - 1
    Object.defineProperty(snapshot, 'at', { value: expiredAt, writable: true, configurable: true })
    writeFileSync(authFile, 'signed-out')
    const attemptStarted = Date.now()
    const retainedModels = await host.ctx.llm.listModels(provider)
    const attemptFinished = Date.now()
    const failed = required((await remote.health()).providers.find((entry) => entry.id === profile))
    const detail = await openAcpPluginDetail(page)
    const row = detail.locator(`[data-dsh-acp-agent="${profile}"]`)
    await expect.poll(async () => /Connection check passed|not signed in/.test(await row.innerText())).toBe(true)
    const failedText = await row.innerText()
    // A failed check is labelled as such, distinct from an Agent that was never checked.
    expect(failedText).toContain('Last check failed')
    expect(failedText).not.toContain('Not checked')
    await page.screenshot({ path: join(evidence, 'refresh-failed.png'), fullPage: true })
    writeFileSync(join(evidence, 'refresh-failed.txt'), failedText)
    // Collect the entire before/after scenario before the regression assertion,
    // so a failing baseline still contains real UI and subprocess evidence.
    await returnToConversation(page, sessionId)
    const continuedSessionId = await send('E2E_PROBE_CONTINUED')
    const recoveryStarted = Date.now()
    writeFileSync(authFile, 'authenticated')
    const recoveryDetail = await openAcpPluginDetail(page)
    const recoveryRow = recoveryDetail.locator(`[data-dsh-acp-agent="${profile}"]`)
    await recoveryRow.getByRole('button', { name: 'Re-check', exact: true }).click()
    await expect
      .poll(async () => {
        const check = (await remote.health()).providers.find((entry) => entry.id === profile)?.probe
        return check?.status === 'ok' && check.at >= recoveryStarted
      })
      .toBe(true)
    await recoveryRow.getByText('Connection check passed', { exact: true }).waitFor()
    const recovered = required((await remote.health()).providers.find((entry) => entry.id === profile))
    await page.screenshot({ path: join(evidence, 'recovered.png'), fullPage: true })
    const recoveredText = await recoveryRow.innerText()
    await returnToConversation(page, sessionId)
    const recoveredSessionId = await send('E2E_PROBE_RECOVERED')
    const protocolText = readFileSync(logFile, 'utf8')
    const protocol = protocolText
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line)) as {
      pid: number
      event: string
      authenticated: boolean
      marker?: string
      sessionId?: string
    }[]
    writeFileSync(join(evidence, 'protocol.jsonl'), protocolText)
    writeFileSync(
      join(evidence, 'observations.json'),
      JSON.stringify(
        {
          cacheClockControl: { originalAt, expiredAt },
          attemptStarted,
          attemptFinished,
          initial,
          failed,
          recovered,
          retainedModels,
          sessionId,
          continuedSessionId,
          recoveredSessionId,
          failedText,
          recoveredText,
          errors,
        },
        null,
        2,
      ),
    )
    await page.context().tracing.stop({ path: join(evidence, 'trace.zip') })
    const prompts = protocol.filter((entry) => entry.event === 'prompt-marker')
    expect(prompts.map((entry) => entry.marker)).toEqual([
      'E2E_PROBE_INITIAL',
      'E2E_PROBE_CONTINUED',
      'E2E_PROBE_RECOVERED',
    ])
    expect(new Set(prompts.map((entry) => entry.pid)).size).toBe(1)
    expect(new Set(prompts.map((entry) => entry.sessionId)).size).toBe(1)
    expect(protocol.some((entry) => entry.event === 'auth-required' && !entry.authenticated)).toBe(true)
    expect(retainedModels.map((entry) => entry.id)).toEqual(['probe-model'])
    expect(continuedSessionId).toBe(sessionId)
    expect(recoveredSessionId).toBe(sessionId)
    expect(recovered.state).toBe('ready')
    expect(recoveredText).not.toContain('not signed in')
    expect(errors).toEqual([])
    expect(failed.state).toBe('auth-required')
    expect(failed.probe).toMatchObject({ status: 'error', failureKind: 'auth_required', phase: 'session' })
    expect(failed.probe.at).toBeGreaterThanOrEqual(attemptStarted)
    expect(failed.probe.at).toBeLessThanOrEqual(attemptFinished)
    expect(failedText).toContain('The Agent is not signed in.')
    expect(failedText).toContain('fixture-agent login')
  } finally {
    const cleanup = await Promise.allSettled([browser?.close(), host.close()])
    const failures = cleanup.filter((result) => result.status === 'rejected').map((result) => result.reason)
    if (failures.length > 0) throw new AggregateError(failures, 'Probe refresh fixture cleanup failed')
  }
})
