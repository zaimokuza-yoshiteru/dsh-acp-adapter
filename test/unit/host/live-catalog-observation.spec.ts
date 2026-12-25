import { afterEach, describe, expect, it, vi } from 'vitest'
import type * as acp from '@agentclientprotocol/sdk'
import { AcpStubAdapter } from '../../../src/host/composition/llm-stub.ts'
import { ProfileModelCatalog } from '../../../src/host/composition/profile-models.ts'
import { AcpClientConnection } from '../../../src/protocol/v1/connection.ts'
import type { AcpProbeResult } from '../../../src/protocol/v1/types.ts'

type SelectOption = Extract<acp.SessionConfigOption, { type: 'select' }>

function selectOption(id: string, currentValue: string, values: readonly string[]): SelectOption {
  return {
    id,
    name: id,
    category: 'model',
    type: 'select',
    currentValue,
    options: values.map(value => ({ value, name: value })),
  }
}

const config = { name: 'OpenCode', command: 'opencode', args: ['acp'], env: {} }
const subprocess = { ok: true as const, seam: undefined as never }

const fallbackOptions: readonly acp.SessionConfigOption[] = [
  selectOption('model', 'opencode/muse-ember-1.1-free', [
    'opencode/muse-ember-1.1-free',
    'opencode/claude-opus-5-6',
  ]),
]
const goOptions: readonly acp.SessionConfigOption[] = [
  selectOption('model', 'opencode-go/deepseek-v4.1-flash', [
    'opencode-go/deepseek-v4.1-flash',
    'opencode-go/muse-ember-1.1',
  ]),
]

function probeResult(configOptions: readonly acp.SessionConfigOption[]): AcpProbeResult {
  return {
    sessionId: 'probe-session',
    cleanup: { close: 'not-advertised', delete: 'not-advertised' },
    agentInfo: { name: 'OpenCode', version: '2.6.6' },
    agentCapabilities: {},
    protocolVersion: 1,
    authMethods: [],
    modes: undefined,
    configOptions: [...configOptions],
    stderrTail: [],
  }
}

afterEach(() => vi.restoreAllMocks())

function adapter() {
  return new AcpStubAdapter({
    agents: () => new Map([['acp-opencode', config]]),
    subprocess,
  })
}

describe('live workspace catalog observation', () => {
  it('replaces the temp-directory fallback catalog with the models a real workspace session advertised', async () => {
    // The disposable probe in os.tmpdir() only sees the bundled opencode provider.
    const probe = vi.spyOn(AcpClientConnection, 'probe').mockResolvedValue(probeResult(fallbackOptions))
    const stub = adapter()

    expect((await stub.listModels('acp-opencode')).map(model => model.id)).toEqual([
      'opencode/muse-ember-1.1-free',
      'opencode/claude-opus-5-6',
    ])
    expect(probe).toHaveBeenCalledTimes(1)

    // session/new (or config_option_update) from the real default-workspace session.
    expect(stub.observeLiveCatalog('acp-opencode', goOptions)).toBe(true)
    expect((await stub.listModels('acp-opencode')).map(model => model.id)).toEqual([
      'opencode-go/deepseek-v4.1-flash',
      'opencode-go/muse-ember-1.1',
    ])
    // Observed catalog is served without spawning another probe, and does not mix in opencode/* routes.
    expect(probe).toHaveBeenCalledTimes(1)
    expect(stub.configOptions('acp-opencode')?.find(option => option.id === 'model')?.currentValue)
      .toBe('opencode-go/deepseek-v4.1-flash')
  })

  it('keeps the probe result when an observation has no explicit model selector', async () => {
    vi.spyOn(AcpClientConnection, 'probe').mockResolvedValue(probeResult(fallbackOptions))
    const stub = adapter()
    await stub.listModels('acp-opencode')

    expect(stub.observeLiveCatalog('acp-opencode', [])).toBe(false)
    expect(stub.observeLiveCatalog('acp-opencode', undefined)).toBe(false)
    expect((await stub.listModels('acp-opencode')).map(model => model.id)).toEqual([
      'opencode/muse-ember-1.1-free',
      'opencode/claude-opus-5-6',
    ])
  })

  it('keeps the live observation across a picker re-check and ignores unknown providers', async () => {
    vi.spyOn(AcpClientConnection, 'probe').mockResolvedValue(probeResult(fallbackOptions))
    const stub = adapter()
    await stub.listModels('acp-opencode')
    expect(stub.observeLiveCatalog('acp-opencode', goOptions)).toBe(true)
    expect(stub.observeLiveCatalog('acp-unknown', goOptions)).toBe(false)

    // An explicit health re-check clears the temp-directory probe cache, not
    // the real workspace catalog the live session already advertised.
    stub.invalidateProbe('acp-opencode')
    expect((await stub.listModels('acp-opencode')).map(model => model.id)).toEqual([
      'opencode-go/deepseek-v4.1-flash',
      'opencode-go/muse-ember-1.1',
    ])
  })

  it('notifies the profile catalog discovery listeners and exposes the observed models to listModels', async () => {
    vi.spyOn(AcpClientConnection, 'probe').mockResolvedValue(probeResult(fallbackOptions))
    const stub = adapter()
    const catalog = new ProfileModelCatalog(
      'opencode',
      () => config,
      () => stub,
      () => 'en',
      () => undefined,
      () => 'generation-1',
    )
    const listener = vi.fn()
    catalog.subscribeDiscoveryChanges(listener)

    expect(catalog.observeLiveCatalog('acp-opencode', goOptions)).toBe(true)
    expect(listener).toHaveBeenCalledTimes(1)
    expect((await catalog.listModels('acp-opencode')).map(model => model.id)).toEqual([
      'opencode-go/deepseek-v4.1-flash',
      'opencode-go/muse-ember-1.1',
    ])
  })
})
