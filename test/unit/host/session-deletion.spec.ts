import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { SessionId } from '@deepseek-ai/dsh-session'
import { mkdtempDisposableSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, it, expect, vi } from 'vitest'
import { installSessionDeletion } from '../../../src/host/composition/session-deletion.ts'
import { installAcpSessionRuntimeCleanup } from '../../../src/host/composition/installed-profile-registry.ts'

const contexts: Context[] = []
function context() {
  const ctx = new Context()
  contexts.push(ctx)
  return ctx
}
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()))
})

const a = SessionId('a')
const b = SessionId('b')

it('drains the exact stopped owner once during a racing unload, without purging archived or unconfirmed sessions', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'acp-stop-'))
  const ctx = context()
  const purgeDeletedSessions = vi.fn()
  const deletion = installSessionDeletion(ctx, { root: dir.path, purgeDeletedSessions, isSessionDeleted: () => false })
  using reader = deletion.observe(a)
  using survivingReader = deletion.observe(b)
  const drain = Promise.withResolvers<void>()
  const stop = vi.fn(() => drain.promise)
  const close = installAcpSessionRuntimeCleanup(ctx, stop)
  const owners = [a, b].map((id) => ({ ctx: context(), id, session: { id } }))
  for (const agent of owners) await ctx.serial('agent/created', { agent: agent as unknown as Agent, source: 'startup' })
  const stopping = ctx.parallel('workspace/session-stop', { sessionIds: [a] })
  await new Promise((resolve) => setImmediate(resolve))
  expect(stop.mock.calls).toEqual([[{ id: a, identity: owners[0]!.session }]])
  expect(purgeDeletedSessions).not.toHaveBeenCalled()
  expect(reader.signal.aborted).toBe(false)
  const releasing = owners[0]!.ctx.fiber.dispose()
  drain.resolve()
  await Promise.all([stopping, releasing])
  expect(stop).toHaveBeenCalledTimes(1)
  await ctx.parallel('workspace/session-deleted', { sessionIds: [a, SessionId('other/plugin:child')] })
  expect(purgeDeletedSessions).toHaveBeenCalledExactlyOnceWith([a])
  expect(reader.signal.aborted).toBe(true)
  expect(survivingReader.signal.aborted).toBe(false)
  await close()
  expect(stop).toHaveBeenCalledTimes(2)
  await ctx.fiber.dispose()
  expect(survivingReader.signal.aborted).toBe(true)
})

it('replays a failed cleanup on restart even if the original plugin was unloaded before its next retry', async () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), 'acp-retry-'))
  const root = dir.path
  const ctx = context()
  const deleted = new Set<string>()
  let locked = true
  const storage = {
    root,
    purgeDeletedSessions: vi.fn((ids: readonly SessionId[]) => {
      for (const id of ids) deleted.add(id)
      if (locked) throw new Error('busy')
    }),
    isSessionDeleted: (id: string) => deleted.has(id),
  }
  const gate = installSessionDeletion(ctx, storage)
  using existing = gate.observe(a)
  await ctx.parallel('workspace/session-deleted', { sessionIds: [a, b] })
  using late = gate.observe(b)
  expect([existing, late].every((r) => r.signal.aborted)).toBe(true)
  await ctx.fiber.dispose()
  expect(readdirSync(join(root, 'pending-deletions'))).toHaveLength(1)
  deleted.clear()
  locked = false
  const reopened = installSessionDeletion(context(), storage)
  expect(reopened.isDeleted(b)).toBe(true)
  expect(storage.purgeDeletedSessions).toHaveBeenLastCalledWith([a, b])
  expect(readdirSync(join(root, 'pending-deletions'))).toHaveLength(0)
})
