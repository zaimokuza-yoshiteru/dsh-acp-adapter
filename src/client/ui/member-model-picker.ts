import { createElement } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ModelSelectInjected } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SessionProjectionMap } from '@deepseek-ai/dsh-session-projection/types'
import type {} from '../../contract/external-subagent.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import { acpAgentIdFromRoute } from '../../contract/agent-config.ts'
import { changesModelRoute } from '../../contract/model-transition.ts'
import { composeNativeSlot } from './native-tool-renderer.ts'

/** Keep the stock resource-scoped picker and refuse an unsupported member choice before its RPC. */
export function installMemberModelPickerGuard(
  ctx: Context,
  sessions: ISessions,
  remote: Pick<AcpRemoteLike, 'backendOf'>,
  refused: () => void,
  readFailed: () => void,
): void {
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
      if (sessions.subagentAddress(sessionId)?.mode !== 'continuable') return createElement(Native, props)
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
      return createElement(Native, { ...props, select })
    },
    // Use the immediately preceding representable rank. Regular negative ranks
    // stay available to other owners, including ones mounted after this guard.
    () => ({ priority: -Number.MIN_VALUE }),
    'acp-member-model-picker',
  )
}
