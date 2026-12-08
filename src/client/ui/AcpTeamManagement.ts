import { createElement as h, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { ChangeEvent, ReactNode } from 'react'
import { Button, StateDot, closeTopModal, observeComposition } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ScopedModal } from './ScopedModal.ts'
import type {
  GlobalStandardProps,
  HostObservable,
  PropsLocale,
  PropsRuntime,
  InjectFace,
} from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { RemoteStreamFactory } from '@deepseek-ai/dsh-api-gateway/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpRemoteLike, AcpTeamMemberView, AcpAgentSessionSnapshotView } from '../data/acp-remote.ts'
import { agentSessionStream } from '../data/agent-session-stream.ts'
import { AgentSessionMenu } from './AgentSessionMenu.ts'
import { agentControlLabel, type AgentControlGroup } from './agent-session-controls.ts'
import { acpSelectOption } from '../../contract/config-options.ts'
import { applyTeamMode, teamModeChoices, teamSessionMenuGroups } from './team-mode-controls.ts'
import { teamModeLabel } from '../../contract/session-modes.ts'
import { TeamMemberModelControl } from './TeamMemberModelControl.ts'
import { isStableTeamMemberReadError } from './team-approval-actions.ts'
import { interruptTeam } from './team-interrupt.ts'
import { teamActionSummary } from './team-action-summary.ts'
import { projectionRevision } from './team-projection.ts'
import css from './AcpTeamManagement.module.css'
import { useSessionActionAccess, type SessionAccessSource } from './session-action-access.ts'
import { delegationInteractions, isDelegationInteraction } from '../../contract/delegation.ts'
import type { AcpTeamInteractionView } from '../../contract/remote.ts'

type Copy = PropsLocale<'acpActivity'>['t']
type AcpTeamManagementActions = {
  remote: AcpRemoteLike
  streamFactory: RemoteStreamFactory
  isCurrent(sessionId: SessionId): boolean
  interruptMember(member: SessionId): Promise<void>
  status: HostObservable<SessionStatusSnapshot>
  loadMembers(sessionId: SessionId): Promise<readonly AcpTeamMemberView[]>
  sessionAccessSource: SessionAccessSource
}
type ManagedMember = AcpTeamMemberView & { readonly runtimeKnown: boolean }
type InterruptFeedback = Awaited<ReturnType<typeof interruptTeam>> | 'unavailable'

/** Ignore status changes outside the native descendant catalog. */
function useTeamRevision(
  root: SessionId,
  useSessions: GlobalStandardProps['useSessions'],
  status: HostObservable<SessionStatusSnapshot>,
): string {
  const projection = useSessions(
    (state) => {
      const ids: SessionId[] = []
      const revision = projectionRevision(root, state.projectionsBySession, (id) => {
        ids.push(id)
      })
      return { revision, ids }
    },
    (a, b) => a.revision === b.revision,
  )
  const runtime = useSyncExternalStore(status.subscribe, () => {
    const current = status.getSnapshot()
    return JSON.stringify(
      projection.ids.map((id) => [current.get(id)?.running, current.get(id)?.pendingInteraction?.key]),
    )
  })
  return JSON.stringify([projection.revision, runtime])
}

/** ACP settings extend the native catalog; the native owner keeps member navigation. */
export function AcpTeamManagementAction({
  sessionId,
  useSessions,
  loadMembers,
  preferenceAvailable,
  status,
  openManagement,
  t,
}: PropsRuntime<'conversation.session.panel.section'> &
  PropsLocale<'acpActivity'> & {
    loadMembers: AcpTeamManagementActions['loadMembers']
    preferenceAvailable(sessionId: SessionId): Promise<boolean>
    status: AcpTeamManagementActions['status']
    openManagement(sessionId: SessionId): void
  }): ReactNode {
  const revision = useTeamRevision(sessionId, useSessions, status)
  const [available, setAvailable] = useState<{ sessionId: SessionId; visible: boolean } | null>(null)
  useEffect(() => {
    let cancelled = false
    void loadMembers(sessionId)
      .then(async (members) => members.length > 0 || (await preferenceAvailable(sessionId)))
      .then(
        (visible) => {
          if (!cancelled) setAvailable({ sessionId, visible })
        },
        (error: unknown) => {
          if (!cancelled) setAvailable({ sessionId, visible: !isStableTeamMemberReadError(error) })
        },
      )
    return () => {
      cancelled = true
    }
  }, [sessionId, revision, loadMembers, preferenceAvailable])
  if (available === null || available.sessionId !== sessionId || !available.visible) return null
  return h(
    'div',
    { 'data-session-panel-row': '', 'data-acp-team-management': '' },
    h(
      'button',
      { type: 'button', 'data-row-part': 'body', onClick: () => openManagement(sessionId) },
      h('span', { 'data-row-part': 'content' }, t('teamManage')),
    ),
  )
}

