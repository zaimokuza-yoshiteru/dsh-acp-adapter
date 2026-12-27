import { createElement, useSyncExternalStore, type ComponentType } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { PropsLocale, RenderOpts } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { ModelLabelOwner, ModelSelectInjected } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'
import type {} from '../../contract/external-subagent.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import { acpAgentIdFromRoute } from '../../contract/agent-config.ts'
import { changesModelRoute } from '../../contract/model-transition.ts'
import type { SettingsScopeLike } from '../data/controller.ts'
import type { ManagedAcpRouteCatalog } from '../data/managed-routes.ts'
import { iconProfiles, profileIcon } from './AgentIcon.ts'
import { composeNativeSlot, type EntryProps } from './native-tool-renderer.ts'

type LabelSources = {
  routes: ManagedAcpRouteCatalog['store']
  settings: SettingsScopeLike
}

type NativePickerProps = { Native: ComponentType<EntryProps>; nativeProps: EntryProps }

/** DSH draws effort separately. Clarify collisions like “SWE-2 High High” only
 * on the trigger, leaving its accessible name and searchable catalog untouched. */
function effortQualifier({ placement, selected, provider, model }: ModelLabelOwner, props: EntryProps) {
  if (placement !== 'trigger' || !selected) return
  const { directory, t } = props as unknown as ModelSelectInjected & PropsLocale<'model'>
  const { current, retainedEffort } = directory.getSnapshot()
  if (current?.provider !== provider.id || current.model !== model.id) return
  const { reasoning } = model
  const id = current.reasoningEffort ?? reasoning?.defaultEffort
  const caption =
    reasoning === undefined ? retainedEffort : (reasoning.efforts.find((item) => item.id === id)?.name ?? id)
  const effort = caption?.trim().toLowerCase()
  const name = model.name.trimEnd().toLowerCase()
  if (effort && (name === effort || name.endsWith(' ' + effort))) return t('menu.effort')
}

/** Subscribe once per picker, even when the directory contains hundreds of models. */
function createModelPicker({ routes, settings }: LabelSources) {
  const subscribe = (listener: () => void) => settings.subscribe(listener)
  const readAgents = () => iconProfiles(settings.getSnapshot())

  return function ModelPicker({ Native, nativeProps }: NativePickerProps) {
    const { providers } = useSyncExternalStore(routes.subscribe, routes.getSnapshot)
    const agents = useSyncExternalStore(subscribe, readAgents)
    const render = nativeProps.renderSlot
    if (!render || !providers.length) return createElement(Native, nativeProps)

    // DSH owns names, localized badges and interaction. Decorate only its fallback
    // so a model-label extension installed before or after us still wins.
    const renderSlot: typeof render = (key, owner, options) => {
      if (key !== 'conversation.input.model.label') return render(key, owner, options)
      const label = owner as ModelLabelOwner
      const { provider } = label
      const id = acpAgentIdFromRoute(provider.id)
      const opts = options as RenderOpts | undefined
      if (!id || !providers.includes(provider.id) || opts?.fallback == null) return render(key, owner, options)

      const agent = agents && Object.hasOwn(agents, id) ? agents[id] : undefined
      const qualifier = effortQualifier(label, nativeProps)
      return render(key, owner, {
        ...opts,
        fallback: createElement(
          'span',
          {
            style: { display: 'inline-flex', alignItems: 'center', gap: 6, maxWidth: '100%', verticalAlign: 'bottom' },
          },
          profileIcon(id, agent),
          createElement(
            'span',
            { style: { minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
            opts.fallback,
          ),
          qualifier &&
            createElement(
              'span',
              { 'aria-hidden': true, style: { flex: 'none', color: 'var(--dsw-alias-label-caption)' } },
              '· ' + qualifier,
            ),
        ),
      })
    }
    return createElement(Native, { ...nativeProps, renderSlot })
  }
}

/** Keep the stock resource-scoped picker and refuse an unsupported member choice before its RPC. */
export function installMemberModelPickerGuard(
  ctx: Context,
  sessions: ISessions,
  remote: Pick<AcpRemoteLike, 'backendOf'>,
  refused: () => void,
  readFailed: () => void,
  sources: LabelSources,
  offerAlternative?: (sessionId: SessionId, target: Parameters<ModelSelectInjected['select']>[0]) => boolean,
): void {
  const ModelPicker = createModelPicker(sources)
  composeNativeSlot(
    ctx,
    'conversation.input.model',
    (entry) => {
      const winner = ctx.slots.entriesOfSlot('conversation.input.model')[0]
      return (
        entry.module === '@deepseek-ai/dsh-client-ui-model-selection' &&
        (entry.options.priority ?? 0) === 0 &&
        (winner === entry || winner?.registrant === 'acp-member-model-picker') &&
        ctx.slots
          .entries('conversation.input.model')
          .every(
            (row) => row === entry || row.registrant === 'acp-member-model-picker' || (row.options.priority ?? 0) > 0,
          )
      )
    },
    (Native, props) => {
      const sessionId = props.sessionId as SessionId
      const native = props as unknown as ModelSelectInjected
      const address = sessions.subagentAddress(sessionId)
      if (address === undefined && offerAlternative) {
        const select: ModelSelectInjected['select'] = async (target) =>
          offerAlternative(sessionId, target) ? { ok: true, value: undefined } : native.select(target)
        return createElement(ModelPicker, { Native, nativeProps: { ...props, select } })
      }
      if (address?.mode !== 'continuable') return createElement(ModelPicker, { Native, nativeProps: props })
      const select: ModelSelectInjected['select'] = async (target) => {
        const binding = sessions.binding(sessionId)
        const facts = binding?.session.projections.faceOf('acpExecution').getSnapshot() as
          SessionProjectionMap['acpExecution'] | undefined
        const selection = binding?.session.projections.faceOf('modelSelection').getSnapshot() as
          SessionProjectionMap['modelSelection'] | undefined
        const previous = selection?.lastUsed
        if (
          previous &&
          facts?.ownModelRequest &&
          acpAgentIdFromRoute(previous.provider) !== undefined &&
          changesModelRoute(previous, target)
        ) {
          if (facts.ownModelRequest === 'acp') {
            refused()
            return undefined
          }
          // A route name alone cannot distinguish a retained ACP member from a third-party provider.
          const result = await remote.backendOf(sessionId).catch(() => undefined)
          if (
            !result?.ok ||
            sessions.binding(sessionId) !== binding ||
            binding?.session.projections.faceOf('modelSelection').getSnapshot() !== selection
          ) {
            readFailed()
            return undefined
          }
          if (
            result.value.state === 'established' &&
            result.value.acpBinding &&
            result.value.provider === previous.provider
          ) {
            refused()
            return undefined
          }
        }
        return native.select(target)
      }
      return createElement(ModelPicker, { Native, nativeProps: { ...props, select } })
    },
    // Use the immediately preceding representable rank. Regular negative ranks
    // stay available to other owners, including ones mounted after this guard.
    () => ({ priority: -Number.MIN_VALUE }),
    'acp-member-model-picker',
  )
}
