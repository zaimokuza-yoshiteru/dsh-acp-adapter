import { localizedToolNotice } from '../../contract/tool-notice.ts'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

type Failure = Extract<ToolExecutionResult, { isError: true }>['error']

// DSH drops the original cause when it converts FsError to a tool result.
// FS_IO_ERROR alone says nothing about the execution host's protocol.
export function incompatibleDaemon(
  name: string,
  code: string,
): code is
  'EXEC_HOST_PROTOCOL_UNSUPPORTED' | 'EXEC_HOST_SSH_DAEMON_INCOMPATIBLE' | 'EXEC_HOST_DAEMON_UPGRADE_REQUIRED' {
  if (name === 'ExecHostError')
    return code === 'EXEC_HOST_PROTOCOL_UNSUPPORTED' || code === 'EXEC_HOST_DAEMON_UPGRADE_REQUIRED'
  return (
    name === 'SshExecHostError' &&
    (code === 'EXEC_HOST_SSH_DAEMON_INCOMPATIBLE' || code === 'EXEC_HOST_DAEMON_UPGRADE_REQUIRED')
  )
}

// Only use structured Host failures. The original model-facing content is retained.
// Never copy internal reason strings, arguments or reviewer responses into a notice.
export function toolNotice(error: Failure, zh: boolean) {
  const info = error.info
  if (!info) return
  const { code, name } = info
  if (incompatibleDaemon(name, code)) return localizedToolNotice(code, zh)
  if (code === 'AUTO_REVIEW_FAILED' && name === 'AutoReviewFailedError')
    return localizedToolNotice(code, zh, info.reason === 'the call is not in the conversation')
  if (
    (code === 'AUTO_REVIEW_DENIED' && name === 'AutoReviewDeniedError') ||
    (code === 'AUTO_REVIEW_STOPPED' && name === 'AutoReviewStoppedError') ||
    (code === 'AUTO_REVIEW_USER_REJECTED' && name === 'AutoReviewUserRejectedError') ||
    (code === 'AUTO_PRESET_UNAVAILABLE' && name === 'AutoPresetUnavailableError')
  )
    return localizedToolNotice(code, zh)
}
