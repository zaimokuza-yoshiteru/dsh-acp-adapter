import { z } from 'zod'

/** Fields used to associate an ACP activity with its assistant message on either side of the wire. */
export const acpReplayMarkerSchema = z.object({
  kind: z.literal('dsh-acp'),
  version: z.literal(1),
  ownerDshSessionId: z.string(),
  profileId: z.string(),
  profileGeneration: z.number(),
  agentSessionId: z.string(),
  bindingEpoch: z.number(),
  launchFingerprint: z.string(),
  committedPromptOrdinal: z.number(),
  committedActivitySeq: z.number(),
  activityAnchorMessageId: z.string().optional(),
})

export type AcpReplayMarker = Readonly<z.infer<typeof acpReplayMarkerSchema>>

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** DSH events wrap the message, while derived history supplies it directly.
 * Both carry the provider response only in the message source's ReplayEnvelope. */
export function createAcpReplayReader<T extends AcpReplayMarker>(schema: z.ZodType<T>) {
  return (event: { readonly type: string; readonly data: unknown }): T | undefined => {
    if (event.type !== 'assistant/message' || !record(event.data)) return undefined
    const message = 'message' in event.data ? event.data.message : event.data
    if (!record(message) || !record(message.source)) return undefined
    const envelope = message.source.replayState
    if (!record(envelope) || !record(envelope.response)) return undefined
    return schema.safeParse(envelope.response).data
  }
}
