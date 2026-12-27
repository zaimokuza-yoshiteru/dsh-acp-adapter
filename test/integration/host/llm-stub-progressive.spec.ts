import { tmpdir } from 'node:os'
import { createInterface } from 'node:readline'
import { PassThrough } from 'node:stream'
import { setImmediate } from 'node:timers/promises'
import { expect, it, vi } from 'vitest'
import { acpProbeConfigKey } from '../../../src/contract/agent-config.ts'
import { acpDeclaredModelRoute } from '../../../src/contract/model-selection.ts'
import { ProfileModelCatalog } from '../../../src/host/composition/profile-models.ts'
import { AcpStubAdapter } from '../../../src/host/composition/llm-stub.ts'
import { AcpClientConnection } from '../../../src/protocol/v1/connection.ts'
import type { AcpProbeResult } from '../../../src/protocol/v1/types.ts'

const provider = 'acp-custom'
const config = { name: 'Devin', command: 'fixture', args: ['acp'], env: {}, runtime: 'devin' } as const
const key = acpProbeConfigKey(config)
const preferred = 'dsh-acp:current-config'
const route = acpDeclaredModelRoute(preferred)
const choice = (value: string) => ({ name: value, value })
const modelOption = (currentValue: string, ids: string[]) => ({
  type: 'select' as const,
  id: 'model',
  category: 'model',
  name: 'Model',
  currentValue,
  options: ids.map(choice),
})
const speed = {
  type: 'select',
  id: 'speed',
  name: 'Speed',
  currentValue: 'standard',
  options: ['standard', 'fast'].map(choice),
}
const reasoning = (currentValue: string) => ({
  type: 'select' as const,
  id: 'thought_level',
  name: 'Reasoning',
  currentValue,
  options: ['low', 'high'].map(choice),
})

// The fixture omits cleanup capabilities so the SDK probe uses a single session.
// Pause that session at specific config writes without relying on process startup time.
function directory(count = 65, title = 'Devin Agent', rejectPreferred = false) {
  const ids = [...Array.from({ length: count - 1 }, (_, index) => 'model-' + index), preferred]
  const writes: string[] = []
  const methods: string[] = []
  const gates = Array.from({ length: 3 }, () => ({
    requested: Promise.withResolvers<string>(),
    release: Promise.withResolvers<void>(),
  }))
  const spawn = vi.fn(() => {
    const stdin = new PassThrough()
    const stdout = new PassThrough()
    const done = Promise.withResolvers<{ exitCode: number; signal: null }>()
    const exit = () => {
      stdout.end()
      done.resolve({ exitCode: 0, signal: null })
    }
    const peer = createInterface({ input: stdin })
    peer.once('close', exit)
    peer.on('line', async (line) => {
      const { method, id, params } = JSON.parse(line)
      methods.push(method)
      const send = (result: unknown) => stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n')
      if (method === 'initialize') {
        send({
          protocolVersion: 1,
          agentInfo: { name: 'affogato', title, version: '3000.16.16' },
          agentCapabilities: {},
        })
        return
      }
      const currentValue = method === 'session/new' ? ids[0]! : params.value
      if (method === 'session/set_config_option') {
        const gate = gates[writes.length]
        writes.push(currentValue)
        if (gate) {
          gate.requested.resolve(currentValue)
          await gate.release.promise
        }
      }
      if (rejectPreferred && currentValue === preferred) {
        stdout.write(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32602, message: 'Unknown model' } }) + '\n')
        return
      }
      const controls =
        currentValue === ids[0] ? [speed, reasoning('high')] : currentValue === preferred ? [reasoning('low')] : []
      send({ sessionId: 'probe', configOptions: [modelOption(currentValue, ids), ...controls] })
    })
    return {
      stdin,
      stdout,
      stderr: new PassThrough(),
      done: done.promise,
      terminate: exit,
      waitForExit: () => done.promise.then(() => true),
    }
  })
  const stub = new AcpStubAdapter({
    agents: () => new Map([[provider, config]]),
    subprocess: { ok: true, seam: { spawn, resolveExecutable: async (command) => command } },
    probeOptions: { cwd: tmpdir() },
  })
  const finish = () => gates.forEach((gate) => gate.release.resolve())
  return { stub, ids, methods, writes, spawn, gates, finish }
}

