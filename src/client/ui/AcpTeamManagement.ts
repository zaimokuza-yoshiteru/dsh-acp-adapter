import { createElement as h, useEffect, useRef, useState, type KeyboardEvent, type ReactNode } from 'react'
import { IconChevronRightOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { GlobalStandardProps, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type {} from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { UseSessionStatus } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpRemoteLike, AcpTeamMemberView } from '../data/acp-remote.ts'
import type { AcpTeamInteractionView } from '../../contract/remote.ts'
import { isStableTeamMemberReadError } from './team-approval-actions.ts'
import { interruptTeam } from './team-interrupt.ts'
import { teamActionSummary } from './team-action-summary.ts'
import { projectionRevision } from './team-projection.ts'
import { useSessionActionAccess, type SessionAccessSource } from './session-action-access.ts'
import { selectedAgentProvider } from './composer-provider.ts'
import { DelegationInput } from './DelegationInput.ts'
import { RestoreMemberModel } from './RestoreMemberModel.ts'
import css from './AcpTeamManagement.module.css'

type Copy = PropsLocale<'acpActivity'>['t']
type AcpTeamManagementActions = {
  remote: AcpRemoteLike
  isCurrent(sessionId: SessionId): boolean
  interruptMember(member: SessionId): Promise<void>
  loadMembers(sessionId: SessionId): Promise<readonly AcpTeamMemberView[]>
  sessionAccessSource: SessionAccessSource
  openAside(lead: SessionId, member: SessionId): boolean
  openModels: (() => void) | undefined
  ownerSignal: AbortSignal
}
type InterruptFeedback = Awaited<ReturnType<typeof interruptTeam>> | 'unavailable'

/** Only inspect the lead while the native model menu is open. A native lead
 * with existing ACP members may also need to restore its policy. */
export function AcpDelegationOption({
  sessionId,
  useSession,
  useSessions,
  useSessionAccess,
  useProjection,
  locked,
  openPane,
  t,
  remote,
  loadMembers,
  owns,
}: PropsRuntime<'conversation.input.model.options'> &
  PropsLocale<'acpActivity'> &
  Pick<AcpTeamManagementActions, 'remote' | 'loadMembers'> & {
    owns(provider: string | undefined): boolean
  }): ReactNode {
  const child = useSession((snapshot) => snapshot.subagent !== null)
  const listedChild = useSessions((state) => state.byId[sessionId]?.origin === 'subagent')
  const canRead = useSessionAccess(sessionId, 'dshAcp/teamMembers')
  const canReadPolicy = useSessionAccess(sessionId, 'dshAcp/teamInteraction')
  // Synchronous entries also let DSH restore focus on Escape without another remote read.
  const team = useProjection('agentTeam')
  const model = useProjection('modelSelection')
  const known = canReadPolicy && (team?.enabled === true || owns(selectedAgentProvider(model)))
  const eligible = canRead && !child && !listedChild
  const [lead, setLead] = useState<SessionId | null>(null)
  useEffect(() => {
    setLead(null)
    if (!eligible || known) return
    let cancelled = false
    const check = async () => {
      if (canReadPolicy) {
        const policy = await remote.teamInteraction(sessionId)
        if (policy.ok && policy.value?.availableBeforeMembers) return true
      }
      return !cancelled && (await loadMembers(sessionId)).length > 0
    }
    void check().then(
      (visible) => {
        if (!cancelled && visible) setLead(sessionId)
      },
      (error) => {
        if (!cancelled && !isStableTeamMemberReadError(error)) setLead(sessionId)
      },
    )
    return () => {
      cancelled = true
    }
  }, [sessionId, eligible, known, canReadPolicy, remote, loadMembers])
  if (!eligible || (!known && lead !== sessionId)) return null
  const title = t('teamDelegation')
  return h(
    'button',
    {
      type: 'button',
      role: 'menuitem',
      className: css.option,
      'data-model-menu-pane': 'acp-delegation',
      disabled: locked,
      onClick: () => openPane({ key: 'acp-delegation', title }),
    },
    title,
    h(IconChevronRightOutlineRegular, { size: 12 }),
  )
}

type PaneProps = PropsRuntime<'conversation.input.model.pane'> & PropsLocale<'acpActivity'> & AcpTeamManagementActions

// DSH closes a detail pane on Tab and handles arrows as menu movement.
// Inside this multi-control pane, let native selects and inner Tab stops work first.
function onPaneKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
  if (event.key === 'ArrowUp' || event.key === 'ArrowDown') {
    if ((event.target as HTMLElement).tagName === 'SELECT') event.stopPropagation()
    return
  }
  if (event.key !== 'Tab') return
  const controls = Array.from(event.currentTarget.querySelectorAll('button:enabled, select:enabled'))
  const current = controls.indexOf(event.target as Element)
  if (current >= 0 && controls[current + (event.shiftKey ? -1 : 1)]) event.stopPropagation()
}

