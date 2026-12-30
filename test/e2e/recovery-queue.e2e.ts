import {
  confirmBlankRecovery,
  expectAutomaticRecovery,
  failAutomaticRecovery,
  loadFailureMarker,
} from './recovery-ui.helpers.ts'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import type { Page } from 'playwright'
import type { TestBrowser } from './browser.ts'
import { launchBrowser, newEnglishPage } from './browser.ts'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchAdapterWorld, root } from './scaffold.ts'
import { handoffWorkspaces } from '../../src/host/handoff/destination.ts'
import { required, requiredProjection } from './required.ts'
import { openAudit, closeAudit } from './audit-entry.ts'
import { en } from '../../src/client/ui/locales.ts'
import { createAcpSidecar } from '../../src/persistence/sidecar.ts'
import type { AcpRemoteService } from '../../src/remote/service.js'

it('keeps native queued input operable across ACP crash recovery and closes pending approval on teardown', async () => {
  const host = await launchAdapterWorld()
  const gateDirectory = join(host.workspaceCwd, 'recovery-queue-gates')
  const agentLog = join(host.workspaceCwd, 'recovery-queue-agent.log')
  mkdirSync(gateDirectory, { recursive: true })
  let browser!: TestBrowser
  let page!: Page
  const events: { sessionId: SessionId; type: string; data: unknown }[] = []
  const evidenceDirectory = process.env.DSH_ACP_UI_EVIDENCE
  if (evidenceDirectory !== undefined) mkdirSync(evidenceDirectory, { recursive: true })
  const factSnapshot: Record<string, unknown> = { events: [] as unknown[], screenshots: [] as string[] }
  const promptCount = () =>
    existsSync(agentLog) ? readFileSync(agentLog, 'utf8').split('regression prompt=').length - 1 : 0
  const ready = (file: string) => join(gateDirectory, file)
  const waitForReady = async (file: string) =>
    await vi.waitFor(() => expect(existsSync(ready(file))).toBe(true), { timeout: 30_000 })
  const release = (name: string) => writeFileSync(ready(name), 'release')
  const waitForEndCount = async (sessionId: SessionId, count: number) =>
    await vi.waitFor(
      () =>
        expect(events.filter((event) => event.sessionId === sessionId && event.type === 'turn/end').length).toBe(count),
      { timeout: 30_000 },
    )

  const capture = async (name: string) => {
    if (evidenceDirectory === undefined) return
    await page.screenshot({ path: join(evidenceDirectory, `recovery-queue-${name}.png`), fullPage: true })
    ;(factSnapshot.screenshots as string[]).push(name)
    ;(factSnapshot.events as unknown[]).push({
      name,
      visibleText: await page.locator('body').innerText(),
      queueText: (await page.locator('[data-queue-dock]').allTextContents()).join(' '),
      sessionEvents: events,
      agentLog: existsSync(agentLog) ? readFileSync(agentLog, 'utf8') : '',
    })
  }
  const send = async (text: string) => {
    const input = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, input, text)
    const settled = host.whenTurnSettled(30_000)
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    return settled
  }
  const expandQueue = () => page.getByRole('button', { name: '2 queued messages', expanded: false }).click()
  const queue = async (text: string, expand = false) => {
    const input = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, input, text)
    await input.press('Enter')
    if (expand) await expandQueue()
    const item = page.locator('[data-queue-dock]').getByRole('listitem').filter({ hasText: text })
    await item.waitFor({ state: 'visible' })
    await expect
      .poll(() => item.getByRole('button', { name: 'Remove queued message', exact: true }).isEnabled())
      .toBe(true)
    return item
  }
  const recoverByRebind = async () => {
    await page.getByRole('button', { name: 'Recovery options', exact: true }).click()
    const dialog = page.getByRole('dialog')
    await dialog.waitFor({ state: 'visible' })
    expect(await dialog.getByRole('button', { name: 'Reconnect original session', exact: true }).isEnabled()).toBe(true)
    await confirmBlankRecovery(page)
    await dialog.waitFor({ state: 'hidden' })
    await page.getByRole('button', { name: 'Recovery options', exact: true }).waitFor({ state: 'hidden' })
  }

  host.ctx.on('session/event', (session, event) => events.push({ sessionId: session.id, ...event }))
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        devin: {
          name: 'Gated Devin recovery fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: {
            HOME: host.workspaceCwd,
            MOCK_SCENARIO: 'regression',
            MOCK_PROFILE: 'devin',
            MOCK_RECOVERY_GATE_DIR: gateDirectory,
            MOCK_LOG: agentLog,
            MOCK_LOAD_FAILURE_FILE: loadFailureMarker(host.workspaceCwd),
          },
        },
      },
    })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((item) => item.id === 'acp-devin')).toBe(true))
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-devin', model: 'mock-model-a' })
    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
    })
    page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    await connectFreshWorkspace(page, host.workspaceCwd)

    const firstSettled = send('E2E_RECOVERY_QUEUE_CRASH')
    await waitForReady('queue-started.ready')
    const remote = host.ctx.get('dshAcp') as AcpRemoteService
    const runningId = required(events.findLast((row) => row.type === 'turn/start')).sessionId
    // The in-flight prompt has a durable send guard. It is not a crashed turn.
    expect(await remote.recoverySnapshot(runningId, true)).toMatchObject({ kind: 'healthy', waitStage: 'agent' })
    const queued = await queue('E2E_RECOVERY_QUEUED_INPUT')
    const retained = await queue('E2E_RECOVERY_FOLLOWUP', true)
    expect(await queued.getByRole('button', { name: 'Remove queued message', exact: true }).isEnabled()).toBe(true)
    await capture('queue-running')
    release('release-queue-crash')
    const sessionId = await firstSettled
    await waitForEndCount(sessionId, 1)
    const inbox = () => required(requiredProjection(host, required(host.ctx.sessions.get(sessionId)), 'inbox'))
    const pending = inbox()
    expect(pending).toMatchObject({
      'next-turn': [
        { content: [{ text: 'E2E_RECOVERY_QUEUED_INPUT' }] },
        { content: [{ text: 'E2E_RECOVERY_FOLLOWUP' }] },
      ],
      'next-step': [],
    })
    await expectAutomaticRecovery(page)
    await capture('queue-recovery')
    const shortcut = page.getByRole('status').getByRole('button', { name: en.auditShortcut, exact: true })
    await shortcut.click()
    const support = page.getByRole('dialog', { name: en.auditTitle, exact: true })
    await support.getByText(en.recoveryContinueOnSend, { exact: true }).waitFor()
    await support.getByText(en.auditNoOtherIssues, { exact: true }).waitFor({ timeout: 5000 })
    await capture('queue-recovery-troubleshooting')
    expect(await support.getByText(en.auditRecoveryAction, { exact: true }).count()).toBe(0)
    expect(await support.getByText(en.auditNoIssues, { exact: true }).count()).toBe(0)
    await closeAudit(page)
    await expect.poll(() => shortcut.evaluate((node) => node === document.activeElement)).toBe(true)
    expect((await remote.recoverySnapshot(sessionId)).kind).toBe('outcome-unknown')
    expect(promptCount()).toBe(1)
    await expect.poll(() => queued.count()).toBe(1)
    await expect
      .poll(() => queued.getByRole('button', { name: 'Remove queued message', exact: true }).isEnabled())
      .toBe(true)
    expect(promptCount()).toBe(1)
    const queueAdmission = events.filter(
      (event) =>
        event.sessionId === sessionId &&
        event.type === 'agent/inbox/spliced' &&
        JSON.stringify(event.data).includes('E2E_RECOVERY_QUEUED_INPUT'),
    )
    expect(queueAdmission).toHaveLength(1)
    expect(
      events.filter(
        (event) =>
          event.sessionId === sessionId &&
          event.type === 'user/message' &&
          JSON.stringify(event.data).includes('E2E_RECOVERY_QUEUED_INPUT'),
      ),
    ).toHaveLength(0)
    const firstEndFacts = events.filter((event) => event.sessionId === sessionId && event.type === 'turn/end')
    expect(firstEndFacts).toHaveLength(1)
    const disconnected = 'The Agent disconnected. The outcome is unknown. Check what ran before retrying.'
    expect(firstEndFacts[0]?.data).toMatchObject({
      reason: {
        kind: 'error',
        error: { code: 'ACP_CRASH', message: disconnected },
      },
    })
    const failure = page.getByRole('status').filter({ hasText: disconnected })
    await failure.getByText(disconnected, { exact: true }).waitFor()
    expect(await failure.innerText()).not.toContain('Send again')
    const details = failure.getByRole('button', { name: 'Details', exact: true })
    await details.click()
    await failure.getByText('ACP_CRASH', { exact: true }).waitFor()
    await capture('interrupted-turn')
    await details.click()

    expect((await remote.recoverySnapshot(sessionId, true)).waitStage).toBeUndefined()
    const registry = required(handoffWorkspaces(host.ctx))
    const project = required(registry.resolveBySession(sessionId))
    const projectPath = registry.environments.mainDirectory(project.defaultEnvironmentId)
    const { workspace } = await host.ctx.workspaceController.rename({
      workspaceId: project.id,
      title: 'Renamed during restart',
    })
    expect(workspace).toMatchObject({
      workspaceId: project.id,
      defaultEnvironmentId: project.defaultEnvironmentId,
      path: projectPath,
      title: 'Renamed during restart',
    })
    expect(workspace.sessionIds).toContain(sessionId)
    factSnapshot.workspaceRename = {
      sameId: workspace.workspaceId === project.id,
      samePath: workspace.path === projectPath,
      keepsSession: workspace.sessionIds.includes(sessionId),
    }
    const draft = 'Keep this unsent draft while the original folder is unavailable.'
    const input = page.locator('[data-composer-input]').first()
    await writeComposerDraft(page, input, draft)
    const store = createAcpSidecar({ root: required(host.ctx.dshHomePath)('dsh-acp') })
    try {
      const original = await store.readLatestBinding(sessionId)
      expect(original?.status).toBe('ok')
      const relocated = join(host.workspaceCwd, 'physically-relocated-workspace')
      const wireBefore = readFileSync(agentLog, 'utf8')
      renameSync(projectPath, relocated)
      try {
        await expect(remote.retryOriginal(sessionId)).rejects.toMatchObject({ code: 'dsh-acp/resume-conflict' })
        expect(await store.readLatestBinding(sessionId)).toEqual(original)
        expect(await input.innerText()).toBe(draft)
        expect((await remote.recoverySnapshot(sessionId)).kind).toBe('outcome-unknown')
        expect(readFileSync(agentLog, 'utf8')).toBe(wireBefore)
        factSnapshot.directoryMove = { bindingRetained: true, draftRetained: true, wireUnchanged: true }
      } finally {
        renameSync(relocated, projectPath)
      }
    } finally {
      await store.dispose()
    }
    const recoveryFollow = remote.recoveryFollow.bind(remote)
    let recoveryFollowReads = 0
    vi.spyOn(remote, 'recoveryFollow').mockImplementation(async function* (id, signal) {
      recoveryFollowReads++
      if (recoveryFollowReads === 1) throw new Error('E2E_TEMPORARY_RECOVERY_READ_FAILURE')
      yield* recoveryFollow(id, signal)
    })
    await page.reload()
    await expectAutomaticRecovery(page)
    expect(recoveryFollowReads).toBeGreaterThanOrEqual(2)
    await expandQueue()
    await queued.waitFor({ state: 'visible' })
    expect(promptCount()).toBe(1)
    expect(inbox()).toEqual(pending)
    await capture('queue-before-new-message')
    await queued.getByRole('button', { name: 'Remove queued message', exact: true }).click()
    await queued.waitFor({ state: 'detached' })
    await expect.poll(() => inbox()['next-turn']).toEqual(pending['next-turn'].slice(1))
    expect(promptCount()).toBe(1)
    // 0.4 wakes only the retained queue. Removal, reload and draft edits must
    // not send anything, and waking must not insert a second human message.
    await retained.waitFor({ state: 'visible' })
    await writeComposerDraft(page, input, '')
    const resume = page.getByRole('button', { name: 'Resume queue', exact: true })
    await resume.waitFor()
    expect(promptCount()).toBe(1)
    const afterQueueRecovery = host.whenTurnSettled(30_000)
    await resume.click()
    expect(await afterQueueRecovery).toBe(sessionId)
    await retained.waitFor({ state: 'detached' })
    expect(inbox()['next-turn']).toEqual([])
    const delivered = required(host.ctx.sessions.get(sessionId))
      .snapshotEvents()
      .flatMap((event) =>
        event.type === 'user/message' && event.data.source.kind === 'user'
          ? event.data.content.flatMap((part) => (part.type === 'text' ? [part.text] : []))
          : [],
      )
    expect(delivered).toEqual(['E2E_RECOVERY_QUEUE_CRASH', 'E2E_RECOVERY_FOLLOWUP'])
    await page.getByText('E2E_RECOVERY_FOLLOWUP_DONE', { exact: true }).waitFor()
    await page.getByRole('status').filter({ hasText: en.recoveryContinueOnSend }).waitFor({ state: 'hidden' })
    expect(promptCount()).toBe(2)
    const followupLog = readFileSync(agentLog, 'utf8')
    const promptSessionIds = [...followupLog.matchAll(/regression prompt=.* session=(\S+)$/gm)].map((match) => match[1])
    expect(promptSessionIds).toHaveLength(2)
    expect(promptSessionIds[1]).toBe(promptSessionIds[0])
    expect(followupLog).toContain(`session/load ${promptSessionIds[0]}:`)
    expect(followupLog).not.toContain('E2E_RECOVERY_QUEUED_INPUT')
    await capture('queue-after-automatic-reconnect')
    expect(
      events.filter(
        (event) =>
          event.sessionId === sessionId &&
          event.type === 'user/message' &&
          JSON.stringify(event.data).includes('E2E_RECOVERY_QUEUED_INPUT'),
      ),
    ).toHaveLength(0)

    const permissionStarted = send('E2E_RECOVERY_PERMISSION_CRASH')
    await waitForReady('permission-started.ready')
    const queuedPermission = await queue('E2E_RECOVERY_PERMISSION_QUEUED_INPUT')
    expect(await queuedPermission.getByRole('button', { name: 'Remove queued message', exact: true }).isEnabled()).toBe(
      true,
    )
    await capture('permission-queue-running')
    release('release-permission-request')
    await waitForReady('permission-permission-requested.ready')
    const approval = page.locator('[data-question-key], [data-approval-key]')
    await approval.waitFor({ state: 'visible' })
    expect((await remote.recoverySnapshot(sessionId, true)).waitStage).toBe('permission')
    const audit = await openAudit(page)
    await audit.getByText(en['auditWait.human'], { exact: true }).waitFor()
    await closeAudit(page)
    await approval.waitFor({ state: 'visible' })
    await capture('permission-pending')
    release('release-permission-crash')
    await permissionStarted
    await waitForEndCount(sessionId, 3)
    await expectAutomaticRecovery(page)
    await approval.waitFor({ state: 'hidden' })
    await capture('permission-recovery')
    await expect.poll(() => queuedPermission.count()).toBe(1)
    await expect
      .poll(() => queuedPermission.getByRole('button', { name: 'Remove queued message', exact: true }).isEnabled())
      .toBe(true)
    expect(existsSync(join(host.workspaceCwd, 'workspace', 'recovery-approval-marker.txt'))).toBe(false)
    expect(readFileSync(agentLog, 'utf8')).not.toMatch(/recovery permission answer=.*allow-recovery-once/)
    expect(promptCount()).toBe(3)
    const finalEnds = events.filter((event) => event.sessionId === sessionId && event.type === 'turn/end')
    expect(finalEnds).toHaveLength(3)
    expect(finalEnds[2]?.data).toMatchObject({ reason: { kind: 'error', error: { code: 'ACP_CRASH' } } })

    await queuedPermission.getByRole('button', { name: 'Remove queued message', exact: true }).click()
    await queuedPermission.waitFor({ state: 'detached' })
    await failAutomaticRecovery(page, host.workspaceCwd)
    expect(readFileSync(agentLog, 'utf8')).toContain(`session/load ${promptSessionIds[0]}: missing`)
    expect(promptCount()).toBe(3)
    await capture('original-session-unavailable')
    await recoverByRebind()
    await expect.poll(() => approval.count()).toBe(0)
    expect(existsSync(join(host.workspaceCwd, 'workspace', 'recovery-approval-marker.txt'))).toBe(false)
    expect(promptCount()).toBe(3)
    const finalExplicitSend = send('E2E_RECOVERY_FOLLOWUP')
    await finalExplicitSend
    await expect.poll(() => page.getByText('E2E_RECOVERY_FOLLOWUP_DONE', { exact: true }).count()).toBe(2)
    expect(promptCount()).toBe(4)
    expect(readFileSync(agentLog, 'utf8')).not.toContain('E2E_RECOVERY_PERMISSION_QUEUED_INPUT')
    await capture('permission-after-rebind-explicit-send')
    expect(
      events.filter(
        (event) =>
          event.sessionId === sessionId &&
          event.type === 'user/message' &&
          JSON.stringify(event.data).includes('E2E_RECOVERY_PERMISSION_QUEUED_INPUT'),
      ),
    ).toHaveLength(0)
    if (evidenceDirectory !== undefined) {
      factSnapshot.final = { sessionId, sessionEvents: events, agentLog: readFileSync(agentLog, 'utf8') }
      writeFileSync(join(evidenceDirectory, 'recovery-queue-host-facts.json'), JSON.stringify(factSnapshot, null, 2))
    }
  } catch (error) {
    if (evidenceDirectory !== undefined && page !== undefined) {
      await page
        .screenshot({ path: join(evidenceDirectory, 'recovery-queue-failure.png'), fullPage: true })
        .catch(() => {})
      writeFileSync(
        join(evidenceDirectory, 'recovery-queue-failure.json'),
        JSON.stringify(
          {
            error: String(error),
            sessionEvents: events,
            agentLog: existsSync(agentLog) ? readFileSync(agentLog, 'utf8') : '',
          },
          null,
          2,
        ),
      )
    }
    throw error
  } finally {
    release('release-queue-crash')
    release('release-permission-crash')
    await browser?.close()
    await host.close()
  }
})
