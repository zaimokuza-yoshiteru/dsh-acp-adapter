import { realpathSync } from 'node:fs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { acpLaunchFingerprint } from '../../../src/domain/session/launch-fingerprint.ts'
import {
  createAcpSidecar,
  modeIntentBindingKey,
  type AcpBindingData,
  type AcpManagedModelIntent,
  type AcpSidecar,
} from '../../../src/persistence/sidecar.ts'
import { acpOptionsSnapshotOf } from '../../../src/persistence/options-snapshot.ts'
import { AcpProfileAdapter } from '../../../src/host/composition/profile-adapter.ts'
import { SessionId } from '@deepseek-ai/dsh-session'
import { withSessionFacts } from '../../support/session-facts.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'
import {
  assertManagedModelImageInput,
  clearManagedModelDeliveryFailure,
  ManagedModelTurnObservation,
  lastConfirmedBindingModel,
  matchedManagedContextUsage,
  readManagedModelFeedback,
} from '../../../src/host/composition/managed-model-feedback.ts'

const a = 'local/a'
const b = 'local/b'
const models = new Set([a, b])
const config = {
  name: 'Local',
  command: 'opencode',
  args: ['acp'],
  env: {
    OPENCODE_CONFIG_CONTENT: JSON.stringify({
      provider: {
        local: {
          models: {
            a: { limit: { context: 32000 } },
            b: { limit: { context: 12000 }, modalities: { input: ['text'] } },
          },
        },
      },
    }),
  },
}
const binding: AcpBindingData = {
  provider: 'acp-local',
  profileId: 'local',
  agentSessionId: 'remote-id',
  canonicalCwd: realpathSync.native(process.cwd()),
  agent: { name: 'OpenCode' },
  protocolVersion: 1,
  generation: 1,
  bindingEpoch: 1,
  committedPromptOrdinal: 1,
  establishedAt: 1,
  dshCommittedSeq: 2,
  historyBaseSeq: 0,
  capabilityHash: 'hash',
  configHash: 'hash',
  launchFingerprint: acpLaunchFingerprint({ profileId: 'local', config }),
}
let root: string
let store: AcpSidecar
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'managed-model-feedback-'))
  store = createAcpSidecar({ root })
})
afterEach(async () => {
  await store.dispose()
  await rm(root, { recursive: true, force: true })
})
function usage(model: string, used: number, size: number, sessionId = binding.agentSessionId) {
  const turn = new ManagedModelTurnObservation(model, binding.agentSessionId)
  turn.observe({ sessionId, update: { sessionUpdate: 'usage_update', used, size } }, model)
  return turn
}

function managedSession() {
  return withSessionFacts({
    workingDirectory: binding.canonicalCwd,
    managedModelRoute: () => true,
    snapshotEvents: () => [],
  })
}

it.each([false, true])(
  'keeps the original session across managed lookup and dormant mode writes (replaced=%s)',
  async (replace) => {
    const id = SessionId('mode-lookup')
    await store.append(id, { kind: 'binding', data: binding })
    const mode = {
      type: 'select' as const,
      id: 'mode',
      category: 'mode',
      name: 'Mode',
      currentValue: 'code',
      options: [
        { value: 'code', name: 'Code' },
        { value: 'plan', name: 'Plan' },
      ],
    }
    await store.writeOptionSnapshot(id, acpOptionsSnapshotOf([mode], undefined, 'hash', 1))
    let session = managedSession()
    const read = store.readManagedModelIntent.bind(store)
    vi.spyOn(store, 'readManagedModelIntent').mockImplementationOnce(async (sessionId) => {
      const result = await read(sessionId)
      if (replace) session = managedSession()
      return result
    })
    const subprocess = await sharedTestSubprocess()
    const adapter = new AcpProfileAdapter(
      'local',
      () => config,
      { ok: true, seam: { ...subprocess.seam, localExecution: true } },
      () => session,
      {} as never,
      undefined,
      () => {
        throw new Error('Dormant mode writes must not start the Agent')
      },
      store,
    )
    try {
      const write = adapter.setAgentSessionOption(id, { kind: 'config', id: 'mode', value: 'plan' }, () => true)
      if (replace) {
        await expect(write).rejects.toMatchObject({ code: 'ACP_SESSION_OPTIONS_READ_ONLY' })
        expect(await store.readModeIntent(id)).toBeUndefined()
      } else {
        await write
        expect(await store.readModeIntent(id)).toMatchObject({ modeId: 'plan' })
      }
    } finally {
      await adapter.close()
    }
  },
)