export function AcpDelegationPane(props: PaneProps): ReactNode {
  const { sessionId, useSessionAccess, dismiss, t, openModels, ownerSignal } = props
  const canRead = useSessionAccess(sessionId, 'dshAcp/teamMembers')
  // An unloaded keyed slot has no way to handle Escape. Close its native shell first.
  useEffect(() => {
    if (!canRead || ownerSignal.aborted) return dismiss()
    ownerSignal.addEventListener('abort', dismiss, { once: true })
    return () => ownerSignal.removeEventListener('abort', dismiss)
  }, [ownerSignal, canRead, dismiss])
  if (!canRead) return null
  return h(
    'div',
    { key: sessionId, className: css.pane, onKeyDown: onPaneKeyDown, 'data-acp-delegation': '' },
    openModels &&
      h(
        'button',
        {
          type: 'button',
          className: css.option,
          autoFocus: true,
          onClick: () => {
            dismiss()
            openModels()
          },
        },
        t('teamGlobalModels'),
        h(IconChevronRightOutlineRegular, { size: 12 }),
      ),
    openModels && h('p', { className: css.hint }, t('teamModelScope')),
    h(TeamInteractionSetting, props),
    h(MemberActions, props),
  )
}

/** Ignore status changes outside the native descendant catalog. */
function useTeamRevision(
  root: SessionId,
  useSessions: GlobalStandardProps['useSessions'],
  useSessionStatus: UseSessionStatus,
) {
  const projection = useSessions(
    (state) => {
      const ids: [SessionId, boolean | undefined][] = []
      const revision = projectionRevision(root, state.projectionsBySession, (id) => {
        const running = state.byId[id]?.running
        ids.push([id, running])
        return running
      })
      return { revision, ids }
    },
    (a, b) => a.revision === b.revision,
  )
  return useSessionStatus(
    (current) => {
      const rows = projection.ids.map(([id, running]) => [id, current.get(id)?.running ?? running] as const)
      return { revision: JSON.stringify([projection.revision, rows]), runtime: new Map(rows) }
    },
    (a, b) => a.revision === b.revision,
  )
}

