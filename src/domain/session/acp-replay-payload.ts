import { z } from 'zod'
import { createAcpReplayReader, acpReplayMarkerSchema } from '../../contract/replay-marker.ts'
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

export const acpReplayPayloadOf = createAcpReplayReader<AcpReplayPayloadV1>(acpReplayPayloadSchema)
