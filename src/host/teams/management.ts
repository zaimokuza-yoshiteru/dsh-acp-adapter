import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { SubagentDescendantListEntry } from '@deepseek-ai/dsh-subagent'
import type { AcpRemoteServiceDeps } from '../../remote/service.ts'
import { createMemberModels, type MemberModelDependencies } from './member-models.ts'
import { captureSubagentTree, observeDormantSubagentRoot, subagentPaths } from '../subagent/tree.ts'
import { LlmError } from '@deepseek-ai/dsh-llm'

/** ACP controls supplement the native tree without owning a separate Team roster. */
export function createTeamManagement(
  ctx: Context,
  owns: (provider: string) => boolean,
  readBindingProvider: (id: string) => Promise<string | undefined> = async () => undefined,
  modelDependencies?: MemberModelDependencies,
): NonNullable<AcpRemoteServiceDeps['teamManagement']> {
  const models = modelDependencies === undefined ? undefined : createMemberModels(ctx, modelDependencies)
  function readInteraction(id: string) {
    const root = ctx.get('agents', false)?.get(id as SessionId)
    const policy = ctx.get('acpDelegationPolicy', false)
    if (!root || !policy || captureSubagentTree(ctx, root)?.root !== root) return null
    const settings = policy.read(id)
    const provider =
      root.model.current()?.provider ?? root.session.requestHeader()?.config.provider ?? root.options.provider
    return {
      ...settings,
      availableBeforeMembers:
        settings.interaction !== null ||
        (provider !== undefined && owns(provider)) ||
        ctx.get('agentTeams', false)?.isEnabled(root) === true,
    }
  }
  const resolveLead = async (id: string) => {
    const agent = ctx.get('agents', false)?.get(id as SessionId)
    if (agent === undefined) return observeDormantSubagentRoot(ctx, id as SessionId)
    const tree = captureSubagentTree(ctx, agent)
    if (tree === undefined) throw new Error('ACP_TEAM_LEAD_UNAVAILABLE')
    return tree.root === agent ? tree : undefined
  }
  const localMember = (root: Agent | undefined, row: SubagentDescendantListEntry) => {
    if (row.kind !== 'child' || row.mode !== 'continuable') return undefined
    const child = ctx.get('agents', false)?.get(row.id)
    if (child !== undefined && (root === undefined || captureSubagentTree(ctx, child)?.root !== root)) return undefined
    return { row, child }
  }
  const liveProvider = (agent: Agent | undefined) =>
    agent?.model.current()?.provider ?? agent?.session.requestHeader()?.config.provider ?? agent?.options.provider
  const resolveMember = async (leadId: string, memberId: string) => {
    const tree = await resolveLead(leadId)
    if (tree === undefined) throw new Error('ACP_TEAM_MEMBER_REQUIRED')
    const rows = await tree.descendants()
    const pathFor = subagentPaths(ctx, leadId as SessionId, rows)
    if (pathFor(memberId as SessionId) === undefined) throw new Error('ACP_TEAM_MEMBER_REQUIRED')
    const row = rows.find((entry) => entry.id === memberId)
    const member = row === undefined ? undefined : localMember(tree.root, row)
    if (member === undefined) throw new Error('ACP_TEAM_MEMBER_REQUIRED')
    const provider = await readBindingProvider(memberId)
    const current = () => {
      const route = liveProvider(member.child)
      return (
        tree.current() &&
        ctx.get('agents', false)?.get(member.row.id) === member.child &&
        pathFor(member.row.id) !== undefined &&
        (route === undefined || route === provider)
      )
    }
    if (!current() || provider === undefined || !owns(provider)) throw new Error('ACP_TEAM_MEMBER_REQUIRED')
    return { member, provider, current }
  }
  const memberModels = async (lead: string, id: string) => {
    if (models === undefined) throw new Error('ACP_TEAM_MODELS_UNAVAILABLE')
    const owner = await resolveMember(lead, id)
    const catalog = await models.catalog(owner.provider)
    if (!owner.current()) throw new Error('ACP_TEAM_MEMBER_REQUIRED')
    const facts = await models.facts(id, owner.provider)
    if (!owner.current()) throw new Error('ACP_TEAM_MEMBER_REQUIRED')
    const choices =
      facts.unavailableReason === 'model-switch' &&
      facts.currentModel !== null &&
      !catalog.some((model) => model.id === facts.currentModel)
        ? [...catalog, { id: facts.currentModel, name: facts.currentModel }]
        : catalog
    return {
      owner,
      save: models.save,
      view: { ...facts, models: choices, writable: facts.writable && owner.member.child?.status !== 'running' },
    }
  }
  return {
    readInteraction,
    async setInteraction(id, interaction) {
      const policy = ctx.get('acpDelegationPolicy', false)
      if (!policy) throw new Error('ACP_TEAM_LEAD_UNAVAILABLE')
      await policy.write(id, interaction)
      const saved = readInteraction(id)
      if (!saved) throw new Error('ACP_TEAM_LEAD_UNAVAILABLE')
      return saved
    },
    async members(id, canRead, target) {
      const tree = await resolveLead(id)
      if (tree === undefined) return []
      const rows = await tree.descendants()
      const pathFor = subagentPaths(ctx, id as SessionId, rows)
      const owners: { id: SessionId; agent: Agent | undefined; provider: string }[] = []
      const result = []
      // Keep the complete DSH ancestry for access checks. Do not read unrelated Agents' model state.
      for (const row of rows) {
        if (target !== undefined && row.id !== target) continue
        const path = pathFor(row.id)
        if (path === undefined) continue
        const resourcePath = [id, ...path.map((entry) => entry.sessionId)]
        if (canRead !== undefined && !resourcePath.every(canRead)) continue
        const member = localMember(tree.root, row)
        if (member === undefined) continue
        const { child } = member
        const session = child?.session ?? ctx.get('sessions', false)?.get(row.id)
        const provider =
          liveProvider(child) ?? session?.requestHeader()?.config.provider ?? (await readBindingProvider(row.id))
        if (provider === undefined || !owns(provider)) continue
        const facts = await models?.facts(row.id, provider)
        if (!tree.current() || ctx.get('agents', false)?.get(row.id) !== child)
          throw new Error('ACP_TEAM_LEAD_UNAVAILABLE')
        owners.push({ id: row.id, agent: child, provider })
        result.push({
          resourcePath,
          profileId: provider.slice(4),
          sessionId: row.id,
          name: row.path ?? row.id,
          status: child?.status === 'running' ? ('running' as const) : ('inactive' as const),
          description: member.row.label ?? null,
          model: facts?.currentModel ?? session?.requestHeader()?.config.model ?? child?.options.model ?? null,
          pendingModel: facts?.pendingModel ?? null,
          modelWritable: facts?.writable === true && child?.status !== 'running',
          modelUnavailableReason: facts?.unavailableReason ?? null,
        })
      }
      // Reading a later member can yield long enough for an earlier member
      // to be replaced. Publish only if the whole roster still belongs here.
      if (!tree.current()) throw new Error('ACP_TEAM_LEAD_UNAVAILABLE')
      const agents = ctx.get('agents', false)
      for (const { id, agent, provider } of owners) {
        const route = liveProvider(agent)
        if (agents?.get(id) !== agent || (route !== undefined && route !== provider) || !pathFor(id))
          throw new Error('ACP_TEAM_LEAD_UNAVAILABLE')
      }
      return result
    },
    async models(lead, id) {
      return (await memberModels(lead, id)).view
    },
    async selectModel(lead, id, model, authorize) {
      // Keep the exact owner whose catalog made this choice writable.
      const { owner, save, view } = await memberModels(lead, id)
      if (!view.writable || !view.models.some((item) => item.id === model))
        throw new Error('ACP_TEAM_MODEL_READ_ONLY_OR_UNAVAILABLE')
      const assertIdle = () => {
        if (!owner.current()) throw new Error('ACP_TEAM_MEMBER_REQUIRED')
        if (owner.member.child?.status === 'running') throw new Error('ACP_TEAM_MEMBER_BUSY')
      }
      assertIdle()
      if (view.unavailableReason === 'model-switch' && model !== view.currentModel)
        throw LlmError.fromFailure({
          message:
            'This ACP member cannot change models after its first request. Keep its current model or create an independent session.',
          code: 'ACP_MODEL_SWITCH_UNAVAILABLE',
        })
      await save(id, owner.provider, model, () => {
        authorize?.()
        assertIdle()
      })
      return (await memberModels(lead, id)).view
    },
  }
}
