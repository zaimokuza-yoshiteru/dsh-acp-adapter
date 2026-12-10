/** Host services available to the ACP Remote endpoints. */
import type { AcpReviewHistoryPage } from '../contract/review-history.ts'
import type { AcpCreatedAgentSession } from '../contract/created-agent-session.ts'
import type { AcpProbeSnapshotLike } from './provider-health.ts'
import type { AcpHandoffCommand, AcpHandoffTarget, AcpHandoffView } from '../contract/handoff.ts'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import type { AcpAgentConfig } from '../domain/session/agent-config.ts'
import type { AcpSessionContinuityState } from '../runtime/session/continuity.ts'
import type { SubprocessSeamResolution } from '../runtime/process/subprocess.ts'
import type {
  AcpStorageView,
  AcpApprovalChildView,
  AcpTeamMemberView,
  AcpTeamInteractionView,
  DelegationInteraction,
  AcpTeamMemberModelsView,
  AcpRecoveryView,
  AcpHostVersionMismatchView,
  AcpAuditTimelineEntry,
  AcpActivityFilterView,
  AcpActivityView,
  AcpAgentSessionSnapshotView,
  AcpAgentSessionOptionWrite,
} from '../contract/remote.ts'

export interface AcpProbeCacheLike {
  probeSnapshot(routeId: string): AcpProbeSnapshotLike | undefined
  invalidateProbe(routeId: string): void
  /** 触发一次重探（结果落缓存）；reject = 探测失败（失败条目已落缓存）。 */
  listModels(routeId: string): Promise<unknown>
}

export interface AcpHealthRegistryLike {
  agents(): ReadonlyMap<string, AcpAgentConfig>
  readonly registeredProviders?: () => readonly string[]
  readonly switchableProviders?: () => readonly string[]
  readonly registeredProviderGenerations?: () => Readonly<Record<string, string>>
  /** Resolve the registered profile adapter that owns this route's probe cache. */
  readonly probeCacheFor: (profileId: string) => AcpProbeCacheLike | undefined
  /** Publish settled explicit checks through the native model registry. */
  readonly modelsChanged?: (profileIds: readonly string[]) => void
}

export interface AcpRecoveryAdapterLike {
  retryOriginal(sessionId: string): Promise<void>
  rebindBlank(sessionId: string): Promise<void>
}

export interface AcpAgentSessionControlLike {
  subscribeDiscoveryChanges?(listener: () => void): () => void
  firstTurnControls?(sessionId: string): AcpAgentSessionSnapshotView | undefined
  setFirstTurnOption?(
    sessionId: string,
    choice: AcpAgentSessionOptionWrite | null,
    authorized: () => boolean,
    expectedRevision: number | undefined,
  ): AcpAgentSessionSnapshotView
  setTeamMemberMode?(sessionId: string, modeId: string): Promise<AcpAgentSessionSnapshotView>
  agentSessionSnapshot(sessionId: string): Promise<AcpAgentSessionSnapshotView>
  setAgentSessionOption(
    sessionId: string,
    request: AcpAgentSessionOptionWrite,
    canSelectModel?: () => boolean,
    signal?: AbortSignal,
  ): Promise<AcpAgentSessionSnapshotView>
}

