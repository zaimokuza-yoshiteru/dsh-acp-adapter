// Only these complete, localized messages may cross the session error channel into a toast.
// Never treat an arbitrary Agent error with the same prefix as user-facing copy.
const messages = {
  unread: {
    zh: 'DSH 没有可用的文件版本记录，当前工具列表也没有 DSH 读取工具。请检查项目的读取权限，完整重读后再修改。',
    en: 'DSH has no usable file version and lists no file reader for this step. Check project read access and reread the entire file through DSH before editing.',
  },
  conflict: {
    zh: 'DSH 无法确认文件仍是已读版本。当前没有 DSH 读取工具，请检查项目的读取权限，完整重读并合并修改后再试。',
    en: 'DSH could not verify the previous file version. No DSH reader is listed for this step. Check project read access, reread the entire file through DSH and merge changes before retrying.',
  },
  daemon: {
    zh: 'DSH 与远端执行服务不兼容。请将两端更新到兼容版本，并检查远端守护进程路径。',
    en: 'DSH and the remote execution service are incompatible. Update them to compatible versions and check the remote daemon path.',
  },
  unlinked: {
    zh: 'DSH 无法在当前回复中找到这次外部工具请求。操作未执行。请在原会话核对任务，不要自动重试。',
    en: 'DSH could not link this external tool request to the current reply. Nothing ran. Check the task in the original session and do not retry automatically.',
  },
  failed: {
    zh: 'DSH 未能完成自动审查，操作未执行。请检查自动审查模型和服务状态。',
    en: 'DSH could not complete automatic review. The action did not run. Check the review model and service status.',
  },
  denied: { zh: 'DSH 自动审查拒绝了这项操作，未执行。', en: 'DSH Auto denied this action. It did not run.' },
  stopped: {
    zh: '同一回复中有其他操作被拒绝，这项操作也未执行。',
    en: 'This action did not run because DSH Auto denied another action in the same reply.',
  },
  rejected: {
    zh: '自动审查未完成，你已拒绝这次请求。操作未执行。',
    en: 'You declined this request after automatic review failed. The action did not run.',
  },
  unavailable: {
    zh: 'DSH 自动权限模式不可用，操作未执行。请检查自动权限插件是否正在运行。',
    en: 'DSH Auto is unavailable. The action did not run. Check that the Auto permission plugin is running.',
  },
}

export const daemonIncompatibleMessage = messages.daemon

const variants = {
  ACP_FILE_UNOBSERVED: [messages.unread],
  ACP_FILE_CONFLICT: [messages.conflict],
  EXEC_HOST_PROTOCOL_UNSUPPORTED: [messages.daemon],
  EXEC_HOST_DAEMON_UPGRADE_REQUIRED: [messages.daemon],
  EXEC_HOST_SSH_DAEMON_INCOMPATIBLE: [messages.daemon],
  AUTO_REVIEW_FAILED: [messages.failed, messages.unlinked],
  AUTO_REVIEW_DENIED: [messages.denied],
  AUTO_REVIEW_STOPPED: [messages.stopped],
  AUTO_REVIEW_USER_REJECTED: [messages.rejected],
  AUTO_PRESET_UNAVAILABLE: [messages.unavailable],
}

export function readToolNotice(error: string) {
  if (!error.startsWith('[')) return undefined
  for (const [code, copies] of Object.entries(variants)) {
    for (const copy of copies) {
      for (const text of [copy.zh, copy.en]) if (error === `[${code}] ${text}`) return text
    }
  }
  return undefined
}

export function localizedToolNotice(code: keyof typeof variants, zh: boolean, unlinked = false) {
  const copy = unlinked && code === 'AUTO_REVIEW_FAILED' ? messages.unlinked : variants[code][0]!
  return { code, text: zh ? copy.zh : copy.en }
}
