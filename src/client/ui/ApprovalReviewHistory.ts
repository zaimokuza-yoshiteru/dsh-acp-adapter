import { createElement as h, useEffect, useState, type ReactElement } from 'react'
import { Button, Modal } from '@deepseek-ai/dsh-client-ui-primitives/client'
import type { AcpReviewHistoryEntry, AcpReviewHistoryResponse } from '../../contract/review-history.ts'
import type { AcpSessionApprovalReviewView } from '../../contract/remote.ts'
import type { AgentControlTranslate } from './agent-session-controls.ts'
import {
  reviewJudgmentLabel,
  reviewReplyLabel,
  reviewScopeLabel,
  reviewSourceLabel,
  reviewToolLabel,
} from './review-history-labels.ts'
import css from './AccountPlanControl.module.css'

type State = { state: 'loading' | 'failed' } | { state: 'ready'; rows: readonly AcpReviewHistoryEntry[] }
export type ReadApprovalReviews = (sessionId: string) => Promise<AcpReviewHistoryResponse>

export function ApprovalReviewHistory({
  sessionId,
  read,
  current,
  revision,
  close,
  t,
}: {
  sessionId: string
  read: ReadApprovalReviews
  current: AcpSessionApprovalReviewView['state']
  revision?: number | undefined
  close(): void
  t: AgentControlTranslate
}): ReactElement {
  const [state, setState] = useState<State>({ state: 'loading' })
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    let active = true
    setState({ state: 'loading' })
    void read(sessionId).then(
      (result) => {
        if (!active) return
        setState(result.sessionId === sessionId ? { state: 'ready', rows: result.reviews } : { state: 'failed' })
      },
      () => {
        if (active) setState({ state: 'failed' })
      },
    )
    return () => {
      active = false
    }
  }, [sessionId, read, refresh, current, revision])
  return h(Modal, {
    open: true,
    title: t('reviewHistoryTitle'),
    closeLabel: t('auditClose'),
    onClose: close,
    footer: h(
      Button,
      { variant: 'outline', disabled: state.state === 'loading', onClick: () => setRefresh((n) => n + 1) },
      t('auditRefresh'),
    ),
    children:
      state.state === 'ready' && state.rows.length
        ? h(
            'ol',
            { className: css.history },
            ...state.rows.map((row) => {
              const date = new Date(row.time)
              return h(
                'li',
                { key: row.seq },
                h(
                  'time',
                  { dateTime: date.toISOString() },
                  date.toLocaleString(document.documentElement.lang || undefined),
                ),
                h(
                  'dl',
                  null,
                  ...[
                    [
                      t('reviewModel'),
                      [
                        row.reviewer === 'opencode' ? 'OpenCode' : row.reviewer === 'devin' ? 'Devin' : undefined,
                        row.model,
                      ]
                        .filter(Boolean)
                        .join(' · '),
                    ],
                    [t('reviewToolKind'), row.operation && t(reviewToolLabel[row.operation])],
                    [
                      t('reviewJudgment'),
                      [t(reviewJudgmentLabel[row.judgment]), row.scope && t(reviewScopeLabel[row.scope])]
                        .filter(Boolean)
                        .join(' · '),
                    ],
                    [t('reviewFinalReply'), t(reviewReplyLabel[row.reply])],
                    [t('reviewReplySource'), row.source && t(reviewSourceLabel[row.source])],
                  ].map(
                    ([label, value]) => value && h('div', { key: label }, h('dt', null, label), h('dd', null, value)),
                  ),
                ),
              )
            }),
          )
        : h(
            'p',
            { role: 'status' },
            t(
              state.state === 'loading'
                ? 'auditLoadingShort'
                : state.state === 'failed'
                  ? 'reviewHistoryFailed'
                  : 'reviewHistoryEmpty',
            ),
          ),
  })
}
