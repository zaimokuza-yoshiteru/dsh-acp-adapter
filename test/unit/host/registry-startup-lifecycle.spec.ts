import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import { SESSION_FORMAT_VERSION, SessionId } from '@deepseek-ai/dsh-session'
import { JsonlSessionPersistence } from '@deepseek-ai/dsh-session-persistence-jsonl'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { installInstalledProfileRegistry } from '../../../src/host/composition/installed-profile-registry.ts'
import * as History from '../../../src/host/composition/repair-hidden-sessions.ts'
import * as Sidecar from '../../../src/persistence/sidecar.ts'
import { StoragePreference } from '../../../src/persistence/storage-preference.ts'

const contexts: Context[] = []
const homes: string[] = []
afterEach(async () => {
  await Promise.all(contexts.splice(0).map((ctx) => ctx.fiber.dispose()))
  vi.restoreAllMocks()
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true })
})

async function fixture(options: { installRemote?: boolean } = {}) {
  const ctx = new Context()
  contexts.push(ctx)
  const home = mkdtempSync(join(tmpdir(), 'acp-registry-startup-'))
  homes.push(home)
  ctx.provide('dshHomePath', (...parts: string[]) => join(home, ...parts))
  await ctx.use(MemorySessionDataService)
  await ctx.use(SessionProjectionRegistry)
  vi.spyOn(ctx.logger, 'error').mockImplementation(() => undefined)
  const sidecar = vi.spyOn(Sidecar, 'installAcpSidecar')
  const install = () =>
    ctx.use({
      name: 'registry-startup-fixture',
      inject: ['sessionProjections'],
      async apply(scope: Context) {
        await installInstalledProfileRegistry(
          scope,
          {
            agents: { get: () => ({}) },
            aiApproval: { get: () => false },
            devinReviewModel: { get: () => 'swe-2-high' },
          },
          options,
        )
      },
    })
  return { ctx, home, install, sidecar }
}

describe('ACP registry startup ownership', () => {
  it('disposes even when JSONL startup directory enumeration ignores cancellation', async () => {
    const { ctx, home, install, sidecar } = await fixture()
    const storage = new JsonlSessionPersistence(ctx, { root: home, compression: 'none' })
    ctx.provide('sessionProjectionCache', {} as never)
    ctx.provide('sessionController', {} as never)
    ctx.provide('workspaceRegistry', { archivedSessionIds: [] } as never)
    ctx.provide('sessions', { get: () => undefined } as never)
    const store = Sidecar.createAcpSidecar({ root: join(home, 'dsh-acp'), warn: vi.fn() })
    sidecar.mockReturnValueOnce(store)
    vi.spyOn(store, 'listBindings').mockResolvedValue([{ dshSessionId: 'older', binding: {} as never }])
    const entered = Promise.withResolvers<AbortSignal>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(storage, 'list').mockImplementationOnce(async (options) => {
      entered.resolve(options!.signal!)
      await release.promise
      throw new Error('late failure')
    })
    const stat = vi.spyOn(storage, 'stat')
    const mounted = install()
    await mounted
    const signal = await entered.promise
    try {
      await mounted.dispose()
      expect(signal.aborted).toBe(true)
    } finally {
      release.resolve()
    }
    await new Promise<void>((resolve) => setImmediate(resolve))
    expect(stat).not.toHaveBeenCalled()
  })

  it('keeps startup nonblocking and finishes releasing the history repair writer before remount', async () => {
    const { ctx, home, install, sidecar } = await fixture()
    const store = Sidecar.createAcpSidecar({ root: join(home, 'dsh-acp'), warn: vi.fn() })
    sidecar.mockReturnValueOnce(store)
    const dispose = vi.spyOn(store, 'dispose')
    const storage = new JsonlSessionPersistence(ctx, { root: home, compression: 'none' })
    ctx.provide('sessionProjectionCache', {} as never)
    ctx.provide('sessionController', {} as never)
    const id = SessionId('old-acp-history')
    const initial = await storage.create({
      id,
      version: SESSION_FORMAT_VERSION,
      createdAt: 1,
      cwd: home,
      isSeeded: false,
    })
    await initial.flush()
    await initial.close()

    const acquired = Promise.withResolvers<void>()
    const closing = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const repair = vi.spyOn(History, 'repairHiddenAcpSessions')
    repair
      .mockImplementationOnce(async (_ctx, _sidecar, signal) => {
        const handle = await storage.open(id, 'write')
        try {
          acquired.resolve()
          await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))
          closing.resolve()
          await release.promise
        } finally {
          await handle.close()
        }
      })
      .mockImplementationOnce(async () => {
        const handle = await storage.open(id, 'write')
        await handle.close()
      })

    const mounted = install()
    await mounted
    await acquired.promise
    let stopped = false
    const stop = mounted.dispose().then(() => {
      stopped = true
    })
    try {
      await closing.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(stopped).toBe(false)
      expect(dispose).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await stop
    }
    expect(dispose).toHaveBeenCalledTimes(1)
    const next = install()
    await next
    expect(repair).toHaveBeenCalledTimes(2)
    await expect(repair.mock.results[1]!.value).resolves.toBeUndefined()
    await next.dispose()
  })

  it('releases storage exactly once without starting history repair when unloaded during startup maintenance', async () => {
    const { ctx, home, install, sidecar } = await fixture({ installRemote: true })
    new JsonlSessionPersistence(ctx, { root: home, compression: 'none' })
    ctx.provide('sessionProjectionCache', {} as never)
    ctx.provide('sessionController', {} as never)
    const repair = vi.spyOn(History, 'repairHiddenAcpSessions').mockResolvedValue(undefined)
    const store = Sidecar.createAcpSidecar({ root: join(home, 'dsh-acp'), warn: vi.fn() })
    sidecar.mockReturnValueOnce(store)
    const dispose = vi.spyOn(store, 'dispose')
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    vi.spyOn(StoragePreference.prototype, 'runScheduled').mockImplementationOnce(() => {
      entered.resolve()
      return release.promise
    })
    const loading = install()
    await entered.promise
    try {
      const closing = loading.dispose()
      release.resolve()
      await closing
      expect(repair).not.toHaveBeenCalled()
      expect(dispose).toHaveBeenCalledTimes(1)
    } finally {
      release.resolve()
      await loading.dispose()
    }
  })

  it('does not acquire Sidecar when session facts projection registration fails', async () => {
    const { ctx, install, sidecar } = await fixture()
    await ctx.sessionProjections.register({
      key: 'acpPlanDock',
      stateVersion: 99,
      stateSchema: z.null(),
      init: () => null,
      apply: (state) => state,
      wire: { viewSchema: z.null(), view: (state) => state, summary: false },
    })
    const loading = install()
    await expect(loading.then()).rejects.toThrow('already registered at stateVersion 99')
    expect(sidecar).not.toHaveBeenCalled()
    await loading.dispose()
  })

  it('does not acquire Sidecar after disposal during session facts projection readiness', async () => {
    const { install, sidecar } = await fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const register = SessionProjectionRegistry.prototype.register
    vi.spyOn(SessionProjectionRegistry.prototype, 'register').mockImplementation(
      new Proxy(register, {
        async apply(target, receiver, args) {
          const handle = await Reflect.apply(target, receiver, args)
          if (args[0].key === 'acpPlanDock') {
            entered.resolve()
            await release.promise
          }
          return handle
        },
      }),
    )
    const loading = install()
    await entered.promise
    try {
      expect(sidecar).not.toHaveBeenCalled()
      const closing = loading.dispose()
      release.resolve()
      await closing
      expect(sidecar).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await loading.dispose()
    }
  })
})
