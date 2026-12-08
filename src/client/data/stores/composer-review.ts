import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { AcpSessionApprovalReviewView } from '../../../contract/remote.ts'

export interface ComposerReviewStatus {
  readonly provider: string
  readonly view: AcpSessionApprovalReviewView
}

/** Each mounted pane withdraws only the snapshot it published for this native binding. */
export function createComposerSnapshot<T>() {
  const store = createSnapshotStore<T | null>(null)
  const mounted = new Map<object, T>()
  return {
    store,
    publish(value: T) {
      const owner = {}
      mounted.set(owner, value)
      store.set(value)
      return () => {
        if (!mounted.delete(owner)) return
        store.set(Array.from(mounted.values()).at(-1) ?? null)
      }
    },
  }
}

export function createComposerReview() {
  const snapshot = createComposerSnapshot<ComposerReviewStatus>()
  return {
    store: snapshot.store,
    publish: (provider: string, view: AcpSessionApprovalReviewView) => snapshot.publish({ provider, view }),
  }
}
