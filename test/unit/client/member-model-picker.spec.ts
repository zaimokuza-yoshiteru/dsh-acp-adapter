import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { expect, it, vi } from 'vitest'
import { installMemberModelPickerGuard } from '../../../src/client/ui/member-model-picker.ts'

it('guards only the stock picker and leaves another plugin free to take and release the model seat', async () => {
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
  let releasePeer = mount('other-picker', -1)
  let dispose: (() => void) | undefined
  const ctx = {
    slots: Object.assign(slots, {
      inject: (_key: string, install: () => () => void) => {
        dispose = install()
      },
    }),
  }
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
  installMemberModelPickerGuard(ctx as never, sessions as never, { backendOf: lookup } as never, refused, readFailed)
  const winner = () => slots.entriesOfSlot(name)[0]
  expect(winner()?.module).toBe('other-picker')
  try {
    releasePeer()
    await Promise.resolve()
    expect(winner()?.registrant).toBe('acp-member-model-picker')
    const render = winner()!.component as (props: object) => { props: { select: typeof native } }
    const select = (next = target) => render({ sessionId: 'member', select: native }).props.select(next)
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
    dispose!()
    expect(winner()?.module).toBe(stock)
  } finally {
    dispose?.()
    releasePeer()
    releaseNative()
    disposeRoot()
  }
})
