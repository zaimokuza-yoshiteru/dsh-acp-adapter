/** These launch and sign-in defaults describe Google's CLI, separately from the registry's standalone server. */
export const ANTIGRAVITY_CLI = {
  command: 'agy',
  subcommand: 'acp',
  loginSubcommand: 'login',
  statusFlag: '--status',
  installHint: 'https://antigravity.google/docs/cli/acp',
} as const

/** Adapter-tested catalog entries in menu order. An installed CLI name can fill a binary distribution's PATH command. */
export const testedAdapters = new Map(
  [
    { id: 'devin', binaryCommand: 'devin' },
    { id: 'codebuddy-code' },
    { id: 'codex-acp' },
    { id: 'claude-acp', binaryCommand: 'claude-agent-acp' },
    { id: 'antigravity-acp' },
    { id: 'opencode', binaryCommand: 'opencode' },
  ].map(({ id, binaryCommand }, rank) => [id, { rank, binaryCommand }] as const),
)

/** Lookup results carry a bundled command name, never a resolved user path. */
export interface CatalogMatch {
  id: string
  command: string
}

export function catalogCandidates(id: string, primary: string): string[] {
  const names = id === 'codebuddy-code' ? [primary, 'codebuddy-code', 'codebuddy'] : [primary]
  return [...new Set(names.filter((name) => /^[a-z0-9][a-z0-9._+-]*$/iu.test(name)))]
}

export function catalogCommand(id: string, executable?: { kind: string; command: string }): string {
  if (id === 'kimi' || id === 'kimi-code') return ''
  if (id === 'antigravity-acp') return ANTIGRAVITY_CLI.command
  if (executable?.kind === 'binary') return testedAdapters.get(id)?.binaryCommand ?? executable.command
  return executable?.command ?? ''
}
