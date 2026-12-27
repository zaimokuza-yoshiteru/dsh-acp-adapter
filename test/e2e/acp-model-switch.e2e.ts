import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import type { SessionRequestId } from '@deepseek-ai/dsh-api-session-controller'
import { expect, it, vi } from 'vitest'
import type { AcpRemoteService } from '../../src/remote/service.ts'
import { ACP_AGENT_MANAGED_MODEL_ID } from '../../src/contract/model-selection.ts'
import { required, requiredProjection } from './required.ts'
import { launchAdapterWorld, root } from './scaffold.ts'
import { launchBrowser, newEnglishPage, type TestBrowser } from './browser.ts'

type WireEvent = {
  method: string
  session: string
  pid: number
  model?: string
  target?: string
  selectorId?: string
  applied?: string
  markers?: string[]
  images?: string[]
  history?: string[]
}
type Host = Awaited<ReturnType<typeof launchAdapterWorld>>
const provider = 'acp-switch-fixture'
const legacyModelLabel = 'Engineering org/EnterpriseSoftwareReasoningModelExtendedContextPreviewBuild'
async function openFixture(host: Host, preset: string, managed: boolean, env: Record<string, string> = {}) {
  const directory = join(host.workspaceCwd, 'agent-store')
  mkdirSync(directory)
  const fault = (value: string) => writeFileSync(join(directory, 'fault'), value)
  const trace = (): WireEvent[] =>
    readFileSync(join(directory, 'trace'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line))
  fault('none')
  await host.ctx.settings.replace('dsh-acp-adapter', {
    agents: {
      'switch-fixture': {
        name: 'Switch fixture',
        command: process.execPath,
        args: [join(root, 'test/mock-agent/model-switch-agent.ts')],
        env: {
          HOME: host.workspaceCwd,
          MOCK_SWITCH_DIRECTORY: directory,
          ...(managed ? { MOCK_SWITCH_AGENT_NAME: 'OpenCode', MOCK_SWITCH_LABEL: legacyModelLabel } : {}),
          ...env,
        },
      },
    },
  })
  await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === provider)).toBe(true))
  await host.ctx.agentDefaultModel.saveSelection({ provider, model: managed ? ACP_AGENT_MANAGED_MODEL_ID : 'a' })
  const { sessionId } = await host.ctx.sessionController.create({ cwd: host.workspaceCwd, agentPreset: preset })
  const session = host.ctx.sessions.get(sessionId)!
  const agent = host.ctx.agents.get(sessionId)!
  // Legacy conversations persisted this selection before the synthetic catalog row was retired.
  if (managed) agent.model.select({ provider, model: ACP_AGENT_MANAGED_MODEL_ID })
  return { directory, trace, fault, agent, session, sessionId }
}

async function start(
  host: Host,
  preset: string,
  managed = false,
  steering = false,
  namedPeer?: { name: string; firstModel: 'a' | 'b' },
) {
  const { directory, trace, fault, agent, session, sessionId } = await openFixture(host, preset, managed, {
    ...(steering ? { MOCK_SWITCH_STEERING: 'yes' } : {}),
    ...(namedPeer ? { MOCK_SWITCH_AGENT_NAME: namedPeer.name } : {}),
  })
  const choose = (model: string) => host.ctx.sessionController.selectModel({ sessionId, provider, model })
  const submit = async (marker: string) => {
    const previous = session.snapshotEvents().filter((e) => e.type === 'turn/end').length
    await host.ctx.sessionController.prompt(
      {
        sessionId,
        requestId: randomUUID() as SessionRequestId,
        mode: 'queue',
        content: [{ type: 'text', text: 'SWITCH_TEST_' + marker }],
      },
      new AbortController().signal,
    )
    await vi.waitFor(
      () => expect(session.snapshotEvents().filter((e) => e.type === 'turn/end').length).toBeGreaterThan(previous),
      { timeout: 20000 },
    )
    return session.snapshotEvents().findLast((e) => e.type === 'turn/end')!.data.reason
  }
  if (namedPeer) await choose(namedPeer.firstModel)
  expect((await submit('FIRST')).kind).toBe('completed')
  const first = trace().find((entry) => entry.method === 'session/prompt')!
  expect(first).toMatchObject({ model: namedPeer?.firstModel ?? 'a', markers: ['SWITCH_TEST_FIRST'], history: [] })
  const events = () => trace().filter((entry) => entry.session === first.session)
  const prompts = () => trace().filter((entry) => entry.method === 'session/prompt')
  const header = () => session.requestHeader()?.config.model
  const retry = async (model: string) => {
    fault('none')
    if (agent.model.current()?.model !== model) await choose(model)
    expect((await submit('RETRY')).kind).toBe('completed')
    expect(header()).toBe(model)
    expect(prompts()).toHaveLength(2)
    expect(prompts()[1]).toMatchObject({
      session: first.session,
      model,
      markers: ['SWITCH_TEST_RETRY'],
      history: ['SWITCH_TEST_FIRST'],
    })
  }
  if (!managed && !namedPeer) await choose('b')
  return { directory, agent, choose, events, prompts, header, fault, submit, retry }
}

