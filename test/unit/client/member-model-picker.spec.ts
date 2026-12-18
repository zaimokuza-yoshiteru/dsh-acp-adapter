import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { expect, it, vi } from 'vitest'
import type { AcpScopeSnapshot } from '../../../src/client/data/logic.ts'
import type { AcpOwnedRoutesView } from '../../../src/contract/remote.ts'
import { AgentIcon } from '../../../src/client/ui/AgentIcon.ts'
import { installMemberModelPickerGuard } from '../../../src/client/ui/member-model-picker.ts'

function pickerSeat() {
  const name = 'conversation.input.model'
  const slots = new SlotCore()
  const disposeRoot = slots.register(
    { name: 'root', children: { [name]: { kind: 'single', scope: 'session' } } } as never,
    (() => null) as never,
  )
  const mount = (module: string, priority: number) =>
    slots.register({ name, module, priority } as never, (() => null) as never)
  const stock = '@deepseek-ai/dsh-client-ui-model-selection'
  const releaseNative = mount(stock, 0)
  let dispose: (() => void) | undefined
  const ctx = {
    slots: Object.assign(slots, {
      inject: (_key: string, install: () => () => void) => {
        dispose = install()
      },
    }),
  }
  const winner = () => slots.entriesOfSlot(name)[0]
  const sources = {
    routes: createSnapshotStore<AcpOwnedRoutesView>({ providers: [], historicalProviders: [] }),
    settings: createSnapshotStore<AcpScopeSnapshot>({
      status: 'unavailable',
      value: undefined,
      revision: undefined,
      writable: false,
    }),
  }
  const render = (props: object) => {
    const composed = winner()!.component as (props: object) => {
      type: (props: object) => {
        props: { select: (choice: unknown) => unknown; renderSlot: (...args: unknown[]) => unknown }
      }
      props: object
    }
    const element = composed({ sessionId: 'member', ...props })
    return element.type(element.props).props
  }
  return {
    ctx,
    sources,
    mount,
    slots,
    name,
    stock,
    winner,
    render,
    dispose: () => dispose!(),
    close: () => {
      dispose?.()
      releaseNative()
      disposeRoot()
    },
  }
}

it('guards only the stock picker and leaves another plugin free to take and release the model seat', async () => {
  const { ctx, sources, mount, slots, name, stock, winner, render, dispose, close } = pickerSeat()
  let releasePeer = mount('other-picker', -1)
  let address: { mode: 'continuable' } | undefined
  let own: 'acp' | 'recorded' | undefined
  const selection = { lastUsed: { provider: 'acp-example', model: 'first' } }
  const target = { provider: 'acp-example', model: 'second' }
  const binding = {
    session: {
      projections: {
        faceOf: (key: string) => ({
          getSnapshot: () => (key === 'acpExecution' ? { ownModelRequest: own } : selection),
        }),
      },
    },
  }
  const sessions = { subagentAddress: () => address, binding: () => binding }
  const lookup = vi.fn().mockResolvedValue({ ok: true, value: { state: 'established', provider: 'acp-example' } })
  const native = vi.fn().mockResolvedValue({ ok: true, value: undefined })
  const refused = vi.fn(),
    readFailed = vi.fn()
  installMemberModelPickerGuard(
    ctx as never,
    sessions as never,
    { backendOf: lookup } as never,
    refused,
    readFailed,
    sources,
  )
  expect(winner()?.module).toBe('other-picker')
  try {
    releasePeer()
    await Promise.resolve()
    expect(winner()?.registrant).toBe('acp-member-model-picker')
    const select = (next = target) => render({ select: native }).select(next)
    own = 'acp'
    // A root uses its own picker even if the last request was ACP.
    await select()
    address = { mode: 'continuable' }
    own = undefined
    // A fork-inherited header has no own request. A preselection remains legal.
    await select()
    own = 'recorded'
    // A foreign provider is free to reuse the route name when there is no ACP binding.
    await select()
    expect(lookup).toHaveBeenCalledTimes(1)
    expect(native).toHaveBeenCalledTimes(3)
    lookup.mockResolvedValueOnce({
      ok: true,
      value: { state: 'established', provider: 'acp-example', acpBinding: true },
    })
    await select()
    own = 'acp'
    await select({ provider: 'native', model: 'other' })
    await select(selection.lastUsed)
    expect(refused).toHaveBeenCalledTimes(2)
    expect(native).toHaveBeenCalledTimes(4)
    expect(readFailed).not.toHaveBeenCalled()
    releasePeer = mount('late-picker', -1)
    await Promise.resolve()
    expect(winner()?.module).toBe('late-picker')
    expect(slots.entries(name).some((row) => row.registrant === 'acp-member-model-picker')).toBe(false)
    releasePeer()
    await Promise.resolve()
    expect(winner()?.registrant).toBe('acp-member-model-picker')
    dispose()
    expect(winner()?.module).toBe(stock)
  } finally {
    releasePeer()
    close()
  }
})

