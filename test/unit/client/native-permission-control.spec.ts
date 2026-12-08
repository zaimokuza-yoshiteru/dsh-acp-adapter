import { describe, expect, it, vi } from 'vitest'
import { SlotCore } from '@deepseek-ai/dsh-client-ui-slots'
import { ManagedAcpRouteCatalog } from '../../../src/client/data/managed-routes.ts'
import {
  installNativePermissionControl,
  NativeCommandPopup,
  NativePermissionControl,
} from '../../../src/client/ui/native-permission-control.ts'

const testState = vi.hoisted(() => ({ fallback: undefined as string | null | undefined }))
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useMemo: (create: () => unknown) => create(),
  useLayoutEffect: (effect: () => void) => effect(),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
}))
vi.mock('../../../src/client/ui/composer-provider.ts', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useComposerDefault: () => testState.fallback,
}))

describe('DSH permission controls follow each composer’s selected model', () => {
  const Native = () => null
  const defaults = { getDefaultProvider: async () => undefined, watchDefaultProvider: () => () => {} }
  const fixture = async (providers?: readonly string[]) => {
    const routes = new ManagedAcpRouteCatalog(async () => providers && { providers, historicalProviders: [] })
    if (providers) await routes.refresh()
    const props = (provider: string | undefined, command: string | null = 'permission', proven = false) => {
      const state = { command }
      const popup = {
        state: { getSnapshot: () => state },
        dismiss: vi.fn(() => {
          state.command = null
        }),
      }
      const useProjection = (key: string) =>
        key === 'modelSelection'
          ? { lastUsed: provider && { provider } }
          : { ownModelRequest: proven ? 'acp' : undefined }
      return { Native, nativeProps: { popup, useProjection }, routes, defaults, explain: vi.fn() }
    }
    return props
  }

  it('keeps the native controls in a neighboring native session and respects the actual owner of a similarly named route', async () => {
    const props = await fixture(['acp-managed'])
    testState.fallback = 'acp-managed'
    expect(NativePermissionControl(props(undefined))).toBeNull()
    expect(NativePermissionControl(props('acp-managed'))).toBeNull()
    expect(NativePermissionControl(props('deepseek'))).toMatchObject({ type: Native })
    expect(NativePermissionControl(props('acp-foreign'))).toMatchObject({ type: Native })
    const active = props('acp-managed')
    const neighbor = props('deepseek')
    expect(NativeCommandPopup(active)).toBeNull()
    expect(active.nativeProps.popup.dismiss).toHaveBeenCalledWith({ focusComposer: true })
    expect(active.explain).toHaveBeenCalledOnce()
    expect(NativeCommandPopup(neighbor)).toMatchObject({ type: Native })
    expect(neighbor.nativeProps.popup.dismiss).not.toHaveBeenCalled()
    const otherCommand = props('acp-managed', 'model')
    expect(NativeCommandPopup(otherCommand)).toMatchObject({ type: Native })
    expect(otherCommand.nativeProps.popup.dismiss).not.toHaveBeenCalled()
  })

  it('withholds the preset until the default is known and supports restricted or reconnecting viewers', async () => {
    const props = await fixture()
    testState.fallback = undefined
    expect(NativePermissionControl(props(undefined))).toBeNull()
    expect(NativePermissionControl(props('acp-managed'))).toBeNull()
    expect(NativePermissionControl(props('acp-managed', null, true))).toBeNull()
    expect(NativePermissionControl(props('deepseek'))).toMatchObject({ type: Native })
    const restricted = props('acp-managed')
    expect(NativeCommandPopup(restricted)).toBeNull()
    expect(restricted.nativeProps.popup.dismiss).toHaveBeenCalledOnce()
    testState.fallback = null
    expect(NativePermissionControl(props(undefined))).toMatchObject({ type: Native })
  })

  it('composes only the stock slot entries and releases them when a peer takes priority', () => {
    const slots = new SlotCore()
    const permission = 'conversation.input.permission'
    const overlay = 'conversation.input.overlay'
    const root = slots.register(
      {
        name: 'root',
        children: {
          [permission]: { kind: 'single', scope: 'session' },
          [overlay]: { kind: 'list', scope: 'session' },
        },
      } as never,
      Native,
    )
    const stock = slots.register(
      { name: permission, module: '@deepseek-ai/dsh-client-ui-permission-presets' } as never,
      Native,
    )
    const stockPopup = slots.register(
      { name: overlay, id: 'command-popup', module: '@deepseek-ai/dsh-client-ui-commands' } as never,
      Native,
    )
    const cleanups: (() => void)[] = []
    const ctx = {
      slots: Object.assign(slots, { inject: (_name: string, setup: () => () => void) => cleanups.push(setup()) }),
    }
    installNativePermissionControl(ctx as never, new ManagedAcpRouteCatalog(async () => undefined), defaults, () => {})
    expect(slots.entriesOfSlot(permission)[0]?.registrant).toBe('acp-native-permission')
    expect(slots.entriesOfSlot(overlay)[0]?.registrant).toBe('acp-command-popup')
    const peer = slots.register({ name: permission, priority: -2, registrant: 'peer' } as never, Native)
    expect(slots.entriesOfSlot(permission)[0]?.registrant).toBe('peer')
    peer()
    expect(slots.entriesOfSlot(permission)[0]?.registrant).toBe('acp-native-permission')
    for (const stop of cleanups.reverse()) stop()
    expect(slots.entriesOfSlot(permission)[0]?.component).toBe(Native)
    stockPopup()
    stock()
    root()
  })
})
