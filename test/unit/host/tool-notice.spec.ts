import { expect, it } from 'vitest'
import { toolNotice } from '../../../src/host/tools/tool-notice.ts'

it.each([
  ['AUTO_REVIEW_FAILED', 'AutoReviewFailedError', '未能完成', 'could not complete'],
  ['AUTO_REVIEW_DENIED', 'AutoReviewDeniedError', '审查拒绝', 'Auto denied'],
  ['AUTO_REVIEW_STOPPED', 'AutoReviewStoppedError', '其他操作', 'another action'],
  ['AUTO_REVIEW_USER_REJECTED', 'AutoReviewUserRejectedError', '你已拒绝', 'You declined'],
  ['AUTO_PRESET_UNAVAILABLE', 'AutoPresetUnavailableError', '模式不可用', 'Auto is unavailable'],
  ['EXEC_HOST_PROTOCOL_UNSUPPORTED', 'ExecHostError', '远端执行服务不兼容', 'remote execution service'],
  ['EXEC_HOST_SSH_DAEMON_INCOMPATIBLE', 'SshExecHostError', '远端执行服务不兼容', 'remote execution service'],
  ['EXEC_HOST_DAEMON_UPGRADE_REQUIRED', 'ExecHostError', '守护进程路径', 'daemon path'],
  ['EXEC_HOST_DAEMON_UPGRADE_REQUIRED', 'SshExecHostError', '守护进程路径', 'daemon path'],
] as const)('distinguishes %s from %s without disclosing private details', (code, name, zh, en) => {
  const failure = { message: 'private tool arguments', info: { code, name, reason: 'private assessment' } }
  for (const [chinese, phrase] of [
    [true, zh],
    [false, en],
  ] as const) {
    const notice = toolNotice(failure, chinese)
    expect(notice).toMatchObject({ code, text: expect.stringContaining(phrase) })
    expect(notice?.text).not.toContain('private')
  }
})

it('does not infer incompatible versions from file errors, connection failures or untrusted text', () => {
  const message = 'EXEC_HOST_PROTOCOL_UNSUPPORTED'
  for (const info of [
    { name: 'FsError', code: 'FS_IO_ERROR' },
    { name: 'ExecHostError', code: 'EXEC_HOST_UNREACHABLE' },
    { name: 'SshExecHostError', code: 'EXEC_HOST_SSH_HOST_KEY_UNTRUSTED' },
    { name: 'Error', code: message },
  ])
    expect(toolNotice({ message, info: { ...info, reason: message } }, true)).toBeUndefined()
})

it('only attributes a missing root call from the specific Auto failure', () => {
  const message = 'the call is not in the conversation'
  const info = { name: 'AutoReviewFailedError', code: 'AUTO_REVIEW_FAILED', reason: message }
  expect(toolNotice({ message, info }, true)?.text).toContain('外部工具请求')
  expect(toolNotice({ message, info }, false)?.text).toContain('external tool request')
  expect(toolNotice({ message }, true)).toBeUndefined()
  expect(toolNotice({ message, info: { ...info, name: 'Error' } }, true)).toBeUndefined()
  expect(toolNotice({ message, info: { ...info, reason: 'other' } }, true)?.text).not.toContain('外部工具请求')
})
