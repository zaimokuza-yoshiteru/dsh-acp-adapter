/** Aliases for a single target. A move's source and destination can legitimately differ. */
export const singleTargetPathKeys = [
  'file_path',
  'path',
  'filePath',
  'filepath',
  'target_file',
  'TargetFile',
  'AbsolutePath',
  'absolute_path',
] as const

const commandNames = ['command', 'cmd', 'CommandLine'] as const
const commandEvidenceKeys = [...commandNames, 'argv'] as const

// Antigravity's display alias cannot establish evidence for automatic review.
export const displayCommandKeys = [...commandNames, 'command_line', 'argv'] as const

export function commandKeysFor(profile?: string) {
  return profile === 'antigravity' ? displayCommandKeys : commandEvidenceKeys
}

export function commandField(input: Record<string, unknown> | undefined, profile?: string) {
  for (const key of commandKeysFor(profile)) {
    const value = input?.[key]
    if (typeof value === 'string' && value.trim()) return value
  }
}
