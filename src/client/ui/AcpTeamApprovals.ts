import { createElement as h, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import type { MouseEvent, ReactNode } from 'react'
import css from './AcpTeamApprovals.module.css'
import { Button, isBehindModal, StateDot } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { ScopedModal } from './ScopedModal.ts'
import type { PropsLocale, PropsRuntime, HostObservable } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SessionStatusSnapshot } from '@deepseek-ai/dsh-client-ui-session-status/client'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpApprovalChildView } from '../data/acp-remote.ts'
import {
  actionableChildRequest,
  answerTeamRequests,
  childRequestDisplayKey,
  childRequestKind,
  isStableTeamMemberReadError,
  readTeamMembersUntilAvailable,
  teamApproval,
  type teamRequestSource,
  type TeamApproval,
} from './team-approval-actions.ts'
import { focusRequestSurface, nativeRequestAttribute } from './reveal-child-request.ts'
import type { SessionPendingInteractionBase } from '@deepseek-ai/dsh-client-ui-session/client'

export interface AcpTeamApprovalActions {
  readonly status: HostObservable<SessionStatusSnapshot>
  loadChildren(sessionId: SessionId): Promise<readonly AcpApprovalChildView[]>
  isCurrent(sessionId: SessionId): boolean
  openMember(
    parent: SessionId,
    child: AcpApprovalChildView,
    pending: SessionPendingInteractionBase,
    button: HTMLButtonElement,
    signal: AbortSignal,
  ): Promise<void>
  resolveReason(reason: NonNullable<ReturnType<typeof teamApproval>>['displayReason']): string | undefined
}

// Match the collision-safe identity shown by the native full-choice permission card.
function shortSessionId(id: string, ids: readonly string[]): string {
  let length = Math.min(8, id.length)
  while (length < id.length && ids.some((other) => other !== id && other.startsWith(id.slice(0, length)))) length++
  return id.slice(0, length)
}

