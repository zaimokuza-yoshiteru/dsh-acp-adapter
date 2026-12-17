import { SessionId } from '@deepseek-ai/dsh-session'
import { stepToolNames } from '@deepseek-ai/dsh-tool-testkit'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { expect, it } from 'vitest'
import { bridgeDefinitions } from '../../src/host/tools/bridge-catalog.ts'
import { launchAdapterWorld } from './scaffold.ts'

it('limits the ACP bridge to the selected preset across shipped computer-use defaults and opt-out', async () => {
  const provider =
    process.platform === 'darwin' ? 'cua-macos' : process.platform === 'win32' ? 'cua-windows' : undefined
  // Exercise real catalog assembly only. Do not invoke tools or request desktop permissions.
  const host = await launchAdapterWorld({
    computerUse: true,
    extraPatches: provider ? [JSON.stringify([{ id: provider, config: { helperPath: process.execPath } }])] : [],
  })
  try {
    const { ctx } = host
    const presets = ctx.agentPresets
    const initial = presets.defaultId
    const id = SessionId('acp-computer-use')
    const owner = await ctx.agents.create({
      sessionId: id,
      meta: { cwd: host.workspaceCwd, agentPreset: 'standard' },
      setup: async (scope) => {
        await presets.mount(scope, 'standard')
      },
    })
    try {
      const { agent } = owner
      async function catalog() {
        const toolStep = ToolStep.capture(ctx.tools, agent)
        const assembly = await ctx.systemPrompt.assemble({ scope: agent, agent, toolStep })
        const admission = {
          agent,
          toolStep,
          signal: new AbortController().signal,
          turn: 1,
          step: 1,
          isActive: () => true,
        }
        const bridge = bridgeDefinitions(ctx, id, assembly.tools, () => admission)
        const direct = [...(bridge?.definitions.keys() ?? [])]
        expect(direct.every((name) => assembly.tools.some((tool) => tool.name === name))).toBe(true)
        return { direct, reachable: stepToolNames(assembly) }
      }
      const standard = await catalog()
      expect(standard.direct.length).toBeGreaterThan(0)
      expect(standard.direct.includes('cua_run_code')).toBe(!!provider)
      expect(standard.direct).not.toContain('cua')
      await presets.select(agent, 'ptc')
      const ptc = await catalog()
      expect(ptc.direct).toEqual(['run_code'])
      expect(ptc.reachable.includes('cua')).toBe(!!provider)
      await presets.select(agent, 'chat')
      const chat = await catalog()
      // Search is conditional on a configured provider in this isolated profile.
      expect(chat.direct).toContain('web_fetch')
      expect(chat.direct.filter((name) => !['web_fetch', 'web_search'].includes(name))).toEqual([])
      expect(chat.reachable).not.toContain('cua')
      await presets.select(agent, 'standard')
      expect((await catalog()).direct).toEqual(standard.direct)
      if (provider) {
        await ctx.settings.update('ui-cua', { enabled: false })
        expect((await catalog()).direct).toEqual(standard.direct.filter((name) => name !== 'cua_run_code'))
        await presets.select(agent, 'ptc')
        expect((await catalog()).reachable).not.toContain('cua')
      }
      expect(presets.defaultId).toBe(initial)
    } finally {
      await owner.dispose()
    }
  } finally {
    await host.close()
  }
})
