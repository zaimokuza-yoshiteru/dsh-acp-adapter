import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createUserMessage, ToolCallId } from '@deepseek-ai/dsh-llm'
import type { SessionSearchItem } from '@deepseek-ai/dsh-api-session-controller/types'
import { expect, it, vi } from 'vitest'
import { connectFreshWorkspace } from '#host-support'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'
import { NativePermissionFixture } from './fixtures/native-permission.ts'
import { launchOptionalToolWorld } from './optional-tool-world.ts'
import { required } from './required.ts'

it('indexes ACP prompts, segmented replies and reasoning while keeping Agent tools out of native tool history', async () => {
  const world = await launchOptionalToolWorld([], { profile: 'codex' })
  const { ctx } = world
  let browser: TestBrowser | undefined
  try {
    browser = await launchBrowser({
      headless: true,
      ...(process.env.DSH_E2E_BROWSER_CHANNEL ? { channel: process.env.DSH_E2E_BROWSER_CHANNEL } : {}),
    })
    const page = await newEnglishPage(browser)
    await page.goto(world.authenticatedUrl)
    await connectFreshWorkspace(page, world.workspaceCwd, 'counter')
    const editor = page.locator('[data-composer-input][contenteditable="true"]').first()
    await editor.click()
    await page.keyboard.insertText('模拟计数器项目 E2E_STREAM_SEGMENTS')
    await expect.poll(() => editor.textContent()).toContain('模拟计数器项目')
    const settled = world.whenTurnSettled(30_000)
    void settled.catch(() => undefined)
    await page.getByRole('button', { name: 'Send message', exact: true }).click()
    const sessionId = await settled
    const session = required(ctx.sessions.get(sessionId))
    expect(session.requestHeader()?.config.provider).toBe('acp-codex')
    await ctx.sessionController.rename({ sessionId, title: 'Counter demo' })
    expect(await ctx.sessions.flush(session)).toBe(true)
    const { activities } = await (ctx.get('dshAcp') as AcpRemoteService).activitySnapshot(sessionId)
    expect(activities.find((row) => row.activityId.endsWith(':segment-plan'))).toMatchObject({
      kind: 'tool',
      status: 'completed',
    })
    expect(session.snapshotEvents().filter((event) => event.type === 'tool/call')).toHaveLength(0)

    // The peer reported list_agents. Only this separate local model asks DSH to execute it.
    const local = new NativePermissionFixture()
    vi.spyOn(local, 'stream').mockImplementationOnce(async function* () {
      const block = { type: 'tool-call' as const, id: ToolCallId('search-probe'), name: 'list_agents', arguments: '{}' }
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id: block.id, name: block.name, argumentsDelta: block.arguments }
      yield { type: 'block-end', index: 0, block }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    })
    ctx.effect(() => ctx.llm.registerAdapter(['local-search'], local))
    const native = await world.create()
    native.model.select({ provider: 'local-search', model: 'a' })
    native.followup(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check the team' }] }),
    )
    await native.whenIdle()
    expect(world.nativeCalls).toMatchObject([{ owner: native.id, name: 'list_agents', isError: false }])
    expect(await ctx.sessions.flush(native.session)).toBe(true)

    const search = async (query: string) => {
      const hits: SessionSearchItem[] = []
      for await (const frame of ctx.sessionController.searchStream({ query }, new AbortController().signal)) {
        if (frame.type === 'matches') hits.push(...frame.items)
        else {
          expect(frame).toMatchObject({ available: true, complete: true, hasMore: false })
          return hits
        }
      }
      throw new Error('The session search ended without a completion frame')
    }
    const searchButton = page.getByRole('button', { name: 'Search sessions', exact: true })
    const input = page.getByRole('textbox', { name: 'Search sessions', exact: true })
    const rows = page.getByRole('tree', { name: 'Search results' }).getByRole('treeitem')
    const evidence = process.env.DSH_E2E_EVIDENCE_DIR
    expect(await search('Review the counter')).toEqual([])
    for (const [query, field, expected] of [
      ['模拟计数器项目', 'prompt', sessionId],
      ['再检查按钮事件', 'thinking', sessionId],
      ['list_agents', 'tool-call', native.id],
      ['页面骨架已完成', 'response', sessionId],
    ] as const) {
      expect(await search(query)).toMatchObject([
        { sessionId: expected, field, snippet: expect.stringContaining(query) },
      ])
      if ((await searchButton.getAttribute('aria-expanded')) !== 'true') await searchButton.click()
      await input.fill(query)
      const hit = rows.filter({ hasText: query })
      await hit.waitFor()
      if (evidence)
        await page.screenshot({ path: join(evidence, 'acp-search-' + field + '.png'), animations: 'disabled' })
      if (field === 'tool-call' || field === 'response') {
        await hit.click()
        await page.locator(`[data-conversation-session="${expected}"]`).waitFor()
      }
    }
    const wire = readFileSync(join(world.workspaceCwd, 'optional-agent.log'), 'utf8')
    expect(wire.split('\n').filter((line) => line.includes('--> session/prompt id=')).length).toBe(1)
  } finally {
    await browser?.close()
    await world.close()
  }
})