async function startNamedSwitch(host: Host, preset = 'standard') {
  const run = await start(host, preset, false, false, { name: 'OpenCode', firstModel: 'a' })
  await run.choose('b')
  return run
}

async function restartAdapter(host: Host) {
  const manager = host.ctx.pluginManager
  const plugin = required((await manager.listPlugins()).find((p) => p.moduleName === '@zaimokuza/dsh-acp-adapter'))
  expect(await manager.setPluginEnabled(plugin.entryId, false)).toMatchObject({ application: 'applied' })
  expect(await manager.setPluginEnabled(plugin.entryId, true)).toMatchObject({ application: 'applied' })
  await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === provider)).toBe(true))
  return host.ctx.get('dshAcp') as AcpRemoteService
}

it('keeps the first unsent image available to retry on a model that supports it', async () => {
  const host = await launchAdapterWorld({ adapterDirectory: process.env.DSH_E2E_ADAPTER_DIRECTORY ?? root })
  try {
    const { session, sessionId, trace } = await openFixture(host, 'standard', true, {
      OPENCODE_CONFIG_CONTENT: JSON.stringify({
        provider: {
          fixture: {
            models: {
              text: { modalities: { input: ['text'] } },
              vision: { modalities: { input: ['text', 'image'] } },
            },
          },
        },
      }),
    })
    const controls = host.ctx.get('dshAcp') as AcpRemoteService
    const png =
      'iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAACXBIWXMAAAPoAAAD6AG1e1JrAAAAEklEQVQImWMImHYnYNodBggFAC8WBwlf8b0ZAAAAAElFTkSuQmCC'
    const first = host.whenTurnSettled()
    await host.ctx.sessionController.prompt(
      {
        sessionId,
        requestId: randomUUID() as SessionRequestId,
        mode: 'queue',
        content: [
          { type: 'text', text: 'SWITCH_TEST_IMAGE' },
          { type: 'image', mediaType: 'image/png', data: png },
        ],
      },
      new AbortController().signal,
    )
    expect(await first).toBe(sessionId)
    expect(
      JSON.stringify(session.snapshotEvents().findLast((event) => event.type === 'turn/end')?.data.reason),
    ).toContain('MODEL_DOES_NOT_SUPPORT_IMAGES')
    expect(trace().filter((event) => event.method === 'session/prompt')).toHaveLength(0)
    const snapshot = await controls.agentSessionSnapshot(sessionId)
    expect(snapshot).toMatchObject({
      freshness: 'live',
      managedModel: { optionId: 'model', confirmed: 'fixture/text' },
    })
    const failure = requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch
    expect(failure).toBeDefined()
    expect(failure?.modelConfirmation).toBeUndefined()
    const switchResult = await controls.setAgentSessionOption(sessionId, {
      kind: 'config',
      id: 'model',
      value: 'fixture/vision',
    })
    expect(switchResult.managedModel?.confirmed).toBe('fixture/vision')
    const selection = trace().findLast(
      (event) => event.method === 'session/set_config_option' && event.target === 'fixture/vision',
    )
    expect(selection).toBeDefined()
    const retry = host.whenTurnSettled()
    await controls.retryModelSwitchInput(sessionId, failure!.failureSeq, new AbortController().signal)
    expect(await retry).toBe(sessionId)
    expect(trace().filter((event) => event.method === 'session/prompt')).toMatchObject([
      {
        session: selection!.session,
        model: 'fixture/vision',
        markers: ['SWITCH_TEST_IMAGE'],
        images: [expect.any(String)],
      },
    ])
    expect(
      session.snapshotEvents().filter((event) => event.type === 'user/message' && event.data.source.kind === 'user'),
    ).toHaveLength(1)
    await expect(
      controls.retryModelSwitchInput(sessionId, failure!.failureSeq, new AbortController().signal),
    ).rejects.toThrow()
  } finally {
    await host.close()
  }
})

it.each(['standard', 'cordis', 'ptc', 'minimal'])(
  'preserves the independent-session boundary for %s',
  async (preset) => {
    const host = await launchAdapterWorld()
    try {
      const run = await start(host, preset)
      expect(host.ctx.agentPresets.serviceFor(run.agent, 'compaction')).toBeDefined()
      const result = await run.submit('SECOND')
      expect(result.kind).toBe('error')
      expect(JSON.stringify(result)).toContain('ACP_MODEL_SWITCH_UNAVAILABLE')
      expect(run.header()).toBe('a')
      expect(run.events().filter((e) => e.target === 'b')).toEqual([])
      expect(run.prompts()).toHaveLength(1)
    } finally {
      await host.close()
    }
  },
)

it('does not send the first message on the Agent default if the chosen named model is refused', async () => {
  const host = await launchAdapterWorld()
  try {
    const { fault, sessionId, session, trace } = await openFixture(host, 'standard', false, {
      MOCK_SWITCH_AGENT_NAME: 'OpenCode',
    })
    await host.ctx.sessionController.selectModel({ sessionId, provider, model: 'b' })
    fault('refuse')
    const settled = host.whenTurnSettled()
    await host.ctx.sessionController.prompt(
      {
        sessionId,
        requestId: randomUUID() as SessionRequestId,
        mode: 'queue',
        content: [{ type: 'text', text: 'SWITCH_TEST_FIRST' }],
      },
      new AbortController().signal,
    )
    expect(await settled).toBe(sessionId)
    expect(session.snapshotEvents().findLast((e) => e.type === 'turn/end')?.data.reason.kind).toBe('error')
    expect(trace().some((e) => e.method === 'session/set_config_option' && e.target === 'b')).toBe(true)
    expect(trace().filter((e) => e.method === 'session/prompt')).toHaveLength(0)
  } finally {
    await host.close()
  }
})

