/** Immutable Agent differences. Shared connection, lifecycle and permission
 * owners consume these narrow facts; these modules never own a second client. */
import type { AcpAgentId, AcpStubAgentConfig } from '../contract/agent-config.ts'
import { antigravityCompatibility } from './antigravity.ts'
import { claudeCompatibility } from './claude.ts'
import { isCodeBuddyPeer, codebuddySessionOptions } from './codebuddy.ts'
import { isAnonymousCodeBuddyLaunch } from '../contract/codebuddy-profile.ts'
import { codexModelProbeOptions } from './codex.ts'
import { devinModelProbeOptions, devinToolDiscoveryInstructions } from './devin.ts'
import { isOpenCodePeer } from './opencode.ts'
import { qwenHasModelSpecificConfiguration } from './qwen.ts'

export { isOpenCodeQuestion } from './opencode.ts'

export function executableOverrideEnvFor(runtime: AcpAgentId | undefined): string | undefined {
  if (runtime === 'claude') return claudeCompatibility.executableOverrideEnv
  if (runtime === 'antigravity') return antigravityCompatibility.executableOverrideEnv
  return undefined
}

export function toolDiscoveryInstructions(runtime: string | undefined): string {
  return runtime === 'devin'
    ? devinToolDiscoveryInstructions
    : 'Use supported discovery operations to fetch the needed definitions, including entries missing from a truncated catalog.'
}

export function modelProbeOptions(
  runtime: AcpAgentId | undefined,
  profile?: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'>,
): {
  probeModelConfigOptions: boolean | 'if-anonymous'
  probeModelConfigConcurrency: number
} {
  if (runtime === 'devin') return devinModelProbeOptions
  if (runtime === 'codex') return codexModelProbeOptions
  if ((runtime === undefined || runtime === 'codebuddy') && isAnonymousCodeBuddyLaunch(profile))
    return { probeModelConfigOptions: 'if-anonymous', probeModelConfigConcurrency: 1 }
  return {
    probeModelConfigOptions: runtime === 'antigravity' && antigravityCompatibility.probeModelConfigOptions,
    probeModelConfigConcurrency: 1,
  }
}

/** These are observed protocol identities, not catalog names or profile ids. */
export function hasModelSpecificConfiguration(agentName: string | undefined): boolean {
  return isCodeBuddyPeer(agentName) || qwenHasModelSpecificConfiguration(agentName)
}

/** Named peers report their model on creation and restoration. Only verified launches qualify anonymously. */
function switchablePeer(
  agentName: string | undefined,
  profile?: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'>,
): 'opencode' | 'codebuddy' | undefined {
  if (isOpenCodePeer(agentName)) return 'opencode'
  if (agentName === undefined ? isAnonymousCodeBuddyLaunch(profile) : isCodeBuddyPeer(agentName)) return 'codebuddy'
  return undefined
}

export function supportsAgentManagedModels(
  agentName: string | undefined,
  profile?: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'>,
): boolean {
  return switchablePeer(agentName, profile) !== undefined
}

/** An anonymous CodeBuddy handshake can become named across versions; it cannot become OpenCode. */
export function sameSwitchableAgent(
  saved: string | undefined,
  live: string | undefined,
  profile: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'>,
): boolean {
  const previous = switchablePeer(saved, profile)
  return previous !== undefined && previous === switchablePeer(live, profile)
}

export function sessionCompatibilityOptions(
  runtime: AcpAgentId | undefined,
  profile?: Pick<AcpStubAgentConfig, 'command' | 'args' | 'runtime'>,
) {
  return {
    enableClaudeDraftSubagents: runtime === 'claude' && claudeCompatibility.enableDraftSubagents,
    ...codebuddySessionOptions(runtime, profile),
  }
}
