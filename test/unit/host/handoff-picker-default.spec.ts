import { AsyncLocalStorage } from 'node:async_hooks'
import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HandoffPickerDefault } from '../../../src/host/handoff/picker-default.ts'
import { selectSessionModel } from '../../../src/host/composition/session-model-selection.ts'
import { ACP_AGENT_MANAGED_MODEL_ID } from '../../../src/contract/model-selection.ts'
import type { AcpHandoffTarget } from '../../../src/contract/handoff.ts'

const source = { provider: 'native', model: 'source' }
const target = { provider: 'acp-agent', model: 'selected' }
const initial = { provider: 'native', model: 'preferred' }

function fixture(
  used = source,
  canSwitchNamedModel = () => false,
  confirmedManagedModel?: () => Promise<string | undefined>,
) {
  const listeners = new Map<string, (...args: unknown[]) => void>()
  const notify = (name: string, ...args: unknown[]) => listeners.get(name)?.(...args)
  const nativeWrite = new AsyncLocalStorage<boolean>()
  let value = initial,
    revision = 7
  const setDefault = (next: typeof initial) => {
    if (value.provider === next.provider && value.model === next.model) return
    value = next
    revision++
    nativeWrite.run(true, () => notify('settings/document-updated', 'default', revision))
  }
  const settings = {
    describe: () => [{ ns: 'default', revision, value, user: value }],
    replace: vi.fn(async (_ns: string, previous: typeof initial, expected: number) => {
      expect(nativeWrite.getStore()).toBeUndefined()
      expect(expected).toBe(revision)
      setDefault(previous)
    }),
  }
  function open(id: string, selected: AcpHandoffTarget, blank = false) {
    const events: { type: string }[] = []
    const session = {
      id,
      header: { id },
      get seq() {
        return events.length
      },
      requestHeader: () => (blank ? undefined : { config: used }),
    }
    let selection = selected
    const model = {
      current: () => selection,
      select: (next: AcpHandoffTarget) => {
        selection = next
        notify('session/event', session, { type: 'model/selection', data: next })
      },
    }
    return {
      id,
      session,
      model,
      status: 'idle',
      events,
      inbox: { nextTurn: [] as string[], nextStep: [] as string[] },
      runMaintenance: (task: (signal: AbortSignal) => Promise<void>) => task(new AbortController().signal),
    }
  }
  const first = open('source-session', target)
  const blank = open('blank-session', initial, true)
  const agents = new Map([first, blank].map((a) => [a.id, a]))
  const duringRead = vi.fn()
  const services = {
    settings,
    llm: {
      listModels: () => [{ id: source.model }, { id: target.model }],
      resolveCallConfig: vi.fn(async () => source),
    },
    sessions: { get: (id: string) => agents.get(id)?.session, flush: vi.fn(async () => {}) },
    agentPresets: { presetForSession: () => 'standard' },
    workspaceRegistry: { archivedSessionIds: [] as string[] },
    sessionController: { resolveAgent: (id: string) => ({ agent: agents.get(id) }) },
    sessionQuery: {
      observeSession: (id: string) => {
        const { session, events } = agents.get(id)!
        return {
          header: session.header,
          cursor: events.length - 1,
          data: {
            readEvents: async (from: number, to: number) => {
              duringRead(from, to)
              return events.slice(from, to)
            },
          },
          [Symbol.dispose]() {},
        }
      },
    },
    agents: { get: (id: string) => agents.get(id) },
    configEditor: { entries: () => [{ options: { name: '@deepseek-ai/dsh-agent-default-model', id: 'default' } }] },
  }
  let close!: () => void
  const ctx = {
    effect: (start: () => () => void) => {
      close = start()
    },
    logger: { warn: vi.fn() },
    on: (name: string, listener: (...a: unknown[]) => void) => listeners.set(name, listener),
    get: (key: keyof typeof services) => services[key],
  } as unknown as Context
  const owner = new HandoffPickerDefault(ctx, (p) => p.startsWith('acp-'), canSwitchNamedModel, confirmedManagedModel)
  first.model.select(target)
  return {
    setDefault,
    close,
    first,
    blank,
    duringRead,
    services,
    selectBlank: (authorize = () => {}) => owner.selectBlank(blank.id, target, authorize),
    read: () => value,
    settings,
    notify,
    disposeSecond: () => {
      const second = agents.get('other-session')!
      agents.delete(second.id)
      nativeWrite.run(true, () => notify('session/disposed', second.session))
    },
    model: first.model,
    pickInSecondWindow: (next: typeof target) => {
      const second = open('other-session', next)
      agents.set(second.session.id, second)
      second.model.select(next)
      return () => owner.restore(second.session.id, source, next, () => {})
    },
    restore: (selection = target, authorize = () => {}, from = used) =>
      owner.restore('source-session', from, selection, authorize),
  }
}

