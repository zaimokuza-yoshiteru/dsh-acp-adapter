import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller/types'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SUBAGENT_DESCRIPTOR_VERSION } from '@deepseek-ai/dsh-subagent'
import { expect, it } from 'vitest'
import { ACP_AGENT_MANAGED_MODEL_ID } from '../../src/contract/model-selection.ts'
import { required } from './required.ts'
import { launchAdapterWorld, root, type AdapterWorld } from './scaffold.ts'

const provider = 'acp-default-fixture'
const managed = { provider, model: ACP_AGENT_MANAGED_MODEL_ID }

async function registerProfile(host: AdapterWorld, preset = 'standard') {
  await host.ctx.settings.replace('dsh-acp-adapter', {
    ...(preset === 'acp-adapter' && { legacyAcpPreset: true }),
    agents: {
      'default-fixture': {
        name: 'Default fixture',
        command: process.execPath,
        args: [join(root, 'test/mock-agent/mock-agent.ts')],
        env: { HOME: host.workspaceCwd, MOCK_AGENT_NAME: 'OpenCode', MOCK_SCENARIO: 'regression' },
      },
    },
  })
  await expect.poll(() => host.ctx.llm.listProviders().some((item) => item.id === provider)).toBe(true)
  if (preset === 'acp-adapter')
    await expect.poll(async () => (await host.ctx.agentPresets.list()).map(({ id }) => id)).toContain(preset)
}

it.each(['standard', 'acp-adapter'])(
  'resolves an inherited legacy default in %s and in a native child',
  async (preset) => {
    const host = await launchAdapterWorld()
    try {
      await registerProfile(host, preset)
      await host.ctx.agentDefaultModel.saveSelection(managed)
      const { sessionId } = await host.ctx.sessionController.create({
        cwd: host.workspaceCwd,
        agentPreset: preset,
      })
      const parent = required(host.ctx.agents.get(sessionId))
      expect(host.ctx.agentPresets.presetForSession(parent.session)).toBe(preset)
      const firstChoice = host.ctx.sessionProjections.snapshot(parent.session, ['modelSelection']).values.modelSelection
      const settled = host.whenTurnSettled()
      await host.ctx.sessionController.prompt(
        {
          sessionId,
          requestId: randomUUID() as SessionRequestId,
          mode: 'queue',
          content: [{ type: 'text', text: 'E2E_MESSAGE' }],
        },
        new AbortController().signal,
      )
      expect(await settled).toBe(sessionId)
      const reason = parent.session.snapshotEvents().findLast((event) => event.type === 'turn/end')?.data.reason
      expect(reason?.kind, JSON.stringify({ reason, firstChoice, option: parent.options.model })).toBe('completed')
      expect(parent.session.requestHeader()?.config.model).toBe('mock-model-a')
      const child = await host.ctx.subagents.startActivation({
        provider: 'spawn',
        name: 'managed-default-child',
        label: 'Default model child',
        parent,
        delivery: 'caller',
        agentOptions: managed,
        prompt: [{ type: 'text', text: 'E2E_MESSAGE' }],
        signal: new AbortController().signal,
      })
      const result = await child.result
      expect(result.stopReason).toBe('completed')
      expect(JSON.stringify(result.output)).toContain('mock-model-a')
      expect(host.ctx.agentDefaultModel.currentSelection()).toMatchObject(managed)
    } finally {
      await host.close()
    }
  },
)

it('migrates only the original child choice on cold resume, preserving explicit legacy choices', async () => {
  const host = await launchAdapterWorld()
  try {
    const { sessionId: parentSession } = await host.ctx.sessionController.create({ cwd: host.workspaceCwd })
    const cases = [
      { name: 'initial', picks: [managed], expected: 'mock-model-a' },
      { name: 'reselected', picks: [managed, { provider, model: 'mock-model-b' }, managed], expected: managed.model },
      { name: 'ordinary', picks: [managed], expected: managed.model },
    ]
    const saved = []
    // Capture actual session files before the ACP profile is available.
    for (const row of cases) {
      const sessionId = SessionId(randomUUID())
      const original = await host.ctx.agents.create({
        sessionId,
        meta: { cwd: host.workspaceCwd, ...(row.name === 'ordinary' ? {} : { origin: 'subagent', parentSession }) },
        agentOptions: managed,
        setup: (_scope, agent) => {
          if (row.name !== 'ordinary')
            agent.session.append('subagent/descriptor', {
              version: SUBAGENT_DESCRIPTOR_VERSION,
              provider: 'spawn',
              mode: 'continuable',
              label: row.name,
            })
          for (const pick of row.picks) agent.model.select(pick)
        },
      })
      await original.dispose()
      saved.push({ ...row, sessionId })
    }
    await registerProfile(host)
    for (const { sessionId, expected, name, picks } of saved) {
      const restored = await host.ctx.agents.resume({ resumeSessionId: sessionId, agentOptions: managed })
      try {
        expect(restored.agent.model.current()?.model, name).toBe(expected)
      } finally {
        await restored.dispose()
      }
      await using stored = await host.ctx.sessionPersistence.open(sessionId, 'read')
      const choices = (await stored.read()).events.filter((event) => event.type === 'model/selection')
      expect(
        choices.map((event) => event.data.model),
        name,
      ).toEqual([...picks.map((pick) => pick.model), ...(name === 'initial' ? [expected] : [])])
    }
  } finally {
    await host.close()
  }
})
