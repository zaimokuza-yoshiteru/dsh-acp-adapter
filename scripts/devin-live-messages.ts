/** Read native peer-message attribution without relying on model-facing send tool results. */
export interface DevinPeerMessage {
  readonly kind: 'agent-message' | 'team-message'
  readonly id: string
  readonly senderId: string
  readonly text: string
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)
const identity = (value: unknown): value is string => typeof value === 'string' && value.length > 0

/**
 * Read a current native inbox relay or a historical mailbox delivery.
 * The caller supplies acceptance/claim evidence from the actual Host event;
 * this projection never says the receiving model has processed the message.
 */
export function devinPeerMessageOf(value: unknown): DevinPeerMessage | undefined {
  if (!record(value) || !record(value.source) || !Array.isArray(value.content)) return undefined
  const source = value.source
  let kind: DevinPeerMessage['kind']
  let id: string
  let senderId: string
  if (source.kind === 'agent-message') {
    if (source.form !== 'relay' || !identity(source.senderSessionId) || !identity(value.id)) return undefined
    kind = source.kind
    id = value.id
    senderId = source.senderSessionId
  } else if (source.kind === 'team-message') {
    if (!identity(source.messageId) || !identity(source.senderId)) return undefined
    kind = source.kind
    id = source.messageId
    senderId = source.senderId
  } else return undefined

  let content = value.content
  const first: unknown = content[0]
  // These are the exact native Team/adjacent-Agent framing blocks, separate
  // from the sender-authored content used by the test's reply-marker proof.
  if (kind === 'agent-message' && record(first) && first.type === 'text' && typeof first.text === 'string') {
    if (
      /^Team message from [^\r\n]+:$/u.test(first.text) ||
      /^Agent [a-z][a-z0-9-]*(?:\/[a-z][a-z0-9-]*)* sent a message: $/u.test(first.text) ||
      first.text === `Agent ${senderId} sent a message: `
    )
      content = content.slice(1)
  }
  const text = content
    .filter(
      (block): block is { type: 'text'; text: string } =>
        record(block) && block.type === 'text' && typeof block.text === 'string',
    )
    .map((block) => block.text)
    .join('')
  return { kind, id, senderId, text }
}

const relayStages = ['queued', 'claimed', 'accepted'] as const
type RelayStage = (typeof relayStages)[number]
type RelayKind = 'assignment' | 'report' | 'unexpected'
interface RelayObservation {
  id?: string
  stageCount: number
}
interface RegisteredTeam {
  leadId: string
  prompt: string
  marker: string
  assignment: RelayObservation
  report: RelayObservation
}

/** Identify the native assignment and report for each direct child of this live Teams test. */
export class DevinLiveTeamRelays {
  readonly #teams = new Map<string, RegisteredTeam>()
  readonly #issuedIds = new Set<string>()
  unexpected = 0

  register(memberId: string, leadId: string, prompt: string, marker: string): void {
    if (this.#teams.has(memberId)) throw new Error('LIVE_TEAM_RELAY_MISMATCH')
    this.#teams.set(memberId, { leadId, prompt, marker, assignment: { stageCount: 0 }, report: { stageCount: 0 } })
  }

  observe(stage: RelayStage, targetId: string, message: unknown, peer: DevinPeerMessage): RelayKind {
    const member = this.#teams.get(peer.senderId)
    const recipient = this.#teams.get(targetId)
    // Native subagent adds the sender frame and may append automatic result-delivery guidance.
    // Its public tool result exposes the activation name. Match the exact delegated prompt
    // block and bind its issued inbox ID to the child identified by subagent/start.
    const task = record(message) && Array.isArray(message.content) ? message.content[1] : undefined
    let kind: RelayKind = 'unexpected'
    let observation: RelayObservation | undefined
    if (peer.kind === 'agent-message') {
      if (
        recipient?.leadId === peer.senderId &&
        record(task) &&
        task.type === 'text' &&
        task.text === recipient.prompt
      ) {
        kind = 'assignment'
        observation = recipient.assignment
      } else if (member?.leadId === targetId && member.marker === peer.text) {
        kind = 'report'
        observation = member.report
      }
    }
    if (observation !== undefined && stage === relayStages[observation.stageCount]) {
      if (stage === 'queued' && !this.#issuedIds.has(peer.id)) {
        this.#issuedIds.add(peer.id)
        observation.id = peer.id
      }
      if (observation.id === peer.id) {
        observation.stageCount += 1
        return kind
      }
    }
    this.unexpected += 1
    return 'unexpected'
  }

  complete(memberId: string): boolean {
    const team = this.#teams.get(memberId)
    return team?.assignment.stageCount === relayStages.length && team.report.stageCount === relayStages.length
  }
}