const sameAgentSource = { provider: target.provider, model: source.model }

it.each([false, true])(
  'keeps default C when a chat using A cannot switch to B on the same Agent (late save=%s)',
  async (late) => {
    const f = fixture(sameAgentSource)
    if (!late) f.setDefault(target)
    await f.restore()
    if (late) f.setDefault(target)
    expect(f.model.current()).toEqual(sameAgentSource)
    await vi.waitFor(() => expect(f.read()).toEqual(initial))
    expect(f.settings.replace).toHaveBeenCalledExactlyOnceWith('default', initial, 8)
  },
)

it('does not roll back a supported same-Agent switch, even if support arrives during validation', async () => {
  for (const initiallySupported of [true, false]) {
    let supported = initiallySupported
    const f = fixture(sameAgentSource, () => supported)
    f.setDefault(target)
    f.services.llm.resolveCallConfig.mockImplementationOnce(async () => {
      supported = true
      return source
    })
    await expect(f.restore()).rejects.toMatchObject({ code: 'session/agent-busy' })
    expect(f.model.current()).toEqual(target)
    expect(f.read()).toEqual(target)
    expect(f.settings.replace).not.toHaveBeenCalled()
  }
})

it('rejects a fabricated source or withdrawn permission without touching the chat or default', async () => {
  const f = fixture(sameAgentSource)
  f.setDefault(target)
  await expect(f.restore(target, () => {}, { ...sameAgentSource, model: 'unrelated' })).rejects.toMatchObject({
    code: 'session/agent-busy',
  })
  await expect(
    f.restore(target, () => {
      throw new Error('revoked')
    }),
  ).rejects.toThrow('revoked')
  expect(f.model.current()).toEqual(target)
  expect(f.read()).toEqual(target)
  expect(f.settings.replace).not.toHaveBeenCalled()
})

it('restores only a verified named model for a same-Agent legacy route', async () => {
  const used = { ...sameAgentSource, model: ACP_AGENT_MANAGED_MODEL_ID }
  const receipt = vi.fn(async () => sameAgentSource.model)
  const f = fixture(used, () => false, receipt)
  f.setDefault(target)
  receipt.mockResolvedValueOnce('other')
  await expect(f.restore(target, () => {}, sameAgentSource)).rejects.toMatchObject({ code: 'session/agent-busy' })
  expect(f.settings.replace).not.toHaveBeenCalled()
  await f.restore(target, () => {}, sameAgentSource)
  expect(f.model.current()).toEqual(sameAgentSource)
  expect(f.read()).toEqual(initial)
})

it('refuses a later picker operation that ends on the same model during discovery', async () => {
  const f = fixture(sameAgentSource)
  f.setDefault(target)
  f.services.llm.resolveCallConfig.mockImplementationOnce(async () => {
    f.first.events.push({ type: 'model/selection' }, { type: 'model/selection' })
    return source
  })
  await expect(f.restore()).rejects.toMatchObject({ code: 'session/agent-busy' })
  expect(f.model.current()).toEqual(target)
  expect(f.settings.replace).not.toHaveBeenCalled()
})

it.each(['archived', 'new selection'] as const)('does not use a stale late default after %s', async (change) => {
  const f = fixture(sameAgentSource)
  await f.restore()
  if (change === 'archived') f.services.workspaceRegistry.archivedSessionIds.push(f.first.id)
  else selectSessionModel(f.first as unknown as Agent, initial)
  f.setDefault(target)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.settings.replace).not.toHaveBeenCalled()
})

it.each([false, true])('preserves a distinct profile default when the picker write settles late=%s', async (late) => {
  const f = fixture()
  if (!late) f.setDefault(target)
  await f.restore()
  if (late) f.setDefault(target)
  expect(f.model.current()).toEqual(source)
  await vi.waitFor(() => expect(f.read()).toEqual(initial))
  expect(f.settings.replace).toHaveBeenCalledTimes(1)
})