export interface AcpRemoteServiceDeps {
  storage?: {
    status(): AcpStorageView
    schedule(enabled: boolean): AcpStorageView
  }
  /** Returns only allowlisted review facts from the current session’s durable ledger. */
  recentApprovalReviews?: (sessionId: string, beforeSeq?: number) => Promise<AcpReviewHistoryPage>
  createdSessions?: (source: string) => readonly AcpCreatedAgentSession[]
  selectBlankSessionModel?: (id: string, target: AcpHandoffTarget, authorize: () => void) => Promise<void>
  restoreHandoffSource?: (
    id: string,
    source: AcpHandoffTarget,
    target: AcpHandoffTarget,
    authorize: () => void,
  ) => Promise<void>
  /** Read the identity initialized by the Sidecar owner; this callback never writes it. */
  nativeForkScope?: () => string
  nativeForkUnsupported?: (sessionId: string, atSeq: number) => Promise<boolean>
  handoff?: (
    sessionId: string,
    command: AcpHandoffCommand,
    authorize: (sessionId: string) => void,
    principal?: Principal,
  ) => Promise<AcpHandoffView | null>
  /** Accept an explicit source only after the native child prefix is verified. */
  nativeFork?: (sessionId: string, sourceSessionId: string, atSeq: number) => Promise<void>
  retryModelSwitchInput?: (
    sessionId: string,
    failureSeq: number,
    principal: Principal | undefined,
    authorized: () => boolean,
    signal: AbortSignal,
    canSelectModel?: () => boolean,
  ) => Promise<void>
  /** Live runtime ownership; deliberately accepts native as well as ACP parents. */
  approvalChildren?: (parent: string) => readonly AcpApprovalChildView[] | Promise<readonly AcpApprovalChildView[]>
  teamManagement?: {
    readInteraction?(lead: string): AcpTeamInteractionView | null
    setInteraction?(lead: string, interaction: DelegationInteraction | null): Promise<AcpTeamInteractionView>
    /** Internal resource ancestry; Remote filters it before exposing each member. */
    members(
      lead: string,
      canRead?: (id: string) => boolean,
    ): Promise<readonly (AcpTeamMemberView & { readonly resourcePath: readonly string[] })[]>
    models?(lead: string, member: string): Promise<AcpTeamMemberModelsView>
    selectModel?(lead: string, member: string, model: string, authorize?: () => void): Promise<AcpTeamMemberModelsView>
  }

