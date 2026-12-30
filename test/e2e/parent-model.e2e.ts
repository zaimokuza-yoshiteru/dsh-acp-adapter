import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { expect, it } from 'vitest'
import { ACP_CURRENT_CONFIG_MODEL_ID, acpDeclaredModelRoute } from '../../src/contract/model-selection.ts'
import { callResult, launchOptionalToolWorld } from './optional-tool-world.ts'
import { waitForTeamSettlement } from './team-settlement.ts'
import type { ObservedEvent } from './types.ts'

it('keeps ACP model identities across live changes to the parent route grant', async () => {
  // The Agent advertises a real model whose id collides with the adapter's current-config route.
  const provider = 'acp-devin'
  const parentRoute = { provider, model: acpDeclaredModelRoute(ACP_CURRENT_CONFIG_MODEL_ID) }
  const fixed = { provider, model: 'mock-model-a' }
  const manual = { provider, model: 'mock-model-c' }
  const world = await launchOptionalToolWorld([], {
    sessionMode: 'ptc',
    env: {
      MOCK_MODEL_OPTIONS: JSON.stringify([
        { value: fixed.model, name: 'Fixed' },
        { value: ACP_CURRENT_CONFIG_MODEL_ID, name: 'Parent' },
        { value: manual.model, name: 'Manual' },
      ]),
    },
  })
  const { ctx } = world
  try {
    await ctx.agentDefaultModel.saveSelection(parentRoute)
    const parent = await world.create()
    const events: ObservedEvent[] = []
    ctx.on('session/event', (session, event) => events.push({ sessionId: session.id, ...event }))
    const run = async (label: string, code: string) => {
      const records = await world.run(parent, {
        label,
        calls: [{ name: 'run_code', arguments: { code, description: 'Check the delegated model' }, directMcp: true }],
      })
      return callResult(records, 'run_code')
    }
    const save = async (label: string, allowParentModel?: boolean) => {
      await ctx.settings.replace('subagent-model-selection-settings', {
        enabled: true,
        defaultModel: fixed,
        ...(allowParentModel === undefined ? { allowedModels: [manual] } : { allowedModels: [], allowParentModel }),
      })
      const result = await run(label, 'inspect(await tools.list_subagent_models({provider:"acp-devin"}))')
      expect(result.isError).toBe(false)
      return result.text
        .trim()
        .split('\n')
        .map((line) => line.split(' — ')[0])
        .sort()
    }
    const delegate = async (name: string, inherit: boolean, expected?: string) => {
      const after = events.length
      const input = {
        name,
        description: 'Check the report',
        prompt: 'Read report ' + name,
        ...(inherit && parentRoute),
      }
      const result = await run(name, 'inspect(await tools.subagent(' + JSON.stringify(input) + '))')
      const children = events
        .slice(after)
        .filter((event) => event.sessionId === parent.id && event.type === 'subagent/catalog')
      if (expected === undefined) {
        expect(result.isError).toBe(true)
        expect(result.text).toContain(parentRoute.model)
        expect(children).toHaveLength(0)
        return
      }
      expect(result.isError).toBe(false)
      expect(children).toHaveLength(1)
      const child = children[0]
      if (child?.type !== 'subagent/catalog' || child.data.version !== 3) throw new Error('Missing delegation receipt')
      await waitForTeamSettlement(events, { parentId: parent.id, childId: child.data.childId, after })
      const log = readFileSync(join(world.workspaceCwd, 'optional-agent.log'), 'utf8')
      const received = log
        .split('\n')
        .filter((line) => line.includes('regression prompt=') && line.includes(input.prompt))
      expect(received).toHaveLength(1)
      expect(received[0]).toContain(' model=' + expected + ' ')
    }
    expect(await save('legacy')).toEqual([provider + '/' + manual.model])
    expect(await save('locked', false)).toEqual([provider + '/' + fixed.model])
    await delegate('fixed', false, fixed.model)
    expect(await save('granted', true)).toEqual([provider + '/' + parentRoute.model, provider + '/' + fixed.model])
    await delegate('explicit', true, ACP_CURRENT_CONFIG_MODEL_ID)
    expect(await save('revoked', false)).toEqual([provider + '/' + fixed.model])
    await delegate('denied', true)
    expect(parent.model.current()).toMatchObject(parentRoute)
  } finally {
    await world.close()
  }
})