it('restores the source selection while preserving an intervening preference or another session’s selection', async () => {
  for (const concurrentPicker of [false, true]) {
    const f = fixture()
    f.setDefault(target)
    if (concurrentPicker)
      f.notify(
        'session/event',
        { header: {}, requestHeader: () => undefined },
        { type: 'model/selection', data: initial },
      )
    f.setDefault({ provider: 'elsewhere', model: 'chosen' })
    await f.restore()
    expect(f.model.current()).toEqual(source)
    expect(f.read()).toEqual({ provider: 'elsewhere', model: 'chosen' })
    expect(f.settings.replace).not.toHaveBeenCalled()
  }
})

it.each([false, true])(
  'preserves the original default for two simultaneous cross-provider picks, first write persisted=%s',
  async (persisted) => {
    const f = fixture()
    const second = { provider: 'acp-second', model: 'two' }
    if (persisted) f.setDefault(target)
    const restoreSecond = f.pickInSecondWindow(second)
    await restoreSecond()
    if (!persisted) f.setDefault(target)
    await f.restore()
    f.setDefault(second)
    await vi.waitFor(() => expect(f.read()).toEqual(initial))
    expect(f.settings.replace).toHaveBeenCalledTimes(1)
  },
)

it.each(['same window', 'other window'])(
  'retains the profile baseline through a delayed compensation and a second pick in the %s',
  async (window) => {
    const f = fixture()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const save = f.settings.replace.getMockImplementation()!
    f.settings.replace.mockImplementationOnce(async (...args) => {
      started.resolve()
      await release.promise
      await save(...args)
    })
    await f.restore()
    f.setDefault(target)
    await started.promise
    const second = { provider: 'acp-second', model: 'two' }
    if (window === 'same window') {
      f.model.select(second)
      await f.restore(second)
    } else await f.pickInSecondWindow(second)()
    release.resolve()
    await vi.waitFor(() => expect(f.read()).toEqual(initial))
    f.setDefault(second)
    await vi.waitFor(() => expect(f.read()).toEqual(initial))
    expect(f.model.current()).toEqual(source)
    expect(f.settings.replace.mock.calls.map(([, , rev]) => rev)).toEqual([8, 10])
  },
)

it.each(['settings page', 'other window'])(
  'preserves a later intentional default from the %s when compensation conflicts',
  async (from) => {
    const f = fixture()
    const started = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    f.settings.replace.mockImplementationOnce(async (_ns, _value, expected) => {
      started.resolve()
      await release.promise
      expect(f.settings.describe()[0]!.revision).not.toBe(expected)
      throw Object.assign(new Error('later preference'), { code: 'SETTINGS_CONFLICT' })
    })
    f.setDefault(target)
    const restoring = f.restore()
    await started.promise
    const explicit = { provider: 'native', model: 'intentional' }
    if (from === 'other window')
      f.notify(
        'session/event',
        { header: {}, requestHeader: () => undefined },
        { type: 'model/selection', data: explicit },
      )
    f.setDefault(explicit)
    release.resolve()
    await restoring
    expect(f.read()).toEqual(explicit)
    expect(f.settings.replace).toHaveBeenCalledOnce()
  },
)

it.each(['disabled', 'access revoked'])('skips late compensation when the plugin was %s', async (change) => {
  const f = fixture()
  let allowed = true
  await f.restore(target, () => {
    if (!allowed) throw new Error('revoked')
  })
  if (change === 'disabled') f.close()
  else allowed = false
  f.setDefault(target)
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.read()).toEqual(target)
  expect(f.settings.replace).not.toHaveBeenCalled()
})

it('keeps a separate settings change made between two provisional selections', async () => {
  const f = fixture()
  const explicit = { provider: 'native', model: 'new preference' }
  f.setDefault(target)
  f.setDefault(explicit)
  const second = { provider: 'acp-second', model: 'two' }
  const restoreSecond = f.pickInSecondWindow(second)
  f.setDefault(second)
  await f.restore()
  await restoreSecond()
  expect(f.read()).toEqual(explicit)
})

it.each([false, true])(
  'preserves a provisional main-window default across a native child selection (started=%s)',
  async (started) => {
    const f = fixture()
    f.setDefault(target)
    // Both the native child picker and Teams member management use SubagentManager.recordSelection.
    // It appends the child event without saving a default or requesting handoff restoration.
    f.notify(
      'session/event',
      { header: { origin: 'subagent' }, requestHeader: () => (started ? { config: source } : undefined) },
      { type: 'model/selection', data: { provider: 'acp-child', model: 'worker' } },
    )
    await f.restore()
    expect(f.read()).toEqual(initial)
    expect(f.settings.replace).toHaveBeenCalledOnce()
  },
)

