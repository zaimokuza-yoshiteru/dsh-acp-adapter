import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SessionLike } from '../../domain/session/session-facts.ts'
import { captureSubagentTree, localSubagentIdentity } from '../subagent/tree.ts'
import type {} from './delegation-policy.ts'
import { hostLocale } from './host-locale.ts'

interface ConfirmedMode {
  readonly id: string
  readonly selection: object
}

const memberModeErrors = {
  unconfirmed: {
    code: 'ACP_CONFIG_UNSUPPORTED',
    en: 'The delegated Agent mode could not be confirmed. Check the member mode and Agent profile before retrying.',
    zh: '无法确认成员 Agent 的模式。请检查成员模式和 Agent 配置，然后重试。',
  },
  unsupported: {
    code: 'ACP_CONFIG_UNSUPPORTED',
    en: 'The saved member mode is no longer supported; choose another mode before continuing',
    zh: 'Agent 已不支持保存的成员模式。请选择其他模式后继续。',
  },
  controlUnavailable: {
    code: 'ACP_CONFIG_UNSUPPORTED',
    en: 'Agent mode control is unavailable',
    zh: '当前无法切换 Agent 模式。',
  },
  settingUnconfirmed: {
    code: 'ACP_CONFIG_SYNC_FAILED',
    en: 'Agent did not confirm the saved member mode',
    zh: 'Agent 尚未确认保存的成员模式。',
  },
  restoreUnsupported: {
    code: 'ACP_CONFIG_UNSUPPORTED',
    en: 'The Agent no longer supports the selected mode. Choose a supported mode to continue; no prompt was sent.',
    zh: 'Agent 已不支持所选模式，本次消息尚未发送。请选择受支持的模式后继续。',
  },
} as const

export function memberModeError(locale: string | undefined, reason: keyof typeof memberModeErrors) {
  const { code, en, zh } = memberModeErrors[reason]
  return LlmError.fromFailure({ code, message: /^zh(?:[-_]|$)/i.test(locale ?? '') ? zh : en })
}

export function delegatedModeUnavailable(locale?: string) {
  return memberModeError(locale, 'unconfirmed')
}

export function hasDelegatedModePolicy(ctx: Context | undefined, session: SessionLike | undefined, profileId: string) {
  if (
    !session?.header?.parentSession ||
    session.header.origin !== 'subagent' ||
    session.header.isSeeded ||
    session.inheritedEventCount !== 0 ||
    session.facts.acpReplaySeen ||
    session.facts.externalSubagent
  )
    return false
  const policy = ctx?.get('acpDelegationPolicy', false)?.modeFor(profileId)
  return !!policy && (policy.followParent || policy.modeId !== undefined)
}

/** Resolve the permission mode of a new native member. All mode IDs belong to the destination profile. */
export function captureDelegatedMode(
  ctx: Context | undefined,
  sessionId: string,
  session: SessionLike | undefined,
  profileId: string,
  confirmed: (agent: Agent) => ConfirmedMode | undefined,
) {
  const parentId = session?.header?.parentSession
  if (!ctx || !parentId || !hasDelegatedModePolicy(ctx, session, profileId)) return undefined
  const policy = () => ctx.get('acpDelegationPolicy', false)?.modeFor(profileId)
  const agents = ctx.get('agents', false)
  const child = agents?.get(sessionId as SessionId)
  const tree = child && captureSubagentTree(ctx, child)
  const provider = `acp-${profileId}`
  const ownsChild = () =>
    !!(
      child &&
      child.session === session?.identity &&
      tree &&
      tree.root !== child &&
      tree.current() &&
      localSubagentIdentity(ctx, child) &&
      child.session.header.parentSession === parentId &&
      (child.model.current()?.provider ?? child.session.requestHeader()?.config.provider ?? child.options.provider) ===
        provider
    )
  if (!child || !ownsChild()) throw delegatedModeUnavailable(hostLocale(ctx))
  const parent = agents?.get(parentId as SessionId)
  const sameParentRoute = () =>
    !!(
      parent &&
      agents?.get(parent.id) === parent &&
      ctx.get('subagents', false)?.rootOf(parent) === tree?.root &&
      parent.session.requestHeader()?.config.provider === provider &&
      (parent.model.current()?.provider ?? provider) === provider
    )

  const selected = () => {
    const current = policy()
    if (!current) return undefined
    const own = confirmed(child)
    if (own) return own
    if (current.followParent && parent && sameParentRoute()) {
      const inherited = confirmed(parent)
      if (inherited) return inherited
    }
    return current.modeId === undefined ? undefined : { id: current.modeId, selection: undefined }
  }
  const choice = selected()
  if (!choice) return undefined
  return {
    id: choice.id,
    verify() {
      if (!ownsChild()) throw delegatedModeUnavailable(hostLocale(ctx))
      const latest = selected()
      if (latest?.id !== choice.id || latest.selection !== choice.selection)
        throw delegatedModeUnavailable(hostLocale(ctx))
    },
  }
}
