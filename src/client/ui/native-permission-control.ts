import type { Context } from '@deepseek-ai/cordis'
import type { PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { createElement as h, useLayoutEffect, useMemo, useSyncExternalStore } from 'react'
import type { ComponentType, ReactNode } from 'react'
import { acpAgentIdFromRoute } from '../../contract/agent-config.ts'
import type {} from '../../contract/external-subagent.ts'
import type { ManagedAcpRouteCatalog } from '../data/managed-routes.ts'
import { selectedAgentProvider, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import { composeNativeSlot, type EntryProps } from './native-tool-renderer.ts'

type Props = {
  Native: ComponentType<EntryProps>
  nativeProps: EntryProps
  routes: ManagedAcpRouteCatalog
  defaults: ComposerDefaultProvider
}

type Visibility = 'native' | 'acp' | 'pending' | 'unverified'

function usePermissionRoute({ nativeProps, routes, defaults }: Props): Visibility {
  const { useProjection } = nativeProps as unknown as PropsRuntime<'conversation.input.permission'>
  const model = useProjection('modelSelection')
  const execution = useProjection('acpExecution')
  const readDefault = useMemo(() => async () => (await defaults.getDefaultProvider()) ?? null, [defaults])
  const fallback = useComposerDefault(readDefault, defaults.watchDefaultProvider)
  const catalog = useSyncExternalStore(routes.store.subscribe, routes.store.getSnapshot)
  const provider = selectedAgentProvider(model, fallback ?? undefined)
  if (!provider) return fallback === undefined ? 'pending' : 'native'
  if (
    catalog.providers.includes(provider) ||
    (execution?.ownModelRequest === 'acp' && model?.lastUsed?.provider === provider)
  )
    return 'acp'
  // A restricted or reconnecting client can lack the route directory. Wait with
  // an ambiguous ACP-shaped route; names alone cannot identify a third-party provider.
  if (!routes.hasSnapshot() && acpAgentIdFromRoute(provider) !== undefined) return 'unverified'
  return 'native'
}

export function NativePermissionControl(props: Props): ReactNode {
  return usePermissionRoute(props) === 'native' ? h(props.Native, props.nativeProps) : null
}

/** Public session popup state and cancellation interface supplied by DSH's command-popup entry. */
interface CommandPopup {
  state: { getSnapshot(): { command: string | null }; subscribe(changed: () => void): () => void }
  dismiss(options: { focusComposer: boolean }): void
}

export function NativeCommandPopup(props: Props & { explain(): void }): ReactNode {
  const popup = props.nativeProps.popup as CommandPopup
  const command = useSyncExternalStore(popup.state.subscribe, () => popup.state.getSnapshot().command)
  const route = usePermissionRoute(props)
  useLayoutEffect(() => {
    if (
      (route === 'acp' || route === 'unverified') &&
      command === 'permission' &&
      popup.state.getSnapshot().command === 'permission'
    ) {
      popup.dismiss({ focusComposer: true })
      props.explain()
    }
  }, [popup, command, route, props.explain])
  if (route !== 'native' && command === 'permission') return null
  return h(props.Native, props.nativeProps)
}

/** Compose only the stock entries, so plugins with a different permission control keep their slot. */
export function installNativePermissionControl(
  ctx: Context,
  routes: ManagedAcpRouteCatalog,
  defaults: ComposerDefaultProvider,
  explain: () => void,
): void {
  const surfaces = [
    {
      slot: 'conversation.input.permission',
      module: '@deepseek-ai/dsh-client-ui-permission-presets',
      id: undefined,
      render: NativePermissionControl,
    },
    {
      slot: 'conversation.input.overlay',
      module: '@deepseek-ai/dsh-client-ui-commands',
      id: 'command-popup',
      render: NativeCommandPopup,
    },
  ] as const
  for (const { slot, module, id, render } of surfaces) {
    const registrant = 'acp-' + (id ?? 'native-permission')
    composeNativeSlot(
      ctx,
      slot,
      (entry) => {
        if (entry.module !== module || entry.options.id !== id || (entry.options.priority ?? 0) !== 0) return false
        const winner = ctx.slots.entriesOfSlot(slot).find((row) => row.options.id === id)
        return (
          (winner === entry || winner?.registrant === registrant) &&
          ctx.slots
            .entries(slot)
            .every(
              (row) =>
                row.options.id !== id ||
                row === entry ||
                row.registrant === registrant ||
                (row.options.priority ?? 0) > 0,
            )
        )
      },
      (Native, nativeProps) => h(render, { Native, nativeProps, routes, defaults, explain }),
      () => ({ priority: -Number.MIN_VALUE }),
      registrant,
    )
  }
}