it('restores a shared target once when two windows picked the same model', async () => {
  const f = fixture()
  f.setDefault(target)
  const restoreSecond = f.pickInSecondWindow(target)
  await f.restore()
  await restoreSecond()
  expect(f.read()).toEqual(initial)
  expect(f.settings.replace).toHaveBeenCalledTimes(1)
})

it.each(['before', 'after'])(
  'restores the surviving window when the other session closes %s its restore',
  async (when) => {
    const f = fixture()
    const second = { provider: 'acp-second', model: 'two' }
    f.setDefault(target)
    f.pickInSecondWindow(second)
    f.setDefault(second)
    if (when === 'before') f.disposeSecond()
    await f.restore()
    if (when === 'after') f.disposeSecond()
    await vi.waitFor(() => expect(f.read()).toEqual(initial))
    expect(f.settings.replace).toHaveBeenCalledOnce()
  },
)

it('does not use a revoked permission to compensate after a sibling closes', async () => {
  const f = fixture()
  const second = { provider: 'acp-second', model: 'two' }
  f.setDefault(target)
  f.pickInSecondWindow(second)
  f.setDefault(second)
  let allowed = true
  await f.restore(target, () => {
    if (!allowed) throw new Error('revoked')
  })
  allowed = false
  f.disposeSecond()
  await new Promise<void>((resolve) => setImmediate(resolve))
  expect(f.read()).toEqual(second)
  expect(f.settings.replace).not.toHaveBeenCalled()
})

it('distinguishes an inherited session-only selection from an intentional native selection of the same model', async () => {
  for (const native of [false, true]) {
    const f = fixture()
    f.setDefault(target)
    if (native) f.blank.model.select(target)
    else selectSessionModel(f.blank as unknown as Agent, target)
    await f.restore()
    expect(f.read()).toEqual(native ? target : initial)
  }
})

it('selects only the blank session and preserves the pending preference restore in another window', async () => {
  const f = fixture()
  await f.selectBlank()
  expect(f.blank.model.current()).toEqual(target)
  expect(f.services.sessions.flush).toHaveBeenCalledExactlyOnceWith(f.blank.session)
  expect(f.read()).toEqual(initial)
  expect(f.settings.replace).not.toHaveBeenCalled()
  // The provisional stock picker write from the source arrives after the independent destination was selected.
  f.setDefault(target)
  await f.restore()
  expect(f.read()).toEqual(initial)
  expect(f.blank.model.current()).toEqual(target)
  expect(f.settings.replace).toHaveBeenCalledOnce()
})

it.each(['started', 'queued', 'revoked', 'new selection'] as const)(
  'rejects blank-session selection when the target becomes %s during model validation',
  async (change) => {
    const f = fixture()
    let authorized = true
    f.services.llm.resolveCallConfig.mockImplementationOnce(async () => {
      if (change === 'started') f.blank.events.push({ type: 'turn/start' })
      else if (change === 'queued') f.blank.inbox.nextTurn.push('pending-message')
      else if (change === 'new selection') f.blank.events.push({ type: 'model/selection' })
      else authorized = false
      return source
    })
    const denied = new Error('Model selection permission was revoked')
    const update = f.selectBlank(() => {
      if (!authorized) throw denied
    })
    if (change === 'revoked') await expect(update).rejects.toBe(denied)
    else await expect(update).rejects.toMatchObject({ code: 'session/agent-busy' })
    expect(f.blank.model.current()).toEqual(initial)
    expect(f.services.sessions.flush).not.toHaveBeenCalled()
    expect(f.settings.replace).not.toHaveBeenCalled()
  },
)

it('does not overwrite a picker choice when the blank session advances during the read', async () => {
  const f = fixture()
  f.blank.events.push({ type: 'model/selection' })
  f.duringRead.mockImplementationOnce(() => f.blank.events.push({ type: 'model/selection' }))
  await expect(f.selectBlank()).rejects.toMatchObject({ code: 'session/agent-busy' })
  expect(f.duringRead).toHaveBeenCalledExactlyOnceWith(0, 1)
  expect(f.blank.model.current()).toEqual(initial)
  expect(f.services.sessions.flush).not.toHaveBeenCalled()
})