it.each(['cancelled', 'owner replaced'])(
  'keeps the confirmed model when the binding read outlives the request or its Host owner (%s)',
  async (scenario) => {
    const id = SessionId('model-lookup')
    await store.append(id, { kind: 'binding', data: binding })
    const confirmed = await store.changeManagedModelIntent(id, {
      bindingKey: modeIntentBindingKey(binding),
      optionId: 'model',
      target: a,
      confirmed: true,
    })
    let session = managedSession()
    const controller = new AbortController()
    const read = store.readLatestBinding.bind(store)
    vi.spyOn(store, 'readLatestBinding').mockImplementationOnce(async (sessionId) => {
      const result = await read(sessionId)
      if (scenario === 'cancelled') controller.abort()
      else session = managedSession()
      return result
    })
    const subprocess = await sharedTestSubprocess()
    const createRuntime = vi.fn(() => {
      throw new Error('A stale request must not start the Agent')
    })
    const adapter = new AcpProfileAdapter(
      'local',
      () => config,
      { ok: true, seam: { ...subprocess.seam, localExecution: true } },
      () => session,
      {} as never,
      undefined,
      createRuntime,
      store,
    )
    try {
      await expect(
        adapter.setAgentSessionOption(id, { kind: 'config', id: 'model', value: b }, () => true, controller.signal),
      ).rejects.toMatchObject(
        scenario === 'cancelled' ? { name: 'AbortError' } : { code: 'ACP_MODEL_SWITCH_UNAVAILABLE' },
      )
      expect(createRuntime).not.toHaveBeenCalled()
      expect(await store.readManagedModelIntent(id)).toEqual(confirmed)
    } finally {
      await adapter.close()
    }
  },
)