it.each([
  ['standard', 'OpenCode'],
  ['cordis', 'codebuddy-code'],
  ['ptc', 'OpenCode'],
  ['minimal', 'codebuddy-code'],
])('confirms the initial named model and keeps the same remote conversation in %s with %s', async (preset, name) => {
  const host = await launchAdapterWorld()
  try {
    const run = await start(host, preset, false, false, { name, firstModel: 'b' })
    const controls = host.ctx.get('dshAcp') as AcpRemoteService
    expect((await controls.ownedProviderRoutes()).switchableProviders).toContain(provider)
    expect((await host.ctx.llm.listModels(provider)).map((model) => model.id)).toEqual(['a', 'b'])
    const original = run.prompts()[0]!.session
    const wire = run.events()
    expect(wire.findIndex((e) => e.method === 'session/set_config_option' && e.target === 'b')).toBeGreaterThanOrEqual(
      0,
    )
    expect(wire.findIndex((e) => e.method === 'session/set_config_option' && e.target === 'b')).toBeLessThan(
      wire.findIndex((e) => e.method === 'session/prompt'),
    )
    await run.choose('a')
    const switched = await run.submit('SECOND')
    expect(switched.kind, JSON.stringify(switched)).toBe('completed')
    expect(run.header()).toBe('a')
    expect(run.prompts()).toMatchObject([
      { session: original, model: 'b', markers: ['SWITCH_TEST_FIRST'] },
      { session: original, model: 'a', markers: ['SWITCH_TEST_SECOND'], history: ['SWITCH_TEST_FIRST'] },
    ])
  } finally {
    await host.close()
  }
})

it.each([
  ['cordis', 'refuse'],
  ['minimal', 'unconfirmed'],
  ['standard', 'disconnect-before'],
  ['standard', 'disconnect-after'],
])('keeps the committed source and retries on the original ACP session in %s after %s', async (preset, failure) => {
  const host = await launchAdapterWorld()
  try {
    const run = await startNamedSwitch(host, preset)
    run.fault(failure)
    expect((await run.submit('SECOND')).kind).toBe('error')
    expect(run.header()).toBe('a')
    expect(run.prompts()).toHaveLength(1)
    expect(run.events().filter((e) => e.target === 'b')).toHaveLength(1)
    const beforeRetry = run.events().length
    await run.retry('b')
    if (failure.startsWith('disconnect')) {
      const retried = run.events().slice(beforeRetry)
      expect(retried[0]).toMatchObject({ method: 'session/load', model: failure === 'disconnect-before' ? 'a' : 'b' })
      expect(retried.filter((e) => e.target === 'b')).toHaveLength(failure === 'disconnect-before' ? 1 : 0)
    }
  } finally {
    await host.close()
  }
})

it.each(['unavailable', 'no-snapshot', 'other-agent'])(
  'holds the old header when reloading the original session returns %s',
  async (fault) => {
    const host = await launchAdapterWorld()
    try {
      const run = await startNamedSwitch(host)
      run.fault('disconnect-after')
      expect((await run.submit('SECOND')).kind).toBe('error')
      const beforeReload = run.events().length
      run.fault(fault)
      expect((await run.submit('RETRY')).kind).toBe('error')
      const attempts = run.events().slice(beforeReload)
      // A replacement process must not even receive the original session ID.
      expect(attempts.some((e) => e.method === 'session/load')).toBe(fault !== 'other-agent')
      expect(attempts.some((e) => e.method === 'session/set_config_option')).toBe(false)
      expect(run.prompts()).toHaveLength(1)
      expect(run.header()).toBe('a')
    } finally {
      await host.close()
    }
  },
)

it('recovers an unacknowledged switch on the original session after the plugin is restarted', async () => {
  const host = await launchAdapterWorld()
  try {
    const run = await startNamedSwitch(host)
    run.fault('hold-ack')
    const pending = run.submit('SECOND')
    void pending.catch(() => {})
    await vi.waitFor(() => expect(run.events().some((e) => e.applied === 'b')).toBe(true), { timeout: 10000 })
    const manager = host.ctx.pluginManager
    const plugin = (await manager.listPlugins()).find((row) => row.moduleName === '@zaimokuza/dsh-acp-adapter')!
    expect(await manager.setPluginEnabled(plugin.entryId, false)).toMatchObject({ application: 'applied' })
    expect((await pending).kind).not.toBe('completed')
    expect(run.header()).toBe('a')
    expect(run.prompts()).toHaveLength(1)
    expect(await manager.setPluginEnabled(plugin.entryId, true)).toMatchObject({ application: 'applied' })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((p) => p.id === provider)).toBe(true))
    // The native model picker must verify the new plugin instance before it can switch a named Agent.
    expect((await host.ctx.llm.listModels(provider)).map((model) => model.id)).toEqual(['a', 'b'])
    const controls = host.ctx.get('dshAcp') as AcpRemoteService
    expect((await controls.ownedProviderRoutes()).switchableProviders).toContain(provider)
    const beforeRetry = run.events().length
    await run.retry('b')
    const retried = run.events().slice(beforeRetry)
    expect(retried[0]).toMatchObject({ method: 'session/load', model: 'b' })
    expect(retried.some((e) => e.target === 'b')).toBe(false)
  } finally {
    await host.close()
  }
})

