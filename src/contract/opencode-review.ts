import type { AcpAgentConfig } from './agent-config.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from './config-options.ts'

// Interactive forms, delegation and extension-defined tools have different decision owners.
const reviewTools = new Set(['read', 'write', 'edit', 'patch', 'shell', 'glob', 'grep', 'webfetch', 'websearch'])

export function isOpenCodeReviewTool(name: string | null | undefined): boolean {
  return name != null && reviewTools.has(name)
}

export function isLocalOpenCodeReviewProfile(
  profile: Pick<AcpAgentConfig, 'command' | 'args'>,
  includeNpmShim = false,
): boolean {
  const executable = profile.command.split(/[\\/]/).at(-1)?.toLowerCase()
  return (
    (executable === 'opencode' || executable === 'opencode.exe' || (includeNpmShim && executable === 'opencode.cmd')) &&
    profile.args.length === 1 &&
    profile.args[0] === 'acp'
  )
}

/** A model explicitly chosen from the native catalog; OpenRouter IDs may include another slash. */
export function isOpenCodeReviewModel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= ACP_CONFIG_IDENTIFIER_MAX &&
    /^[a-zA-Z0-9][\w.-]*\/[a-zA-Z0-9][\w.:/-]*$/.test(value) &&
    !value.endsWith('/') &&
    !value.includes('//')
  )
}