it.each(['same confirmation', 'still pending', 'changed choice', 'reselected', 'model access revoked', 'cancelled'])(
  'checks model changes and retries inside the control queue (%s)',
  async (scenario) => {
    const id = SessionId('queued-retry')
    await store.append(id, { kind: 'binding', data: binding })
    const option = {
      type: 'select' as const,
      id: 'model',
      category: 'model',
      name: 'Model',
      currentValue: a,
      options: [a, b].map((value) => ({ value, name: value })),
    }
    await store.changeManagedModelIntent(id, {
      bindingKey: modeIntentBindingKey(binding),
      optionId: option.id,
      target: a,
      confirmed: true,
    })
    const session = managedSession()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let refuseFirst = scenario === 'still pending'
    let modelAccess = true
    const set = vi.fn(
      async (_id: string, value: string | boolean, _signal?: AbortSignal, beforeDispatch?: () => void) => {
        entered.resolve()
        await release.promise
        beforeDispatch?.()
        if (refuseFirst) {
          refuseFirst = false
          return
        }
        option.currentValue = String(value)
      },
    )
    const subprocess = await sharedTestSubprocess()
    const adapter = new AcpProfileAdapter(
      'local',
      () => config,
      { ok: true, seam: { ...subprocess.seam, localExecution: true } },
      () => session,
      {} as never,
      undefined,
      () => ({
        acpSessionId: binding.agentSessionId,
        agentInfo: { name: 'OpenCode', version: '1' },
        configOptions: [option],
        setConfigOption: set,
        start: async () => undefined,
        restore: async () => 'reused',
        prompt: async () => {
          throw new Error('A control must never send a prompt')
        },
        close: async () => undefined,
      }),
      store,
    )
    const select = (value: string, retry?: AcpManagedModelIntent, signal?: AbortSignal) =>
      adapter.setAgentSessionOption(
        id,
        { kind: 'config', id: option.id, value },
        (kind) => kind === 'option' || modelAccess,
        signal,
        retry,
      )
    try {
      const first = select(b)
      await Promise.race([entered.promise, first])
      const pending = await store.readManagedModelIntent(id)
      expect(pending).toMatchObject({ target: b, confirmed: false })
      if (scenario === 'cancelled') {
        const controller = new AbortController()
        const second = select(a, undefined, controller.signal)
        controller.abort()
        release.resolve()
        await Promise.all([first, expect(second).rejects.toMatchObject({ name: 'AbortError' })])
        expect(set.mock.calls.map(([, value]) => value)).toEqual([b])
        expect(await store.readManagedModelIntent(id)).toMatchObject({ target: b, confirmed: true, revision: 3 })
        return
      }
      if (scenario === 'model access revoked') {
        modelAccess = false
        release.resolve()
        await expect(first).rejects.toMatchObject({ code: 'ACP_MODEL_SWITCH_UNAVAILABLE' })
        expect(option.currentValue).toBe(a)
        expect(await store.readManagedModelIntent(id)).toEqual(pending)
        return
      }
      const choices = [first]
      if (scenario === 'changed choice' || scenario === 'reselected') choices.push(select(a))
      if (scenario === 'reselected') choices.push(select(b))
      const resend = select(b, pending)
      const results = Promise.allSettled([...choices, resend])
      release.resolve()
      const settled = await results
      if (scenario === 'still pending') {
        expect(settled.map(({ status }) => status)).toEqual(['rejected', 'fulfilled'])
        expect(set.mock.calls.map(([, value]) => value)).toEqual([b, b])
        expect(await store.readManagedModelIntent(id)).toMatchObject({ confirmed: true, target: b, revision: 4 })
        return
      }
      expect(settled.slice(0, -1).map(({ status }) => status)).toEqual(choices.map(() => 'fulfilled'))
      expect(settled.at(-1)?.status).toBe(scenario === 'same confirmation' ? 'fulfilled' : 'rejected')
      expect(set.mock.calls.map(([, value]) => value)).toEqual([b, a, b].slice(0, choices.length))
      expect(await store.readManagedModelIntent(id)).toMatchObject({
        confirmed: true,
        target: scenario === 'changed choice' ? a : b,
        revision: 1 + 2 * choices.length,
      })
    } finally {
      release.resolve()
      await adapter.close()
    }
  },
)

it('restores only the last successful model at the exact binding head with settled delivery', async () => {
  await usage(a, 100, 32000).commit(store, 's', binding, a)
  expect(await lastConfirmedBindingModel(store, 's', binding, a)).toBe(true)
  expect(await lastConfirmedBindingModel(store, 's', binding, b)).toBe(false)
  expect(await lastConfirmedBindingModel(store, 's', { ...binding, committedPromptOrdinal: 2 }, a)).toBe(false)
  expect(await lastConfirmedBindingModel(store, 's', { ...binding, bindingEpoch: 2 }, a)).toBe(false)
  await store.beginDispatch({
    dshSessionId: 's',
    key: 'pending',
    provider: binding.provider,
    model: b,
    state: 'dispatch-uncertain',
    createdAt: 1,
  })
  expect(await lastConfirmedBindingModel(store, 's', binding, a)).toBe(false)
  await store.clearDispatch(SessionId('s'), 'pending')
  await new ManagedModelTurnObservation(b, binding.agentSessionId).recordFailure(store, 's', {
    ...binding,
    committedPromptOrdinal: 2,
  })
  expect(await lastConfirmedBindingModel(store, 's', binding, a)).toBe(false)
})