function MemberActions({
  sessionId,
  useSessions,
  useSessionStatus,
  useSessionAccess,
  dismiss,
  t,
  reportFailure,
  ...actions
}: PaneProps): ReactNode {
  const { revision, runtime } = useTeamRevision(sessionId, useSessions, useSessionStatus)
  const [refresh, setRefresh] = useState(0)
  const [view, setView] = useState<{ revision: string; members: readonly AcpTeamMemberView[] } | null>(null)
  const [error, setError] = useState(false)
  const [metadataLoading, setMetadataLoading] = useState(true)
  const [interrupting, setInterrupting] = useState(false)
  const [interruptFeedback, setInterruptFeedback] = useState<InterruptFeedback | null>(null)
  const interruptLock = useRef(false)
  const alive = useRef(true)
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    let cancelled = false
    setError(false)
    setMetadataLoading(true)
    void actions
      .loadMembers(sessionId)
      .then(
        (members) => {
          if (!cancelled) setView({ revision, members })
        },
        () => {
          if (!cancelled) setError(true)
        },
      )
      .finally(() => {
        if (!cancelled) setMetadataLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [sessionId, revision, refresh, actions.loadMembers])
  const metadataReady = !error && !metadataLoading && view?.revision === revision
  const members = (metadataReady ? view.members : []).map((member) => {
    const running = runtime.get(member.sessionId as SessionId)
    return {
      ...member,
      status: running === undefined ? member.status : running ? ('running' as const) : ('inactive' as const),
      runtimeKnown: running !== undefined,
    }
  })
  const interruptAccess = useSessionActionAccess(
    actions.sessionAccessSource,
    members.filter((member) => member.status === 'running' && member.runtimeKnown).map((member) => member.sessionId),
    'subagents/interruptByUser',
  )
  const interruptAll = async (): Promise<void> => {
    if (interruptLock.current || !metadataReady) return
    interruptLock.current = true
    setInterrupting(true)
    setInterruptFeedback(null)
    const current = () =>
      alive.current &&
      actions.isCurrent(sessionId) &&
      actions.sessionAccessSource(sessionId, 'dshAcp/teamMembers')?.getSnapshot() === true
    let membershipReadSucceeded = false
    try {
      const result = await interruptTeam({
        lead: sessionId,
        targets: members
          .filter((member) => member.status === 'running' && member.runtimeKnown)
          .map((member) => member.sessionId),
        isCurrent: current,
        canInterrupt: (id) => interruptAccess.allows(id),
        members: async () => {
          const result = await actions.remote.teamMembers(sessionId)
          if (!result.ok) throw new Error(result.error.message)
          membershipReadSucceeded = true
          return result.value
        },
        interrupt: (id) => actions.interruptMember(id as SessionId),
      })
      if (current()) setInterruptFeedback(result)
    } catch {
      if (current()) setInterruptFeedback('unavailable')
    } finally {
      interruptLock.current = false
      if (alive.current) {
        setInterrupting(false)
        if (membershipReadSucceeded) setRefresh((value) => value + 1)
      }
    }
  }
  const interruptError = interruptFeedback === 'unavailable' || (interruptFeedback?.failed ?? 0) > 0

  const running = members.some((m) => m.status === 'running' && m.runtimeKnown && interruptAccess.allows(m.sessionId))
  const reload = () => setRefresh((value) => value + 1)
  return h(
    'div',
    { className: css.actions },
    error && h('button', { type: 'button', className: css.option, onClick: reload }, t('teamManageError')),
    h(MemberSidebar, {
      members,
      sessionAccessSource: actions.sessionAccessSource,
      t,
      open: (id) => {
        if (actions.openAside(sessionId, id)) dismiss()
      },
    }),
    (running || interrupting) &&
      h(
        'button',
        {
          type: 'button',
          className: css.option,
          disabled: interrupting,
          onClick: () => {
            void interruptAll()
          },
          title: t('teamInterruptHint'),
        },
        t(interrupting ? 'teamInterrupting' : 'teamInterruptAll'),
      ),
    interruptFeedback &&
      h(
        'p',
        { role: interruptError ? 'alert' : 'status', className: interruptError ? css.error : css.hint },
        interruptFeedback === 'unavailable' ? t('teamInterruptFailed') : teamActionSummary(t, interruptFeedback),
      ),
    members.map((member) =>
      member.pendingModel && member.model && member.status === 'inactive' && member.modelWritable
        ? h(RestoreMemberModel, {
            key: member.sessionId,
            lead: sessionId,
            member,
            t,
            useSessionAccess,
            reload,
            reportFailure,
            remote: actions.remote,
            isCurrent: actions.isCurrent,
            sessionAccessSource: actions.sessionAccessSource,
          })
        : null,
    ),
  )
}

/** The native activity opens in the main view. Keep the lead visible when the user asks for a sidebar. */
function MemberSidebar({
  members,
  sessionAccessSource,
  open,
  t,
}: {
  members: readonly AcpTeamMemberView[]
  sessionAccessSource: SessionAccessSource
  open(id: SessionId): void
  t: Copy
}): ReactNode {
  const follow = useSessionActionAccess(
    sessionAccessSource,
    members.map((member) => member.sessionId),
    'session/follow',
  )
  const available = members.filter((member) => follow.allows(member.sessionId))
  if (!available.length) return null
  const single = available.length === 1 ? available[0] : undefined
  const label = single ? t('teamOpenAside', { name: single.name }) : t('teamSelectAside')

  if (single)
    return h(
      'button',
      { type: 'button', className: css.option, onClick: () => open(single.sessionId as SessionId) },
      label,
    )
  return h(
    'select',
    {
      value: '',
      'aria-label': label,
      onChange: (event: React.ChangeEvent<HTMLSelectElement>) => {
        const id = event.currentTarget.value
        if (available.some((member) => member.sessionId === id) && follow.allows(id)) open(id as SessionId)
      },
    },
    h('option', { value: '', disabled: true }, label),
    ...available.map((m) => h('option', { key: m.sessionId, value: m.sessionId }, m.name)),
  )
}

export function TeamInteractionSetting({
  sessionId,
  remote,
  isCurrent,
  useSessionAccess,
  useProjection,
  sessionAccessSource,
  t,
}: Pick<AcpTeamManagementActions, 'remote' | 'isCurrent' | 'sessionAccessSource'> & {
  sessionId: SessionId
  useSessionAccess: GlobalStandardProps['useSessionAccess']
  useProjection: PaneProps['useProjection']
  t: Copy
}): ReactNode {
  const teamEnabled = useProjection('agentTeam', (team) => team?.enabled)
  const canRead = useSessionAccess(sessionId, 'dshAcp/teamInteraction')
  const canWrite = useSessionAccess(sessionId, 'dshAcp/setTeamInteraction')
  const [view, setView] = useState<AcpTeamInteractionView | null>(null)
  const [failed, setFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const epoch = useRef(0)
  const writing = useRef(false)
  useEffect(() => {
    const revision = ++epoch.current
    setView(null)
    setFailed(false)
    setSaving(false)
    if (!canRead) return
    void remote.teamInteraction(sessionId).then(
      (result) => {
        if (epoch.current !== revision) return
        if (result.ok) setView(result.value)
        else setFailed(true)
      },
      () => {
        if (epoch.current === revision) setFailed(true)
      },
    )
    return () => {
      epoch.current++
    }
  }, [sessionId, remote, canRead])
  if (!canRead) return null
  const save = async (value: AcpTeamInteractionView['interaction']) => {
    if (
      !view ||
      writing.current ||
      !isCurrent(sessionId) ||
      sessionAccessSource(sessionId, 'dshAcp/teamInteraction')?.getSnapshot() !== true ||
      sessionAccessSource(sessionId, 'dshAcp/setTeamInteraction')?.getSnapshot() !== true
    )
      return
    const revision = ++epoch.current
    writing.current = true
    setSaving(true)
    setFailed(false)
    try {
      const result = await remote.setTeamInteraction(sessionId, value)
      if (epoch.current !== revision || !isCurrent(sessionId)) return
      if (result.ok) setView(result.value)
      else setFailed(true)
    } catch {
      if (epoch.current === revision) setFailed(true)
    } finally {
      writing.current = false
      if (epoch.current === revision) setSaving(false)
    }
  }
  const inheritedBackground = view?.interaction === null && view.defaultInteraction === 'team'
  const hint =
    inheritedBackground && teamEnabled !== true
      ? teamEnabled === false
        ? 'teamBackgroundLeadHint'
        : 'delegationTeamHint'
      : 'delegationInputHint'
  return h(
    'div',
    null,
    view &&
      h(DelegationInput, {
        t,
        value: view.interaction,
        inherited: view.defaultInteraction,
        teamEnabled,
        disabled: !canWrite || saving,
        onChange: save,
      }),
    view && h('p', { className: css.hint }, t(hint)),
    failed && h('p', { role: 'alert', className: css.error }, t('teamInteractionFailed')),
  )
}
