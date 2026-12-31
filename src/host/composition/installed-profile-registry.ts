/** Live ACP routes derived from native volatile plugin configuration. */
/// <reference types="node" />

import { ACP_SUPPORT_EXPORT_ROW_LIMIT } from '../../contract/diagnostics.ts'
import { localProfileFileTools, openCodeProjectToolSelection } from './local-profile-file-tools.ts'
import { installCreateAgentSession } from '../tools/create-agent-session.ts'
import { currentHostVersionMismatch } from './host-version.ts'
import { hostLocale } from './host-locale.ts'
import { installInheritedModelSelection } from './inherited-model-selection.ts'
import { installDelegationPolicy } from './delegation-policy.ts'
import { resolveTerminalJobs } from './terminal-jobs.ts'
import { Context } from '@deepseek-ai/cordis'
import { assertOwnerLive } from './fiber-owner.ts'
import type { Agent } from '@deepseek-ai/dsh-agent'
import { createDshToolBridge, createDshToolBridgeKey } from '../tools/bridge.ts'
import { installSessionQueryGuard } from '../tools/session-query-guard.ts'
import { installStepToolAdmissions } from '../tools/step-tool-admissions.ts'
import { ensureHostLiveDiagnostics } from './live-diagnostics.ts'
import { ensureHostContinuity } from './host-continuity.ts'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import type { AdapterRegistrationHandle } from '@deepseek-ai/dsh-llm'
import type { AcpProbeOptions } from '../../protocol/v1/types.ts'
import { acpAgentIdFromRoute, acpRouteId, retiredAgentReason } from '../../domain/session/agent-config.ts'
import type { AcpAgentConfig, AcpResolvedAgent } from '../../domain/session/agent-config.ts'
import { createTeamManagement } from '../teams/management.ts'
import { ApprovalReviewIntents } from '../subagent/approval-intent.ts'
import { createApprovalChildrenReader, PendingChildApprovals } from '../subagent/approval-children.ts'
import { createAcpLogger } from '../../domain/observability/logging.ts'
import { installExternalAgentContext } from './external-agent-context.ts'
import { externalAgentApproval } from './external-agent-approval.ts'
import { externalAgentPermissionQuestions } from './external-agent-questions.ts'
import { AcpProfileAdapter } from './profile-adapter.ts'
import { sameReasoningDefaults } from './profile-models.ts'
import { installWorkingDirectoryGuard } from './working-directory-guard.ts'
import { changedSession } from '../handoff/destination.ts'
import { isSafeSessionId } from '../../persistence/sidecar-values.ts'
import { installSessionDeletion } from './session-deletion.ts'
import { installAcpForkTools } from './fork-tools.ts'
import { historyRepairError, repairHiddenAcpSessions } from './repair-hidden-sessions.ts'
import { reviewIdentity } from '../../domain/session/review-identity.ts'
import { ACP_PROFILE_INSTANCE, profileLaunchIdentityHash } from '../../domain/session/launch-fingerprint.ts'
import type { SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import { installAcpSidecar } from '../../persistence/sidecar.ts'
import { StoragePreference } from '../../persistence/storage-preference.ts'
import type { AcpSidecar } from '../../persistence/sidecar.ts'
import type { AcpNativeUserQuestionService } from '../../domain/policy/elicitation.ts'
import type { AcpNativeQuestionBinding } from './profile-adapter.ts'
import type { Session, SessionId } from '@deepseek-ai/dsh-session'
import { AcpSessionFacts, acpSessionView, sessionFactsReader } from './session-facts.ts'
import type { DispatchLedgerStore } from '../../runtime/session/dispatch-ledger.ts'
import { resolveSubprocessSeam } from './subprocess.ts'
import { AcpRemoteService } from '../../remote/service.ts'
import { AcpHandoffs } from '../handoff/service.ts'
import { acpDeclaredModelRoute } from '../../contract/model-selection.ts'
import { HandoffPickerDefault } from '../handoff/picker-default.ts'
import { auditTimelineRowOf } from './audit-row.ts'
import { projectApprovalReviewPage } from './review-history.ts'
import { installAcpBackendGuard } from './backend-guard.ts'
import { installSessionReferenceGuard } from './session-reference-guard.ts'
import { NamedModelSteps } from './named-model-compaction.ts'
import { retryModelSwitchInput } from './retry-model-switch-input.ts'
import { createNativeForkRegistrar } from './native-fork.ts'
import type { SessionPersistence } from '@deepseek-ai/dsh-session-persistence'
import { installExternalChildCatalog } from '../subagent/catalog-publication.ts'
import { ExternalSubagentProjector } from '../subagent/external-projector.ts'
import type { AcpRecoveryView } from '../../contract/remote.ts'
import type { AcpRecoveryState } from '../../persistence/sidecar.ts'

export type ActivityReadStatus = 'owned' | 'binding-pending' | 'denied'

/** A same-id reinstall rotates the installation identity. Keep that identity and
 * all launch inputs on the Host. A storage error must not imply a safe match. */
export async function bindingOwnerOf(
  sessionId: string,
  installations: ReadonlyMap<string, string>,
  sidecar: Pick<AcpSidecar, 'readLatestBinding' | 'readRecoveryState'>,
  headerProvider: () => string | undefined,
): Promise<{ provider: string; replacedAgent?: true } | undefined> {
  if (!isSafeSessionId(sessionId)) return undefined
  const lookup = await sidecar.readLatestBinding(sessionId as never)
  // An old header identifies the route, never its installation. Falling back
  // to that name alone would unblock a draft before the Host rejects the send.
  if (lookup?.status === 'outdated' && installations.size) {
    const profile = acpAgentIdFromRoute(headerProvider() ?? '')
    if (profile && installations.has(profile)) throw new Error('Cannot verify the reinstalled Agent binding')
  }
  if (lookup?.status !== 'ok') return undefined
  const { provider, profileId, launchFingerprint, agentSessionId, generation } = lookup.binding
  const installation = installations.get(profileId)
  if (!installation || installation === launchFingerprint.profileInstance) return { provider }
  // Only an explicit, durable reset can abandon this exact old binding.
  const reset = await sidecar.readRecoveryState(sessionId as never)
  if (
    reset?.kind === 'healthy' &&
    reset.lastUserAction === 'rebind-blank' &&
    reset.provider === provider &&
    reset.acpSessionId === agentSessionId &&
    reset.generation === generation + 1
  )
    return { provider }
  return { provider, replacedAgent: true }
}

/**
 * Resolve the activity stream's strict read status. A confirmed owned live ACP
 * route with no durable binding returns a temporary pending signal for initial-
 * follow retry; it never grants access. Malformed records remain denied,
 * while storage failures propagate so callers can retry without seeing a false
 * healthy or unauthorized result.
 */
export async function activityReadStatusOf(input: {
  readonly sessionId: string
  readonly sidecar: Pick<AcpSidecar, 'hasDurableActivityOwner' | 'readLatestBinding'> | undefined
  readonly liveProvider: string | undefined
  readonly ownsProvider: (provider: string) => boolean
}): Promise<ActivityReadStatus> {
  if (input.sidecar === undefined) return 'denied'
  if (await input.sidecar.hasDurableActivityOwner(input.sessionId as never)) return 'owned'
  const binding = await input.sidecar.readLatestBinding(input.sessionId as never)
  if (binding !== undefined) return 'denied'
  // Include an owner committed between the first owner check and binding read.
  if (await input.sidecar.hasDurableActivityOwner(input.sessionId as never)) return 'owned'
  return input.liveProvider !== undefined && input.ownsProvider(input.liveProvider) ? 'binding-pending' : 'denied'
}

/** Compose volatile settlement context over the recovery fact without persisting it. */
export function recoveryViewWithLocalStatus(
  sessionId: string,
  visibleState: AcpRecoveryState | undefined,
  localStatus: AcpRecoveryView['localStatus'],
): AcpRecoveryView | undefined {
  if (visibleState !== undefined && visibleState.kind !== 'healthy')
    return {
      dshSessionId: visibleState.dshSessionId,
      kind: visibleState.kind,
      cause:
        visibleState.cause === 'transport-disconnected' && !visibleState.disconnectedDispatchKey
          ? null
          : (visibleState.cause ?? null),
      detail: visibleState.detail ?? null,
      provider: visibleState.provider ?? null,
      acpSessionId: visibleState.acpSessionId ?? null,
      generation: visibleState.generation ?? null,
      interruptedTurnId: visibleState.interruptedTurnId ?? null,
      lastAttemptAt: visibleState.lastAttemptAt ?? null,
      lastUserAction: visibleState.lastUserAction ?? null,
      updatedAt: visibleState.updatedAt,
    }
  if (visibleState === undefined && localStatus === undefined) return undefined
  return {
    dshSessionId: visibleState?.dshSessionId ?? sessionId,
    kind: 'healthy',
    ...(localStatus === undefined ? {} : { localStatus }),
    cause: visibleState?.cause ?? null,
    detail: visibleState?.detail ?? null,
    provider: visibleState?.provider ?? null,
    acpSessionId: visibleState?.acpSessionId ?? null,
    generation: visibleState?.generation ?? null,
    interruptedTurnId: visibleState?.interruptedTurnId ?? null,
    lastAttemptAt: visibleState?.lastAttemptAt ?? null,
    lastUserAction: visibleState?.lastUserAction ?? null,
    updatedAt: visibleState?.updatedAt ?? Date.now(),
  }
}

export { acpSettingsSchema } from './config.ts'
export type { AcpSettings, AcpSettingsSchema } from './config.ts'
import type { Config } from './config.ts'
import { checkedReviewModels } from './llm-stub.ts'
import { cliReviewer } from '../../contract/review-cli.ts'
import { bindNativeReview, nativeReviewCatalogs } from './native-review.ts'
import type { ReviewDestination } from '../approval-review/scope.ts'

async function flushClosedParent(
  store: { get(id: string): Session | undefined; flush(session: Session): Promise<boolean> },
  sessionId: string,
  expected: Session,
  isOpen: () => boolean,
): Promise<boolean> {
  // The adapter starts projection just before yielding the terminal chunk.
  // Give the stock AgentLoop a bounded window to append turn/end; publishing a
  // child against an open or replaced parent would assert lineage too early.
  const deadline = Date.now() + 10_000
  while (isOpen()) {
    if (store.get(sessionId) !== expected || Date.now() >= deadline) return false
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 10)
    })
  }
  if (store.get(sessionId) !== expected) return false
  return await store.flush(expected)
}

