import { describe, expect, it, vi } from 'vitest'
import type * as acp from '@agentclientprotocol/sdk'
import { convergeConfig } from '../../../src/host/composition/profile-models.ts'
import { AcpSessionRuntime } from '../../../src/runtime/session/session-runtime.ts'

type SelectOption = Extract<acp.SessionConfigOption, { type: 'select' }>

function selectOption(
  id: string,
  category: string,
  currentValue: string,
  values: readonly string[],
): SelectOption {
  return {
    id,
    name: id,
    category,
    type: 'select',
    currentValue,
    options: values.map(value => ({ value, name: value })),
  }
}

function opencodeFallbackCatalog(): SelectOption[] {
  return [
    selectOption('model', 'model', 'opencode/claude-opus-5-6', [
      'opencode/claude-opus-5-6',
      'opencode/muse-ember-1.1-free',
    ]),
  ]
}

function opencodeGoCatalog(current = 'opencode-go/deepseek-v4.1-flash'): SelectOption[] {
  return [
    selectOption('model', 'model', current, [
      'opencode-go/deepseek-v4.1-flash',
      'opencode-go/muse-ember-1.1',
    ]),
  ]
}

/**
 * Regression for the 2026-12-24 failures in session-c17194a7: OpenCode 2.6.6
 * answered ACP session/new with the bundled opencode/* fallback catalog about
 * 5.7 s after spawn, then pushed the workspace opencode-go/* catalog through a
 * config_option_update notification about 10 s later. The adapter rejected
 * the still-loading route with ACP_CONFIG_UNSUPPORTED and closed the process
 * before that notification could arrive.
 */
describe('ACP configuration readiness', () => {
  it('waits for the workspace catalog pushed after session/new before judging the route', async () => {
    const runtime = {
      configOptions: opencodeFallbackCatalog(),
      setConfigOption: vi.fn(),
      waitForModelSelectable: vi.fn(async function (
        this: { configOptions: SelectOption[] },
        _model: string,
        _timeoutMs: number,
        _signal?: AbortSignal,
      ) {
        // Simulates the later config_option_update notification.
        this.configOptions = opencodeGoCatalog()
        return true
      }),
    }

    await convergeConfig(runtime as never, { model: 'opencode-go/deepseek-v4.1-flash' })

    expect(runtime.waitForModelSelectable).toHaveBeenCalledTimes(1)
    expect(runtime.waitForModelSelectable.mock.calls[0]?.[0]).toBe('opencode-go/deepseek-v4.1-flash')
    // The pushed catalog already selected the requested model: no switch, no substitution.
    expect(runtime.setConfigOption).not.toHaveBeenCalled()
  })

  it('selects the configured model after the real Go catalog arrives', async () => {
    const runtime = {
      configOptions: opencodeFallbackCatalog(),
      setConfigOption: vi.fn(async function (this: { configOptions: SelectOption[] }, _id: string, value: string) {
        this.configOptions = opencodeGoCatalog(value)
      }),
      waitForModelSelectable: vi.fn(async function (this: { configOptions: SelectOption[] }) {
        this.configOptions = opencodeGoCatalog('opencode-go/muse-ember-1.1')
        return true
      }),
    }

    await convergeConfig(runtime as never, { model: 'opencode-go/deepseek-v4.1-flash' })

    expect(runtime.waitForModelSelectable).toHaveBeenCalledTimes(1)
    expect(runtime.setConfigOption).toHaveBeenCalledTimes(1)
    expect(runtime.setConfigOption).toHaveBeenCalledWith('model', 'opencode-go/deepseek-v4.1-flash', undefined)
  })

  it('still rejects a genuinely unavailable model after the bounded wait', async () => {
    const runtime = {
      configOptions: opencodeFallbackCatalog(),
      setConfigOption: vi.fn(),
      waitForModelSelectable: vi.fn(async () => false),
    }

    await expect(
      convergeConfig(runtime as never, { model: 'opencode-go/missing-model' }),
    ).rejects.toMatchObject({
      code: 'ACP_CONFIG_UNSUPPORTED',
      message: 'ACP session does not allow model "opencode-go/missing-model"',
    })
    expect(runtime.waitForModelSelectable).toHaveBeenCalledTimes(1)
    expect(runtime.setConfigOption).not.toHaveBeenCalled()
  })

  it('does not wait for the legacy agent-current-configuration pseudo route', async () => {
    const runtime = {
      configOptions: opencodeFallbackCatalog(),
      setConfigOption: vi.fn(),
      waitForModelSelectable: vi.fn(async () => false),
    }
    await convergeConfig(runtime as never, { model: 'opencode/claude-opus-5-6' })
    expect(runtime.waitForModelSelectable).not.toHaveBeenCalled()
  })

  it('honors cancellation while waiting for the catalog', async () => {
    const controller = new AbortController()
    const runtime = {
      configOptions: opencodeFallbackCatalog(),
      setConfigOption: vi.fn(),
      waitForModelSelectable: vi.fn(async (_model: string, _timeout: number, signal?: AbortSignal) => {
        controller.abort()
        signal?.throwIfAborted()
        return false
      }),
    }
    await expect(
      convergeConfig(runtime as never, { model: 'opencode-go/deepseek-v4.1-flash', signal: controller.signal }),
    ).rejects.toThrow()
    expect(runtime.setConfigOption).not.toHaveBeenCalled()
  })
})

describe('AcpSessionRuntime.waitForModelSelectable', () => {
  function runtimeWith(configOptions: SelectOption[]) {
    const runtime = Object.create(AcpSessionRuntime.prototype) as {
      configSnapshot: readonly acp.SessionConfigOption[] | undefined
      waitForModelSelectable: AcpSessionRuntime['waitForModelSelectable']
    }
    runtime.configSnapshot = configOptions
    return runtime
  }

  it('resolves when a later config snapshot advertises the requested model', async () => {
    const runtime = runtimeWith(opencodeFallbackCatalog())
    setTimeout(() => {
      runtime.configSnapshot = opencodeGoCatalog()
    }, 40)
    expect(await runtime.waitForModelSelectable('opencode-go/deepseek-v4.1-flash', 2000)).toBe(true)
    expect(await runtime.waitForModelSelectable('opencode-go/muse-ember-1.1', 20)).toBe(true)
  })

  it('returns false on timeout and throws promptly on abort', async () => {
    const runtime = runtimeWith(opencodeFallbackCatalog())
    expect(await runtime.waitForModelSelectable('opencode-go/missing-model', 40)).toBe(false)

    const controller = new AbortController()
    setTimeout(() => controller.abort(), 30)
    const started = Date.now()
    await expect(
      runtime.waitForModelSelectable('opencode-go/missing-model', 5000, controller.signal),
    ).rejects.toThrow()
    expect(Date.now() - started).toBeLessThan(1000)
  })
})


