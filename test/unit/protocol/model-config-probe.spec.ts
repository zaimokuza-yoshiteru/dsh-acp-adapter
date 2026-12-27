import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { AcpClientConnection } from '../../../src/protocol/v1/connection.ts'
import type { AcpProbeOptions } from '../../../src/protocol/v1/types.ts'
import { sharedTestSubprocess } from '../../fixtures/subprocess-seam-testing.ts'

const fixture = fileURLToPath(new URL('../../fixtures/model-config-probe-agent.mjs', import.meta.url))
const roots: string[] = []
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true })
})
type Event = {
  method: string
  sessionId?: string
  phase?: string
  value?: string
  overlap?: boolean
  activeWrites?: number
  rejected?: boolean
}

async function setup(env: Record<string, string> = {}) {
  const root = mkdtempSync(join(tmpdir(), 'acp-model-config-probe-'))
  roots.push(root)
  const log = join(root, 'wire.jsonl')
  return {
    spec: {
      argv: [process.execPath, fixture],
      cwd: root,
      env: { PROBE_LOG: log, ...env },
      subprocess: (await sharedTestSubprocess()).seam,
    },
    options: {
      cwd: root,
      timeoutMs: 5_000,
      eofGraceMs: 100,
      termGraceMs: 300,
      probeModelConfigOptions: true,
      probeModelConfigConcurrency: 8,
    },
    events: () =>
      readFileSync(log, 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line) as Event),
  }
}

function expectCleanup(events: Event[]) {
  const created = [
    ...new Set(
      events.filter((event) => event.method === 'session/new' && !event.rejected).map((event) => event.sessionId),
    ),
  ]
  for (const id of created) {
    expect(events.filter((event) => event.method === 'session/close' && event.sessionId === id)).toHaveLength(1)
    expect(events.filter((event) => event.method === 'session/delete' && event.sessionId === id)).toHaveLength(1)
  }
  expect(events.some((event) => event.overlap)).toBe(false)
  expect(events.some((event) => event.method === 'session/prompt')).toBe(false)
  return created
}

