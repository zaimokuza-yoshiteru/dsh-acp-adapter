import { validExecutableCommand, type AcpAgentConfig } from './agent-config.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from './config-options.ts'

/** --cli is a feature of the local Claude Agent executable, not an ACP command. */
export function isLocalClaudeReviewProfile({
  command,
  args,
  env,
}: Pick<AcpAgentConfig, 'command' | 'args' | 'env'>): boolean {
  return (
    validExecutableCommand(command) &&
    (command === 'claude-agent-acp' || (command.startsWith('/') && command.endsWith('/claude-agent-acp'))) &&
    args.length === 0 &&
    !env.CLAUDE_CODE_EXECUTABLE &&
    !Object.keys(env).some((key) => key.startsWith('CLAUDE_CODE_USE_') && env[key]) &&
    [env.HOME, env.CLAUDE_CONFIG_DIR].every((dir) => dir === undefined || dir.startsWith('/'))
  )
}

/** The local CLI must still confirm the exact identifier or resolve its advertised alias. */
export function isClaudeReviewModel(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= ACP_CONFIG_IDENTIFIER_MAX &&
    /^[a-zA-Z0-9][a-zA-Z0-9._:/@+-]*(?:\[1m\])?$/i.test(value)
  )
}
