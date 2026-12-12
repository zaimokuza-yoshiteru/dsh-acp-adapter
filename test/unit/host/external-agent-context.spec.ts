import { MemorySessionDataService } from '@deepseek-ai/dsh-agent-loop-testkit'
import { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { applyChildComposition } from '@deepseek-ai/dsh-subagent'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import { NativeToolRegistry } from '@deepseek-ai/dsh-tool-registry-native'
import { apply as installControl } from '@deepseek-ai/dsh-tool-subagent-control'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import { describe, expect, it } from 'vitest'
import { installExternalAgentContext } from '../../../src/host/composition/external-agent-context.ts'

describe('ACP delegation context at Host request admission', () => {
  it.each([
    { provider: 'acp-test', teams: false },
    { provider: 'acp-test', teams: true },
    { provider: 'deepseek', teams: false },
    { provider: 'acp-unknown', teams: true },
  ])('retains native authorship and live member identity ($provider, Teams $teams)', async ({ provider, teams }) => {
    const ctx = new Context()
    await ctx.plugin(MemorySessionDataService)
    await ctx.plugin(SessionProjectionRegistry)
    await ctx.plugin(SystemPrompt, {})
    await ctx.plugin(ToolRuntime)
    ctx.tools.setRoot(new NativeToolRegistry())
    let name = 'first/reviewer'
    ctx.provide('subagents', { namesOf: () => ({ self: name, parent: 'first' }) } as never)
    ctx.provide('agentTeams', { isEnabled: () => teams } as never)
    installControl(ctx)
    applyChildComposition(ctx, undefined, {})
    let policy = 'before'
    ctx.systemPrompt.variable('provider', () => provider)
    ctx.systemPrompt.context({
      name: 'approval:policy',
      order: ctx.systemPrompt.getContextOrder('APPROVAL_POLICY'),
      text: () => policy,
    })
    installExternalAgentContext(ctx, (route) => route === 'acp-test')
    const agent = { id: 'member', ctx } as Agent
    const scope = { scope: agent, agent }
    try {
      const accepted = await ctx.systemPrompt.assemble(scope)
      name = 'first/proofreader'
      policy = 'after'
      const refreshed = ctx.systemPrompt.refreshContext(accepted, scope)
      expect(refreshed.contexts.find((entry) => entry.name === 'approval:policy')?.text).toBe('after')
      for (const [assembly, member] of [
        [accepted, 'first/reviewer'],
        [refreshed, name],
      ] as const) {
        const identity = assembly.contexts.find((entry) => entry.name === 'subagent:identity')!.text
        expect(identity).toContain('delegated by agent "first"')
        expect(identity).toContain(`Your name is "${member}"`)
        expect(identity.includes('send a self-contained result')).toBe(!teams)
        const body = assembly.contexts.map(({ text }) => text).join('\n')
        expect(body).toContain('Agent <name> sent a message:')
        expect(body).toContain('human user')
        if (provider === 'acp-test') {
          expect(body.match(/wait for the host decision/g)).toHaveLength(1)
          expect(body).not.toContain('operations that require approval are rejected automatically')
        } else {
          expect(body).toContain('operations that require approval are rejected automatically')
          expect(body).not.toContain('wait for the host decision')
        }
      }
      const restore = ctx.systemPrompt.suppressRuntimeContext()
      const suppressed = ctx.systemPrompt.refreshContext(accepted, scope)
      expect(suppressed.contexts.map(({ name }) => name)).toEqual(['subagent:identity'])
      restore()
      const nextRequest = ctx.systemPrompt.refreshContext(await ctx.systemPrompt.assemble(scope), scope)
      expect(nextRequest.contexts).toEqual(refreshed.contexts)
    } finally {
      await ctx.fiber.dispose()
    }
  })
})