it('can reselect the cancelled CodeBuddy model on its original binding without reporting a successful answer or usage', async () => {
  const cancelled = { ...binding, agent: {}, profileId: 'codebuddy', provider: 'acp-codebuddy' }
  const observe = usage(a, 100, 32000)
  await observe.commit(store, 's', cancelled, a, 'cancelled')
  expect(await lastConfirmedBindingModel(store, 's', cancelled, a)).toBe(true)
  expect(await readManagedModelFeedback(store, 's', cancelled)).toEqual({})
  expect(await lastConfirmedBindingModel(store, 's', cancelled, b)).toBe(false)
  expect(await lastConfirmedBindingModel(store, 's', { ...cancelled, bindingEpoch: 2 }, a)).toBe(false)

  const later = { ...cancelled, committedPromptOrdinal: 2 }
  await observe.commit(store, 's', later, b, 'cancelled')
  expect(await lastConfirmedBindingModel(store, 's', later, a)).toBe(false)
  await observe.commit(store, 's', later, a, 'cancelled')
  expect(await lastConfirmedBindingModel(store, 's', cancelled, a)).toBe(false)
  await store.beginDispatch({
    dshSessionId: 's',
    key: 'uncertain',
    provider: cancelled.provider,
    model: a,
    state: 'dispatch-uncertain',
    createdAt: 1,
  })
  expect(await lastConfirmedBindingModel(store, 's', later, a)).toBe(false)
})

it.each(['completed', 'cancelled'] as const)(
  'rejects a %s receipt and another model’s cancellation at the same ordinal',
  async (outcome) => {
    await usage(a, 100, 32000).commit(store, 's', binding, a, outcome)
    await usage(b, 80, 12000).commit(store, 's', binding, b, 'cancelled')
    expect(await lastConfirmedBindingModel(store, 's', binding, a)).toBe(false)
    expect(await lastConfirmedBindingModel(store, 's', binding, b)).toBe(false)
  },
)

it.each(['original', 'pre-upgrade'])('recovers the picker label only for its %s binding', async (kind) => {
  const id = SessionId('old-session')
  let currentBinding: AcpBindingData =
    kind === 'original'
      ? { ...binding, executionHost: 'local', workspaceId: 'original-workspace' }
      : { ...binding, launchFingerprint: acpLaunchFingerprint({ profileId: 'local', config, platform: 'linux' }) }
  await store.append(id, { kind: 'binding', data: currentBinding })
  await store.changeManagedModelIntent(id, {
    bindingKey: modeIntentBindingKey(currentBinding),
    optionId: 'models',
    target: b,
    confirmed: true,
  })
  await store.writeOptionSnapshot(
    id,
    acpOptionsSnapshotOf(
      [
        {
          type: 'select',
          id: 'models',
          category: 'model',
          name: 'Model',
          currentValue: b,
          options: [{ value: b, name: 'B' }],
        },
      ],
      undefined,
      'hash',
      1,
    ),
  )
  let workingDirectory = process.cwd()
  let workspaceId = 'original-workspace'
  let profile = config
  const subprocess = await sharedTestSubprocess()
  const spawn = vi.fn(() => {
    throw new Error('Restoring a picker label must not spawn an Agent')
  })
  const adapterFor = (local: boolean) =>
    new AcpProfileAdapter(
      'local',
      () => profile,
      { ok: true, seam: { ...subprocess.seam, ...(local && { localExecution: true as const }), spawn } },
      () => ({ workingDirectory, transferLocation: { cwd: workingDirectory, workspaceId } }) as never,
      {} as never,
      undefined,
      undefined,
      store,
    )
  const adapter = adapterFor(true)
  const otherHost = adapterFor(false)
  try {
    if (kind === 'pre-upgrade') {
      // A new Windows root is unproven until the original Agent reports its selection on restore.
      expect(await adapter.confirmedLegacyModel(id, 'acp-local')).toBe(process.platform === 'win32' ? undefined : b)
      currentBinding = await store.commitVerifiedLaunch(id, currentBinding, binding.launchFingerprint, {
        id: 'models',
        value: b,
      })
    } else {
      expect(await otherHost.confirmedLegacyModel(id, 'acp-local')).toBeUndefined()
      workspaceId = 'other-workspace'
      expect(await adapter.confirmedLegacyModel(id, 'acp-local')).toBeUndefined()
      workspaceId = 'original-workspace'
    }
    expect(await adapter.confirmedLegacyModel(id, 'acp-local')).toBe(b)
    profile = { ...config, env: { OPENCODE_CONFIG_CONTENT: '{}' } }
    expect(await adapter.confirmedLegacyModel(id, 'acp-local')).toBeUndefined()
    profile = config
    workingDirectory = root
    expect(await adapter.confirmedLegacyModel(id, 'acp-local')).toBeUndefined()
    workingDirectory = process.cwd()
    await store.beginDispatch({
      key: 'sending',
      provider: 'acp-local',
      model: b,
      dshSessionId: id,
      state: 'dispatch-uncertain',
      createdAt: 1,
    })
    expect(await adapter.confirmedLegacyModel(id, 'acp-local')).toBeUndefined()
    await store.clearDispatch(id, 'sending')
    await new ManagedModelTurnObservation(b, binding.agentSessionId).recordFailure(store, id, {
      ...currentBinding,
      committedPromptOrdinal: 2,
    })
    expect(await adapter.confirmedLegacyModel(id, 'acp-local')).toBeUndefined()
  } finally {
    await Promise.all([adapter.close(), otherHost.close()])
    expect(spawn).not.toHaveBeenCalled()
  }
})

