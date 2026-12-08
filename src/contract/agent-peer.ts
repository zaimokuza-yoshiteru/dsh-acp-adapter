import type { Implementation } from '@agentclientprotocol/sdk'

const peers = {
  devin: { name: 'affogato', title: 'Devin Agent' },
  opencode: { name: 'OpenCode', title: undefined },
} as const

export type ReviewAgent = keyof typeof peers

/** Compare the product identity reported by ACP initialize. Each operation checks its own capabilities. */
export function matchesAgentPeer(agent: ReviewAgent, info: Implementation | null | undefined): boolean {
  const peer = peers[agent]
  return info?.name === peer.name && (peer.title === undefined || info.title === peer.title)
}
