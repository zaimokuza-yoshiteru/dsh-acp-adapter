import { realpathSync, statSync } from 'node:fs'
import { basename, isAbsolute } from 'node:path'
import { accountUsageProvider, isStandardCodexLauncher } from '../../contract/account-usage.ts'
import { effectiveRuntimeOf, type AcpAgentConfig } from '../../contract/agent-config.ts'
import { isAnonymousCodeBuddyLaunch } from '../../contract/codebuddy-profile.ts'
import { isLocalOpenCodeReviewProfile } from '../../contract/opencode-review.ts'
import { supportsOpenCodeProjectTools } from '../../contract/opencode-project-tools.ts'
import type { SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'

function localDirectory(path: string | undefined): string | undefined {
  if (!path || !isAbsolute(path)) return undefined
  try {
    const canonical = realpathSync.native(path)
    return statSync(canonical).isDirectory() ? canonical : undefined
  } catch {
    return undefined
  }
}

/** Only the actual local session directory selects a project's exact MCP tool grants. */
export function openCodeProjectToolSelection(
  id: string,
  profile: AcpAgentConfig | undefined,
  processHost: SubprocessSeamResolution,
  cwd: string | undefined,
): string[] {
  if (
    !profile?.openCodeProjectTools?.length ||
    !processHost.ok ||
    !processHost.seam.localExecution ||
    !supportsOpenCodeProjectTools(id, profile, process.platform === 'win32')
  )
    return []
  const target = localDirectory(cwd)
  if (target === undefined) return []
  return [
    ...new Set(
      profile.openCodeProjectTools.filter((rule) => localDirectory(rule.directory) === target).map((rule) => rule.tool),
    ),
  ].sort()
}

/** A user selects capabilities per direct local launcher and existing project.
 * Never infer equivalent files from a remote cwd string or a catalog label.
 */
export function localProfileFileTools(
  id: string,
  profile: AcpAgentConfig | undefined,
  processHost: SubprocessSeamResolution,
  cwd: string | undefined,
) {
  if (
    !processHost.ok ||
    !processHost.seam.localExecution ||
    !profile?.nativeFileTools?.length ||
    !profile.nativeFileWorkspaces?.length ||
    !cwd ||
    !isAbsolute(cwd)
  )
    return undefined
  const binary = basename(profile.command)
    .toLowerCase()
    .replace(/\.(cmd|exe)$/u, '')
  if (basename(profile.command) !== profile.command && !isAbsolute(profile.command)) return undefined
  const runtime = effectiveRuntimeOf(id, profile)
  if (runtime === 'codex' && !isStandardCodexLauncher(profile.command)) return undefined
  const directCli =
    accountUsageProvider(id, profile, process.platform, process.env) !== undefined ||
    (!runtime && isLocalOpenCodeReviewProfile(profile, process.platform === 'win32')) ||
    ((!runtime || runtime === 'claude') && binary === 'claude-agent-acp' && profile.args.length === 0) ||
    ((!runtime || runtime === 'codebuddy') &&
      ['codebuddy', 'codebuddy-code'].includes(binary) &&
      isAnonymousCodeBuddyLaunch(profile))
  if (!directCli) return undefined
  const target = localDirectory(cwd)
  return target !== undefined && profile.nativeFileWorkspaces.some((dir) => localDirectory(dir) === target)
    ? profile.nativeFileTools
    : undefined
}