it('decorates only live ACP model fallbacks and retains the native badge, permission boundary and alternate label', () => {
  const { ctx, sources, render, close } = pickerSeat()
  let member = false
  const sessions = { subagentAddress: () => (member ? { mode: 'continuable' } : undefined) }
  const fallback = { type: 'localized-badged-label' }
  const options = { fallback }
  const label = 'conversation.input.model.label'
  const provider = 'acp-personal'
  const account = { name: 'My tool', command: 'private', args: [], env: { TOKEN: 'private' }, catalogId: 'codex-acp' }
  const settings = { status: 'ready', value: { agents: { personal: account } }, writable: true, revision: 1 } as const
  const renderLabel = (id: string, placement: string, key = label, extension?: string) =>
    render({
      renderSlot: (_key: string, _owner: unknown, opts: typeof options) => extension ?? opts.fallback,
    }).renderSlot(key, { provider: { id }, placement }, options)
  try {
    installMemberModelPickerGuard(ctx as never, sessions as never, { backendOf: vi.fn() }, vi.fn(), vi.fn(), sources)
    sources.settings.set(settings)
    sources.routes.set({ providers: [provider], historicalProviders: ['acp-retired'] })
    for (const placement of ['trigger', 'menu', 'option']) {
      expect(renderLabel(provider, placement)).toMatchObject({
        props: {
          children: [{ type: AgentIcon, props: { id: 'codex-acp', size: 16 } }, { props: { children: fallback } }],
        },
      })
    }
    expect(JSON.stringify(renderLabel(provider, 'trigger'))).not.toContain('private')
    expect(renderLabel(provider, 'menu', label, 'other label')).toBe('other label')
    expect(renderLabel(provider, 'option', 'conversation.input.model.options')).toBe(fallback)
    for (const id of ['acp-retired', 'acp-unclaimed', 'native']) expect(renderLabel(id, 'option')).toBe(fallback)
    member = true
    for (const unavailable of [{ status: 'unavailable' as const }, { writable: false }]) {
      const restricted = { ...settings, ...unavailable }
      const read = vi.fn(() => settings.value)
      Object.defineProperty(restricted, 'value', { get: read })
      sources.settings.set(restricted)
      expect(renderLabel(provider, 'trigger')).toMatchObject({
        props: { children: [{ type: AgentIcon, props: { id: undefined } }, { props: { children: fallback } }] },
      })
      expect(read).not.toHaveBeenCalled()
    }
    sources.settings.set({
      ...settings,
      value: { agents: { personal: { name: 'Renamed', command: 'private', args: [], env: {}, runtime: 'devin' } } },
    })
    expect(renderLabel(provider, 'menu')).toMatchObject({
      props: {
        children: [{ type: AgentIcon, props: { id: 'devin' } }, { props: { children: fallback } }],
      },
    })
    sources.routes.set({ providers: [], historicalProviders: [provider] })
    expect(renderLabel(provider, 'menu')).toBe(fallback)
    expect(options.fallback).toBe(fallback)
  } finally {
    close()
  }
})
