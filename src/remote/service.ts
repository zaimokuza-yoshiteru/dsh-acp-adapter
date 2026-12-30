/** Typed Remote entry points for the ACP client. */
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-settings'
import type { AcpReviewHistoryPage, AcpReviewHistoryResponse } from '../contract/review-history.ts'
import type {
  AcpRemoteServiceDeps,
  AcpAgentSessionControlLike,
  CanWriteSessionOption,
  AcpRecoveryAdapterLike,
  ResolvedDeps,
} from './dependencies.ts'
export type {
  AcpProbeCacheLike,
  AcpHealthRegistryLike,
  AcpRecoveryAdapterLike,
  AcpAgentSessionControlLike,
  AcpRemoteServiceDeps,
} from './dependencies.ts'
export type { AcpProbeSnapshotLike } from './provider-health.ts'
import type { CatalogMatch } from '../contract/catalog-command.ts'
import { catalogCommands } from '../domain/session/registry-versions.ts'
import { AgentHealth } from './health.ts'
import { renameAgent } from './rename-agent.ts'
import type { AcpAgentConfig } from '../contract/agent-config.ts'
import { SessionJournal } from './journal.ts'
import { RemoteTeams } from './teams.ts'
import { RemoteAccess, validateSessionId } from './access.ts'
import { modelConfirmationSchema } from '../domain/session/unsent-model-switch.ts'
import { acpRemoteError, acpRemoteFailure, badRequest, preserveAcpFailure } from './errors.ts'
import { resolveRemoteDependencies } from './dependencies.ts'
import type { AcpCreatedAgentSession } from '../contract/created-agent-session.ts'
import { AccountUsageService } from './account/service.ts'
import type { AcpHandoffCommand, AcpHandoffTarget, AcpHandoffView } from '../contract/handoff.ts'
import { customAccountProtocol, type AcpAccountUsageView } from '../contract/account-usage.ts'
import type { Context } from '@deepseek-ai/cordis'
import { Remote, RemoteError, TypertRemoteService, principalOf } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'
import { acpAgentIdFromRoute, acpRouteId, ACP_AGENT_ID_PATTERN, ACP_SETTINGS_NS } from '../contract/agent-config.ts'
import { AcpClientError } from '../protocol/v1/errors.ts'
import { AcpNativeForkError } from '../domain/session/native-fork-error.ts'
import { antigravityPreDispatchError } from '../runtime/session/session-runtime.ts'
import type {
  AcpApprovalChildView,
  AcpTeamMemberView,
  AcpTeamInteractionView,
  DelegationInteraction,
  AcpTeamMemberModelsView,
  AcpBackendState,
  AcpBoundSessionsView,
  AcpRecoveryView,
  AcpRecoveryFrame,
  AcpHealthView,
  AcpHealthRequest,
  AcpStorageView,
  AcpAuditTimelinePage,
  AcpAuditTimelineRequest,
  AcpActivityFilterView,
  AcpActivityPageView,
  AcpActivityWindowPageView,
  AcpActivityWindowRequest,
  AcpActivityWindowsRequest,
  AcpActivityWindowsView,
  AcpActivitySnapshotView,
  AcpActivityView,
  AcpActivityJournalFrame,
  AcpAgentSessionSnapshotView,
  AcpAgentSessionFrame,
  AcpSessionControlsTarget,
  AcpAgentSessionOptionWrite,
  AcpOwnedRoutesView,
  AcpProjectedSubagentsView,
} from '../contract/remote.ts'

export class AcpRemoteService extends TypertRemoteService {
  private readonly storage: AcpRemoteServiceDeps['storage']
  private readonly healthReader: AgentHealth
  private readonly recentReviews: AcpRemoteServiceDeps['recentApprovalReviews']

  private readonly createdSessions: AcpRemoteServiceDeps['createdSessions']
  private readonly accounts: AccountUsageService
  private readonly resolved: ResolvedDeps
  private readonly recoveryOperations = new Set<string>()

  constructor(ctx: Context, deps: AcpRemoteServiceDeps) {
    super(ctx, 'dshAcp')
    this.storage = deps.storage
    this.resolved = resolveRemoteDependencies(deps)
    this.createdSessions = deps.createdSessions
    this.accounts = new AccountUsageService(
      this.resolved.subprocess,
      () => deps.registry.agents(true),
      process.platform,
      deps.registry.registeredProviderGenerations,
    )
    ctx.effect(() => () => this.accounts.close())
    this.healthReader = new AgentHealth(this.resolved)
    this.recentReviews = deps.recentApprovalReviews
    ctx.effect(() => () => this.healthReader.close())
  }

  // Cordis scopes this.ctx to the active Gateway invocation; it must be read on the method receiver.
  private get access(): RemoteAccess {
    return new RemoteAccess(this.ctx, this.resolved.ownedSessionReadGate, this.resolved.sessionDeletion)
  }

  private get journal(): SessionJournal {
    return new SessionJournal(this.resolved, this.access)
  }

  private get teams(): RemoteTeams {
    return new RemoteTeams(this.ctx, this.resolved, this.access, (id) => this.agentSessionControlFor(id))
  }

  /** Create or reconcile an owner-initiated transfer without exposing unrestricted history. */
  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  async handoff(sessionId: string, command: AcpHandoffCommand): Promise<AcpHandoffView | null> {
    const principal = principalOf(this.ctx.invocation)
    const authorize = (id: string) => {
      if (
        !this.access.sessionActionAllowed(id, principal, 'session/prompt') ||
        !this.access.sessionActionAllowed(id, principal, 'session/events') ||
        !this.access.sessionActionAllowed(id, principal, 'session/selectModel') ||
        (principal !== undefined &&
          this.ctx.get('remoteAccess')?.decide({
            principal,
            action: 'session/create',
            resources: [{ kind: 'global' }],
          }).kind !== 'allow')
      )
        throw acpRemoteFailure(
          'user-rejected',
          'Session handoff requires permission to create and use both conversations.',
        )
    }
    validateSessionId(sessionId)
    authorize(sessionId)
    if (!this.resolved.handoff) throw acpRemoteFailure('config', 'Session handoff is unavailable.')
    return this.resolved.handoff(sessionId, command, authorize, principal)
  }