it('verifies the original Agent when switching back after a lost acknowledgement', async () => {
  const host = await launchAdapterWorld()
  try {
    const run = await startNamedSwitch(host)
    run.fault('disconnect-after')
    expect((await run.submit('SECOND')).kind).toBe('error')
    const beforeRetry = run.events().length
    await run.choose('a')
    run.fault('other-agent')
    expect((await run.submit('RETRY')).kind).toBe('error')
    expect(run.events().slice(beforeRetry)).toEqual([])
    expect(run.prompts()).toHaveLength(1)
    expect(run.header()).toBe('a')
  } finally {
    await host.close()
  }
})

it.each([false, true])(
  'waits for confirmation before the request header and handles user cancellation (%s)',
  async (cancel) => {
    const host = await launchAdapterWorld()
    try {
      const run = await startNamedSwitch(host)
      run.fault('hold-ack')
      const pending = run.submit('SECOND')
      void pending.catch(() => {})
      await vi.waitFor(() => expect(run.events().some((e) => e.applied === 'b')).toBe(true), { timeout: 10000 })
      expect(run.header()).toBe('a')
      expect(run.prompts()).toHaveLength(1)
      if (cancel) await run.agent.cancel({ kind: 'user' }, { keepInbox: true })
      writeFileSync(join(run.directory, 'ack'), '')
      const end = await pending
      if (cancel) {
        expect(end.kind).not.toBe('completed')
        expect(run.header()).toBe('a')
        expect(run.prompts()).toHaveLength(1)
        await run.choose('a')
        run.fault('none')
        const session = run.agent.session
        const ticket = requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch
        expect(ticket).toBeDefined()
        const settled = host.whenTurnSettled()
        const controls = host.ctx.get('dshAcp') as AcpRemoteService
        await controls.retryModelSwitchInput(session.id, ticket!.failureSeq, new AbortController().signal)
        expect(await settled).toBe(session.id)
        expect(run.header()).toBe('a')
        expect(run.prompts()).toHaveLength(2)
        expect(run.prompts()[1]).toMatchObject({
          session: run.prompts()[0]!.session,
          model: 'a',
          markers: ['SWITCH_TEST_SECOND'],
          history: ['SWITCH_TEST_FIRST'],
        })
      } else {
        expect(end.kind).toBe('completed')
        expect(run.header()).toBe('b')
        const [first, second] = run.prompts()
        expect(second).toMatchObject({
          session: first!.session,
          model: 'b',
          markers: ['SWITCH_TEST_SECOND'],
          history: ['SWITCH_TEST_FIRST'],
        })
      }
    } finally {
      await host.close()
    }
  },
)

it.each(['standard', 'cordis', 'ptc', 'minimal'])(
  'changes the Agent model on the original %s session with a stable DSH route',
  async (preset) => {
    const host = await launchAdapterWorld()
    try {
      const run = await start(host, preset, true)
      const controls = host.ctx.get('dshAcp') as AcpRemoteService
      const first = run.prompts()[0]!
      const db = new DatabaseSync(join(host.ctx.dshHomePath!('dsh-acp'), 'sidecar.sqlite'), { readOnly: true })
      try {
        const dispatch = db.prepare(
          "SELECT model,json_extract(provenance,'$.confirmedAgentModel') AS actual FROM dispatch_ledger WHERE dsh_session_id=?",
        )
        expect(dispatch.all(run.agent.id)).toEqual([{ model: ACP_AGENT_MANAGED_MODEL_ID, actual: 'a' }])
        const before = await controls.agentSessionSnapshot(run.agent.id)
        expect(before.managedModel?.confirmed).toBe('a')
        const selected = await controls.setAgentSessionOption(run.agent.id, {
          kind: 'config',
          id: before.managedModel!.optionId,
          value: 'b',
        })
        expect(selected.managedModel?.confirmed).toBe('b')
        expect((await run.submit('SECOND')).kind).toBe('completed')
        expect(run.header()).toBe(ACP_AGENT_MANAGED_MODEL_ID)
        expect(dispatch.all(run.agent.id)).toEqual([{ model: ACP_AGENT_MANAGED_MODEL_ID, actual: 'b' }])
        expect(
          db
            .prepare('SELECT model,ordinal FROM managed_model_turns WHERE dsh_session_id=? ORDER BY ordinal')
            .all(run.agent.id),
        ).toEqual([
          { model: 'a', ordinal: 1 },
          { model: 'b', ordinal: 2 },
        ])
      } finally {
        db.close()
      }
      expect(run.prompts()).toHaveLength(2)
      expect(run.prompts()[1]).toMatchObject({ session: first.session, model: 'b', history: ['SWITCH_TEST_FIRST'] })
    } finally {
      await host.close()
    }
  },
)

