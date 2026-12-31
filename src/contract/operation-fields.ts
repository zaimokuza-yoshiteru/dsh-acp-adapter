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

// Compare aliases only for tools with one file operand. A display alias never supplies a missing path.
export function conflictingFileTargets(name: unknown, ...inputs: (Record<string, unknown> | undefined)[]): boolean {
  if (typeof name !== 'string' || !['read', 'read_image', 'edit', 'write', 'str_replace_editor'].includes(name))
    return false
  const paths = new Set<unknown>()
  for (const input of inputs) {
    if (!input) continue
    for (const key of singleTargetPathKeys) if (Object.hasOwn(input, key)) paths.add(input[key])
  }
  return paths.size > 1
}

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