  /** Apply a model only to the independent blank session selected by the user. */
  @Remote({ resources: { session: (id) => SessionId(id) } })
  async selectBlankSessionModel(id: string, target: AcpHandoffTarget): Promise<void> {
    validateSessionId(id)
    const principal = principalOf(this.ctx.invocation)
    const authorize = () => {
      if (!this.access.sessionActionAllowed(id, principal, 'session/selectModel'))
        throw acpRemoteFailure('user-rejected', 'Selecting the destination model requires access to the session.')
    }
    authorize()
    if (!this.resolved.selectBlankSessionModel)
      throw acpRemoteFailure('config', 'Session model selection is unavailable.')
    await this.resolved.selectBlankSessionModel(id, target, authorize)
  }

  /** Restore a provisional choice after a rejected model switch or a handoff. */
  @Remote({ resources: { session: (id) => SessionId(id) } })
  async restoreHandoffSource(id: string, source: AcpHandoffTarget, target: AcpHandoffTarget): Promise<void> {
    validateSessionId(id)
    const principal = principalOf(this.ctx.invocation)
    const authorize = () => {
      if (
        !this.access.sessionActionAllowed(id, principal, 'session/selectModel') ||
        (principal !== undefined &&
          this.ctx
            .get('remoteAccess')
            ?.decide({ principal, action: 'settings/mutate', resources: [{ kind: 'global' }] }).kind !== 'allow')
      )
        throw acpRemoteFailure('user-rejected', 'Restoring this selection requires access to the model preference.')
    }
    authorize()
    if (!this.resolved.restoreHandoffSource) throw acpRemoteFailure('config', 'Session restoration is unavailable.')
    await this.resolved.restoreHandoffSource(id, source, target, authorize)
  }

  /** Move one profile and its saved environment without returning its values. */
  @Remote
  async renameAgent(
    sourceId: string,
    targetId: string,
    expectedRevision: number,
    profile: AcpAgentConfig,
    remove: readonly string[],
  ): Promise<void> {
    const principal = principalOf(this.ctx.invocation)
    const authorize = () => {
      if (
        !this.access.canManageSettings(principal) ||
        (principal !== undefined &&
          this.ctx.get('remoteAccess')?.decide({
            principal,
            action: 'dshAcp/renameAgent',
            resources: [{ kind: 'global' }],
          }).kind !== 'allow')
      )
        throw acpRemoteFailure('user-rejected', 'Host settings access is required to rename an Agent')
    }
    await renameAgent(this.ctx, authorize, sourceId, targetId, expectedRevision, profile, remove)
  }

  /** Report local storage totals only to a Host settings manager. */
  @Remote
  async storageUsage(): Promise<AcpStorageView> {
    return this.storageForManager().status()
  }

  /** Schedule or cancel a single offline compaction; the caller cannot select paths or tables. */
  @Remote
  async scheduleStorageCompaction(enabled: boolean): Promise<AcpStorageView> {
    return this.storageForManager().schedule(enabled)
  }

  private storageForManager() {
    if (!this.access.canManageSettings(principalOf(this.ctx.invocation)))
      throw acpRemoteFailure('user-rejected', 'Host settings access is required to manage storage')
    if (!this.storage) throw acpRemoteFailure('config', 'ACP storage maintenance is unavailable')
    return this.storage
  }

  /** Resolve known launchers without running them or disclosing filesystem paths. */
  @Remote
  async scanLocalAgents(): Promise<CatalogMatch[]> {
    const principal = principalOf(this.ctx.invocation)
    const authorize = () => {
      if (
        !this.access.canManageSettings(principal) ||
        (principal !== undefined &&
          this.ctx.get('remoteAccess')?.decide({
            principal,
            action: 'dshAcp/scanLocalAgents',
            resources: [{ kind: 'global' }],
          }).kind !== 'allow')
      )
        throw acpRemoteFailure('user-rejected', 'Host settings access is required to scan local Agents')
    }
    authorize()
    const { subprocess } = this.resolved
    const unavailable = () => acpRemoteFailure('config', 'Executable lookup unavailable')
    if (!subprocess.ok) throw unavailable()
    const controller = new AbortController()
    const { signal } = controller
    // SSH shares its ordinary RPC capacity with other operations and can have a single slot.
    const batchSize = subprocess.seam.localExecution ? 4 : 1
    const lookup = async ({ id, commands }: (typeof catalogCommands)[number]): Promise<CatalogMatch | undefined> => {
      for (const command of commands) {
        if (signal.aborted) throw unavailable()
        authorize()
        try {
          await subprocess.seam.resolveExecutable(command, {}, signal)
          return { id, command }
        } catch (error) {
          // A disconnected executor cannot tell us that a program is missing.
          if (error && typeof error === 'object' && 'code' in error && error.code === 'SUBPROCESS_EXECUTABLE_NOT_FOUND')
            continue
          controller.abort()
          throw unavailable()
        }
      }
      return undefined
    }
    // One budget covers all commands and aliases. Bound our own wait even when
    // the provider is stuck on an inaccessible PATH entry and ignores the signal.
    const deadline = Promise.withResolvers<never>()
    const timer = setTimeout(() => {
      controller.abort()
      deadline.reject(unavailable())
    }, 10_000)
    try {
      const found: CatalogMatch[] = []
      for (let offset = 0; offset < catalogCommands.length; offset += batchSize) {
        const batch = catalogCommands.slice(offset, offset + batchSize)
        const matches = await Promise.race([Promise.all(batch.map(lookup)), deadline.promise])
        for (const match of matches) if (match) found.push(match)
      }
      authorize()
      return found
    } finally {
      clearTimeout(timer)
      controller.abort()
    }
  }

