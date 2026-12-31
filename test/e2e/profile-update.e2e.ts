import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { required } from './required.ts'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { expect, it, vi } from 'vitest'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

class OccupiedRoute extends LlmAdapter {
  providerInfo(id: string) {
    return { id, name: 'Other plugin' }
  }
  async listModels() {
    return []
  }
  async *stream(): ReturnType<LlmAdapter['stream']> {
    throw new Error('The occupied route must never execute')
  }
}

it('keeps working ACP routes after a refused profile update and supports repair and removal', async () => {
  const host = await launchAdapterWorld()
  try {
    const config = {
      name: 'Original Devin',
      command: process.execPath,
      args: [join(root, 'test/mock-agent/mock-agent.ts')],
      env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'devin' },
    }
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: { devin: config } })
    const provider = () => host.ctx.llm.listProviders().find((item) => item.id === 'acp-devin')
    await vi.waitFor(() => expect(provider()?.name).toBe(`${config.name} · ACP`))
    // ConfigEditor and Loader use Standard Schema validation, not the callable
    // schema entry point. Invalid updates must leave the accepted profile live.
    await expect(
      host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          devin: config,
          duplicate: { ...config, runtime: 'devin' },
        },
      }),
    ).rejects.toThrow()
    await expect(
      host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          devin: { ...config, command: 'devin acp' },
        },
      }),
    ).rejects.toThrow()
    expect(provider()?.name).toBe(`${config.name} · ACP`)
    await host.ctx.agentDefaultModel.saveSelection({ provider: 'acp-devin', model: 'mock-model-a' })
    const { sessionId } = await host.ctx.sessionController.create({ cwd: host.workspaceCwd })
    const session = required(host.ctx.sessions.get(sessionId))
    const prompt = async () => {
      const turns = session.snapshotEvents().filter((event) => event.type === 'turn/end').length
      await host.ctx.sessionController.prompt(
        {
          requestId: randomUUID() as SessionRequestId,
          sessionId,
          mode: 'queue',
          content: [{ type: 'text', text: 'E2E_MESSAGE' }],
        },
        new AbortController().signal,
      )
      await vi.waitFor(
        () =>
          expect(session.snapshotEvents().filter((event) => event.type === 'turn/end').length).toBeGreaterThan(turns),
        { timeout: 20_000 },
      )
      expect(required(session.snapshotEvents().findLast((event) => event.type === 'turn/end')).data.reason.kind).toBe(
        'completed',
      )
    }
    await prompt()
    const occupied = new OccupiedRoute()
    const release = host.ctx.llm.registerAdapter(['acp-collision'], occupied)
    try {
      await host.ctx.settings.replace('dsh-acp-adapter', {
        agents: {
          devin: { ...config, name: 'Uncommitted name' },
          collision: { ...config, name: 'Conflicting profile' },
        },
      })
      expect(provider()?.name).toBe(`${config.name} · ACP`)
      expect(host.ctx.llm.listProviders().find((item) => item.id === 'acp-collision')?.name).toBe('Other plugin')
      await prompt()
    } finally {
      release()
    }
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: { devin: { ...config, name: 'Repaired Devin' } } })
    await vi.waitFor(() => expect(provider()?.name).toBe('Repaired Devin · ACP'))
    await prompt()
    await host.ctx.settings.replace('dsh-acp-adapter', { agents: {} })
    await vi.waitFor(() => expect(provider()).toBeUndefined())
    expect((await host.ctx.modelController.catalog()).routableProviders).not.toContain('acp-devin')
  } finally {
    await host.close()
  }
})

it.each(['first', 'last'])(
  'withdraws stale launchers and restores the exact previous settings with a conflicting provider registered %s',
  async (order) => {
    const host = await launchAdapterWorld()
    try {
      const { ctx } = host
      const service = ctx.get('dshAcp') as AcpRemoteService
      const model = 'mock-model-a'
      const config = {
        name: 'Work',
        command: process.execPath,
        args: [join(root, 'test/mock-agent/mock-agent.ts')],
        env: {
          HOME: host.workspaceCwd,
          CODEX_HOME: join(host.workspaceCwd, 'old'),
          MOCK_MODEL_THOUGHT_LEVELS: JSON.stringify({ [model]: ['low', 'high'] }),
        },
      }
      const original = {
        work: config,
        stable: { ...config, name: 'Stable', defaultReasoningEffort: 'low' },
        removed: { ...config, name: 'Removed' },
      }
      await ctx.settings.replace('dsh-acp-adapter', { agents: original })
      const routes = () => service.ownedProviderRoutes()
      const initial = required((await routes()).generations)
      expect(initial['acp-work']).toEqual(expect.any(String))
      expect(initial['acp-removed']).toEqual(expect.any(String))
      const effort = async () => (await ctx.llm.resolveModelInfo('acp-stable', model)).reasoning?.defaultEffort
      expect(await effort()).toBe('low')
      const release = ctx.llm.registerAdapter(['acp-collision'], new OccupiedRoute())
      try {
        // The host may have seen the replacement before it encounters the collision.
        await ctx.settings.replace('dsh-acp-adapter', {
          agents: {
            ...(order === 'first' && { collision: config }),
            stable: { ...original.stable, defaultReasoningEffort: 'high' },
            work: { ...config, env: { ...config.env, CODEX_HOME: join(host.workspaceCwd, 'new') } },
            ...(order === 'last' && { collision: config }),
          },
        })
        expect((await routes()).generations).toEqual({ 'acp-stable': initial['acp-stable'] })
        expect(await effort()).toBe('high')
        await service.health({ agentId: 'work', recheck: true })
        for (const provider of ['acp-work', 'acp-removed']) {
          await expect(ctx.llm.prepareCall({ provider, model })).rejects.toMatchObject({ code: 'NO_ADAPTER' })
        }
        await ctx.settings.replace('dsh-acp-adapter', { agents: original })
        const repaired = required((await routes()).generations)
        expect(repaired['acp-stable']).toBe(initial['acp-stable'])
        expect(await effort()).toBe('low')
        for (const provider of ['acp-work', 'acp-removed']) {
          expect(repaired[provider]).toEqual(expect.any(String))
          expect(repaired[provider]).not.toBe(initial[provider])
          await expect(ctx.llm.prepareCall({ provider, model })).resolves.toMatchObject({ config: { provider, model } })
        }
      } finally {
        release()
      }
    } finally {
      await host.close()
    }
  },
)
