import { createAcpReplayReader, acpReplayMarkerSchema, type AcpReplayMarker } from '../../contract/replay-marker.ts'

export type AcpReplayPayloadV1 = AcpReplayMarker

export const acpReplayPayloadOf = createAcpReplayReader<AcpReplayPayloadV1>(acpReplayMarkerSchema)