  /** Global account metadata is visible only to a caller who can manage Host settings. */
  @Remote
  async accountUsage(
    agentId: string,
    refresh?: boolean,
    peek?: boolean,
    automatic?: boolean,
    expected?: number,
  ): Promise<AcpAccountUsageView> {
    const principal = principalOf(this.ctx.invocation)
    const requireSettingsAccess = () => {
      if (
        !this.access.canManageSettings(principal) ||
        (principal !== undefined &&
          this.ctx.get('remoteAccess')?.decide({
            principal,
            action: 'dshAcp/accountUsage',
            resources: [{ kind: 'global' }],
          }).kind !== 'allow')
      )
        throw acpRemoteFailure('user-rejected', 'Host settings access is required to view account usage')
    }
    requireSettingsAccess()
    if (!ACP_AGENT_ID_PATTERN.test(agentId)) throw badRequest('Invalid ACP Agent ID')
    const profile = this.resolved.registry.agents().get(agentId)
    if (expected !== undefined || (profile && customAccountProtocol(agentId, profile))) {
      const forms = this.ctx.get('settings')?.describe({ redactSecrets: true })
      if (!forms?.some(({ ns, revision }) => ns === ACP_SETTINGS_NS && revision === expected))
        throw badRequest('Account configuration changed')
    }
    // Peeks remain side-effect free even if a caller supplies another flag.
    const result = peek
      ? await this.accounts.read(agentId, false, true)
      : await this.accounts.read(
          agentId,
          !automatic && refresh === true,
          false,
          automatic === true,
          requireSettingsAccess,
        )
    requireSettingsAccess()
    return result
  }

  /** Recheck the original Agent and its named model without enqueueing the input. */
  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  async confirmUnsentModel(sessionId: string, failureSeq: number, signal: AbortSignal): Promise<void> {
    await this.handleUnsentInput(sessionId, failureSeq, signal, true)
  }

  /** Resend one previously admitted message to its original ACP session. */
  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  async retryModelSwitchInput(
    sessionId: string,
    // Typert uses the parameter name as the wire key, including for legacy numeric requests.
    failureSeq: number | { failureSeq: number; provider: string; model: string },
    signal: AbortSignal,
  ): Promise<void> {
    if (typeof failureSeq === 'number') return this.handleUnsentInput(sessionId, failureSeq, signal, false)
    const route = modelConfirmationSchema.safeParse(failureSeq)
    if (!route.success) throw badRequest('Invalid resend destination')
    await this.handleUnsentInput(sessionId, failureSeq.failureSeq, signal, false, route.data)
  }

  private async handleUnsentInput(
    sessionId: string,
    failureSeq: number,
    signal: AbortSignal,
    only: boolean,
    expected?: { provider: string; model: string },
  ) {
    if (!Number.isSafeInteger(failureSeq) || failureSeq < 0) throw badRequest('Invalid unsent input')
    const principal = principalOf(this.ctx.invocation)
    const canSelect = () =>
      this.access.sessionActionAllowed(sessionId, principal, 'session/selectModel') &&
      this.access.sessionActionAllowed(sessionId, principal, 'dshAcp/setAgentSessionOption')
    const allowed = () =>
      canSelect() &&
      this.access.sessionActionAllowed(sessionId, principal, 'dshAcp/confirmUnsentModel') &&
      this.access.sessionActionAllowed(sessionId, principal, 'dshAcp/retryOriginal')
    const authorized = () =>
      this.access.sessionActionAllowed(sessionId, principal, 'session/prompt') &&
      this.access.sessionActionAllowed(sessionId, principal, 'dshAcp/retryModelSwitchInput') &&
      (!only || allowed())
    if (!authorized()) throw acpRemoteFailure('user-rejected', 'The unsent message is not accessible for this session')
    await this.access.requireOwnedSessionAccess(sessionId)
    if (this.resolved.retryModelSwitchInput === undefined)
      throw acpRemoteFailure('config', 'ACP input retry is unavailable')
    await this.resolved.retryModelSwitchInput(sessionId, failureSeq, principal, authorized, signal, canSelect, {
      only,
      allowed,
      ...(expected && { expected }),
    })
  }

  private requireForkAccess(check: () => boolean, message: string) {
    try {
      if (check()) return
    } catch {
      // ACL and scope providers can fail with private diagnostics. Fail closed.
    }
    throw acpRemoteFailure('user-rejected', message)
  }

  /** Identify this Host's fork journal owner without exposing paths or granting access. */
  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  nativeForkScope(sessionId: string): string {
    this.requireForkAccess(
      () => this.access.callerCanReadSession(sessionId),
      'ACP fork source access is not authorized',
    )
    try {
      if (this.resolved.nativeForkScope === undefined) throw new Error('ACP native fork scope is unavailable')
      return this.resolved.nativeForkScope()
    } catch {
      throw new RemoteError(
        'dsh-acp/native-fork-scope-unavailable',
        'ACP fork recovery storage is unavailable; no fork was started',
        { sessionId },
      )
    }
  }

  /** A proven refusal for a new reply-footer fork, scoped to this journal and caller. */
  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  async nativeForkUnsupported(
    sessionId: string,
    atSeq: number,
    scope: string,
  ): Promise<boolean | 'historical-position' | 'needs-prepare' | 'unavailable'> {
    if (!Number.isSafeInteger(atSeq) || atSeq < 0) throw badRequest('Invalid fork boundary')
    const principal = principalOf(this.ctx.invocation)
    const authorize = () => {
      this.requireForkAccess(
        () => this.access.sessionActionAllowed(sessionId, principal, 'session/fork'),
        'Forking this session is not authorized',
      )
      if (scope !== this.nativeForkScope(sessionId))
        throw new RemoteError('dsh-acp/native-fork-scope-unavailable', 'The fork journal owner changed', { sessionId })
    }
    authorize()
    return this.checkedFork(
      authorize,
      async () => (await this.resolved.nativeForkUnsupported?.(sessionId, atSeq)) ?? 'unavailable',
    )
  }

