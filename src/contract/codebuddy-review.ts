import type { AcpAgentConfig } from './agent-config.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from './config-options.ts'

export const CODEBUDDY_REVIEW_VERSIONS = ['2.191.3', '2.191.6'] as const

export function supportsCodeBuddyReview(version: unknown): boolean {
  return CODEBUDDY_REVIEW_VERSIONS.some((verified) => verified === version)
}

/** DSH resolves empty and relative PATH entries against the Host's working directory. */
export function isCodeBuddyReviewPath(path: string | undefined): path is string {
  return path !== undefined && path.split(':').every((dir) => dir.startsWith('/') && !dir.includes('\0'))
}

/** A private HOME cannot inherit the signed-in user's region, enterprise routing or custom model files. */
export function isLocalCodeBuddyReviewProfile(profile: Pick<AcpAgentConfig, 'command' | 'args' | 'env'>): boolean {
  const { command, args, env } = profile
  const region = env.CODEBUDDY_INTERNET_ENVIRONMENT
  return (
    /^(?:\/[^\0\r\n]*\/)?(?:codebuddy(?:-code)?|cbc)$/.test(command) &&
    args.length === 1 &&
    args[0] === '--acp' &&
    !!env.CODEBUDDY_API_KEY &&
    !/\s|\0/.test(env.CODEBUDDY_API_KEY) &&
    (env.PATH === undefined || isCodeBuddyReviewPath(env.PATH)) &&
    (region === undefined || region === 'external' || region === 'internal') &&
    Object.keys(env).every(
      (key) => key === 'CODEBUDDY_API_KEY' || key === 'CODEBUDDY_INTERNET_ENVIRONMENT' || key === 'PATH',
    )
  )
}

/** The native CLI must also list this exact ID under the selected account before seeing any evidence. */
export function isCodeBuddyReviewModel(value: unknown): value is string {
  return typeof value === 'string' && value.length <= ACP_CONFIG_IDENTIFIER_MAX && /^[A-Za-z0-9][\w.-]*$/.test(value)
}
