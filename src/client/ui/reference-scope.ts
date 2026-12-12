import { encodeSessionReferenceUri, SESSION_REFERENCE_SCHEME } from '@deepseek-ai/dsh-session-reference/grammar'
import type { SessionId } from '@deepseek-ai/dsh-session/types'

/** A stable selector for expanded chips and plain URIs. Only the Host parses
 * and authorizes references. The composer never requests a source transcript. */
export function draftReferences(draft: string): string {
  if (!draft.includes(SESSION_REFERENCE_SCHEME)) return ''
  // A DSH mention may itself be titled like another URI. Only its
  // destination can be shared. Match the grammar's escaped ] and \.
  const targets = draft.replace(/@\[(?:[^\]\\]|\\.)*\]\((dsh-session:[A-Za-z0-9_-]+)\)/gu, '$1')
  return targets.match(/dsh-session:[A-Za-z0-9_-]+/gu)?.join(' ') ?? ''
}

export function referenceScope(
  destination: SessionId,
  workspaces: readonly { readonly sessionIds: readonly SessionId[] }[],
  references: string,
): 'same' | 'cross' | 'unknown' {
  if (!references) return 'same'
  const current = workspaces.find((workspace) => workspace.sessionIds.includes(destination))
  if (!current) return 'unknown'
  const remaining = new Set(references.split(' '))
  for (const id of current.sessionIds) {
    if (remaining.delete(encodeSessionReferenceUri(id)) && !remaining.size) return 'same'
  }
  return workspaces.some(
    (workspace) =>
      workspace !== current && workspace.sessionIds.some((id) => remaining.has(encodeSessionReferenceUri(id))),
  )
    ? 'cross'
    : 'unknown'
}