  /** Registry：agent 列表 + probe 缓存（快照/刷新）。 */
  registry: AcpHealthRegistryLike
  /**
   * 宿主结构门事实（；缺省恒 true）：health 行的五态 `state` 字段在
   * 结构门未通过时归 `incompatible`。生产接线由 host composition 以公开宿主
   * 服务组装（remote 层不依赖宿主私有实现
   * ——test/contracts/architecture.spec.ts 白名单）。
   */
  hostCompatible?: () => boolean
  /** Exact Host version this adapter is built for versus the running one; absent when they agree or cannot be read. */
  hostVersion?: () => AcpHostVersionMismatchView | undefined
  /** 可执行存在性检查；缺省 `seam.resolveExecutable`（seam 缺席时恒 false）。 */
  checkExecutable?: (command: string, searchEnv: Record<string, string>, signal: AbortSignal) => Promise<boolean>
  /** 版本查询；缺省经 seam 的 `<command> --version` 尽力而为（seam 缺席时恒 null）。 */
  queryVersion?: (command: string, searchEnv: Record<string, string>, signal: AbortSignal) => Promise<string | null>
  /**
   * 加载期解析的 subprocess seam（host composition 注入）。
   * 仅驱动两个缺省实现：ok 时 checkExecutable=resolveExecutable 预检、
   * queryVersion=经 seam spawn `<command> --version`；缺席/未接线时缺省实现
   * fail closed（false / null）。显式注入的 checkExecutable/queryVersion 不受
   * 本字段影响。
   */
  subprocess?: SubprocessSeamResolution
  /**
   * 活体 ACP 会话的连续性清单（health 视图 `liveSessions` 字段的数据源）。
   * 可选；未接线时该字段归 null，区别于明确读取后没有活体会话的空数组。
   * 当前 provider composition 不接线此清单。
   */
  listLiveSessions?: () => readonly { readonly sessionId: string; readonly continuity: AcpSessionContinuityState }[]
  /**
   * `backendOf` 的 backend 事实源（缺席时 backendOf 响亮拒绝——未接线
   * 不冒充 blank）。生产接线 = host composition：
   * - `readBindingProvider`：sidecar 最新 binding 的 provider（ok 且语义门槛
   *   通过）；无记录/读取失败/outdated 归 undefined（binding 读取失败非权威，
   *   与 resume 的 readBindingFor 同款容错）；
   * - `peekHeaderProvider`：日志末条 request/header 的 provider（只读
   *   inspect 窥测，resume 同款手法）；会话存在但无 header 归 undefined，
   *   会话不存在/日志不可读/无持久化后端则 throw；
   * - `hasLiveAgent`：任意 backend 的活体 agent 在场判定（session 存在性证据）。
   */
  backendFacts?: {
    readonly readBindingProvider: (sessionId: string) => Promise<string | undefined>
    readonly peekHeaderProvider: (sessionId: string) => Promise<string | undefined>
    readonly hasLiveAgent: (sessionId: string) => boolean
  }
  /**
   * `boundSessions` 的 binding 计数源（删除确认提示；缺席时 boundSessions
   * 响亮拒绝——未接线不冒充 0）。生产接线 = host composition 以
   * sidecar.listBindings 按 provider 过滤计数（只读）。
   */
  bindingFacts?: {
    readonly countBoundSessions: (provider: string) => Promise<number>
    readonly listBoundProviders?: () => Promise<readonly string[]>
  }
  /** Durable recovery state used when a session is not currently live. */
  recoveryStateStore?: {
    readonly waitStage?: (sessionId: string) => AcpRecoveryView['waitStage']
    readonly read: (sessionId: string) => Promise<AcpRecoveryView | undefined>
  }
  /** Resolves the ACP profile adapter named by a durable binding. */
  recoveryAdapter?: (provider: string) => AcpRecoveryAdapterLike | undefined
  /** Resolves only the new per-profile provider control surface. */
  agentSessionControl?: (provider: string) => AcpAgentSessionControlLike | undefined
  /** A real host session may subscribe before its first ACP binding exists. */
  agentSessionChanges?: {
    readonly canRead: (sessionId: string) => boolean | Promise<boolean>
    readonly subscribe: (sessionId: string, changed: () => void) => () => void
  }
  /** Host-projected, bounded sidecar rows. Raw persistence payloads stay host-side. */
  auditTimeline?: {
    readonly list: (
      sessionId: string,
      afterSeq: number,
      limit: number,
      throughSeq?: number,
    ) => Promise<readonly AcpAuditTimelineEntry[]>
    readonly hasMore: (sessionId: string, seq: number, throughSeq?: number) => Promise<boolean>
    readonly head: (sessionId: string) => Promise<number>
    readonly scanPage: (
      sessionId: string,
      afterSeq: number,
      limit: number,
      throughSeq: number,
    ) => Promise<{
      readonly entries: readonly AcpAuditTimelineEntry[]
      readonly scannedThrough: number
      readonly scannedRecords: number
      readonly unreadableRecords: number
      readonly hasMore: boolean
    }>
  }
  /** Host-owned ACP activity journal. All reads are bounded and session-scoped;
   * raw sidecar handles never cross the Remote boundary. */
  activityTimeline?: {
    readonly snapshotPage: (
      sessionId: string,
      throughRevision: number,
      afterActivityId: string | undefined,
      limit: number,
    ) => Promise<readonly AcpActivityView[]>
    readonly snapshot: (
      sessionId: string,
      limit: number,
      filter?: AcpActivityFilterView,
    ) => Promise<readonly AcpActivityView[]>
    readonly page: (
      sessionId: string,
      afterRevision: number,
      limit: number,
      filter?: AcpActivityFilterView,
      throughRevision?: number,
    ) => Promise<readonly AcpActivityView[]>
    readonly head: (sessionId: string, filter?: AcpActivityFilterView) => Promise<number>
    /** Delivers each committed revision at most once and in ascending revision order. */
    readonly subscribe?: (
      sessionId: string,
      filter: AcpActivityFilterView | undefined,
      subscriber: (activity: AcpActivityView) => void,
    ) => () => void
  }
  /** Authorizes a client-facing activity read against the current DSH session.
   * Missing authorization is fail-closed; it is never inferred from a string id. */
  activityAccess?: (sessionId: string) => boolean | Promise<boolean>
  /** Shared strict gate for audit and activity reads; production uses durable ownership only. */
  ownedSessionReadGate?: (sessionId: string) => boolean | Promise<boolean>
  /** Strict decision for the live activity stream, including its initial binding race. */
  activityReadStatus?: (
    sessionId: string,
  ) => 'owned' | 'binding-pending' | 'denied' | Promise<'owned' | 'binding-pending' | 'denied'>
  projectedSubagentIds?: () => Promise<readonly string[]>
  /** Whether the DSH durable attachment service is mounted for ACP image input. */
  imageInputAvailable?: boolean
}

