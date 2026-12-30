/** Shared by the Host's fork refusals and the client's fork audit. */
export const acpForkUnsupportedReason = {
  zh: '当前 Agent 的 ACP 接口未声明会话分叉能力（session/fork）。',
  en: 'This Agent’s ACP interface does not advertise session forking (session/fork).',
} as const

export const acpWorktreeUnsupported = {
  zh: '当前 Agent 未声明 session/fork，无法在本会话切换工作树。请在目标工作树中新建会话。',
  en: 'This Agent cannot switch worktrees in this chat (no session/fork). Start a new chat in the target checkout.',
} as const

type ForkCopy = { readonly en: string; readonly zh: string }

const nextAction = {
  conversation: { zh: '可以回到原对话继续。', en: 'Continue in the original chat.' },
  side: { zh: '可以回到打开侧聊的原对话继续。', en: 'Continue in the chat where you opened this side chat.' },
  subagent: {
    zh: '请创建独立子任务，并提供完整的任务说明。',
    en: 'Create an independent subtask with a self-contained task description.',
  },
  keepDirectory: { zh: '可以留在当前工作目录继续。', en: 'Continue in the current working directory.' },
  restoreDirectory: {
    zh: '请切回原工作目录，再重新连接原会话。',
    en: 'Switch back to the original working directory, then reconnect the original session.',
  },
} as const

function withAction(reason: ForkCopy, action: keyof typeof nextAction): ForkCopy {
  return { zh: reason.zh + nextAction[action].zh, en: reason.en + ' ' + nextAction[action].en }
}

const directoryUnverified = {
  zh: '暂时无法确认能否在新工作目录中继续此对话。',
  en: 'The adapter cannot confirm that this conversation can continue in the new directory.',
}

const forkCopy = {
  'auth-required': {
    zh: 'Agent 认证失败。请重新登录或检查 ACP 连接配置。',
    en: 'Agent authentication failed. Sign in again or check the ACP connection settings.',
  },
  conversation: withAction(acpForkUnsupportedReason, 'conversation'),
  side: withAction(acpForkUnsupportedReason, 'side'),
  subagent: withAction(acpForkUnsupportedReason, 'subagent'),
  keepDirectory: withAction(acpForkUnsupportedReason, 'keepDirectory'),
  restoreDirectory: withAction(acpForkUnsupportedReason, 'restoreDirectory'),
  unverifiedKeepDirectory: withAction(directoryUnverified, 'keepDirectory'),
  unverifiedRestoreDirectory: withAction(directoryUnverified, 'restoreDirectory'),
  directoryIdle: {
    zh: '会话空闲时无法切换工作目录。可在对话中请 Agent 切换工作树。',
    en: 'The working directory cannot change while this chat is idle. Ask the Agent to switch worktrees in the chat.',
  },
  directoryRouteUnavailable: {
    zh: '此会话的 ACP Agent 当前不可用。工作目录保持原样。',
    en: 'The ACP Agent for this chat is unavailable. The working directory was not changed.',
  },
  directoryOwnerChanged: {
    zh: '处理请求期间，负责此会话的 Agent 已改变。工作目录保持原样。',
    en: 'The Agent handling this chat changed during the request. The working directory was not changed.',
  },
  directoryStateUnavailable: {
    zh: '暂时无法读取 ACP 会话状态。工作目录保持原样，请稍后重试。',
    en: 'The ACP conversation state could not be read. The working directory was not changed. Try again later.',
  },
  source: {
    zh: '无法核实这个分支的来源。请检查原对话与 Agent 的绑定。',
    en: 'The source of this branch could not be verified. Check the original Agent binding.',
  },
  'agent-does-not-advertise-historical-fork': {
    zh: '无法核实此回复的历史分叉位置。可以从原对话最近完成的回复创建分支。',
    en: 'The position of this reply could not be verified. Branch from the last completed reply in the original chat.',
  },
  'parent-not-idle': {
    zh: '原对话仍在运行。请等本轮结束后再创建分支。',
    en: 'The original chat is still running. Wait for this turn to finish before branching.',
  },
  'seed-not-latest-semantic-boundary': {
    zh: '无法确认此分支的历史边界。请在原对话重新核验所选回复。',
    en: 'The branch boundary could not be verified. Recheck the selected reply in the original chat.',
  },
  'parent-recovery-required': {
    zh: '请先恢复原 Agent 会话，再创建分支。',
    en: 'Reconnect the original Agent session before branching.',
  },
  denied: {
    zh: '已失去分叉所需的权限。请检查原对话和分支的访问权限。',
    en: 'Fork access was revoked. Check permissions for both chats.',
  },
  pending: {
    zh: '远端已创建分支，但尚未核实其历史。请先处理恢复提示。',
    en: 'The remote branch exists but its history is unverified. Resolve the recovery prompt first.',
  },
  unavailable: {
    zh: '暂时无法从这段历史创建分支。可以回到原对话继续。',
    en: 'This history cannot be branched right now. Continue in the original chat.',
  },
}

