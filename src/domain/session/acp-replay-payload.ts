import { z } from 'zod'
import { acpReplayMarkerSchema } from '../../contract/replay-marker.ts'
import { acpHistoryForkPointSchema } from '../../contract/fork-point.ts'

/** Small opaque marker carried by a DSH assistant ReplayEnvelope. Unknown response fields are not retained. */
export const acpReplayPayloadSchema = acpReplayMarkerSchema.extend({
  imDelivery: z
    .object({
      scope: z.string().regex(/^[a-f0-9]{64}$/),
      seq: z.number().int().positive(),
      at: z.number().int().nonnegative(),
    })
    .optional(),
  directTextDigest: z
    .string()
    .regex(/^[0-9a-f]{16}$/)
    .optional(),
  historyForkPoint: acpHistoryForkPointSchema.optional(),
})
export type AcpReplayPayloadV1 = z.infer<typeof acpReplayPayloadSchema>

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract the latest ACP marker from a seeded assistant message. */
export function acpReplayPayloadOf(event: {
  readonly type: string
  readonly data: unknown
}): AcpReplayPayloadV1 | undefined {
  if (event.type !== 'assistant/message' || !record(event.data)) return undefined
  const message = record(event.data.message) ? event.data.message : event.data
  const source = record(message.source) ? message.source : undefined
  const response = record(source?.replayState) ? source.replayState.response : undefined
  const parsed = acpReplayPayloadSchema.safeParse(response)
  return parsed.success ? parsed.data : undefined
}