it('warns on a first switch using a corroborated inline model limit, without exposing the previous usage on B', async () => {
  await usage(a, 16280, 32000).commit(store, 's', binding, a)
  const feedback = await readManagedModelFeedback(store, 's', binding, config, models)
  expect(feedback).toMatchObject({
    lastSuccessfulModel: a,
    capacityRisks: [{ model: b, lastUsed: 16280, targetSize: 12000 }],
  })
  const reading = { used: 16280, size: 32000, percent: 50.9, cost: null }
  expect(matchedManagedContextUsage(reading, b, feedback)).toBeNull()
  expect(matchedManagedContextUsage(reading, a, feedback)).toEqual(reading)
  expect(
    matchedManagedContextUsage({ ...reading, cost: { amount: 42, currency: 'USD' } }, a, feedback)?.cost,
  ).toBeNull()
  expect(matchedManagedContextUsage({ ...reading, size: 9000 }, a, feedback)).toBeNull()
  expect((await readManagedModelFeedback(store, 's', binding, config, new Set([a]))).capacityRisks).toBeUndefined()
  const changedConfig = { ...config, env: { OPENCODE_CONFIG_CONTENT: config.env.OPENCODE_CONFIG_CONTENT + ' ' } }
  expect((await readManagedModelFeedback(store, 's', binding, changedConfig, models)).capacityRisks).toBeUndefined()
  expect(
    (await readManagedModelFeedback(store, 's', binding, { ...config, command: 'other-server' }, models)).capacityRisks,
  ).toBeUndefined()
  await usage(a, 16280, 25600).commit(store, 's', { ...binding, committedPromptOrdinal: 2 }, a)
  expect((await readManagedModelFeedback(store, 's', binding, config, models)).capacityRisks).toBeUndefined()
})

