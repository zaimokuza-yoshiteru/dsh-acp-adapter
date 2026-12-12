import { currentProjections } from '../composition/current-projections.ts'
import { selectSessionModel } from '../composition/session-model-selection.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent, ModelSelection } from '@deepseek-ai/dsh-agent'
import { hasPersistedModelSelection } from './persisted-model-selection.ts'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { acpAgentIdFromRoute } from '../../contract/agent-config.ts'
import { changesModelRoute } from '../../contract/model-transition.ts'
import type { AcpSidecar } from '../../persistence/sidecar.ts'
import { hostLocale } from '../composition/host-locale.ts'
import { readMemberIdentity } from '../subagent/tree.ts'

/** Match the native child manager's durability barrier and recheck ownership after reading the exact append. */
async function restoreMemberRoute(
  ctx: Context,
  agent: Agent,
  captured: Readonly<ModelSelection>,
  original: ModelSelection,
): Promise<boolean> {
  const sessions = ctx.get('sessions', false)
  if (!sessions || sessions.get(agent.id) !== agent.session || !isDeepStrictEqual(agent.model.current(), captured))
    return false
  const seq = Number(agent.session.seq)
  try {
    selectSessionModel(agent, original)
    if (!(await sessions.flush(agent.session))) return false
    return (
      (await hasPersistedModelSelection(ctx, agent, seq, original)) &&
      isDeepStrictEqual(agent.model.current(), original)
    )
  } catch {
    return false
  }
}

/** Other clients may have already saved an unusable child route. Refuse the claimed input before compaction. */
export function installMemberRouteGuard(
  ctx: Context,
  sidecar: Pick<AcpSidecar, 'readLatestBinding'>,
  owns: (provider: string) => boolean,
): void {
  ctx.on(
    'agent/pre-step',
    async ({ agent, modelSelection, signal }, next) => {
      const session = agent.session
      if (session.header.origin !== 'subagent') return next()
      const header = session.requestHeader()
      const provider = header?.config.provider
      if (!header || !provider || acpAgentIdFromRoute(provider) === undefined) return next()
      const changing = changesModelRoute(header.config, modelSelection)
      if (!changing && owns(provider)) return next()
      const member = readMemberIdentity(ctx, agent)
      if (!member)
        throw LlmError.fromFailure({
          code: 'ACP_MODEL_SWITCH_UNAVAILABLE',
          message: hostLocale(ctx)?.toLowerCase().startsWith('zh')
            ? '暂时无法确认成员身份，请稍后重试。此次输入尚未发送。'
            : 'Could not verify the member. Try again later. This input was not sent.',
        })
      if (member.identity?.mode !== 'continuable') return next()
      const facts = ctx.get('acpSessionFacts', false)?.read(session)
      if (facts?.soleRequestProvider == null) return next()
      signal.throwIfAborted()
      if (!facts.acpReplaySeen || facts.soleRequestProvider !== provider) {
        const stored = await sidecar.readLatestBinding(session.id)
        signal.throwIfAborted()
        if (stored?.status !== 'ok' || stored.binding.provider !== provider) return next()
      }
      const original = currentProjections(ctx.sessionProjections, session, ['modelSelection'])?.modelSelection?.lastUsed
      const restored =
        changing &&
        original &&
        !changesModelRoute(header.config, original) &&
        (await restoreMemberRoute(ctx, agent, modelSelection, original))
      signal.throwIfAborted()
      const zh = hostLocale(ctx)?.toLowerCase().startsWith('zh')
      const message = !owns(provider)
        ? zh
          ? '请先恢复此成员原先使用的 Agent。此次输入尚未发送。'
          : 'Restore this member’s original Agent before continuing. This input was not sent.'
        : restored
          ? zh
            ? '该成员无法切换模型。已恢复原模型，此次输入尚未发送。'
            : 'This member cannot switch models. Its original model was restored. This input was not sent.'
          : zh
            ? '该成员无法切换模型。请确认已选回原模型，再继续。此次输入尚未发送。'
            : 'This member cannot switch models. Check that its original model is selected before continuing. This input was not sent.'
      throw LlmError.fromFailure({ code: 'ACP_MODEL_SWITCH_UNAVAILABLE', message })
    },
    { prepend: true },
  )
}