export type AcpTeamManagementInjected = AcpTeamManagementActions & {
  hooks: { managementRequest: HostObservable<SessionId | null> }
  closeManagement(): void
}

/** A root-owned dialog survives dismissal of the native catalog that opened it. */
export function AcpTeamManagementOverlay({
  useManagementRequest,
  ...props
}: PropsRuntime<'shell.overlay'> & PropsLocale<'acpActivity'> & InjectFace<AcpTeamManagementInjected>): ReactNode {
  const sessionId = useManagementRequest((value) => value)
  return sessionId === null ? null : h(AcpTeamManagement, { ...props, sessionId, key: sessionId })
}

export function AcpTeamManagement({
  sessionId,
  useSessions,
  useSessionAccess,
  t,
  closeManagement,
  ...actions
}: PropsRuntime<'shell.overlay'> &
  PropsLocale<'acpActivity'> &
  AcpTeamManagementActions & {
    sessionId: SessionId
    closeManagement(): void
  }): ReactNode {
  const composition = useRef<ReturnType<typeof observeComposition> | undefined>(undefined)
  useEffect(() => {
    const observer = observeComposition(document)
    composition.current = observer
    return () => {
      composition.current = undefined
      observer.dispose()
    }
  }, [])
  const revision = useTeamRevision(sessionId, useSessions, actions.status)
  const [refresh, setRefresh] = useState(0)
  const [view, setView] = useState<{
    revision: string
    runtimeRevision: string
    members: readonly AcpTeamMemberView[]
  } | null>(null)
  const runtimeFacts = useSessions((state) =>
    JSON.stringify(
      (view?.members ?? []).map((member) => [
        member.sessionId,
        state.byId[member.sessionId as SessionId]?.running,
        state.projectionsBySession[member.sessionId as SessionId]?.values.modelSelection?.next,
      ]),
    ),
  )
  const runtimeById = new Map<string, boolean | undefined>(
    (JSON.parse(runtimeFacts) as [string, boolean | null, unknown][]).map(([id, running]) => [
      id,
      typeof running === 'boolean' ? running : undefined,
    ]),
  )
  const runtimeRevision = useSyncExternalStore(actions.status.subscribe, () => {
    const current = actions.status.getSnapshot()
    return JSON.stringify([
      runtimeFacts,
      ...(view?.members ?? []).map((member) => [member.sessionId, current.get(member.sessionId as SessionId)?.running]),
    ])
  })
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
          if (!cancelled) setView({ revision, runtimeRevision, members })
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
  }, [sessionId, revision, runtimeRevision, refresh, actions.loadMembers])
  const metadataReady =
    !error && !metadataLoading && view?.revision === revision && view.runtimeRevision === runtimeRevision
  const members: ManagedMember[] = (view?.members ?? []).map((member) => {
    const running =
      actions.status.getSnapshot().get(member.sessionId as SessionId)?.running ?? runtimeById.get(member.sessionId)
    return {
      ...member,
      status: running === undefined ? member.status : running ? 'running' : 'inactive',
      runtimeKnown: running !== undefined,
    }
  })
  const interruptAccess = useSessionActionAccess(
    actions.sessionAccessSource,
    members.map((member) => member.sessionId),
    'subagents/interruptByUser',
  )
  const interruptAll = async (): Promise<void> => {
    if (interruptLock.current || !metadataReady) return
    interruptLock.current = true
    setInterrupting(true)
    setInterruptFeedback(null)
    const current = () => alive.current && actions.isCurrent(sessionId)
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
  const groups = Map.groupBy(members, (member) => member.profileId)
  return h(
    ScopedModal,
    {
      open: true,
      title: t('teamManage'),
      closeLabel: t('teamManageClose'),
      onClose: closeManagement,
      // The native catalog behind this Modal also listens for Escape on document.
      // Its handler must not consume the foreground dialog's key first. Native
      // menus already handle Escape during document capture and retain priority.
      onKeyDownCapture: (event) => {
        if (event.key !== 'Escape') return
        const composing = composition.current?.guards(event.nativeEvent) ?? event.nativeEvent.isComposing
        if (event.defaultPrevented || composing || event.ctrlKey || event.altKey || event.metaKey || event.shiftKey)
          return
        event.preventDefault()
        event.stopPropagation()
        if (!event.repeat) closeTopModal(event.currentTarget.ownerDocument)
      },
      className: css.dialog ?? '',
      contentClassName: css.content ?? '',
      footer: h(
        'div',
        { className: css.footer },
        members.length > 0 || interruptFeedback !== null
          ? h(
              'div',
              { className: css.interrupt },
              members.length > 0
                ? h(
                    Button,
                    {
                      variant: 'ghost',
                      disabled:
                        interrupting ||
                        !metadataReady ||
                        !members.some(
                          (member) =>
                            member.status === 'running' &&
                            member.runtimeKnown &&
                            interruptAccess.allows(member.sessionId),
                        ),
                      title: t('teamInterruptHint'),
                      onClick: () => void interruptAll(),
                    },
                    t(interrupting ? 'teamInterrupting' : 'teamInterruptAll'),
                  )
                : null,
              interruptFeedback !== null
                ? h(
                    'p',
                    { role: interruptError ? 'alert' : 'status', className: interruptError ? css.error : css.hint },
                    interruptFeedback === 'unavailable'
                      ? t('teamInterruptFailed')
                      : teamActionSummary(t, interruptFeedback),
                  )
                : null,
            )
          : null,
        h(
          Button,
          { variant: 'outline', disabled: metadataLoading, onClick: () => setRefresh((value) => value + 1) },
          t('teamRefresh'),
        ),
        h(Button, { variant: 'outline', onClick: closeManagement }, t('teamManageClose')),
      ),
    },
    h(
      'div',
      { 'data-acp-team-panel': '' },
      h(TeamInteractionSetting, {
        sessionId,
        remote: actions.remote,
        isCurrent: actions.isCurrent,
        useSessionAccess,
        sessionAccessSource: actions.sessionAccessSource,
        refresh,
        t,
      }),
      metadataLoading ? h('p', { role: 'status', className: css.hint }, t('teamMetadataLoading')) : null,
      error ? h('p', { role: 'alert', className: css.error }, t('teamManageError')) : null,
      !metadataLoading && !error && members.length === 0
        ? h('p', { className: css.hint }, t('teamMembersEmpty'))
        : null,
      ...[...groups].map(([profileId, grouped]) =>
        h(ModeGroup, {
          key: profileId ?? 'unknown',
          lead: sessionId,
          profileId,
          members: grouped,
          metadataCurrent: metadataReady,
          t,
          useSessionAccess,
          ...actions,
        }),
      ),
    ),
  )
}

