import { expect, it } from 'vitest'
import { connectFreshWorkspace, writeComposerDraft } from '#host-support'
import { OPTIONAL_TOOL_PLAN, type OptionalToolPlan } from '../mock-agent/optional-tools-turn.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { launchOptionalToolWorld } from './optional-tool-world.ts'
import { acpPermissionAudit } from './acp-permission-audit.ts'
import { required } from './required.ts'

it('preserves approvals and live ACP checklists when Execution Host and Timeline are both enabled', async () => {
  const world = await launchOptionalToolWorld(['client-ui-exec-host', 'timeline'])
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
    const request = page.locator('[data-approval-key]').filter({ hasText: 'timeline_tree' })
    await request.getByRole('button', { name: 'Allow once', exact: true }).click()
    const agent = required(world.ctx.agents.get(await done))
    expect(acpPermissionAudit(world, 'bridge').map((row) => [row.data.toolName, row.data.reason])).toEqual([
      ['apply_patch', 'invalid-patch'],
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