it.each(['refuse', 'unconfirmed', 'disconnect-before', 'disconnect-after'])(
  'blocks input on an unconfirmed managed selection (%s) until one explicit resend',
  async (fault) => {
    const host = await launchAdapterWorld()
    try {
      const run = await start(host, 'standard', true)
      const controls = host.ctx.get('dshAcp') as AcpRemoteService
      const session = run.agent.session
      const { managedModel } = await controls.agentSessionSnapshot(session.id)
      run.fault(fault)
      await expect(
        controls.setAgentSessionOption(session.id, { kind: 'config', id: managedModel!.optionId, value: 'b' }),
      ).rejects.toThrow()
      expect((await run.submit('SECOND')).kind).toBe('error')
      expect(run.prompts()).toHaveLength(1)
      const ticket = requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch
      expect(ticket).toBeDefined()
      run.fault('none')
      const settled = host.whenTurnSettled()
      await controls.retryModelSwitchInput(session.id, ticket!.failureSeq, new AbortController().signal)
      await settled
      expect(run.prompts()).toHaveLength(2)
      expect(run.prompts()[1]).toMatchObject({
        session: run.prompts()[0]!.session,
        model: 'b',
        markers: ['SWITCH_TEST_SECOND'],
        history: ['SWITCH_TEST_FIRST'],
      })
    } finally {
      await host.close()
    }
  },
)

it('restores the last confirmed named choice of a legacy conversation without sending or changing its history', async () => {
  const host = await launchAdapterWorld()
  try {
    const run = await start(host, 'standard', true)
    const session = run.agent.session
    const controls = host.ctx.get('dshAcp') as AcpRemoteService
    await controls.setAgentSessionOption(session.id, { kind: 'config', id: 'model', value: 'b' })
    expect((await run.submit('SECOND')).kind).toBe('completed')
    const original = run.prompts()[0]!.session
    const manager = host.ctx.pluginManager
    const plugin = (await manager.listPlugins()).find((entry) => entry.moduleName === '@zaimokuza/dsh-acp-adapter')!
    expect(await manager.setPluginEnabled(plugin.entryId, false)).toMatchObject({ application: 'applied' })
    expect(await manager.setPluginEnabled(plugin.entryId, true)).toMatchObject({ application: 'applied' })
    await expect.poll(() => run.agent.model.current()?.model).toBe('b')
    expect(run.prompts()).toHaveLength(2)
    expect(run.header()).toBe(ACP_AGENT_MANAGED_MODEL_ID)
    run.fault('reset-on-load')
    const beforeResume = run.events().length
    const resumed = await run.submit('RETURN')
    expect(resumed.kind, JSON.stringify(resumed)).toBe('completed')
    const resumedWire = run.events().slice(beforeResume)
    const confirmations = resumedWire.filter(
      (event) => event.method === 'session/set_config_option' && event.target === 'b',
    )
    expect(new Set(confirmations.map((event) => event.pid)).size).toBe(2)
    const prompts = resumedWire.filter((event) => event.method === 'session/prompt')
    expect(prompts).toHaveLength(1)
    expect(prompts[0]!.pid).toBe(confirmations.at(-1)!.pid)
    expect(run.header()).toBe('b')
    expect(run.prompts().at(-1)).toMatchObject({
      session: original,
      model: 'b',
      markers: ['SWITCH_TEST_RETURN'],
      history: ['SWITCH_TEST_FIRST', 'SWITCH_TEST_SECOND'],
    })
  } finally {
    await host.close()
  }
})

it('keeps input available when the original Agent reloads with a renamed model selector', async () => {
  const host = await launchAdapterWorld()
  try {
    const run = await start(host, 'standard', true)
    const session = run.agent.session
    const manager = host.ctx.pluginManager
    const plugin = (await manager.listPlugins()).find((entry) => entry.moduleName === '@zaimokuza/dsh-acp-adapter')!
    expect(await manager.setPluginEnabled(plugin.entryId, false)).toMatchObject({ application: 'applied' })
    run.fault('renamed-selector')
    expect(await manager.setPluginEnabled(plugin.entryId, true)).toMatchObject({ application: 'applied' })
    await vi.waitFor(() => expect(host.ctx.llm.listProviders().some((entry) => entry.id === provider)).toBe(true))
    expect((await run.submit('SECOND')).kind).toBe('error')
    const loads = run.events().filter((entry) => entry.method === 'session/load')
    expect(loads.at(-1)).toMatchObject({ selectorId: 'llm_model', model: 'a' })
    expect(run.events().filter((entry) => entry.method === 'session/set_config_option')).toHaveLength(0)
    expect(run.prompts()).toHaveLength(1)
    const unsent = requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch
    expect(unsent).toBeDefined()
    run.fault('none')
    const settled = host.whenTurnSettled()
    const controls = host.ctx.get('dshAcp') as AcpRemoteService
    await controls.retryModelSwitchInput(session.id, unsent!.failureSeq, new AbortController().signal)
    expect(await settled).toBe(session.id)
    expect(run.prompts()).toHaveLength(2)
    expect(run.prompts()[1]).toMatchObject({
      session: run.prompts()[0]!.session,
      model: 'a',
      markers: ['SWITCH_TEST_SECOND'],
      history: ['SWITCH_TEST_FIRST'],
    })
  } finally {
    await host.close()
  }
})

