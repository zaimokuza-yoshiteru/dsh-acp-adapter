import type { LiveDiagnosticEvent } from '../../src/contract/live-diagnostic-trace.ts'

// Keep cross-event correlations with the caller's run-specific hash.
export function redactLiveDiagnostic(event: LiveDiagnosticEvent, hash: (value: string) => string): LiveDiagnosticEvent {
  return {
    ...event,
    sessionId: hash(event.sessionId),
    ...('acpSessionId' in event && event.acpSessionId !== undefined ? { acpSessionId: hash(event.acpSessionId) } : {}),
    ...('leaseId' in event && event.leaseId !== undefined ? { leaseId: hash(event.leaseId) } : {}),
    ...('mcpRequestId' in event && event.mcpRequestId !== undefined ? { mcpRequestId: hash(event.mcpRequestId) } : {}),
    ...('hostCallId' in event && event.hostCallId !== undefined ? { hostCallId: hash(event.hostCallId) } : {}),
    ...('providerModelCallId' in event && event.providerModelCallId !== undefined
      ? { providerModelCallId: hash(event.providerModelCallId) }
      : {}),
    ...('providerToolCallId' in event && event.providerToolCallId !== undefined
      ? { providerToolCallId: hash(event.providerToolCallId) }
      : {}),
    ...('messageId' in event && event.messageId !== undefined ? { messageId: hash(event.messageId) } : {}),
  } as LiveDiagnosticEvent
}
