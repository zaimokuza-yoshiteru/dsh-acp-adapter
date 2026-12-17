import { createElement as h, useEffect, useRef, useState, type ReactNode } from 'react'
import {
  Button,
  IconWarningTriangleOutlineRegular,
  IconCheckOutlineMedium,
} from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import { acpModelSelection } from '../../contract/model-selection.ts'
import { composerSelection } from './composer-provider.ts'
import type { SessionAccessSource } from './session-action-access.ts'
import css from './AcpRecoveryDock.module.css'

type RetryProps = PropsLocale<'acpActivity'> & {
  readonly remote: Pick<AcpRemoteLike, 'retryModelSwitchInput' | 'confirmUnsentModel'>
  readonly sessionAccessSource: SessionAccessSource
  readonly sessionId: string
  readonly failureSeq: number
  readonly running: boolean
}

type Target = { model: string; confirm: boolean; route: { provider: string; model: string } }
type Status =
  | 'idle'
  | 'confirming'
  | 'confirmed'
  | 'confirmFailed'
  | 'sending'
  | 'sendFailed'
  | 'imageUnsupported'
  | 'stale'
  | 'denied'

const sendAccess = ['session/prompt', 'dshAcp/retryModelSwitchInput'] as const
const confirmAccess = [
  ...sendAccess,
  'session/selectModel',
  'dshAcp/setAgentSessionOption',
  'dshAcp/retryOriginal',
  'dshAcp/confirmUnsentModel',
] as const

function notice(message: string, status: Status, button?: ReactNode): ReactNode {
  const ready = status === 'confirmed'
  const alert =
    status === 'confirmFailed' || status === 'sendFailed' || status === 'imageUnsupported' || status === 'stale'
  return h(
    'div',
    { className: css.dock, 'data-acp-unsent-state': status },
    h(
      'div',
      { className: ready ? `${css.surface} ${css.historySurface}` : css.surface },
      h(
        'div',
        { className: css.unsentSummary },
        h(
          'span',
          { className: ready ? css.confirmedIcon : css.summaryIcon, 'aria-hidden': true },
          ready ? h(IconCheckOutlineMedium, { size: 16 }) : h(IconWarningTriangleOutlineRegular),
        ),
        h('span', { className: css.summaryText, role: alert ? 'alert' : 'status' }, message),
      ),
      button && h('div', { className: css.dockActions }, button),
    ),
  )
}

function RetryAction({
  t,
  remote,
  sessionAccessSource,
  sessionId,
  failureSeq,
  running,
  target,
}: RetryProps & { target?: Target }): ReactNode {
  const [status, setStatus] = useState<Status>('idle')
  const operation = useRef<AbortController | null>(null)
  useEffect(() => () => operation.current?.abort(), [])

  if (status === 'stale') return notice(t('unsentStale'), status)
  if (status === 'denied') return notice(t('unsentDenied'), status)

  const confirm = target?.confirm && status !== 'confirmed' && status !== 'sending' && status !== 'sendFailed'
  const permitted = () =>
    (target?.confirm ? confirmAccess : sendAccess).every(
      (action) => sessionAccessSource(sessionId, action)?.getSnapshot() === true,
    )
  const submit = async (): Promise<void> => {
    if (operation.current || running || !permitted()) return
    const controller = new AbortController()
    operation.current = controller
    setStatus(confirm ? 'confirming' : 'sending')
    try {
      const result = confirm
        ? await remote.confirmUnsentModel(sessionId, failureSeq, controller.signal)
        : await remote.retryModelSwitchInput(sessionId, target ? { failureSeq, ...target.route } : failureSeq)
      if (controller.signal.aborted) return
      if (!permitted()) return setStatus('denied')
      if (result.ok) {
        // Confirmation never enqueues the input. An admitted resend retires the ticket on the Host.
        if (confirm) {
          operation.current = null
          setStatus('confirmed')
        }
        return
      }
      if (result.error.code === 'remote-access/denied' || result.error.code === 'dsh-acp/user-rejected')
        return setStatus('denied')
      if (
        result.error.code === 'session/attachment-invalid' &&
        result.error.details.reason === 'MODEL_DOES_NOT_SUPPORT_IMAGES'
      ) {
        operation.current = null
        return setStatus('imageUnsupported')
      }
      if (result.error.code === 'session/agent-busy') {
        if (result.error.details.reason === 'STALE_ACP_MODEL_SWITCH') return setStatus('stale')
        if (result.error.details.reason === 'MODEL_CONFIRMATION_REQUIRED' && target?.confirm) {
          operation.current = null
          return setStatus('confirmFailed')
        }
      }
    } catch {
      // Do not surface transport details or assume the Agent received the input.
    }
    if (controller.signal.aborted) return
    operation.current = null
    setStatus(confirm ? 'confirmFailed' : 'sendFailed')
  }

  const busy = status === 'confirming' || status === 'sending'
  const button = h(
    Button,
    { key: confirm ? 'confirm' : 'resend', variant: 'outline', size: 'sm', disabled: running || busy, onClick: submit },
    t(confirm ? 'confirmUnsentModel' : 'resendUnsentMessage'),
  )
  if (status === 'imageUnsupported') return notice(t('unsentImageUnsupported'), status, button)
  if (status === 'sendFailed') return notice(t('resendUnsentFailed'), status, button)
  if (!target) return h('div', { className: css.dock }, button)
  const message = {
    idle: target.confirm ? 'unsentCheckModel' : 'unsentOtherModel',
    confirming: 'unsentCheckingModel',
    confirmed: 'unsentModelConfirmed',
    confirmFailed: 'unsentModelFailed',
    sending: 'unsentSending',
  } as const
  return notice(t(message[status], { model: target.model }), status, button)
}