/** What the registry hands to `registerAdapter`/`replace`: route id plus the display name the selector shows. */
export interface AcpRegistrationFact {
  provider: string
  displayName: string
}

/**
 * Route facts captured by the LLM registry at registration time, sorted by
 * provider so a settings document that merely reorders its keys is not
 * mistaken for a route change (llm-pi-ai precedent). `displayName` rides along
 * because the registry snapshots `providerInfo().name` per route: a rename
 * that did not re-register would leave the old label showing.
 */
export function acpRegistrationFacts(agents: Record<string, AcpAgentConfig>): AcpRegistrationFact[] {
  return Object.entries(agents)
    .filter(([id, config]) => retiredAgentReason(id, config) === undefined)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([id, config]) => ({ provider: acpRouteId(id), displayName: config.name }))
}

/** Live face of the installed-profile route registry.
 * This is deliberately not the official ACP Registry catalog. */
export interface InstalledProfileRegistry {
  /**
   * Resolves after the initial settings snapshot has been applied to the LLM
   * route registry.  Session creation can race Cordis' inject callback during
   * startup; callers must await this barrier before resolving an `acp-*` route,
   * otherwise a configured ACP default can be mistaken for an unknown native
   * provider and fall through to DSH's LLM stub.
   */
  readonly ready: Promise<void>
  /**
   * Current agents, keyed by agent id (detached snapshot). Writes go through
   * the settings service (`settings.update/mutate/replace` on `dsh-acp`); this
   * registry is the read + watch + route-registration side.
   */
  agents(): ReadonlyMap<string, AcpAgentConfig>
  /** Resolve an LLM route id (`acp-<id>`) to its agent; undefined for foreign/unknown routes. */
  resolveRoute(provider: string): AcpResolvedAgent | undefined
}

export interface InstalledProfileRegistryOptions {
  /** Mount the additive dshAcp activity Remote in the provider composition.
   * The additive provider composition mounts its own service when enabled. */
  installRemote?: boolean
  /** Connection knobs forwarded to every probe (tests shorten the teardown ladder). */
  probeOptions?: AcpProbeOptions
  /**
   * 加载期解析的 subprocess seam（host composition 经
   * ./subprocess.ts 的 `resolveSubprocessSeam` 解析一次后传入；probe 经它
   * spawn）。缺席 = 未接线，probe 以 spawn-failure fail closed。
   */
  subprocess?: SubprocessSeamResolution
}

/** Release ACP producers alongside native jobs during owner-scope disposal.
 * session/disposed follows that scope's cleanup, so waiting for it alone
 * deadlocks when jobs are still waiting for the Agent process to stop. */
export function installAcpSessionRuntimeCleanup(
  ctx: Context,
  disposeSession: (session: { readonly id: string; readonly identity?: object }) => Promise<void>,
): () => Promise<void> {
  const owners = new Map<Agent, () => void>()
  const pendingCleanups = new Map<object, Promise<void>>()
  function stop(agent: Agent) {
    const identity = agent.session
    const pending = pendingCleanups.get(identity)
    if (pending) return pending
    const operation = Promise.resolve().then(() => disposeSession({ id: agent.id, identity }))
    pendingCleanups.set(identity, operation)
    const release = () => {
      pendingCleanups.delete(identity)
    }
    void operation.then(release, release)
    return operation
  }
  // Stop can accompany archive or precede a failed delete. Retain the
  // owner hook so that a resumed session still gets its eventual cleanup.
  ctx.on('workspace/session-stop', async ({ sessionIds }) => {
    if (closed) return
    const ids = new Set(sessionIds)
    const results = await Promise.allSettled([...owners.keys()].filter((agent) => ids.has(agent.id)).map(stop))
    const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
    if (errors.length) throw new AggregateError(errors, 'Could not release ACP sessions')
  })
  let closed = false
  let closing: Promise<void> | undefined
  const attach = (agent: Agent): void => {
    if (closed || owners.has(agent)) return
    const detach = agent.ctx.effect(
      () => () => stop(agent).finally(() => owners.delete(agent)),
      'ACP session runtime owner cleanup',
    )
    owners.set(agent, detach)
  }
  ctx.on('agent/created', ({ agent }) => {
    attach(agent)
    return undefined
  })
  // A plugin can be enabled after the owner was created.
  for (const agent of ctx.get('agents', false)?.list() ?? []) attach(agent)
  ctx.on('session/disposed', disposeSession)
  return () => {
    if (closing !== undefined) return closing
    closed = true
    return (closing = (async () => {
      const failures = new Set<unknown>()
      const detaching = [...owners.values()].map(async (detach) => {
        await detach()
      })
      // Cordis detachers are single-shot. A second call does not join an
      // owner-initiated cleanup, so retain and await its actual operation.
      while (detaching.length > 0 || pendingCleanups.size > 0) {
        const results = await Promise.allSettled([...detaching.splice(0), ...pendingCleanups.values()])
        for (const result of results) if (result.status === 'rejected') failures.add(result.reason)
      }
      owners.clear()
      if (failures.size > 0) throw new AggregateError([...failures], 'ACP session runtime cleanup failed')
    })())
  }
}

