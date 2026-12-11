import { createElement as h, useEffect, useState } from 'react'
import type { SnapshotSelectorHook } from '@deepseek-ai/dsh-client-store'
import type { PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { includesRoute, type UseRouteOwnership } from '../data/managed-routes.ts'
import type { ComposerReviewStatus } from '../data/stores/composer-review.ts'
import { composerSelection, useComposerDefault, type ComposerDefaultProvider } from './composer-provider.ts'
import { ApprovalReviewHistory, type ReadApprovalReviews } from './ApprovalReviewHistory.ts'
import { ApprovalReviewBadge } from './ApprovalReviewBadge.ts'
import css from './ComposerReviewControl.module.css'

type Props = PropsRuntime<'conversation.input.right'> &
  PropsLocale<'acpActivity'> &
  Pick<ComposerDefaultProvider, 'watchDefaultProvider'> & {
    getDefaultSelection(): Promise<{ provider: string; model: string } | undefined>
    useRouteOwnership: UseRouteOwnership
    useReviewStatus: SnapshotSelectorHook<ComposerReviewStatus | null>
    readReviews: ReadApprovalReviews
    formatLocale?(): string
  }

/** Review status remains visible independently of the account panel and its permissions. */
export function ComposerReviewControl({
  sessionId,
  useProjection,
  useAccess,
  useRouteOwnership,
  useReviewStatus,
  getDefaultSelection,
  watchDefaultProvider,
  readReviews,
  formatLocale,
  t,
}: Props) {
  const fallback = useComposerDefault(getDefaultSelection, watchDefaultProvider)
  const provider = composerSelection(useProjection('modelSelection'), fallback)?.provider
  const owned = useRouteOwnership((routes) => includesRoute(routes.providers, provider))
  const review = useReviewStatus((current) =>
    owned && current !== null && current.provider === provider ? current.view : null,
  )
  const canReadReview = useAccess('dshAcp/recentApprovalReviews') === true
  const [reviewSession, setReviewSession] = useState<string | undefined>()
  useEffect(() => {
    if (reviewSession !== undefined && (reviewSession !== sessionId || !canReadReview || !owned))
      setReviewSession(undefined)
  }, [canReadReview, owned, reviewSession, sessionId])
  if (!review) return null
  const open = canReadReview && reviewSession === sessionId
  return h(
    'span',
    { className: css.anchor, 'data-dsh-acp-indicators': sessionId },
    h(ApprovalReviewBadge, {
      view: review,
      t,
      open,
      onOpen: canReadReview ? () => setReviewSession(sessionId) : undefined,
    }),
    open &&
      h(ApprovalReviewHistory, {
        key: sessionId,
        sessionId,
        current: review.state,
        revision: review.historyRevision,
        read: readReviews,
        locale: formatLocale?.(),
        close: () => setReviewSession(undefined),
        t,
      }),
  )
}
