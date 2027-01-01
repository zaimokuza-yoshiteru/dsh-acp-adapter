import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, watch, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { expect, it, vi } from 'vitest'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Page } from 'playwright'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import {
  OPTIONAL_TOOL_PLAN,
  type OptionalToolPlan,
  type OptionalToolRecord,
} from '../mock-agent/optional-tools-turn.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { callResult, launchOptionalToolWorld } from './optional-tool-world.ts'
import { required } from './required.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { summarizeRawInputForAudit } from '../../src/domain/policy/events.ts'

const SEARCH_TOOLS = [
  'session_search',
  'session_event_search',
  'session_trace',
  'session_event_trace',
  'session_event_read',
]
const TERMINAL_TOOLS = [
  'terminal_open',
  'terminal_send',
  'terminal_read',
  'terminal_signal',
  'terminal_close',
  'terminal_list',
]

function shellQuote(text: string): string {
  return process.platform === 'win32' ? `'${text.replaceAll("'", "''")}'` : `'${text.replaceAll("'", "'\\''")}'`
}

function nodeCommand(script: string): string {
  return `${process.platform === 'win32' ? '& ' : ''}${shellQuote(process.execPath)} -e ${shellQuote(script)}`
}

/** The ready file and the existing MCP execution jointly own this start barrier. */
function waitForTerminalReady(file: string, execution: Promise<OptionalToolRecord[]>, workspaceRoot: string) {
  return new Promise<void>((resolve, reject) => {
    let finished = false
    const watcher = watch(dirname(file), (_event, filename) => {
      if (filename === null || filename.toString() === basename(file)) inspect()
    })
    const timeout = setTimeout(() => finish(new Error('Terminal foreground did not become ready within 15s')), 15_000)
    const finish = (error?: unknown) => {
      if (finished) return
      finished = true
      clearTimeout(timeout)
      watcher.close()
      if (error === undefined) resolve()
      else reject(error)
    }
    const inspect = () => {
      if (finished) return
      // A create event can precede writeFileSync's bytes reaching the file.
      // Require the complete PID, rather than treating an empty file as ready.
      try {
        if (existsSync(file) && /^[1-9]\d*$/.test(readFileSync(file, 'utf8'))) finish()
      } catch (error) {
        finish(error)
      }
    }
    watcher.on('error', finish)
    void execution.then(
      (records) => {
        if (finished) return
        // Keep the actual result visible if the command fails or settles before
        // readiness. Full events and audits remain in the local-only capture.
        try {
          const result = records.some((record) => record.kind === 'call' && record.name === 'terminal_send')
            ? callResult(records, 'terminal_send')
            : { kinds: records.map((record) => record.kind) }
          const detail = JSON.stringify(result)
            .replaceAll(workspaceRoot, '[fixture-workspace]')
            .replaceAll(process.execPath, '[node]')
            .replaceAll(/https?:\/\/[^\s"'<>]+/g, '[redacted-url]')
            .slice(0, 1_500)
          finish(new Error(`Terminal MCP execution settled before foreground readiness: ${detail}`))
        } catch (error) {
          finish(error)
        }
      },
      (error: unknown) => finish(error),
    )
    inspect()
  })
}

type OptionalWorld = Awaited<ReturnType<typeof launchOptionalToolWorld>>

async function bootstrap(world: OptionalWorld, page: Page, label: string): Promise<Agent> {
  await writeComposerDraft(
    page,
    page.locator('[data-composer-input]').first(),
    `${OPTIONAL_TOOL_PLAN}${JSON.stringify({ label, calls: [] })}`,
  )
  const settled = world.whenTurnSettled()
  void settled.catch(() => undefined)
  await page.getByRole('button', { name: 'Send message', exact: true }).click()
  const resolved = await world.ctx.sessionController.resolveAgent(await settled)
  if ('error' in resolved) throw new Error(resolved.error.message)
  await expect
    .poll(() => page.locator('[data-conversation-session]').last().getAttribute('data-conversation-session'))
    .toBe(resolved.agent.id)
  return resolved.agent
}

/** Each target operation is approved through its real native UI.
 * This is an explicit user decision for an exact request, never a setup answerer. */
async function runApproved(
  world: OptionalWorld,
  page: Page,
  owner: Agent,
  plan: OptionalToolPlan,
  afterApprovals?: (execution: Promise<OptionalToolRecord[]>) => Promise<void>,
) {
  expect(await page.locator('[data-conversation-session]').last().getAttribute('data-conversation-session')).toBe(
    owner.id,
  )
  const pending = world.run(owner, plan)
  const execution: { status: 'pending' | 'fulfilled' | 'rejected'; error?: unknown } = { status: 'pending' }
  // Observe the execution while the UI handles approvals. A rejected turn must
  // remain the primary failure, rather than disappearing behind a missing audit.
  void pending.then(
    () => {
      execution.status = 'fulfilled'
    },
    (error: unknown) => {
      execution.status = 'rejected'
      execution.error = error
    },
  )
  let stage = 'await-asked-audit'
  let callId: string | undefined
  try {
    for (const [index, step] of plan.calls.entries()) {
      callId = `optional-${plan.label}-${index}`
      // Native terminal_close waits for process-tree teardown. Its approval is
      // not completion, so the next request cannot be expected until its actual
      // MCP result arrives. This shares the existing execution's turn budget.
      if (index > 0) {
        stage = 'await-previous-call-result'
        await world.waitForRecordedCalls(plan.label, index, pending)
      }
      stage = 'await-asked-audit'
      await expect
        .poll(() =>
          acpPermissionAudit(world, 'asked').find(
            (entry) => entry.sessionId === owner.id && entry.data.toolCall.toolCallId === callId,
          ),
        )
        .toBeDefined()
      stage = 'assert-asked-audit'
      const asked = required(
        acpPermissionAudit(world, 'asked').find(
          (entry) => entry.sessionId === owner.id && entry.data.toolCall.toolCallId === callId,
        ),
      )
      expect(asked.data.toolCall.title).toBe(step.name)
      // The readable audit summary is redacted and bounded; its original-input
      // hash still binds the complete command and every argument without truncation.
      expect(asked.data.toolCall.rawInputHash).toBe(summarizeRawInputForAudit(step.arguments ?? {}).hash)
      expect(asked.data.options).toEqual([
        { optionId: 'allow', kind: 'allow_once', name: 'Allow this operation' },
        { optionId: 'deny', kind: 'reject_once', name: 'Reject this operation' },
      ])
      stage = 'await-approval-ui'
      const cards = page.locator('[data-approval-key]')
      // Verified cross-chat search presents the query and access scope in place of the wire name.
      const approval =
        step.name === 'session_search'
          ? cards
              .filter({ hasText: `Search for ${JSON.stringify(required(step.arguments?.query))} in other chats?` })
              .filter({ hasText: 'separate permissions from handoff history' })
              .filter({ hasText: 'chats started in the same directory' })
          : cards.filter({ hasText: step.name })
      await approval.waitFor({ state: 'visible' })
      expect(world.records(plan.label).filter((record) => record.kind === 'call')).toHaveLength(index)
      expect(
        acpPermissionAudit(world, 'decided').filter((entry) => entry.data.requestId === asked.data.requestId),
      ).toEqual([])
      stage = 'approve-once'
      await approval.getByRole('button', { name: 'Allow once', exact: true }).click()
      stage = 'await-decided-audit'
      await expect
        .poll(() => acpPermissionAudit(world, 'decided').find((entry) => entry.data.requestId === asked.data.requestId))
        .toMatchObject({
          sessionId: owner.id,
          data: {
            toolCallId: callId,
            outcome: 'selected',
            optionId: 'allow',
            selectedOptionKind: 'allow_once',
            decisionVia: 'native-approval',
          },
        })
    }
    stage = 'after-approvals'
    await afterApprovals?.(pending)
    stage = 'await-execution'
    return await pending
  } catch (error) {
    let diagnostic = ''
    try {
      diagnostic = world.captureFailure(owner, plan, 'approval', {
        stage,
        callId,
        execution,
        error,
        asked: acpPermissionAudit(world, 'asked').filter((entry) => entry.sessionId === owner.id),
        decided: acpPermissionAudit(world, 'decided').filter((entry) => entry.sessionId === owner.id),
      })
    } catch {
      diagnostic = 'evidence capture failed'
    }
    throw new Error(
      `Optional tools approval failed: label=${plan.label}, callId=${callId ?? 'none'}, stage=${stage}; ${diagnostic}`,
      {
        cause: execution.status === 'rejected' ? execution.error : error,
      },
    )
  }
}

it('mounts official session search and reads only prior history authorized by the caller workspace', async () => {
  const world = await launchOptionalToolWorld(['session-search'])
  let browser: TestBrowser | undefined
  try {
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(world.authenticatedUrl)
    await connectFreshWorkspace(page, world.workspaceCwd)
    const owner = await bootstrap(world, page, 'search-bootstrap')
    const ownerCwd = required(owner.session.header.cwd)
    const needle = 'OPTIONALSEARCHNEEDLE'
    const foreignSecret = 'FOREIGNHISTORYPRIVATE'
    const prior = await world.create(ownerCwd)
    await world.run(prior, { label: needle, calls: [] })
    const priorEvent = required(
      prior.session
        .snapshotEvents()
        .find((event) => event.type === 'user/message' && JSON.stringify(event.data.content).includes(needle)),
    )
    const foreignCwd = join(ownerCwd, 'foreign-workspace')
    mkdirSync(foreignCwd)
    const foreign = await world.create(foreignCwd)
    await world.run(foreign, { label: `${needle} ${foreignSecret}`, calls: [] })
    const foreignEvent = required(
      foreign.session
        .snapshotEvents()
        .find((event) => event.type === 'user/message' && JSON.stringify(event.data.content).includes(foreignSecret)),
    )
    const result = await runApproved(world, page, owner, {
      label: 'search-authorized-history',
      calls: [
        { name: 'session_search', arguments: { query: needle } },
        { name: 'session_event_search', arguments: { session_id: prior.id, query: needle } },
        { name: 'session_trace', arguments: { session_id: prior.id } },
        { name: 'session_event_trace', arguments: { session_id: prior.id, seq: priorEvent.seq } },
        { name: 'session_event_read', arguments: { session_id: prior.id, seq: priorEvent.seq, before: 1, after: 1 } },
      ],
    })
    expect(required(result.find((record) => record.kind === 'directory')).names).toEqual(
      expect.arrayContaining(SEARCH_TOOLS),
    )
    for (const name of SEARCH_TOOLS) expect(callResult(result, name).isError).toBe(false)
    const searched = callResult(result, 'session_search').text
    expect(searched).toContain(prior.id)
    expect(searched).toContain(needle)
    expect(searched).not.toContain(foreign.id)
    expect(searched).not.toContain(foreignSecret)
    expect(callResult(result, 'session_event_read').text).toContain(needle)
    expect(callResult(result, 'session_event_search').text).toContain(`seq ${priorEvent.seq}`)
    expect(callResult(result, 'session_trace').text).toContain(prior.id)
    expect(callResult(result, 'session_event_trace').text).toContain(String(priorEvent.seq))
    expect(world.nativeCalls.filter((call) => call.owner === owner.id).map((call) => call.name)).toEqual(SEARCH_TOOLS)

    // An explicit id cannot cross the same authorization boundary enforced by search.
    const denied = await runApproved(world, page, owner, {
      label: 'search-foreign-denied',
      calls: [{ name: 'session_event_read', arguments: { session_id: foreign.id, seq: foreignEvent.seq } }],
    })
    expect(callResult(denied, 'session_event_read')).toMatchObject({ isError: true })
    expect(callResult(denied, 'session_event_read').text).toContain('outside the caller workspace')
    expect(callResult(denied, 'session_event_read').text).not.toContain(foreignSecret)

    // The current prompt is persisted, but the native current-step boundary excludes it.
    const current = await runApproved(world, page, owner, {
      label: 'CURRENTSTEPSEARCHPRIVATE',
      calls: [{ name: 'session_event_search', arguments: { query: 'CURRENTSTEPSEARCHPRIVATE' } }],
    })
    expect(callResult(current, 'session_event_search')).toMatchObject({ isError: false })
    expect(callResult(current, 'session_event_search').text).toContain('No prior event matches found.')
    expect(prior.session.header.cwd).toBe(owner.session.header.cwd)
    expect(foreign.session.header.cwd).not.toBe(owner.session.header.cwd)
  } finally {
    await browser?.close()
    await world.close()
  }
}, 90_000)

it('keeps the ACP binding on cancel and removes it across windows only after native deletion', async () => {
  const world = await launchOptionalToolWorld([])
  let browser: TestBrowser | undefined
  try {
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(world.authenticatedUrl)
    await connectFreshWorkspace(page, world.workspaceCwd)
    const { id } = await bootstrap(world, page, 'delete-from-sidebar')
    const row = `[data-row-key="session:${id}"]`
    const other = await newEnglishPage(browser)
    await other.goto(world.authenticatedUrl)
    await other.locator(row).waitFor()
    using db = new DatabaseSync(join(required(world.ctx.dshHomePath)('dsh-acp'), 'sidecar.sqlite'), { readOnly: true })
    const binding = () => db.prepare('SELECT acp_session_id FROM bindings WHERE dsh_session_id = ?').get(id)
    const original = required(binding())
    const dialog = page.getByRole('dialog', { name: 'Delete this session?' })
    const requestDelete = async () => {
      await page.locator(row).hover()
      await page
        .locator(row)
        .getByRole('button', { name: /Session actions for/ })
        .click()
      await page.getByRole('menuitem', { name: 'Delete', exact: true }).click()
      await dialog.waitFor()
    }
    await requestDelete()
    await dialog.getByRole('button', { name: 'Cancel', exact: true }).click()
    await dialog.waitFor({ state: 'hidden' })
    expect(binding()).toEqual(original)
    await requestDelete()
    await dialog.getByRole('button', { name: 'Delete', exact: true }).click()
    await expect.poll(binding, { timeout: 10_000 }).toBeUndefined()
    for (const target of [page, other]) await target.locator(row).waitFor({ state: 'detached' })
    await other.reload()
    await other.locator('[data-composer-input]').first().waitFor()
    expect(await other.locator(row).count()).toBe(0)
    expect(await world.ctx.sessionPersistence.stat(id)).toBeUndefined()
    expect(binding()).toBeUndefined()
  } finally {
    await browser?.close()
    await world.close()
  }
}, 60_000)

it('keeps archived ACP history and clears only the confirmed DSH deletion set', async () => {
  const world = await launchOptionalToolWorld([])
  try {
    const { ctx } = world
    const registry = ctx.workspaceRegistry
    const survivor = await world.create()
    const first = await world.run(survivor, { label: 'delete-survivor', calls: [] })
    const originalId = required(first.find((row) => row.kind === 'complete')).acpSessionId

    // Own this writer so we can release it exactly as a cold conversation would.
    const preset = await ctx.agentPresets.resolve(undefined)
    const agentOptions = { provider: 'acp-devin', model: 'mock-model-a' }
    const owner = await ctx.agents.create({
      agentOptions,
      meta: { cwd: world.workspaceCwd, agentPreset: preset.id },
      setup: async (scope) => {
        await ctx.agentPresets.mount(scope, preset.id)
      },
    })
    const rootId = owner.agent.id
    let childId: Agent['id']
    try {
      await world.run(owner.agent, { label: 'delete-root', calls: [] })
      const label = 'delete-child'
      const child = await ctx.subagents.startActivation({
        provider: 'spawn',
        name: label,
        label,
        parent: owner.agent,
        delivery: 'caller',
        agentOptions,
        prompt: [{ type: 'text', text: OPTIONAL_TOOL_PLAN + JSON.stringify({ label, calls: [] }) }],
        signal: new AbortController().signal,
      })
      childId = child.childId
      expect((await child.result).stopReason).toBe('completed')
    } finally {
      await owner.dispose()
    }

    using db = new DatabaseSync(join(required(ctx.dshHomePath)('dsh-acp'), 'sidecar.sqlite'), { readOnly: true })
    const saved = db.prepare(`SELECT
      EXISTS(SELECT 1 FROM bindings WHERE dsh_session_id = :id) AS binding,
      EXISTS(SELECT 1 FROM audit WHERE dsh_session_id = :id) AS audit,
      EXISTS(SELECT 1 FROM dispatch_ledger WHERE dsh_session_id = :id) AS dispatch,
      EXISTS(SELECT 1 FROM recovery_states WHERE dsh_session_id = :id) AS recovery,
      EXISTS(SELECT 1 FROM deleted_sessions WHERE session_id = :id) AS deleted`)
    const state = (id: Agent['id']) => saved.get({ id })
    const present = { binding: 1, audit: 1, dispatch: 1, recovery: 1, deleted: 0 }
    const removed = { binding: 0, audit: 0, dispatch: 0, recovery: 0, deleted: 1 }
    const tree = [rootId, childId]
    expect(tree.map(state)).toEqual([present, present])
    await registry.archiveSession(rootId, { stopActivity: true })
    expect(registry.archivedSessionIds).toContain(rootId)
    await expect(registry.deleteSession(childId)).rejects.toMatchObject({ name: 'WorkspaceSessionDeleteOriginError' })
    // The Host has stopped the tree, but a write reservation can still refuse the whole deletion.
    {
      await using lock = await ctx.sessionPersistence.open(childId, 'write')
      expect(lock.header).toMatchObject({ origin: 'subagent', parentSession: rootId })
      await expect(registry.deleteSession(rootId)).rejects.toMatchObject({
        name: 'SessionAlreadyOwnedError',
        sessionId: childId,
      })
    }
    expect(tree.map(state)).toEqual([present, present])
    await expect(registry.deleteSession(rootId)).resolves.toEqual(tree)
    await expect.poll(() => tree.map(state)).toEqual([removed, removed])
    for (const id of tree) expect(await ctx.sessionPersistence.stat(id)).toBeUndefined()
    expect(state(survivor.id)).toEqual(present)
    const next = await world.run(survivor, { label: 'delete-continue', calls: [] })
    expect(required(next.find((row) => row.kind === 'complete')).acpSessionId).toBe(originalId)
  } finally {
    await world.close()
  }
}, 60_000)

/** Exercise DSH's own sidebar and its separate web-terminal id. Never infer that id from a tab title. */
async function checkTerminalHandoff(world: OptionalWorld, page: Page, owner: Agent, sessionId: string) {
  const controller = world.ctx.terminalController
  const roster = () => controller.list(owner.id)
  expect(roster()).toMatchObject([{ origin: 'agent', control: 'agent', state: 'running' }])
  const { id } = required(roster()[0])
  const panel = page.locator('[data-sidebar-terminal]')
  const input = panel.getByRole('textbox', { name: 'Terminal', exact: true })
  // Only a real keystroke takes over. This shell has a completed prompt and no pending input.
  await input.press('Enter')
  const handBack = panel.getByRole('button', { name: 'Hand back to agent', exact: true })
  await handBack.waitFor()
  expect(roster()).toMatchObject([{ id, control: 'user' }])
  const taken = await runApproved(world, page, owner, {
    label: 'terminal-taken-over',
    calls: [
      { name: 'terminal_list' },
      { name: 'terminal_read', arguments: { sessionId } },
      { name: 'user_terminal_list' },
      { name: 'user_terminal_read', arguments: { id } },
      { name: 'terminal_send', arguments: { sessionId, text: 'echo FORBIDDEN_INPUT' } },
      { name: 'terminal_signal', arguments: { sessionId, signal: 'SIGINT' } },
    ],
  })
  expect(callResult(taken, 'terminal_list').text).toContain('control=user')
  expect(callResult(taken, 'user_terminal_list').text).toContain(id)
  for (const name of ['terminal_read', 'user_terminal_read'])
    expect(callResult(taken, name)).toMatchObject({
      isError: false,
      text: expect.stringContaining('PERSISTENT_NATIVE_SECRET'),
    })
  for (const name of ['terminal_send', 'terminal_signal'])
    expect(callResult(taken, name)).toMatchObject({ isError: true, text: expect.stringContaining('taken over') })

  await handBack.click()
  // Shell foreground inspection can be unavailable, e.g. on Windows. DSH then asks for confirmation.
  const confirmation = page.getByRole('dialog').getByRole('button', { name: 'Hand back to agent', exact: true })
  await expect.poll(async () => roster()[0]?.control === 'agent' || (await confirmation.isVisible())).toBe(true)
  if (await confirmation.isVisible()) await confirmation.click()
  await handBack.waitFor({ state: 'hidden' })
  expect(roster()).toMatchObject([{ id, control: 'agent' }])
  // Read before sending again. The returned terminal must disappear from the user-only tools immediately.
  const returned = await runApproved(world, page, owner, {
    label: 'terminal-handed-back',
    calls: [
      { name: 'terminal_list' },
      { name: 'terminal_read', arguments: { sessionId } },
      { name: 'user_terminal_list' },
      { name: 'user_terminal_read', arguments: { id } },
    ],
  })
  expect(callResult(returned, 'terminal_list').text).toContain('control=agent')
  expect(callResult(returned, 'terminal_read').text).toContain('PERSISTENT_NATIVE_SECRET')
  expect(callResult(returned, 'terminal_read').text).not.toContain('FORBIDDEN_INPUT')
  expect(callResult(returned, 'user_terminal_list')).toEqual({ isError: false, text: '(no user terminals)' })
  expect(callResult(returned, 'user_terminal_read')).toMatchObject({
    isError: true,
    text: expect.stringContaining('No user terminal'),
  })
}

it('executes official persistent terminal tools with native approval, exact owners and cancellation', async () => {
  const world = await launchOptionalToolWorld(['terminal-bundle'])
  let browser: TestBrowser | undefined
  try {
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(world.authenticatedUrl)
    await connectFreshWorkspace(page, world.workspaceCwd)
    const owner = await bootstrap(world, page, 'terminal-bootstrap')
    const ownerCwd = required(owner.session.header.cwd)
    const rejecting = world.run(owner, {
      label: 'terminal-native-rejection',
      calls: [{ name: 'terminal_open', arguments: { type: 'shell', name: 'must-not-exist' } }],
    })
    void rejecting.catch(() => undefined)
    const approval = page.locator('[data-approval-key]').filter({ hasText: 'terminal_open' }).first()
    await approval.waitFor({ state: 'visible' })
    expect(world.nativeCalls.filter((call) => call.owner === owner.id)).toEqual([])
    expect(await approval.textContent()).toContain('The Agent can still read its screen')
    await approval.getByRole('button', { name: 'Reject', exact: true }).click()
    const denied = await rejecting
    expect(denied.filter((record) => record.kind === 'call')).toEqual([])
    expect(required(denied.find((record) => record.kind === 'permission')).result).toMatchObject({
      outcome: { outcome: 'selected', optionId: 'deny' },
    })
    expect(world.nativeCalls.filter((call) => call.owner === owner.id)).toEqual([])
    expect(
      owner.session
        .snapshotEvents()
        .some((event) => event.type === 'approval/decided' && event.data.outcome === 'rejected'),
    ).toBe(true)

    const opened = await runApproved(world, page, owner, {
      label: 'terminal-open',
      calls: [{ name: 'terminal_open', arguments: { type: 'shell', name: 'official-state' } }],
    })
    expect(required(opened.find((record) => record.kind === 'directory')).names).toEqual(
      expect.arrayContaining(TERMINAL_TOOLS),
    )
    expect(callResult(opened, 'terminal_open').isError).toBe(false)
    const spawn = required(world.nativeCalls.find((call) => call.owner === owner.id && call.name === 'terminal_open'))
    const terminalId = (spawn.value as { sessionId: string }).sessionId
    expect(terminalId).toMatch(/^pty-/)
    expect(callResult(opened, 'terminal_open').text).toContain(terminalId)

    const setState =
      process.platform === 'win32'
        ? "$env:DSH_OPTIONAL_STATE='PERSISTENT_NATIVE_SECRET'"
        : "export DSH_OPTIONAL_STATE='PERSISTENT_NATIVE_SECRET'"
    await runApproved(world, page, owner, {
      label: 'terminal-set-state',
      calls: [{ name: 'terminal_send', arguments: { sessionId: terminalId, text: setState } }],
    })
    // A native send can settle at stdin_read before the PTY has delivered the
    // output. Read retained output through MCP until this command's line appears.
    const expectShellState = async (label: string) => {
      const sent = await runApproved(world, page, owner, {
        label,
        calls: [
          {
            name: 'terminal_send',
            arguments: {
              sessionId: terminalId,
              text: nodeCommand(`console.log('${label}=' + process.env.DSH_OPTIONAL_STATE)`),
            },
          },
        ],
      })
      expect(callResult(sent, 'terminal_send').isError).toBe(false)
      let attempt = 0
      await expect
        .poll(
          async () => {
            const retained = await runApproved(world, page, owner, {
              label: `${label}-read-${++attempt}`,
              calls: [{ name: 'terminal_read', arguments: { sessionId: terminalId } }],
            })
            const result = callResult(retained, 'terminal_read')
            expect(result.isError).toBe(false)
            return result.text
          },
          { timeout: 30_000 },
        )
        .toContain(`${label}=PERSISTENT_NATIVE_SECRET`)
    }
    await expectShellState('terminal-read-state')
    const listed = await runApproved(world, page, owner, {
      label: 'terminal-list-active',
      calls: [{ name: 'terminal_list' }],
    })
    expect(callResult(listed, 'terminal_list').text).toContain(terminalId)
    await checkTerminalHandoff(world, page, owner, terminalId)
    await expectShellState('terminal-after-handback')

    const otherPage = await newEnglishPage(browser)
    await otherPage.goto(world.authenticatedUrl)
    await otherPage.locator('[data-conversation-session]').last().waitFor()
    await otherPage.getByRole('button', { name: 'New session', exact: true }).last().click()
    await otherPage.getByText('Into the Unknown', { exact: true }).waitFor()
    const other = await bootstrap(world, otherPage, 'terminal-foreign-bootstrap')
    expect(other.id).not.toBe(owner.id)
    expect(other.session.header.cwd).toBe(owner.session.header.cwd)
    const forbiddenWrite = join(ownerCwd, 'foreign-terminal-write')
    const foreign = await runApproved(world, otherPage, other, {
      label: 'terminal-foreign-denied',
      calls: [
        { name: 'terminal_list' },
        { name: 'terminal_read', arguments: { sessionId: terminalId } },
        {
          name: 'terminal_send',
          arguments: {
            sessionId: terminalId,
            text: nodeCommand(`require('node:fs').writeFileSync(${JSON.stringify(forbiddenWrite)},'wrong-owner')`),
          },
        },
        { name: 'terminal_signal', arguments: { sessionId: terminalId, signal: 'SIGINT' } },
        { name: 'terminal_close', arguments: { sessionId: terminalId } },
      ],
    })
    expect(callResult(foreign, 'terminal_list')).toEqual({ isError: false, text: '(no terminal sessions)' })
    for (const name of ['terminal_read', 'terminal_send', 'terminal_signal', 'terminal_close']) {
      expect(callResult(foreign, name).isError).toBe(true)
      expect(callResult(foreign, name).text).toContain('belongs to another agent')
      expect(callResult(foreign, name).text).not.toContain('PERSISTENT_NATIVE_SECRET')
    }
    expect(existsSync(forbiddenWrite)).toBe(false)

    // connectFreshWorkspace selects <scaffold root>/workspace. Linux bwrap
    // replaces /tmp and only rebinds that actual session workspace: a gate in
    // its parent is private to the PTY and cannot be observed by the Host.
    const ready = join(ownerCwd, 'terminal-foreground.ready')
    const stopped = join(ownerCwd, 'terminal-foreground.stopped')
    const cancel = join(ownerCwd, 'terminal-mcp.cancel')
    // Keep this foreground operation active until the explicit cancellation;
    // otherwise the native output-silence heuristic can settle it first.
    const script = `const fs=require('node:fs');process.on('SIGINT',()=>{fs.writeFileSync(${JSON.stringify(stopped)},'interrupted');process.exit(0)});fs.writeFileSync(${JSON.stringify(ready)},String(process.pid));setInterval(()=>console.log('TERMINAL_CANCEL_PENDING'),1000)`
    const cancelled = await runApproved(
      world,
      page,
      owner,
      {
        label: 'terminal-cancel-call',
        calls: [
          {
            name: 'terminal_send',
            arguments: { sessionId: terminalId, text: nodeCommand(script) },
            cancelFile: cancel,
          },
        ],
      },
      async (execution) => {
        await waitForTerminalReady(ready, execution, world.workspaceCwd)
        const childPid = Number(readFileSync(ready, 'utf8'))
        expect(childPid).toBeGreaterThan(0)
        expect(
          world
            .records('terminal-cancel-call')
            .filter((record) => record.kind === 'call' || record.kind === 'cancelled'),
        ).toEqual([])
        writeFileSync(cancel, 'cancel this one MCP request')
      },
    )
    expect(cancelled.filter((record) => record.kind === 'cancelled')).toMatchObject([{ name: 'terminal_send' }])
    await vi.waitFor(() => expect(existsSync(stopped)).toBe(true), { timeout: 10_000 })
    await expectShellState('terminal-after-cancel')
    const after = await runApproved(world, page, owner, {
      label: 'terminal-close',
      calls: [{ name: 'terminal_close', arguments: { sessionId: terminalId } }, { name: 'terminal_list' }],
    })
    expect(callResult(after, 'terminal_close').isError).toBe(false)
    expect(callResult(after, 'terminal_list')).toEqual({ isError: false, text: '(no terminal sessions)' })
    // This lane exercised Host PTY tools, never ACP terminal/create or acp-terminal jobs.
    expect(world.ctx.jobs.list(owner.id).filter((job) => job.kind === 'acp-terminal')).toEqual([])
  } finally {
    await browser?.close()
    await world.close()
  }
}, 120_000)

it('refreshes the followed Forge checkout after a successful ACP shell branch change only', async () => {
  // The Host strips indexed Git keys from shell children. Keep this empty, local fixture independent of the invoking Git process.
  vi.stubEnv('GIT_CONFIG_COUNT', '0')
  const world = await launchOptionalToolWorld(['forge-bundle']).catch((error: unknown) => {
    vi.unstubAllEnvs()
    throw error
  })
  let browser: TestBrowser | undefined
  const stop = new AbortController()
  try {
    // Linux remounts only the session workspace under /tmp. Keep .git
    // inside that directory and the scaffold's DSH home outside it.
    const workspace = 'workspace'
    execFileSync('git', ['init', '-q', '-b', 'baseline', workspace], { cwd: world.workspaceCwd })
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    await page.goto(world.authenticatedUrl)
    await connectFreshWorkspace(page, world.workspaceCwd, workspace)
    const owner = await bootstrap(world, page, 'forge-bootstrap')
    const cwd = required(owner.session.header.cwd)
    expect(existsSync(join(cwd, '.git', 'HEAD'))).toBe(true)
    const panel: {
      follow(
        session: Agent['session'],
        signal: AbortSignal,
      ): AsyncIterable<{ checkout: { state: string; checkout?: { branch: string | null } } }>
      revisit(id: Agent['id'], signal: AbortSignal): Promise<void>
    } = world.ctx.get('forgePanel')
    let checkout: { state: string; branch: string | null | undefined } | undefined
    const following = (async () => {
      for await (const state of panel.follow(owner.session, stop.signal))
        checkout = { state: state.checkout.state, branch: state.checkout.checkout?.branch }
    })()
    try {
      await expect.poll(() => checkout, { timeout: 10_000 }).toEqual({ state: 'ready', branch: 'baseline' })
      const revisit = vi.spyOn(panel, 'revisit')
      const name = process.platform === 'win32' ? 'pwsh' : 'bash'
      await runApproved(world, page, owner, {
        label: 'forge-checkout',
        calls: ['git switch missing-branch', 'git switch --orphan acp-feature'].map((command) => ({
          name,
          arguments: { command, description: 'Check local branch switching' },
        })),
      })
      const results = world.nativeCalls.filter((call) => call.name === name).map((call) => call.value)
      expect(results).toMatchObject([
        { kind: 'foreground', exitCode: expect.any(Number) },
        { kind: 'foreground', exitCode: 0 },
      ])
      expect(results[0]).not.toMatchObject({ exitCode: 0 })
      expect(readFileSync(join(cwd, '.git', 'HEAD'), 'utf8').trim()).toBe('ref: refs/heads/acp-feature')
      expect(revisit.mock.calls.map(([id]) => id)).toEqual([owner.id])
      // The shell returns before Forge finishes its sandboxed checkout inspection.
      // Await the original refresh without triggering another inspection or command.
      await expect(revisit.mock.results[0]!.value).resolves.toBeUndefined()
      await expect.poll(() => checkout).toEqual({ state: 'ready', branch: 'acp-feature' })
    } finally {
      stop.abort()
      await following
    }
  } finally {
    vi.unstubAllEnvs()
    await browser?.close()
    await world.close()
  }
})

it('leaves PR and MR identity, duplicate discovery and dismissal to DSH', async () => {
  const world = await launchOptionalToolWorld(['forge-bundle'])
  try {
    // An unfollowed Session never opens a status poll. Replace only the
    // network lookup, retaining the real GitHub/GitLab URL codecs and store.
    type Repository = { forge: string }
    const forge: {
      findByHead(
        repository: Repository,
        branch: string,
        signal: AbortSignal,
      ): Promise<{ repository: Repository; number: number }[]>
    } = world.ctx.get('forge')
    const service: {
      discoverBranch(session: Agent['session'], remote: string, branch: string): Promise<void>
      changeRequests(session: Agent['session']): { url: string }[]
      dismiss(session: Agent['session'], url: string): void
    } = world.ctx.get('forgeSession')
    const lookup = vi
      .spyOn(forge, 'findByHead')
      .mockImplementation(async (repository, branch) => (branch === 'topic' ? [{ repository, number: 12 }] : []))
    for (const [remote, url] of [
      ['https://github.com/example/sample.git', 'https://github.com/example/sample/pull/12'],
      ['https://gitlab.com/example/sample.git', 'https://gitlab.com/example/sample/-/merge_requests/12'],
    ] as const) {
      const { session } = await world.create()
      const visible = () => service.changeRequests(session).map((entry) => entry.url)
      await service.discoverBranch(session, 'https://example.invalid/repo.git', 'topic')
      await service.discoverBranch(session, remote, 'unrelated')
      expect(visible()).toEqual([])
      await service.discoverBranch(session, remote, 'topic')
      await service.discoverBranch(session, remote, 'topic')
      expect(visible()).toEqual([url])
      service.dismiss(session, url)
      await service.discoverBranch(session, remote, 'topic')
      expect(visible()).toEqual([])
    }
    expect(lookup).toHaveBeenCalledTimes(8)
  } finally {
    await world.close()
  }
})
