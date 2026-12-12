import type { AcpActivityView, AcpActivityWindowPageView } from '../../contract/remote.ts'
import type { AcpRemoteLike } from './acp-remote.ts'

/** Read one visible turn at a fixed watermark; never scan the session revision log. */
export async function readActivityWindow(
  remote: AcpRemoteLike,
  sessionId: string,
  ownerDshSessionId: string,
  promptAnchorMessageId: string,
  signal: AbortSignal,
  publish: (rows: readonly AcpActivityView[]) => void,
  firstPage?: Promise<AcpActivityWindowPageView | undefined>,
): Promise<void> {
  let afterActivitySeq = 0
  let afterActivityId: string | undefined
  const idsAtSequence = new Set<string>()
  let snapshotHead: number | undefined
  let page = await firstPage
  for (;;) {
    signal.throwIfAborted()
    if (page === undefined) {
      const result = await remote.activityCurrentPage(
        sessionId,
        {
          ownerDshSessionId,
          promptAnchorMessageId,
          afterActivitySeq,
          ...(afterActivityId === undefined ? {} : { afterActivityId }),
          limit: 100,
          ...(snapshotHead === undefined ? {} : { snapshotHead }),
        },
        signal,
      )
      signal.throwIfAborted()
      if (!result.ok) throw result.error
      page = result.value
    }
    if (page.sessionId !== sessionId || (snapshotHead !== undefined && page.head !== snapshotHead))
      throw new Error('ACP activity window identity changed during paging')
    snapshotHead = page.head
    for (const row of page.activities) {
      if (
        row.dshSessionId !== sessionId ||
        row.ownerDshSessionId !== ownerDshSessionId ||
        row.promptAnchorMessageId !== promptAnchorMessageId ||
        !Number.isSafeInteger(row.activitySeq) ||
        row.activitySeq < 1 ||
        row.activitySeq < afterActivitySeq ||
        (row.activitySeq === afterActivitySeq && idsAtSequence.has(row.activityId)) ||
        row.revisionSeq > page.head
      )
        throw new Error('ACP activity window returned a foreign or invalid row')
      if (row.activitySeq !== afterActivitySeq) idsAtSequence.clear()
      idsAtSequence.add(row.activityId)
      afterActivitySeq = row.activitySeq
      afterActivityId = row.activityId
    }
    if (page.nextActivitySeq !== null && (page.activities.length === 0 || page.nextActivitySeq !== afterActivitySeq))
      throw new Error('ACP activity window did not advance')
    publish(page.activities)
    if (page.nextActivitySeq === null) return
    page = undefined
  }
}

/** Keep the batch alive until its last view releases. Individual windows check
 * their own signal before merging either the shared page or its continuation. */
export async function readActivityWindowBatch(
  remote: AcpRemoteLike,
  sessionId: string,
  ownerDshSessionId: string,
  windows: readonly { readonly anchor: string; readonly signal: AbortSignal }[],
): Promise<ReadonlyMap<string, AcpActivityWindowPageView> | undefined> {
  const batch = new AbortController()
  const onRelease = () => {
    if (windows.every(({ signal }) => signal.aborted)) batch.abort()
  }
  for (const { signal } of windows) signal.addEventListener('abort', onRelease)
  try {
    onRelease()
    batch.signal.throwIfAborted()
    const anchors = windows.map(({ anchor }) => anchor)
    const result = await remote.activityCurrentWindows(
      sessionId,
      { ownerDshSessionId, promptAnchorMessageIds: anchors },
      batch.signal,
    )
    batch.signal.throwIfAborted()
    if (!result.ok) {
      // A previously loaded client may reconnect to a Host with the single-window method only.
      if (activityMethodMissing(result.error, 'activityCurrentWindows')) return undefined
      throw result.error
    }
    const { head, windows: pages } = result.value
    if (
      result.value.sessionId !== sessionId ||
      !Number.isSafeInteger(head) ||
      head < 0 ||
      pages.length !== anchors.length ||
      pages.some((page, i) => page.promptAnchorMessageId !== anchors[i])
    )
      throw new Error('ACP activity window batch returned unexpected turns')
    return new Map(pages.map((page) => [page.promptAnchorMessageId, { sessionId, head, ...page }]))
  } finally {
    for (const { signal } of windows) signal.removeEventListener('abort', onRelease)
  }
}

/** DSH's shared HTTP route returns 404 for an unclaimed endpoint. Its web
 * connection wraps that status in a generic gateway/internal error. Match
 * the exact route so denials and transport failures keep their normal handling. */
export function activityMethodMissing(
  error: unknown,
  method: 'activityCurrentPage' | 'activityCurrentWindows',
): boolean {
  if (typeof error !== 'object' || error === null || !('code' in error)) return false
  const endpoint = `dshAcp/${method}`
  return (
    error.code === 'gateway/invocation-unavailable' ||
    error.code === 'gateway/method-unavailable' ||
    (error.code === 'gateway/internal' &&
      'message' in error &&
      error.message === `client api: ${endpoint} failed: transport failure for /api/${endpoint}: HTTP 404`)
  )
}