it('retries a verified final-lease failure once without duplicating the native user message', async () => {
  const host = await launchAdapterWorld()
  try {
    const run = await start(host, 'cordis', true)
    const session = run.agent.session
    const controls = () => host.ctx.get('dshAcp') as AcpRemoteService
    await controls().setAgentSessionOption(session.id, { kind: 'config', id: 'model', value: 'b' })
    await restartAdapter(host)
    run.fault('refuse-second-lease')
    expect((await run.submit('SECOND')).kind).toBe('error')
    expect(run.prompts()).toHaveLength(1)
    const ticket = requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch
    expect(ticket).toBeDefined()
    const users = () =>
      session.snapshotEvents().filter((ev) => ev.type === 'user/message' && ev.data.source.kind === 'user')
    expect(users()).toHaveLength(2)
    run.fault('none')
    const settled = host.whenTurnSettled()
    // Once the notice consumes the projection, the validated live input must
    // survive a storage read failure until this same Agent admits the retry.
    const data = session.readonlyView()
    const read = data.readEvents.bind(data)
    const ranges = vi.spyOn(data, 'readEvents').mockImplementation(async (from, to) => {
      if (from === ticket!.failureSeq && !requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch)
        throw new Error('history temporarily unavailable after admission')
      return read(from, to)
    })
    try {
      await controls().retryModelSwitchInput(session.id, ticket!.failureSeq, new AbortController().signal)
      await settled
      expect({
        sent: run.prompts().length,
        retryable: !!requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch,
      }).toEqual({ sent: 2, retryable: false })
      expect(ranges.mock.calls.filter(([from]) => from === ticket!.failureSeq)).toHaveLength(1)
    } finally {
      ranges.mockRestore()
    }
    expect(users()).toHaveLength(2)
    expect(run.prompts()).toHaveLength(2)
    expect(run.prompts()[1]).toMatchObject({
      session: run.prompts()[0]!.session,
      model: 'b',
      markers: ['SWITCH_TEST_SECOND'],
      history: ['SWITCH_TEST_FIRST'],
    })
    await expect(
      controls().retryModelSwitchInput(session.id, ticket!.failureSeq, new AbortController().signal),
    ).rejects.toThrow()
  } finally {
    await host.close()
  }
})

it('restores the last successful named model before the picker has warmed the catalog', async () => {
  const host = await launchAdapterWorld()
  try {
    const run = await start(host, 'standard', false, false, { name: 'codebuddy-code', firstModel: 'b' })
    const before = run.events().length
    run.fault('reset-on-load')
    await restartAdapter(host)
    // A resumed session can send before the user opens the model picker.
    expect((await run.submit('CONTINUE')).kind).toBe('completed')
    expect(run.events().slice(before)).toContainEqual(expect.objectContaining({ method: 'session/load', model: 'a' }))
    expect(run.prompts()).toHaveLength(2)
    expect(run.prompts()[1]).toMatchObject({
      session: run.prompts()[0]!.session,
      model: 'b',
      markers: ['SWITCH_TEST_CONTINUE'],
      history: ['SWITCH_TEST_FIRST'],
    })
  } finally {
    await host.close()
  }
})

it('offers model confirmation when a successful conversation reloads without a model snapshot', async () => {
  const host = await launchAdapterWorld()
  try {
    const run = await start(host, 'standard', false, false, { name: 'codebuddy-code', firstModel: 'b' })
    const session = run.agent.session
    const before = run.events().length
    run.fault('no-snapshot')
    const controls = await restartAdapter(host)
    await host.ctx.llm.listModels(provider)
    expect((await run.submit('CONTINUE')).kind).toBe('error')
    const ticket = required(requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch)
    expect(ticket.modelConfirmation).toEqual({ provider, model: 'b' })
    expect(run.prompts()).toHaveLength(1)

    // Once the Agent reports its original choice again no model write is necessary.
    run.fault('none')
    await controls.confirmUnsentModel(session.id, ticket.failureSeq, new AbortController().signal)
    expect(run.prompts()).toHaveLength(1)
    const settled = host.whenTurnSettled()
    await controls.retryModelSwitchInput(session.id, ticket.failureSeq, new AbortController().signal)
    expect(await settled).toBe(session.id)
    const resumed = run.events().slice(before)
    expect(resumed.some((e) => e.method === 'session/load')).toBe(true)
    expect(resumed.some((e) => e.method === 'session/set_config_option')).toBe(false)
    expect(run.prompts()).toHaveLength(2)
    expect(run.prompts()[1]).toMatchObject({
      session: run.prompts()[0]!.session,
      model: 'b',
      markers: ['SWITCH_TEST_CONTINUE'],
      history: ['SWITCH_TEST_FIRST'],
    })
  } finally {
    await host.close()
  }
})

