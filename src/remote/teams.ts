/** Team membership, model and mode changes use the lead and member session grants. */
import type { AcpAgentSessionControlLike, ResolvedDeps } from './dependencies.ts'
import { type RemoteAccess, validateSessionId } from './access.ts'
import { acpRemoteFailure, badRequest, preserveAcpFailure } from './errors.ts'
import type { Context } from '@deepseek-ai/cordis'
import { principalOf } from '@deepseek-ai/dsh-typert-protocol'
import { ACP_CONFIG_IDENTIFIER_MAX } from '../contract/config-options.ts'
import { isAcpModelRouteWithinBounds } from '../contract/model-selection.ts'
import type {
  AcpApprovalChildView,
  AcpTeamMemberView,
  AcpTeamInteractionView,
  DelegationInteraction,
  AcpTeamMemberModelsView,
  AcpAgentSessionSnapshotView,
} from '../contract/remote.ts'
import { isDelegationInteraction } from '../contract/delegation.ts'

export class RemoteTeams {
  constructor(
    private readonly ctx: Context,
    private readonly resolved: Pick<ResolvedDeps, 'teamManagement' | 'approvalChildren'>,
    private readonly access: RemoteAccess,
    private readonly agentSessionControlFor: (sessionId: string) => Promise<AcpAgentSessionControlLike>,
  ) {}

  private memberRows(lead: string, target?: string) {
    if (typeof lead !== 'string' || lead.length === 0 || lead.length > 256) throw badRequest('Invalid lead session id')
    if (this.resolved.teamManagement === undefined) throw badRequest('ACP Teams is unavailable')
    return this.resolved.teamManagement.members(lead, (id) => this.access.callerCanReadSession(id), target)
  }

  private pathAllowed(lead: string, sessionId: string, path: readonly string[]) {
    return path[0] === lead && path.at(-1) === sessionId && path.every((id) => this.access.callerCanReadSession(id))
  }

  async teamMembers(lead: string): Promise<readonly AcpTeamMemberView[]> {
    return (await this.memberRows(lead))
      .filter((member) => this.pathAllowed(lead, member.sessionId, member.resourcePath))
      .map(({ resourcePath: _resourcePath, ...member }) => member)
  }

  // Keep the creation path private and recheck it across asynchronous ownership,
  // catalog and storage reads. The Gateway only knows the two endpoints.
  private async memberAccess(lead: string, sessionId: string) {
    const member = (await this.memberRows(lead, sessionId)).find((row) => row.sessionId === sessionId)
    if (!member) throw acpRemoteFailure('user-rejected', 'ACP member access is not authorized')
    const authorize = () => {
      if (!this.pathAllowed(lead, sessionId, member.resourcePath))
        throw acpRemoteFailure('user-rejected', 'ACP member access is not authorized')
    }
    authorize()
    await this.access.requireOwnedSessionAccess(sessionId)
    return { member, authorize }
  }

  async teamInteraction(lead: string): Promise<AcpTeamInteractionView | null> {
    validateSessionId(lead)
    return this.resolved.teamManagement?.readInteraction?.(lead) ?? null
  }

  async setTeamInteraction(lead: string, interaction: DelegationInteraction | null): Promise<AcpTeamInteractionView> {
    validateSessionId(lead)
    if (interaction !== null && !isDelegationInteraction(interaction)) throw badRequest('Invalid team interaction')
    const write = this.resolved.teamManagement?.setInteraction
    if (!write) throw badRequest('Team interaction settings are unavailable')
    if (!this.access.sessionActionAllowed(lead, principalOf(this.ctx.invocation), 'dshAcp/setTeamInteraction'))
      throw acpRemoteFailure('user-rejected', 'Changing team interaction requires write access to this session.')
    return await preserveAcpFailure(() => write(lead, interaction))
  }

  /** Authoritative eligible descendants; no approval is recreated or answered here. */

  async approvalChildren(parent: string): Promise<readonly AcpApprovalChildView[]> {
    if (typeof parent !== 'string' || parent.length === 0 || parent.length > 256)
      throw badRequest('Invalid parent session id')
    const read = this.resolved.approvalChildren
    if (read === undefined) throw badRequest('Child approval discovery is unavailable')
    return (await read(parent)).filter(
      (child) =>
        this.access.callerCanReadSession(parent) &&
        child.sessionId !== parent &&
        child.path.length > 0 &&
        child.path.every((entry) => this.access.callerCanReadSession(entry.sessionId)),
    )
  }

  async teamMemberModels(lead: string, sessionId: string): Promise<AcpTeamMemberModelsView> {
    const { authorize } = await this.memberAccess(lead, sessionId)
    authorize()
    const management = this.resolved.teamManagement
    if (!management?.models) throw badRequest('Member models are unavailable')
    const view = await preserveAcpFailure(() => management.models!(lead, sessionId))
    authorize()
    return view
  }

  async setTeamMemberModel(lead: string, sessionId: string, model: string): Promise<AcpTeamMemberModelsView> {
    const { authorize: checkPath } = await this.memberAccess(lead, sessionId)
    if (typeof model !== 'string' || !isAcpModelRouteWithinBounds(model)) throw badRequest('Invalid member model')
    const management = this.resolved.teamManagement
    if (!management?.selectModel) throw badRequest('Member models are unavailable')
    const principal = principalOf(this.ctx.invocation)
    const authorize = () => {
      checkPath()
      if (
        !this.access.sessionActionAllowed(lead, principal, 'dshAcp/setTeamMemberModel') ||
        !this.access.sessionActionAllowed(sessionId, principal, 'dshAcp/setTeamMemberModel') ||
        !this.access.sessionActionAllowed(sessionId, principal, 'subagents/selectModelByUser')
      )
        throw acpRemoteFailure(
          'user-rejected',
          'Selecting a member model requires access to the member and its native model action.',
        )
    }
    authorize()
    const view = await preserveAcpFailure(() => management.selectModel!(lead, sessionId, model, authorize))
    authorize()
    return view
  }

  async setTeamMemberMode(lead: string, sessionId: string, modeId: string): Promise<AcpAgentSessionSnapshotView> {
    const { member, authorize } = await this.memberAccess(lead, sessionId)
    authorize()
    if (member.profileId === null || member.status !== 'inactive') throw badRequest('The ACP member must be inactive')
    if (typeof modeId !== 'string' || !modeId || modeId.length > ACP_CONFIG_IDENTIFIER_MAX)
      throw badRequest('Invalid member mode')
    const adapter = await this.agentSessionControlFor(sessionId)
    authorize()
    if (!adapter.setTeamMemberMode) throw badRequest('Member modes are unavailable')
    const view = await preserveAcpFailure(() => adapter.setTeamMemberMode!(sessionId, modeId, authorize))
    authorize()
    return view
  }
}