const interactionLabels = {
  members: 'delegationMembers',
  interactive: 'delegationInteractive',
  team: 'delegationTeam',
} as const

export function TeamInteractionSetting({
  sessionId,
  remote,
  isCurrent,
  useSessionAccess,
  sessionAccessSource,
  refresh,
  t,
}: Pick<AcpTeamManagementActions, 'remote' | 'isCurrent' | 'sessionAccessSource'> & {
  sessionId: SessionId
  useSessionAccess: GlobalStandardProps['useSessionAccess']
  refresh: number
  t: Copy
}): ReactNode {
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
  }, [sessionId, remote, canRead, refresh])
  if (!canRead) return null
  const save = async (value: string) => {
    if (
      !view ||
      writing.current ||
      !isCurrent(sessionId) ||
      sessionAccessSource(sessionId, 'dshAcp/teamInteraction')?.getSnapshot() !== true ||
      sessionAccessSource(sessionId, 'dshAcp/setTeamInteraction')?.getSnapshot() !== true ||
      (value !== '' && !isDelegationInteraction(value))
    )
      return
    const revision = ++epoch.current
    writing.current = true
    setSaving(true)
    setFailed(false)
    try {
      const result = await remote.setTeamInteraction(sessionId, value === '' ? null : value)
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
  return h(
    'div',
    null,
    view &&
      h(
        'label',
        { className: css.settingRow },
        h('span', { className: css.settingLabel }, t('delegationInput')),
        h(
          'select',
          {
            value: view.interaction ?? '',
            disabled: !canWrite || saving,
            onChange: (event: ChangeEvent<HTMLSelectElement>) => void save(event.currentTarget.value),
          },
          h(
            'option',
            { value: '' },
            t('teamInteractionDefault', { mode: t(interactionLabels[view.defaultInteraction]) }),
          ),
          ...delegationInteractions.map((mode) => h('option', { key: mode, value: mode }, t(interactionLabels[mode]))),
        ),
      ),
    view && h('p', { className: css.hint }, t('delegationInputHint')),
    failed && h('p', { role: 'alert', className: css.error }, t('teamInteractionFailed')),
  )
}

function ModeGroup({
  lead,
  profileId,
  members,
  metadataCurrent,
  t,
  remote,
  streamFactory,
  isCurrent,
  useSessionAccess,
  sessionAccessSource,
}: {
  lead: SessionId
  profileId: string | null
  members: readonly ManagedMember[]
  metadataCurrent: boolean
  t: Copy
  useSessionAccess: GlobalStandardProps['useSessionAccess']
} & AcpTeamManagementActions): ReactNode {
  const modeAccess = useSessionActionAccess(
    sessionAccessSource,
    [lead, ...members.map((member) => member.sessionId)],
    'dshAcp/setTeamMemberMode',
  )
  const modeAllowed = (id: string): boolean => modeAccess.allows(lead) && modeAccess.allows(id)
  const [snapshots, setSnapshots] = useState<Record<string, AcpAgentSessionSnapshotView | null>>({})
  const [menu, setMenu] = useState<string | null>(null)
  const updateMenu = (value: string | null): void => setMenu(value)
  const [busy, setBusy] = useState(false)
  const locked = useRef(false)
  const alive = useRef(true)
  const [result, setResult] = useState<Awaited<ReturnType<typeof applyTeamMode>>>()
  const ids = members.map((member) => member.sessionId).join('|')
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])
  useEffect(() => {
    let disposed = false
    const streams = ids.split('|').map((id) =>
      agentSessionStream(
        remote,
        streamFactory,
        id,
        (snapshot) => {
          if (!disposed) setSnapshots((old) => ({ ...old, [id]: snapshot }))
        },
        () => {
          if (!disposed)
            setSnapshots((old) => ({
              ...old,
              [id]: old[id] ? { ...old[id], editable: false, modeWritable: false, freshness: 'stale' } : null,
            }))
        },
      ),
    )
    streams.forEach((stream) => stream.start())
    return () => {
      disposed = true
      streams.forEach((stream) => {
        void stream.dispose()
      })
    }
  }, [ids, remote, streamFactory])
  const editable = (member: ManagedMember) =>
    modeAllowed(member.sessionId) &&
    metadataCurrent &&
    member.status === 'inactive' &&
    member.runtimeKnown &&
    snapshots[member.sessionId]?.profileId === profileId &&
    snapshots[member.sessionId]?.modeWritable
  const choices = (member: AcpTeamMemberView) => {
    const snapshot = snapshots[member.sessionId]
    return snapshot
      ? teamModeChoices(snapshot).map((choice) => ({
          ...choice,
          current: snapshot.pendingModeId ? snapshot.pendingModeId === choice.id : choice.current,
        }))
      : []
  }
  const batchChoices = [
    ...new Map(members.flatMap((member) => choices(member)).map((choice) => [choice.id, choice])).values(),
  ]
  const change = async (targets: readonly string[], mode: string): Promise<void> => {
    if (locked.current || profileId === null || !metadataCurrent) return
    locked.current = true
    setBusy(true)
    updateMenu(null)
    setResult(undefined)
    const unwrap = <T>(result: { ok: true; value: T } | { ok: false; error: { message: string } }): T => {
      if (!result.ok) throw new Error(result.error.message)
      return result.value
    }
    try {
      const result = await applyTeamMode({
        targets,
        profileId,
        mode,
        isCurrent: () => alive.current && isCurrent(lead),
        canWrite: modeAllowed,
        members: async () => unwrap(await remote.teamMembers(lead)),
        snapshot: async (id) => unwrap(await remote.agentSessionSnapshot(id)),
        write: async (id, value) => {
          const snapshot = unwrap(
            await remote.setTeamMemberMode(lead, id, value.kind === 'mode' ? value.id : String(value.value)),
          )
          if (alive.current) setSnapshots((old) => ({ ...old, [id]: snapshot }))
        },
      })
      if (alive.current) setResult(result)
    } finally {
      locked.current = false
      if (alive.current) setBusy(false)
    }
  }
  const currentLabels = new Set(
    members.map((member) =>
      snapshots[member.sessionId]
        ? teamModeLabel(snapshots[member.sessionId]!, t('teamModeUnknown'))
        : t('teamModeUnknown'),
    ),
  )
  const batchGroup: AgentControlGroup = {
    kind: 'mode',
    id: 'mode',
    name: t('agentControlMode'),
    current: currentLabels.size === 1 ? [...currentLabels][0]! : t('agentControlMixed'),
    choices: batchChoices.map((choice) => ({
      id: choice.id,
      label: choice.name,
      write: choice.write,
      current: members.every((member) => choices(member).some((item) => item.id === choice.id && item.current)),
      disabled:
        busy ||
        !members.some(
          (member) => editable(member) && choices(member).some((item) => item.id === choice.id && !item.current),
        ),
    })),
  }
  return h(
    'section',
    { 'data-acp-mode-group': profileId ?? 'unknown' },
    h(
      'div',
      { className: css.groupHeader },
      h('strong', null, profileId ?? t('teamProfileUnknown')),
      h(AgentSessionMenu, {
        groups: [batchGroup],
        label: t('teamBatchMode'),
        t,
        open: menu === 'batch',
        side: 'bottom',
        align: 'end',
        disabled: batchChoices.length === 0 || profileId === null || busy,
        onOpenChange: (value) => updateMenu(value ? 'batch' : null),
        onSelect: (choice) => {
          void change(
            members.map((member) => member.sessionId),
            choice.write.kind === 'mode' ? choice.write.id : String(choice.write.value),
          )
        },
      }),
    ),
    h(
      'div',
      { className: css.roster },
      ...members.map((member) => {
        const snapshot = snapshots[member.sessionId]
        const modeNotice = snapshot?.pendingModeId
          ? t('teamModePending', { mode: teamModeLabel({ ...snapshot, pendingModeId: null }, t('teamModeUnknown')) })
          : null
        const reported = acpSelectOption(snapshot?.configOptions, 'model')
        const model = member.model ?? (reported !== undefined ? reported.currentValue : null)
        return h(
          'article',
          { key: member.sessionId, className: css.member, 'data-acp-managed-member': member.name },
          h(
            'div',
            { className: css.memberHeader },
            h(StateDot, {
              state: member.status === 'running' ? 'ongoing' : 'idle',
            }),
            h('span', { className: css.memberName }, member.name),
            h(
              'span',
              { className: css.hint },
              t(member.runtimeKnown ? `teamStatus${member.status}` : 'teamStatusunknown'),
            ),
          ),
          h(
            'div',
            { className: css.settings },
            h(
              'div',
              { className: css.settingRow },
              h('span', { className: css.settingLabel }, t('teamModelLabel')),
              h(
                'div',
                { className: css.settingValue },
                h(TeamMemberModelControl, {
                  lead,
                  member,
                  initialModel: model,
                  sessionReady:
                    metadataCurrent &&
                    member.runtimeKnown &&
                    snapshot != null &&
                    snapshot.profileId === member.profileId,
                  remote,
                  t,
                  isCurrent,
                  useSessionAccess,
                  sessionAccessSource,
                }),
              ),
            ),
            h(
              'div',
              { className: css.settingRow },
              h('span', { className: css.settingLabel }, t('teamModeLabel')),
              h(
                'div',
                { className: css.settingValue },
                h(
                  'div',
                  { className: css.modeControl },
                  h(AgentSessionMenu, {
                    groups: snapshot ? teamSessionMenuGroups(snapshot, t, !busy && editable(member) === true) : [],
                    ...(!editable(member)
                      ? {
                          footer: [
                            {
                              type: 'label' as const,
                              id: 'read-only',
                              text: t(member.status === 'running' ? 'agentControlRunning' : 'agentControlReadOnly'),
                            },
                          ],
                        }
                      : {}),
                    label: snapshot ? agentControlLabel(snapshot, t) : t('teamModeUnknown'),
                    t,
                    open: menu === member.sessionId,
                    side: 'bottom',
                    align: 'end',
                    disabled: !snapshot || choices(member).length === 0 || busy,
                    onOpenChange: (value) => updateMenu(value ? member.sessionId : null),
                    onSelect: (choice) => {
                      void change(
                        [member.sessionId],
                        choice.write.kind === 'mode' ? choice.write.id : String(choice.write.value),
                      )
                    },
                  }),
                  h(
                    'div',
                    { className: css.settingNotice, 'data-member-mode-notice': '', role: 'status' },
                    modeNotice ? h('span', { title: modeNotice, 'data-member-pending-mode': '' }, modeNotice) : null,
                  ),
                ),
              ),
            ),
          ),
        )
      }),
    ),
    result
      ? h(
          'p',
          { role: result.failed > 0 ? 'alert' : 'status', className: result.failed > 0 ? css.error : css.hint },
          teamActionSummary(t, result),
        )
      : null,
    !result || (result.skipped === 0 && result.failed === 0)
      ? null
      : h(
          'details',
          { className: css.resultDetails },
          h('summary', null, t('teamResultDetails')),
          h(
            'ul',
            null,
            ...result.members.map((result) =>
              h(
                'li',
                { key: result.sessionId },
                `${members.find((member) => member.sessionId === result.sessionId)?.name ?? result.sessionId}: ${t(`teamResult${result.reason}`)}`,
              ),
            ),
          ),
        ),
  )
}