/** Present and answer the original member-owned carriers without changing the active conversation. */
export function AcpTeamApprovals({
  sessionId,
  useSessions,
  t,
  status,
  loadChildren,
  openMember,
  isCurrent,
  resolveReason,
  requests,
}: PropsRuntime<'conversation.input.dock'> &
  PropsLocale<'acpActivity'> &
  AcpTeamApprovalActions & { requests: ReturnType<typeof teamRequestSource> }): ReactNode {
  const inFlight = useRef(new Set<SessionPendingInteractionBase>())
  const epoch = useRef(0)
  const runController = useRef<AbortController | undefined>(undefined)
  const navigation = useRef<AbortController | undefined>(undefined)
  const revealRow = useRef<SessionPendingInteractionBase | undefined>(undefined)
  const requestIdentity = useRef<{ ids: WeakMap<object, number>; next: number } | undefined>(undefined)
  if (requestIdentity.current === undefined) requestIdentity.current = { ids: new WeakMap(), next: 0 }
  const [busy, setBusy] = useState(false)
  const [batchReview, setBatchReview] = useState<{
    parent: SessionId
    entries: readonly { member: string; request: TeamApproval }[]
  }>()
  useEffect(() => {
    ++epoch.current
    runController.current?.abort()
    runController.current = undefined
    setBusy(false)
    setBatchReview(undefined)
    setActionError(undefined)
    return () => {
      ++epoch.current
      runController.current?.abort()
      navigation.current?.abort()
      revealRow.current = undefined
    }
  }, [sessionId])
  const [folded, setFolded] = useState<{ parent: SessionId; requests: ReadonlySet<string> }>()
  const pendingCarriers = useSyncExternalStore(requests.subscribe, requests.getSnapshot)
  const enabled = isCurrent(sessionId)
  const candidates = pendingCarriers.map((row) => row.sessionId)
  const revision = JSON.stringify(pendingCarriers.map((row) => [row.sessionId, row.parentId]))
  const [actionError, setActionError] = useState<
    | { key: 'teamApprovalLoadFailed' | 'teamApprovalRechecking' | 'teamApprovalOpenFailed' }
    | { key: 'teamAnswerFailed'; count: number }
    | undefined
  >(undefined)
  const pendingKeys = pendingCarriers
    .map(({ sessionId: memberId, pending }) => {
      const identity = requestIdentity.current!
      let id = identity.ids.get(pending)
      if (id === undefined) {
        id = ++identity.next
        identity.ids.set(pending, id)
      }
      return JSON.stringify([memberId, pending.key, id])
    })
    .join('\n')
  const [eligible, setEligible] = useState<
    | { sessionId: SessionId; revision: string; pendingKeys: string; children: readonly AcpApprovalChildView[] }
    | { sessionId: SessionId; revision: string; pendingKeys: string; loading: true }
    | { sessionId: SessionId; revision: string; pendingKeys: string; failed: true }
    | undefined
  >(undefined)
  useEffect(() => {
    let cancelled = false
    setActionError(undefined)
    if (!enabled || pendingKeys === '') {
      setEligible(undefined)
      return () => {
        cancelled = true
      }
    }
    const controller = new AbortController()
    const currentEpoch = epoch.current
    const capturedPendingIsCurrent = () =>
      pendingCarriers.every(
        ({ sessionId: memberId, pending }) => status.getSnapshot().get(memberId)?.pendingInteraction === pending,
      )
    const active = () =>
      !cancelled &&
      !controller.signal.aborted &&
      epoch.current === currentEpoch &&
      isCurrent(sessionId) &&
      capturedPendingIsCurrent()
    setEligible({ sessionId, revision, pendingKeys, loading: true })
    void readTeamMembersUntilAvailable(sessionId, loadChildren, active, { signal: controller.signal })
      .then((members) => {
        if (!active()) return
        if (members === undefined) {
          setEligible(undefined)
          return
        }
        setEligible({ sessionId, revision, pendingKeys, children: members })
      })
      .catch((error: unknown) => {
        if (!active() || !isStableTeamMemberReadError(error)) return
        setEligible({ sessionId, revision, pendingKeys, failed: true })
        setActionError({ key: 'teamApprovalLoadFailed' })
      })
    return () => {
      cancelled = true
      controller.abort()
    }
  }, [enabled, pendingKeys, sessionId, revision, loadChildren, isCurrent, status])
  const eligibleMatches =
    eligible !== undefined &&
    eligible.sessionId === sessionId &&
    eligible.revision === revision &&
    eligible.pendingKeys === pendingKeys
  const children = eligibleMatches && eligible !== undefined && 'children' in eligible ? eligible.children : undefined
  const sessionIds = useSessions(
    (state) => (pendingCarriers.length ? Object.keys(state.byId) : []),
    (left, right) => left.length === right.length && left.every((id, i) => id === right[i]),
  )
  const waiting = (children ?? []).flatMap((member) => {
    const id = member.sessionId as SessionId
    const request = pendingCarriers.find((row) => row.sessionId === id)?.pending
    if (member.sessionId === sessionId || !candidates.includes(id) || !request) return []
    return [{ member, request, key: childRequestDisplayKey(request, member), kind: childRequestKind(request) }]
  })
  // Keep a user's fold across temporary withdrawal or redelivery of the same verified request.
  // Rows and decisions always use the current carrier, independently of this presentation key.
  const expanded = folded?.parent !== sessionId || waiting.some((row) => !folded.requests.has(row.key))
  const approvals = waiting.flatMap(({ member, request }) => {
    const value = teamApproval(request)
    return value === undefined
      ? []
      : [
          {
            member: member.path
              .map((part) => `${part.name} · ${shortSessionId(part.sessionId, sessionIds)}`)
              .join(' › '),
            request: value,
          },
        ]
  })
  const visit = (event: MouseEvent<HTMLButtonElement>, row: (typeof waiting)[number], fromFold: boolean) => {
    const { member, request } = row
    if (
      !isCurrent(sessionId) ||
      status.getSnapshot().get(request.sessionId)?.pendingInteraction !== request ||
      !actionableChildRequest(request)
    )
      return
    navigation.current?.abort()
    if (fromFold && (member.mode !== 'continuable' || !nativeRequestAttribute(request.kind))) {
      revealRow.current = request
      setFolded(undefined)
      return
    }
    const controller = new AbortController()
    navigation.current = controller
    const button = event.currentTarget
    const doc = button.ownerDocument
    // An outstanding lookup must not steal focus from the user's next action.
    const cancel = () => controller.abort()
    doc.addEventListener('keydown', cancel, { capture: true, signal: controller.signal })
    doc.addEventListener('pointerdown', cancel, { capture: true, signal: controller.signal })
    void openMember(sessionId, member, request, button, controller.signal)
      .catch(() => {
        if (
          !controller.signal.aborted &&
          isCurrent(sessionId) &&
          status.getSnapshot().get(request.sessionId)?.pendingInteraction === request
        )
          setActionError({ key: 'teamApprovalOpenFailed' })
      })
      .finally(() => {
        controller.abort()
      })
  }
  const run = async (
    requests: readonly { pending: SessionPendingInteractionBase; answer: () => Promise<void> }[],
  ): Promise<void> => {
    if (busy || runController.current !== undefined || !isCurrent(sessionId)) return
    const currentEpoch = epoch.current
    const controller = new AbortController()
    runController.current = controller
    let settling = false
    const active = () => !controller.signal.aborted && epoch.current === currentEpoch && isCurrent(sessionId)
    const requestSetIsCurrent = () =>
      requests.every(
        (request) => status.getSnapshot().get(request.pending.sessionId)?.pendingInteraction === request.pending,
      )
    const unsubscribe = status.subscribe(() => {
      if (!settling && !requestSetIsCurrent()) controller.abort()
    })
    setBusy(true)
    setActionError(undefined)
    try {
      const members = await readTeamMembersUntilAvailable(
        sessionId,
        loadChildren,
        () => active() && requestSetIsCurrent(),
        {
          onFailure: () => {
            if (active() && requestSetIsCurrent()) setActionError({ key: 'teamApprovalRechecking' })
          },
          signal: controller.signal,
        },
      )
      if (!active()) return
      if (members === undefined || !requestSetIsCurrent()) {
        setActionError(undefined)
        return
      }
      setActionError(undefined)
      const allowed = new Set(
        members.filter((member) => member.sessionId !== sessionId).map((member) => member.sessionId as SessionId),
      )
      settling = true
      const failures = await answerTeamRequests(requests, status.getSnapshot, allowed, active, inFlight.current)
      if (active() && failures > 0) setActionError({ key: 'teamAnswerFailed', count: failures })
    } catch {
      if (active()) setActionError({ key: 'teamApprovalLoadFailed' })
    } finally {
      unsubscribe()
      if (runController.current === controller) runController.current = undefined
      if (active()) setBusy(false)
      else if (epoch.current === currentEpoch && isCurrent(sessionId)) {
        setActionError(undefined)
        setBusy(false)
      }
    }
  }
  const review = batchReview?.parent === sessionId ? batchReview : undefined
  const scopeChanged = review?.entries.some(
    ({ request }) =>
      status.getSnapshot().get(request.sessionId)?.pendingInteraction !== request ||
      !pendingCarriers.some((row) => row.pending === request) ||
      !actionableChildRequest(request),
  )
  const card = useRef<HTMLElement>(null)
  const cancel = useRef<HTMLButtonElement>(null)
  const confirm = useRef<HTMLButtonElement>(null)
  const returnTo = useRef<HTMLElement | null>(null)
  const closeBatch = () => {
    returnTo.current = card.current?.closest<HTMLElement>('[data-conversation-session]') ?? null
    setBatchReview(undefined)
  }
  useLayoutEffect(() => {
    // Disabling the focused confirmation can move focus to body before this commit finishes.
    const button = cancel.current
    if (scopeChanged && button && !isBehindModal(button)) {
      const doc = button.ownerDocument
      if (doc.activeElement === confirm.current || doc.activeElement === doc.body) button.focus()
    }
  }, [scopeChanged])
  useLayoutEffect(() => {
    // Modal restores its own trigger when possible. A changed batch may have removed it or the entire card.
    const chat = returnTo.current
    returnTo.current = null
    if (!chat?.isConnected || chat.dataset.conversationSession !== sessionId || isBehindModal(chat)) return
    const doc = chat.ownerDocument
    if (doc.activeElement !== doc.body) return
    const row = card.current?.querySelector<HTMLElement>('[data-team-pending-member]')
    if (row) return focusRequestSurface(row)
    // The empty card may only be a loading placeholder. A later request must not reclaim focus.
    chat.querySelector<HTMLElement>('[data-composer-input]')?.focus()
    if (doc.activeElement === doc.body && card.current) focusRequestSurface(card.current)
  }, [review, sessionId])
  const confirmBatch = () => {
    if (!review || scopeChanged || busy || !isCurrent(sessionId)) return
    setBatchReview(undefined)
    void run(review.entries.map(({ request }) => ({ pending: request, answer: () => request.answer('allowed-once') })))
  }
  const error = actionError === undefined ? undefined : t(actionError.key, actionError)
  const loading = pendingKeys !== '' && children === undefined
  if (!enabled || (waiting.length === 0 && error === undefined && !loading && !review)) return null
  const count = (
    kind: (typeof waiting)[number]['kind'],
    one: 'teamApprovalOne' | 'teamQuestionOne' | 'teamOtherOne',
    many: 'teamApprovalMany' | 'teamQuestionMany' | 'teamOtherMany',
  ) => {
    const total = waiting.filter((row) => row.kind === kind).length
    return total === 0 ? undefined : total === 1 ? t(one) : t(many, { count: total })
  }
  const pendingTitle =
    pendingKeys !== '' && children === undefined
      ? eligibleMatches && eligible !== undefined && 'failed' in eligible
        ? t('teamPendingUncounted')
        : t('teamPendingLoading')
      : [
          count('approval', 'teamApprovalOne', 'teamApprovalMany'),
          count('question', 'teamQuestionOne', 'teamQuestionMany'),
          count('other', 'teamOtherOne', 'teamOtherMany'),
        ]
          .filter(Boolean)
          .join(' · ') || t('teamPendingUncounted')
  return h(
    'section',
    {
      className: css.card,
      ref: card,
      'data-acp-team-approvals': '',
      'data-acp-child-approvals': '',
      'aria-label': pendingTitle,
    },
    h(
      'div',
      { className: css.header },
      h(StateDot, { state: 'warning' }),
      h('strong', { role: 'status', 'aria-live': 'polite' }, pendingTitle),
      !expanded || approvals.length <= 1
        ? null
        : h(
            'div',
            { className: css.actions },
            h(
              Button,
              {
                variant: 'outline',
                disabled: busy,
                onClick: () =>
                  void run(
                    approvals.map(({ request }) => ({ pending: request, answer: () => request.answer('rejected') })),
                  ),
              },
              t('teamRejectAll'),
            ),
            h(
              Button,
              {
                variant: 'primary',
                disabled: busy,
                'aria-haspopup': 'dialog',
                onClick: () => setBatchReview({ parent: sessionId, entries: approvals }),
              },
              t('teamAllowAll'),
            ),
          ),
      !expanded && waiting.length === 1
        ? h(
            Button,
            {
              variant: 'outline',
              'aria-label': t('teamApprovalEntry', { name: waiting[0]!.member.name }),
              onClick: (event: MouseEvent<HTMLButtonElement>) => visit(event, waiting[0]!, true),
            },
            t('teamViewRequest'),
          )
        : null,
      h(
        Button,
        {
          variant: 'ghost',
          'aria-expanded': expanded,
          onClick: () =>
            setFolded(expanded ? { parent: sessionId, requests: new Set(waiting.map((row) => row.key)) } : undefined),
        },
        t(expanded ? 'teamPendingCollapse' : 'teamPendingExpand'),
      ),
    ),
    expanded
      ? h(
          'div',
          { className: css.body },
          approvals.length > 0 ? h('p', { className: css.hint }, t('teamPendingHint')) : null,
          approvals.length <= 1
            ? null
            : h('p', { className: css.hint }, t('teamBatchHint', { count: approvals.length })),
          h(
            'ul',
            { className: css.members },
            ...waiting.map((row) => {
              const { member, request, kind } = row
              const approval = teamApproval(request)
              const locatable = member.mode === 'continuable' && nativeRequestAttribute(request.kind) !== undefined
              const source = member.path.map((part) => `${part.name} (${part.sessionId})`).join(' › ')
              return h(
                'li',
                {
                  key: row.key,
                  tabIndex: -1,
                  ref: (element: HTMLLIElement | null) => {
                    if (element && revealRow.current === request) {
                      revealRow.current = undefined
                      if (
                        isCurrent(sessionId) &&
                        status.getSnapshot().get(request.sessionId)?.pendingInteraction === request &&
                        actionableChildRequest(request)
                      )
                        focusRequestSurface(element)
                    }
                  },
                  className: css.member,
                  'data-team-pending-member': member.name,
                  'aria-label': source,
                },
                h(
                  'div',
                  { className: css.memberHeader },
                  h(
                    'span',
                    { className: css.name, title: source },
                    member.path
                      .map((part) => `${part.name} · ${shortSessionId(part.sessionId, sessionIds)}`)
                      .join(' › '),
                  ),
                  h(
                    'div',
                    { className: css.actions },
                    h(
                      'span',
                      { className: css.status },
                      t(
                        kind === 'approval'
                          ? 'teamPendingApproval'
                          : kind === 'question'
                            ? 'teamPendingQuestion'
                            : 'teamPendingOther',
                      ),
                    ),
                    h(
                      Button,
                      {
                        variant: 'outline',
                        'aria-label': t(locatable ? 'teamApprovalEntry' : 'teamViewSession', { name: member.name }),
                        onClick: (event: MouseEvent<HTMLButtonElement>) => visit(event, row, false),
                      },
                      t(locatable ? 'teamViewRequest' : 'teamPendingOpen'),
                    ),
                    approval === undefined
                      ? null
                      : h(
                          Button,
                          {
                            variant: 'outline',
                            disabled: busy,
                            onClick: () => {
                              void run([{ pending: request, answer: () => approval.answer('rejected') }])
                            },
                          },
                          t('teamReject'),
                        ),
                    approval === undefined
                      ? null
                      : h(
                          Button,
                          {
                            variant: 'primary',
                            disabled: busy,
                            onClick: () => {
                              void run([{ pending: request, answer: () => approval.answer('allowed-once') }])
                            },
                          },
                          t('teamAllowOnce'),
                        ),
                  ),
                ),
                approval === undefined
                  ? null
                  : h(
                      'div',
                      { className: css.reason, 'data-team-approval-reason': '', tabIndex: 0 },
                      resolveReason(approval.displayReason) ?? approval.reason ?? approval.toolName,
                    ),
              )
            }),
          ),
        )
      : null,
    review &&
      h(
        ScopedModal,
        {
          open: true,
          title: t('teamReviewBatch', { count: review.entries.length }),
          className: css.batchDialog!,
          contentClassName: css.batchContent!,
          description: t('teamBatchHint', { count: review.entries.length }),
          closeLabel: t('teamManageClose'),
          onClose: closeBatch,
          footer: h(
            'div',
            { className: css.batchFooter },
            h('p', { role: 'status', className: css.batchNotice }, scopeChanged ? t('teamBatchChanged') : null),
            h(
              'div',
              { className: css.actions },
              h(
                Button,
                { ref: cancel, variant: 'outline', ...{ 'data-modal-autofocus': '' }, onClick: closeBatch },
                t('cancel'),
              ),
              h(
                Button,
                { ref: confirm, variant: 'primary', disabled: busy || scopeChanged === true, onClick: confirmBatch },
                t('teamConfirmBatch', { count: review.entries.length }),
              ),
            ),
          ),
        },
        h(
          'ul',
          { className: css.batchScope, tabIndex: 0, 'aria-label': t('teamBatchScope') },
          review.entries.map(({ member, request }) =>
            h(
              'li',
              { key: JSON.stringify([request.sessionId, request.key]), className: css.batchEntry },
              h('div', { className: css.batchHeading }, h('strong', null, member), h('code', null, request.toolName)),
              h(
                'div',
                { className: css.batchReason },
                resolveReason(request.displayReason)?.trim() || request.reason?.trim() || t('teamBatchNoDetail'),
              ),
            ),
          ),
        ),
      ),
    error === undefined ? null : h('p', { role: 'status', className: css.error }, error),
  )
}
