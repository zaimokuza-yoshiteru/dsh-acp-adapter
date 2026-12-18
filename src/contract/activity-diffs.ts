import { redactSecretText } from './redaction.ts'

/** Keep displayed differences exact, including when replaying older clipped or redacted records. */
export function completeDiffText(text: string): boolean {
  return (
    !/\[(?:truncated|redacted|nested value omitted)\]|<redacted(?:-[a-z-]+)?>/.test(text) &&
    redactSecretText(text) === text
  )
}

/** Known complete hunk sides, shared by live normalization and legacy UI reads. */
export interface ActivityDiff {
  path: string
  oldText: string | null
  newText: string
}

export function activityDiffsOf(value: unknown): ActivityDiff[] {
  const record = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v)
  const candidates = record(value) && Array.isArray(value.content) ? value.content : [value]
  const diffs: ActivityDiff[] = []
  for (const item of candidates) {
    if (record(item) && item.type === 'diff') {
      // ACP permits a missing old side on creation. An invalid old side is not evidence of a creation.
      if (
        typeof item.path !== 'string' ||
        !item.path.trim() ||
        typeof item.newText !== 'string' ||
        (item.oldText != null && typeof item.oldText !== 'string') ||
        !completeDiffText(item.path) ||
        !completeDiffText(item.newText) ||
        (typeof item.oldText === 'string' && !completeDiffText(item.oldText))
      )
        return []
      diffs.push({
        path: item.path,
        oldText: typeof item.oldText === 'string' ? item.oldText : null,
        newText: item.newText,
      })
    }
  }
  // A generic input.content is only a proposed write. It says nothing about prior bytes or success.
  return diffs
}
