/** Agent discovery, executable checks, and settings-scoped diagnostics. */
import type { ResolvedDeps } from './dependencies.ts'
import type { RemoteAccess } from './access.ts'
import { acpRemoteFailure, badRequest } from './errors.ts'
import { probeRow, reasoningGroups, sharedProviderStatus } from './provider-health.ts'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { acpRouteId, ACP_AGENT_ID_PATTERN, retiredAgentReason } from '../domain/session/agent-config.ts'
import { cliReviewer, matchesReviewer, reviewModelValidators } from '../contract/review-cli.ts'
import { acpModelSelection } from '../contract/model-selection.ts'
import { reviewIdentity } from '../domain/session/review-identity.ts'
import { profileLaunchIdentityHash, profileLauncher } from '../domain/session/launch-fingerprint.ts'
import { windowsAgentCommand } from '../runtime/process/windows-npm-launch.ts'
import { acpProbeConfigKey, catalogIdOf } from '../domain/session/agent-config.ts'
import { registryVersionOf } from '../domain/session/registry-versions.ts'
import { deriveAcpAgentState } from '../domain/session/agent-state.ts'
import type {
  AcpHealthView,
  AcpHealthRequest,
  AcpLiveSessionContinuity,
  AcpProviderHealth,
} from '../contract/remote.ts'

export class AgentHealth {
  private readonly healthLifetime = new AbortController()
  private readonly versionQueries = new Set<Promise<string | null>>()

  constructor(
    private readonly resolved: Pick<
      ResolvedDeps,
      | 'registry'
      | 'hostCompatible'
      | 'localAiReview'
      | 'subprocess'
      | 'checkExecutable'
      | 'queryVersion'
      | 'imageInputAvailable'
      | 'listLiveSessions'
      | 'hostVersion'
    >,
  ) {}

  async close(): Promise<void> {
    this.healthLifetime.abort()
    await Promise.allSettled(this.versionQueries)
  }

  private async readVersion(command: string | string[], searchEnv: Record<string, string>, signal: AbortSignal) {
    const query = this.resolved.queryVersion(command, searchEnv, signal)
    this.versionQueries.add(query)
    try {
      return await query
    } finally {
      this.versionQueries.delete(query)
    }
  }

  /**
   * 全部 provider 的健康行（executable/version/probe 快照收窄透传 + 五态
   * `state`）+ 沙箱/指标/活体会话连续性事实。`request.recheck === true` 时重探：
   * `agentId` 在场只检查并返回该 provider，缺席检查并返回全部。这样卡片操作
   * 不会为无关 Agent 运行 executable/version/protocol probe；缺省只读缓存视图
   * （面板打开不 spawn probe）。
   */