it('shares the complete Devin directory before writes finish and publishes only confirmed model controls', async () => {
  const { stub, ids, methods, writes, spawn, gates, finish } = directory()
  const completed = Promise.withResolvers<void>()
  const changed = vi.fn(() => {
    if (!stub.probeInFlight(provider, key)) completed.resolve()
  })
  const listing = Promise.all([stub.listModels(provider, changed), stub.listModels(provider)])
  try {
    await gates[0]!.requested.promise
    const first = stub.probeSnapshot(provider)?.result
    if (first?.kind !== 'ok') throw new Error('No initial model directory')
    expect(first.cleanup).toBeUndefined()
    expect(first.modelConfigOptions).toEqual({ 'model-0': [speed, reasoning('high')] })
    const [models, concurrent] = await listing
    expect(models.map((model) => model.id)).toEqual(ids.map(acpDeclaredModelRoute))
    expect(concurrent).toEqual(models)
    expect(stub.probeInFlight(provider, key)).toBe(true)
    expect(stub.configOptionsForModel(provider, route)).toBeUndefined()
    expect(stub.configOptionsForModel(provider, 'model-1')).toBeUndefined()
    stub.preferModel(provider, route)
    gates[0]!.release.resolve()
    expect(await gates[1]!.requested.promise).toBe(preferred)
    expect(stub.configOptionsForModel(provider, route)).toBeUndefined()
    gates[1]!.release.resolve()
    await gates[2]!.requested.promise
    expect(changed).toHaveBeenCalledOnce()
    expect(stub.configOptionsForModel(provider, route)).toEqual([reasoning('low')])
    expect(stub.configOptionsForModel(provider, 'model-2')).toBeUndefined()
    expect(stub.probeInFlight(provider, key)).toBe(true)
    expect(await stub.listModels(provider)).toEqual(models)
    finish()
    await completed.promise
    expect(changed).toHaveBeenCalledTimes(2)
    expect(stub.probeInFlight(provider, key)).toBe(false)
    expect(stub.probeSnapshot(provider)?.result).toMatchObject({
      kind: 'ok',
      cleanup: { close: 'not-advertised', delete: 'not-advertised' },
    })
    expect(stub.configOptionsForModel(provider, route)).toEqual([reasoning('low')])
    expect(stub.configOptionsForModel(provider, 'model-2')).toEqual([])
    expect(stub.configOptionsForModel(provider, 'model-0')).toEqual([speed, reasoning('high')])
    expect(writes).toHaveLength(ids.length - 1)
    expect(new Set(writes)).toEqual(new Set(ids.slice(1)))
    expect(spawn).toHaveBeenCalledOnce()
    expect(methods).not.toContain('session/prompt')
  } finally {
    finish()
    await stub.close()
  }
})

it.each([
  [64, 'Devin Agent'],
  [65, 'Other Agent'],
] as const)('keeps the existing complete-probe path for %i choices from %s', async (count, title) => {
  const { stub, gates, finish } = directory(count, title)
  const listing = stub.listModels(provider)
  try {
    await gates[0]!.requested.promise
    expect(stub.probeSnapshot(provider)).toBeUndefined()
    expect(stub.probeInFlight(provider, key)).toBe(true)
  } finally {
    finish()
  }
  expect(await listing).toHaveLength(count)
  expect(stub.probeInFlight(provider, key)).toBe(false)
  expect(stub.configOptionsForModel(provider, route)).toEqual([reasoning('low')])
})

it.each(['success', 'failure'] as const)(
  'discards a late %s after invalidating a background probe for the same launch',
  async (outcome) => {
    const { stub, finish, spawn } = directory()
    finish()
    const previous = Promise.withResolvers<AcpProbeResult>()
    const release = Promise.withResolvers<void>()
    const probe = AcpClientConnection.probe.bind(AcpClientConnection)
    // The old transport has finished all RPCs before invalidation, but its final result is still queued.
    const spy = vi.spyOn(AcpClientConnection, 'probe').mockImplementationOnce(async (...args) => {
      const result = await probe(...args)
      previous.resolve(result)
      await release.promise
      if (outcome === 'failure') throw new Error('Previous connection failed')
      return result
    })
    try {
      const changed = vi.fn()
      await stub.listModels(provider, changed)
      const old = await previous.promise
      expect(stub.probeInFlight(provider, key)).toBe(true)
      stub.invalidateProbe(provider)
      expect(stub.probeSnapshot(provider)).toBeUndefined()
      expect(stub.configOptionsForModel(provider, 'model-0')).toBeUndefined()
      spy.mockResolvedValueOnce({
        ...old,
        configOptions: [modelOption('updated', ['updated']), reasoning('low')],
        modelConfigOptions: { updated: [reasoning('low')] },
      })
      const current = await stub.listModels(provider)
      expect(current.map((model) => model.id)).toEqual(['updated'])
      const snapshot = stub.probeSnapshot(provider)
      expect(snapshot?.result.kind).toBe('ok')
      expect(stub.probeInFlight(provider, key)).toBe(false)
      changed.mockClear()
      release.resolve()
      await setImmediate()
      expect(changed).not.toHaveBeenCalled()
      expect(stub.probeSnapshot(provider)).toEqual(snapshot)
      expect(await stub.listModels(provider)).toEqual(current)
      expect(stub.configOptionsForModel(provider, 'model-0')).toBeUndefined()
      expect(stub.configOptionsForModel(provider, 'updated')).toEqual([reasoning('low')])
      expect(spy).toHaveBeenCalledTimes(2)
      expect(spawn).toHaveBeenCalledOnce()
    } finally {
      release.resolve()
      spy.mockRestore()
      await stub.close()
    }
  },
)

