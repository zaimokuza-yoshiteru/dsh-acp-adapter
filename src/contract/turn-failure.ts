import { codexFailureSummary } from './codex-failure.ts'
import { localizedFailure, type FailureCopy } from './failure-copy.ts'
import { limitSummary } from './limit-feedback.ts'

export { quotaLimits, rateLimits, adjustQuota } from './limit-feedback.ts'
export {
  scopedWeeklyLimit,
  localizedFailure,
  resetTimeCopy,
  retrySecondsCopy,
  type FailureCopy,
} from './failure-copy.ts'
export {
  checkCodexUsage,
  contactCodexAdmin,
  codexClockCopy,
  codexLimits,
  codexSpend,
  codexUsageLimit,
  switchCodexModel,
} from './codex-failure.ts'

const providerHints = new Map<string, FailureCopy>([
  ['ACP_RESOURCE_EXHAUSTED', { zh: 'Agent 的资源或配额已耗尽。', en: 'The Agent reached a resource or usage limit.' }],
  ['ACP_RATE_LIMITED', { zh: '请求过于频繁。', en: 'The Agent reached a rate limit.' }],
  [
    'ACP_CONTEXT_WINDOW_EXCEEDED',
    {
      zh: '超出模型上下文窗口，请缩短输入或开启新会话。',
      en: 'The context window is full. Shorten the input or start a new chat.',
    },
  ],
  [
    'ACP_MODEL_UNAVAILABLE',
    { zh: '当前模型不可用，请选择其他模型。', en: 'This model is unavailable. Choose a different model.' },
  ],
  ['ACP_UPSTREAM_ERROR', { zh: '模型服务暂时不可用。', en: 'The model service is temporarily unavailable.' }],
])

export function providerFailureHint(code: string, zh: boolean): string {
  const copy = providerHints.get(code)
  return copy ? localizedFailure(copy, zh) : ''
}

export const disconnectedAfterSend = {
  zh: 'Agent 连接已中断。本轮执行结果未知，请先核对已完成的操作，再决定是否重试。',
  en: 'The Agent disconnected. The outcome is unknown. Check what ran before retrying.',
}

// The native renderer classifies unknown codes as an internal error and suggests resending.
// Do not promote arbitrary provider diagnostics into the summary or assert that a retry is safe.
export function acpFailureSummary(code: string | undefined, diagnostic: string, zh: boolean): string | undefined {
  if (!code?.startsWith('ACP_')) return
  const codex = codexFailureSummary(code, diagnostic, zh)
  if (codex) return codex
  const provider = providerHints.get(code)
  if (provider) return limitSummary(code, diagnostic, zh, provider) ?? localizedFailure(provider, zh)
  switch (code) {
    case 'ACP_CRASH':
      if (diagnostic === disconnectedAfterSend.zh || diagnostic === disconnectedAfterSend.en)
        return zh ? disconnectedAfterSend.zh : disconnectedAfterSend.en
      return zh
        ? 'Agent 连接中断。请检查连接和任务状态。'
        : 'The Agent disconnected. Check the connection and task status.'
    case 'ACP_SPAWN_FAILURE':
    case 'ACP_PROBE_FAILED':
      return zh
        ? '无法连接到 Agent。请在插件设置中检查启动命令和登录状态。'
        : 'Cannot reach the Agent. Check the command and sign-in in the plugin settings.'
    case 'ACP_AUTH_REQUIRED':
      return zh
        ? 'Agent 认证未通过。请检查登录状态和访问权限，并核对已执行的操作。'
        : 'Agent authentication failed. Check sign-in, access and what ran.'
    case 'ACP_TIMEOUT':
      return zh ? '等待 Agent 响应超时。请先核对执行结果。' : 'The Agent timed out. Check what ran before retrying.'
    case 'ACP_PROTOCOL_ERROR':
      return zh
        ? 'Agent 请求失败。请查看详情，核对任务进度。'
        : 'The Agent request failed. Check the details and task progress.'
    case 'ACP_ABORTED':
      return zh ? 'Agent 请求已中止。' : 'The Agent request was stopped.'
    case 'ACP_REFUSAL':
      return zh ? 'Agent 拒绝了本次请求。请查看详情。' : 'The Agent declined this request. Check the details.'
    case 'ACP_FORK_INTENT_FAILED':
      return zh
        ? '未发送分叉请求。请查看详情并处理恢复提示。'
        : 'No fork request was sent. Check the details and any recovery prompts.'
    case 'ACP_FORK_FAILED':
      return zh
        ? '无法确认是否已创建分支。重试前请先核对远端会话。'
        : 'The fork outcome is unknown. Check the remote session before retrying.'
    case 'ACP_LOCAL_SETTLEMENT_FAILED':
      return zh
        ? '无法在本地保存结果。重试前请先核对已完成的操作。'
        : 'Could not save the results locally. Check what ran before retrying.'
    case 'ACP_HOST_TOOL_NOT_DISPATCHED':
      return zh
        ? '有 DSH 工具未执行。请先核对本轮已完成的操作，再决定是否重试。'
        : 'Some DSH tools did not run. Check what ran this turn before retrying.'
    case 'ACP_PROMPT_NOT_DISPATCHED':
      return zh ? '未发出这次请求。请查看详情。' : 'This request was not sent. Check the details.'
    case 'ACP_CONFIG_SYNC_FAILED':
    case 'ACP_CONFIG_UNSUPPORTED':
    case 'ACP_MODEL_SWITCH_UNAVAILABLE':
      return zh
        ? '无法应用所选设置。请检查 Agent 和模型选项。'
        : 'Could not apply the selection. Check the Agent and model settings.'
    default:
      return zh
        ? 'Agent 未能完成本轮。请先查看详情并核对执行结果。'
        : 'The Agent could not finish this turn. Check the details and what ran.'
  }
}
