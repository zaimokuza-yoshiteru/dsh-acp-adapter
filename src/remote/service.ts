/**
 * dshAcp Remote service。
 *
 * 登录遵循 external-login-only：用户只在 Agent 自带 CLI 中登录，面板仅展示
 * 探针状态和 loginHint。ACP 会话的控制面只通过 host-owned recovery/session-control 方法暴露；模型选择、
 * 权限和 elicitation 仍由 DSH 原生面或 host handler 处理。公开方法为 health、
 * backendOf、boundSessions、audit/activity timeline、recovery 和 agent session controls。
 * 所有调用都走宿主 typed Remote，不保留手写 HTTP 写旁路。
 *
 * 边界形态：
 * - `AcpRemoteService extends TypertRemoteService`（`super(ctx, 'dshAcp')`），方法
 *   以 `@Remote` 标注；strict descriptor/zod codec 由构建期
 *   `scripts/gen-typert.ts` 生成（lib/typert.host.{js,d.ts} +
 *   lib/typert.remote-client.{js,d.ts}），host 侧经 typert-loader 自动注册进
 *   `ctx.typert`，client 侧 `ctx.remote.$mount(contribution)` 挂载。
 * - wire 类型全部来自 src/contract/remote.ts 的收窄 contract（SDK v1 类型的
 *   `_meta: Record<string, unknown>` 过不了 strict boundary，且 client 本就只
 *   消费收窄字段）；SDK → contract 的显式映射在本文件（数据最小化：auth 的
 *   vars/env 键名、config option 的 `_meta` 不过线）。
 * - 会话身份只使用 JSON `sessionId: string` 参数；backend/recovery 由 Host 的
 *   binding、request header 与 recovery store 提供，不暴露 Agent 控制对象。
 * - 错误纪律：业务失败统一映射为 `dsh-acp/*` `RemoteError`，保留稳定的
 *   category 以及 ACP kind/correlationId；参数错误使用 Gateway 公共
 *   `gateway/bad-request`。Gateway 将 typed code/details 原样送到 Client，
 *   不再把可判别的 ACP 失败折叠为 `gateway/internal`。
 *
 * Subprocess seam（不变）：两个缺省实现（可执行预检 / `<command> --version`）
 * 全经宿主公共 seam `ctx.subprocess` 的解析产物（deps.subprocess 注入）——
 * 本模块不触碰 `node:child_process`。seam 缺席时缺省实现 fail closed：
 * executable=false、version=null。
 *
 * 本包 tsconfig 用 `types: []`（不含 node 全局类型）；本文件是 host 侧
 * 子进程模块，经下方 triple-slash reference 显式引入 @types/node
 * （src/protocol/v1/connection.ts 同款先例），不改动共享 tsconfig。
 * @module @zaimokuza/dsh-acp-adapter/remote/service
 */

/// <reference types="node" />