it.each(['active', 'invalidated'] as const)(
  'waits for the %s probe on close without publishing or scheduling more writes',
  async (state) => {
    const { stub, writes, gates, finish } = directory()
    const changed = vi.fn()
    const listing = stub.listModels(provider, changed)
    try {
      await gates[0]!.requested.promise
      await listing
      if (state === 'invalidated') stub.invalidateProbe(provider)
      const closed = vi.fn()
      const closing = stub.close().then(closed)
      await setImmediate()
      expect(closed).not.toHaveBeenCalled()
      expect(stub.probeSnapshot(provider)).toBeUndefined()
      finish()
      await closing
      expect(writes).toEqual(['model-1'])
      expect(changed).not.toHaveBeenCalled()
      expect(stub.probeSnapshot(provider)).toBeUndefined()
      expect(stub.configOptions(provider)).toBeUndefined()
    } finally {
      finish()
      await stub.close()
    }
  },
)

it('finishes discovery even if a picker listener fails during a preferred model update', async () => {
  const { stub, gates, finish } = directory()
  const completed = Promise.withResolvers<void>()
  const changed = vi.fn(() => {
    if (!stub.probeInFlight(provider, key)) completed.resolve()
    throw new Error('Picker closed')
  })
  try {
    const listing = stub.listModels(provider, changed)
    await gates[0]!.requested.promise
    await listing
    stub.preferModel(provider, route)
    finish()
    await completed.promise
    expect(changed).toHaveBeenCalledTimes(2)
    expect(stub.probeSnapshot(provider)?.result.kind).toBe('ok')
    expect(stub.configOptionsForModel(provider, 'model-2')).toEqual([])
  } finally {
    finish()
    await stub.close()
  }
})

it.each([false, true])(
  'only waits for a selected model before dispatch, without blocking the catalog or another window (reject=%s)',
  async (reject) => {
    const { stub, gates, finish, ids, spawn } = directory(65, 'Devin Agent', reject)
    const modelConfig = { ...config, args: ['acp'], defaultReasoningEffort: 'high' }
    const catalog = new ProfileModelCatalog(
      'custom',
      () => modelConfig,
      () => stub,
      () => undefined,
      () => undefined,
      () => key,
      () => {},
    )
    try {
      await catalog.listModels(provider)
      await gates[0]!.requested.promise
      const rows = await Promise.all(ids.map((id) => catalog.resolveModel(provider, acpDeclaredModelRoute(id))))
      expect(rows).toHaveLength(65)
      expect(rows.at(-1)?.reasoning).toBeUndefined()
      const generation = catalog.currentProbeGeneration()!
      const cancel = new AbortController()
      const interrupted = catalog.resolveModelForGeneration(provider, route, generation, cancel.signal)
      const settled = vi.fn()
      const prepared = catalog.resolveModelForGeneration(provider, route, generation).then((r) => {
        settled()
        return r
      })
      await setImmediate()
      cancel.abort()
      await expect(interrupted).rejects.toMatchObject({ name: 'AbortError' })
      gates[0]!.release.resolve()
      expect(await gates[1]!.requested.promise).toBe(preferred)
      expect(settled).not.toHaveBeenCalled()
      gates[1]!.release.resolve()
      await gates[2]!.requested.promise
      const answer = await prepared
      expect(answer.reasoning?.defaultEffort).toBe(reject ? undefined : 'high')
      expect(stub.probeInFlight(provider, key)).toBe(true)
      expect(spawn).toHaveBeenCalledOnce()
    } finally {
      finish()
      await catalog.close()
    }
  },
)
