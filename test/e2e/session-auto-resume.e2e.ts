import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import type { AgentHandle } from '@deepseek-ai/dsh-agent'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import { required, requiredProjection } from './required.ts'
import { launchAdapterWorld, root } from './scaffold.ts'

it('admits the optional Host continuation without dispatching the interrupted ACP input twice', async () => {
  const host = await launchAdapterWorld({
    optionalBundles: ['session-auto-resume'],
    extraPatches: ['- id: session-auto-resume\n  config:\n    unsettledPolicy: resume\n'],
  })
  const bundle = '@deepseek-ai/dsh-session-auto-resume'
  const previous = 'E2E_STOP_ORIGINAL_OPERATION'
  const id = SessionId('auto-resume-acp')
  const log = join(host.workspaceCwd, 'agent.log')
  const prompts = () =>
    existsSync(log)
      ? readFileSync(log, 'utf8')
          .split('\n')
          .filter((row) => row.includes('regression prompt='))
      : []
  let owner: AgentHandle | undefined
  try {
    await host.ctx.settings.replace('dsh-acp-adapter', {
      agents: {
        codex: {
          name: 'Auto-resume fixture',
          command: process.execPath,
          args: [join(root, 'test/mock-agent/mock-agent.ts')],
          env: { HOME: host.workspaceCwd, MOCK_SCENARIO: 'regression', MOCK_PROFILE: 'codex', MOCK_LOG: log },
        },
      },
    })
    const selection = { provider: 'acp-codex', model: 'mock-model-a' }
    await vi.waitFor(() =>
      expect(host.ctx.llm.listProviders().some((item) => item.id === selection.provider)).toBe(true),
    )
    await host.ctx.agentDefaultModel.saveSelection(selection)
    const presets = host.ctx.agentPresets
    const preset = await presets.resolve(undefined)
    owner = await host.ctx.agents.create({
      sessionId: id,
      meta: { cwd: host.workspaceCwd, agentPreset: preset.id },
      agentOptions: selection,
      setup: async (scope) => {
        await presets.mount(scope, preset.id)
      },
    })
    owner.agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: previous }] }))
    await vi.waitFor(() => expect(prompts()).toHaveLength(1), { timeout: 20_000 })
    await owner.dispose()
    expect(owner.agent.session.snapshotEvents().findLast((event) => event.type === 'turn/end')).toMatchObject({
      data: { reason: { kind: 'aborted', reason: { kind: 'disposed' } } },
    })
    owner = undefined

    // Restart the shipped bundle on the marked, cold Session. Its own restore worker issues the followup.
    const manager = host.ctx.pluginManager
    expect(await manager.setBundleEnabled(bundle, false)).toMatchObject({ application: 'applied' })
    const transitions: string[] = []
    const stop = host.ctx.on('session/event', (session, event) => {
      if (session.id !== id) return
      if (
        event.type === 'agent/inbox/spliced' &&
        event.data.inserted.some((message) => String(message.source.kind) === 'session-auto-resume')
      )
        transitions.push('queued')
      if (event.type === 'request/header')
        transitions.push(requiredProjection(host, session, 'acpExecution')?.autoResume?.status ?? 'missing')
    })
    const settled = host.whenTurnSettled()
    void settled.catch(() => {})
    expect(await manager.setBundleEnabled(bundle, true)).toMatchObject({ application: 'applied' })
    expect(await settled).toBe(id)
    stop()
    const live = required(host.ctx.agents.get(id)).session
    const events = live.snapshotEvents()
    expect(transitions).toEqual(['queued', 'pending'])
    expect(requiredProjection(host, live, 'acpExecution')?.autoResume).toEqual({
      provider: selection.provider,
      status: 'delivered',
    })
    const resumed = events.slice(events.findLastIndex((event) => event.type === 'turn/start'))
    const messages = resumed.flatMap((event) => (event.type === 'user/message' ? [event.data] : []))
    const continuation = messages.find((message) => String(message.source.kind) === 'session-auto-resume')
    expect(continuation?.content).toContainEqual({
      type: 'text',
      text: expect.stringContaining('Harness was restarted'),
    })
    expect(prompts().filter((row) => row.includes(previous))).toHaveLength(1)
    expect({
      count: prompts().length,
      continuationDispatched: prompts().at(1)?.includes('Harness was restarted') ?? false,
      reason: resumed.find((event) => event.type === 'turn/end')?.data.reason,
    }).toMatchObject({ count: 2, continuationDispatched: true, reason: { kind: 'completed' } })
  } finally {
    await owner?.dispose()
    await host.close()
  }
})
