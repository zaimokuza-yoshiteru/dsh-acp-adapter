/** Native optional Ralph bundle over real ACP child sessions and MCP structured output. */
import type { Agent } from '@deepseek-ai/dsh-agent'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import type {} from '@deepseek-ai/dsh-subagent'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { launchAdapterWorld, root, type AdapterWorld } from './scaffold.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { required } from './required.ts'

interface RecordEntry {
  kind: string
  objective?: string
  sessionId?: string
  text?: string
  report?: { status: string }
  result?: { isError?: boolean; content?: unknown }
}

it('runs native Ralph with distinct fresh ACP children, bounded handoff, structured completion and cancellation', async () => {
  const scratch = mkdtempSync(join(tmpdir(), 'dsh-acp-ralph-'))
  const log = join(scratch, 'agent.jsonl')
  const records = (): RecordEntry[] =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .trim()
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as RecordEntry)
      : []
  let host: AdapterWorld | undefined, browser: TestBrowser | undefined
  const children: Agent[] = []
  const abort = new AbortController()
  try {
    host = await launchAdapterWorld({ optionalBundles: ['ralph-bundle'] })
    const owned = host
    const fixture = {
      agents: {
        'ralph-fixture': {
          name: 'Offline Ralph ACP',
          command: process.execPath,
          args: [join(root, 'test/e2e/fixtures/ralph/agent.ts')],
          env: { HOME: owned.workspaceCwd, RALPH_FIXTURE_LOG: log },
        },
      },
    }
    await owned.ctx.settings.replace('dsh-acp-adapter', fixture)
    await vi.waitFor(() =>
      expect(owned.ctx.llm.listProviders().some((entry) => entry.id === 'acp-ralph-fixture')).toBe(true),
    )
    await owned.ctx.agentDefaultModel.saveSelection({ provider: 'acp-ralph-fixture', model: 'mock-model-a' })
    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
    })
    const page = await newEnglishPage(browser)
    await page.goto(owned.authenticatedUrl)
    await connectFreshWorkspace(page, owned.workspaceCwd)
    const settled = owned.whenTurnSettled(30_000)
    void settled.catch(() => {})
    await writeComposerDraft(page, page.locator('[data-composer-input]').first(), 'RALPH_PARENT_PROMPT_MARKER')
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    const sessionId = await settled
    await page.getByText('RALPH_PARENT_HISTORY_MARKER', { exact: true }).waitFor()
    const parent = required(owned.ctx.agents.get(sessionId))
    const provider = required(owned.ctx.subagents.getProvider('spawn'))
    expect(provider.capabilities.outputSchema).toBe(true)
    expect(provider.inheritsParentContext).toBe(false)
    owned.ctx.on('subagent/start', (child) => children.push(required(owned.ctx.agents.get(child.id))))
    await writeComposerDraft(
      page,
      page.locator('[data-composer-input]').first(),
      'Run a Ralph loop for RALPH_COMPLETE_OBJECTIVE.',
    )
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await expect
      .poll(() => records().find((entry) => entry.kind === 'error' || entry.kind === 'ralph-result'), {
        timeout: 30_000,
      })
      .toMatchObject({ kind: 'ralph-result' })
    const result = required(records().find((entry) => entry.kind === 'ralph-result')?.result)
    expect(result.isError).not.toBe(true)
    expect(JSON.stringify(result.content)).toContain('Ralph worker reported completion after 2 rounds.')
    await page.getByText('RALPH_PARENT_COMPLETED', { exact: true }).waitFor()
    expect(records().filter((entry) => entry.kind === 'ralph-start')).toHaveLength(1)
    expect(children).toHaveLength(2)
    expect(new Set(children.map((child) => child.id)).size).toBe(2)
    for (const child of children) {
      expect(child.session.header.cwd).toBe(parent.session.header.cwd)
      expect(child.session.header.parentSession).toBe(parent.session.id)
      expect(child.session.header.isSeeded).toBe(false)
      expect(child.session.inheritedEventCount).toBe(0)
      expect(owned.ctx.agents.get(child.id)).toBeUndefined()
    }
    const childPrompts = records().filter(
      (entry) => entry.kind === 'prompt' && entry.text?.includes('You are one fresh worker'),
    )
    expect(childPrompts).toHaveLength(2)
    expect(new Set(childPrompts.map((entry) => entry.sessionId)).size).toBe(2)
    for (const prompt of childPrompts) {
      expect(prompt.text).not.toContain('RALPH_PARENT_PROMPT_MARKER')
      expect(prompt.text).not.toContain('RALPH_PARENT_HISTORY_MARKER')
      expect(prompt.text).toContain('RALPH_COMPLETE_OBJECTIVE')
    }
    expect(childPrompts[0]?.text).not.toContain('RALPH_ROUND_ONE_HANDOFF')
    expect(childPrompts[1]?.text).toContain('RALPH_ROUND_ONE_HANDOFF')
    const completions = records().filter((entry) => entry.kind === 'structured-output')
    expect(completions.map((entry) => entry.report?.status)).toEqual(['continue', 'complete'])
    expect(completions.every((entry) => !entry.result?.isError)).toBe(true)

    const pending = owned.ctx.tools
      .execute({
        signal: abort.signal,
        calls: [
          {
            type: 'tool-call',
            id: ToolCallId('ralph-acp-cancel'),
            name: 'ralph',
            arguments: JSON.stringify({ objective: 'RALPH_CANCEL_OBJECTIVE', maxRounds: 2 }),
          },
        ],
        agent: parent,
      })
      .then((batch) => required(batch.results[0]).result)
    void pending.catch(() => {})
    try {
      await expect
        .poll(() => records().filter((entry) => entry.kind === 'held-child').length, { timeout: 30_000 })
        .toBe(1)
      await expect
        .poll(() => acpPermissionAudit(owned, 'decided'))
        .toMatchObject([
          {
            sessionId: required(children.at(-1)).id,
            data: { decisionVia: 'unattended-delegation', optionId: 'reject-ralph' },
          },
        ])
      abort.abort()
      const cancelled = await pending
      expect(cancelled.isError).toBe(true)
      expect(JSON.stringify(cancelled.content)).toContain('Ralph workflow was cancelled')
      expect(children).toHaveLength(3)
      const held = required(records().find((entry) => entry.kind === 'held-child'))
      expect(records().some((entry) => entry.kind === 'cancel' && entry.sessionId === held.sessionId)).toBe(true)
      for (const child of children) expect(owned.ctx.agents.get(child.id)).toBeUndefined()
      expect(records().filter((entry) => entry.kind === 'structured-output')).toHaveLength(2)
      expect(records().filter((entry) => entry.kind === 'error')).toEqual([])
    } finally {
      abort.abort()
      await pending
    }
    // The default unattended worker rejected once. Exercise the interactive
    // policy in this isolated scaffold only, without answering its approval.
    await owned.ctx.settings.replace('dsh-acp-adapter', { ...fixture, delegationInteraction: 'interactive' })
    // A real Stop in the parent must interrupt a worker's unanswered ACP
    // approval. Neither the MCP call nor the approval may be replayed.
    await writeComposerDraft(
      page,
      page.locator('[data-composer-input]').first(),
      'Run a Ralph loop for RALPH_APPROVAL_OBJECTIVE.',
    )
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    await expect.poll(() => acpPermissionAudit(owned, 'asked').length, { timeout: 20_000 }).toBe(2)
    const worker = required(records().find((entry) => entry.kind === 'approval-child'))
    expect(children).toHaveLength(4)
    expect(acpPermissionAudit(owned, 'asked')[1]?.sessionId).toBe(children.at(-1)?.id)
    expect(acpPermissionAudit(owned, 'decided')).toHaveLength(1)
    await page.getByRole('button', { name: 'Stop generating', exact: true }).click()
    await expect.poll(() => parent.status, { timeout: 20_000 }).toBe('idle')
    await expect.poll(() => owned.ctx.agents.get(required(children.at(-1)).id) === undefined).toBe(true)
    expect(records().filter((entry) => entry.kind === 'cancel' && entry.sessionId === worker.sessionId)).toHaveLength(1)
    expect(
      records()
        .filter((entry) => entry.kind === 'ralph-start')
        .map((row) => row.objective),
    ).toEqual(['RALPH_COMPLETE_OBJECTIVE', 'RALPH_APPROVAL_OBJECTIVE'])
    expect(records().filter((entry) => entry.kind === 'structured-output')).toHaveLength(2)
    expect(acpPermissionAudit(owned, 'asked')).toHaveLength(2)
    expect(acpPermissionAudit(owned, 'decided').filter((row) => row.data.outcome === 'selected')).toMatchObject([
      { sessionId: required(children[2]).id, data: { decisionVia: 'unattended-delegation', optionId: 'reject-ralph' } },
    ])
    expect(JSON.stringify(records().filter((row) => row.kind === 'approval-answer'))).not.toContain('approve-ralph')
    expect(records().filter((entry) => entry.kind === 'error')).toEqual([])
  } finally {
    abort.abort()
    await browser?.close()
    await host?.close()
    rmSync(scratch, { recursive: true, force: true })
  }
})
