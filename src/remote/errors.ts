/** Preserve public Remote error codes and redact private subprocess diagnostics. */
import { LlmError } from '@deepseek-ai/dsh-llm'
import { RemoteError, remoteErrorOf } from '@deepseek-ai/dsh-typert-protocol'
import type { AcpErrorCategory } from '../protocol/v1/types.ts'
import { AcpClientError, publicAcpErrorMessage } from '../protocol/v1/errors.ts'

type AcpRemoteErrorCode = `dsh-acp/${AcpErrorCategory}`
export function acpRemoteError(error: AcpClientError): RemoteError<AcpRemoteErrorCode> {
  return new RemoteError(
    `dsh-acp/${error.category}`,
    error.message,
    {
      kind: error.kind,
      correlationId: error.correlationId,
    },
    { cause: error },
  )
}

export function acpRemoteFailure(
  category: AcpErrorCategory,
  message: string,
  cause?: unknown,
): RemoteError<AcpRemoteErrorCode> {
  return new RemoteError(
    `dsh-acp/${category}`,
    publicAcpErrorMessage(message),
    {
      kind: null,
      correlationId: null,
    },
    cause === undefined ? undefined : { cause },
  )
}

export function badRequest(message: string): RemoteError<'gateway/bad-request'> {
  return new RemoteError('gateway/bad-request', publicAcpErrorMessage(message), {})
}

export async function preserveAcpFailure<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof AcpClientError) throw acpRemoteError(error)
    if (error instanceof LlmError && error.code === 'ACP_SESSION_CWD_UNAVAILABLE')
      throw acpRemoteFailure('resume-conflict', error.message, error)
    if (error instanceof LlmError && error.code === 'ACP_MODEL_SWITCH_UNAVAILABLE')
      throw new RemoteError(
        'dsh-acp/model-switch-unavailable',
        publicAcpErrorMessage(error.message),
        { reason: 'existing-session' },
        { cause: error },
      )
    if (remoteErrorOf(error)) throw error
    throw new RemoteError('gateway/internal', 'The ACP operation failed.', {}, { cause: error })
  }
}