describe('disposable model configuration discovery', () => {
  const devin = { PROBE_AGENT_NAME: 'affogato', PROBE_AGENT_TITLE: 'Devin Agent' }

  it('publishes a detached Devin directory before any write and reorders only still-pending raw model IDs', async () => {
    const h = await setup({
      ...devin,
      PROBE_MODEL_COUNT: '236',
      PROBE_MODEL_PREFIX: 'dsh-acp:',
      PROBE_CURRENT_INDEX: '110',
      PROBE_INITIAL_CONTROLS: '1',
    })
    let preferred = 'dsh-acp:model-235'
    const publish = vi.fn<NonNullable<AcpProbeOptions['onModelCatalog']>>(() => {
      expect(h.events().map((event) => event.method)).toEqual(['initialize', 'session/new'])
    })
    const selected: string[] = []
    const result = await AcpClientConnection.probe(h.spec, {
      ...h.options,
      onModelCatalog: publish,
      getPreferredModel: () => preferred,
      onPreferredModelOptions: (id, options) => {
        expect(options[0]).toMatchObject({ currentValue: `effort-${id}` })
        selected.push(id)
        preferred = 'dsh-acp:model-117'
      },
    })
    expect(publish).toHaveBeenCalledTimes(1)
    const first = publish.mock.calls[0]![0]
    expect(first).not.toHaveProperty('cleanup')
    const model = first.configOptions?.[0]
    expect(model?.type === 'select' && model.options).toHaveLength(236)
    expect(Object.keys(first.modelConfigOptions)).toEqual(['dsh-acp:model-110'])
    expect(first.modelConfigOptions['dsh-acp:model-110']?.[0]).toMatchObject({
      currentValue: 'effort-dsh-acp:model-110',
    })
    expect(selected).toEqual(['dsh-acp:model-235', 'dsh-acp:model-117'])
    expect(Object.keys(result.modelConfigOptions ?? {})).toHaveLength(236)
    const events = h.events()
    const writes = events.filter((event) => event.phase === 'start').map((event) => event.value)
    expect(writes[0]).toBe('dsh-acp:model-235')
    expect(writes.indexOf('dsh-acp:model-117')).toBeLessThan(writes.indexOf('dsh-acp:model-50'))
    expect(writes).not.toContain('dsh-acp:model-110')
    expect(writes).toHaveLength(235)
    expect(new Set(writes).size).toBe(235)
    expect(expectCleanup(events)).toHaveLength(8)
  })

  it('never publishes a stale selection, a rejected model, or another model’s controls', async () => {
    const h = await setup({ ...devin, PROBE_REJECT_MODEL: 'model-120' })
    const selected = vi.fn()
    const rejected = vi.fn()
    const publish = vi.fn<NonNullable<AcpProbeOptions['onModelCatalog']>>()
    const result = await AcpClientConnection.probe(h.spec, {
      ...h.options,
      probeModelConfigConcurrency: 1,
      onModelCatalog: publish,
      getPreferredModel: vi.fn(() => 'model-120').mockReturnValueOnce('model-121'),
      onPreferredModelOptions: selected,
      onModelRejected: rejected,
    })
    expect(publish.mock.calls[0]![0].modelConfigOptions).toEqual({ 'model-0': [] })
    expect(selected).not.toHaveBeenCalled()
    expect(rejected).toHaveBeenCalledExactlyOnceWith('model-120')
    expect(result.modelConfigOptions?.['model-121']).toBeDefined()
    expect(result.modelConfigOptions?.['model-120']).toBeUndefined()
    expectCleanup(h.events())
  })

  it('delivers an already captured selection once without repeating completed or rejected writes', async () => {
    const h = await setup({ ...devin, PROBE_REJECT_MODEL: 'model-120' })
    let preferred = 'model-122'
    const selected: string[] = []
    await AcpClientConnection.probe(h.spec, {
      ...h.options,
      probeModelConfigConcurrency: 1,
      onModelCatalog: () => {},
      // The first write completes in the background before the user selects it.
      getPreferredModel: vi.fn((): string | undefined => preferred).mockReturnValueOnce(undefined),
      onPreferredModelOptions: (id, options) => {
        expect(options[0]).toMatchObject({ currentValue: `effort-${id}` })
        selected.push(id)
        preferred = id === 'model-122' ? 'model-1' : 'model-120'
      },
    })
    expect(selected).toEqual(['model-122', 'model-1'])
    const events = h.events()
    const writes = events.filter((event) => event.phase === 'start').map((event) => event.value)
    expect(writes.slice(0, 2)).toEqual(['model-1', 'model-122'])
    expect(writes).toHaveLength(122)
    expect(new Set(writes).size).toBe(122)
    expectCleanup(events)
  })

  it('does not spawn a probe that was cancelled before launch', async () => {
    const h = await setup(devin)
    const spawn = vi.fn(h.spec.subprocess.spawn)
    await expect(
      AcpClientConnection.probe(
        { ...h.spec, subprocess: { ...h.spec.subprocess, spawn } },
        { ...h.options, signal: AbortSignal.abort() },
      ),
    ).rejects.toMatchObject({ kind: 'aborted', probePhase: 'initialize' })
    expect(spawn).not.toHaveBeenCalled()
  })

  it('closes the probe without opening a session when cancelled as the handshake settles', async () => {
    const h = await setup(devin)
    const controller = new AbortController()
    const initialize = AcpClientConnection.prototype.initialize
    using handshake = vi.spyOn(AcpClientConnection.prototype, 'initialize').mockImplementationOnce(async function (
      this: AcpClientConnection,
      options,
    ) {
      const result = await initialize.call(this, options)
      controller.abort()
      return result
    })
    await expect(AcpClientConnection.probe(h.spec, { ...h.options, signal: controller.signal })).rejects.toMatchObject({
      kind: 'aborted',
      probePhase: 'session',
    })
    expect(handshake).toHaveBeenCalledOnce()
    expect(h.events().map((event) => event.method)).toEqual(['initialize', 'process/exit'])
  })

  it.each(['catalog', 'selection'])('stops assigning work after cancellation at %s and cleans up', async (stage) => {
    const h = await setup({ ...devin, PROBE_INITIAL_CONTROLS: '1' })
    const controller = new AbortController()
    await expect(
      AcpClientConnection.probe(h.spec, {
        ...h.options,
        signal: controller.signal,
        onModelCatalog: () => {
          if (stage === 'catalog') controller.abort()
        },
        getPreferredModel: () => 'model-122',
        onPreferredModelOptions: () => controller.abort(),
      }),
    ).rejects.toMatchObject({ kind: 'aborted', probePhase: 'session' })
    const events = h.events()
    expect(expectCleanup(events)).toHaveLength(stage === 'catalog' ? 1 : 8)
    expect(events.filter((event) => event.phase === 'start').length).toBeLessThanOrEqual(stage === 'catalog' ? 0 : 8)
  })

  it.each([
    { label: '64 distinct rows', env: { PROBE_MODEL_COUNT: '64', PROBE_DUPLICATE_MODEL: '1' }, discover: true },
    { label: 'another peer', env: { PROBE_AGENT_TITLE: 'Another Agent' }, discover: true },
    { label: 'disabled discovery', env: {}, discover: false },
  ])('keeps $label on the original path', async ({ env, discover }) => {
    const h = await setup({ ...devin, PROBE_REJECT_MODEL: 'model-34', ...env })
    const publish = vi.fn()
    const preferred = vi.fn(() => 'model-63')
    const selected = vi.fn()
    const rejected = vi.fn()
    const result = await AcpClientConnection.probe(h.spec, {
      ...h.options,
      probeModelConfigOptions: discover,
      onModelCatalog: publish,
      getPreferredModel: preferred,
      onPreferredModelOptions: selected,
      onModelRejected: rejected,
    })
    expect(publish).not.toHaveBeenCalled()
    expect(preferred).not.toHaveBeenCalled()
    expect(selected).not.toHaveBeenCalled()
    expect(rejected).not.toHaveBeenCalled()
    expect(Boolean(result.modelConfigOptions?.['model-63'])).toBe(discover)
    expectCleanup(h.events())
  })

  it.each(['absent', 'vendor-choice'])(
    'does not mutate an opaque model id with category %s during optional discovery',
    async (category) => {
      const h = await setup({ PROBE_MODEL_CATEGORY: category })
      const result = await AcpClientConnection.probe(h.spec, h.options)
      expect(result.modelConfigOptions).toBeUndefined()
      expect(result.configOptions?.[0]).toMatchObject({ id: 'model', currentValue: 'model-0' })
      expect(h.events().some((event) => event.method === 'session/set_config_option')).toBe(false)
      expect(expectCleanup(h.events())).toHaveLength(1)
    },
  )

  it('keeps reserved-namespace Agent values unchanged on the wire and in discovered snapshots', async () => {
    const h = await setup({ PROBE_MODEL_PREFIX: 'dsh-acp:', PROBE_MODEL_COUNT: '3' })
    const result = await AcpClientConnection.probe(h.spec, h.options)
    expect(Object.keys(result.modelConfigOptions ?? {})).toEqual([
      'dsh-acp:model-0',
      'dsh-acp:model-1',
      'dsh-acp:model-2',
    ])
    expect(result.modelConfigOptions?.['dsh-acp:model-2']?.[0]).toMatchObject({
      currentValue: 'effort-dsh-acp:model-2',
    })
    expect(
      h
        .events()
        .filter((event) => event.phase === 'start')
        .map((event) => event.value),
    ).toEqual(['dsh-acp:model-1', 'dsh-acp:model-2'])
    expectCleanup(h.events())
  })

  it('discovers later controls, scans all 123 models, and keeps each worker session serial', async () => {
    const h = await setup()
    const result = await AcpClientConnection.probe(h.spec, h.options)
    expect(Object.keys(result.modelConfigOptions ?? {})).toHaveLength(123)
    for (const index of [1, 33, 122]) {
      expect(
        result.modelConfigOptions?.[`model-${index}`]?.find((option) => option.id === 'thought_level'),
      ).toMatchObject({ currentValue: `effort-model-${index}` })
      expect(result.modelConfigOptions?.[`model-${index}`]?.some((option) => option.id === 'model')).toBe(false)
    }
    expect(result.modelConfigOptions?.['model-0']).toEqual([])
    const events = h.events()
    expect(expectCleanup(events)).toHaveLength(8)
    expect(events.some((event) => (event.activeWrites ?? 0) > 1)).toBe(true)
    expect(
      events.findIndex((event) => event.method === 'session/new' && event.sessionId === 'probe-session-2'),
    ).toBeGreaterThan(events.findIndex((event) => event.phase === 'end' && event.value === 'model-1'))
  })

  it('preserves the old model-variant catalog without creating unused worker sessions', async () => {
    const h = await setup({ PROBE_LEGACY: '1', PROBE_MODEL_COUNT: '266' })
    const result = await AcpClientConnection.probe(h.spec, h.options)
    expect(Object.keys(result.modelConfigOptions ?? {})).toHaveLength(266)
    expect(Object.values(result.modelConfigOptions ?? {}).every((options) => options.length === 0)).toBe(true)
    const model = result.configOptions?.find((option) => option.id === 'model')
    expect(model?.type === 'select' ? model.options : []).toHaveLength(266)
    expect(expectCleanup(h.events())).toHaveLength(1)
  })

  it('keeps rejected model results absent and cleans every successfully created session after partial failures', async () => {
    const h = await setup({
      PROBE_REJECT_MODEL: 'model-9',
      PROBE_REJECT_NEW_AT: '3',
      PROBE_REJECT_DELETE_SESSION: 'probe-session-2',
    })
    const result = await AcpClientConnection.probe(h.spec, h.options)
    expect(result.modelConfigOptions?.['model-9']).toBeUndefined()
    expect(result.modelConfigOptions?.['model-122']?.find((option) => option.id === 'thought_level')).toMatchObject({
      currentValue: 'effort-model-122',
    })
    expect(result.cleanup).toMatchObject({ close: 'done', delete: 'failed' })
    expect(expectCleanup(h.events())).toHaveLength(7)
  })

  it('rejects a mismatched response model and still cleans every worker session', async () => {
    const h = await setup({ PROBE_MISMATCH_MODEL: 'model-7' })
    await expect(AcpClientConnection.probe(h.spec, h.options)).rejects.toMatchObject({
      kind: 'protocol-error',
      message: 'ACP model configuration response did not confirm the requested model',
    })
    expect(expectCleanup(h.events())).toHaveLength(8)
  })

  it('rejects duplicate worker identities before concurrent writes can share a session', async () => {
    const h = await setup({ PROBE_DUPLICATE_NEW_AT: '3' })
    await expect(AcpClientConnection.probe(h.spec, h.options)).rejects.toMatchObject({
      kind: 'protocol-error',
      message: 'ACP returned a session ID already in use',
    })
    expect(expectCleanup(h.events())).toHaveLength(7)
  })

  it.each([
    ['auth_required', 'PROBE_AUTH_MODEL'],
    ['resource-exhausted', 'PROBE_RESOURCE_MODEL'],
  ])('propagates %s, stops further worker dispatch, and cleans known sessions', async (kind, input) => {
    const h = await setup({ PROBE_INITIAL_CONTROLS: '1', [input!]: 'model-1' })
    await expect(AcpClientConnection.probe(h.spec, h.options)).rejects.toMatchObject({ kind, probePhase: 'session' })
    const events = h.events()
    expect(events.filter((event) => event.phase === 'start').length).toBeLessThanOrEqual(8)
    expect(expectCleanup(events)).toHaveLength(8)
  })

  it('propagates authentication failure while creating optional workers before scanning models', async () => {
    const h = await setup({ PROBE_INITIAL_CONTROLS: '1', PROBE_AUTH_NEW_AT: '3' })
    await expect(AcpClientConnection.probe(h.spec, h.options)).rejects.toMatchObject({
      kind: 'auth_required',
      probePhase: 'session',
    })
    const events = h.events()
    expect(events.some((event) => event.method === 'session/set_config_option')).toBe(false)
    expect(expectCleanup(events)).toHaveLength(7)
  })

  it.each([
    ['timeout', 'PROBE_TIMEOUT_MODEL'],
    ['crash', 'PROBE_CRASH_MODEL'],
  ])('propagates a directory %s without continuing or leaving its process alive', async (kind, input) => {
    const h = await setup({ [input!]: 'model-1' })
    await expect(AcpClientConnection.probe(h.spec, { ...h.options, timeoutMs: 500 })).rejects.toMatchObject({
      kind,
      probePhase: 'session',
    })
    const events = h.events()
    expect(events.filter((event) => event.phase === 'start')).toHaveLength(1)
    expect(events.some((event) => event.method === 'process/exit')).toBe(true)
  })
})
