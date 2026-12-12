import { currentProjections } from './current-projections.ts'
import { selectSessionModel } from './session-model-selection.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-session-projection'
import { acpDeclaredModelRoute, acpModelConfigOption, isAcpAgentManagedModel } from '../../contract/model-selection.ts'
import type { AcpProfileAdapter } from './profile-adapter.ts'
import { localSubagentIdentity } from '../subagent/tree.ts'
import type {} from './session-facts.ts'

/** Keep the native picker usable for defaults and conversations saved before it listed only named models. */
export function installInheritedModelSelection(
  ctx: Context,
  adapterFor: (provider: string) => AcpProfileAdapter | undefined,
): void {
  ctx.inject(['agents', 'sessionProjections', 'acpSessionFacts'], async (child) => {
    const apply = async (agent: Agent, signal?: AbortSignal): Promise<void> => {
      const source = agent.model.current()
      if (!source || !isAcpAgentManagedModel(source.model)) return
      const { provider } = source
      const adapter = adapterFor(provider)
      const header = agent.session.requestHeader()?.config
      const existing = header?.provider === provider && isAcpAgentManagedModel(header.model)
      if (!adapter || (!existing && header !== undefined)) return
      if (!existing) {
        const pick = currentProjections(child.sessionProjections, agent.session, ['modelSelection'])?.modelSelection
        if (!pick) return
        if (pick.next !== null) {
          // The native manager records the launch selection immediately after the child's descriptor.
          // Its exact sequence preserves later explicit choices, including a switch back to the legacy id.
          const member = localSubagentIdentity(child, agent)
          if (
            !member ||
            agent.session.header.isSeeded ||
            child.acpSessionFacts.read(agent.session).lastModelSelectionSeq !== member.seq + 1
          )
            return
        }
      }
      const initialSeq = agent.session.seq
      const current = () =>
        !signal?.aborted &&
        child.agents.get(agent.id) === agent &&
        agent.status === 'idle' &&
        adapterFor(provider) === adapter &&
        agent.model.current()?.provider === provider &&
        agent.model.current()?.model === source.model &&
        agent.session.seq === initialSeq
      if (!current()) return
      const previous = existing
        ? await adapter.confirmedLegacyModel(agent.id, provider).catch(() => undefined)
        : undefined
      if ((existing && previous === undefined) || !current()) return
      const rows = await adapter.listModels(provider).catch(() => [])
      const result = adapter.probeSnapshot(provider)?.result
      if (result?.kind !== 'ok') return
      const advertised = acpModelConfigOption(result.configOptions)?.currentValue
      const target = existing ? previous : advertised === undefined ? undefined : acpDeclaredModelRoute(advertised)
      if (target && rows.some((row) => row.id === target) && current())
        selectSessionModel(agent, { provider, model: target })
    }
    child.on('agent/created', async ({ agent, signal }) => {
      await apply(agent, signal)
    })
    await Promise.all(child.agents.list().map((agent) => apply(agent)))
  })
}