type DockProps = PropsRuntime<'conversation.input.dock'> &
  Pick<RetryProps, 'remote' | 'sessionAccessSource'> &
  PropsLocale<'acpActivity'>

/** A change of destination or grants must discard any in-flight or successful confirmation. */
function NamedRetry({
  useProjection,
  useAccess,
  original,
  ...props
}: RetryProps & Pick<DockProps, 'useProjection' | 'useAccess'> & { original: { provider: string; model: string } }) {
  const selected = useProjection('modelSelection', (view) => composerSelection(view, undefined))
  const maySelect = useAccess('session/selectModel')
  const maySet = useAccess('dshAcp/setAgentSessionOption')
  const mayReconnect = useAccess('dshAcp/retryOriginal')
  const mayConfirm = useAccess('dshAcp/confirmUnsentModel')
  if (!selected || selected.provider !== original.provider) return notice(props.t('unsentSelectAgentModel'), 'idle')
  const model = acpModelSelection(selected.model)
  if (model.kind !== 'declared-model') return notice(props.t('unsentSelectAgentModel'), 'idle')
  const confirm = selected.model === original.model
  if (confirm && (!mayConfirm || !mayReconnect || !maySelect || !maySet))
    return notice(props.t('unsentDenied'), 'denied')
  return h(RetryAction, {
    ...props,
    key: selected.model,
    target: { model: model.value, confirm, route: { provider: selected.provider, model: selected.model } },
  })
}

/** Resend the exact rejected input on demand without editing the current draft. */
export function UnsentModelSwitchInput({
  sessionId,
  useAccess,
  useProjection,
  useSession,
  remote,
  sessionAccessSource,
  t,
}: DockProps): ReactNode {
  const ticket = useProjection('acpExecution', (view) => view?.unsentModelSwitch)
  const maySend = useAccess('session/prompt')
  const mayRetry = useAccess('dshAcp/retryModelSwitchInput')
  const running = useSession((session) => session.running)
  if (!ticket || !maySend || !mayRetry) return null
  const props = {
    key: `${sessionId}/${ticket.failureSeq}`,
    remote,
    sessionAccessSource,
    t,
    sessionId,
    running,
    failureSeq: ticket.failureSeq,
  }
  return ticket.modelConfirmation
    ? h(NamedRetry, { ...props, useProjection, useAccess, original: ticket.modelConfirmation })
    : h(RetryAction, props)
}
