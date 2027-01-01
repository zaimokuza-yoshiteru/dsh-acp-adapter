import { isDeepStrictEqual } from 'node:util'
import type { AcpActivityPresentation } from '../../domain/policy/activity-presentation.ts'
import type { AcpPermissionDecidedAuditData } from '../../domain/policy/events.ts'
import type { AcpPromptOptions } from '../../runtime/session/session-runtime.ts'
import type { AcpToolCallSnapshot } from './tool-call-reducer.ts'

type Hint = AcpActivityPresentation['mcpApproval']

function approvalHint(decision: AcpPermissionDecidedAuditData): Hint {
  if (decision.decisionVia !== 'native-question') return
  if (decision.outcome === 'selected') {
    if (decision.selectedOptionKind === 'reject_once' || decision.selectedOptionKind === 'reject_always')
      return 'declined'
  } else if (decision.note === 'cancelled') return 'dismissed'
  else if (decision.note === 'question-error') return 'interrupted'
  else if (decision.note === 'invalid-option-id') return 'invalid'
}

/** One prompt only. Multiple requests for the same tool id make the terminal message ambiguous. */
export function mcpApprovalFeedback(session: () => string | undefined, anchor: () => string | undefined) {
  type Receipt = { anchor: string; session: string; input?: unknown; hint?: Hint }
  const receipts = new Map<string, Receipt | null>()
  const observe: NonNullable<AcpPromptOptions['observePermission']> = (request) => {
    const {
      sessionId,
      toolCall: { toolCallId: id, rawInput },
    } = request
    const owner = anchor()
    if (!id || sessionId !== session()) return
    if (!owner || !rawInput || receipts.has(id)) {
      receipts.set(id, null)
      return
    }
    const receipt: Receipt = { anchor: owner, session: sessionId }
    receipts.set(id, receipt)
    let requestId: string | undefined
    let decision: AcpPermissionDecidedAuditData | undefined
    return {
      recorded(data) {
        if (data.phase !== 'asked' && data.phase !== 'decided' && data.phase !== 'decision-withdrawn') return
        const callId = data.phase === 'asked' ? data.toolCall.toolCallId : data.toolCallId
        if (data.agentSessionId !== sessionId || callId !== id || decision || data.phase === 'decision-withdrawn')
          receipts.set(id, null)
        else if (data.phase === 'asked' && !requestId) requestId = data.requestId
        else if (data.phase === 'decided' && requestId && data.requestId === requestId) decision = data
        else receipts.set(id, null)
      },
      delivered({ outcome }) {
        if (decision?.outcome !== outcome.outcome || anchor() !== owner) return
        if (outcome.outcome === 'selected' && outcome.optionId !== decision.optionId) return
        const hint = approvalHint(decision)
        if (hint) {
          receipt.hint = hint
          receipt.input = rawInput
        }
      },
    }
  }
  return {
    observe,
    forFailure(call: AcpToolCallSnapshot, owner: string) {
      const receipt = receipts.get(call.callId)
      if (!receipt?.hint || receipt.anchor !== owner || receipt.session !== session()) return
      if (isDeepStrictEqual(receipt.input, call.rawInput)) return receipt.hint
    },
  }
}
