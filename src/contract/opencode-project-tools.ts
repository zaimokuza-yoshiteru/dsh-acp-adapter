import { effectiveRuntimeOf, retiredAgentReason, type AcpAgentConfig } from './agent-config.ts'
import { isNativeFileWorkspace } from './delegation.ts'
import { isLocalOpenCodeReviewProfile } from './opencode-review.ts'

/** Native plugin API and permission ordering verified for this standalone release. */
export const openCodeProjectToolsVersion = '2.3.2'

/** One user-selected DSH tool in one local project's directory. */
export interface OpenCodeProjectTool {
  readonly directory: string
  readonly tool: string
}

export function isOpenCodeProjectToolName(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/u.test(value)
}

export function isOpenCodeProjectTool(value: unknown): value is OpenCodeProjectTool {
  return (
    typeof value === 'object' &&
    value !== null &&
    'directory' in value &&
    'tool' in value &&
    isNativeFileWorkspace(value.directory) &&
    isOpenCodeProjectToolName(value.tool)
  )
}

/** Recognize a direct executable, independent of a profile's ID or catalog label. */
export function supportsOpenCodeProjectTools(
  id: string,
  profile: Pick<AcpAgentConfig, 'command' | 'args' | 'runtime'>,
): boolean {
  return (
    !retiredAgentReason(id, profile) &&
    effectiveRuntimeOf(id, profile) === undefined &&
    (!/[\\/]/u.test(profile.command) || isNativeFileWorkspace(profile.command)) &&
    isLocalOpenCodeReviewProfile(profile)
  )
}
