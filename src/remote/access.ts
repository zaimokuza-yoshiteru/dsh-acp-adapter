/** Resource and principal checks shared by session, journal and settings endpoints. */
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type { ResolvedDeps } from './dependencies.ts'
import { acpRemoteFailure, badRequest } from './errors.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'

export class RemoteAccess {
  constructor(
    private readonly ctx: Context,
    private readonly ownedSessionReadGate: ResolvedDeps['ownedSessionReadGate'],
  ) {}

  canManageSettings(principal: Principal | undefined): boolean {
    return (
      principal === undefined ||
      this.ctx.get('remoteAccess')?.decide({ principal, action: 'settings/mutate', resources: [{ kind: 'global' }] })
        .kind === 'allow'
    )
  }

  /** Global discovery carries only the sessions allowed for this actual Remote caller. */
  sessionActionAllowed(
    sessionId: string,
    principal: Principal | undefined,
    action:
      | 'session/prompt'
      | 'session/fork'
      | 'session/events'
      | 'session/selectModel'
      | 'dshAcp/setAgentSessionOption'
      | 'dshAcp/confirmUnsentModel'
      | 'dshAcp/retryModelSwitchInput'
      | 'dshAcp/retryOriginal'
      | 'dshAcp/setTeamMemberModel'
      | 'dshAcp/setTeamInteraction'
      | 'dshAcp/recentApprovalReviews'
      | 'subagents/selectModelByUser'
      | 'dshAcp/clearAgentPreselection',
  ): boolean {
    if (!this.callerCanReadSession(sessionId)) return false
    if (principal === undefined) return true
    const access = this.ctx.get('remoteAccess')
    return (
      access !== undefined &&
      'decide' in access &&
      typeof access.decide === 'function' &&
      access.decide({ principal, action, resources: [{ kind: 'session', id: SessionId(sessionId) }] }).kind === 'allow'
    )
  }

  callerCanReadSession(sessionId: string): boolean {
    // Direct in-process consumers have no Remote caller. Gateway compositions
    // always mount remoteAccess; an invoked method without it fails closed.
    if (this.ctx.invocation === undefined) return true
    const access = this.ctx.get('remoteAccess')
    return (
      access !== undefined &&
      'allows' in access &&
      typeof access.allows === 'function' &&
      access.allows({ kind: 'session', id: SessionId(sessionId) }) === true
    )
  }

  /** Validate identity and ownership before touching either sidecar source. */
  async requireOwnedSessionAccess(sessionId: string): Promise<void> {
    if (!(await this.hasOwnedSessionAccess(sessionId)))
      throw acpRemoteFailure('user-rejected', 'ACP activity access is not authorized for this DSH session')
  }

  async hasOwnedSessionAccess(sessionId: string): Promise<boolean> {
    validateSessionId(sessionId)
    const access = this.ownedSessionReadGate
    return access !== null && (await access(sessionId))
  }
}

export function validateSessionId(sessionId: string): void {
  if (
    typeof sessionId !== 'string' ||
    !/^[A-Za-z0-9._-]{1,256}$/.test(sessionId) ||
    sessionId === '.' ||
    sessionId === '..'
  )
    throw badRequest('ACP activity session id is invalid')
}
