import type { AcpActivityView } from '../../contract/remote.ts'
import type { AcpRemoteLike } from './acp-remote.ts'

/** Read one visible turn at a fixed watermark; never scan the session revision log. */
export async function readActivityWindow(
  remote: AcpRemoteLike,
  sessionId: string,
  ownerDshSessionId: string,
  promptAnchorMessageId: string,
  signal: AbortSignal,
  publish: (rows: readonly AcpActivityView[]) => void,
): Promise<void> {
  let afterActivitySeq = 0
  let snapshotHead: number | undefined
  for (;;) {
    signal.throwIfAborted()
    const result = await remote.activityCurrentPage(
      sessionId,
      {
        ownerDshSessionId,
        promptAnchorMessageId,
        afterActivitySeq,
        limit: 100,
        ...(snapshotHead === undefined ? {} : { snapshotHead }),
      },
      signal,
    )
    signal.throwIfAborted()
    if (!result.ok) throw result.error
    const page = result.value
    if (page.sessionId !== sessionId || (snapshotHead !== undefined && page.head !== snapshotHead))
      throw new Error('ACP activity window identity changed during paging')
    snapshotHead = page.head
    for (const row of page.activities) {
      if (
        row.dshSessionId !== sessionId ||
        row.ownerDshSessionId !== ownerDshSessionId ||
        row.promptAnchorMessageId !== promptAnchorMessageId ||
        row.activitySeq <= afterActivitySeq ||
        row.revisionSeq > page.head
      )
        throw new Error('ACP activity window returned a foreign or invalid row')
    }
    publish(page.activities)
    if (page.nextActivitySeq === null) return
    if (page.nextActivitySeq <= afterActivitySeq || page.nextActivitySeq !== page.activities.at(-1)?.activitySeq)
      throw new Error('ACP activity window did not advance')
    afterActivitySeq = page.nextActivitySeq
  }
}