/** Keep ACP routes synchronized with Loader-owned volatile Agent configuration. */
export async function installInstalledProfileRegistry(
  ctx: Context,
  config: Config,
  options: InstalledProfileRegistryOptions = {},
): Promise<InstalledProfileRegistry> {
  ensureHostLiveDiagnostics(ctx)
  const continuity = ensureHostContinuity(ctx)
  const executionFacts = await ctx.use(AcpSessionFacts)
  assertOwnerLive(ctx)
  const registrations = new Map<string, AdapterRegistrationHandle>()
  let routeGenerations = new Map<string, { identity: string; generation: string }>()
  const ownsProvider = (provider: string): boolean => {
    const id = acpAgentIdFromRoute(provider)
    return id !== undefined && registrations.has(id)
  }
  const isForeignProvider = (provider: string): boolean =>
    !ownsProvider(provider) && ctx.llm.listProviders().some((row) => row.id === provider)
  const delegationPolicy = installDelegationPolicy(ctx, config, ownsProvider)
  installAcpForkTools(ctx, ownsProvider)
  const readFacts = sessionFactsReader(ctx)
  const readToolAdmission = installStepToolAdmissions(ctx)
  const toolBridgeKey = createDshToolBridgeKey(readToolAdmission)
  let disposed = false
  const log = createAcpLogger(ctx.logger)
  const sidecar = installAcpSidecar(ctx, continuity.uncommittedWithdrawals)
  // Startup can end during maintenance, before the ordered cleanup below
  // takes ownership of this disposer.
  const releaseSidecar = ctx.effect(() => () => sidecar?.dispose())
  const sessionDeletion = sidecar && installSessionDeletion(ctx, sidecar)
  const storage = options.installRemote && sidecar ? new StoragePreference(sidecar.root) : undefined
  if (storage) {
    try {
      await storage.runScheduled()
    } catch {
      ctx.logger.warn('ACP storage maintenance status could not be read or saved.')
    }
    assertOwnerLive(ctx)
  }
  const historyRepair =
    sidecar &&
    ctx.inject(['sessionPersistence', 'sessionProjectionCache', 'sessionData', 'sessionController'], (scope) => {
      const signal = scope.fiber.signal
      void scope.fiber.task(async () => {
        try {
          await repairHiddenAcpSessions(scope, sidecar, signal)
        } catch (error) {
          if (!signal.aborted)
            scope.logger.warn(`Could not check historical ACP sessions [error=${historyRepairError(error)}].`)
        }
      })
    })
  const currentProfileIdentity = (id: string) => routeGenerations.get(acpRouteId(id))?.identity
  const stopCreates =
    sidecar?.independentSessions &&
    installCreateAgentSession(
      ctx,
      sidecar.independentSessions,
      () => [...registrations.keys()],
      currentProfileIdentity,
      () => config.createAgentSessionTool?.get() !== false,
    )
  const profileAdapters = new Map<string, AcpProfileAdapter>()
  const namedSteps = new NamedModelSteps()
  const reviewIntents = new ApprovalReviewIntents(ctx)
  const canSwitchNamedModel = (provider: string) => {
    const profile = acpAgentIdFromRoute(provider)
    return profile !== undefined && profileAdapters.get(profile)?.supportsNamedModelSwitch(provider) === true
  }
  if (sidecar !== undefined)
    installAcpBackendGuard(ctx, {
      namedSteps,
      sidecar,
      ownsProvider,
      canSwitchNamedModel,
      confirmModelSwitch: async (profileId, sessionId, owner, binding, target, signal, requireKnownAgent) => {
        const adapter = profileAdapters.get(profileId)
        if (adapter === undefined) throw new Error('The selected ACP Agent is no longer available.')
        return await adapter.confirmModelSwitch(sessionId, owner, binding, target, signal, requireKnownAgent)
      },
    })
  installSessionReferenceGuard(ctx, ownsProvider)
  installSessionQueryGuard(ctx, ownsProvider)
  // The additive composition has no AgentLoop constructor to hand this seam
  // down. Resolve the host-owned service at the composition boundary instead;
  // keeping the explicit option is useful for isolated tests and embedders.
  const subprocess = options.subprocess ?? resolveSubprocessSeam(ctx)
  const localExecution = subprocess.ok && subprocess.seam?.localExecution === true
  const holder = ctx as Context & { get(name: string, strict?: boolean): unknown }
  const sessionStore =
    typeof holder.get === 'function'
      ? (holder.get('sessions') as
          { get(id: string): Session | undefined; flush(session: Session): Promise<boolean> } | undefined)
      : undefined
  let externalSubagentProjector: ExternalSubagentProjector | undefined
  const projectionOwners = new Set<ExternalSubagentProjector>()
  const persistenceFiber =
    sidecar === undefined
      ? undefined
      : ctx.inject(['sessionPersistence', 'sessions', 'sessionProjections'], (childCtx: Context) => {
          if (disposed) return
          const persistence = (childCtx as Context & { sessionPersistence: SessionPersistence }).sessionPersistence
          let publishChild: ReturnType<typeof installExternalChildCatalog> | undefined
          const catalog =
            sessionStore === undefined
              ? undefined
              : childCtx.use({
                  name: 'dsh-acp-external-child-catalog',
                  apply(catalogCtx: Context) {
                    publishChild = installExternalChildCatalog(catalogCtx, sessionStore, sidecar)
                  },
                })
          const projector = new ExternalSubagentProjector(
            persistence,
            sidecar,
            catalog === undefined
              ? undefined
              : async (header, label) => {
                  await catalog.await()
                  if (publishChild === undefined) throw new Error('ACP_SUBAGENT_CATALOG_UNAVAILABLE')
                  await publishChild(header, label)
                },
            (id) => childCtx.sessions.get(id) !== undefined,
          )
          childCtx.on('workspace/session-deleted', ({ sessionIds }) =>
            projector.discardUnpublished(sessionIds).catch(() => {
              childCtx.logger.warn('ACP could not verify unpublished subagent records. Cleanup will retry on restart.')
            }),
          )
          projectionOwners.add(projector)
          externalSubagentProjector = projector
          void projector
            .repairInterrupted()
            .then((summary) => {
              if (summary.repaired > 0 || summary.conflicted > 0) {
                log.info(
                  `dsh-acp: external subagent projection recovery completed (repaired=${summary.repaired}, conflicted=${summary.conflicted})`,
                  {
                    operation: 'subagent-projection-repair',
                    result: summary.conflicted > 0 ? 'conflict' : 'ok',
                  },
                )
              }
            })
            .catch((error: unknown) => {
              log.warn(
                `dsh-acp: external subagent projection recovery failed: ${error instanceof Error ? error.message : String(error)}`,
                { operation: 'subagent-projection-repair', result: 'error' },
              )
            })
          childCtx.effect(function* () {
            // Keep the exact catalog fiber registered while accepted transactions finish.
            if (catalog !== undefined) yield catalog.dispose
            yield childCtx.effect(() => async () => {
              if (externalSubagentProjector === projector) externalSubagentProjector = undefined
              await projector.close()
              projectionOwners.delete(projector)
            })
          }, 'dsh-acp: drain external subagent projector before catalog disposal')
        })
  let attachments: Pick<AttachmentStore, 'readImage' | 'imageLimits' | 'saveImages'> | undefined
  try {
    attachments = holder.get('attachments') as
      Pick<AttachmentStore, 'readImage' | 'imageLimits' | 'saveImages'> | undefined
  } catch {
    attachments = undefined
  }
  // Resolve these host-owned services lazily. The provider composition can be
  // mounted before userQuestions/agents, and a live Agent must be looked up for
  // every interactive request so DSH remains the lifecycle and audit owner.
  const pendingChildApprovals = new PendingChildApprovals()
  const resolveNativeQuestions = (dshSessionId: string): AcpNativeQuestionBinding | undefined => {
    let userQuestions: AcpNativeUserQuestionService | undefined
    let approval: import('../../domain/policy/permissions.ts').AcpNativeApprovalService | undefined
    let agents: { get(id: string): unknown } | undefined
    try {
      userQuestions = (ctx as unknown as { userQuestions?: AcpNativeUserQuestionService }).userQuestions
    } catch {
      /* optional seam */
    }
    try {
      agents = (ctx as unknown as { agents?: { get(id: string): unknown } }).agents
    } catch {
      /* optional seam */
    }
    try {
      userQuestions ??= holder.get('userQuestions') as AcpNativeUserQuestionService | undefined
    } catch {
      /* optional seam */
    }
    try {
      approval = holder.get('approval') as
        import('../../domain/policy/permissions.ts').AcpNativeApprovalService | undefined
    } catch {
      /* optional seam */
    }
    try {
      agents ??= holder.get('agents') as { get(id: string): unknown } | undefined
    } catch {
      /* optional seam */
    }
    if (agents === undefined || agents.get(dshSessionId) === undefined) return undefined
    const locale = hostLocale(ctx)
    const requestOwner = agents.get(dshSessionId) as Agent
    const getAgent = () => (agents?.get(dshSessionId) === requestOwner ? requestOwner : undefined)
    const isUnattended = () => getAgent() !== undefined && delegationPolicy.unattended(requestOwner)
    if (userQuestions === undefined && approval === undefined && !isUnattended()) return undefined
    return {
      isUnattended,
      observeNativeBlocks: (receive) => delegationPolicy.observeNativeBlocks(requestOwner, receive),
      recordBlockedReply: (text) => delegationPolicy.recordBlockedReply(requestOwner, text),
      reportBlockedToLead: (text, signal) => delegationPolicy.reportBlockedToLead(requestOwner, text, signal),
      ...(userQuestions === undefined
        ? {}
        : {
            userQuestions,
            permissionQuestions: externalAgentPermissionQuestions(ctx, getAgent, userQuestions, locale),
          }),
      ...(approval === undefined
        ? {}
        : {
            approval: externalAgentApproval(ctx, getAgent, pendingChildApprovals),
          }),
      getAgent,
      onUnavailable: (issue) => {
        if (agents?.get(dshSessionId) !== requestOwner || requestOwner.status !== 'running') return
        ctx.emit('api-session/error', requestOwner.id, `${issue.message} (${issue.code})`)
      },
      ...(locale === undefined ? {} : { locale }),
    }
  }
  const ledgerStore: DispatchLedgerStore =
    sidecar === undefined
      ? {
          begin: async () => {
            throw new Error('ACP sidecar is unavailable; durable dispatch ledger is required')
          },
          settle: async () => {
            throw new Error('ACP sidecar is unavailable; durable dispatch ledger is required')
          },
          read: async () => undefined,
        }
      : {
          begin: (record, previous) => sidecar.beginDispatch(record, previous),
          settle: (sessionId, key) =>
            sidecar.settleDispatch(sessionId as Parameters<AcpSidecar['settleDispatch']>[0], key),
          read: async (sessionId, key) =>
            await sidecar.readDispatch(sessionId as Parameters<AcpSidecar['readDispatch']>[0], key),
        }
  let agents: Record<string, AcpAgentConfig> = {}
  // During registration the adapter must read the candidate's display name.
  // On rollback keep only installed routes whose launch identity is still configured.
  let activeAgents: Record<string, AcpAgentConfig> = {}
  // Adapters are also the owner of provider-composition recovery verbs. Keep
  // this map available before constructing the additive Remote service.
  const retiringProfiles = new Set<Promise<void>>()
  const closeProfile = (adapter: AcpProfileAdapter): Promise<void> => {
    const completion = Promise.withResolvers<void>()
    retiringProfiles.add(completion.promise)
    const release = (): void => {
      retiringProfiles.delete(completion.promise)
    }
    void completion.promise.then(release, release)
    try {
      void adapter.close().then(completion.resolve, completion.reject)
    } catch (error) {
      completion.reject(error)
    }
    return completion.promise
  }
  installWorkingDirectoryGuard(
    ctx,
    (profileId) => profileAdapters.get(profileId),
    isForeignProvider,
    sidecar === undefined ? undefined : (sessionId) => sidecar.readLatestBinding(sessionId),
  )
  const controlSubscribers = new Map<string, Set<() => void>>()
  let observedReviewer: AcpProfileAdapter | undefined
  let stopObservingReviewer: (() => void) | undefined
  const controlsChanged = (sessionId: string): void => {
    for (const notify of controlSubscribers.get(sessionId) ?? []) notify()
  }
  // The native picker can change a model (or its effort) without changing
  // provider or starting a prompt. Cordis owns this listener's lifetime.
  ctx.on('session/event', (session, event) => {
    if (event.type !== 'model/selection' || !ownsProvider(event.data.provider)) return
    const profile = acpAgentIdFromRoute(event.data.provider)
    if (profile !== undefined) profileAdapters.get(profile)?.preferModel(event.data.provider, event.data.model)
    if (controlSubscribers.has(session.id)) controlsChanged(session.id)
  })
  // A turn finishing or a browser leaving the conversation does not dispose
  // the host session. Its actual teardown releases ACP processes and jobs.
  const disposeSessionRuntimeCleanup = installAcpSessionRuntimeCleanup(ctx, async (session) => {
    const results = await Promise.allSettled(
      [...profileAdapters.values()].map((adapter) => adapter.disposeSession(session)),
    )
    const errors = results.filter((result) => result.status === 'rejected').map((result) => result.reason)
    if (errors.length) throw new AggregateError(errors, 'Could not release ACP profiles')
  })
  const ownedSidecar = sidecar
  const ownedSessionReadGate = async (sessionId: string): Promise<boolean> => {
    // The sidecar is the authority for both audit and Activity ownership;
    // SessionStore liveness is intentionally not accepted as a grant.
    return (await ownedSidecar?.hasDurableActivityOwner(sessionId as never)) ?? false
  }
  const activityReadStatus = async (sessionId: string): Promise<'owned' | 'binding-pending' | 'denied'> => {
    let liveProvider: string | undefined
    try {
      liveProvider = sessionStore?.get(sessionId)?.requestHeader()?.config.provider
    } catch {
      liveProvider = undefined
    }
    return activityReadStatusOf({
      sessionId,
      sidecar,
      liveProvider,
      ownsProvider,
    })
  }
  const canRegisterRemote =
    typeof (ctx as Context & { reflect?: { provide?: unknown } }).reflect?.provide === 'function'
  let existingRemote: unknown
  try {
    existingRemote = holder.get('dshAcp')
  } catch {
    existingRemote = undefined
  }
  let nativeForkRegistrar: ReturnType<typeof createNativeForkRegistrar> | undefined
  let initializeNativeForkScope: (() => void) | undefined
  let handoffs: AcpHandoffs | undefined
  let profileInstances: ReadonlyMap<string, string> = new Map()
  if (options.installRemote === true && canRegisterRemote && sidecar !== undefined && existingRemote === undefined) {
    const handoffService = (handoffs = new AcpHandoffs(
      ctx,
      sidecar,
      (provider) => routeGenerations.get(provider)?.identity ?? null,
      () => config.handoffHistoryTool?.get() !== false,
    ))
    const pickerDefault = new HandoffPickerDefault(ctx, ownsProvider, canSwitchNamedModel, async (id, provider) => {
      const profile = acpAgentIdFromRoute(provider)
      if (!profile) return undefined
      const adapter = profileAdapters.get(profile)
      const snapshot = await adapter?.agentSessionSnapshot(id)
      if (adapter !== profileAdapters.get(profile) || snapshot?.sessionId !== id || snapshot.profileId !== profile)
        return undefined
      const model = snapshot.managedModel?.confirmed
      return model ? acpDeclaredModelRoute(model) : undefined
    })
    const registrar = (nativeForkRegistrar = createNativeForkRegistrar(
      ctx,
      sidecar,
      (id, owner, binding, point) =>
        ownsProvider(binding.provider)
          ? (profileAdapters.get(binding.profileId)?.liveForkStatus(id, owner, binding, point) ?? 'busy')
          : 'busy',
      (binding) => (ownsProvider(binding.provider) ? profileAdapters.get(binding.profileId) : undefined),
    ))
    let nativeForkScope:
      { readonly ok: true; readonly value: string } | { readonly ok: false; readonly error: unknown } | undefined
    initializeNativeForkScope = () => {
      try {
        nativeForkScope = { ok: true, value: sidecar.initializeNativeForkScope() }
      } catch (error) {
        nativeForkScope = { ok: false, error }
      }
    }
    const registrySignal = ctx.fiber.signal
    new AcpRemoteService(ctx, {
      ...(storage && { storage }),
      createdSessions: (source) => sidecar.independentSessions?.list(source, currentProfileIdentity) ?? [],
      selectBlankSessionModel: (id, target, authorize) => pickerDefault.selectBlank(id, target, authorize),
      restoreHandoffSource: (id, source, target, authorize) => pickerDefault.restore(id, source, target, authorize),
      handoff: async (sessionId, command, authorize, principal) => {
        try {
          return await handoffService.action(sessionId, command, authorize, principal)
        } catch (error) {
          if (
            error instanceof Error &&
            ['ACP_SESSION_DELETED', 'ACP_SESSION_DESTINATION_DELETED'].includes(error.message)
          )
            throw changedSession()
          throw error
        }
      },
      retryModelSwitchInput: (id, seq, principal, authorized, callerSignal, canSelectModel, confirmation) => {
        const signal = AbortSignal.any([callerSignal, registrySignal])
        return retryModelSwitchInput(
          ctx,
          sidecar,
          id,
          seq,
          principal,
          authorized,
          signal,
          async (profile, intent) => {
            const adapter = profileAdapters.get(profile)
            if (!adapter || !canSelectModel?.()) throw new Error('ACP model selection is unavailable.')
            await adapter.setAgentSessionOption(
              id,
              { kind: 'config', id: intent.optionId, value: intent.target },
              canSelectModel,
              signal,
              intent,
            )
          },
          canSwitchNamedModel,
          {
            allowed: confirmation.allowed,
            ...(confirmation.expected && { expected: confirmation.expected }),
            ...(confirmation.only && {
              verify: async (binding, owner, target, signal, current) => {
                const adapter = profileAdapters.get(binding.profileId)
                if (!adapter) throw new Error('ACP model selection is unavailable.')
                await adapter.confirmUnsentModel(
                  id,
                  owner,
                  binding,
                  target,
                  signal,
                  () => current() && profileAdapters.get(binding.profileId) === adapter,
                )
              },
            }),
          },
        )
      },
      nativeForkScope: () => {
        if (nativeForkScope === undefined) throw new Error('ACP fork scope has not been initialized')
        if (!nativeForkScope.ok) throw nativeForkScope.error
        return nativeForkScope.value
      },
      nativeForkUnsupported: registrar.unsupported,
      prepareNativeFork: registrar.prepare,
      nativeFork: (sessionId, sourceSessionId, atSeq, handle, authority, authorizeOrdinary) =>
        registrar.register({ dshSessionId: sessionId, sourceSessionId, atSeq }, handle, authority, authorizeOrdinary),
      registry: {
        nativeReviewCatalogs: () => nativeReviewCatalogs(ctx),
        // Remote health addresses a configured profile by its stable settings
        // id (`codex`), while the LLM registry addresses the execution route
        // as `acp-codex`. Keep those two namespaces separate; otherwise the
        // Settings panel's targeted check is always reported as unknown.
        agents: (active) => new Map(Object.entries(agents).filter(([id, p]) => !active || p === activeAgents[id])),
        registeredProviders: () => [...registrations.keys()].map(acpRouteId),
        reinstalledProviders: () => [...registrations.keys()].filter((id) => profileInstances.has(id)).map(acpRouteId),
        switchableProviders: () =>
          [...registrations.keys()]
            .filter((id) => profileAdapters.get(id)?.supportsNamedModelSwitch(acpRouteId(id)))
            .map(acpRouteId),
        registeredProviderGenerations: () =>
          Object.fromEntries([...routeGenerations].map(([route, { generation }]) => [route, generation])),
        // Health delegates to the exact adapter registered for the profile;
        // this keeps Settings and the stock ModelPicker on one cache/key and
        // one in-flight probe. There is deliberately no detached fallback.
        probeCacheFor: (id) => (agents[id] === activeAgents[id] ? profileAdapters.get(id) : undefined),
        modelsChanged: (profileIds) => {
          for (const id of profileIds) registrations.get(id)?.replace([acpRouteId(id)])
        },
      },
      // Health's executable/version facts must use the same host subprocess
      // seam as the ACP probe.  Omitting this made a successful probe coexist
      // with executable=false/version=null in the Settings panel.
      subprocess,
      hostVersion: currentHostVersionMismatch,
      approvalChildren: createApprovalChildrenReader(ctx, ownsProvider, pendingChildApprovals),
      teamManagement: createTeamManagement(
        ctx,
        ownsProvider,
        async (id) => {
          if (!isSafeSessionId(id)) return undefined
          const lookup = await sidecar.readLatestBinding(id as never)
          return lookup?.status === 'ok' ? lookup.binding.provider : undefined
        },
        { sidecar, adapterFor: (provider) => profileAdapters.get(provider.slice(4)) },
      ),
      // Header/audit facts are read-only host facts.  Keeping them here makes
      // the additive provider composition useful to the stock header utility
      // without creating a second Agent lifecycle in the provider bridge.
      backendFacts: {
        readBindingOwner: (sessionId) =>
          bindingOwnerOf(
            sessionId,
            profileInstances,
            sidecar,
            () => sessionStore?.get(sessionId)?.requestHeader()?.config.provider,
          ),
        readBindingProvider: async (sessionId) => {
          if (!isSafeSessionId(sessionId)) return undefined
          const lookup = await sidecar.readLatestBinding(sessionId as never).catch(() => undefined)
          return lookup?.status === 'ok' ? lookup.binding.provider : undefined
        },
        peekHeaderProvider: async (sessionId) => {
          const session = sessionStore?.get(sessionId)
          if (session === undefined) throw new Error('DSH session is not available')
          return session.requestHeader()?.config.provider
        },
        hasLiveAgent: (sessionId) => sessionStore?.get(sessionId) !== undefined,
      },
      bindingFacts: {
        countBoundSessions: async (provider) => {
          const bindings = await sidecar.listBindings()
          return bindings.filter((entry) => entry.binding.provider === provider).length
        },
        listBoundProviders: () => sidecar.listBoundProviders(),
      },
      recentApprovalReviews: (sessionId, beforeSeq) =>
        sidecar.readPermissionHistory(sessionId as never, projectApprovalReviewPage, beforeSeq),
      auditTimeline: {
        recentStart: (sessionId, head) =>
          sidecar.supportSnapshotStart(sessionId as never, 'audit', head, ACP_SUPPORT_EXPORT_ROW_LIMIT),
        head: async (sessionId) => sidecar.auditHead(sessionId as never),
        scanPage: async (sessionId, afterSeq, limit, throughSeq, newestFirst) => {
          const page = await sidecar.listPageScan(sessionId as never, afterSeq, limit, throughSeq, newestFirst)
          return { ...page, entries: page.entries.map(auditTimelineRowOf) }
        },
      },
      activityTimeline: {
        scanPage: (sessionId, after, limit, head) => sidecar.activityPageScan(sessionId as never, after, limit, head),
        recentStart: (sessionId, head) =>
          sidecar.supportSnapshotStart(sessionId as never, 'activity', head, ACP_SUPPORT_EXPORT_ROW_LIMIT),
        snapshotPage: (sessionId, throughRevision, afterActivityId, limit) =>
          sidecar.activitySnapshotPage(sessionId as never, throughRevision, afterActivityId, limit),
        snapshot: (sessionId, limit, filter) => sidecar.activitySnapshot(sessionId as never, limit, filter),
        page: (sessionId, afterRevision, limit, filter, throughRevision) =>
          sidecar.activityPage(sessionId as never, afterRevision, limit, filter, throughRevision),
        currentPage: (sessionId, afterActivitySeq, limit, filter, throughRevision, afterActivityId) =>
          sidecar.activityCurrentPage(
            sessionId as never,
            afterActivitySeq,
            limit,
            filter,
            throughRevision,
            afterActivityId,
          ),
        head: (sessionId, filter) => sidecar.activityHead(sessionId as never, filter),
        subscribe: (sessionId, filter, subscriber) =>
          sidecar.subscribeActivity(sessionId as never, filter ?? {}, subscriber),
      },
      ...(sessionDeletion && { sessionDeletion }),
      ownedSessionReadGate,
      activityReadStatus,
      activityAccess: ownedSessionReadGate,
      projectedSubagentIds: () => sidecar.listProjectedSubagentIds(),
      imageInputAvailable: attachments !== undefined,
      recoveryStateStore: {
        waitStage: (sessionId) => {
          const owner = ctx.get('agents', false)?.get(sessionId as SessionId)
          const provider = owner?.session.requestHeader()?.config.provider
          const id = provider && acpAgentIdFromRoute(provider)
          return id ? profileAdapters.get(id)?.diagnosticWaitStage(sessionId) : undefined
        },
        read: async (sessionId) => {
          const adapters = [...profileAdapters.values()]
          const fallback = adapters
            .map((adapter) => adapter.recoveryStateFallback(sessionId))
            .find((candidate) => candidate !== undefined)
          // An in-memory gate exists only when durable recovery persistence
          // failed, so it must outrank any older healthy sidecar record.
          // A live prompt holds the same send guard as a crashed one. Never
          // turn active work or a pending local save into a recovery request.
          const localStatus = adapters
            .map((adapter) => adapter.localSettlementStatus(sessionId))
            .find((candidate) => candidate !== undefined)
          const idle = !localStatus && !adapters.some((adapter) => adapter.ownsActiveDispatch(sessionId))
          let visibleState =
            fallback ?? (await sidecar.readRecoveryState(sessionId as never, idle ? 'idle' : undefined))
          if (fallback === undefined && visibleState !== undefined) {
            const profileId =
              visibleState.provider === undefined ? undefined : acpAgentIdFromRoute(visibleState.provider)
            const adapter = profileId === undefined ? undefined : profileAdapters.get(profileId)
            if (adapter?.isSavingDirectoryFork(sessionId, visibleState)) visibleState = undefined
            else if (
              visibleState.kind === 'reconnect-required' &&
              (await adapter?.isAutomaticDirectoryHandoff(sessionId, visibleState))
            )
              visibleState = { ...visibleState, kind: 'healthy' }
          }
          // A real recovery outcome (especially outcome-unknown) always wins.
          // Settlement status is volatile display context and is never written
          // to the recovery sidecar.
          const view = recoveryViewWithLocalStatus(sessionId, visibleState, localStatus)
          if (!view || view.kind === 'healthy' || !visibleState?.disconnectedDispatchKey) return view
          try {
            const dispatch = await sidecar.readDispatch(sessionId as never, visibleState.disconnectedDispatchKey)
            const proof = dispatch?.provenance
            if (
              dispatch?.state === 'dispatch-uncertain' &&
              dispatch.provider === view.provider &&
              typeof proof?.anchorMessageId === 'string' &&
              Array.isArray(proof.acceptedMessageIds) &&
              proof.acceptedMessageIds.includes(proof.anchorMessageId)
            )
              return { ...view, interruptedMessageId: proof.anchorMessageId }
          } catch {
            // The recovery dock remains available when a damaged ledger cannot identify the interrupted message.
          }
          return view
        },
      },
      recoveryAdapter: (provider) => {
        const id = acpAgentIdFromRoute(provider)
        return id === undefined ? undefined : profileAdapters.get(id)
      },
      agentSessionChanges: {
        canRead: async (sessionId) =>
          sessionStore?.get(sessionId) !== undefined || (await ownedSessionReadGate(sessionId)),
        subscribe: (sessionId, changed) => {
          const subscribers = controlSubscribers.get(sessionId) ?? new Set<() => void>()
          controlSubscribers.set(sessionId, subscribers)
          subscribers.add(changed)
          return () => {
            subscribers.delete(changed)
            if (subscribers.size === 0) controlSubscribers.delete(sessionId)
          }
        },
      },
      agentSessionControl: (provider) => {
        const id = acpAgentIdFromRoute(provider)
        return id === undefined ? undefined : profileAdapters.get(id)
      },
    })
  }

  // Each registered profile adapter owns both its model-catalog probe and the
  // Settings health view of that probe. There is no detached fallback cache.
  const ready = Promise.withResolvers<void>()
  // A create/resume may already be waiting when the plugin is unloaded.  Do
  // not leave that caller suspended forever: resolving the barrier lets the
  // authoritative route lookup fail closed below.  `resolve` is idempotent,
  // so normal initialization and disposal may safely race.
  ctx.effect(() => () => ready.resolve(), '@zaimokuza/dsh-acp-adapter: release ACP route readiness waiters')
  // Facts are constructed by the sorted builder above, so their JSON is
  // canonical; a string compare replaces a deep-equal helper.
  let registeredKey = ''
  const withdrawProfile = (id: string): void => {
    const release = registrations.get(id)
    registrations.delete(id)
    routeGenerations.delete(acpRouteId(id))
    delete activeAgents[id]
    const adapter = profileAdapters.get(id)
    profileAdapters.delete(id)
    if (adapter) void closeProfile(adapter).catch(() => undefined)
    release?.()
  }
  const ensureRegistration = (): void => {
    const availableAgents = Object.fromEntries(
      Object.entries(agents).filter(([id, config]) => retiredAgentReason(id, config) === undefined),
    )
    const facts = acpRegistrationFacts(availableAgents)
    // Registration facts include the selector label, while the shared launch
    // identity additionally fences the model catalogue from command/args/env/
    // runtime edits. Values are hashed and never enter the registration key.
    const identities = Object.entries(availableAgents)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([id, config]) => [id, profileLaunchIdentityHash(id, config, process.env, localExecution)] as const)
    const key = JSON.stringify({ facts, identities })
    // DSH caches the resolved defaults in its model picker. Notify just the affected
    // routes for preference edits, keeping both launch and session identities stable.
    const refresh = Object.keys(availableAgents).filter(
      (id) => key !== registeredKey || !sameReasoningDefaults(activeAgents[id]!, availableAgents[id]!),
    )
    if (key === registeredKey && !refresh.length) {
      activeAgents = { ...availableAgents }
      return
    }
    const previousActive = activeAgents
    const created: string[] = []
    const touched: string[] = []
    // Existing adapters resolve their config through this detached candidate
    // during replace/register; restore it if any registration fails.
    activeAgents = { ...availableAgents }
    try {
      for (const id of refresh) {
        const config = availableAgents[id]
        if (config === undefined) continue
        let routeAdapter = profileAdapters.get(id)
        if (routeAdapter === undefined) {
          const sessionCwd = (sessionId: string) => {
            const session = sessionStore?.get(sessionId)
            return session && ctx.get('workingDirectory', false)?.get(session)
          }
          const projectTools = (sessionId: string) =>
            openCodeProjectToolSelection(id, activeAgents[id], subprocess, sessionCwd(sessionId))
          const nativeFiles = (sessionId: string) => {
            const profile = activeAgents[id]
            if (!profile?.nativeFileTools?.length || !profile.nativeFileWorkspaces?.length) return undefined
            return localProfileFileTools(id, profile, subprocess, sessionCwd(sessionId))
          }
          routeAdapter = new AcpProfileAdapter(
            id,
            () => activeAgents[id],
            subprocess,
            (sessionId) => acpSessionView(ctx, sessionStore?.get(sessionId), readFacts),
            ledgerStore,
            undefined,
            undefined,
            sidecar,
            attachments,
            resolveNativeQuestions,
            sidecar === undefined
              ? undefined
              : async (operation) => {
                  const projector = externalSubagentProjector
                  if (projector === undefined) throw new Error('ACP_SUBAGENT_PERSISTENCE_UNAVAILABLE')
                  await projector.withProjection(async (project) => {
                    await operation(async (observation, context) => {
                      const store = sessionStore
                      if (store === undefined) throw new Error('ACP_SUBAGENT_PARENT_UNAVAILABLE')
                      const parent = store.get(context.parentDshSessionId)
                      if (parent === undefined) throw new Error('ACP_SUBAGENT_PARENT_UNAVAILABLE')
                      const result = await project(observation, {
                        ...context,
                        flushParent: async () =>
                          await flushClosedParent(
                            store,
                            context.parentDshSessionId,
                            parent,
                            () => readFacts(parent).turnOpen,
                          ),
                      })
                      return result?.childSessionId
                    })
                  })
                },
            (message, fields) => log.warn(message, fields ?? { operation: 'claude-draft-subagent-capability' }),
            (sessionId) => resolveTerminalJobs(ctx, sessionId),
            (sessionId, capabilities, wireProfile, schemas) =>
              createDshToolBridge(
                ctx,
                sessionId,
                capabilities,
                wireProfile,
                schemas,
                readToolAdmission,
                reviewIntents,
                () => nativeFiles(sessionId),
                () => projectTools(sessionId),
                () => activeAgents[id]?.allowUnobservedRestoredWrites === true && activeAgents[id] === agents[id],
              ),
            (sessionId, schemas) =>
              toolBridgeKey(
                ctx,
                sessionId,
                schemas,
                () => nativeFiles(sessionId),
                () => projectTools(sessionId),
              ),
            controlsChanged,
            ctx[Context.root],
            continuity,
            namedSteps,
            reviewIntents,
          )
          profileAdapters.set(id, routeAdapter)
          created.push(id)
        }
        const route = acpRouteId(id)
        const handle = registrations.get(id)
        if (handle === undefined) {
          registrations.set(id, ctx.llm.registerAdapter([route], routeAdapter))
        } else {
          touched.push(id)
          handle.replace([route])
        }
      }
    } catch (error) {
      for (const id of created) {
        try {
          withdrawProfile(id)
        } catch {
          /* best effort rollback */
        }
      }
      activeAgents = previousActive
      // Settings already committed. A collision elsewhere cannot keep a deleted
      // launcher or another account serving new calls, even if its ID is unchanged.
      const requested = new Map(identities)
      // A repair can restore the exact old settings while some routes are now missing.
      registeredKey = ''
      for (const id of registrations.keys()) {
        const identity = requested.get(id)
        if (!identity || identity !== currentProfileIdentity(id)) withdrawProfile(id)
      }
      // A replace may have synchronously refreshed host metadata before a
      // later profile collided. Re-emit the old snapshot for those routes.
      for (const id of touched) {
        try {
          registrations.get(id)?.replace([acpRouteId(id)])
        } catch {
          /* best effort */
        }
      }
      // Keep the published label across repeated collisions and health rechecks.
      // Apply the current tool restrictions and model preferences immediately.
      for (const id of registrations.keys()) {
        const previous = previousActive[id]!
        const current = availableAgents[id]!
        activeAgents[id] = current.name === previous.name ? current : { ...current, name: previous.name }
        if (!sameReasoningDefaults(previous, current)) ctx.emit('llm/models-updated', acpRouteId(id))
      }
      for (const sessionId of controlSubscribers.keys()) controlsChanged(sessionId)
      throw error
    }
    for (const id of registrations.keys()) {
      if (availableAgents[id] === undefined) withdrawProfile(id)
    }
    // Advance only after the whole registration succeeds. A rename or catalog
    // refresh keeps its generation; reinstating even the same command gets a new one.
    routeGenerations = new Map(
      identities.map(([id, identity]) => {
        const route = acpRouteId(id)
        const previous = routeGenerations.get(route)
        return [
          route,
          previous?.identity === identity ? previous : { identity, generation: globalThis.crypto.randomUUID() },
        ]
      }),
    )
    registeredKey = key
    for (const sessionId of controlSubscribers.keys()) controlsChanged(sessionId)
  }

  installExternalAgentContext(ctx, (provider) => provider !== undefined && ownsProvider(provider))

  const onSettingsChange = (): void => {
    // A refused swap preserves matching launchers until the configuration is repaired.
    try {
      ensureRegistration()
    } catch (error: unknown) {
      log.error('dsh-acp: keeping only unchanged launchers after a refused route update', {
        operation: 'registry-sync',
        result: 'error',
      })
      log.error(error)
    }
  }

  // Capture the exact disposers: Cordis otherwise starts sibling cleanup concurrently.
  // Accepted projection/repair and final Activity writes retain their registry,
  // catalog, persistence scope and Sidecar until their final dependency use.
  const disposeResources = ctx.effect(function* () {
    const resources: Array<() => void | Promise<void>> = []
    const own = (dispose: () => void | Promise<void>) => {
      resources.push(dispose)
      return dispose
    }
    yield own(executionFacts.dispose)
    yield own(releaseSidecar)
    if (historyRepair) yield own(historyRepair.dispose)
    if (persistenceFiber !== undefined) yield own(persistenceFiber.dispose)
    if (nativeForkRegistrar !== undefined) yield own(nativeForkRegistrar.releaseQuery)
    yield own(disposeSessionRuntimeCleanup)
    yield own(
      ctx.effect(() => async () => {
        disposed = true
        stopObservingReviewer?.()
        await handoffs?.close()
        await stopCreates?.()
        await nativeForkRegistrar?.drain()
        externalSubagentProjector = undefined
        const projections = [...projectionOwners].map((projector) => projector.close())
        for (const handle of registrations.values()) {
          try {
            handle()
          } catch (error) {
            log.warn(`dsh-acp: route disposal failed: ${String(error)}`)
          }
        }
        registrations.clear()
        routeGenerations.clear()
        const results = await Promise.allSettled([...profileAdapters.values()].map(closeProfile))
        for (const result of results) {
          if (result.status === 'rejected')
            log.warn(`dsh-acp: profile runtime disposal failed: ${String(result.reason)}`)
        }
        profileAdapters.clear()
        while (retiringProfiles.size > 0) await Promise.allSettled([...retiringProfiles])
        await Promise.allSettled(projections)
      }),
    )
    // Cordis serial effects skip later disposers on rejection. Attempt every
    // owned cleanup in order before reporting a failure, including final storage release.
    yield ctx.effect(() => async () => {
      const failures: unknown[] = []
      for (const dispose of resources.reverse()) {
        try {
          await dispose()
        } catch (error) {
          failures.push(error)
        }
      }
      if (failures.length > 0) throw new AggregateError(failures, 'ACP registry cleanup failed')
    })
  }, '@zaimokuza/dsh-acp-adapter: drain profile routes and projections before dependencies')
  const continuityLease = continuity.borrow(disposeResources)
  ctx.effect(function* () {
    yield disposeResources
    yield ctx.effect(() => () => continuityLease.close())
  }, '@zaimokuza/dsh-acp-adapter: retain registry cleanup until Host shutdown')

  // Initialize scope metadata only after its exact disposal chain is owned.
  // This setup is synchronous; Remote reads never create or replace the scope.
  initializeNativeForkScope?.()

  let registeredProfileIds: string | undefined
  const refreshConfig = (): void => {
    if (disposed) return
    const snapshot: typeof agents = structuredClone(config.agents.get())
    const ids = Object.keys(snapshot).sort()
    const profileList = JSON.stringify(ids)
    if (profileList !== registeredProfileIds) {
      profileInstances = sidecar?.syncProfileInstances(ids) ?? new Map()
      registeredProfileIds = profileList
    }
    for (const [id, instance] of profileInstances) {
      if (snapshot[id]) Object.assign(snapshot[id], { [ACP_PROFILE_INSTANCE]: instance })
    }
    for (const id of ids) if (JSON.stringify(agents[id]) === JSON.stringify(snapshot[id])) snapshot[id] = agents[id]!
    agents = snapshot
    onSettingsChange()
    const reviewEnabled = config.aiApproval.get()
    // A running review without an explicit high-risk preference predates automatic denials.
    const highRiskAction = config.highRiskAction?.get() ?? 'ask'
    reviewIntents.setEnabled(reviewEnabled)
    const devinModel = config.devinReviewModel.get()
    const selection = config.reviewSelection?.get()
    let destination: ReviewDestination | undefined
    if (selection) {
      const { profileId, model, identity } = selection
      const config = activeAgents[profileId]
      const profile =
        config &&
        agents[profileId] &&
        reviewIdentity(profileId, config) === identity &&
        reviewIdentity(profileId, agents[profileId]) === identity
          ? config
          : undefined
      const reviewer = profile && cliReviewer(profileId, profile)
      destination = {
        native: bindNativeReview(ctx, selection),
        ...(selection.includeClaude && { includeClaude: true }),
        profileId,
        model,
        identity,
        profile,
        checkedModels: () =>
          reviewer && profile
            ? checkedReviewModels(
                reviewer,
                profile,
                profileAdapters.get(profileId)?.probeSnapshot(acpRouteId(profileId)),
              )
            : undefined,
      }
    }
    const selectedAdapter =
      reviewEnabled && destination?.profile ? profileAdapters.get(destination.profileId) : undefined
    if (selectedAdapter !== observedReviewer) {
      stopObservingReviewer?.()
      observedReviewer = selectedAdapter
      stopObservingReviewer = selectedAdapter?.subscribeDiscoveryChanges(() => {
        for (const sessionId of controlSubscribers.keys()) controlsChanged(sessionId)
      })
    }
    let reviewChanged = false
    for (const adapter of profileAdapters.values())
      if (adapter.configureApprovalReview(reviewEnabled, devinModel, destination, highRiskAction)) reviewChanged = true
    if (reviewChanged) for (const sessionId of controlSubscribers.keys()) controlsChanged(sessionId)
  }
  refreshConfig()
  ready.resolve()
  if (sidecar !== undefined)
    installInheritedModelSelection(ctx, (provider) => {
      const id = acpAgentIdFromRoute(provider)
      return id === undefined ? undefined : profileAdapters.get(id)
    })
  ctx.on('loader/volatile-update', refreshConfig)

  return {
    ready: ready.promise,
    agents: () => new Map(Object.entries(agents)),
    resolveRoute(provider: string): AcpResolvedAgent | undefined {
      const id = acpAgentIdFromRoute(provider)
      if (id === undefined) return undefined
      const config = activeAgents[id]
      if (config === undefined) return undefined
      // 运行时身份由消费方经 effectiveRuntimeOf(id, config) 解析
      // （runtime 字段优先、id 回退），不随解析结果复制一份
      return { id, config }
    },
  }
}