  async health(
    access: RemoteAccess,
    principal: Principal | undefined,
    request?: AcpHealthRequest,
  ): Promise<AcpHealthView> {
    const signal = this.healthLifetime.signal
    signal.throwIfAborted()
    const { registry } = this.resolved
    const allEntries = [...registry.agents().entries()].sort(([left], [right]) => left.localeCompare(right))
    // 五态派生的宿主结构门输入（每行共享同一事实；deps 缺省恒 true）
    const hostCompatible = this.resolved.hostCompatible()
    const recheck = request?.recheck === true
    const authorizeRecheck = () => {
      if (recheck && !access.canManageSettings(principal))
        throw acpRemoteFailure('user-rejected', 'Host settings access is required to recheck an Agent.')
    }
    authorizeRecheck()
    const targetAgentId = request?.agentId
    if (request?.afterSave && (!recheck || targetAgentId === undefined))
      throw badRequest('dsh-acp: afterSave requires a targeted Agent check')
    if (targetAgentId !== undefined) {
      if (!recheck) throw badRequest('dsh-acp: health agentId requires recheck=true')
      if (!ACP_AGENT_ID_PATTERN.test(targetAgentId)) {
        throw badRequest(`dsh-acp: invalid health agent id ${JSON.stringify(targetAgentId)}`)
      }
      if (!allEntries.some(([id]) => id === targetAgentId)) {
        throw badRequest(`dsh-acp: unknown ACP agent ${JSON.stringify(targetAgentId)}`)
      }
    }
    const entries = targetAgentId === undefined ? allEntries : allEntries.filter(([id]) => id === targetAgentId)
    // A profile may change during discovery, PATH lookup or a sibling's check.
    // A reinstall of even the same launcher also retires the previous generation.
    const generations = recheck ? registry.registeredProviderGenerations?.() : undefined
    const launches = new Map<string, string>()
    const current = (
      id: string,
      agents = registry.agents(true),
      latest = registry.registeredProviderGenerations?.(),
    ) => {
      const profile = agents.get(id)
      const route = acpRouteId(id)
      return (
        profile &&
        latest?.[route] === generations?.[route] &&
        launches.get(id) === profileLaunchIdentityHash(id, profile)
      )
    }
    let providers: AcpProviderHealth[] = await Promise.all(
      entries.map(async ([id, config]) => {
        if (retiredAgentReason(id, config) !== undefined) {
          return {
            id,
            name: config.name,
            command: config.command,
            args: [...config.args],
            loginHint: null,
            executable: false,
            version: null,
            probe: { status: 'never', at: null },
            state: 'unavailable',
            unavailableReason: 'agent-retired',
          }
        }
        // The model picker and Settings health must address the same
        // registered profile adapter. A detached top-level stub would create
        // a second cache and can report a different readiness result.
        const probeCache = registry.probeCacheFor(id)
        if (probeCache === undefined) {
          return {
            id,
            name: config.name,
            command: config.command,
            args: [...config.args],
            loginHint: config.loginHint ?? null,
            executable: false,
            version: null,
            probe: { status: 'never', at: null },
            state: deriveAcpAgentState(hostCompatible, undefined),
          }
        }
        if (recheck) {
          launches.set(id, profileLaunchIdentityHash(id, config))
          const routeId = acpRouteId(id)
          // A saved configuration and the model picker share the same keyed discovery.
          // A manual re-check also retries a still-fresh authentication failure.
          if (!request?.afterSave) probeCache.invalidateProbe(routeId)
          await probeCache.listModels(routeId).catch(() => undefined)
          signal.throwIfAborted()
          authorizeRecheck()
        }
        // Opening Settings is a read-only cache view: resolving PATH is
        // side-effect free, while `--version` is a subprocess and therefore
        // belongs exclusively to an explicit recheck. Never make a panel
        // mount spawn an ACP process (or a version helper).
        const searchEnv = Object.fromEntries(
          Object.entries(config.env).filter(([name]) => /^(?:PATH|PATHEXT)$/i.test(name)),
        )
        const { subprocess, checkExecutable } = this.resolved
        const launcher = profileLauncher(id, config)
        const command =
          launcher.pin && subprocess.ok && subprocess.seam.localExecution
            ? await windowsAgentCommand(launcher, searchEnv, subprocess.seam, signal).catch(() => null)
            : config.command
        const executable = !!command && (Array.isArray(command) || (await checkExecutable(command, searchEnv, signal)))
        signal.throwIfAborted()
        authorizeRecheck()
        // Read progress and outcome together after the asynchronous PATH lookup.
        // Keep the last settled result across TTL expiry, but never across launch keys.
        const route = acpRouteId(id)
        const key = acpProbeConfigKey(config)
        const snapshot = probeCache.probeSnapshot(route)
        const matchingSnapshot = snapshot?.key === key ? snapshot : undefined
        const checking = probeCache.probeInFlight?.(route, key)
        const result = matchingSnapshot?.result
        const cachedAgentVersion = result?.kind === 'ok' ? result.agentInfo?.version?.trim() || null : null
        const version =
          cachedAgentVersion ??
          (recheck && executable && current(id) ? await this.readVersion(command, searchEnv, signal) : null)
        // Readiness is the last completed outcome for this exact configuration.
        // Runtime consumers independently re-probe after their bounded TTL.
        // 版本参考共用同一绑定事实：runtime 绑定 → catalogIdOf → 快照
        // version；普通 profile 按 agent id 直查。
        const referenceVersion = registryVersionOf(catalogIdOf(id, config))
        const candidate = cliReviewer(id, config)
        const reviewModels =
          candidate &&
          this.resolved.localAiReview &&
          hostCompatible &&
          executable &&
          result?.kind === 'ok' &&
          matchesReviewer(candidate, result.agentInfo)
            ? result.models.flatMap((model) => {
                const selected = acpModelSelection(model.id)
                const validModel = reviewModelValidators[candidate]
                return selected.kind === 'declared-model' && validModel(selected.value)
                  ? [{ id: selected.value, name: model.name || selected.value }]
                  : []
              })
            : undefined
        const identity = reviewModels?.length ? reviewIdentity(id, config) : undefined
        return {
          id,
          name: config.name,
          command: config.command,
          args: [...config.args],
          loginHint: config.loginHint ?? null,
          executable,
          version,
          ...(checking && { checking: true as const }),
          probe: probeRow(matchingSnapshot, referenceVersion, this.resolved.imageInputAvailable),
          ...(result?.kind === 'ok' &&
            access.canManageSettings(principal) && { reasoningGroups: reasoningGroups(result) }),
          ...(identity ? { reviewIdentity: identity } : {}),
          ...(reviewModels && candidate !== 'devin' && candidate !== 'opencode' ? { reviewModels } : {}),
          ...(reviewModels && candidate === 'devin' ? { devinReviewModels: reviewModels } : {}),
          ...(reviewModels && candidate === 'opencode' ? { openCodeReviewModels: reviewModels } : {}),
          state: deriveAcpAgentState(hostCompatible, matchingSnapshot?.result),
        }
      }),
    )
    signal.throwIfAborted()
    authorizeRecheck()
    if (recheck) {
      const agents = registry.agents(true)
      const latest = registry.registeredProviderGenerations?.()
      providers = providers.filter(({ id }) => !launches.has(id) || current(id, agents, latest))
      const checked = providers.map(({ id }) => id).filter((id) => launches.has(id))
      if (checked.length) registry.modelsChanged?.(checked)
    }
    const liveSessions: AcpLiveSessionContinuity[] | null =
      this.resolved.listLiveSessions === null
        ? null
        : this.resolved
            .listLiveSessions()
            .filter((entry) => access.callerCanReadSession(entry.sessionId))
            .map((entry) => ({ sessionId: entry.sessionId, continuity: entry.continuity }))
    const nativeReviewCatalogs =
      hostCompatible && this.resolved.localAiReview && !targetAgentId && access.canManageSettings(principal)
        ? await registry.nativeReviewCatalogs?.().catch(() => undefined)
        : undefined
    signal.throwIfAborted()
    authorizeRecheck()
    const hostVersion = this.resolved.hostVersion()
    return {
      ...(nativeReviewCatalogs?.length && access.canManageSettings(principal) && { nativeReviewCatalogs }),
      providers: access.canManageSettings(principal) ? providers : providers.map(sharedProviderStatus),
      liveSessions,
      ...(this.resolved.localAiReview ? {} : { localReviewUnavailable: true as const }),
      ...(hostVersion === undefined
        ? {}
        : { hostVersion: { required: hostVersion.required, running: hostVersion.running } }),
    }
  }
}
