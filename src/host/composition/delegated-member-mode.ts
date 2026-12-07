import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SessionLike } from '../../domain/session/session-facts.ts'
import { captureSubagentTree, localSubagentIdentity } from '../subagent/tree.ts'
import type {} from './delegation-policy.ts'

interface ConfirmedMode {
  readonly id: string
  readonly selection: object
}

export function delegatedModeUnavailable() {
  return LlmError.fromFailure({
    code: 'ACP_CONFIG_UNSUPPORTED',
    message:
      'The delegated Agent mode could not be confirmed. Check the member mode and Agent profile before retrying.',
  })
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
  if (!child || !ownsChild()) throw delegatedModeUnavailable()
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
      if (!ownsChild()) throw delegatedModeUnavailable()
      const latest = selected()
      if (latest?.id !== choice.id || latest.selection !== choice.selection) throw delegatedModeUnavailable()
    },
  }
}