export function acpForkMessage(locale: string | undefined, key: keyof typeof forkCopy): string {
  return forkCopy[key][/^zh(?:[-_]|$)/i.test(locale ?? '') ? 'zh' : 'en']
}

// Previously persisted tool results carry these exact English messages.
const originalDirectoryMessages = new Map<string, ForkCopy>([
  [
    'This ACP conversation cannot change its working directory while idle. Open a separate session in the target directory.',
    forkCopy.directoryIdle,
  ],
  ['The ACP route is unavailable; the working directory was not changed.', forkCopy.directoryRouteUnavailable],
  ['The ACP session owner changed; the working directory was not changed.', forkCopy.directoryOwnerChanged],
  [
    'The ACP conversation state could not be checked; the working directory was not changed.',
    forkCopy.directoryStateUnavailable,
  ],
])

/** A DSH failure stores only code + text. Recognize only messages produced by this adapter. */
export function forkDisplayCopy(code: string | undefined, message: string): ForkCopy | undefined {
  let candidates: readonly ForkCopy[]
  switch (code) {
    case 'ACP_FORK_SOURCE_REQUIRED':
      candidates = [forkCopy.source]
      break
    case 'ACP_FORK_UNAVAILABLE':
    case 'ACP_DELEGATED_FORK_UNAVAILABLE':
      candidates = [
        forkCopy.conversation,
        forkCopy.side,
        forkCopy.subagent,
        forkCopy.source,
        forkCopy['parent-not-idle'],
        forkCopy['agent-does-not-advertise-historical-fork'],
        forkCopy['seed-not-latest-semantic-boundary'],
        forkCopy['parent-recovery-required'],
        forkCopy.pending,
        forkCopy.unavailable,
        forkCopy.denied,
        forkCopy['auth-required'],
      ]
      break
    case 'ACP_WORKING_DIRECTORY_UNSUPPORTED':
      candidates = [forkCopy.keepDirectory, forkCopy.unverifiedKeepDirectory, forkCopy.directoryIdle]
      break
    case 'ACP_WORKING_DIRECTORY_UNAVAILABLE':
      candidates = [
        forkCopy.directoryRouteUnavailable,
        forkCopy.directoryOwnerChanged,
        forkCopy.directoryStateUnavailable,
      ]
      break
    case 'ACP_RECOVERY_REQUIRED':
    case 'ACP_RECONCILIATION_REQUIRED':
      candidates = [forkCopy.restoreDirectory, forkCopy.unverifiedRestoreDirectory]
      break
    default:
      return undefined
  }
  // Directory guard producers can include the machine code in the text as well as the error record.
  const prefix = `${code}: `
  const directoryGuard = code === 'ACP_WORKING_DIRECTORY_UNAVAILABLE' || code === 'ACP_WORKING_DIRECTORY_UNSUPPORTED'
  const text = directoryGuard && message.startsWith(prefix) ? message.slice(prefix.length) : message
  const original = directoryGuard ? originalDirectoryMessages.get(text) : undefined
  return candidates.find((copy) => copy === original || copy.zh === text || copy.en === text)
}

export function acpDirectoryForkMessage(
  locale: string | undefined,
  action: 'keepDirectory' | 'restoreDirectory',
  unsupported: boolean,
): string {
  if (unsupported) return acpForkMessage(locale, action)
  return acpForkMessage(locale, action === 'keepDirectory' ? 'unverifiedKeepDirectory' : 'unverifiedRestoreDirectory')
}