  // Recheck authority on both exits. Never forward a dependency's RemoteError or its details.
  private async checkedFork<T>(
    authorize: () => void,
    work: () => Promise<T>,
    registration?: { sessionId: string; sourceSessionId: string; atSeq: number },
  ): Promise<T> {
    let result: T
    try {
      result = await work()
    } catch (error) {
      authorize()
      if (registration && error instanceof AcpNativeForkError)
        throw new RemoteError('dsh-acp/native-fork-rejected', 'ACP native fork registration was rejected.', {
          ...registration,
          reason: error.reason,
        })
      switch (antigravityPreDispatchError(error).code) {
        case 'ACP_FORK_AUTH_REQUIRED':
          throw acpRemoteFailure('auth-required', 'The ACP Agent requires authentication.')
        case 'ACP_FORK_ACCESS_DENIED':
          throw acpRemoteFailure('user-rejected', 'ACP fork access is not authorized.')
        default:
          throw new RemoteError('gateway/internal', 'The ACP fork operation is unavailable.', {})
      }
    }
    authorize()
    return result
  }

  private forkAuthority(sessionId: string, scope: string, child: string | undefined, mode: 'prepare' | 'handle') {
    const principal = principalOf(this.ctx.invocation)
    // Only the Host can promote a recovery read to a historical grant. The
    // stronger check then applies to every exit, including failed preparation.
    let historical = mode === 'handle'
    const authorize = () => {
      this.requireForkAccess(
        () =>
          !!scope &&
          this.access.sessionActionAllowed(sessionId, principal, 'session/fork') &&
          (!child ||
            (this.access.forkRegistrationAllowed(sessionId, principal) &&
              this.access.forkRegistrationAllowed(child, principal) &&
              (!historical || this.access.sessionActionAllowed(child, principal, 'session/fork')))) &&
          this.resolved.nativeForkScope?.() === scope,
        'Native fork authorization changed',
      )
    }
    authorize()
    const requireHistorical = () => {
      historical = true
      authorize()
    }
    return { principal, scope, authorize, requireHistorical }
  }

  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  async prepareNativeFork(
    sessionId: string,
    atSeq: number,
    scope: string,
    operationId: string,
    child?: string,
  ): Promise<
    'ready' | 'ordinary' | 'registered' | 'bound' | 'unavailable' | 'historical-position' | 'fork-unsupported'
  > {
    if (
      !Number.isSafeInteger(atSeq) ||
      atSeq < 0 ||
      !this.resolved.prepareNativeFork ||
      !/^([a-f0-9]{8}-)([a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(operationId) ||
      (child !== undefined && (!child || child === sessionId))
    )
      throw badRequest('Invalid fork preparation')
    const authority = this.forkAuthority(sessionId, scope, child, 'prepare')
    const prepare = this.resolved.prepareNativeFork
    const status = await this.checkedFork(authority.authorize, () =>
      prepare(sessionId, atSeq, authority, operationId, child),
    )
    switch (status) {
      case 'ready':
        authority.requireHistorical()
        return status
      case 'ordinary':
      case 'registered':
      case 'bound':
      case 'historical-position':
      case 'fork-unsupported':
        return status
      case 'auth-required':
        throw acpRemoteFailure('auth-required', 'The ACP Agent requires authentication.')
      case 'access-denied':
        throw acpRemoteFailure('user-rejected', 'ACP fork access is not authorized.')
      default:
        return 'unavailable'
    }
  }

  /** Preserve native ordinary-fork provenance without introducing a parent relationship. */
  @Remote({
    resources: { session: (sessionId, sourceSessionId) => [SessionId(sessionId), SessionId(sourceSessionId)] },
  })
  async registerNativeFork(
    sessionId: string,
    sourceSessionId: string,
    atSeq: number,
    handle?: string,
    scope?: string,
  ): Promise<void> {
    if (!Number.isSafeInteger(atSeq) || atSeq < 0 || sessionId === sourceSessionId)
      throw badRequest('Invalid ACP native fork source or cut')
    const principal = principalOf(this.ctx.invocation)
    const authority =
      handle === undefined ? undefined : this.forkAuthority(sourceSessionId, scope ?? '', sessionId, 'handle')
    const authorize = () => {
      if (authority) return authority.authorize()
      this.requireForkAccess(
        () =>
          this.access.sessionActionAllowed(sourceSessionId, principal, 'session/fork') &&
          this.access.callerCanReadSession(sessionId) &&
          this.access.forkRegistrationAllowed(sourceSessionId, principal) &&
          this.access.forkRegistrationAllowed(sessionId, principal),
        'ACP fork access is not authorized for both sessions',
      )
    }
    authorize()
    return this.checkedFork(
      authorize,
      async () => {
        if (this.resolved.nativeFork === undefined)
          throw new AcpNativeForkError('unavailable', 'ACP native fork registration is unavailable')
        if (authority) await this.resolved.nativeFork(sessionId, sourceSessionId, atSeq, handle, authority)
        else await this.resolved.nativeFork(sessionId, sourceSessionId, atSeq, undefined, undefined, authorize)
      },
      { sessionId, sourceSessionId, atSeq },
    )
  }

  /** Read a bounded sidecar page. Raw payloads never cross the Remote boundary. */
  @Remote
  async auditTimeline(sessionId: string, request?: AcpAuditTimelineRequest): Promise<AcpAuditTimelinePage> {
    return this.access.deliver(sessionId, this.journal.auditTimeline(sessionId, request))
  }

  /** Opening snapshot for the activity panel. Authorization is deliberately
   * separate from the sidecar query: a caller cannot turn an arbitrary string
   * into access to another DSH session's Agent trace. */
  @Remote
  async activitySnapshot(
    sessionId: string,
    request?: { readonly limit?: number; readonly filter?: AcpActivityFilterView },
  ): Promise<AcpActivitySnapshotView> {
    return this.journal.activitySnapshot(sessionId, request)
  }

  /** Fetch only the current rows belonging to a conversation window already loaded by DSH. */
  @Remote
  async activityCurrentPage(
    sessionId: string,
    request: AcpActivityWindowRequest,
    signal?: AbortSignal,
  ): Promise<AcpActivityWindowPageView> {
    return this.journal.activityCurrentPage(sessionId, request, signal)
  }

  /** Share one opening watermark and one gateway request across visible turns of the same owner. */
  @Remote
  async activityCurrentWindows(
    sessionId: string,
    request: AcpActivityWindowsRequest,
    signal?: AbortSignal,
  ): Promise<AcpActivityWindowsView> {
    return this.journal.activityCurrentWindows(sessionId, request, signal)
  }

  /** Exact immutable revision; use the same ownership gate as journal reads. */
  @Remote
  async activityDetail(
    sessionId: string,
    request: { readonly activityId: string; readonly revisionSeq: number; readonly ownerDshSessionId: string },
    signal?: AbortSignal,
  ): Promise<AcpActivityView> {
    return this.journal.activityDetail(sessionId, request, signal)
  }

  /** Revision-cursor page used for reconnect/gap repair. The page contains
   * every committed revision, while the snapshot contains only current rows. */
  @Remote
  async activityPage(
    sessionId: string,
    request?: {
      readonly afterRevision?: number
      readonly recent?: boolean
      readonly limit?: number
      readonly filter?: AcpActivityFilterView
      readonly snapshotHead?: number
      readonly captureSnapshot?: boolean
    },
    signal?: AbortSignal,
  ): Promise<AcpActivityPageView> {
    return this.journal.activityPage(sessionId, request, signal)
  }

  /**
   * Snapshot-first live journal. The subscription is attached before the
   * opening read, so a revision committed during the opening window is either
   * present in the opening snapshot or remains queued for delivery. The
   * opening cursor is the unfiltered session head; clients filter activities
   * locally while retaining a contiguous reconnect cursor.
   */
  @Remote({ mode: 'stream' })
  async *activityFollow(
    sessionId: string,
    request:
      { readonly limit?: number; readonly filter?: AcpActivityFilterView; readonly liveOnly?: boolean } | undefined,
    signal: AbortSignal,
  ): AsyncIterable<AcpActivityJournalFrame> {
    yield* this.journal.activityFollow(sessionId, request, signal)
  }

  @Remote({ resources: { session: (lead) => SessionId(lead) } })
  async teamMembers(lead: string): Promise<readonly AcpTeamMemberView[]> {
    return this.teams.teamMembers(lead)
  }

  @Remote({ resources: { session: (lead) => SessionId(lead) } })
  async teamInteraction(lead: string): Promise<AcpTeamInteractionView | null> {
    return this.teams.teamInteraction(lead)
  }

  @Remote({ resources: { session: (lead) => SessionId(lead) } })
  async setTeamInteraction(lead: string, interaction: DelegationInteraction | null): Promise<AcpTeamInteractionView> {
    return this.teams.setTeamInteraction(lead, interaction)
  }

  /** Authoritative eligible descendants; no approval is recreated or answered here. */
  @Remote({ resources: { session: (parent) => SessionId(parent) } })
  async approvalChildren(parent: string): Promise<readonly AcpApprovalChildView[]> {
    return this.teams.approvalChildren(parent)
  }

  @Remote({ resources: { session: (lead, sessionId) => [SessionId(lead), SessionId(sessionId)] } })
  async teamMemberModels(lead: string, sessionId: string): Promise<AcpTeamMemberModelsView> {
    return this.teams.teamMemberModels(lead, sessionId)
  }

  @Remote({ resources: { session: (lead, sessionId) => [SessionId(lead), SessionId(sessionId)] } })
  async setTeamMemberModel(lead: string, sessionId: string, model: string): Promise<AcpTeamMemberModelsView> {
    return this.teams.setTeamMemberModel(lead, sessionId, model)
  }

  @Remote({ resources: { session: (lead, sessionId) => [SessionId(lead), SessionId(sessionId)] } })
  async setTeamMemberMode(lead: string, sessionId: string, modeId: string): Promise<AcpAgentSessionSnapshotView> {
    return this.teams.setTeamMemberMode(lead, sessionId, modeId)
  }

  /** Live registrations for route admission and stored binding routes for historical session lookup. */
  @Remote('ownedProviderRoutes')
  async ownedProviderRoutes(): Promise<AcpOwnedRoutesView> {
    const history = await this.resolved.bindingFacts?.listBoundProviders?.()
    const generations = this.resolved.registry.registeredProviderGenerations?.()
    const reinstalled = this.resolved.registry.reinstalledProviders?.()
    return {
      providers: [...(this.resolved.registry.registeredProviders?.() ?? [])].sort(),
      ...(reinstalled?.length && { reinstalledProviders: [...reinstalled].sort() }),
      ...(generations === undefined ? {} : { generations }),
      ...(this.resolved.registry.switchableProviders
        ? { switchableProviders: this.resolved.registry.switchableProviders() }
        : {}),
      historicalProviders: [...new Set(history?.filter((id) => acpAgentIdFromRoute(id) !== undefined))].sort(),
    }
  }

  @Remote('projectedSubagentIds')
  async projectedSubagentIds(): Promise<AcpProjectedSubagentsView> {
    const sessionIds = this.resolved.projectedSubagentIds === null ? [] : await this.resolved.projectedSubagentIds()
    return { sessionIds: sessionIds.filter((id) => this.access.callerCanReadSession(id)) }
  }

  /**
   * 全部 provider 的健康行（executable/version/probe 快照收窄透传 + 五态
   * `state`）+ 沙箱/指标/活体会话连续性事实。`request.recheck === true` 时重探：
   * `agentId` 在场只检查并返回该 provider，缺席检查并返回全部。这样卡片操作
   * 不会为无关 Agent 运行 executable/version/protocol probe；缺省只读缓存视图
   * （面板打开不 spawn probe）。
   */
  @Remote
  async health(request?: AcpHealthRequest): Promise<AcpHealthView> {
    return this.healthReader.health(this.access, principalOf(this.ctx.invocation), request)
  }

  /** Additive Agent-owned controls/context surface. It intentionally does not
   * reuse the legacy live Agent/options service, model picker, or DSH usage. */
  @Remote
  async agentSessionSnapshot(sessionId: string): Promise<AcpAgentSessionSnapshotView> {
    await this.access.requireOwnedSessionAccess(sessionId)
    const adapter = await this.agentSessionControlFor(sessionId)
    return this.access.deliver(
      sessionId,
      preserveAcpFailure(() => adapter.agentSessionSnapshot(sessionId)),
    )
  }

  /** Subscribe before reading: creation or a config notification cannot fall into the opening gap. */
  @Remote({
    mode: 'stream',
    resources: { session: (target) => SessionId(typeof target === 'string' ? target : target.sessionId) },
  })
  async *agentSessionFollow(
    target: string | AcpSessionControlsTarget,
    signal: AbortSignal,
  ): AsyncIterable<AcpAgentSessionFrame> {
    const sessionId = typeof target === 'string' ? target : target.sessionId
    const changes = this.resolved.agentSessionChanges
    const facts = this.resolved.backendFacts
    const resolver = this.resolved.agentSessionControl
    if (changes === null || facts === null || resolver === null)
      throw acpRemoteFailure('config', 'ACP Agent session stream is unavailable')
    // Unlike the durable sidecar gate used by ACP-only controls, the stream
    // permits a live session before its first ACP binding so the client can
    // wait for the initial binding and receive a null baseline.
    if (
      sessionId.length === 0 ||
      sessionId.length > 256 ||
      !this.access.callerCanReadSession(sessionId) ||
      !(await changes.canRead(sessionId))
    ) {
      throw acpRemoteFailure('user-rejected', 'ACP Agent session access is not authorized')
    }
    using observer = this.resolved.sessionDeletion?.observe(sessionId)
    if (observer) signal = AbortSignal.any([signal, observer.signal])
    let dirty = true
    let wake: (() => void) | undefined
    const notify = (): void => {
      dirty = true
      wake?.()
    }
    const unsubscribe = changes.subscribe(sessionId, notify)
    const unsubscribeDiscovery =
      typeof target === 'string' ? undefined : resolver(target.provider)?.subscribeDiscoveryChanges?.(notify)
    signal.addEventListener('abort', notify, { once: true })
    let previous: string | undefined
    try {
      while (!signal.aborted) {
        if (!dirty)
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        wake = undefined
        if (signal.aborted) break
        dirty = false
        const bound = await facts.readBindingProvider(sessionId)
        // A pane can change its selected provider while the old binding still exists.
        const matches = typeof target === 'string' || !bound || target.provider === bound
        const provider = matches ? bound : undefined
        const adapter = provider === undefined ? undefined : resolver(provider)
        if (provider !== undefined && adapter === undefined)
          throw acpRemoteFailure('config', 'The ACP Agent profile is unavailable')
        const preview =
          typeof target !== 'string' && matches ? resolver(target.provider)?.firstTurnControls?.(sessionId) : undefined
        const snapshot =
          preview ??
          (adapter === undefined ? null : await preserveAcpFailure(() => adapter.agentSessionSnapshot(sessionId)))
        if (signal.aborted) break
        if (!this.access.callerCanReadSession(sessionId)) break
        const key = JSON.stringify(snapshot)
        if (key === previous) continue
        // A reconnected composer can release its pending send from this frame even
        // if the write RPC never returned. It needs the same checkpoint as the writer.
        if (snapshot?.preselection && snapshot.preselectionRevision) {
          await this.flushFirstTurnSelection(sessionId)
        }
        if (signal.aborted) break
        if (!(await changes.canRead(sessionId)) || !this.access.callerCanReadSession(sessionId))
          throw acpRemoteFailure('user-rejected', 'ACP Agent session access is not authorized')
        if (signal.aborted) break
        // A disconnect, directory withdrawal or binding switch during the read supersedes this frame.
        if (dirty && snapshot?.nativeCommands) continue
        yield { type: previous === undefined ? 'opened' : 'changed', snapshot }
        previous = key
      }
    } finally {
      unsubscribe()
      unsubscribeDiscovery?.()
      signal.removeEventListener('abort', notify)
    }
  }

  @Remote({ resources: { session: (target) => SessionId(typeof target === 'string' ? target : target.sessionId) } })
  async setAgentSessionOption(
    target: string | AcpSessionControlsTarget,
    request: AcpAgentSessionOptionWrite,
    signal?: AbortSignal,
  ): Promise<AcpAgentSessionSnapshotView> {
    if (typeof target !== 'string') {
      return await this.writeFirstTurnSelection(target, request, signal)
    }
    const sessionId = target
    const principal = principalOf(this.ctx.invocation)
    const currentSession = () => this.ctx.get('sessions', false)?.get(SessionId(sessionId))
    const owner = currentSession()
    const canWrite: CanWriteSessionOption = (kind) =>
      currentSession() === owner &&
      this.access.sessionActionAllowed(sessionId, principal, 'dshAcp/setAgentSessionOption') &&
      (kind === 'option' || this.access.sessionActionAllowed(sessionId, principal, 'session/selectModel'))
    await this.access.requireOwnedSessionAccess(sessionId)
    const adapter = await this.agentSessionControlFor(sessionId)
    if (!canWrite('option')) throw acpRemoteFailure('user-rejected', 'The session setting cannot be changed')
    return this.access.deliver(
      sessionId,
      preserveAcpFailure(() => adapter.setAgentSessionOption(sessionId, request, canWrite, signal)),
    )
  }

  @Remote({ resources: { session: (target) => SessionId(target.sessionId) } })
  async clearAgentPreselection(target: AcpSessionControlsTarget, signal?: AbortSignal): Promise<void> {
    await this.writeFirstTurnSelection(target, null, signal)
  }

  private writeFirstTurnSelection(
    target: AcpSessionControlsTarget,
    choice: AcpAgentSessionOptionWrite | null,
    signal?: AbortSignal,
  ): Promise<AcpAgentSessionSnapshotView> {
    const principal = principalOf(this.ctx.invocation)
    const authorized = () =>
      !signal?.aborted &&
      this.access.sessionActionAllowed(target.sessionId, principal, 'dshAcp/setAgentSessionOption') &&
      (choice !== null ||
        this.access.sessionActionAllowed(target.sessionId, principal, 'dshAcp/clearAgentPreselection'))
    if (!authorized()) throw acpRemoteFailure('user-rejected', 'The session setting cannot be changed')
    const adapter = this.resolved.agentSessionControl?.(target.provider)
    if (!adapter?.setFirstTurnOption) throw acpRemoteFailure('resume-conflict', 'Agent settings are unavailable')
    return preserveAcpFailure(async () => {
      const snapshot = adapter.setFirstTurnOption!(target.sessionId, choice, authorized, target.preselectionRevision)
      await this.flushFirstTurnSelection(target.sessionId)
      if (!authorized()) throw acpRemoteFailure('user-rejected', 'The session setting cannot be changed')
      return snapshot
    })
  }

  /** The native session append is visible before its background writer persists it. */
  private async flushFirstTurnSelection(sessionId: string): Promise<void> {
    const sessions = this.ctx.get('sessions', false)
    const session = sessions?.get(SessionId(sessionId))
    if (!sessions || !session) throw acpRemoteFailure('resume-conflict', 'The session is unavailable.')
    try {
      if ((await sessions.flush(session)) && sessions.get(session.id) === session) return
    } catch (cause) {
      throw acpRemoteFailure('resume-conflict', 'The Agent setting could not be saved.', cause)
    }
    throw acpRemoteFailure('resume-conflict', 'The Agent setting could not be saved.')
  }

  private async agentSessionControlFor(sessionId: string): Promise<AcpAgentSessionControlLike> {
    const provider =
      this.resolved.backendFacts === null ? undefined : await this.resolved.backendFacts.readBindingProvider(sessionId)
    if (provider === undefined)
      throw acpRemoteFailure('resume-conflict', 'No established ACP Agent session is available')
    const resolver = this.resolved.agentSessionControl
    if (resolver === null) throw acpRemoteFailure('config', 'ACP Agent session controls are unavailable on this host')
    const adapter = resolver(provider)
    if (adapter === undefined)
      throw acpRemoteFailure('resume-conflict', 'No plugin-owned ACP Agent session is available')
    return adapter
  }

  /** Read Host-owned recovery facts, including its durable store and in-memory fallback. */
  @Remote('recoverySnapshot')
  async recoverySnapshot(sessionId: string, includeWaitStage?: boolean): Promise<AcpRecoveryView> {
    // First-use ACP sessions can be projected before session/new writes a
    // durable binding. Return an empty healthy view in that case without
    // reading potentially sensitive recovery records for an unowned ID.
    if (!(await this.access.hasOwnedSessionAccess(sessionId))) return healthyRecoveryView(sessionId)
    const persisted =
      this.resolved.recoveryStateStore === null ? undefined : await this.resolved.recoveryStateStore.read(sessionId)
    const view = persisted ?? healthyRecoveryView(sessionId)
    const waitStage = includeWaitStage === true ? this.resolved.recoveryStateStore?.waitStage?.(sessionId) : undefined
    this.access.requireReadable(sessionId)
    return waitStage ? { ...view, waitStage } : view
  }

  /** Subscribe before reading volatile and durable recovery facts; reads stay side-effect-free. */
  @Remote({ mode: 'stream' })
  async *recoveryFollow(sessionId: string, signal: AbortSignal): AsyncIterable<AcpRecoveryFrame> {
    const changes = this.resolved.agentSessionChanges
    if (
      changes === null ||
      typeof sessionId !== 'string' ||
      sessionId.length === 0 ||
      sessionId.length > 256 ||
      !this.access.callerCanReadSession(sessionId) ||
      !(await changes.canRead(sessionId))
    ) {
      throw acpRemoteFailure('user-rejected', 'ACP recovery access is not authorized for this DSH session')
    }
    using observer = this.resolved.sessionDeletion?.observe(sessionId)
    if (observer) signal = AbortSignal.any([signal, observer.signal])
    let dirty = true
    let wake: (() => void) | undefined
    const notify = (): void => {
      dirty = true
      wake?.()
    }
    const unsubscribe = changes.subscribe(sessionId, notify)
    signal.addEventListener('abort', notify, { once: true })
    let previous: string | undefined
    try {
      while (!signal.aborted) {
        if (!dirty)
          await new Promise<void>((resolve) => {
            wake = resolve
          })
        wake = undefined
        if (signal.aborted) break
        dirty = false
        const snapshot = await this.recoverySnapshot(sessionId)
        if (signal.aborted) break
        if (!this.access.callerCanReadSession(sessionId)) break
        const key = JSON.stringify(snapshot)
        if (key === previous) continue
        yield { type: previous === undefined ? 'opened' : 'changed', snapshot }
        previous = key
      }
    } finally {
      unsubscribe()
      signal.removeEventListener('abort', notify)
    }
  }

  private async recoveryAdapterFor(sessionId: string): Promise<AcpRecoveryAdapterLike> {
    const provider =
      this.resolved.backendFacts === null ? undefined : await this.resolved.backendFacts.readBindingProvider(sessionId)
    if (provider === undefined)
      throw acpRemoteFailure('resume-conflict', `ACP recovery binding is unavailable for session "${sessionId}"`)
    const adapter = this.resolved.recoveryAdapter?.(provider)
    if (adapter === undefined)
      throw acpRemoteFailure('config', `ACP recovery profile is unavailable for provider "${provider}"`)
    return adapter
  }

  /** Serialize destructive recovery choices for one owned session only. */
  private async runRecoveryOperation(
    sessionId: string,
    operation: (adapter: AcpRecoveryAdapterLike) => Promise<void>,
  ): Promise<AcpRecoveryView> {
    await this.access.requireOwnedSessionAccess(sessionId)
    if (this.recoveryOperations.has(sessionId))
      throw acpRemoteFailure('resume-conflict', 'An ACP recovery action is already in progress for this session')
    this.recoveryOperations.add(sessionId)
    try {
      const adapter = await this.recoveryAdapterFor(sessionId)
      this.access.requireReadable(sessionId)
      await preserveAcpFailure(() => operation(adapter))
      return await this.recoverySnapshot(sessionId)
    } finally {
      this.recoveryOperations.delete(sessionId)
    }
  }

  /** Retry the original durable Agent binding; never resends the interrupted prompt. */
  @Remote('retryOriginal')
  async retryOriginal(sessionId: string): Promise<AcpRecoveryView> {
    return await this.runRecoveryOperation(sessionId, (adapter) => adapter.retryOriginal(sessionId))
  }

  /** Rebind a blank ACP context and return recovery state without requiring an option snapshot. */
  @Remote('rebindRecoveryBlank')
  async rebindRecoveryBlank(sessionId: string): Promise<AcpRecoveryView> {
    return await this.runRecoveryOperation(sessionId, (adapter) => adapter.rebindBlank(sessionId))
  }

  /**
   * Read the current backend from its durable binding, then request header.
   * A known live session without either fact is blank; an absent or unreadable
   * session without live existence evidence is rejected rather than guessed.
   */
  @Remote('backendOf')
  async backendOf(sessionId: string): Promise<AcpBackendState> {
    const access = this.access
    access.requireReadable(sessionId)
    return access.deliver(sessionId, this.readBackend(sessionId))
  }

  private async readBackend(sessionId: string): Promise<AcpBackendState> {
    // This query intentionally includes native/blank sessions so the model
    // picker can decide whether an ACP switch must create a new DSH session.
    const facts = this.resolved.backendFacts
    if (facts === null) {
      throw acpRemoteError(
        new AcpClientError(
          'protocol-error',
          `dsh-acp: backend facts are not wired on this host; cannot determine the backend of session "${sessionId}"`,
          { category: 'config' },
        ),
      )
    }
    const bound = facts.readBindingOwner
      ? await facts.readBindingOwner(sessionId)
      : { provider: await facts.readBindingProvider(sessionId), replacedAgent: undefined }
    if (bound?.provider !== undefined)
      return {
        state: 'established',
        provider: bound.provider,
        acpBinding: true,
        ...(bound.replacedAgent && { replacedAgent: true as const }),
      }
    try {
      const header = await facts.peekHeaderProvider(sessionId)
      return header === undefined ? { state: 'blank' } : { state: 'established', provider: header }
    } catch (error: unknown) {
      // 无日志可读时活体（任意 backend，含尚未落 header 的新 native 会话）仍是
      // 存在性证据：无 header 即 blank。
      if (facts.hasLiveAgent(sessionId)) return { state: 'blank' }
      throw acpRemoteError(
        new AcpClientError(
          'protocol-error',
          `dsh-acp: cannot determine the execution backend of session "${sessionId}": the session does not exist or its log is unreadable`,
          { category: 'config', cause: error },
        ),
      )
    }
  }

  /** Only show independent destinations the caller can read from this source. */
  @Remote({ resources: { session: (source) => SessionId(source) } })
  async createdAgentSessions(source: string): Promise<readonly AcpCreatedAgentSession[]> {
    validateSessionId(source)
    if (!this.access.callerCanReadSession(source)) return []
    return (this.createdSessions?.(source) ?? []).filter((row) => this.access.callerCanReadSession(row.sessionId))
  }

  /**
   * boundSessions（删除确认提示）：该 profile（按 agent id）当前被多少个
   * 既有 DSH 会话的 sidecar binding 引用——删除 profile 后这些会话显示
   * backend-unavailable，面板在确认文案中如实预告。纯读零副作用；agent id
   * 非法或未接线一律 throw（不冒充 0）。
   */
  @Remote('boundSessions')
  async boundSessions(agentId: string): Promise<AcpBoundSessionsView> {
    if (!ACP_AGENT_ID_PATTERN.test(agentId)) {
      throw acpRemoteError(
        new AcpClientError(
          'protocol-error',
          `dsh-acp: invalid agent id ${JSON.stringify(agentId)} (must match ${String(ACP_AGENT_ID_PATTERN)})`,
          { category: 'config' },
        ),
      )
    }
    const facts = this.resolved.bindingFacts
    if (facts === null) {
      throw acpRemoteError(
        new AcpClientError(
          'protocol-error',
          `dsh-acp: binding facts are not wired on this host; cannot count sessions bound to "${agentId}"`,
          { category: 'config' },
        ),
      )
    }
    return { agentId, count: await facts.countBoundSessions(acpRouteId(agentId)) }
  }

  /** Recent independent review facts from this session's ledger, projected before crossing the Remote boundary. */
  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  async recentApprovalReviews(sessionId: string, beforeSeq?: number): Promise<AcpReviewHistoryResponse> {
    const access = this.access
    const principal = principalOf(this.ctx.invocation)
    const authorize = async () => {
      await access.requireOwnedSessionAccess(sessionId)
      if (!access.sessionActionAllowed(sessionId, principal, 'dshAcp/recentApprovalReviews'))
        throw acpRemoteFailure('user-rejected', 'ACP approval history access is not authorized for this session')
    }
    await authorize()
    if (!this.recentReviews) throw acpRemoteFailure('config', 'ACP approval history is unavailable on this host')
    if (beforeSeq !== undefined && (!Number.isSafeInteger(beforeSeq) || beforeSeq < 1))
      throw badRequest('ACP approval history cursor must be a positive safe integer')
    let page: AcpReviewHistoryPage
    try {
      page = await this.recentReviews(sessionId, beforeSeq)
    } catch (cause) {
      throw acpRemoteFailure('config', 'ACP approval history could not be read', cause)
    }
    await authorize()
    return { sessionId, ...page }
  }
}

function healthyRecoveryView(sessionId: string): AcpRecoveryView {
  return {
    dshSessionId: sessionId,
    kind: 'healthy',
    cause: null,
    detail: null,
    provider: null,
    acpSessionId: null,
    generation: null,
    interruptedTurnId: null,
    lastAttemptAt: null,
    lastUserAction: null,
    updatedAt: 0,
  }
}