export interface ResolvedDeps {
  readonly nativeForkScope: AcpRemoteServiceDeps['nativeForkScope']
  readonly nativeForkUnsupported: AcpRemoteServiceDeps['nativeForkUnsupported']
  readonly handoff: AcpRemoteServiceDeps['handoff']
  readonly selectBlankSessionModel: AcpRemoteServiceDeps['selectBlankSessionModel']
  readonly restoreHandoffSource: AcpRemoteServiceDeps['restoreHandoffSource']
  readonly nativeFork: AcpRemoteServiceDeps['nativeFork']
  readonly retryModelSwitchInput: AcpRemoteServiceDeps['retryModelSwitchInput']
  readonly approvalChildren: AcpRemoteServiceDeps['approvalChildren']
  readonly teamManagement: AcpRemoteServiceDeps['teamManagement']

  readonly registry: AcpHealthRegistryLike
  readonly hostCompatible: () => boolean
  readonly hostVersion: () => AcpHostVersionMismatchView | undefined
  readonly checkExecutable: NonNullable<AcpRemoteServiceDeps['checkExecutable']>
  readonly queryVersion: NonNullable<AcpRemoteServiceDeps['queryVersion']>
  /** 缺省 null（host 未接线时视图如实不带活体会话连续性清单）。 */
  readonly listLiveSessions:
    (() => readonly { readonly sessionId: string; readonly continuity: AcpSessionContinuityState }[]) | null
  /** 缺省 null（backendOf 未接线时响亮拒绝，不冒充 blank）。 */
  readonly backendFacts: NonNullable<AcpRemoteServiceDeps['backendFacts']> | null
  /** 缺省 null（boundSessions 未接线时响亮拒绝，不冒充 0）。 */
  readonly bindingFacts: NonNullable<AcpRemoteServiceDeps['bindingFacts']> | null
  readonly recoveryStateStore: NonNullable<AcpRemoteServiceDeps['recoveryStateStore']> | null
  readonly recoveryAdapter: NonNullable<AcpRemoteServiceDeps['recoveryAdapter']> | null
  readonly agentSessionControl: NonNullable<AcpRemoteServiceDeps['agentSessionControl']> | null
  readonly agentSessionChanges: NonNullable<AcpRemoteServiceDeps['agentSessionChanges']> | null
  readonly auditTimeline: NonNullable<AcpRemoteServiceDeps['auditTimeline']> | null
  readonly activityTimeline: NonNullable<AcpRemoteServiceDeps['activityTimeline']> | null
  readonly ownedSessionReadGate: NonNullable<AcpRemoteServiceDeps['ownedSessionReadGate']> | null
  readonly activityReadStatus: NonNullable<AcpRemoteServiceDeps['activityReadStatus']> | null
  readonly projectedSubagentIds: NonNullable<AcpRemoteServiceDeps['projectedSubagentIds']> | null
  readonly imageInputAvailable: boolean
  readonly localAiReview: boolean
}