it('retains the last successful model after reopening and trusts previously observed windows only inside the same binding', async () => {
  await usage(b, 200, 12000).commit(store, 's', binding, b)
  await usage(a, 14000, 32000).commit(store, 's', { ...binding, committedPromptOrdinal: 2 }, a)
  await store.dispose()
  store = createAcpSidecar({ root })
  expect(await readManagedModelFeedback(store, 's', binding)).toMatchObject({
    lastSuccessfulModel: a,
    capacityRisks: [{ model: b, lastUsed: 14000, targetSize: 12000 }],
  })
  expect(await readManagedModelFeedback(store, 's', { ...binding, bindingEpoch: 2 })).toEqual({})
  // No occupancy update was observed in this new B prompt.
  await new ManagedModelTurnObservation(b, binding.agentSessionId).commit(
    store,
    's',
    { ...binding, committedPromptOrdinal: 3 },
    b,
  )
  expect(await readManagedModelFeedback(store, 's', binding)).toEqual({ lastSuccessfulModel: b })
  await usage(a, 16000, 32000).commit(store, 's', { ...binding, committedPromptOrdinal: 4 }, a)
  expect((await readManagedModelFeedback(store, 's', binding)).capacityRisks).toEqual([
    { model: b, lastUsed: 16000, targetSize: 12000 },
  ])
})

it('keeps an already dispatched failure separate from the previous successful model through reload and explicit recovery', async () => {
  const failed = new ManagedModelTurnObservation(b, binding.agentSessionId)
  await failed.recordFailure(store, 's', binding)
  expect(await readManagedModelFeedback(store, 's', binding)).toEqual({ possiblyDelivered: true })
  await usage(a, 100, 32000).commit(store, 's', { ...binding, committedPromptOrdinal: 2 }, a)
  await failed.recordFailure(store, 's', { ...binding, committedPromptOrdinal: 3 })
  await store.dispose()
  store = createAcpSidecar({ root })
  expect(await readManagedModelFeedback(store, 's', binding)).toMatchObject({
    lastSuccessfulModel: a,
    possiblyDelivered: true,
  })
  await clearManagedModelDeliveryFailure(store, 's', { ...binding, committedPromptOrdinal: 2 })
  expect((await readManagedModelFeedback(store, 's', binding)).possiblyDelivered).toBe(true)
  await clearManagedModelDeliveryFailure(store, 's', { ...binding, committedPromptOrdinal: 3 })
  await failed.recordFailure(store, 's', { ...binding, committedPromptOrdinal: 3 })
  await clearManagedModelDeliveryFailure(store, 's', { ...binding, committedPromptOrdinal: 1 })
  expect((await readManagedModelFeedback(store, 's', binding)).possiblyDelivered).toBeUndefined()
  expect((await readManagedModelFeedback(store, 's', binding)).lastSuccessfulModel).toBe(a)
})

it('ignores usage from child sessions and discards outcomes whose actual model changed in flight', async () => {
  await usage(a, 14000, 32000, 'child').commit(store, 's', binding, a)
  expect(await readManagedModelFeedback(store, 's', binding)).toEqual({ lastSuccessfulModel: a })
  const drift = usage(b, 13000, 32000)
  drift.observe(
    { sessionId: binding.agentSessionId, update: { sessionUpdate: 'config_option_update', configOptions: [] } },
    a,
  )
  await drift.commit(store, 's', { ...binding, committedPromptOrdinal: 2 }, b)
  await usage(b, 100, 12000).commit(store, 's', { ...binding, agentSessionId: 'other' }, b)
  expect(await readManagedModelFeedback(store, 's', binding)).toEqual({ lastSuccessfulModel: a })
})

it('validates image input on the actual connection and the bound OpenCode model before sending', () => {
  const image = [{ type: 'image' as const, data: 'AA==', mimeType: 'image/png' }]
  expect(() => assertManagedModelImageInput(binding, config, b, true, image)).toThrow(/attached image/)
  expect(() => assertManagedModelImageInput(binding, config, a, false, image)).toThrow(/attached image/)
  expect(() => assertManagedModelImageInput(binding, config, a, true, image)).not.toThrow()
  expect(() => assertManagedModelImageInput(binding, config, b, false, [{ type: 'text', text: 'hello' }])).not.toThrow()
})