it.each([
  ['codebuddy-code', 'reset-on-load', 'prompt-429', 'ACP_RATE_LIMITED'],
  ['OpenCode', 'no-snapshot', 'prompt-error', 'ACP_PROTOCOL_ERROR'],
  ['OpenCode', 'reset-on-load', 'prompt-429', 'ACP_RATE_LIMITED'],
] as const)(
  'recovers a named model without replaying the failed prompt (%s, %s, %s)',
  async (name, fault, failure, code) => {
    const host = await launchAdapterWorld()
    try {
      const run = await start(host, 'standard', false, false, { name, firstModel: 'b' })
      const session = run.agent.session
      const unsent = () => requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch
      run.fault(failure)
      expect(await run.submit('SECOND')).toMatchObject({ kind: 'error', error: { code } })
      expect(unsent()).toBeUndefined()
      expect(run.prompts()).toHaveLength(2)

      const before = run.events().length
      const resumed = () => run.events().slice(before)
      run.fault(fault)
      const controls = await restartAdapter(host)
      await host.ctx.llm.listModels(provider)
      expect((await controls.ownedProviderRoutes()).switchableProviders).toContain(provider)
      expect(await run.submit('CONTINUE')).toMatchObject({
        kind: 'error',
        error: { code: 'ACP_MODEL_SWITCH_UNAVAILABLE' },
      })
      expect((await controls.recoverySnapshot(session.id)).kind).toBe('healthy')
      expect(run.header()).toBe('b')
      const ticket = required(unsent())
      expect(ticket.modelConfirmation).toEqual({ provider, model: 'b' })
      const confirm = () => controls.confirmUnsentModel(session.id, ticket.failureSeq, new AbortController().signal)
      const resend = (model = 'b') =>
        controls.retryModelSwitchInput(
          session.id,
          { failureSeq: ticket.failureSeq, provider, model },
          new AbortController().signal,
        )
      await expect(resend()).rejects.toMatchObject({ details: { reason: 'MODEL_CONFIRMATION_REQUIRED' } })
      expect(resumed().some((e) => e.method === 'session/load')).toBe(true)
      expect(resumed().some((e) => e.target)).toBe(false)

      const target = fault === 'no-snapshot' ? 'a' : 'b'
      if (fault === 'no-snapshot') {
        await expect(confirm()).rejects.toThrow()
        expect(resumed().some((e) => e.target)).toBe(false)
        run.fault('none')
        await run.choose(target)
        // A stale window can neither undo the new choice nor send to a different model.
        await expect(confirm()).rejects.toThrow()
        await expect(resend()).rejects.toMatchObject({ details: { reason: 'STALE_ACP_MODEL_SWITCH' } })
        await expect(
          controls.retryModelSwitchInput(session.id, ticket.failureSeq, new AbortController().signal),
        ).rejects.toMatchObject({ details: { reason: 'STALE_ACP_MODEL_SWITCH' } })
      } else {
        await confirm()
        expect(resumed().some((e) => e.target === target)).toBe(true)
      }
      expect(unsent()).toEqual(ticket)
      expect(run.prompts()).toHaveLength(2)

      const settled = host.whenTurnSettled()
      await resend(target)
      expect(await settled).toBe(session.id)
      expect(unsent()).toBeUndefined()
      expect(run.header()).toBe(target)
      expect(run.prompts()).toHaveLength(3)
      const sent = run.prompts()[2]!
      expect(sent).toMatchObject({
        session: run.prompts()[0]!.session,
        model: target,
        markers: ['SWITCH_TEST_CONTINUE'],
        history: ['SWITCH_TEST_FIRST', 'SWITCH_TEST_SECOND'],
      })
      // MCP can replace the connection after confirmation. Verify the one that actually sent the message.
      const receipt = resumed().findLast(
        (e) => e.pid === sent.pid && (e.method === 'session/load' || e.method === 'session/set_config_option'),
      )
      expect(receipt?.target ?? receipt?.model).toBe(target)
      expect(
        session.snapshotEvents().filter((e) => e.type === 'user/message' && e.data.source.kind === 'user'),
      ).toHaveLength(3)
      await expect(resend()).rejects.toThrow()
    } finally {
      await host.close()
    }
  },
)

it.each([
  'codebuddy-code',
  'OpenCode',
  'affogato',
  '@agentclientprotocol/codex-acp',
  '@agentclientprotocol/claude-agent-acp',
  'Antigravity ACP Server',
])('never offers a model-switch resend after %s disconnects with a prompt already received', async (name) => {
  const host = await launchAdapterWorld()
  try {
    const run = await start(host, 'standard', false, false, { name, firstModel: 'b' })
    const session = run.agent.session
    run.fault('disconnect-after-prompt')
    expect((await run.submit('SECOND')).kind).toBe('error')
    const controls = await restartAdapter(host)
    expect((await controls.recoverySnapshot(session.id)).kind).toBe('outcome-unknown')
    expect(requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch).toBeUndefined()
    expect(run.prompts().map((event) => event.markers)).toEqual([['SWITCH_TEST_FIRST'], ['SWITCH_TEST_SECOND']])
  } finally {
    await host.close()
  }
})

