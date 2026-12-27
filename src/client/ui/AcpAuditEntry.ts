import { createElement as h, useEffect, useLayoutEffect, useState, type ReactNode } from 'react'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { retainsConversation } from '../coordinator/native-session-navigation.ts'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import type { OwnsAcpRoute } from '../coordinator/cross-backend-coordinator.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import type { AcpUiFeedback } from '../data/feedback.ts'
import type { AcpJsonStringWrapping } from './json-tree.ts'
import type { AcpAuditNavigation, AuditTarget } from './audit-view-visibility.ts'
import { createAcpAuditView } from './AcpAuditHeaderAction.ts'
import { ScopedModal } from './ScopedModal.ts'
import css from './AcpAuditEntry.module.css'

export function auditHeaderVisible(
  backend: { readonly state: string; readonly provider?: string; readonly acpBinding?: true } | null | undefined,
  ownsRoute: OwnsAcpRoute,
): boolean {
  return backend?.state === 'established' && (backend.acpBinding === true || ownsRoute(backend.provider))
}

/** 原生模型会话在本地投影门直接旁路，不发 ACP Remote 请求。 */
export function auditProjectionProvider(selection: unknown): string | undefined {
  if (typeof selection !== 'object' || selection === null || !('lastUsed' in selection)) return undefined
  const provider = (selection as { lastUsed?: { provider?: unknown } | null }).lastUsed?.provider
  return typeof provider === 'string' ? provider : undefined
}

/** 首轮建立 binding 或宿主恢复后触发一次可见性复核。 */
export function auditSessionRefreshKeyOf(
  snapshot:
    | {
        readonly blank: boolean
        readonly promptAttempted: boolean
        readonly awaitingFirstTurn: boolean
        readonly running: boolean
        readonly openState: string
        readonly lastAgentError: string | null
      }
    | null
    | undefined,
): string {
  if (snapshot === null || snapshot === undefined) return 'absent'
  return [
    snapshot.blank,
    snapshot.promptAttempted,
    snapshot.awaitingFirstTurn,
    snapshot.running,
    snapshot.openState,
    snapshot.lastAgentError ?? '',
  ].join('|')
}

type Props = PropsRuntime<'conversation.session.header.utilities'> &
  PropsLocale<'acpActivity'> & {
    readonly useRouteOwnership: UseRouteOwnership
    readonly useMountedSession: SnapshotSelectorHook<SessionId | undefined>
    readonly claim: AcpAuditNavigation['claim']
    readonly feedback: AcpUiFeedback
    readonly pendingHuman: (sessionId: string) => object | undefined
  }

/** Keep diagnostics outside the shared View roster. A route change or loss of
 * access unmounts the owner and its native Modal together, including exports. */
export function createAcpAuditEntry(
  remote: AcpRemoteLike,
  wrapping: AcpJsonStringWrapping,
  formatLocale: () => string,
) {
  const View = createAcpAuditView(remote, wrapping)

  function VerifiedEntry({
    sessionId,
    t,
    feedback,
    pendingHuman,
    claim,
    provider,
    historical,
    refreshKey,
    running,
    canExport,
    canReadRecovery,
  }: Pick<Props, 't' | 'feedback' | 'pendingHuman' | 'claim'> &
    AuditTarget & {
      provider: string
      historical: boolean
      refreshKey: string
      running: boolean
    }): ReactNode {
    const [verified, setVerified] = useState(false)
    const [opened, setOpened] = useState<{ isCurrent: () => boolean } | null>(null)
    useEffect(() => {
      let active = true
      void remote.backendOf(sessionId).then(
        (result) => {
          if (active) setVerified(result.ok && auditHeaderVisible(result.value, (id) => !historical && provider === id))
        },
        () => {
          if (active) setVerified(false)
        },
      )
      return () => {
        active = false
      }
    }, [sessionId, refreshKey, provider, historical])

    useLayoutEffect(() => {
      if (!verified) return
      return claim({ sessionId, canExport, canReadRecovery }, (isCurrent) => setOpened({ isCurrent }))
    }, [sessionId, verified, claim, canExport, canReadRecovery])
    if (!verified || !opened || !opened.isCurrent()) return null
    const onClose = () => setOpened(null)
    return h(
      ScopedModal,
      {
        open: true,
        title: t('auditTitle'),
        closeLabel: t('auditClose'),
        onClose,
        className: css.dialog!,
        contentClassName: css.content!,
      },
      h(View, {
        sessionId,
        locale: formatLocale(),
        t,
        pendingHuman,
        feedback,
        running,
        canExport,
        canReadRecovery,
        isCurrent: opened.isCurrent,
        onClose,
      }),
    )
  }

  return function AcpAuditEntry({
    sessionId,
    useSession,
    useSessionRetainInfo,
    useProjection,
    useAccess,
    useMountedSession,
    useRouteOwnership,
    claim,
    feedback,
    pendingHuman,
    t,
  }: Props): ReactNode {
    const retained = useSessionRetainInfo(retainsConversation)
    const mounted = useMountedSession((id) => id === sessionId)
    const canResolve = useAccess('dshAcp/backendOf')
    const canRead = useAccess('dshAcp/auditTimeline')
    const canExport = useAccess('dshAcp/activityPage')
    const canReadRecovery = useAccess('dshAcp/recoverySnapshot')
    const live = useSession((session) => !session.removed && !session.blank)
    const refreshKey = useSession(auditSessionRefreshKeyOf)
    const running = useSession((session) => session.running)
    const provider = auditProjectionProvider(useProjection('modelSelection'))
    const ownership = useRouteOwnership((routes) => {
      if (includesRoute(routes.providers, provider)) return 'active'
      if (includesRoute(routes.historicalProviders, provider)) return 'historical'
      return null
    })
    if (!retained || !mounted || !canRead || !canResolve || !live || provider === undefined || !ownership) return null
    return h(VerifiedEntry, {
      key: JSON.stringify([sessionId, provider, ownership, canExport, canReadRecovery]),
      canExport,
      canReadRecovery,
      sessionId,
      t,
      claim,
      pendingHuman,
      feedback,
      provider,
      historical: ownership === 'historical',
      refreshKey,
      running,
    })
  }
}