import os from 'node:os'
import type { AcpCreatedAgentSession } from '../contract/created-agent-session.ts'
import { AccountUsageService } from './account/service.ts'
import type { AcpHandoffCommand, AcpHandoffTarget, AcpHandoffView } from '../contract/handoff.ts'
import type { AcpAccountUsageView } from '../contract/account-usage.ts'
import type { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { Remote, RemoteError, TypertRemoteService, principalOf, type Principal } from '@deepseek-ai/dsh-typert-protocol'
import { SessionId } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type * as acp from '@agentclientprotocol/sdk'
import {
  acpAgentIdFromRoute,
  acpRouteId,
  ACP_AGENT_ID_PATTERN,
  retiredAgentReason,
} from '../domain/session/agent-config.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from '../contract/config-options.ts'
import { isDevinReviewModel } from '../contract/devin-review.ts'
import { isOpenCodeReviewModel } from '../contract/opencode-review.ts'
import { approvalReviewAgent, supportsLocalApprovalReview } from '../contract/approval-review.ts'
import { reviewPeerStatus } from '../contract/review-peer.ts'
import { acpModelSelection, isAcpModelRouteWithinBounds } from '../contract/model-selection.ts'
import { profileLaunchIdentityHash } from '../domain/session/launch-fingerprint.ts'
import { acpProbeConfigKey, acpVersionCompatibility, catalogIdOf } from '../domain/session/agent-config.ts'
import { registryVersionOf } from '../domain/session/registry-versions.ts'
import type { AcpAgentConfig } from '../domain/session/agent-config.ts'
import type { AcpErrorCategory } from '../protocol/v1/types.ts'
import { deriveAcpAgentState } from '../domain/session/agent-state.ts'
import { acpCapabilityMatrix } from '../domain/policy/capability-matrix.ts'
import type { AcpSessionContinuityState } from '../runtime/session/continuity.ts'
import { ACP_SUBPROCESS_UNAVAILABLE_MESSAGE } from '../runtime/process/subprocess.ts'
import { waitWithin } from '../runtime/process/timeout.ts'
import { stopSubprocess } from '../runtime/process/cleanup.ts'
import type { AcpSubprocessHandle, SubprocessSeam, SubprocessSeamResolution } from '../runtime/process/subprocess.ts'
import { AcpClientError } from '../protocol/v1/errors.ts'
import { AcpNativeForkError } from '../domain/session/native-fork-error.ts'
import { matchesDiagnosticView } from '../contract/diagnostics.ts'
import type {
  AcpApprovalChildView,
  AcpTeamMemberView,
  AcpTeamMemberModelsView,
  AcpAuthMethod,
  AcpBackendState,
  AcpBoundSessionsView,
  AcpCapabilityFacts,
  AcpRecoveryView,
  AcpRecoveryFrame,
  AcpHealthView,
  AcpHostVersionMismatchView,
  AcpHealthRequest,
  AcpLiveSessionContinuity,
  AcpProbeCleanupView,
  AcpProviderHealth,
  AcpAuditTimelinePage,
  AcpAuditTimelineEntry,
  AcpDiagnosticView,
  AcpActivityFilterView,
  AcpActivityPageView,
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

/** `<command> --version` 尽力而为的短超时（毫秒）。 */
const DEFAULT_VERSION_PROBE_TIMEOUT_MS = 3_000

type AcpRemoteErrorCode = `dsh-acp/${AcpErrorCategory}`

function acpRemoteError(error: AcpClientError): RemoteError<AcpRemoteErrorCode> {
  return new RemoteError(
    `dsh-acp/${error.category}`,
    error.message,
    {
      kind: error.kind,
      correlationId: error.correlationId,
    },
    { cause: error },
  )
}

function acpRemoteFailure(
  category: AcpErrorCategory,
  message: string,
  cause?: unknown,
): RemoteError<AcpRemoteErrorCode> {
  return new RemoteError(
    `dsh-acp/${category}`,
    message,
    {
      kind: null,
      correlationId: null,
    },
    cause === undefined ? undefined : { cause },
  )
}

function badRequest(message: string): RemoteError<'gateway/bad-request'> {
  return new RemoteError('gateway/bad-request', message, {})
}

async function preserveAcpFailure<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (error) {
    if (error instanceof AcpClientError) throw acpRemoteError(error)
    if (error instanceof LlmError && error.code === 'ACP_MODEL_SWITCH_UNAVAILABLE')
      throw new RemoteError(
        'dsh-acp/model-switch-unavailable',
        error.message,
        { reason: 'existing-session' },
        { cause: error },
      )
    throw error
  }
}

// ---------- SDK → contract 收窄映射（数据最小化； strict boundary 前提） ----------

/**
 * 把 initialize 响应的 `AgentCapabilities` 实际值归一化为展示事实；
 * 未握手/未广告（undefined/null）归 null（UI 显示「未知」，绝不编造）。
 */
function capabilityFactsOf(caps: acp.AgentCapabilities | null | undefined): AcpCapabilityFacts | null {
  if (caps === undefined || caps === null) return null
  return {
    loadSession: caps.loadSession === true,
    sessionList: caps.sessionCapabilities?.list != null,
    sessionClose: caps.sessionCapabilities?.close != null,
    sessionDelete: caps.sessionCapabilities?.delete != null,
    promptImage: caps.promptCapabilities?.image === true,
    promptAudio: caps.promptCapabilities?.audio === true,
    promptEmbeddedContext: caps.promptCapabilities?.embeddedContext === true,
    mcpHttp: caps.mcpCapabilities?.http === true,
    mcpSse: caps.mcpCapabilities?.sse === true,
  }
}

/** AuthMethod → 收窄三键（每个变体都有 id/name/description；vars/args/env/_meta 不过线）。 */
function contractAuthMethodOf(method: acp.AuthMethod): AcpAuthMethod {
  return {
    id: method.id,
    name: method.name,
    ...(method.description === undefined ? {} : { description: method.description }),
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

// ---------- 依赖注入面（接线；测试给假） ----------

/**
 * Probe-cache face the health method uses
 * （`AcpStubAdapter.probeSnapshot/invalidateProbe/listModels` 结构面；ok 分支的
 * authMethods 现在随缓存保留、过线前收窄）。`listModels` 是「重新检查」
 * （收尾）的重探触发器：失败同样落缓存（缓存的错误即失败事实），调用方
 * catch 后读新快照。
 */
export interface AcpProbeCacheLike {
  probeSnapshot(routeId: string): AcpProbeSnapshotLike | undefined
  invalidateProbe(routeId: string): void
  /** 触发一次重探（结果落缓存）；reject = 探测失败（失败条目已落缓存）。 */
  listModels(routeId: string): Promise<unknown>
}

/**
 * llm-stub 探针缓存条目的结构面（key 配置哈希 + at 时间戳 + 成功/失败分支；
 * SDK 原值，出栈前收窄）。设置页只接受 key 与当前配置的
 * `acpProbeConfigKey` 相等的最后一次明确结果；这里不套模型目录缓存 TTL，
 * 避免把“上次检查成功”在 10 分钟后错误降成“从未探测”。模型目录仍由
 * llm-stub 的 `acpProbeFresh` 执行 ok 10min / error 30s 的运行时缓存策略。
 * ok 分支的 cleanup/capabilityHash 是
 * 新增——旧条目（或测试夹具）缺席时 health 行如实归 null。
 */
export interface AcpProbeSnapshotLike {
  readonly key: string
  readonly at: number
  readonly result:
    | {
        readonly kind: 'ok'
        readonly models: readonly { readonly id: string; readonly name?: string }[]
        readonly authMethods?: readonly acp.AuthMethod[]
        /** initialize 握手原值（现在随缓存保留；缺失时 health 行归 null）。 */
        readonly agentInfo?: acp.Implementation | null | undefined
        readonly agentCapabilities?: acp.AgentCapabilities | undefined
        /** probe 会话清理事实（缺席时 health 行归 null）。 */
        readonly cleanup?:
          { readonly close: string; readonly delete: string; readonly message?: string | undefined } | undefined
        /** initialize 握手能力的 sha256-16（缺席时 health 行归 null）。 */
        readonly capabilityHash?: string | undefined
        /** initialize 协商的协议版本（边界；缺席时 health 行归 null）。 */
        readonly protocolVersion?: number | undefined
      }
    | {
        readonly kind: 'error'
        readonly failureKind: string
        readonly error: { readonly message: string }
        /** probe 失败阶段（未标记时 health 行归 null）。 */
        readonly probePhase?: 'initialize' | 'session' | undefined
      }
}

/** Registry face: agent 列表 + probe 缓存（快照/刷新）。 */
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

/** Host-owned recovery verbs for the provider composition.  This deliberately
 * exposes no legacy Agent object or model/options surface. */
export interface AcpRecoveryAdapterLike {
  retryOriginal(sessionId: string): Promise<void>
  rebindBlank(sessionId: string): Promise<void>
}

/** New additive provider control seam. It never exposes the legacy Agent. */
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
  checkExecutable?: (command: string) => Promise<boolean>
  /** 版本查询；缺省经 seam 的 `<command> --version` 尽力而为（seam 缺席时恒 null）。 */
  queryVersion?: (command: string) => Promise<string | null>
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

// ---------- 缺省实现：executable / version（全经宿主 subprocess seam） ----------

/**
 * `<command> --version` 尽力而为：首行 stdout（空则 stderr 首行），截 200 字符；
 * 超时（terminate 升级，SIGKILL 必杀，不留孤儿）/spawn 失败/无输出 → null。
 * env 不传：provider 的 scrub 底座（去 credential 形名 + DSH_*，PATH/代理穿透）
 * 已够版本探针用，比旧「全量继承 process.env」更安全。
 */
async function acpQueryVersion(
  seam: SubprocessSeam,
  command: string,
  timeoutMs: number = DEFAULT_VERSION_PROBE_TIMEOUT_MS,
): Promise<string | null> {
  let handle: AcpSubprocessHandle
  try {
    handle = seam.spawn({
      argv: [command, '--version'],
      cwd: os.tmpdir(),
      // 超时后 terminate 的升级间隔：版本探针求快死，不铺 2s 的会话级礼貌窗口
      graceMs: VERSION_PROBE_TERM_GRACE_MS,
    })
  } catch {
    return null
  }
  const done = handle.done.catch((): null => null)
  const { stdin, stdout, stderr } = handle
  if (stdin === undefined || stdout === undefined || stderr === undefined) {
    // pipe/pipe/pipe 由窄化适配器固定；缺场 = 实现违约，收回进程按失败处理
    await stopSubprocess(handle, { eofGraceMs: 0, exitWaitMs: VERSION_PROBE_TERM_GRACE_MS * 2 })
    return null
  }
  stdin.on('error', () => {})
  let out = ''
  let err = ''
  stdout.setEncoding('utf8')
  stdout.on('data', (chunk: string) => {
    out += chunk
  })
  stderr.setEncoding('utf8')
  stderr.on('data', (chunk: string) => {
    err += chunk
  })
  try {
    stdin.end()
  } catch {
    // 对端抢跑退出不阻塞读取
  }
  const outcome = await waitWithin(done, timeoutMs)
  const gone = await stopSubprocess(handle, { eofGraceMs: 0, exitWaitMs: VERSION_PROBE_TERM_GRACE_MS * 2 })
  return !gone || outcome === undefined || outcome === null ? null : (firstLine(out) ?? firstLine(err))
}

/** 版本探针 terminate 的 SIGTERM → SIGKILL 升级间隔（毫秒）：探针求快死，不用会话级的 2s。 */
const VERSION_PROBE_TERM_GRACE_MS = 500

function firstLine(text: string): string | null {
  for (const raw of text.split('\n')) {
    const line = raw.trim()
    if (line !== '') return line.length > 200 ? line.slice(0, 200) : line
  }
  return null
}

// ---------- Remote service ----------

interface ResolvedDeps {
  readonly nativeForkScope: AcpRemoteServiceDeps['nativeForkScope']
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
  readonly checkExecutable: (command: string) => Promise<boolean>
  readonly queryVersion: (command: string) => Promise<string | null>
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

/**
 * dshAcp namespace 的 Remote service（构造即注册 cordis service，gateway 经
 * strict descriptor 找到实例并调用）。当前公开面：health/backendOf/boundSessions、
 * audit/activity timeline、recoverySnapshot/retryOriginal/rebindRecoveryBlank、
 * agentSessionSnapshot/setAgentSessionOption。
 * - `health()`                    ← GET /dsh-acp/health（provider 行 + 顶层
 *   健康快照；**密钥边界** 只回显 command/args/loginHint，
 * env 永不在响应里——钉版见 test/integration/host/health.spec.ts；每行携带五态
 *   `state`，派生规则见 src/domain/session/agent-state.ts）
 * - `recoverySnapshot(sessionId)` ←：读取 sidecar 的恢复闩锁，不解析旧 Agent
 * - `retryOriginal(sessionId)` ←：恢复原 ACP binding，不重发中断 prompt
 *
 * 全部依赖注入（{@link AcpRemoteServiceDeps}）；测试直接 new 实例驱动方法，
 * 不再经过 HTTP req/res 假件。
 */
export class AcpRemoteService extends TypertRemoteService {
  private readonly createdSessions: AcpRemoteServiceDeps['createdSessions']
  private readonly accounts: AccountUsageService
  private readonly resolved: ResolvedDeps
  private readonly recoveryOperations = new Set<string>()

  constructor(ctx: Context, deps: AcpRemoteServiceDeps) {
    super(ctx, 'dshAcp')
    // seam 解析产物只驱动缺省实现；显式注入的 deps 原样优先（测试全注入假实现）。
    const subprocess = deps.subprocess ?? { ok: false as const, message: ACP_SUBPROCESS_UNAVAILABLE_MESSAGE }
    this.createdSessions = deps.createdSessions
    this.accounts = new AccountUsageService(
      subprocess,
      () => deps.registry.agents(),
      process.platform,
      deps.registry.registeredProviderGenerations,
    )
    ctx.effect(() => () => this.accounts.close())
    this.resolved = {
      nativeForkScope: deps.nativeForkScope,
      handoff: deps.handoff,
      selectBlankSessionModel: deps.selectBlankSessionModel,
      restoreHandoffSource: deps.restoreHandoffSource,
      nativeFork: deps.nativeFork,
      retryModelSwitchInput: deps.retryModelSwitchInput,
      registry: deps.registry,
      approvalChildren: deps.approvalChildren,
      teamManagement: deps.teamManagement,
      // host 未接线结构门事实时按兼容处理（纯模块单测路径；生产恒注入）
      hostCompatible: deps.hostCompatible ?? (() => true),
      hostVersion: deps.hostVersion ?? (() => undefined),
      checkExecutable:
        deps.checkExecutable ??
        (subprocess.ok
          ? // `command -v` 等价物：宿主 seam 的 PATH 解析（Windows 含 PATHEXT 语义），零 spawn 副作用
            (command: string) =>
              subprocess.seam.resolveExecutable(command).then(
                () => true,
                () => false,
              )
          : () => Promise.resolve(false)),
      queryVersion:
        deps.queryVersion ??
        (subprocess.ok ? (command: string) => acpQueryVersion(subprocess.seam, command) : () => Promise.resolve(null)),
      listLiveSessions: deps.listLiveSessions ?? null,
      backendFacts: deps.backendFacts ?? null,
      bindingFacts: deps.bindingFacts ?? null,
      recoveryStateStore: deps.recoveryStateStore ?? null,
      recoveryAdapter: deps.recoveryAdapter ?? null,
      agentSessionControl: deps.agentSessionControl ?? null,
      agentSessionChanges: deps.agentSessionChanges ?? null,
      auditTimeline: deps.auditTimeline ?? null,
      activityTimeline: deps.activityTimeline ?? null,
      ownedSessionReadGate: deps.ownedSessionReadGate ?? deps.activityAccess ?? null,
      activityReadStatus: deps.activityReadStatus ?? null,
      projectedSubagentIds: deps.projectedSubagentIds ?? null,
      imageInputAvailable: deps.imageInputAvailable ?? false,
      localAiReview:
        subprocess.ok && subprocess.seam.localExecution === true && supportsLocalApprovalReview(process.platform),
    }
  }

  /** Create or reconcile an owner-initiated transfer without exposing unrestricted history. */
  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  async handoff(sessionId: string, command: AcpHandoffCommand): Promise<AcpHandoffView | null> {
    const principal = principalOf(this.ctx.invocation)
    const authorize = (id: string) => {
      if (
        !this.sessionActionAllowed(id, principal, 'session/prompt') ||
        !this.sessionActionAllowed(id, principal, 'session/events') ||
        !this.sessionActionAllowed(id, principal, 'session/selectModel') ||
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
    validateActivitySessionId(sessionId)
    authorize(sessionId)
    if (!this.resolved.handoff) throw acpRemoteFailure('config', 'Session handoff is unavailable.')
    return this.resolved.handoff(sessionId, command, authorize, principal)
  }

  /** Apply a model only to the independent blank session selected by the user. */
  @Remote({ resources: { session: (id) => SessionId(id) } })
  async selectBlankSessionModel(id: string, target: AcpHandoffTarget): Promise<void> {
    validateActivitySessionId(id)
    const principal = principalOf(this.ctx.invocation)
    const authorize = () => {
      if (!this.sessionActionAllowed(id, principal, 'session/selectModel'))
        throw acpRemoteFailure('user-rejected', 'Selecting the destination model requires access to the session.')
    }
    authorize()
    if (!this.resolved.selectBlankSessionModel)
      throw acpRemoteFailure('config', 'Session model selection is unavailable.')
    await this.resolved.selectBlankSessionModel(id, target, authorize)
  }

  /** Restore the session after a provisional native cross-provider choice. */
  @Remote({ resources: { session: (id) => SessionId(id) } })
  async restoreHandoffSource(id: string, source: AcpHandoffTarget, target: AcpHandoffTarget): Promise<void> {
    validateActivitySessionId(id)
    const principal = principalOf(this.ctx.invocation)
    const authorize = () => {
      if (
        !this.sessionActionAllowed(id, principal, 'session/selectModel') ||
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

  private canSelectReviewModel(): boolean {
    const principal = principalOf(this.ctx.invocation)
    return (
      principal === undefined ||
      this.ctx.get('remoteAccess')?.decide({ principal, action: 'settings/mutate', resources: [{ kind: 'global' }] })
        .kind === 'allow'
    )
  }

  /** Global account metadata is visible only to a caller who can manage Host settings. */
  @Remote
  async accountUsage(agentId: string, refresh?: boolean): Promise<AcpAccountUsageView> {
    const principal = principalOf(this.ctx.invocation)
    const requireSettingsAccess = () => {
      if (
        principal !== undefined &&
        this.ctx.get('remoteAccess')?.decide({ principal, action: 'settings/mutate', resources: [{ kind: 'global' }] })
          .kind !== 'allow'
      )
        throw acpRemoteFailure('user-rejected', 'Host settings access is required to view account usage')
    }
    requireSettingsAccess()
    if (!ACP_AGENT_ID_PATTERN.test(agentId)) throw badRequest('Invalid ACP Agent ID')
    const result = await this.accounts.read(agentId, refresh === true)
    requireSettingsAccess()
    return result
  }

  /** Resend one previously admitted message to its original ACP session. */
  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  async retryModelSwitchInput(sessionId: string, failureSeq: number, signal: AbortSignal): Promise<void> {
    if (!Number.isSafeInteger(failureSeq) || failureSeq < 0) throw badRequest('Invalid unsent input')
    const principal = principalOf(this.ctx.invocation)
    const authorized = () => this.sessionActionAllowed(sessionId, principal, 'session/prompt')
    if (!authorized()) throw acpRemoteFailure('user-rejected', 'Sending input is not authorized for this session')
    await this.requireOwnedSessionAccess(sessionId)
    if (this.resolved.retryModelSwitchInput === undefined)
      throw acpRemoteFailure('config', 'ACP input retry is unavailable')
    await this.resolved.retryModelSwitchInput(
      sessionId,
      failureSeq,
      principal,
      authorized,
      signal,
      () =>
        this.sessionActionAllowed(sessionId, principal, 'session/selectModel') &&
        this.sessionActionAllowed(sessionId, principal, 'dshAcp/setAgentSessionOption'),
    )
  }

  /** Identify this Host's fork journal owner without exposing paths or granting access. */
  @Remote({ resources: { session: (sessionId) => SessionId(sessionId) } })
  nativeForkScope(sessionId: string): string {
    if (!this.callerCanReadSession(sessionId))
      throw acpRemoteFailure('user-rejected', 'ACP fork source access is not authorized')
    try {
      if (this.resolved.nativeForkScope === undefined) throw new Error('ACP native fork scope is unavailable')
      return this.resolved.nativeForkScope()
    } catch (error) {
      throw new RemoteError(
        'dsh-acp/native-fork-scope-unavailable',
        'ACP fork recovery storage is unavailable; no fork was started',
        { sessionId },
        { cause: error },
      )
    }
  }

  /** Preserve native ordinary-fork provenance without introducing a parent relationship. */
  @Remote({
    resources: { session: (sessionId, sourceSessionId) => [SessionId(sessionId), SessionId(sourceSessionId)] },
  })
  async registerNativeFork(sessionId: string, sourceSessionId: string, atSeq: number): Promise<void> {
    if (!Number.isSafeInteger(atSeq) || atSeq < 0 || sessionId === sourceSessionId)
      throw badRequest('Invalid ACP native fork source or cut')
    if (!this.callerCanReadSession(sessionId) || !this.callerCanReadSession(sourceSessionId))
      throw acpRemoteFailure('user-rejected', 'ACP fork access is not authorized for both sessions')
    try {
      if (this.resolved.nativeFork === undefined)
        throw new AcpNativeForkError('unavailable', 'ACP native fork registration is unavailable')
      await this.resolved.nativeFork(sessionId, sourceSessionId, atSeq)
    } catch (error) {
      if (error instanceof AcpNativeForkError)
        throw new RemoteError(
          'dsh-acp/native-fork-rejected',
          error.message,
          { sessionId, sourceSessionId, atSeq, reason: error.reason },
          { cause: error },
        )
      throw error
    }
  }

  /** Read a bounded sidecar page. Raw payloads never cross the Remote boundary. */
  @Remote
  async auditTimeline(
    sessionId: string,
    request?: {
      readonly afterSeq?: number
      readonly limit?: number
      readonly view?: AcpDiagnosticView
      readonly captureSnapshot?: boolean
      readonly snapshotHead?: number
    },
  ): Promise<AcpAuditTimelinePage> {
    const source = this.resolved.auditTimeline
    if (source === null) throw acpRemoteFailure('config', 'ACP audit history is unavailable on this host')
    await this.requireOwnedSessionAccess(sessionId)
    const afterSeq = request?.afterSeq ?? 0
    const limit = request?.limit ?? 50
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) throw badRequest('ACP audit cursor is invalid')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw badRequest('ACP audit page size is invalid')
    const requestedHead = request?.snapshotHead
    if (requestedHead !== undefined && (!Number.isSafeInteger(requestedHead) || requestedHead < 0))
      throw badRequest('ACP audit snapshot head is invalid')
    if (requestedHead !== undefined && afterSeq > requestedHead)
      throw badRequest('ACP audit cursor exceeds the snapshot head')
    const snapshotHead = requestedHead ?? (request?.captureSnapshot === true ? await source.head(sessionId) : null)
    const view = request?.view
    if (view !== undefined && !['issues', 'operations', 'technical'].includes(view))
      throw badRequest('ACP diagnostic view is invalid')
    if (view !== undefined) {
      // Filter on the host so routine checkpoints cannot hide a later error.
      // Bound each request; the cursor tracks scanned facts, even on empty pages.
      const entries: AcpAuditTimelineEntry[] = []
      let scannedSeq = afterSeq
      let scanned = 0
      let hasMore = true
      while (entries.length < limit && scanned < 1000 && hasMore) {
        const page = await source.list(sessionId, scannedSeq, 100, snapshotHead ?? undefined)
        if (page.length === 0) {
          hasMore = false
          break
        }
        for (const entry of page) {
          scannedSeq = entry.seq
          scanned += 1
          if (matchesDiagnosticView(entry, view)) entries.push(entry)
          if (entries.length === limit) break
        }
        hasMore = await source.hasMore(sessionId, scannedSeq, snapshotHead ?? undefined)
      }
      return {
        sessionId,
        entries,
        snapshotHead,
        scannedThrough: scannedSeq,
        scannedRecords: null,
        unreadableRecords: 0,
        nextCursor: hasMore ? scannedSeq : null,
        hasMore,
      }
    }
    if (snapshotHead !== null) {
      const page = await source.scanPage(sessionId, afterSeq, limit, snapshotHead)
      if (
        page.scannedThrough < afterSeq ||
        page.scannedThrough > snapshotHead ||
        page.unreadableRecords > page.scannedRecords ||
        page.entries.length + page.unreadableRecords !== page.scannedRecords ||
        page.scannedRecords > limit ||
        (page.hasMore && page.scannedRecords === 0)
      )
        throw badRequest('ACP audit snapshot page is invalid')
      return {
        sessionId,
        entries: page.entries,
        snapshotHead,
        scannedThrough: page.scannedThrough,
        scannedRecords: page.scannedRecords,
        unreadableRecords: page.unreadableRecords,
        nextCursor: page.hasMore ? page.scannedThrough : null,
        hasMore: page.hasMore,
      }
    }
    const entries = await source.list(sessionId, afterSeq, limit, snapshotHead ?? undefined)
    const lastSeq = entries.at(-1)?.seq ?? afterSeq
    const hasMore = entries.length === limit && (await source.hasMore(sessionId, lastSeq, snapshotHead ?? undefined))
    return {
      sessionId,
      entries,
      snapshotHead,
      scannedThrough: lastSeq,
      scannedRecords: null,
      unreadableRecords: 0,
      nextCursor: hasMore ? lastSeq : null,
      hasMore,
    }
  }

  /** Opening snapshot for the activity panel. Authorization is deliberately
   * separate from the sidecar query: a caller cannot turn an arbitrary string
   * into access to another DSH session's Agent trace. */
  @Remote
  async activitySnapshot(
    sessionId: string,
    request?: { readonly limit?: number; readonly filter?: AcpActivityFilterView },
  ): Promise<AcpActivitySnapshotView> {
    await this.requireActivityRead(sessionId)
    const source = this.resolved.activityTimeline
    if (source === null) throw acpRemoteFailure('config', 'ACP activity history is unavailable on this host')
    const limit = request?.limit ?? 100
    validateActivityReadRequest(limit, request?.filter)
    const activities = await source.snapshot(sessionId, limit, request?.filter)
    const head = await source.head(sessionId, request?.filter)
    return { sessionId, activities: activities.map(activitySummary), head }
  }

  /** Exact immutable revision; use the same ownership gate as journal reads. */
  @Remote
  async activityDetail(
    sessionId: string,
    request: { readonly activityId: string; readonly revisionSeq: number; readonly ownerDshSessionId: string },
    signal?: AbortSignal,
  ): Promise<AcpActivityView> {
    signal?.throwIfAborted()
    await this.requireActivityRead(sessionId)
    const source = this.resolved.activityTimeline
    if (source === null) throw acpRemoteFailure('config', 'ACP activity history is unavailable on this host')
    if (
      !Number.isSafeInteger(request.revisionSeq) ||
      request.revisionSeq < 1 ||
      !request.activityId ||
      !request.ownerDshSessionId
    )
      throw badRequest('ACP activity detail identity is invalid')
    const [row] = await source.page(sessionId, request.revisionSeq - 1, 1)
    signal?.throwIfAborted()
    if (
      row === undefined ||
      row.dshSessionId !== sessionId ||
      row.revisionSeq !== request.revisionSeq ||
      row.activityId !== request.activityId ||
      row.ownerDshSessionId !== request.ownerDshSessionId
    ) {
      throw badRequest('ACP activity detail revision is unavailable')
    }
    return row
  }

  /** Revision-cursor page used for reconnect/gap repair. The page contains
   * every committed revision, while the snapshot contains only current rows. */
  @Remote
  async activityPage(
    sessionId: string,
    request?: {
      readonly afterRevision?: number
      readonly limit?: number
      readonly filter?: AcpActivityFilterView
      readonly snapshotHead?: number
      readonly captureSnapshot?: boolean
    },
    signal?: AbortSignal,
  ): Promise<AcpActivityPageView> {
    signal?.throwIfAborted()
    await this.requireActivityRead(sessionId)
    const source = this.resolved.activityTimeline
    if (source === null) throw acpRemoteFailure('config', 'ACP activity history is unavailable on this host')
    const afterRevision = request?.afterRevision ?? 0
    const limit = request?.limit ?? 100
    if (!Number.isSafeInteger(afterRevision) || afterRevision < 0) throw badRequest('ACP activity cursor is invalid')
    validateActivityReadRequest(limit, request?.filter)
    const requestedHead = request?.snapshotHead
    if (requestedHead !== undefined && (!Number.isSafeInteger(requestedHead) || requestedHead < 0))
      throw badRequest('ACP activity snapshot head is invalid')
    if (requestedHead !== undefined && afterRevision > requestedHead)
      throw badRequest('ACP activity cursor exceeds the snapshot head')
    // The support exporter opts into an immutable opening watermark. Ordinary
    // activity paging retains its live-page behavior when this is omitted.
    const snapshotHead =
      requestedHead ?? (request?.captureSnapshot === true ? await source.head(sessionId, request?.filter) : undefined)
    const activities = await source.page(sessionId, afterRevision, limit, request?.filter, snapshotHead)
    signal?.throwIfAborted()
    const lastRevision = activities.at(-1)?.revisionSeq ?? afterRevision
    const head = snapshotHead ?? (await source.head(sessionId, request?.filter))
    const hasMore =
      snapshotHead === undefined ? activities.length === limit && lastRevision < head : lastRevision < snapshotHead
    return {
      sessionId,
      activities: activities.map(activitySummary),
      head,
      nextCursor: hasMore ? lastRevision : null,
      hasMore,
    }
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
    request: { readonly limit?: number; readonly filter?: AcpActivityFilterView } | undefined,
    signal: AbortSignal,
  ): AsyncIterable<AcpActivityJournalFrame> {
    validateActivitySessionId(sessionId)
    if (this.resolved.activityReadStatus !== null) {
      let status: 'owned' | 'binding-pending' | 'denied'
      try {
        status = await this.resolved.activityReadStatus(sessionId)
      } catch (cause) {
        throw acpRemoteFailure('activity-owner-unavailable', 'ACP activity ownership could not be read', cause)
      }
      if (status === 'binding-pending')
        throw acpRemoteFailure('activity-binding-pending', 'ACP activity is waiting for the session binding')
      if (status !== 'owned')
        throw acpRemoteFailure('user-rejected', 'ACP activity access is not authorized for this DSH session')
    } else if (!(await this.hasOwnedSessionAccess(sessionId))) {
      throw acpRemoteFailure('user-rejected', 'ACP activity access is not authorized for this DSH session')
    }
    const source = this.resolved.activityTimeline
    if (source === null || source.subscribe === undefined)
      throw acpRemoteFailure('config', 'ACP activity live stream is unavailable on this host')
    const limit = request?.limit ?? 100
    validateActivityReadRequest(limit, request?.filter)
    const queue: AcpActivityView[] = []
    let wake: (() => void) | undefined
    let openingHead = 0
    let closed = false
    // The production sidecar commits each revision under one synchronous
    // transaction and notifies subscribers immediately after commit. Those
    // notifications therefore arrive once, in strictly increasing revision
    // order. A high-water mark handles duplicate/stale delivery without
    // retaining every revision for the lifetime of this stream.
    let lastDeliveredRevision = 0
    const wakeWaiter = () => {
      const resolve = wake
      wake = undefined
      resolve?.()
    }
    const onAbort = () => wakeWaiter()
    let unsubscribe: (() => void) | undefined
    try {
      if (signal.aborted) return
      signal.addEventListener('abort', onAbort)
      unsubscribe = source.subscribe(sessionId, undefined, (activity) => {
        if (closed) return
        queue.push(activitySummary(activity))
        wakeWaiter()
      })
      // Subscribe first, then rebuild the complete current-state projection
      // from bounded revision pages up to one fixed head.  A bounded snapshot
      // cannot safely advance to the full head: when a session owns more rows
      // than the opening limit, doing so permanently skips every undisclosed
      // revision.  Folding revision pages keeps transport bounded without
      // making the user-visible journal lossy.
      openingHead = await source.head(sessionId, undefined)
      if (signal.aborted) return
      lastDeliveredRevision = openingHead
      const current = new Map<string, AcpActivityView>()
      let cursor = 0
      while (cursor < openingHead) {
        const before = cursor
        const page = await source.page(sessionId, cursor, limit, undefined)
        if (signal.aborted) return
        if (page.length === 0) break
        for (const activity of page) {
          if (activity.revisionSeq > openingHead) break
          current.set(activity.activityId, activitySummary(activity))
          cursor = Math.max(cursor, activity.revisionSeq)
        }
        // A racing writer may make a backend page contain only revisions above
        // the fixed opening head. No row was consumed in that case; stop the
        // opening fold and let the already-subscribed queue deliver them.
        if (cursor === before) break
      }
      const activities = [...current.values()].sort((left, right) => left.activitySeq - right.activitySeq)
      yield { type: 'opened', cursor: openingHead, activities, head: openingHead }
      while (!signal.aborted) {
        while (queue.length > 0) {
          const activity = queue.shift()!
          if (activity.revisionSeq <= lastDeliveredRevision) continue
          lastDeliveredRevision = activity.revisionSeq
          yield { type: 'entry', activity }
        }
        if (signal.aborted) break
        await new Promise<void>((resolve) => {
          wake = resolve
          if (signal.aborted) wakeWaiter()
        })
      }
    } finally {
      closed = true
      signal.removeEventListener('abort', onAbort)
      try {
        unsubscribe?.()
      } finally {
        wakeWaiter()
      }
    }
  }

  private async requireActivityRead(sessionId: string): Promise<void> {
    await this.requireOwnedSessionAccess(sessionId)
  }

  /** Validate identity and ownership before touching either sidecar source. */
  private async requireOwnedSessionAccess(sessionId: string): Promise<void> {
    if (!(await this.hasOwnedSessionAccess(sessionId)))
      throw acpRemoteFailure('user-rejected', 'ACP activity access is not authorized for this DSH session')
  }

  private async hasOwnedSessionAccess(sessionId: string): Promise<boolean> {
    validateActivitySessionId(sessionId)
    const access = this.resolved.ownedSessionReadGate
    return access !== null && (await access(sessionId))
  }

  @Remote({ resources: { session: (lead) => SessionId(lead) } })
  async teamMembers(lead: string): Promise<readonly AcpTeamMemberView[]> {
    if (typeof lead !== 'string' || lead.length === 0 || lead.length > 256) throw badRequest('Invalid lead session id')
    if (this.resolved.teamManagement === undefined) throw badRequest('ACP Teams is unavailable')
    return (await this.resolved.teamManagement.members(lead, (id) => this.callerCanReadSession(id)))
      .filter(
        (member) =>
          member.resourcePath[0] === lead &&
          member.resourcePath.at(-1) === member.sessionId &&
          member.resourcePath.every((id) => this.callerCanReadSession(id)),
      )
      .map(({ resourcePath: _resourcePath, ...member }) => member)
  }

  /** Authoritative eligible descendants; no approval is recreated or answered here. */
  @Remote({ resources: { session: (parent) => SessionId(parent) } })
  async approvalChildren(parent: string): Promise<readonly AcpApprovalChildView[]> {
    if (typeof parent !== 'string' || parent.length === 0 || parent.length > 256)
      throw badRequest('Invalid parent session id')
    const read = this.resolved.approvalChildren
    if (read === undefined) throw badRequest('Child approval discovery is unavailable')
    return (await read(parent)).filter(
      (child) =>
        this.callerCanReadSession(parent) &&
        child.sessionId !== parent &&
        child.path.length > 0 &&
        child.path.every((entry) => this.callerCanReadSession(entry.sessionId)),
    )
  }

  @Remote({ resources: { session: (lead, sessionId) => [SessionId(lead), SessionId(sessionId)] } })
  async teamMemberModels(lead: string, sessionId: string): Promise<AcpTeamMemberModelsView> {
    const members = await this.teamMembers(lead)
    if (!members.some((member) => member.sessionId === sessionId))
      throw acpRemoteFailure('user-rejected', 'ACP member access is not authorized')
    await this.requireOwnedSessionAccess(sessionId)
    const management = this.resolved.teamManagement
    if (!management?.models) throw badRequest('Member models are unavailable')
    return await preserveAcpFailure(() => management.models!(lead, sessionId))
  }

  @Remote({ resources: { session: (lead, sessionId) => [SessionId(lead), SessionId(sessionId)] } })
  async setTeamMemberModel(lead: string, sessionId: string, model: string): Promise<AcpTeamMemberModelsView> {
    const members = await this.teamMembers(lead)
    if (!members.some((member) => member.sessionId === sessionId))
      throw acpRemoteFailure('user-rejected', 'ACP member access is not authorized')
    await this.requireOwnedSessionAccess(sessionId)
    if (typeof model !== 'string' || !isAcpModelRouteWithinBounds(model)) throw badRequest('Invalid member model')
    const management = this.resolved.teamManagement
    if (!management?.selectModel) throw badRequest('Member models are unavailable')
    const principal = principalOf(this.ctx.invocation)
    const authorize = () => {
      if (
        !this.sessionActionAllowed(lead, principal, 'dshAcp/setTeamMemberModel') ||
        !this.sessionActionAllowed(sessionId, principal, 'dshAcp/setTeamMemberModel') ||
        !this.sessionActionAllowed(sessionId, principal, 'subagents/selectModelByUser')
      )
        throw acpRemoteFailure(
          'user-rejected',
          'Selecting a member model requires access to the member and its native model action.',
        )
    }
    authorize()
    return await preserveAcpFailure(() => management.selectModel!(lead, sessionId, model, authorize))
  }

  @Remote({ resources: { session: (lead, sessionId) => [SessionId(lead), SessionId(sessionId)] } })
  async setTeamMemberMode(lead: string, sessionId: string, modeId: string): Promise<AcpAgentSessionSnapshotView> {
    const members = await this.teamMembers(lead)
    const member = members.find((member) => member.sessionId === sessionId)
    if (member?.profileId === null || member === undefined || member.status !== 'inactive')
      throw badRequest('The ACP member must be inactive')
    if (typeof modeId !== 'string' || !modeId || modeId.length > ACP_CONFIG_IDENTIFIER_MAX)
      throw badRequest('Invalid member mode')
    await this.requireOwnedSessionAccess(sessionId)
    const adapter = await this.agentSessionControlFor(sessionId)
    if (!adapter.setTeamMemberMode) throw badRequest('Member modes are unavailable')
    return await preserveAcpFailure(() => adapter.setTeamMemberMode!(sessionId, modeId))
  }

  /** Live registrations for route admission and stored binding routes for historical session lookup. */
  @Remote('ownedProviderRoutes')
  async ownedProviderRoutes(): Promise<AcpOwnedRoutesView> {
    const history = await this.resolved.bindingFacts?.listBoundProviders?.()
    const generations = this.resolved.registry.registeredProviderGenerations?.()
    return {
      providers: [...(this.resolved.registry.registeredProviders?.() ?? [])].sort(),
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
    return { sessionIds: sessionIds.filter((id) => this.callerCanReadSession(id)) }
  }

  /** Global discovery carries only the sessions allowed for this actual Remote caller. */
  private sessionActionAllowed(
    sessionId: string,
    principal: Principal | undefined,
    action:
      | 'session/prompt'
      | 'session/events'
      | 'session/selectModel'
      | 'dshAcp/setAgentSessionOption'
      | 'dshAcp/setTeamMemberModel'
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

  private callerCanReadSession(sessionId: string): boolean {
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

  /**
   * 全部 provider 的健康行（executable/version/probe 快照收窄透传 + 五态
   * `state`）+ 沙箱/指标/活体会话连续性事实。`request.recheck === true` 时重探：
   * `agentId` 在场只检查并返回该 provider，缺席检查并返回全部。这样卡片操作
   * 不会为无关 Agent 运行 executable/version/protocol probe；缺省只读缓存视图
   * （面板打开不 spawn probe）。
   */
  @Remote
  async health(request?: AcpHealthRequest): Promise<AcpHealthView> {
    const allEntries = [...this.resolved.registry.agents().entries()].sort(([left], [right]) =>
      left.localeCompare(right),
    )
    // 五态派生的宿主结构门输入（每行共享同一事实；deps 缺省恒 true）
    const hostCompatible = this.resolved.hostCompatible()
    const recheck = request?.recheck === true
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
    const providers: AcpProviderHealth[] = await Promise.all(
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
        const probeCache = this.resolved.registry.probeCacheFor(id)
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
        if (recheck && (targetAgentId === undefined || targetAgentId === id)) {
          const routeId = acpRouteId(id)
          // A saved configuration and the model picker share the same keyed discovery.
          // A manual re-check also retries a still-fresh authentication failure.
          if (!request?.afterSave) probeCache.invalidateProbe(routeId)
          await probeCache.listModels(routeId).catch(() => undefined)
        }
        const snapshot = probeCache.probeSnapshot(acpRouteId(id))
        // Health is a last-explicit-check view, not the model catalogue's
        // runtime cache. Keep a result while it still belongs to the exact
        // saved configuration; configuration edits invalidate it by key.
        const matchingSnapshot = snapshot?.key === acpProbeConfigKey(config) ? snapshot : undefined
        // Opening Settings is a read-only cache view: resolving PATH is
        // side-effect free, while `--version` is a subprocess and therefore
        // belongs exclusively to an explicit recheck. Never make a panel
        // mount spawn an ACP process (or a version helper).
        const executable = await this.resolved.checkExecutable(config.command)
        const cachedAgentVersion =
          matchingSnapshot?.result.kind === 'ok' && matchingSnapshot.result.agentInfo?.version !== undefined
            ? matchingSnapshot.result.agentInfo.version
            : null
        const version = recheck && executable ? await this.resolved.queryVersion(config.command) : cachedAgentVersion
        // Readiness is the last explicit outcome for this exact configuration.
        // Runtime consumers independently re-probe after their bounded TTL.
        // 版本参考共用同一绑定事实：runtime 绑定 → catalogIdOf → 快照
        // version；普通 profile 按 agent id 直查。
        const referenceVersion = registryVersionOf(catalogIdOf(id, config))
        const result = matchingSnapshot?.result
        const candidate = approvalReviewAgent(id, config)
        const reviewStatus =
          candidate && this.resolved.localAiReview && hostCompatible && executable && result?.kind === 'ok'
            ? reviewPeerStatus(candidate, result.agentInfo)
            : undefined
        const reviewModels =
          reviewStatus === 'verified' && result?.kind === 'ok'
            ? result.models.flatMap((model) => {
                const selected = acpModelSelection(model.id)
                const validModel = candidate === 'devin' ? isDevinReviewModel : isOpenCodeReviewModel
                return selected.kind === 'declared-model' && validModel(selected.value)
                  ? [{ id: selected.value, name: model.name || selected.value }]
                  : []
              })
            : undefined
        return {
          id,
          name: config.name,
          command: config.command,
          args: [...config.args],
          loginHint: config.loginHint ?? null,
          executable,
          version,
          probe: probeRow(matchingSnapshot, referenceVersion, this.resolved.imageInputAvailable),
          ...(reviewStatus === 'unsupported-version' ? { reviewVersionUnsupported: true as const } : {}),
          ...(reviewModels?.length ? { reviewIdentity: profileLaunchIdentityHash(id, config) } : {}),
          ...(reviewModels && candidate === 'devin' ? { devinReviewModels: reviewModels } : {}),
          ...(reviewModels && candidate === 'opencode' ? { openCodeReviewModels: reviewModels } : {}),
          state: deriveAcpAgentState(hostCompatible, matchingSnapshot?.result),
        }
      }),
    )
    if (recheck) this.resolved.registry.modelsChanged?.(entries.map(([id]) => id))
    const liveSessions: AcpLiveSessionContinuity[] | null =
      this.resolved.listLiveSessions === null
        ? null
        : this.resolved
            .listLiveSessions()
            .filter((entry) => this.callerCanReadSession(entry.sessionId))
            .map((entry) => ({ sessionId: entry.sessionId, continuity: entry.continuity }))
    const hostVersion = this.resolved.hostVersion()
    return {
      providers: this.canSelectReviewModel() ? providers : providers.map(({ reviewIdentity: _private, ...row }) => row),
      liveSessions,
      ...(this.resolved.localAiReview ? {} : { localReviewUnavailable: true as const }),
      ...(hostVersion === undefined
        ? {}
        : { hostVersion: { required: hostVersion.required, running: hostVersion.running } }),
    }
  }

  /** Additive Agent-owned controls/context surface. It intentionally does not
   * reuse the legacy live Agent/options service, model picker, or DSH usage. */
  @Remote
  async agentSessionSnapshot(sessionId: string): Promise<AcpAgentSessionSnapshotView> {
    await this.requireOwnedSessionAccess(sessionId)
    const adapter = await this.agentSessionControlFor(sessionId)
    return await preserveAcpFailure(() => adapter.agentSessionSnapshot(sessionId))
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
      !this.callerCanReadSession(sessionId) ||
      !(await changes.canRead(sessionId))
    ) {
      throw acpRemoteFailure('user-rejected', 'ACP Agent session access is not authorized')
    }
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
        const key = JSON.stringify(snapshot)
        if (key === previous) continue
        // A reconnected composer can release its pending send from this frame even
        // if the write RPC never returned. It needs the same checkpoint as the writer.
        if (snapshot?.preselection && snapshot.preselectionRevision) {
          await this.flushFirstTurnSelection(sessionId)
        }
        if (signal.aborted) break
        if (!this.callerCanReadSession(sessionId) || !(await changes.canRead(sessionId)))
          throw acpRemoteFailure('user-rejected', 'ACP Agent session access is not authorized')
        if (signal.aborted) break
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
    const sessionId = typeof target === 'string' ? target : target.sessionId
    const principal = principalOf(this.ctx.invocation)
    const canSelectModel = () =>
      this.sessionActionAllowed(sessionId, principal, 'session/selectModel') &&
      this.sessionActionAllowed(sessionId, principal, 'dshAcp/setAgentSessionOption')
    if (typeof target !== 'string') {
      return await this.writeFirstTurnSelection(target, request, signal)
    }
    await this.requireOwnedSessionAccess(sessionId)
    const adapter = await this.agentSessionControlFor(sessionId)
    return await preserveAcpFailure(() => adapter.setAgentSessionOption(sessionId, request, canSelectModel, signal))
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
      this.sessionActionAllowed(target.sessionId, principal, 'dshAcp/setAgentSessionOption') &&
      (choice !== null || this.sessionActionAllowed(target.sessionId, principal, 'dshAcp/clearAgentPreselection'))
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
  async recoverySnapshot(sessionId: string): Promise<AcpRecoveryView> {
    // First-use ACP sessions can be projected before session/new writes a
    // durable binding. Return an empty healthy view in that case without
    // reading potentially sensitive recovery records for an unowned ID.
    if (!(await this.hasOwnedSessionAccess(sessionId))) return healthyRecoveryView(sessionId)
    const persisted =
      this.resolved.recoveryStateStore === null ? undefined : await this.resolved.recoveryStateStore.read(sessionId)
    if (persisted !== undefined) return persisted
    return healthyRecoveryView(sessionId)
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
      !(await changes.canRead(sessionId))
    ) {
      throw acpRemoteFailure('user-rejected', 'ACP recovery access is not authorized for this DSH session')
    }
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
    await this.requireOwnedSessionAccess(sessionId)
    if (this.recoveryOperations.has(sessionId))
      throw acpRemoteFailure('resume-conflict', 'An ACP recovery action is already in progress for this session')
    this.recoveryOperations.add(sessionId)
    try {
      const adapter = await this.recoveryAdapterFor(sessionId)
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
    const bound = await facts.readBindingProvider(sessionId)
    if (bound !== undefined) return { state: 'established', provider: bound, acpBinding: true }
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
          `dsh-acp: cannot determine the execution backend of session "${sessionId}": the session does not exist or its log is unreadable (${error instanceof Error ? error.message : String(error)})`,
          { category: 'config' },
        ),
      )
    }
  }

  /** Only show independent destinations the caller can read from this source. */
  @Remote({ resources: { session: (source) => SessionId(source) } })
  async createdAgentSessions(source: string): Promise<readonly AcpCreatedAgentSession[]> {
    validateActivitySessionId(source)
    if (!this.callerCanReadSession(source)) return []
    return (this.createdSessions?.(source) ?? []).filter((row) => this.callerCanReadSession(row.sessionId))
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
}

function validateActivitySessionId(sessionId: string): void {
  if (
    typeof sessionId !== 'string' ||
    !/^[A-Za-z0-9._-]{1,256}$/.test(sessionId) ||
    sessionId === '.' ||
    sessionId === '..'
  )
    throw badRequest('ACP activity session id is invalid')
}

function validateActivityReadRequest(limit: number, filter: AcpActivityFilterView | undefined): void {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 200) throw badRequest('ACP activity page size is invalid')
  if (filter === undefined) return
  for (const [key, value] of Object.entries(filter)) {
    if (key !== 'ownerDshSessionId' && key !== 'promptAnchorMessageId')
      throw badRequest(`ACP activity filter field is invalid: ${key}`)
    if (value !== undefined && (typeof value !== 'string' || value.length === 0 || value.length > 256))
      throw badRequest('ACP activity filter value is invalid')
  }
}

/** cleanup 三态词表收窄（结构面按 string 进；词表外值诚实归 null，不猜测）。 */
function contractCleanupOf(
  cleanup: { readonly close: string; readonly delete: string; readonly message?: string | undefined } | undefined,
): AcpProbeCleanupView | null {
  if (cleanup === undefined) return null
  const steps = ['done', 'not-advertised', 'failed'] as const
  const close = steps.find((step) => step === cleanup.close)
  const del = steps.find((step) => step === cleanup.delete)
  if (close === undefined || del === undefined) return null
  return { close, delete: del, message: cleanup.message ?? null }
}

function probeRow(
  snapshot: AcpProbeSnapshotLike | undefined,
  referenceVersion: string | undefined,
  imageInputAvailable: boolean,
): AcpProviderHealth['probe'] {
  if (snapshot === undefined) return { status: 'never', at: null }
  const { result, at } = snapshot
  if (result.kind === 'ok') {
    const capabilities = capabilityFactsOf(result.agentCapabilities)
    return {
      status: 'ok',
      at,
      modelCount: result.models.filter((model) => acpModelSelection(model.id).kind === 'declared-model').length,
      authMethods: result.authMethods === undefined ? null : result.authMethods.map(contractAuthMethodOf),
      agentInfo: result.agentInfo == null ? null : { name: result.agentInfo.name, version: result.agentInfo.version },
      capabilities,
      cleanup: contractCleanupOf(result.cleanup),
      capabilityHash: result.capabilityHash ?? null,
      // readiness：协议版本 / 兼容状态（兼容状态由 agent-config.ts
      // 纯函数派生，比对握手 agentInfo.version 与 registry 快照版本参考）
      protocolVersion: result.protocolVersion ?? null,
      versionCompatibility: acpVersionCompatibility(referenceVersion, result.agentInfo?.version),
      // 端到端能力矩阵（广告 × adapter path；纯函数
      // 直通，形状与 contract `AcpCapabilityMatrixRow` 结构一致，无映射）
      matrix: acpCapabilityMatrix(capabilities, {
        imageInput: imageInputAvailable,
      }),
    }
  }
  return {
    status: 'error',
    at,
    failureKind: result.failureKind,
    message: result.error.message,
    phase: result.probePhase ?? null,
  }
}

/** Bound the ordinary journal payload without mistaking truncated diagnostics for full display data. */
function activitySummary(row: AcpActivityView): AcpActivityView {
  const displaySize = JSON.stringify(row.display ?? {}).length
  const rawSize = row.rawDetail?.length ?? 0
  if (displaySize + rawSize <= 16_384) return row
  const { display: _display, rawDetail: _rawDetail, ...summary } = row
  return {
    ...summary,
    // Small diagnostic metadata keeps tool summaries and projection links available.
    ...(rawSize <= 16_384 && row.rawDetail !== undefined ? { rawDetail: row.rawDetail } : {}),
    detailDeferred: true,
    ...(row.display?.diffs === undefined
      ? {}
      : { detailPaths: [...new Set(row.display.diffs.map((diff) => diff.path))] }),
  }
}
