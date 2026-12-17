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
