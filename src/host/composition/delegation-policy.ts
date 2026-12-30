import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import { appendPluginRecord } from '@deepseek-ai/dsh-session-store'
import { delegationInteractionRecord, type DelegationInteraction } from '../../contract/delegation.ts'
import { permissionCopy } from '../../domain/policy/permission-copy.ts'
import { captureSubagentTree, localSubagentIdentity } from '../subagent/tree.ts'
import { installBlockedSettlements } from '../subagent/blocked-settlement.ts'
import type { Config } from './config.ts'
import { hostLocale } from './host-locale.ts'
import { sessionFactsReader } from './session-facts.ts'

declare module '@deepseek-ai/cordis' {
  interface Context {
    acpDelegationPolicy: ReturnType<typeof installDelegationPolicy>
  }
}

export function installDelegationPolicy(ctx: Context, config: Config, ownsProvider: (provider: string) => boolean) {
  const activePrompts = new WeakMap<Agent, { receive: (reason: string) => void; asked: Map<string, string> }>()
  const facts = sessionFactsReader(ctx)
  const preference = (agent: Agent) => facts(agent.session).delegationInteraction ?? null
  const defaultInteraction = () => config.delegationInteraction?.get() ?? 'members'
  const rootForSettings = (id: string) => {
    const root = ctx.get('agents', false)?.get(id as SessionId)
    if (!root || root.session.header.origin === 'subagent' || captureSubagentTree(ctx, root)?.root !== root)
      throw new HarnessError('This team is no longer available.', 'ACP_TEAM_LEAD_UNAVAILABLE')
    return root
  }
  const unattended = (agent: Agent): boolean => {
    const tree = captureSubagentTree(ctx, agent)
    if (!tree) return false
    const override = preference(tree.root)
    const setting = override ?? defaultInteraction()
    if (setting === 'interactive') return false
    if (tree.root !== agent) return localSubagentIdentity(ctx, agent) !== undefined
    return setting === 'team' && (override === 'team' || ctx.get('agentTeams', false)?.isEnabled(agent) === true)
  }
  // Scope native Host answerers to managed ACP routes. An unattended Lead may
  // reach these through a real MCP tools/call even without an ACP permission request.
  const ownsUnattended = (agent: Agent | undefined) => {
    const provider = agent?.model.current()?.provider ?? agent?.session.requestHeader()?.config.provider
    return agent !== undefined && provider !== undefined && ownsProvider(provider) && unattended(agent)
  }
  // DSH may reject the request under 'never' without dispatching approval/request.
  // Trust only a committed pair in the same live prompt. Never relay reasons or arguments.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'approval/asked' && event.type !== 'approval/decided') return
    const agent = ctx.get('agents', false)?.get(session.id)
    if (!agent || agent.session !== session || !session.isOwnSeq(event.seq)) return
    const prompt = activePrompts.get(agent)
    if (!prompt) return
    if (event.type === 'approval/asked') {
      if (ownsUnattended(agent)) {
        const tool = event.data.toolName
        prompt.asked.set(event.data.id, /^[\w.-]{1,80}$/.test(tool) ? tool : '')
      }
      return
    }
    const tool = prompt.asked.get(event.data.id)
    prompt.asked.delete(event.data.id)
    if (tool === undefined || event.data.outcome !== 'rejected' || !ownsUnattended(agent)) return
    const copy = permissionCopy(hostLocale(ctx))
    prompt.receive(copy.delegatedRejection(tool || copy.acpTool))
  })
  ctx.on(
    'approval/request',
    async (req, next) => {
      if (!ownsUnattended(req.agent)) return next()
      return 'rejected'
    },
    { prepend: true },
  )
  ctx.on(
    'user-questions/request',
    async (req, next) => {
      if (req.agent && ownsUnattended(req.agent)) {
        const reason = permissionCopy(hostLocale(ctx)).unattendedQuestion
        activePrompts.get(req.agent)?.receive(reason)
        throw new HarnessError(reason, 'ACP_DELEGATED_INPUT_REQUIRED')
      }
      return next()
    },
    { prepend: true },
  )
  const policy = {
    unattended,
    recordBlockedReply: installBlockedSettlements(ctx),
    observeNativeBlocks(agent: Agent, receive: (reason: string) => void) {
      const prompt = { receive, asked: new Map<string, string>() }
      activePrompts.set(agent, prompt)
      return () => {
        if (activePrompts.get(agent) === prompt) activePrompts.delete(agent)
      }
    },
    async reportBlockedToLead(agent: Agent, text: string, signal: AbortSignal) {
      const tree = captureSubagentTree(ctx, agent)
      if (signal.aborted || !tree || tree.root === agent || !localSubagentIdentity(ctx, agent)) return
      // DSH omits closing text if a member already sent its last tool message to its parent.
      // Deliver only the Host-observed fact through the same verified native tree.
      await ctx.get('subagents', false)?.sendMessage(agent, tree.root.id, [{ type: 'text', text }], { signal })
    },
    modeFor(profileId: string) {
      const modeId = config.agents.get()[profileId]?.delegatedMode
      return { followParent: config.followParentMode?.get() === true, ...(modeId !== undefined && { modeId }) }
    },
    read(id: string) {
      return { interaction: preference(rootForSettings(id)), defaultInteraction: defaultInteraction() }
    },
    async write(id: string, interaction: DelegationInteraction | null) {
      const root = rootForSettings(id)
      if (preference(root) !== interaction)
        appendPluginRecord(root.session, delegationInteractionRecord, { interaction })
      if (
        !(await ctx.get('sessions', false)?.flush(root.session)) ||
        rootForSettings(id) !== root ||
        preference(root) !== interaction
      )
        throw new HarnessError('Could not confirm the saved team preference.', 'ACP_TEAM_SETTING_UNCONFIRMED')
      return policy.read(id)
    },
  }
  ctx.provide('acpDelegationPolicy', policy)
  return policy
}
