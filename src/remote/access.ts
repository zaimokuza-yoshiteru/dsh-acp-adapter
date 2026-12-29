/** Resource and principal checks shared by session, journal and settings endpoints. */
import type { RemoteAccessAction } from '@deepseek-ai/dsh-api-remote-access'
import type { ResolvedDeps } from './dependencies.ts'
import { acpRemoteFailure, badRequest } from './errors.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'

export class RemoteAccess {
  constructor(
    private readonly ctx: Context,
    private readonly ownedSessionReadGate: ResolvedDeps['ownedSessionReadGate'],
    private readonly deletion?: ResolvedDeps['sessionDeletion'],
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
    return this.callerCanReadSession(sessionId) && this.decideSessionAction(sessionId, principal, action)
  }

  // The child is not a target of the prepare RPC. Check its read and registration
  // actions explicitly instead of applying the caller's current RPC to it.
  forkRegistrationAllowed(sessionId: string, principal: Principal | undefined): boolean {
    if (this.deletion?.isDeleted(sessionId)) return false
    return (
      this.decideSessionAction(sessionId, principal, 'session/events') &&
      this.decideSessionAction(sessionId, principal, 'dshAcp/registerNativeFork')
    )
  }

  private decideSessionAction(
    sessionId: string,
    principal: Principal | undefined,
    action: RemoteAccessAction,
  ): boolean {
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
    if (this.ctx.invocation === undefined) return !this.deletion?.isDeleted(sessionId)
    const access = this.ctx.get('remoteAccess')
    return (
      access !== undefined &&
      'allows' in access &&
      typeof access.allows === 'function' &&
      access.allows({ kind: 'session', id: SessionId(sessionId) }) === true &&
      !this.deletion?.isDeleted(sessionId)
    )
  }

  requireReadable(sessionId: string): void {
    if (!this.callerCanReadSession(sessionId))
      throw acpRemoteFailure('user-rejected', 'ACP activity access is not authorized for this DSH session')
  }

  /** Recheck revocable access at delivery, including reads racing permanent deletion. */
  async deliver<T>(sessionId: string, page: Promise<T>): Promise<T> {
    const value = await page
    this.requireReadable(sessionId)
    return value
  }

  /** Validate identity and ownership before touching either sidecar source. */
  async requireOwnedSessionAccess(sessionId: string): Promise<void> {
    if (!(await this.hasOwnedSessionAccess(sessionId)))
      throw acpRemoteFailure('user-rejected', 'ACP activity access is not authorized for this DSH session')
  }

  async hasOwnedSessionAccess(sessionId: string): Promise<boolean> {
    validateSessionId(sessionId)
    const access = this.ownedSessionReadGate
    return access !== null && this.callerCanReadSession(sessionId) && (await access(sessionId))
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