it('keeps a delivered protocol failure out of the resend path and permits an explicit return to A', async () => {
  const host = await launchAdapterWorld()
  let browser: TestBrowser | undefined
  try {
    const run = await start(host, 'standard', true)
    const controls = host.ctx.get('dshAcp') as AcpRemoteService
    const session = run.agent.session
    await controls.setAgentSessionOption(session.id, { kind: 'config', id: 'model', value: 'b' })
    run.fault('prompt-error')
    expect((await run.submit('SECOND')).kind).toBe('error')
    expect(requiredProjection(host, session, 'acpExecution')?.unsentModelSwitch).toBeUndefined()
    expect((await controls.agentSessionSnapshot(session.id)).managedModel?.recovery).toBe('possibly-delivered')
    run.fault('none')
    browser = await launchBrowser({ headless: true, channel: process.env.DSH_E2E_BROWSER_CHANNEL })
    const page = await newEnglishPage(browser)
    await page.goto(host.authenticatedUrl)
    const ungrouped = page.locator('[data-row-key="workspace:"]')
    if ((await ungrouped.getAttribute('aria-expanded')) === 'false') await ungrouped.click()
    await page.locator(`[data-row-key="session:${session.id}"]`).click()
    const dock = page.locator('[data-acp-managed-model-recovery]')
    const restore = dock.getByRole('button', { name: `Switch back to ${legacyModelLabel}`, exact: true })
    await restore.waitFor()
    await page.setViewportSize({ width: 320, height: 360 })
    await page.locator('[data-sidebar-collapsed="true"]').waitFor()
    // On very short screens Tab must scroll the focused action into view within the dock.
    const expectUsable = (action: typeof restore) =>
      expect
        .poll(() =>
          action.evaluate((button) => {
            const range = document.createRange()
            range.selectNodeContents(button)
            const text = range.getBoundingClientRect()
            const box = button.getBoundingClientRect()
            const panel = button.parentElement!.getBoundingClientRect()
            const center = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2)
            const overflow = Math.max(
              Math.max(0, panel.left) - box.left,
              box.right - Math.min(innerWidth, panel.right),
              Math.max(0, panel.top) - box.top,
              box.bottom - Math.min(innerHeight, panel.bottom),
              box.left - text.left,
              text.right - box.right,
              box.top - text.top,
              text.bottom - box.bottom,
            )
            return button === document.activeElement && button.contains(center) && overflow <= 1
          }),
        )
        .toBe(true)
    await restore.focus()
    await expectUsable(restore)
    await page.keyboard.press('Tab')
    await expectUsable(dock.getByRole('button', { name: 'New chat', exact: true }))
    await page.keyboard.press('Shift+Tab')
    await expectUsable(restore)
    await page.keyboard.press('Enter')
    await dock.waitFor({ state: 'hidden' })
    const restored = (await controls.agentSessionSnapshot(session.id)).managedModel
    expect(restored?.confirmed).toBe('a')
    expect(restored?.recovery).toBeUndefined()
    expect(run.prompts()).toHaveLength(2)
    expect((await run.submit('CONTINUE')).kind).toBe('completed')
    expect(run.prompts().map((p) => [p.model, p.markers])).toEqual([
      ['a', ['SWITCH_TEST_FIRST']],
      ['b', ['SWITCH_TEST_SECOND']],
      ['a', ['SWITCH_TEST_CONTINUE']],
    ])
  } finally {
    await browser?.close()
    await host.close()
  }
})

it.each([false, true])('verifies the original running model before native steering (model drift %s)', async (drift) => {
  const host = await launchAdapterWorld()
  let gate: string | undefined
  try {
    const run = await start(host, 'standard', true, true)
    const controls = host.ctx.get('dshAcp') as AcpRemoteService
    await controls.setAgentSessionOption(run.agent.id, { kind: 'config', id: 'model', value: 'b' })
    gate = join(run.directory, 'finish-steering')
    run.fault(drift ? 'hold-steering-drift' : 'hold-steering')
    const active = run.submit('ACTIVE')
    void active.catch(() => {})
    await vi.waitFor(() => expect(run.events().some((e) => e.markers?.includes('SWITCH_TEST_ACTIVE'))).toBe(true))
    if (drift)
      await vi.waitFor(async () =>
        expect((await controls.agentSessionSnapshot(run.agent.id)).managedModel?.confirmed).toBeNull(),
      )
    run.agent.steer(
      createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'SWITCH_TEST_STEER' }] }),
    )
    if (!drift)
      await vi.waitFor(() => expect(run.events().filter((e) => e.method === '_session/steering')).toHaveLength(1), {
        timeout: 10000,
      })
    else
      await vi.waitFor(
        () =>
          expect(
            run.agent.session.snapshotEvents().some((e) => e.type === 'turn/end' && e.data.reason.kind === 'error'),
          ).toBe(true),
        { timeout: 10000 },
      )
    writeFileSync(gate, 'done')
    const result = await active
    expect(result.kind).toBe(drift ? 'error' : 'completed')
    expect(
      run
        .events()
        .filter((e) => e.method === '_session/steering')
        .map((e) => [e.model, e.markers]),
    ).toEqual(drift ? [] : [['b', ['SWITCH_TEST_STEER']]])
    expect(run.prompts()).toHaveLength(2)
  } finally {
    if (gate) writeFileSync(gate, 'done')
    await host.close()
  }
})
