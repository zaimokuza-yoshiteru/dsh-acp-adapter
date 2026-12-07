import { LlmError } from '@deepseek-ai/dsh-llm'
import type { AcpBindingData } from '../../persistence/sidecar.ts'
import type { AcpProfileRuntime } from './profile-adapter.ts'

export type LaunchRestoreResult =
  | { readonly kind: 'restored'; readonly binding: AcpBindingData }
  | { readonly kind: 'unsupported'; readonly binding: AcpBindingData }

export interface LaunchRestoreOperation {
  readonly owner: object
  readonly bindingKey: string
  readonly targetKey: string
  readonly completion: Promise<LaunchRestoreResult>
  readonly controller: AbortController
  /** Only an admitted new request can go on to rebuild context. */
  allowHistoryContinuation: boolean
}

export function launchRestoreUnavailable(message: string) {
  return LlmError.fromFailure({ code: 'ACP_RECONCILIATION_REQUIRED', message })
}

export function assertIdleForLaunchReplacement(runtime: AcpProfileRuntime): void {
  if (
    runtime.isBusy ||
    runtime.pendingAgentTurnFailure ||
    runtime.hostSettlementPending ||
    runtime.hasPendingHostCalls?.() ||
    runtime.hasRetainedHostFeedback?.() ||
    runtime.hasUncommittedHostFeedback?.()
  )
    throw LlmError.fromFailure({
      code: 'ACP_RECOVERY_REQUIRED',
      message: 'The previous ACP process is still working or has undelivered results.',
    })
}
