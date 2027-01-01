import { localizedToolNotice } from '../../contract/tool-notice.ts'
import type { ToolExecutionResult } from '@deepseek-ai/dsh-tools'

type Failure = Extract<ToolExecutionResult, { isError: true }>['error']

export function fileVersionIssue(tool: string, info: Failure['info']): 'unread' | 'conflict' | undefined {
  if (!info || !['write', 'edit', 'apply_patch', 'str_replace_editor'].includes(tool)) return
  const { name, code } = info
  if ((name === 'HarnessError' && code === 'ACP_FILE_UNOBSERVED') || (name === 'FsError' && code === 'FS_NOT_OBSERVED'))
    return 'unread'
  if ((name === 'HarnessError' && code === 'ACP_FILE_CONFLICT') || (name === 'FsError' && code === 'FS_STALE_VERSION'))
    return 'conflict'
}

// A live declaration is a recovery route, not a grant. Only notify the user
// when the Agent cannot recover with a reader in the current directory.
export function fileRecoveryNotice(tool: string, error: Failure, zh: boolean, available: (name: string) => boolean) {
  const issue = fileVersionIssue(tool, error.info)
  if (!issue) return
  if (available('read'))
    return {
      text: zh
        ? '请用 DSH read 完整重读文件并合并修改。Agent 自带的读取工具不会更新 DSH 的版本记录。'
        : 'Reread the entire file with DSH read and merge changes. Agent-native reads do not update the DSH file version.',
    }
  if (available('str_replace_editor'))
    return {
      text: zh
        ? '请用 DSH str_replace_editor 的 view 完整重读文件并合并修改。如果内容被截断，请先检查 DSH read 的可用性。'
        : 'Use a complete DSH str_replace_editor view and merge changes. If the view is clipped, check access to DSH read.',
    }
  return localizedToolNotice(issue === 'conflict' ? 'ACP_FILE_CONFLICT' : 'ACP_FILE_UNOBSERVED', zh)
}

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
