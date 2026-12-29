import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { OPTIONAL_TOOL_PLAN, type OptionalToolPlan } from '../mock-agent/optional-tools-turn.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { callResult, launchOptionalToolWorld } from './optional-tool-world.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { required } from './required.ts'

it('routes Timeline through the default PTC program and persists the ACP checklist', async () => {
  const world = await launchOptionalToolWorld(['client-ui-exec-host', 'timeline'], { sessionMode: 'ptc' })
  try {
    const agent = await world.create()
    const checklist = 'Inspect release checks'
    const records = await world.run(agent, {
      label: 'planning-program',
      checklist,
      calls: [
        {
          name: 'run_code',
          arguments: {
            description: 'Start a release timeline',
            code: 'inspect(await tools.timeline_tree({action: "start", title: "Release checks"}))',
          },
          directMcp: true,
        },
      ],
    })
    expect(records.find((event) => event.kind === 'directory')?.names).toEqual(['run_code'])
    expect(callResult(records, 'run_code').isError).toBe(false)
    expect(world.nativeCalls.map((call) => [call.name, call.isError])).toEqual([
      ['timeline_tree', false],
      ['run_code', false],
    ])
    const writes = agent.session.snapshotEvents().filter((event) => event.type === 'todo/write')
    expect(writes.at(-1)?.data.todos).toEqual([{ content: checklist, status: 'completed' }])
  } finally {
    await world.close()
  }
})

it('preserves standard mode approvals and live ACP checklists with Execution Host and Timeline enabled', async () => {
  const world = await launchOptionalToolWorld(['client-ui-exec-host', 'timeline'], { sessionMode: 'standard' })
  let browser: TestBrowser | undefined
  try {
    browser = await launchBrowser({ headless: true })
    const page = await newEnglishPage(browser)
    const errors: string[] = []
    page.on('pageerror', (error) => errors.push(error.message))
    await page.goto(world.authenticatedUrl)
    await connectFreshWorkspace(page, world.workspaceCwd, '.')
    const plan: OptionalToolPlan = {
      label: 'planning',
      checklist: 'Check the upgrade',
      calls: [
        {
          name: 'apply_patch',
          arguments: { input: '*** Begin Patch\n*** Add File: check.txt\nmissing plus\n*** End Patch' },
        },
        {
          name: 'apply_patch',
          arguments: {
            input:
              '*** Begin Patch\n*** Add File: notes.md\n+Update the setup guide\n*** Add File: checklist.md\n+Check prerequisites\n*** End Patch',
          },
        },
        {
          name: 'apply_patch',
          arguments: {
            input: '*** Begin Patch\n*** Add File: outside.md\n+Only in the disclosure\n*** End Patch',
            sandbox_permissions: 'danger-full-access',
            justification: 'Update documentation outside the workspace.',
          },
        },
        { name: 'timeline_tree', arguments: { action: 'start', title: 'Release checks' } },
      ],
    }
    const done = world.whenTurnSettled()
    void done.catch(() => undefined)
    await writeComposerDraft(
      page,
      page.locator('[data-composer-input]').first(),
      OPTIONAL_TOOL_PLAN + JSON.stringify(plan),
    )
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    const todo = page.getByTestId('todo-panel')
    // DSH hides the whole composer behind a pending approval. The list is already mounted.
    await todo.waitFor({ state: 'attached' })
    const patch = page.locator('section[data-question-key]').filter({ hasText: 'Apply patch' })
    await patch.waitFor({ state: 'visible', timeout: 15000 })
    const summary = await patch.innerText()
    expect(summary).toContain('notes.md')
    expect(summary).toContain('checklist.md')
    expect(summary).not.toContain('Check prerequisites')
    const capture = async (name: string) => {
      const directory = process.env.DSH_E2E_EVIDENCE_DIR
      if (!directory) return
      mkdirSync(directory, { recursive: true })
      await page.screenshot({ path: join(directory, name + '.png'), animations: 'disabled' })
    }
    await capture('patch-summary')
    await patch.getByRole('button', { name: 'Request details', exact: true }).click()
    const detail = await patch.locator('[data-question-detail]').innerText()
    expect(detail).toContain('Update the setup guide')
    expect(detail).toContain('Check prerequisites')
    await capture('patch-detail')
    await patch.getByRole('radio', { name: 'Reject this operation', exact: true }).click()
    await patch.getByRole('button', { name: 'Submit', exact: true }).click()
    const elevated = patch.filter({ hasText: 'outside.md' })
    await elevated.waitFor({ state: 'visible', timeout: 15000 })
    const facts = await elevated.innerText()
    expect(facts).toContain('Requested sandbox access: danger-full-access')
    expect(facts).toContain('Update documentation outside the workspace.')
    expect(facts).not.toContain('Only in the disclosure')
    await capture('patch-sandbox')
    await elevated.getByRole('button', { name: 'Request details', exact: true }).click()
    expect(await elevated.locator('[data-question-detail]').innerText()).toContain('Only in the disclosure')
    await elevated.getByRole('radio', { name: 'Reject this operation', exact: true }).click()
    await elevated.getByRole('button', { name: 'Submit', exact: true }).click()
    const request = page.locator('[data-approval-key]').filter({ hasText: 'timeline_tree' })
    await request.getByRole('button', { name: 'Allow once', exact: true }).click()
    const agent = required(world.ctx.agents.get(await done))
    expect(acpPermissionAudit(world, 'bridge').map((row) => [row.data.toolName, row.data.reason])).toEqual([
      ['apply_patch', 'invalid-patch'],
      ['apply_patch', 'approval-required'],
      ['apply_patch', 'approval-required'],
      ['timeline_tree', 'approval-required'],
    ])
    expect(world.nativeCalls.map((call) => call.name)).toEqual(['timeline_tree'])
    const tree = page.locator('.timeline-dock').filter({ hasText: 'Release checks' })
    await tree.waitFor()
    await todo.waitFor({ state: 'hidden' })
    await page.reload()
    await tree.waitFor()
    await page.getByText('E2E_OPTIONAL_DONE planning', { exact: false }).last().waitFor()
    await todo.waitFor({ state: 'detached' })
    // Changing the display preference must not append a new task list or lose the original one.
    const writes = () => agent.session.snapshotEvents().filter((event) => event.type === 'todo/write')
    const before = writes()
    expect(before.at(-1)?.data.todos).toEqual([{ content: plan.checklist, status: 'completed' }])
    const allow = (value: boolean) =>
      world.ctx.settings.mutate('timeline-experimental', [{ op: 'set', path: ['allowTodo'], value }])
    await allow(true)
    await todo.waitFor()
    expect(await tree.isVisible()).toBe(true)
    await allow(false)
    await todo.waitFor({ state: 'hidden' })
    expect(writes()).toEqual(before)
    // A non-ACP writer can still own the same native list, even with the same text.
    agent.session.append('todo/write', { todos: [...required(before.at(-1)).data.todos] })
    await todo.waitFor()
    expect(errors).toEqual([])
  } finally {
    try {
      await browser?.close()
    } finally {
      await world.close()
    }
  }
}, 90_000)
