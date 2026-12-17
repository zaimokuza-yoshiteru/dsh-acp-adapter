import { acpReplayMarkerSchema, type AcpReplayMarker } from '../../contract/replay-marker.ts'

export type AcpReplayPayloadV1 = AcpReplayMarker

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Extract an ACP marker from a DSH assistant/message event. */
export function acpReplayPayloadOf(event: {
  readonly type: string
  readonly data: unknown
}): AcpReplayPayloadV1 | undefined {
  if (event.type !== 'assistant/message' || !record(event.data)) return undefined
  const message = record(event.data.message) ? event.data.message : event.data
  // Production DSH stores the envelope at message.source.replayState. Keep the
  // existing fallback precedence for compact history; the other shapes are
  // compatibility paths, not confirmed serializer output.
  const source = record(message.source) ? message.source : undefined
  const replayState = record(source?.replayState)
    ? source.replayState
    : record(message.replayState)
      ? message.replayState
      : record(event.data.replayState)
        ? event.data.replayState
        : undefined
  const response = record(replayState?.response) ? replayState.response : replayState
  return acpReplayMarkerSchema.safeParse(response).data
}
