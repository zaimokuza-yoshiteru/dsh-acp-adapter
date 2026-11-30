import { required } from './required.ts'
import type { MessageId } from '@deepseek-ai/dsh-llm/types'
import { expect } from 'vitest'
import type { Locator, Page, Request } from 'playwright'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-plugin-manager'
import { writeComposerDraft } from '#host-support'
import type { AdapterWorld } from './scaffold.ts'
import type { ObservedEvent } from './types.ts'

/** Exercise both the stock menu and a durable selection made by a different client for a dormant member. */
export async function checkEstablishedMemberModel(
  host: AdapterWorld,
  page: Page,
  sidebar: Locator,
  member: Agent,
  events: readonly ObservedEvent[],
): Promise<MessageId> {
  const original = { provider: 'acp-codex', model: 'mock-model-a' }
  const other = { ...original, model: 'mock-model-b' }
  const reads = async () => {
    await using reader = await host.ctx.sessionPersistence.open(member.id, 'read')
    return (await reader.read()).events
  }
  const writes: string[] = []
  const onRequest = (request: Request) => {
    if (request.url().includes('/api/subagents/selectModelByUser')) writes.push(request.url())
  }
  page.on('request', onRequest)
  const initial = await reads()
  try {
    for (const lang of ['en', 'zh'] as const) {
      await host.ctx.settings.replace('locale', { preference: lang })
      await sidebar.getByRole('button', { name: /^(Select model|选择模型).*Mock Model A/ }).click()
      await page.getByRole('menuitem', { name: /^(Model|模型)/ }).click()
      await page.getByRole('menuitemradio', { name: 'Mock Model B', exact: true }).click()
      await page.getByText(lang === 'en' ? /This member has started/ : /此成员已经开始工作/).waitFor()
      await sidebar.getByText('E2E_TEAM_MEMBER_DONE', { exact: true }).click()
    }
    expect(writes).toEqual([])
    expect(host.ctx.agentDefaultModel.currentSelection()).toEqual(original)
    expect((await reads()).slice(initial.length).filter((e) => e.type === 'model/selection')).toEqual([])
  } finally {
    page.off('request', onRequest)
    await host.ctx.settings.replace('locale', { preference: 'en' })
  }

  // /model and external clients can save directly through DSH. Keep that exact
  // stored selection through plugin restart to exercise the upgraded reader.
  const service = host.ctx.pluginManager
  const owner = '@zaimokuza/dsh-acp-adapter'
  await writeComposerDraft(page, sidebar.locator('[data-composer-input]'), '/model')
  await page.getByRole('option', { name: /^Model Select the model/ }).click()
  const response = page.waitForResponse((reply) => reply.url().includes('/api/subagents/selectModelByUser'))
  await page.getByRole('option', { name: /Mock Model B/ }).click()
  expect((await (await response).json()).result).toEqual({ ok: true, value: { selected: other } })
  expect((await reads()).findLast((e) => e.type === 'model/selection')?.data).toEqual(other)
  expect(await service.setBundleEnabled(owner, false)).toMatchObject({ application: 'applied' })
  expect(await service.setBundleEnabled(owner, true)).toMatchObject({ application: 'applied' })
  await expect.poll(() => host.ctx.llm.listProviders().some((row) => row.id === original.provider)).toBe(true)
  await sidebar.getByRole('button', { name: /Select model.*Mock Model B/ }).waitFor()
  const cursor = events.length
  await writeComposerDraft(page, sidebar.locator('[data-composer-input]'), 'E2E_TEAM_CONTINUE')
  await sidebar.getByRole('button', { name: 'Send message', exact: true }).click()
  const memberEvents = () => events.slice(cursor).filter((event) => event.sessionId === member.id)
  await expect
    .poll(() => memberEvents().find((e) => e.type === 'turn/end')?.data.reason, { timeout: 15_000 })
    .toMatchObject({
      kind: 'error',
      error: { code: 'ACP_MODEL_SWITCH_UNAVAILABLE', message: expect.stringContaining('original model was restored') },
    })
  expect(memberEvents().filter((e) => e.type === 'request/header' || e.type === 'user/message')).toEqual([])
  await sidebar.getByRole('button', { name: /Select model.*Mock Model A/ }).waitFor()
  const persisted = await reads()
  expect(persisted.slice(0, initial.length)).toEqual(initial)
  expect(persisted.findLast((e) => e.type === 'model/selection')?.data).toEqual(original)
  expect(persisted.findLast((e) => e.type === 'request/header')?.data.header.config).toMatchObject(original)
  const submitted = required(
    memberEvents()
      .filter((e) => e.type === 'agent/inbox/spliced')
      .flatMap((e) => e.data.inserted)
      .find((message) => message.source.kind === 'user'),
  )
  // The native loop returned the same message to next-turn. Do not resubmit it.
  expect(
    memberEvents()
      .filter((e) => e.type === 'agent/inbox/spliced')
      .findLast((e) => e.data.inserted.some((message) => message.id === submitted.id))?.data.target,
  ).toBe('next-turn')
  return submitted.id
}
