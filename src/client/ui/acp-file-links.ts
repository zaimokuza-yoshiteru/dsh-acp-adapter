import { createContext, createElement as h, use, type MouseEvent, type ReactNode } from 'react'
import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { ChatNodeViewProps } from '@deepseek-ai/dsh-client-ui-chat/client'
import { relativePathUnder } from '@deepseek-ai/dsh-util-workspace-path'
import { composeStockSlot } from './native-tool-renderer.ts'

/** A live route can suppress navigation, but only the final ACP replay record can authorize a preview. */
export const LiveAcpStep = createContext<string | undefined>(undefined)
export const fileLinkStep = (sessionId: string, turn: number, step: number) => `${sessionId}:${turn}:${step}`

/** Decode the authored href once. URL.pathname would discard dot segments before the scope check. */
export function localFileTarget(href: string, cwd: string | undefined): { path: string; line?: number } | undefined {
  if (!cwd || !/^(?:[a-z]:[\\/]|\/(?!\/))/i.test(cwd)) return
  // DSH treats backslashes as separators, even in POSIX directory names.
  if (cwd.startsWith('/') && cwd.includes('\\')) return
  const match = /^file:\/\/\/([^/?#][^?#]*)(?:#L(\d+)(?:-L(\d+))?)?$/i.exec(href)
  if (!match || /%(?:2f|5c)/i.test(href)) return

  let address: string
  try {
    address = decodeURIComponent(match[1]!)
  } catch {
    return
  }
  const windows = /^[a-z]:\//i.test(address)
  const path = windows ? address : '/' + address
  const segments = (windows ? address.slice(3) : address).split('/')
  if (segments.some((part) => !part || part === '.' || part === '..' || /[\u0000-\u001f\u007f\\:]/.test(part))) return
  if (windows && segments.some((part) => /[. ]$|[<>"|?*]/.test(part))) return
  if (!relativePathUnder(cwd, path)) return
  if (match[2] === undefined) return { path }
  const line = Number(match[2])
  const end = Number(match[3] ?? match[2])
  if (Number.isSafeInteger(line) && Number.isSafeInteger(end) && line > 0 && end >= line) return { path, line }
}

/** DSH renders file: as an ordinary anchor. Let its Markdown renderer own parsing, selection and copy. */
export function installAcpFileLinks(ctx: Context, sessions: ISessions): void {
  composeStockSlot(
    ctx,
    'conversation.chat.node',
    '@deepseek-ai/dsh-client-ui-chat',
    { key: 'assistant-step' },
    'acp-file-links',
    (Native, props) =>
      h(AcpFileLinks, {
        owner: props as unknown as ChatNodeViewProps<'assistant-step'>,
        sessions,
        content: h(Native, props),
      }),
  )
}

function AcpFileLinks({
  owner,
  sessions,
  content,
}: {
  owner: ChatNodeViewProps<'assistant-step'>
  sessions: ISessions
  content: ReactNode
}): ReactNode {
  const { node, sessionId, openFile } = owner
  if (node.location.kind !== 'step') return content
  const activity = node.location.step.data.get('acp-activity')
  const settled = activity?.settled && !activity.historicalLookup
  // Only the running row subscribes. Keep its native subtree mounted as chunks arrive and the reply settles.
  const live =
    node.data.status === 'running' && use(LiveAcpStep) === fileLinkStep(sessionId, node.data.turn, node.data.step)
  if (!settled && !live) return content

  const activate = (event: MouseEvent<HTMLElement>) => {
    const anchor = (event.target as Element).closest?.('a[href]')
    if (!anchor || !event.currentTarget.contains(anchor) || event.defaultPrevented) return
    const href = anchor.getAttribute('href')!
    if (!/^file:/i.test(href)) return
    // Never fall through to browser or desktop navigation, even for rejected or modified clicks.
    event.preventDefault()
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.altKey || event.shiftKey) return
    if (
      !settled ||
      activity.ownerDshSessionId !== sessionId ||
      node.data.status !== 'settled' ||
      !node.data.finalNode?.messageId
    )
      return
    if (!anchor.closest('[data-text-interaction-source]') || anchor.closest('pre,code') || anchor.querySelector('img'))
      return
    if (anchor.closest('[data-slot]') !== event.currentTarget.closest('[data-slot]')) return

    // Resolve the viewed session on each gesture, including after a directory or execution host change.
    const session = sessions.binding(sessionId)?.session
    if (!session || session.projections.faceOf('workingDirectoryHost').getSnapshot() !== null) return
    const file = localFileTarget(href, session.workingDirectory())
    if (file) openFile(file.path, file.line === undefined ? undefined : { line: file.line })
  }
  return h('div', { style: { display: 'contents' }, onClick: activate, onAuxClick: activate }, content)
}
