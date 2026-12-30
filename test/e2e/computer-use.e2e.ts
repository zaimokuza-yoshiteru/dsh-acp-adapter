import type { Context } from '@deepseek-ai/cordis'
import { SessionId } from '@deepseek-ai/dsh-session'
import { stepToolNames } from '@deepseek-ai/dsh-tool-testkit'
import { ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { expect, it, vi } from 'vitest'
import { prepareWindowsCua } from '../../scripts/windows-capture.ts'
import { bridgeDefinitions } from '../../src/host/tools/bridge-catalog.ts'
import { launchAdapterWorld } from './scaffold.ts'

it('limits Computer use to the selected preset and respects legacy presets and host opt-out', async () => {
  // Keep the real settings and tool-cua preset plugins. No native provider or desktop access on any OS.
  const host = await launchAdapterWorld({
    sessionMode: 'ptc',
    computerUse: true,
    extraPatches: [
      JSON.stringify([
        { id: 'cua-runtime', disabled: true },
        { id: 'ui-cua', disabled: false, config: { enabled: true } },
      ]),
    ],
  })
  try {
    const { ctx } = host
    const execute = vi.fn(async () => {
      throw new Error('Catalog assembly must not invoke any computer action')
    })
    expect(ctx.get('cuaTools', false)).toBeUndefined()
    let rawOnly = false
    ctx.inject(['cuaEnabled'], (scope) => {
      scope.provide('cuaTools', {
        mount(owner: Context, name: 'cua' | 'cua_run_code') {
          owner.effect(() =>
            owner.tools.register({
              name: rawOnly ? 'cua' : name,
              description: 'Computer use catalog fixture',
              parameters: { type: 'object', properties: {} },
              output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
              execute,
            }),
          )
        },
      })
    })
    const presets = ctx.agentPresets
    expect(presets.defaultId).toBe('ptc')
    const legacy = 'legacy-ptc'
    const disposePreset = await presets.register({
      id: legacy,
      plugins: [{ name: '@deepseek-ai/dsh-tool-registry-ptc' }, { name: '@deepseek-ai/dsh-tool-fs' }],
    })
    const id = SessionId('acp-computer-use')
    const owner = await ctx.agents.create({
      sessionId: id,
      meta: { cwd: host.workspaceCwd, agentPreset: presets.defaultId },
      setup: async (scope) => {
        await presets.mount(scope, presets.defaultId)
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
      const ptc = await catalog()
      expect(ptc.direct).toEqual(['run_code'])
      expect(ptc.reachable).toContain('cua')
      expect(ptc.reachable).not.toContain('cua_run_code')
      await presets.select(agent, legacy)
      const custom = await catalog()
      expect(custom.direct).toEqual(['run_code'])
      expect(custom.reachable).toContain('read')
      expect(custom.reachable).not.toContain('cua')
      expect(custom.reachable).not.toContain('cua_run_code')
      await presets.select(agent, 'standard')
      const standard = await catalog()
      expect(standard.direct).toContain('cua_run_code')
      expect(standard.direct).not.toContain('cua')
      await presets.select(agent, 'chat')
      const chat = await catalog()
      // Search is conditional on a configured provider in this isolated profile.
      expect(chat.direct).toContain('web_fetch')
      expect(chat.direct.filter((name) => !['web_fetch', 'web_search'].includes(name))).toEqual([])
      expect(chat.reachable).not.toContain('cua')
      await presets.select(agent, 'standard')
      // Search availability can change while the Host discovers providers.
      // Account for that one optional tool when comparing separate captures.
      const stable = (names: string[]) => names.filter((name) => name !== 'web_search')
      const restored = await catalog()
      expect(stable(restored.direct)).toEqual(stable(standard.direct))
      await ctx.settings.update('ui-cua', { enabled: false })
      const disabled = await catalog()
      expect(stable(disabled.direct)).toEqual(stable(restored.direct).filter((name) => name !== 'cua_run_code'))
      expect(disabled.reachable).not.toContain('cua_run_code')
      await presets.select(agent, 'ptc')
      expect((await catalog()).reachable).not.toContain('cua')
      // Simulate the raw-only Windows fixture without launching a desktop driver.
      rawOnly = true
      await ctx.settings.update('ui-cua', { enabled: true })
      await prepareWindowsCua(ctx, agent)
      expect((await catalog()).direct).toContain('cua')
      expect(presets.defaultId).toBe('ptc')
      expect(execute).not.toHaveBeenCalled()
    } finally {
      await owner.dispose()
      await disposePreset()
    }
  } finally {
    await host.close()
  }
})
