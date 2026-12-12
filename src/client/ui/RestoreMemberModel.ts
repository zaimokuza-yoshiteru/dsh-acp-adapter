import { createElement as h, useEffect, useRef, useState } from 'react'
import type { GlobalStandardProps, PropsLocale } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpRemoteLike, AcpTeamMemberView } from '../data/acp-remote.ts'
import type { SessionAccessSource } from './session-action-access.ts'
import { isAcpCurrentConfigModel } from '../../contract/model-selection.ts'
import css from './AcpTeamManagement.module.css'

/** A saved switch from an older release can block the next wake. DSH owns
 * the normal picker; this exception can only restore the confirmed model. */
export function RestoreMemberModel({
  lead,
  member,
  remote,
  sessionAccessSource,
  useSessionAccess,
  isCurrent,
  t,
  reportFailure,
  reload,
}: {
  lead: SessionId
  member: AcpTeamMemberView
  remote: Pick<AcpRemoteLike, 'setTeamMemberModel'>
  sessionAccessSource: SessionAccessSource
  useSessionAccess: GlobalStandardProps['useSessionAccess']
  isCurrent(sessionId: SessionId): boolean
  t: PropsLocale<'acpActivity'>['t']
  reportFailure(message: string): void
  reload(): void
}) {
  const id = member.sessionId as SessionId
  const leadWrite = useSessionAccess(lead, 'dshAcp/setTeamMemberModel')
  const memberWrite = useSessionAccess(id, 'dshAcp/setTeamMemberModel')
  const nativeWrite = useSessionAccess(id, 'subagents/selectModelByUser')
  const [busy, setBusy] = useState(false)
  const lock = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  const model = member.model
  if (
    !model ||
    !member.pendingModel ||
    !member.modelWritable ||
    member.status !== 'inactive' ||
    !leadWrite ||
    !memberWrite ||
    !nativeWrite
  )
    return null
  const restore = async () => {
    if (
      lock.current ||
      !alive.current ||
      !isCurrent(lead) ||
      sessionAccessSource(lead, 'dshAcp/teamMembers')?.getSnapshot() !== true ||
      sessionAccessSource(lead, 'dshAcp/setTeamMemberModel')?.getSnapshot() !== true ||
      sessionAccessSource(id, 'dshAcp/setTeamMemberModel')?.getSnapshot() !== true ||
      sessionAccessSource(id, 'subagents/selectModelByUser')?.getSnapshot() !== true
    )
      return
    lock.current = true
    setBusy(true)
    try {
      const result = await remote.setTeamMemberModel(lead, id, model)
      if (!result.ok) throw new Error(result.error.message)
      if (alive.current && isCurrent(lead)) reload()
    } catch {
      if (alive.current && isCurrent(lead)) reportFailure(t('teamModelSaveFailed'))
    } finally {
      lock.current = false
      if (alive.current) setBusy(false)
    }
  }
  return h(
    'button',
    {
      type: 'button',
      className: css.option,
      disabled: busy,
      onClick: () => {
        void restore()
      },
    },
    t('teamRestoreModel', {
      name: member.name,
      model: isAcpCurrentConfigModel(model) ? t('agentCurrentConfiguration') : model,
    }),
  )
}
