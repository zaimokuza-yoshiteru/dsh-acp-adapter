import { expect, it, vi } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-api-session-controller/client'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { AcpAuditNavigation } from '../../../src/client/ui/audit-view-visibility.ts'

it('retires an active diagnostic owner without re-entering the global View roster', async () => {
  const ctx = new Context()
  const sessionId = SessionId('retiring-session')
  const scope = createScope(ctx, sessionId)
  await scope.fiber
  const slots = new SlotCore()
  slots.register(
    { name: 'root', children: { 'conversation.view': { kind: 'list', scope: 'session' } } } as never,
    () => null,
  )
  slots.register({ name: 'conversation.view', id: 'chat' } as never, () => null)
  await Promise.resolve()
  const changed = vi.fn()
  const stop = slots.subscribe('conversation.view', changed)
  let live = true
  const navigation = new AcpAuditNavigation((target) => live && target.sessionId === sessionId)
  const present = vi.fn<(isCurrent: () => boolean) => void>()
  scope.ctx.effect(() => navigation.claim({ sessionId, canExport: true, canReadRecovery: true }, present))
  const target = navigation.target.getSnapshot()!
  navigation.open(target)
  expect(present).toHaveBeenCalledOnce()
  const isCurrent = present.mock.calls[0]![0]
  expect(isCurrent()).toBe(true)
  // DSH withdraws the live lookup before the retiring Session's cleanup runs.
  live = false
  expect(isCurrent()).toBe(false)
  await scope.fiber.dispose()
  expect(navigation.target.getSnapshot()).toBeNull()
  navigation.open(target)
  expect(present).toHaveBeenCalledOnce()
  expect(changed).not.toHaveBeenCalled()
  expect(slots.entries('conversation.view').map((entry) => entry.options.id)).toEqual(['chat'])
  stop()
  await ctx.fiber.dispose()
})
