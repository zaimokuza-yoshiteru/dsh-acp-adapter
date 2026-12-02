import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { AcpSessionApprovalReviewView } from '../../../contract/remote.ts'

export interface ComposerReviewStatus {
  readonly provider: string
  readonly view: AcpSessionApprovalReviewView
}

/** Share the existing controls stream with the trailing icons of one native session binding. */
export function createComposerReview() {
  const store = createSnapshotStore<ComposerReviewStatus | null>(null)
  // A session can be rendered in two panes. Each releases only the status it published.
  const mounted = new Set<ComposerReviewStatus>()
  return {
    store,
    publish(provider: string, view: AcpSessionApprovalReviewView) {
      const entry = { provider, view }
      mounted.add(entry)
      store.set(entry)
      return () => {
        if (!mounted.delete(entry) || store.getSnapshot() !== entry) return
        store.set(Array.from(mounted).at(-1) ?? null)
      }
    },
  }
}
