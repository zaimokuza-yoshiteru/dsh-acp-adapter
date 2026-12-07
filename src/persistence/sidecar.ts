/**
 * ACP audit records, session bindings and recovery state live in `<DSH_HOME>/dsh-acp/sidecar.sqlite`.
 * Binding and permission writes commit before their callers continue. Lower-priority audit records
 * use a bounded queue that is drained on reads and shutdown. Legacy JSONL files are left in place
 * and do not establish a binding for a new Agent session.
 */
/// <reference types="node" />

import {
  activityPresentationSchema,
  boundedActivityPresentation,
  type AcpActivityPresentation,
} from '../domain/policy/activity-presentation.ts'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, existsSync, mkdirSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { IndependentSessionRequests, independentSessionSchema } from './independent-session.ts'
import { DatabaseSync, type SQLInputValue, type SQLOutputValue, type StatementSync } from 'node:sqlite'
import { handoffRecordSchema, type HandoffRecord } from './handoff.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { SessionId } from '@deepseek-ai/dsh-session'
import {
  redactLegacyPermissionInput,
  type AcpDegradationAuditData,
  type AcpPermissionAuditData,
  type AcpTerminalAuditData,
  type AcpSessionForkAuditData,
} from '../domain/policy/events.ts'
import {
  ACP_SNAPSHOT_TOTAL_CODE_UNITS,
  toOptionsSnapshotRecord,
  type AcpOptionsSnapshotRecord,
} from './options-snapshot.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from '../contract/config-options.ts'
import { isAcpModelRouteWithinBounds } from '../contract/model-selection.ts'
import { redactActivityValue, redactSecretText } from '../domain/observability/redaction.ts'
import { nativeForkSourceSchema, type AcpNativeForkSource } from './native-fork-source.ts'
import { UncommittedWithdrawals, type PermissionWithdrawal } from './uncommitted-withdrawals.ts'

/** sidecar 记录格式版本（envelope 的 `schemaVersion`）。 */
export const ACP_SIDECAR_SCHEMA_VERSION = 2 as const

/** sidecar 单库文件名（`<root>/sidecar.sqlite`；WAL 旁生 `-wal`/`-shm`）。 */
export const ACP_SIDECAR_DB_FILENAME = 'sidecar.sqlite'

/**
 * 非审批审计内存队列上限：满 → 丢弃新记录并 warn 计数，绝不阻塞 turn。
 * 生产接线在 turn 收束与 dispose 前 {@link AcpSidecar.flush} 落齐。
 */
export const ACP_SIDECAR_AUDIT_QUEUE_LIMIT = 1024 as const

/** Activity presentation/detail bounds keep the journal safe to render and page. */
const ACP_ACTIVITY_PRESENTATION_MAX = 2_048 as const
export const ACP_ACTIVITY_RAW_MAX = 16_384 as const
const ACP_ACTIVITY_REF_MAX = 512 as const

/** Durable provider dispatch state. A committed `dispatch-uncertain` row is
 * intentionally visible after a host crash; a later request must not silently
 * replay the same ACP prompt. */
export type AcpDispatchState = 'dispatch-uncertain' | 'settled'
export interface AcpDispatchRecord {
  readonly key: string
  readonly dshSessionId: string
  readonly provider: string
  readonly model: string
  readonly state: AcpDispatchState
  readonly createdAt: number
  readonly settledAt?: number
  readonly provenance?: {
    readonly turn: number
    readonly step: number
    readonly startSeq: number
    readonly endSeq: number | null
    readonly anchorMessageId: string
    readonly acceptedMessageIds: readonly string[]
    /** Absent on rows written by older pre-release builds. */
    readonly historyBindingKey?: string
    readonly projectionFiltered?: boolean
    /** Pre-dispatch ACP selection on a managed route, independent of completion and usage. */
    readonly confirmedAgentModel?: string
  }
}

export type AcpActivityKind =
  'tool' | 'plan' | 'terminal' | 'diff' | 'resource' | 'delegated' | 'review-decline' | 'other'
export type AcpActivityStatus = 'running' | 'completed' | 'failed' | 'cancelled' | 'unfinished'
export interface AcpActivityRecord {
  readonly display?: AcpActivityPresentation
  /** First-seen insertion boundary in the native assistant content; absent on legacy records. */
  readonly contentIndex?: number
  readonly dshSessionId: string
  readonly ownerDshSessionId: string
  readonly promptAnchorMessageId: string
  readonly activityId: string
  /** Stable first-seen ordering used by the trajectory view. */
  readonly activitySeq: number
  /** Monotonic mutation cursor used by page/follow consumers. */
  readonly revisionSeq: number
  /** Last durable update time. */
  readonly time: number
  readonly kind: AcpActivityKind
  readonly status: AcpActivityStatus
  readonly presentation: string
  readonly rawDetail?: string
  readonly rawDetailRef?: string
}
export type AcpActivityInput = Omit<AcpActivityRecord, 'activitySeq' | 'revisionSeq'> & {
  readonly activitySeq?: number
  readonly revisionSeq?: number
}

/** Restricts an activity view to one owner/turn anchor.  Both fields are
 * optional so the host can ask for a whole session, but a client that renders
 * a single DSH turn should always provide the anchor. */
export interface AcpActivityFilter {
  readonly ownerDshSessionId?: string
  readonly promptAnchorMessageId?: string
}

/** Called only after the activity revision has committed in SQLite. */
export type AcpActivitySubscriber = (activity: AcpActivityRecord) => void

/**
 * secret-free 启动指纹：profile config 的 command/args 原样 +
 * **排序后的环境变量键名**（`envKeys` 绝不含值）。
 * 恢复预检忽略历史目录版本参考字段，其余身份与当前配置不一致即 'profile-changed'。
 *
 * binding 中的扩展分量（组装真源：
 * src/domain/session/launch-fingerprint.ts）一律 **optional** 缺席 = 旧版本写出的
 * 指纹，不靠 readLatestBinding 判 outdated，而靠 canonical 哈希预检（新代码恒写出
 * 全部新键——N/A 记 null（canonical JSON 保留 null 键），除历史版本参考外，旧 binding 缺键 → 哈希
 * 不等 → 既有 'profile-changed' 阻断）。字段在场时 readLatestBinding 只做形态校验。
 */
export interface AcpLaunchFingerprint {
  readonly command: string
  readonly args: readonly string[]
  readonly envKeys: readonly string[]
  /** Explicit profile env values, represented only by secret-free hashes. */
  readonly explicitEnv?: readonly { readonly key: string; readonly hash16: string }[]
  /** 边界：注册表 profile id。 */
  readonly profileId?: string | null
  /** Assigned after an observed deletion, so a reinstalled route cannot inherit an earlier binding. */
  readonly profileInstance?: string
  /** 历史字段名：存储 runtime 绑定 id；普通 profile 记 null，重构不改写旧绑定。 */
  readonly descriptorId?: string | null
  /** 边界：历史 descriptor 钉版字段（versionPolicy 已移除，新指纹恒 null；保留以兼容旧 binding 形状）。 */
  readonly adapterVersion?: string | null
  readonly wrappedCliVersion?: string | null
  /** 历史凭证引用字段；当前实现恒为 null，不接管 Agent 凭证。 */
  readonly envRefs?: readonly { readonly key: string; readonly present: boolean }[] | null
  /** 边界：executable override env 的 `{name,present}`（无声明记 null）。 */
  readonly executableOverride?: { readonly name: string; readonly present: boolean } | null
  /** Native final state-location env shape: fixed keys, presence, and value hashes only. */
  readonly nativeStateEnv?:
    readonly { readonly key: string; readonly present: boolean; readonly hash16?: string }[] | null
  /** Sorted explicit host tool selection hash; null when no host tools are exposed. */
  readonly mcpFingerprint?: string | null
}

/** initialize 握手回报的 agent 身份（`agentInfo`；未回报字段如实缺省）。 */
export interface AcpBindingAgentInfo {
  readonly name?: string
  readonly version?: string
}

/** A user-selected mode belongs to one exact ACP binding, never a replacement session. */
export interface AcpModeIntent {
  readonly bindingKey: string
  readonly modeId: string
}

/** Most recent completed turn on one model within an exact ACP binding. */
export interface AcpManagedModelTurn {
  readonly model: string
  /** Zero until this model completes a successful response. */
  readonly ordinal: number
  readonly failureOrdinal?: number | null
  readonly cancelledOrdinal?: number | null
  /** Occupancy from this exact successful prompt, or null when none was observed. */
  readonly used: number | null
  /** Most recent window observed on this model in this binding. */
  readonly size: number | null
  readonly costAmount?: number | null
  readonly costCurrency?: string | null
}

/** A confirmed target is the contract for every later dispatch on this binding. */
export interface AcpManagedModelIntent {
  readonly revision: number
  readonly bindingKey: string
  readonly optionId: string
  readonly target: string
  readonly confirmed: boolean
}

/** A member's unapplied model intent belongs to one exact ACP binding. */
export interface AcpMemberModelSelection {
  readonly bindingKey: string
  readonly model: string
  /** Exact next Session event sequence before this unapplied intent was saved. Absent on legacy rows. */
  readonly sessionSeq?: number
  /** Native recorded selection at that cut, serialized as a bounded comparison key. */
  readonly nativeSelectionKey?: string
}

const ACP_MEMBER_BINDING_KEY_MAX = 8192

/** Reference the last settled reply without duplicating its content in the sidecar. */
export function continuationSourceKey(owner: string, binding: AcpBindingData): string | undefined {
  if (!binding.committedPromptOrdinal) return binding.historyContinuationSource
  return acpCanonicalHash16([
    owner,
    binding.profileId,
    binding.generation,
    binding.agentSessionId,
    binding.bindingEpoch,
    acpCanonicalHash16(binding.launchFingerprint),
    binding.committedPromptOrdinal,
  ])
}

export function modeIntentBindingKey(binding: AcpBindingData): string {
  return stableStringify([
    binding.provider,
    binding.agentSessionId,
    binding.generation,
    binding.bindingEpoch,
    binding.launchFingerprint,
  ])
}

/**
 * ACP binding：dsh sessionId → ACP 侧会话的绑定事实（resume 路由 marker-first 的
 * 依据）。`provider` 是路由 id（`acp-<id>`），`agentSessionId` 喂给 `session/load`。
 *
 * 下列字段**全部必填**（缺字段 = 不可用 binding，
 * {@link AcpSidecar.readLatestBinding} 判 `{status:'outdated'}`）：
 * - `dshCommittedSeq`：本 binding 担保的 DSH 日志已提交前缀上界（写 binding 时
 *   建立 turn 起点处的 `session.seq`；此后每个 turn 收束时刷新到最新日志尖）。
 *   重启对账以 `[historyBaseSeq, dshCommittedSeq)` 为期望可见历史的取材区间。
 * - `historyBaseSeq`：本 ACP 代际可见历史的起始 seq（全新建立 = 建立 turn 起点；
 *   load 续代 = 沿用被加载 binding 的值；rebindBlank 新代际 = 重开 turn 起点——
 *   显式放弃的旧 ACP 上下文不参与期望序列）。
 * - `generation`：每 dsh session 从 1 单调递增；每次 `session/new` 重建 +1
 *   （load 续代不变）。
 */
export interface AcpBindingData {
  readonly provider: string
  readonly agentSessionId: string
  /** 注册表 profile id（路由 `acp-<id>` 的 `<id>` 部分）。 */
  readonly profileId: string
  /** 建立时会话 cwd 的 canonical 形态（realpath）。 */
  readonly canonicalCwd: string
  readonly launchFingerprint: AcpLaunchFingerprint
  readonly agent: AcpBindingAgentInfo
  /** initialize 协商出的 ACP protocolVersion。 */
  readonly protocolVersion: number
  /** agentCapabilities canonical JSON 的 sha256-16（预检只记录不阻断；loadSession 缺席另有 'capability-missing'）。 */
  readonly capabilityHash: string
  /** configOptions（id+当前值）+ currentModeId canonical JSON 的 sha256-16（预检只记录不阻断）。 */
  readonly configHash: string
  readonly generation: number
  /** Monotonic marker separating ACP rebind generations. */
  readonly bindingEpoch: number
  /** Number of successfully committed ACP prompts represented by this binding. */
  readonly committedPromptOrdinal: number
  /** Last settled reply used to seed a replacement. No transcript is stored here. */
  readonly historyContinuationSource?: string
  readonly historyControlKey?: string
  /** Project membership observed when the original Session was bound. */
  readonly workspaceId?: string | null
  /** The published Host attests local execution; other subprocess providers expose no durable world identity. */
  readonly executionHost?: 'local' | 'unidentified'
  /** 本代际可见历史的起始 seq（含；见类型注释）。 */
  readonly historyBaseSeq: number
  /** 建立时间（epoch 毫秒）。 */
  readonly establishedAt: number
  /** 本 binding 担保的 DSH 已提交日志前缀上界（不含；见类型注释）。 */
  readonly dshCommittedSeq: number
}

/** {@link AcpSidecar.readLatestBinding} 的读出模型：最新一条合法 binding + 落盘时间。 */
export type AcpBindingRecord = AcpBindingData & { readonly time: number }

/**
 * {@link AcpSidecar.readLatestBinding} 的结果：最新 binding payload 语义校验通过 →
 * `{status:'ok'}`；存在 binding 行但缺 必填字段/语义畸形 →
 * `{status:'outdated'}`（不可用 binding，调用方映射 'binding-outdated'）；
 * 无 binding 行（或库不存在）→ `undefined`（与「不可用」明确区分）。
 */
export type AcpBindingLookup =
  { readonly status: 'ok'; readonly binding: AcpBindingRecord } | { readonly status: 'outdated' }

/**
 * reconciliation-required 的原因词表（sidecar `reconciliation` 记录的
 * `cause` 字段 + turn 失败错误 `ACP_RECONCILIATION_REQUIRED` 的分类）：
 * - 预检不一致：`cwd-changed`/`profile-changed`/`agent-changed`/`protocol-changed`
 * - 恢复路径失败：`capability-missing`（未广告 loadSession）/`id-not-found`
 *   （list 确定 miss）/`load-failed`（load 抛错）
 * - 回放对账失败：`replay-overflow`（staging 缓冲溢出）/`replay-diverged`
 *   （回放与 DSH 前缀数量/顺序/内容不符）/`dsh-log-diverged`（DSH 日志在
 *   担保前缀之后还有非崩溃尾巴的可见事件）/`dsh-log-truncated`（DSH 可见历史
 *   短于 agent 回放）
 * - binding 不可用：`binding-in-use`（双绑守卫冲突）/`binding-missing`
 *   （日志有 ACP 历史但无 binding——sidecar 丢失）/`binding-outdated`
 * （binding 缺 必填字段）/`backend-conflict`（binding、日志或恢复请求的
 * execution provider 互相矛盾）
 */
export type AcpReconciliationCause =
  | 'cwd-changed'
  | 'profile-changed'
  | 'agent-changed'
  | 'protocol-changed'
  | 'capability-missing'
  | 'id-not-found'
  | 'load-failed'
  | 'replay-overflow'
  | 'replay-diverged'
  | 'dsh-log-diverged'
  | 'dsh-log-truncated'
  | 'binding-in-use'
  | 'binding-missing'
  | 'binding-outdated'
  | 'backend-conflict'

/** Durable current recovery state. Unlike the append-only audit stream this is
 * the small, directly readable state that survives refresh/restart and drives
 * the composer/recovery UI. */
export type AcpRecoveryStateKind =
  | 'healthy'
  | 'reconnect-required'
  | 'outcome-unknown'
  | 'reconciliation-required'
  | 'session-lost'
  | 'local-history-damaged'
  | 'resumed-unverified'

/** Last IM sequence visible when the previous ACP dispatch disconnected, scoped to one admitted conversation. */
export interface AcpImDisconnect {
  readonly scope: string
  readonly seq: number
  readonly at: number
}

export interface AcpRecoveryState {
  readonly dshSessionId: string
  readonly kind: AcpRecoveryStateKind
  readonly cause?: string
  readonly detail?: string
  readonly provider?: string
  readonly acpSessionId?: string
  readonly generation?: number
  readonly imDisconnect?: AcpImDisconnect
  readonly disconnectedDispatchKey?: string
  readonly interruptedTurnId?: string
  /** Known, settled cwd handoff deferred by User Stop; never an uncertain fork. */
  readonly targetCwd?: string
  /** Last time the host attempted a non-healthy recovery transition. */
  readonly lastAttemptAt?: number
  /** Explicit user action, when the recovery surface records one. */
  readonly lastUserAction?: string
  readonly updatedAt: number
}

/** A launch edit cannot acknowledge an uncertain dispatch or supersede another recovery decision. */
export function permitsLaunchVerification(
  state: AcpRecoveryState | undefined,
  id: string,
  binding: AcpBindingData,
  disconnectedDispatchKey?: string,
): boolean {
  if (state === undefined) return disconnectedDispatchKey === undefined
  if (state.dshSessionId !== id || state.lastUserAction === 'rebind-blank') return false
  if (disconnectedDispatchKey !== undefined)
    return (
      hasReconnectableDispatch(state) &&
      state.disconnectedDispatchKey === disconnectedDispatchKey &&
      state.provider === binding.provider &&
      state.acpSessionId === binding.agentSessionId &&
      state.generation === binding.generation
    )
  if (state.disconnectedDispatchKey) return false
  if (
    state.kind !== 'healthy' &&
    !(state.kind === 'reconnect-required' && state.cause === 'load-failed') &&
    !(state.kind === 'reconciliation-required' && state.cause === 'profile-changed')
  )
    return false
  return (
    (state.acpSessionId === undefined || state.acpSessionId === binding.agentSessionId) &&
    (state.provider === undefined || state.provider === binding.provider) &&
    (state.generation === undefined || state.generation === binding.generation)
  )
}

export function hasReconnectableDispatch(
  state: AcpRecoveryState | undefined,
): state is AcpRecoveryState & { readonly disconnectedDispatchKey: string } {
  return Boolean(
    state?.disconnectedDispatchKey &&
    ((state.kind === 'outcome-unknown' &&
      (state.cause === 'transport-disconnected' ||
        (state.cause === 'dispatch-unconfirmed' && state.lastUserAction === 'retry-original'))) ||
      (state.kind === 'reconnect-required' && state.cause === 'load-failed')),
  )
}

/**
 * `reconciliation` 记录的载荷：进入 reconciliation-required 的事实。
 * `detail` 是有界、无秘密的人类可读摘要（分叉 index 与两侧截断摘要等）；
 * `acpSessionId`（在场时）由 envelope 的 acpSessionId 冗余一份。
 */
export interface AcpReconciliationData {
  readonly cause: AcpReconciliationCause
  readonly detail?: string
  readonly acpSessionId?: string
  readonly generation?: number
}

/** Non-blocking result of comparing a session/load replay with DSH-visible history. */
export interface AcpReplayAssessmentData {
  /** Absent on historical records whose restore mechanism was not recorded. */
  readonly method?: 'reused' | 'resumed' | 'loaded' | 'history'
  readonly status: 'matched' | 'different' | 'overflow' | 'not-compared' | 'unavailable'
  readonly detail?: string
  readonly acpSessionId?: string
  readonly generation?: number
}

/** {@link AcpSidecar.listBindings} 的行项：一份有效 binding + 其所属 dsh sessionId（行键）。 */
export interface AcpBoundSessionBinding {
  readonly dshSessionId: string
  readonly binding: AcpBindingRecord
}

/**
 * v2 envelope 形态（`audit` 表行的逻辑视图）。字段语义见模块注释。
 */
interface AcpSidecarEnvelopeV2 {
  readonly schemaVersion: typeof ACP_SIDECAR_SCHEMA_VERSION
  readonly recordId: string
  readonly seq: number
  readonly time: number
  readonly kind: AcpSidecarKind
  readonly dshSessionId: string
  readonly acpProviderId?: string
  readonly acpSessionId?: string
  readonly payload: AcpSidecarPayloadByKind[AcpSidecarKind]
}

/** 统一读取模型的公共 envelope 字段。 */
interface AcpSidecarEntryBase {
  /** 记录格式版本（恒为 v2）。 */
  readonly schemaVersion: typeof ACP_SIDECAR_SCHEMA_VERSION
  /** 落盘时间（epoch 毫秒）。 */
  readonly time: number
  /** per session 单调序号。 */
  readonly seq: number
  /** 稳定记录 id（派生规则见模块注释）。 */
  readonly recordId: string
  /** 宿主 dsh 会话 id（行键）。 */
  readonly dshSessionId: string
  /** ACP provider 路由 id（`acp-<id>`）；仅 binding 行有（推导自 payload.provider）。 */
  readonly acpProviderId?: string
  /** ACP 侧会话 id；binding 恒有，permission asked/decided（此后）/ reconciliation（在场时）推导自 payload。 */
  readonly acpSessionId?: string
}

/**
 * sidecar 记录的 `kind` 全集（判别联合的判别值）：`binding`/`permission`、
 * `reconciliation`（恢复对账失败 → reconciliation-required 的事实记录，载荷见
 * {@link AcpReconciliationData}）； 新增 `degradation`（tool result 内容
 * 降级事实，载荷见 {@link AcpDegradationAuditData}）； 新增 `session-fork`
 *（DSH fork 是否调用 ACP session/fork 及受控降级原因，载荷见
 * {@link AcpSessionForkAuditData}）。
 */
export interface AcpFileSystemAuditData {
  readonly operation: 'read' | 'write'
  readonly path: string
  readonly bytes: number
  readonly beforeHash: string | null
  readonly afterHash: string | null
  readonly outcome: 'ok' | 'error' | 'aborted' | 'timeout' | 'concurrent-change'
  readonly acpSessionId: string
  readonly profileId: string
  /** Content-free failure classification for diagnosing agent read requests. */
  readonly reason?: string
  /** Original ACP read window when it was a safe integer. */
  readonly line?: number
  readonly limit?: number
}

export type AcpSidecarKind =
  | 'binding'
  | 'permission'
  | 'reconciliation'
  | 'replay-assessment'
  | 'degradation'
  | 'filesystem'
  | 'terminal'
  | 'session-fork'

/** Single source of truth for sidecar kind → payload decoding/storage shape. */
export interface AcpSidecarPayloadByKind {
  binding: AcpBindingData
  permission: AcpPermissionAuditData
  reconciliation: AcpReconciliationData
  'replay-assessment': AcpReplayAssessmentData
  degradation: AcpDegradationAuditData
  filesystem: AcpFileSystemAuditData
  terminal: AcpTerminalAuditData
  'session-fork': AcpSessionForkAuditData
}

/** 写/读路径共同承认的 v2 kind 全集（行校验用）。 */
const ACP_SIDECAR_KINDS: readonly AcpSidecarKind[] = [
  'binding',
  'permission',
  'reconciliation',
  'replay-assessment',
  'degradation',
  'filesystem',
  'terminal',
  'session-fork',
]

/**
 * 同步 durable 路径的 kind（有界审计队列）：append 落库 commit 后才 resolve。
 * - `binding`：binding 先于 prompt，见 src/host/composition/profile-adapter.ts；
 * - `permission`：审批桥 fail-closed（append reject → cancelled，见
 *   src/domain/policy/permissions.ts）。
 * `filesystem` 也同步落库：文件操作是已经发生的外部副作用，不能在队列尚未
 * flush 时向调用方返回成功。其余 kind 进有界内存队列（见
 * {@link ACP_SIDECAR_AUDIT_QUEUE_LIMIT}）。
 */
const ACP_SIDECAR_SYNC_KINDS: readonly AcpSidecarKind[] = [
  'binding',
  'permission',
  'filesystem',
  'terminal',
  'session-fork',
]

/**
 * 统一读取模型（判别联合，`kind` 判别）：`data` 访问器即落库 payload 的原内容
 * （内容消费契约不变，envelope 只是包装层）。
 */
export type AcpSidecarEntry = {
  [K in AcpSidecarKind]: AcpSidecarEntryBase & { readonly kind: K; readonly data: AcpSidecarPayloadByKind[K] }
}[AcpSidecarKind]

/** {@link AcpSidecar.append} 的入参：`time` 可缺省（由 store 的 `now()` 补齐）。 */
export type AcpSidecarEntryInput = {
  [K in AcpSidecarKind]: { readonly kind: K; readonly time?: number; readonly data: AcpSidecarPayloadByKind[K] }
}[AcpSidecarKind]

/** 补齐 `time` 后的待落盘记录（envelope 分量由 store 分配）。 */
type StampedEntry = {
  [K in AcpSidecarKind]: { readonly kind: K; readonly time: number; readonly data: AcpSidecarPayloadByKind[K] }
}[AcpSidecarKind]

/**
 * sidecar 存储面（的唯一审计/binding 通道；SQLite WAL 承载）。
 *
 * 接口语义门槛（JSONL 时代钉版，本实现全数保持）：非法 sessionId **同步**抛
 * TypeError（契约违例，非运行时失败），I/O 失败才走 Promise 拒绝；
 * readLatestBinding 的 ok/outdated/undefined 三态；listBindings 只计入 ok。
 * SQLite 要么库损坏要么不损坏；库无法打开时 open 即 fail loud。
 */
export interface AcpSidecar {
  syncProfileInstances(profileIds: readonly string[]): ReadonlyMap<string, string>
  readonly independentSessions?: IndependentSessionRequests
  /** 存储根目录（`<dshHome>/dsh-acp`）。 */
  readonly root: string
  /** Synchronously initialize a durable journal identity; storage failure throws before publication. */
  initializeNativeForkScope(): string
  readHandoff(sessionId: string, id?: string, destinationOnly?: boolean): HandoffRecord | undefined
  writeHandoff(record: HandoffRecord): HandoffRecord
  /** Record one verified ordinary native fork; retries agree exactly or fail. */
  recordNativeFork(source: AcpNativeForkSource): Promise<void>
  /** Durable explicit source; absence never licenses guessing from copied events. */
  readNativeFork(sessionId: SessionId): Promise<AcpNativeForkSource | undefined>
  /**
   * 追加一条记录。`binding`/`permission` 同步落库 commit 后才 resolve（durable
   * 语义）；其余 kind 进有界内存队列、入队即 resolve（绝不阻塞 turn，flush 落齐，
   * 见模块注释「有界审计队列」）。幂等去重副作用：待写记录是 permission decided
   * 且同去重键的 decided 已存在 → **跳过本次写入并正常 resolve**——重连重放不
   * 生成重复决定（审批 correlation）。
   * @param sessionId - dsh 会话 id（行键；非法字符抛 TypeError）。
   * @param entry - 待落盘记录；`time` 缺省时由 store 时钟补齐。
   */
  append(sessionId: SessionId, entry: AcpSidecarEntryInput): Promise<void>
  commitHistoryContinuation(sessionId: SessionId, previous: AcpBindingData, replacement: AcpBindingData): Promise<void>
  /** Record read-only recovery of the original native session without settling or deleting any input. */
  commitOriginalReconnect(
    sessionId: SessionId,
    binding: AcpBindingData,
    previous: AcpRecoveryState | undefined,
    pendingKey: string | undefined,
    method: 'reused' | 'resumed' | 'loaded',
  ): Promise<void>
  /** Commit a confirmed cwd fork against its exact durable parent and fork intent. */
  commitDirectoryFork(
    sessionId: SessionId,
    parent: AcpBindingData,
    replacement: AcpBindingData,
    model?: { readonly id: string; readonly value: string },
  ): Promise<void>
  /** Adopt the new launch of the restored original session without settling any disconnected input. */
  commitVerifiedLaunch(
    sessionId: SessionId,
    previous: AcpBindingData,
    launch: AcpLaunchFingerprint,
    model?: { readonly id: string; readonly value: string },
    method?: 'loaded' | 'resumed',
    disconnectedDispatchKey?: string,
  ): Promise<AcpBindingData>
  /** Persist the dispatch uncertainty before crossing the ACP process boundary. */
  beginDispatch(record: AcpDispatchRecord, interruptedDispatchKey?: string): Promise<void>
  /** Mark a previously durable dispatch complete; idempotent for settled rows. */
  settleDispatch(sessionId: SessionId, key: string, settledAt?: number): Promise<void>
  /** Read a dispatch ledger row after restart. */
  readDispatch(sessionId: SessionId, key: string): Promise<AcpDispatchRecord | undefined>
  hasUncertainDispatch(sessionId: SessionId): Promise<boolean>
  readUncertainDispatchKey(sessionId: SessionId): Promise<string | undefined>
  /** Clear a user-reviewed dispatch, or an exact key proven not to have crossed the RPC boundary. */
  clearDispatch(sessionId: SessionId, key?: string): Promise<void>
  recordManagedModelTurn(sessionId: SessionId, bindingKey: string, turn: AcpManagedModelTurn): Promise<void>
  recordManagedModelInterruption(
    sessionId: SessionId,
    bindingKey: string,
    model: string,
    ordinal: number,
    outcome: 'failed' | 'cancelled',
  ): Promise<void>
  clearManagedModelFailures(sessionId: SessionId, bindingKey: string, throughOrdinal: number): Promise<void>
  readManagedModelTurns(sessionId: SessionId, bindingKey: string): Promise<AcpManagedModelTurn[]>
  /** Upsert one external ACP activity, preserving its first-seen sequence. */
  upsertActivity(record: AcpActivityInput): Promise<AcpActivityRecord>
  /** Opening snapshot, ordered by stable first-seen activity sequence. */
  activitySnapshot(
    sessionId: SessionId,
    limit?: number,
    filter?: AcpActivityFilter,
  ): Promise<readonly AcpActivityRecord[]>
  /** Bounded activity revisions after a durable revision cursor. */
  activityPage(
    sessionId: SessionId,
    afterSeq: number,
    limit?: number,
    filter?: AcpActivityFilter,
    throughRevision?: number,
  ): Promise<readonly AcpActivityRecord[]>
  /** Current durable activity head. */
  activityHead(sessionId: SessionId, filter?: AcpActivityFilter): Promise<number>
  /**
   * Read-only ownership proof for a cold activity source. A session is trusted
   * only when it has a valid persisted ACP binding or an activity row whose
   * durable owner is that same session; missing/corrupt stores return false or
   * reject rather than granting access.
   */
  hasDurableActivityOwner(sessionId: SessionId): Promise<boolean>
  /** Exact child ids created by the external-subagent projection bridge. */
  listProjectedSubagentIds(): Promise<readonly string[]>
  /** Durable projection rows used to converge an interrupted two-store commit. */
  listProjectedSubagentActivities(): Promise<readonly AcpActivityRecord[]>
  /** Subscribe to committed revisions. The returned disposer is idempotent. */
  subscribeActivity(sessionId: SessionId, filter: AcpActivityFilter, subscriber: AcpActivitySubscriber): () => void
  /**
   * 最新一条 binding 的判定（语义门槛）：bindings 索引行的 payload 全字段
   * 语义校验通过 → `{status:'ok', binding}`；不通过 → `{status:'outdated'}`
   * （**不回退**——索引表只保留最新一条，最新即权威）；无 binding 行/库不存在
   * → `undefined`（resume 回退 request/header 窥测的信号）。
   */
  readLatestBinding(sessionId: SessionId): Promise<AcpBindingLookup | undefined>
  /** Read the durable recovery state; missing rows mean healthy/never degraded. */
  readRecoveryState(sessionId: SessionId): Promise<AcpRecoveryState | undefined>
  /** Atomically replace the current recovery state for a DSH session. */
  writeRecoveryState(state: AcpRecoveryState, options?: { readonly clearDispatch?: true }): Promise<void>
  /**
   * 全量 binding 索引（双绑守卫的唯一消费点 = host composition 的
   * resume 路由）：查 bindings 表全部行，仅语义校验通过（`{status:'ok'}`）者计入
   * （畸形行跳过并 warn；库不存在 → 空数组）。
   */
  listBindings(): Promise<readonly AcpBoundSessionBinding[]>
  /** Historical route hints only. Validate the specific session with readLatestBinding before use. */
  listBoundProviders(): Promise<readonly string[]>
  /** 该 sessionId 全量合法 entry（按 seq 升序；行级校验失败者跳过并 warn）；库不存在 → 空数组。 */
  list(sessionId: SessionId): Promise<readonly AcpSidecarEntry[]>
  /** Cursor-paged audit read. Only the requested bounded window is decoded. */
  listPage(
    sessionId: SessionId,
    afterSeq: number,
    limit: number,
    throughSeq?: number,
  ): Promise<readonly AcpSidecarEntry[]>
  /** Snapshot-only physical page; advances across malformed stored rows. */
  listPageScan(
    sessionId: SessionId,
    afterSeq: number,
    limit: number,
    throughSeq: number,
  ): Promise<{
    readonly entries: readonly AcpSidecarEntry[]
    readonly scannedThrough: number
    readonly scannedRecords: number
    readonly unreadableRecords: number
    readonly hasMore: boolean
  }>
  /** Flush queued audit records and return the fixed durable high-water mark. */
  auditHead(sessionId: SessionId): Promise<number>
  /**
   * 写入（upsert）该会话的 last-known option 快照（输入须先经
   * `acpOptionsSnapshotOf` 标准化）。同步 durable；写失败 reject
   * （调用方按「last-known 展示面」纪律降级为 warn，不翻转主链路）。
   */
  writeOptionSnapshot(sessionId: SessionId, snapshot: AcpOptionsSnapshotRecord): Promise<void>
  /** Pending user selection, scoped to an exact ACP binding. */
  readManagedModelIntent(sessionId: SessionId): Promise<AcpManagedModelIntent | undefined>
  changeManagedModelIntent(
    sessionId: SessionId,
    next: Omit<AcpManagedModelIntent, 'revision'>,
    previous?: AcpManagedModelIntent,
  ): Promise<AcpManagedModelIntent>
  readModeIntent(sessionId: SessionId): Promise<AcpModeIntent | undefined>
  writeModeIntent(sessionId: SessionId, intent: AcpModeIntent): Promise<void>
  clearModeIntent(sessionId: SessionId, intent: AcpModeIntent): Promise<void>
  /** Persist an unapplied model intent for a teammate binding. */
  readMemberModelSelection(sessionId: SessionId): Promise<AcpMemberModelSelection | undefined>
  clearMemberModelSelection(sessionId: SessionId, selection: AcpMemberModelSelection): Promise<void>
  /** 读该会话的 last-known option 快照；无行/畸形 → `undefined`（畸形行 warn 一次）。 */
  readOptionSnapshot(sessionId: SessionId): Promise<AcpOptionsSnapshotRecord | undefined>
  /**
   * 落齐非审批审计队列：排队记录批量事务落库后做一轮 WAL checkpoint
   * （PASSIVE）并复 chmod wal/shm。生产接线：AcpAgent turn 收束与 dispose 前调用；
   * 读路径内部同样先落齐。队列空 → no-op。
   */
  flush(): Promise<void>
  /** 关闭存储：落齐队列 + WAL checkpoint（TRUNCATE）+ 关闭连接。幂等；之后的方法调用会按需重开库。 */
  dispose(): Promise<void>
}

/** {@link createAcpSidecar} 的构造项。 */
export interface AcpSidecarOptions {
  readonly uncommittedWithdrawals?: UncommittedWithdrawals
  /** 存储根目录（调用方负责选址；生产为 `dshHomePath('dsh-acp')`）。 */
  readonly root: string
  /** 时钟（`time` 缺省补齐用；默认 `Date.now`，测试注入确定性）。 */
  readonly now?: (() => number) | undefined
  /** 诊断出口（行级校验失败计数、队列丢弃、库打开失败等；默认 noop）。 */
  readonly warn?: ((message: string) => void) | undefined
  /** 非审批审计队列上限（默认 {@link ACP_SIDECAR_AUDIT_QUEUE_LIMIT}；测试注入小队列）。 */
  readonly queueLimit?: number | undefined
}

/**
 * 行键安全边界（JSONL 时代是文件名边界，SQLite 时代保留为纵深防御与契约稳定）：
 * dsh SessionId 实为 ULID 风格安全串，但 sidecar 是持久化边界，不接受信任上游——
 * 白名单字符且排除 `.`/`..`，违例抛 TypeError。
 */
const SAFE_SESSION_ID = /^[A-Za-z0-9._-]+$/

function assertSafeSessionId(sessionId: string): void {
  if (!SAFE_SESSION_ID.test(sessionId) || sessionId === '.' || sessionId === '..') {
    throw new TypeError(`dsh-acp sidecar: session id is not safe for storage: ${JSON.stringify(sessionId)}`)
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function toRecoveryState(raw: unknown): AcpRecoveryState | undefined {
  if (!isPlainObject(raw) || typeof raw.dshSessionId !== 'string' || raw.dshSessionId.length === 0) return undefined
  const kinds: readonly string[] = [
    'healthy',
    'reconnect-required',
    'outcome-unknown',
    'reconciliation-required',
    'session-lost',
    'local-history-damaged',
    'resumed-unverified',
  ]
  if (typeof raw.kind !== 'string' || !kinds.includes(raw.kind)) return undefined
  if (typeof raw.updatedAt !== 'number' || !Number.isFinite(raw.updatedAt)) return undefined
  const im = raw.imDisconnect
  if (
    im !== undefined &&
    (!isPlainObject(im) ||
      typeof im.scope !== 'string' ||
      !/^[a-f0-9]{64}$/.test(im.scope) ||
      !Number.isSafeInteger(im.seq) ||
      Number(im.seq) < 1 ||
      !Number.isSafeInteger(im.at) ||
      Number(im.at) < 1)
  )
    return undefined
  for (const key of [
    'cause',
    'detail',
    'provider',
    'acpSessionId',
    'interruptedTurnId',
    'disconnectedDispatchKey',
    'targetCwd',
  ] as const) {
    if (key in raw && raw[key] !== undefined && typeof raw[key] !== 'string') return undefined
  }
  if (
    'generation' in raw &&
    raw.generation !== undefined &&
    (!Number.isInteger(raw.generation) || (raw.generation as number) < 0)
  )
    return undefined
  for (const key of ['lastAttemptAt'] as const) {
    if (key in raw && raw[key] !== undefined && (typeof raw[key] !== 'number' || !Number.isFinite(raw[key] as number)))
      return undefined
  }
  if (
    'lastUserAction' in raw &&
    raw.lastUserAction !== undefined &&
    (typeof raw.lastUserAction !== 'string' || raw.lastUserAction.length > 256)
  )
    return undefined
  return raw as unknown as AcpRecoveryState
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 从 payload 推导 envelope 的 acp 身份字段（可推导才落，不编造）：binding 恒有
 * provider+agentSessionId；permission 的 asked 与 decided 载荷均带 agentSessionId
 * （decided 也落——与 src/domain/policy/events.ts 的载荷定义对齐）；
 * reconciliation 仅 acpSessionId（在场时）；degradation 等 payload 无 acp
 * 身份可推导，恒 `{}`。
 * payload 语义畸形时缺省（语义校验是读路径消费方的事，写路径不抛）。
 */
function deriveAcpIds(kind: AcpSidecarKind, data: unknown): { acpProviderId?: string; acpSessionId?: string } {
  if (!isPlainObject(data)) return {}
  if (kind === 'binding') {
    const agentSessionId =
      typeof data.agentSessionId === 'string' && data.agentSessionId.length > 0 ? data.agentSessionId : undefined
    const provider = typeof data.provider === 'string' && data.provider.length > 0 ? data.provider : undefined
    return {
      ...(provider === undefined ? {} : { acpProviderId: provider }),
      ...(agentSessionId === undefined ? {} : { acpSessionId: agentSessionId }),
    }
  }
  if (kind === 'reconciliation') {
    const acpSessionId =
      typeof data.acpSessionId === 'string' && data.acpSessionId.length > 0 ? data.acpSessionId : undefined
    return acpSessionId === undefined ? {} : { acpSessionId }
  }
  if (kind === 'filesystem') {
    const acpSessionId =
      typeof data.acpSessionId === 'string' && data.acpSessionId.length > 0 ? data.acpSessionId : undefined
    return acpSessionId === undefined ? {} : { acpSessionId }
  }
  if (kind === 'terminal') {
    const acpSessionId =
      typeof data.acpSessionId === 'string' && data.acpSessionId.length > 0 ? data.acpSessionId : undefined
    return acpSessionId === undefined ? {} : { acpSessionId }
  }
  if (kind === 'session-fork') {
    const acpSessionId =
      typeof data.agentSessionId === 'string' && data.agentSessionId.length > 0 ? data.agentSessionId : undefined
    return acpSessionId === undefined ? {} : { acpSessionId }
  }
  if (kind !== 'permission') return {}
  const agentSessionId =
    typeof data.agentSessionId === 'string' && data.agentSessionId.length > 0 ? data.agentSessionId : undefined
  // asked 与 decided 均带 agentSessionId（decided 也落——见 events.ts），
  // 可推导即落 envelope acpSessionId。
  return agentSessionId === undefined ? {} : { acpSessionId: agentSessionId }
}

/**
 * canonical JSON（对象键排序递归；`undefined` 值的对象键跳过——与 JSON.stringify
 * 的落盘语义对齐）：recordId 内容哈希与 payload 列的稳定形态（与生产者键序无关）。
 */
function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => stableStringify(item)).join(',')}]`
  if (isPlainObject(value)) {
    const body = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
      .join(',')
    return `{${body}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * canonical JSON 的 sha256 前 16 hex（binding 的 capabilityHash/configHash
 * 算法；与 recordId 的内容哈希同源，测试夹具用同一导出保证一致）。
 */
export function acpCanonicalHash16(value: unknown): string {
  return createHash('sha256').update(stableStringify(value)).digest('hex').slice(0, 16)
}

/** Keep historical decision keys; review retries are independently identified by attempt and phase. */
function permissionDedupeKeyOf(kind: string, data: unknown): string | undefined {
  if (kind !== 'permission' || !isPlainObject(data)) return undefined
  const requestId = typeof data.requestId === 'string' && data.requestId.length > 0 ? data.requestId : undefined
  const agentSessionId =
    typeof data.agentSessionId === 'string' && data.agentSessionId.length > 0 ? data.agentSessionId : undefined
  const toolCallId = typeof data.toolCallId === 'string' && data.toolCallId.length > 0 ? data.toolCallId : undefined
  if (data.phase === 'codebuddy-review' && agentSessionId && toolCallId && typeof data.scope === 'string')
    return JSON.stringify([data.phase, agentSessionId, toolCallId, data.scope, data.decision])
  if (requestId === undefined || agentSessionId === undefined || toolCallId === undefined) return undefined
  if (data.phase === 'decision-withdrawn') return JSON.stringify([data.phase, agentSessionId, toolCallId, requestId])
  if (data.phase === 'decided') return `decided:${agentSessionId}:${toolCallId}:${requestId}`
  if (
    (data.phase === 'ai-review-started' || data.phase === 'ai-review-result') &&
    typeof data.attemptId === 'string' &&
    data.attemptId
  )
    return JSON.stringify([data.phase, agentSessionId, toolCallId, requestId, data.attemptId])
  return undefined
}

/** 非 decided 记录的 recordId 基座：`h:<sha256(canonical [kind,time,payload])>` 前 16 hex。 */
function contentRecordIdBase(kind: AcpSidecarKind, time: number, data: unknown): string {
  return `h:${createHash('sha256')
    .update(stableStringify([kind, time, data]))
    .digest('hex')
    .slice(0, 16)}`
}

/** audit 表行（SELECT 的原始形态）。 */
interface AuditRow {
  readonly record_id: string
  readonly dsh_session_id: string
  readonly seq: number
  readonly time: number
  readonly kind: string
  readonly acp_provider_id: string | null
  readonly acp_session_id: string | null
  readonly dedupe_key: string | null
  readonly payload: string
}

/** bindings 表行。 */
interface BindingRow {
  readonly dsh_session_id: string
  readonly time: number
  readonly acp_provider_id: string | null
  readonly acp_session_id: string | null
  readonly payload: string
}

interface ActivityRow {
  readonly display_detail?: unknown
  readonly content_index?: unknown
  readonly dsh_session_id?: unknown
  readonly activity_id?: unknown
  readonly owner_dsh_session_id?: unknown
  readonly prompt_anchor_message_id?: unknown
  readonly activity_seq?: unknown
  readonly revision_seq?: unknown
  readonly time?: unknown
  readonly kind?: unknown
  readonly status?: unknown
  readonly presentation?: unknown
  readonly raw_detail?: unknown
  readonly raw_detail_ref?: unknown
}

/** 排队中的非审批审计；seq 与 record id 在写事务中按数据库事实分配。 */
interface QueuedAudit {
  readonly sessionId: string
  readonly entry: StampedEntry
}

const SCHEMA_SQL = `
${independentSessionSchema}
CREATE TABLE IF NOT EXISTS audit (
  record_id TEXT NOT NULL,
  dsh_session_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  acp_provider_id TEXT,
  acp_session_id TEXT,
  dedupe_key TEXT,
  payload TEXT NOT NULL,
  PRIMARY KEY (dsh_session_id, record_id)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS audit_session_seq ON audit(dsh_session_id, seq);
CREATE TABLE IF NOT EXISTS pending_permission_withdrawals (
  dsh_session_id TEXT NOT NULL,
  acp_session_id TEXT NOT NULL,
  tool_call_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  time INTEGER NOT NULL,
  PRIMARY KEY (dsh_session_id, acp_session_id, tool_call_id, request_id)
) STRICT;
CREATE TABLE IF NOT EXISTS managed_model_turns (
  dsh_session_id TEXT NOT NULL,
  binding_key TEXT NOT NULL,
  model TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  failure_ordinal INTEGER,
  cancelled_ordinal INTEGER,
  used INTEGER,
  size INTEGER,
  cost_amount REAL,
  cost_currency TEXT,
  PRIMARY KEY (dsh_session_id, binding_key, model)
) STRICT;
CREATE TABLE IF NOT EXISTS managed_model_failure_acknowledgements (
  dsh_session_id TEXT NOT NULL,
  binding_key TEXT NOT NULL,
  through_ordinal INTEGER NOT NULL CHECK (through_ordinal >= 0),
  PRIMARY KEY (dsh_session_id, binding_key)
) STRICT;
CREATE UNIQUE INDEX IF NOT EXISTS audit_session_dedupe ON audit(dsh_session_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE TABLE IF NOT EXISTS profile_instances (
  profile_id TEXT PRIMARY KEY,
  present INTEGER NOT NULL,
  incarnation TEXT
) STRICT;
CREATE TABLE IF NOT EXISTS bindings (
  dsh_session_id TEXT PRIMARY KEY,
  time INTEGER NOT NULL,
  acp_provider_id TEXT,
  acp_session_id TEXT,
  payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS managed_model_intents (
  dsh_session_id TEXT PRIMARY KEY,
  binding_key TEXT NOT NULL,
  option_id TEXT NOT NULL,
  target TEXT NOT NULL,
  confirmed INTEGER NOT NULL CHECK (confirmed IN (0, 1)),
  revision INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS mode_intents (
  dsh_session_id TEXT PRIMARY KEY,
  binding_key TEXT NOT NULL,
  mode_id TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS option_snapshots (
  dsh_session_id TEXT PRIMARY KEY,
  time INTEGER NOT NULL,
  payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS recovery_states (
  dsh_session_id TEXT PRIMARY KEY,
  time INTEGER NOT NULL,
  last_attempt_at INTEGER,
  last_user_action TEXT,
  payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS native_fork_sources (
  dsh_session_id TEXT PRIMARY KEY,
  payload TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS native_fork_scope (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  scope_id TEXT NOT NULL
) STRICT;
CREATE TABLE IF NOT EXISTS session_handoffs (
  id TEXT PRIMARY KEY, source TEXT NOT NULL, destination TEXT UNIQUE,
  revision INTEGER NOT NULL, payload TEXT NOT NULL
) STRICT;
CREATE INDEX IF NOT EXISTS session_handoffs_source ON session_handoffs(source);
CREATE TABLE IF NOT EXISTS dispatch_ledger (
  dsh_session_id TEXT NOT NULL,
  dispatch_key TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  state TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  settled_at INTEGER,
  provenance TEXT,
  previous_guard TEXT,
  PRIMARY KEY (dsh_session_id, dispatch_key)
) STRICT;
CREATE TABLE IF NOT EXISTS activity_journal (
  dsh_session_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  owner_dsh_session_id TEXT NOT NULL,
  prompt_anchor_message_id TEXT NOT NULL,
  activity_seq INTEGER NOT NULL,
  revision_seq INTEGER NOT NULL,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  presentation TEXT NOT NULL,
  raw_detail TEXT,
  raw_detail_ref TEXT,
  PRIMARY KEY (dsh_session_id, revision_seq)
) STRICT;
CREATE INDEX IF NOT EXISTS activity_session_id_revision_desc
  ON activity_journal(dsh_session_id, activity_id, revision_seq DESC);
CREATE INDEX IF NOT EXISTS activity_session_anchor_id_revision_desc
  ON activity_journal(dsh_session_id, prompt_anchor_message_id, activity_id, revision_seq DESC);
`

const ACTIVITY_JOURNAL_CURRENT_SCHEMA = `CREATE TABLE activity_journal (
  dsh_session_id TEXT NOT NULL,
  activity_id TEXT NOT NULL,
  owner_dsh_session_id TEXT NOT NULL,
  prompt_anchor_message_id TEXT NOT NULL,
  activity_seq INTEGER NOT NULL,
  revision_seq INTEGER NOT NULL,
  time INTEGER NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  presentation TEXT NOT NULL,
  raw_detail TEXT,
  raw_detail_ref TEXT,
  PRIMARY KEY (dsh_session_id, revision_seq)
) STRICT`

const ACTIVITY_JOURNAL_BASE_COLUMNS = [
  'dsh_session_id',
  'activity_id',
  'owner_dsh_session_id',
  'prompt_anchor_message_id',
  'activity_seq',
  'revision_seq',
  'time',
  'kind',
  'status',
  'presentation',
  'raw_detail',
  'raw_detail_ref',
] as const
const ACTIVITY_JOURNAL_OPTIONAL_COLUMNS = ['content_index', 'display_detail'] as const

function tableColumns(db: DatabaseSync, table: string): Set<string> {
  return new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: string }>).flatMap((row) =>
      typeof row.name === 'string' ? [row.name] : [],
    ),
  )
}

/** Column names and definitions come from the adapter schema. Independent Hosts can upgrade the same database. */
function ensureColumns(db: DatabaseSync, table: string, definitions: Readonly<Record<string, string>>): void {
  const columns = tableColumns(db, table)
  for (const [column, definition] of Object.entries(definitions)) {
    if (columns.has(column)) continue
    try {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`)
    } catch (error) {
      // SQLite has no ADD COLUMN IF NOT EXISTS. A competing migration can win after table_info.
      if (!(error instanceof Error && 'errcode' in error && error.errcode === 1 && tableColumns(db, table).has(column)))
        throw error
    }
  }
}

function ensureActivityJournalOptionalColumns(db: DatabaseSync): void {
  ensureColumns(db, 'activity_journal', { display_detail: 'TEXT', content_index: 'INTEGER' })
}

function ensureActivityJournalIndexes(db: DatabaseSync): void {
  const indexes = [
    {
      name: 'activity_session_id_revision_desc',
      create:
        'CREATE INDEX IF NOT EXISTS activity_session_id_revision_desc ON activity_journal(dsh_session_id, activity_id, revision_seq DESC)',
    },
    {
      name: 'activity_session_anchor_id_revision_desc',
      create:
        'CREATE INDEX IF NOT EXISTS activity_session_anchor_id_revision_desc ON activity_journal(dsh_session_id, prompt_anchor_message_id, activity_id, revision_seq DESC)',
    },
  ] as const
  const findOwner = db.prepare("SELECT tbl_name FROM sqlite_master WHERE type = 'index' AND name = ?")
  for (const index of indexes) {
    const owner = findOwner.get(index.name) as { tbl_name?: unknown } | undefined
    if (owner?.tbl_name === 'activity_journal_legacy') db.exec(`DROP INDEX ${index.name}`)
    db.exec(index.create)
  }
}

/**
 * Import one legacy journal while the caller holds BEGIN IMMEDIATE. Existing
 * primary keys are accepted only when every source field maps to the same
 * stored value; conflicting history stays in the legacy table for later
 * diagnosis/retry. This function never logs row contents.
 */
function copyLegacyActivityRows(db: DatabaseSync): number {
  const legacyColumns = tableColumns(db, 'activity_journal_legacy')
  const targetColumns = [
    ...ACTIVITY_JOURNAL_BASE_COLUMNS,
    ...ACTIVITY_JOURNAL_OPTIONAL_COLUMNS.filter((column) => legacyColumns.has(column)),
  ]
  const source = targetColumns.map((column) => {
    let expression: string = column
    if (column === 'revision_seq' && !legacyColumns.has('revision_seq')) expression = 'activity_seq'
    if (column === 'time' && !legacyColumns.has('time')) expression = '0'
    if ((column === 'raw_detail' || column === 'raw_detail_ref') && !legacyColumns.has(column)) expression = 'NULL'
    return `${expression} AS ${column}`
  })
  const rows = db.prepare(`SELECT ${source.join(', ')} FROM activity_journal_legacy`).iterate() as IterableIterator<
    Record<string, SQLOutputValue>
  >
  const insert = db.prepare(
    `INSERT OR IGNORE INTO activity_journal (${targetColumns.join(', ')}) VALUES (${targetColumns.map(() => '?').join(', ')})`,
  )
  const selectExisting = db.prepare(
    `SELECT ${targetColumns.join(', ')} FROM activity_journal WHERE dsh_session_id = ? AND revision_seq = ?`,
  )
  let conflicts = 0
  for (const row of rows) {
    const values = targetColumns.map((column) => row[column] ?? null) as SQLInputValue[]
    insert.run(...values)
    const existing = selectExisting.get(row.dsh_session_id ?? null, row.revision_seq ?? null) as
      Record<string, SQLOutputValue> | undefined
    if (existing === undefined || !targetColumns.every((column, index) => Object.is(existing[column], values[index]))) {
      conflicts += 1
    }
  }
  return conflicts
}

class SidecarStore implements AcpSidecar {
  readonly independentSessions = new IndependentSessionRequests(() => this.ensureDb())
  readonly root: string
  private readonly now: () => number
  private readonly warn: (message: string) => void
  private readonly queueLimit: number
  /** 懒开库（读路径不建库；首个写/显式 flush 需要落库时才建）。 */
  private db: DatabaseSync | undefined
  private stmtInsert: StatementSync | undefined
  private stmtInsertIgnore: StatementSync | undefined
  private stmtMaxSeq: StatementSync | undefined
  private stmtHasRecordId: StatementSync | undefined
  private stmtHasDedupe: StatementSync | undefined
  private stmtList: StatementSync | undefined
  private stmtListPage: StatementSync | undefined
  private stmtGetBinding: StatementSync | undefined
  private stmtListBindings: StatementSync | undefined
  private stmtUpsertBinding: StatementSync | undefined
  private stmtGetOptionSnapshot: StatementSync | undefined
  private stmtUpsertOptionSnapshot: StatementSync | undefined
  private stmtGetDispatch: StatementSync | undefined
  private stmtInsertDispatch: StatementSync | undefined
  private stmtSettleDispatch: StatementSync | undefined
  private stmtClearDispatch: StatementSync | undefined
  private stmtDeleteDispatch: StatementSync | undefined
  private stmtActivityGet: StatementSync | undefined
  private stmtActivityInsert: StatementSync | undefined
  private stmtActivityUpdate: StatementSync | undefined
  private stmtActivityList: StatementSync | undefined
  private stmtActivityPage: StatementSync | undefined
  private stmtActivityHead: StatementSync | undefined
  private stmtGetRecoveryState: StatementSync | undefined
  private stmtUpsertRecoveryState: StatementSync | undefined
  private stmtGetMemberModelSelection: StatementSync | undefined
  private queue: QueuedAudit[] = []
  private readonly uncommittedWithdrawals: UncommittedWithdrawals
  private queueDrainScheduled = false
  private queueFullWarned = false
  private droppedEntries = 0
  /** 旧 JSONL 残留的忽略提示每实例只 warn 一次。 */
  private legacyJsonlWarned = false
  /** In-process listeners are only a delivery optimization; SQLite remains the
   * source of truth and reconnecting consumers use activityPage to repair gaps. */
  private readonly activitySubscribers = new Map<
    string,
    Set<{ readonly filter: AcpActivityFilter; readonly subscriber: AcpActivitySubscriber }>
  >()

  constructor(options: AcpSidecarOptions) {
    this.root = options.root
    this.uncommittedWithdrawals = options.uncommittedWithdrawals ?? new UncommittedWithdrawals()
    this.now = options.now ?? ((): number => Date.now())
    this.warn = options.warn ?? ((): void => undefined)
    this.queueLimit = options.queueLimit ?? ACP_SIDECAR_AUDIT_QUEUE_LIMIT
  }

  private get dbPath(): string {
    return path.resolve(this.root, ACP_SIDECAR_DB_FILENAME)
  }

  /**
   * 打开（或首建）库并备齐预编译 statement。fail loud：库文件损坏/无法打开时
   * CREATE TABLE 首触即抛（SQLITE_NOTADB/CANTOPEN）——warn 后原样上抛，读路径
   * 不再吞错继续（SQLite 没有「坏行」中间态）。
   */
  private ensureDb(): DatabaseSync {
    if (this.db !== undefined) return this.db
    mkdirSync(this.root, { recursive: true, mode: 0o700 })
    try {
      chmodSync(this.root, 0o700) // 既有目录兜底收紧
    } catch (error: unknown) {
      this.warn(`dsh-acp sidecar: failed to chmod 0700 on ${this.root} (${errorMessage(error)})`)
    }
    this.warnLegacyJsonl()
    let db: DatabaseSync | undefined
    try {
      db = new DatabaseSync(this.dbPath)
      db.exec('PRAGMA journal_mode = WAL')
      db.exec('PRAGMA synchronous = NORMAL')
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec(SCHEMA_SQL)
      // v2 databases predate the recovery columns/table. Migrate by schema
      // inspection so an old sidecar remains readable without a reset.
      ensureColumns(db, 'recovery_states', { last_attempt_at: 'INTEGER', last_user_action: 'TEXT' })
      ensureColumns(db, 'dispatch_ledger', { provenance: 'TEXT', previous_guard: 'TEXT' })
      ensureColumns(db, 'managed_model_intents', { revision: 'INTEGER NOT NULL DEFAULT 1' })
      ensureColumns(db, 'managed_model_turns', { cancelled_ordinal: 'INTEGER' })
      // Only RC.5 stored pending teammate choices here. New databases use the Host's durable selection.
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'member_model_selections'").get()) {
        ensureColumns(db, 'member_model_selections', { session_seq: 'INTEGER', native_selection_key: 'TEXT' })
        this.stmtGetMemberModelSelection = db.prepare(
          'SELECT binding_key, model_id, session_seq, native_selection_key FROM member_model_selections WHERE dsh_session_id = ?',
        )
      }
      let activityLegacyConflictCount = 0
      const activitySql = (
        db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal'").get() as
          { sql?: unknown } | undefined
      )?.sql
      if (typeof activitySql === 'string' && !activitySql.includes('PRIMARY KEY (dsh_session_id, revision_seq)')) {
        db.exec('BEGIN IMMEDIATE')
        try {
          const activitySqlNow = (
            db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal'").get() as
              { sql?: unknown } | undefined
          )?.sql
          if (
            typeof activitySqlNow === 'string' &&
            !activitySqlNow.includes('PRIMARY KEY (dsh_session_id, revision_seq)')
          ) {
            db.exec('ALTER TABLE activity_journal RENAME TO activity_journal_legacy')
            db.exec(ACTIVITY_JOURNAL_CURRENT_SCHEMA)
            ensureActivityJournalOptionalColumns(db)
            const conflicts = copyLegacyActivityRows(db)
            if (conflicts === 0) db.exec('DROP TABLE activity_journal_legacy')
            ensureActivityJournalIndexes(db)
            activityLegacyConflictCount = conflicts
            db.exec('COMMIT')
          } else {
            db.exec('COMMIT')
          }
        } catch (error) {
          try {
            db.exec('ROLLBACK')
          } catch {
            /* preserve original */
          }
          throw error
        }
      }
      // Recovery after a prior interrupted migration. Check under the write lock
      // again before copying or dropping the retained legacy table.
      ensureActivityJournalOptionalColumns(db)
      const legacyRow = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal_legacy'")
        .get()
      const newActivitySql = (
        db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal'").get() as
          { sql?: unknown } | undefined
      )?.sql
      if (
        legacyRow !== undefined &&
        typeof newActivitySql === 'string' &&
        newActivitySql.includes('PRIMARY KEY (dsh_session_id, revision_seq)')
      ) {
        db.exec('BEGIN IMMEDIATE')
        try {
          const legacyExists = db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal_legacy'")
            .get()
          const currentSql = (
            db.prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'activity_journal'").get() as
              { sql?: unknown } | undefined
          )?.sql
          if (
            legacyExists !== undefined &&
            typeof currentSql === 'string' &&
            currentSql.includes('PRIMARY KEY (dsh_session_id, revision_seq)')
          ) {
            ensureActivityJournalOptionalColumns(db)
            const conflicts = copyLegacyActivityRows(db)
            if (conflicts === 0) db.exec('DROP TABLE activity_journal_legacy')
            ensureActivityJournalIndexes(db)
            activityLegacyConflictCount = conflicts
            db.exec('COMMIT')
          } else {
            db.exec('COMMIT')
          }
        } catch (error) {
          try {
            db.exec('ROLLBACK')
          } catch {
            /* preserve original */
          }
          throw error
        }
      }
      ensureActivityJournalOptionalColumns(db)
      if (activityLegacyConflictCount > 0) {
        this.warn(
          `dsh-acp sidecar: retained ${String(activityLegacyConflictCount)} conflicting legacy activity journal row(s); original rows remain available`,
        )
      }
    } catch (error: unknown) {
      try {
        db?.close()
      } catch (closeError: unknown) {
        this.warn(`dsh-acp sidecar: failed to close ${this.dbPath} after an open failure (${errorMessage(closeError)})`)
      }
      this.warn(`dsh-acp sidecar: failed to open ${this.dbPath} (${errorMessage(error)}); the sidecar store fails loud`)
      throw error
    }
    if (db === undefined) throw new Error(`dsh-acp sidecar: failed to open ${this.dbPath}`)
    this.db = db
    this.stmtInsert = db.prepare(
      'INSERT INTO audit (record_id, dsh_session_id, seq, time, kind, acp_provider_id, acp_session_id, dedupe_key, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    this.stmtInsertIgnore = db.prepare(
      'INSERT INTO audit (record_id, dsh_session_id, seq, time, kind, acp_provider_id, acp_session_id, dedupe_key, payload) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (dsh_session_id, dedupe_key) WHERE dedupe_key IS NOT NULL DO NOTHING',
    )
    this.stmtMaxSeq = db.prepare('SELECT MAX(seq) AS max_seq FROM audit WHERE dsh_session_id = ?')
    this.stmtHasRecordId = db.prepare('SELECT 1 AS x FROM audit WHERE dsh_session_id = ? AND record_id = ?')
    this.stmtHasDedupe = db.prepare('SELECT 1 AS x FROM audit WHERE dsh_session_id = ? AND dedupe_key = ?')
    this.stmtList = db.prepare('SELECT * FROM audit WHERE dsh_session_id = ? ORDER BY seq ASC')
    this.stmtListPage = db.prepare('SELECT * FROM audit WHERE dsh_session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?')
    this.stmtGetBinding = db.prepare('SELECT * FROM bindings WHERE dsh_session_id = ?')
    this.stmtListBindings = db.prepare('SELECT * FROM bindings ORDER BY dsh_session_id ASC')
    this.stmtUpsertBinding = db.prepare(
      'INSERT INTO bindings (dsh_session_id, time, acp_provider_id, acp_session_id, payload) VALUES (?, ?, ?, ?, ?) ON CONFLICT(dsh_session_id) DO UPDATE SET time = excluded.time, acp_provider_id = excluded.acp_provider_id, acp_session_id = excluded.acp_session_id, payload = excluded.payload',
    )
    this.stmtGetOptionSnapshot = db.prepare('SELECT * FROM option_snapshots WHERE dsh_session_id = ?')
    this.stmtUpsertOptionSnapshot = db.prepare(
      'INSERT INTO option_snapshots (dsh_session_id, time, payload) VALUES (?, ?, ?) ON CONFLICT(dsh_session_id) DO UPDATE SET time = excluded.time, payload = excluded.payload',
    )
    this.stmtGetDispatch = db.prepare('SELECT * FROM dispatch_ledger WHERE dsh_session_id = ? AND dispatch_key = ?')
    this.stmtInsertDispatch = db.prepare(
      'INSERT INTO dispatch_ledger (dsh_session_id, dispatch_key, provider, model, state, created_at, settled_at, provenance, previous_guard) VALUES (?, ?, ?, ?, ?, ?, NULL, ?, ?)',
    )
    this.stmtSettleDispatch = db.prepare(
      'UPDATE dispatch_ledger SET state = ?, settled_at = ?, previous_guard = NULL WHERE dsh_session_id = ? AND dispatch_key = ? AND state = ?',
    )
    this.stmtClearDispatch = db.prepare('DELETE FROM dispatch_ledger WHERE dsh_session_id = ? AND dispatch_key = ?')
    this.stmtDeleteDispatch = db.prepare('DELETE FROM dispatch_ledger WHERE dsh_session_id = ?')
    this.stmtActivityGet = db.prepare(
      'SELECT * FROM activity_journal WHERE dsh_session_id = ? AND activity_id = ? ORDER BY revision_seq DESC LIMIT 1',
    )
    this.stmtActivityInsert = db.prepare(
      'INSERT INTO activity_journal (dsh_session_id, activity_id, owner_dsh_session_id, prompt_anchor_message_id, activity_seq, revision_seq, time, kind, status, presentation, raw_detail, raw_detail_ref, content_index, display_detail) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    this.stmtActivityUpdate = this.stmtActivityInsert
    this.stmtActivityList = db.prepare(
      'SELECT * FROM (SELECT activity_journal.*, ROW_NUMBER() OVER (PARTITION BY activity_id ORDER BY revision_seq DESC) AS latest_row FROM activity_journal WHERE dsh_session_id = ?) WHERE latest_row = 1 ORDER BY activity_seq ASC LIMIT ?',
    )
    this.stmtActivityPage = db.prepare(
      'SELECT * FROM activity_journal WHERE dsh_session_id = ? AND revision_seq > ? ORDER BY revision_seq ASC LIMIT ?',
    )
    this.stmtActivityHead = db.prepare(
      'SELECT COALESCE(MAX(revision_seq), 0) AS head FROM activity_journal WHERE dsh_session_id = ?',
    )
    this.stmtGetRecoveryState = db.prepare('SELECT * FROM recovery_states WHERE dsh_session_id = ?')
    this.stmtUpsertRecoveryState = db.prepare(
      'INSERT INTO recovery_states (dsh_session_id, time, last_attempt_at, last_user_action, payload) VALUES (?, ?, ?, ?, ?) ON CONFLICT(dsh_session_id) DO UPDATE SET time = excluded.time, last_attempt_at = excluded.last_attempt_at, last_user_action = excluded.last_user_action, payload = excluded.payload',
    )

    try {
      chmodSync(this.dbPath, 0o600)
    } catch (error: unknown) {
      this.warn(`dsh-acp sidecar: failed to chmod 0600 on ${this.dbPath} (${errorMessage(error)})`)
    }
    this.chmodWalFiles()
    this.replayAllPermissionWithdrawals(db)
    return db
  }

  /** 库已开 → 返回；未开但库文件在 → 打开；库文件不在 → undefined（读路径不建库）。 */
  private openIfExists(): DatabaseSync | undefined {
    if (this.db !== undefined) return this.db
    if (!existsSync(this.dbPath)) return undefined
    return this.ensureDb()
  }

  /** SQLite 自建的 -wal/-shm 不吃 umask 之外的约束：显式 chmod 0600 兜底（尽力，不推翻已完成的写）。 */
  private chmodWalFiles(): void {
    for (const suffix of ['-wal', '-shm']) {
      const file = `${this.dbPath}${suffix}`
      try {
        if (existsSync(file)) chmodSync(file, 0o600)
      } catch (error: unknown) {
        this.warn(`dsh-acp sidecar: failed to chmod 0600 on ${file} (${errorMessage(error)})`)
      }
    }
  }

  /** 取舍：root 下旧 `<sessionId>.jsonl` 一律忽略（不读不迁不删），warn 一次提示运维。 */
  private warnLegacyJsonl(): void {
    if (this.legacyJsonlWarned) return
    this.legacyJsonlWarned = true
    let legacy: string[]
    try {
      legacy = readdirSync(this.root).filter((name) => name.endsWith('.jsonl'))
    } catch {
      return
    }
    if (legacy.length > 0) {
      this.warn(
        `dsh-acp sidecar: ignoring ${String(legacy.length)} legacy JSONL file(s) under ${this.root} ` +
          '(no migration layer by design; sessions without a SQLite binding will fail safe into reconciliation-required)',
      )
    }
  }

  /** 下一个 per-session seq；调用方须已持有 SQLite 写事务。 */
  private nextSeq(sessionId: string): number {
    const row = this.stmtMaxSeq?.get(sessionId) as { max_seq: number | null } | undefined
    return (row?.max_seq ?? 0) + 1
  }

  private transaction<T>(write: () => T): T {
    const db = this.ensureDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      db.exec('COMMIT')
      return result
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* preserve original failure */
      }
      throw error
    }
  }

  private insertSync(sessionId: string, entry: StampedEntry): void {
    this.transaction(() => this.insertInTransaction(sessionId, entry))
  }

  /** Only the final permission guard can confirm withdrawal. A process exit by itself proves nothing. */
  private recordPermissionWithdrawal(sessionId: string, time: number, data: PermissionWithdrawal): void {
    this.uncommittedWithdrawals.retain(this.dbPath, sessionId, time, data, () => this.dispose())
    this.persistUncommittedWithdrawals(sessionId)
    this.drainQueue()
    this.replayPermissionWithdrawals(this.ensureDb(), sessionId)
  }

  private persistUncommittedWithdrawals(sessionId?: string): void {
    this.uncommittedWithdrawals.persist(this.dbPath, sessionId, () => this.ensureDb())
  }

  private replayAllPermissionWithdrawals(db: DatabaseSync): void {
    for (const row of db.prepare('SELECT DISTINCT dsh_session_id FROM pending_permission_withdrawals').all())
      this.replayPermissionWithdrawals(db, row.dsh_session_id as string)
  }

  private replayPermissionWithdrawals(db: DatabaseSync, sessionId: string): boolean {
    const pending = 'FROM pending_permission_withdrawals WHERE dsh_session_id = ?'
    try {
      if (!db.prepare(`SELECT 1 ${pending} LIMIT 1`).get(sessionId)) return true
      this.transaction(() => {
        const selected = db.prepare(
          "SELECT 1 FROM audit WHERE dsh_session_id = ? AND dedupe_key = ? AND acp_session_id = ? AND json_valid(payload) AND json_extract(payload, '$.toolCallId') = ? AND json_extract(payload, '$.outcome') = 'selected'",
        )
        // Re-read under the write lock: another sidecar may have replayed the same request.
        const rows = db.prepare(`SELECT * ${pending} ORDER BY rowid`).all(sessionId) as {
          acp_session_id: string
          tool_call_id: string
          request_id: string
          time: number
        }[]
        for (const row of rows) {
          // A cleared audit must not be re-created from an orphaned journal entry.
          const decisionKey = `decided:${row.acp_session_id}:${row.tool_call_id}:${row.request_id}`
          if (!selected.get(sessionId, decisionKey, row.acp_session_id, row.tool_call_id)) continue
          this.insertInTransaction(sessionId, {
            kind: 'permission',
            time: row.time,
            data: {
              phase: 'decision-withdrawn',
              requestId: row.request_id,
              agentSessionId: row.acp_session_id,
              toolCallId: row.tool_call_id,
              outcome: 'cancelled',
            },
          })
        }
        db.prepare(`DELETE ${pending}`).run(sessionId)
      })
      return true
    } catch {
      this.warn('dsh-acp: failed to reconcile the permission withdrawal journal')
      return false
    }
  }

  /** A read must not present a superseded grant while its confirmed cancellation is pending. */
  private openAudit(sessionId: SessionId): DatabaseSync | undefined {
    this.persistUncommittedWithdrawals(sessionId)
    const db = this.openIfExists()
    if (db && !this.replayPermissionWithdrawals(db, sessionId)) throw new Error('ACP_PERMISSION_AUDIT_UNAVAILABLE')
    return db
  }

  /** Allocate audit identities and update the binding index under the caller's SQLite write lock. */
  private insertInTransaction(
    sessionId: string,
    entry: StampedEntry,
    directoryForkParent?: AcpBindingData,
    verifiedLaunch = false,
  ): void {
    const dedupeKey = permissionDedupeKeyOf(entry.kind, entry.data)
    const deduplicate = entry.kind === 'permission' && dedupeKey !== undefined
    if (deduplicate && this.stmtHasDedupe?.get(sessionId, dedupeKey)) return
    if (entry.kind === 'binding') {
      if (directoryForkParent === undefined) this.assertBindingTransition(sessionId, entry, verifiedLaunch)
      else this.assertDirectoryForkTransition(sessionId, entry, directoryForkParent)
    }
    const ids = deriveAcpIds(entry.kind, entry.data)
    const payload = stableStringify(entry.data)
    const { seq, recordId } = this.nextAuditIdentity(sessionId, entry)
    const statement = deduplicate ? this.stmtInsertIgnore : this.stmtInsert
    const result = statement!.run(
      dedupeKey ?? recordId,
      sessionId,
      seq,
      entry.time,
      entry.kind,
      ids.acpProviderId ?? null,
      ids.acpSessionId ?? null,
      deduplicate ? dedupeKey : null,
      payload,
    )
    if (entry.kind === 'binding' && Number(result.changes) !== 0)
      this.stmtUpsertBinding!.run(sessionId, entry.time, ids.acpProviderId ?? null, ids.acpSessionId ?? null, payload)
  }

  /** 为一条非去重审计分配 seq 与无碰撞 record id。 */
  private nextAuditIdentity(sessionId: string, entry: StampedEntry): { seq: number; recordId: string } {
    const seq = this.nextSeq(sessionId)
    return this.nextAuditIdentityWithSeq(sessionId, entry, seq)
  }

  private nextAuditIdentityWithSeq(
    sessionId: string,
    entry: StampedEntry,
    seq: number,
  ): { seq: number; recordId: string } {
    const base = contentRecordIdBase(entry.kind, entry.time, entry.data)
    let recordId = base
    for (let suffix = 2; ; suffix += 1) {
      if (this.stmtHasRecordId?.get(sessionId, recordId) === undefined) break
      recordId = `${base}-${String(suffix)}`
    }
    return { seq, recordId }
  }

  /**
   * binding 状态迁移门。数据库是最后一道恢复防线，不能只相信调用方的
   * TypeScript 类型：同代只允许推进日志锚点；新代只允许同 provider 的
   * rebindBlank，并且 generation 必须恰好 +1。保留上下文的目录 fork 走专用 CAS。
   * 校验与 upsert 位于同一个
   * `BEGIN IMMEDIATE` 事务内，因此并发进程也不能 last-writer-wins。
   */
  private assertBindingTransition(
    sessionId: string,
    entry: Extract<StampedEntry, { kind: 'binding' }>,
    verifiedLaunch: boolean,
  ): void {
    const next = toBindingRecord(entry.time, entry.data)
    const row = this.stmtGetBinding?.get(sessionId) as BindingRow | undefined
    // 首条旧形状 binding 仍可被读取为 outdated，保留明确的恢复诊断；但一旦
    // 已有索引，任何畸形写都不得破坏一条可恢复 binding。
    if (row === undefined) return
    const current = this.parseBindingRow(row)
    if (current === undefined) {
      throw new Error(
        `dsh-acp sidecar: refusing to overwrite an outdated binding for session ${JSON.stringify(sessionId)}`,
      )
    }
    if (next === undefined) {
      throw new Error(
        `dsh-acp sidecar: refusing to overwrite a valid binding with an invalid binding for session ${JSON.stringify(sessionId)}`,
      )
    }
    if (current.provider !== next.provider) {
      throw new Error(
        `dsh-acp sidecar: execution backend for session ${JSON.stringify(sessionId)} is immutable ` +
          `(${JSON.stringify(current.provider)} cannot be replaced by ${JSON.stringify(next.provider)})`,
      )
    }
    if (current.profileId !== next.profileId) {
      throw new Error(`dsh-acp sidecar: refusing to change the ACP profile for session ${JSON.stringify(sessionId)}`)
    }
    if (next.generation === current.generation) {
      if (
        current.workspaceId !== next.workspaceId ||
        current.executionHost !== next.executionHost ||
        current.historyContinuationSource !== next.historyContinuationSource ||
        current.historyControlKey !== next.historyControlKey
      )
        throw new Error('dsh-acp sidecar: refusing to change the history owner of an existing binding')
      if (next.bindingEpoch !== current.bindingEpoch + (verifiedLaunch ? 1 : 0))
        throw new Error('dsh-acp sidecar: refusing a stale or unverified binding epoch')
      if (next.agentSessionId !== current.agentSessionId) {
        throw new Error(
          `dsh-acp sidecar: refusing to change the Agent session id without a new generation for session ${JSON.stringify(sessionId)}`,
        )
      }
      if (next.historyBaseSeq !== current.historyBaseSeq || next.establishedAt !== current.establishedAt) {
        throw new Error(
          `dsh-acp sidecar: refusing to rewrite same-generation continuity anchors for session ${JSON.stringify(sessionId)}`,
        )
      }
      if (next.dshCommittedSeq < current.dshCommittedSeq) {
        throw new Error(
          `dsh-acp sidecar: refusing to move the committed DSH sequence backwards for session ${JSON.stringify(sessionId)}`,
        )
      }
      return
    }
    if (next.generation !== current.generation + 1) {
      throw new Error(
        `dsh-acp sidecar: binding generation must advance by exactly one for session ${JSON.stringify(sessionId)}`,
      )
    }
    if (next.historyBaseSeq < current.dshCommittedSeq || next.establishedAt < current.establishedAt) {
      throw new Error(
        `dsh-acp sidecar: refusing a new binding generation with regressed continuity anchors for session ${JSON.stringify(sessionId)}`,
      )
    }
  }

  private assertDirectoryForkTransition(
    sessionId: string,
    entry: Extract<StampedEntry, { kind: 'binding' }>,
    parent: AcpBindingData,
  ): void {
    const row = this.stmtGetBinding?.get(sessionId) as BindingRow | undefined
    const current = row === undefined ? undefined : this.parseBindingRow(row)
    const next = toBindingRecord(entry.time, entry.data)
    const expected = toBindingRecord(0, parent)
    if (current === undefined || next === undefined || expected === undefined)
      throw new Error('dsh-acp sidecar: directory fork requires valid bindings')
    // The read timestamp is not binding identity; every persisted binding fact is.
    const { time: _currentTime, ...currentData } = current
    const { time: _expectedTime, ...expectedData } = expected
    if (stableStringify(currentData) !== stableStringify(expectedData))
      throw new Error('dsh-acp sidecar: directory fork parent changed')
    const recoveryRow = this.stmtGetRecoveryState?.get(sessionId) as { payload: string } | undefined
    const recovery = recoveryRow === undefined ? undefined : toRecoveryState(JSON.parse(recoveryRow.payload))
    if (
      recovery?.dshSessionId !== sessionId ||
      recovery.kind !== 'outcome-unknown' ||
      recovery.cause !== 'fork-intent' ||
      recovery.provider !== current.provider ||
      recovery.acpSessionId !== current.agentSessionId ||
      recovery.generation !== current.generation
    )
      throw new Error('dsh-acp sidecar: directory fork has no matching durable intent')
    const { time: _nextTime, ...nextData } = next
    const allowed: AcpBindingData = {
      ...currentData,
      agentSessionId: next.agentSessionId,
      canonicalCwd: next.canonicalCwd,
      generation: current.generation + 1,
      bindingEpoch: current.bindingEpoch + 1,
      establishedAt: next.establishedAt,
      capabilityHash: next.capabilityHash,
    }
    if (
      next.agentSessionId === current.agentSessionId ||
      next.canonicalCwd === current.canonicalCwd ||
      next.establishedAt < current.establishedAt ||
      stableStringify(nextData) !== stableStringify(allowed)
    )
      throw new Error('dsh-acp sidecar: directory fork must preserve parent continuity')
  }

  /** 入队（非审批审计）：满 → 丢弃 + warn 计数（绝不阻塞 turn）。 */
  private enqueueAudit(sessionId: string, entry: StampedEntry): void {
    this.ensureDb() // open 失败 fail loud（与同步路径同门槛）；同时让 seq 计数器种子落位
    if (this.queue.length >= this.queueLimit) {
      this.droppedEntries += 1
      if (!this.queueFullWarned) {
        this.queueFullWarned = true
        this.warn(
          `dsh-acp sidecar: audit queue is full (limit ${String(this.queueLimit)}); dropping non-approval audit records (dropped ${String(this.droppedEntries)} so far)`,
        )
      }
      return
    }
    this.queue.push({ sessionId, entry })
    if (!this.queueDrainScheduled) {
      this.queueDrainScheduled = true
      queueMicrotask(() => {
        this.queueDrainScheduled = false
        this.drainQueue()
      })
    }
  }

  /** 队列批量落库（单事务）；失败 → 逐条重试，仅丢弃仍失败的条目 + warn 计数（非审批审计不阻塞主链路）。 */
  private drainQueue(): void {
    if (this.queue.length === 0) return
    const db = this.ensureDb()
    const batch = this.queue
    this.queue = []
    this.queueFullWarned = false
    let transactionOpen = false
    try {
      db.exec('BEGIN IMMEDIATE')
      transactionOpen = true
      for (const item of batch) this.insertQueuedAudit(item)
      db.exec('COMMIT')
      transactionOpen = false
    } catch (error: unknown) {
      if (transactionOpen) {
        try {
          db.exec('ROLLBACK')
        } catch {
          /* preserve original */
        }
      }
      // Fall back to per-item writes so a single poisoned item doesn't drop the
      // whole batch. Each item gets its own BEGIN/COMMIT; failures cause a
      // ROLLBACK for that item only and are counted as dropped.
      let dropped = 0
      for (const item of batch) {
        let itemTransactionOpen = false
        try {
          db.exec('BEGIN IMMEDIATE')
          itemTransactionOpen = true
          this.insertQueuedAudit(item)
          db.exec('COMMIT')
          itemTransactionOpen = false
        } catch {
          if (itemTransactionOpen) {
            try {
              db.exec('ROLLBACK')
            } catch {
              /* best effort */
            }
          }
          dropped += 1
        }
      }
      if (dropped === 0) return
      this.droppedEntries += dropped
      this.warn(
        `dsh-acp sidecar: failed to flush ${String(dropped)} queued audit record(s); dropping them (${errorMessage(error)})`,
      )
    }
  }

  private insertQueuedAudit(item: QueuedAudit): void {
    const ids = deriveAcpIds(item.entry.kind, item.entry.data)
    const base = contentRecordIdBase(item.entry.kind, item.entry.time, item.entry.data)
    const seq = this.nextSeq(item.sessionId)
    let recordId = base
    for (let suffix = 2; ; suffix += 1) {
      if (this.stmtHasRecordId?.get(item.sessionId, recordId) === undefined) break
      recordId = `${base}-${String(suffix)}`
    }
    this.stmtInsert?.run(
      recordId,
      item.sessionId,
      seq,
      item.entry.time,
      item.entry.kind,
      ids.acpProviderId ?? null,
      ids.acpSessionId ?? null,
      null,
      stableStringify(item.entry.data),
    )
  }

  /** WAL checkpoint + wal/shm 权限位兜底（flush/dispose 的周期 sync 点；维护性动作，失败仅 warn——已 commit 的数据不受影响）。 */
  private checkpoint(mode: 'PASSIVE' | 'TRUNCATE'): void {
    const db = this.openIfExists()
    if (db === undefined) return
    try {
      db.exec(`PRAGMA wal_checkpoint(${mode})`)
      this.chmodWalFiles()
    } catch (error: unknown) {
      this.warn(`dsh-acp sidecar: WAL checkpoint (${mode}) failed on ${this.dbPath} (${errorMessage(error)})`)
    }
  }

  append(sessionId: SessionId, entry: AcpSidecarEntryInput): Promise<void> {
    assertSafeSessionId(sessionId)
    const stamped: StampedEntry = {
      kind: entry.kind,
      time: entry.time ?? this.now(),
      data: entry.data,
    } as StampedEntry
    try {
      if (stamped.kind === 'permission' && stamped.data.phase === 'decision-withdrawn') {
        this.recordPermissionWithdrawal(sessionId, stamped.time, stamped.data)
      } else if (ACP_SIDECAR_SYNC_KINDS.includes(entry.kind)) {
        if (this.queue.length > 0) this.drainQueue()
        this.insertSync(sessionId as string, stamped)
      } else this.enqueueAudit(sessionId as string, stamped)
      return Promise.resolve()
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  async commitOriginalReconnect(
    sessionId: SessionId,
    binding: AcpBindingData,
    previous: AcpRecoveryState | undefined,
    pendingKey: string | undefined,
    method: 'reused' | 'resumed' | 'loaded',
  ): Promise<void> {
    assertSafeSessionId(sessionId)
    this.drainQueue()
    const time = this.now()
    this.transaction(() => {
      const row = this.stmtGetBinding?.get(sessionId) as BindingRow | undefined
      const current = row && this.parseBindingRow(row)
      const saved = this.stmtGetRecoveryState?.get(sessionId) as { payload: string } | undefined
      if (
        !current ||
        stableStringify({ ...current, time: 0 }) !== stableStringify(toBindingRecord(0, binding)) ||
        stableStringify(saved && JSON.parse(saved.payload)) !== stableStringify(previous) ||
        previous?.lastUserAction === 'rebind-blank'
      )
        throw new Error('The ACP binding or recovery decision changed during reconnect')
      const pending = this.ensureDb()
        .prepare(
          "SELECT dispatch_key, provider FROM dispatch_ledger WHERE dsh_session_id=? AND state='dispatch-uncertain'",
        )
        .all(sessionId)
      const guard = pending[0]
      if (
        pending.length > 1 ||
        guard?.dispatch_key !== pendingKey ||
        (guard && (guard.provider !== binding.provider || typeof guard.dispatch_key !== 'string')) ||
        (previous?.disconnectedDispatchKey && guard?.dispatch_key !== previous.disconnectedDispatchKey)
      )
        throw new Error('The ACP dispatch changed during reconnect')
      let state: AcpRecoveryState = {
        dshSessionId: sessionId,
        kind: 'healthy',
        provider: binding.provider,
        acpSessionId: binding.agentSessionId,
        generation: binding.generation,
        lastUserAction: 'retry-original',
        updatedAt: time,
      }
      if (guard) {
        if (
          (previous?.provider && previous.provider !== binding.provider) ||
          (previous?.acpSessionId && previous.acpSessionId !== binding.agentSessionId) ||
          (previous?.generation !== undefined && previous.generation !== binding.generation)
        )
          throw new Error('The interrupted ACP dispatch belongs to another binding')
        // A read-only reconnect settles neither a dispatched prompt nor a pending Host tool.
        // Only a separately admitted new input can supersede a native prompt's send guard.
        const originalPrompt =
          previous?.provider === binding.provider &&
          previous.acpSessionId === binding.agentSessionId &&
          (hasReconnectableDispatch(previous) ||
            (previous.kind === 'outcome-unknown' &&
              (previous.cause === 'load-failed' || previous.cause === 'auth-required')) ||
            (previous.kind === 'session-lost' && previous.cause === 'id-not-found') ||
            (previous.kind === 'reconnect-required' && previous.cause === 'load-failed'))
        if (previous && previous.kind !== 'healthy' && !originalPrompt)
          state = { ...previous, lastUserAction: 'retry-original', updatedAt: time }
        else
          state = {
            ...state,
            kind: 'outcome-unknown',
            cause: previous?.cause === 'transport-disconnected' ? previous.cause : 'dispatch-unconfirmed',
            disconnectedDispatchKey: String(guard.dispatch_key),
            ...(previous?.imDisconnect &&
              previous.disconnectedDispatchKey === guard.dispatch_key && {
                imDisconnect: previous.imDisconnect,
              }),
          }
      }
      this.insertInTransaction(sessionId, {
        kind: 'replay-assessment',
        time,
        data: { method, status: 'not-compared', acpSessionId: binding.agentSessionId, generation: binding.generation },
      })
      this.upsertRecoveryState(state)
    })
  }

  async commitHistoryContinuation(
    sessionId: SessionId,
    previous: AcpBindingData,
    replacement: AcpBindingData,
  ): Promise<void> {
    assertSafeSessionId(sessionId)
    this.drainQueue()
    const time = this.now()
    this.transaction(() => {
      const row = this.stmtGetBinding?.get(sessionId) as BindingRow | undefined
      const current = row && this.parseBindingRow(row)
      const recoveryRow = this.stmtGetRecoveryState?.get(sessionId) as { payload: string } | undefined
      const state = recoveryRow && toRecoveryState(JSON.parse(recoveryRow.payload))
      if (
        !current ||
        stableStringify({ ...current, time: 0 }) !== stableStringify(toBindingRecord(0, previous)) ||
        !replacement.historyControlKey ||
        !replacement.historyContinuationSource ||
        replacement.historyContinuationSource !== continuationSourceKey(sessionId, current) ||
        replacement.agentSessionId === current.agentSessionId ||
        current.executionHost !== 'local' ||
        replacement.executionHost !== 'local' ||
        current.workspaceId === undefined ||
        current.workspaceId !== replacement.workspaceId ||
        replacement.canonicalCwd !== current.canonicalCwd ||
        replacement.generation !== current.generation + 1 ||
        replacement.bindingEpoch !== current.bindingEpoch + 1 ||
        replacement.committedPromptOrdinal !== 0 ||
        (recoveryRow &&
          (!state ||
            state.dshSessionId !== sessionId ||
            state.lastUserAction === 'rebind-blank' ||
            state.disconnectedDispatchKey ||
            state.provider !== previous.provider ||
            state.generation !== previous.generation ||
            state.acpSessionId !== previous.agentSessionId ||
            (state.kind !== 'healthy' &&
              !(
                state.kind === 'reconciliation-required' &&
                (state.cause === 'capability-missing' || state.cause === 'profile-changed')
              )))) ||
        this.ensureDb()
          .prepare("SELECT 1 FROM dispatch_ledger WHERE dsh_session_id=? AND state='dispatch-uncertain' LIMIT 1")
          .get(sessionId)
      )
        throw new Error('The source of the ACP history continuation changed')
      this.insertInTransaction(sessionId, { kind: 'binding', time, data: replacement })
      // A still-pending user mode belongs to the same receiver. The normal mode controller verifies it before the prompt.
      this.ensureDb()
        .prepare('UPDATE mode_intents SET binding_key=? WHERE dsh_session_id=? AND binding_key=?')
        .run(modeIntentBindingKey(replacement), sessionId, modeIntentBindingKey(previous))
      // The same confirmed model selection must be re-applied and verified on the new session before delivery.
      this.ensureDb()
        .prepare(
          'UPDATE managed_model_intents SET binding_key=?, revision=revision+1 WHERE dsh_session_id=? AND binding_key=? AND confirmed=1',
        )
        .run(modeIntentBindingKey(replacement), sessionId, modeIntentBindingKey(previous))
      this.insertInTransaction(sessionId, {
        kind: 'replay-assessment',
        time,
        data: {
          method: 'history',
          status: 'not-compared',
          acpSessionId: replacement.agentSessionId,
          generation: replacement.generation,
        },
      })
      this.upsertRecoveryState({
        dshSessionId: sessionId,
        kind: 'healthy',
        provider: replacement.provider,
        acpSessionId: replacement.agentSessionId,
        generation: replacement.generation,
        updatedAt: time,
      })
    })
  }

  async commitDirectoryFork(
    sessionId: SessionId,
    parent: AcpBindingData,
    replacement: AcpBindingData,
    model?: { readonly id: string; readonly value: string },
  ): Promise<void> {
    assertSafeSessionId(sessionId)
    this.drainQueue()
    const time = this.now()
    this.transaction(() => {
      this.insertInTransaction(sessionId, { kind: 'binding', time, data: replacement }, parent)
      // Move only this verified parent's choice. A fork that does not report the selected
      // model needs a fresh user confirmation before any message may reach the child.
      this.ensureDb()
        .prepare(
          'UPDATE managed_model_intents SET binding_key = ?, revision=revision+1, option_id = COALESCE(?, option_id), confirmed = CASE WHEN option_id = ? AND target = ? THEN confirmed ELSE 0 END WHERE dsh_session_id = ? AND binding_key = ?',
        )
        .run(
          modeIntentBindingKey(replacement),
          model?.id ?? null,
          model?.id ?? null,
          model?.value ?? null,
          sessionId,
          modeIntentBindingKey(parent),
        )

      this.insertInTransaction(sessionId, {
        kind: 'session-fork',
        time,
        data: {
          outcome: 'inherited',
          reason: 'inherited',
          parentSessionId: sessionId,
          parentAgentSessionId: parent.agentSessionId,
          agentSessionId: replacement.agentSessionId,
        },
      })
      this.upsertRecoveryState({
        dshSessionId: sessionId,
        kind: 'healthy',
        provider: replacement.provider,
        acpSessionId: replacement.agentSessionId,
        generation: replacement.generation,
        updatedAt: time,
      })
    })
  }

  syncProfileInstances(profileIds: readonly string[]): ReadonlyMap<string, string> {
    const ids = new Set(profileIds)
    const db = this.ensureDb()
    return this.transaction(() => {
      const rows = db.prepare('SELECT profile_id, present, incarnation FROM profile_instances').all() as Array<{
        profile_id: string
        present: number
        incarnation: string | null
      }>
      const current = new Map<string, string>()
      for (const row of rows) {
        if (ids.delete(row.profile_id)) {
          if (!row.present) db.prepare('UPDATE profile_instances SET present=1 WHERE profile_id=?').run(row.profile_id)
          if (row.incarnation !== null) current.set(row.profile_id, row.incarnation)
        } else if (row.present) {
          db.prepare('UPDATE profile_instances SET present=0, incarnation=? WHERE profile_id=?').run(
            randomUUID(),
            row.profile_id,
          )
        }
      }
      for (const id of ids) db.prepare('INSERT INTO profile_instances (profile_id, present) VALUES (?, 1)').run(id)
      return current
    })
  }

  async commitVerifiedLaunch(
    sessionId: SessionId,
    previous: AcpBindingData,
    launch: AcpLaunchFingerprint,
    model?: { readonly id: string; readonly value: string },
    method: 'loaded' | 'resumed' = 'loaded',
    disconnectedDispatchKey?: string,
  ): Promise<AcpBindingData> {
    assertSafeSessionId(sessionId)
    this.drainQueue()
    const time = this.now()
    return this.transaction(() => {
      const row = this.stmtGetBinding?.get(sessionId) as BindingRow | undefined
      const current = row && this.parseBindingRow(row)
      const old = toBindingRecord(0, previous)
      if (!old || !current || stableStringify({ ...current, time: 0 }) !== stableStringify(old))
        throw new Error('ACP binding changed during launch verification')
      const recoveryRow = this.stmtGetRecoveryState?.get(sessionId) as { payload: string } | undefined
      const recovery = recoveryRow && toRecoveryState(JSON.parse(recoveryRow.payload))
      const uncertain = this.ensureDb()
        .prepare("SELECT dispatch_key FROM dispatch_ledger WHERE dsh_session_id=? AND state='dispatch-uncertain'")
        .all(sessionId)
      if (
        (recoveryRow && !recovery) ||
        !permitsLaunchVerification(recovery, sessionId, current, disconnectedDispatchKey) ||
        (disconnectedDispatchKey === undefined
          ? uncertain.length !== 0
          : uncertain.length !== 1 || uncertain[0]!.dispatch_key !== disconnectedDispatchKey)
      )
        throw new Error('ACP recovery or dispatch changed during launch verification')
      const { time: _readTime, ...data } = current
      const replacement: AcpBindingData = {
        ...data,
        launchFingerprint: launch,
        bindingEpoch: current.bindingEpoch + 1,
        configHash: acpCanonicalHash16({
          profileId: current.profileId,
          command: launch.command,
          args: launch.args,
          envKeys: launch.envKeys,
        }),
      }
      this.insertInTransaction(sessionId, { kind: 'binding', time, data: replacement }, undefined, true)
      if (model) {
        // A model preference can survive only when the reloaded original explicitly reports that exact selection.
        this.ensureDb()
          .prepare(
            'UPDATE managed_model_intents SET binding_key=?, revision=revision+1 WHERE dsh_session_id=? AND binding_key=? AND confirmed=1 AND option_id=? AND target=?',
          )
          .run(modeIntentBindingKey(replacement), sessionId, modeIntentBindingKey(current), model.id, model.value)
      }
      this.insertInTransaction(sessionId, {
        kind: 'replay-assessment',
        time,
        data: {
          status: 'not-compared',
          method,
          acpSessionId: current.agentSessionId,
          generation: current.generation,
        },
      })
      if (disconnectedDispatchKey === undefined)
        this.upsertRecoveryState({
          dshSessionId: sessionId,
          kind: 'healthy',
          provider: current.provider,
          acpSessionId: current.agentSessionId,
          generation: current.generation,
          updatedAt: time,
        })
      return replacement
    })
  }

  async beginDispatch(record: AcpDispatchRecord, interruptedDispatchKey?: string): Promise<void> {
    assertSafeSessionId(record.dshSessionId)
    if (record.state !== 'dispatch-uncertain')
      throw new TypeError('dsh-acp dispatch begin must use state dispatch-uncertain')
    if (record.key.length === 0 || record.key.length > 1024)
      throw new TypeError('dsh-acp dispatch key must be 1..1024 characters')
    if (record.provider.length === 0 || record.model.length === 0 || !Number.isSafeInteger(record.createdAt))
      throw new TypeError('dsh-acp dispatch record is malformed')
    const selected = record.provenance?.confirmedAgentModel
    if (
      selected !== undefined &&
      (typeof selected !== 'string' || !selected || selected.length > ACP_CONFIG_IDENTIFIER_MAX)
    )
      throw new TypeError('Invalid confirmed ACP model')
    const provenance = record.provenance === undefined ? null : JSON.stringify(record.provenance)
    if (provenance !== null && provenance.length > 32_768)
      throw new TypeError('dsh-acp dispatch provenance exceeds 32 KiB')
    const db = this.ensureDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = db
        .prepare('SELECT dispatch_key, state FROM dispatch_ledger WHERE dsh_session_id = ?')
        .all(record.dshSessionId) as Array<{ dispatch_key?: unknown; state?: unknown }>
      const expectedHistory = record.provenance?.historyBindingKey
      if (expectedHistory !== undefined) {
        const row = this.stmtGetBinding?.get(record.dshSessionId) as BindingRow | undefined
        const current = row && this.parseBindingRow(row)
        const recoveryRow = this.stmtGetRecoveryState?.get(record.dshSessionId) as { payload: string } | undefined
        const state = recoveryRow && toRecoveryState(JSON.parse(recoveryRow.payload))
        if (
          !current?.historyContinuationSource ||
          current.committedPromptOrdinal !== 0 ||
          acpCanonicalHash16(modeIntentBindingKey(current)) !== expectedHistory ||
          state?.kind !== 'healthy' ||
          state.provider !== record.provider ||
          state.acpSessionId !== current.agentSessionId ||
          state.generation !== current.generation ||
          state.lastUserAction === 'rebind-blank'
        )
          throw new Error('ACP_RECOVERY_REQUIRED: the history continuation changed before dispatch')
      }
      let previousGuard: string | null = null
      if (interruptedDispatchKey !== undefined) {
        const row = this.stmtGetRecoveryState?.get(record.dshSessionId) as { payload: string } | undefined
        const recovery = row && toRecoveryState(JSON.parse(row.payload))
        const bound = this.stmtGetBinding?.get(record.dshSessionId) as BindingRow | undefined
        const binding = bound && this.parseBindingRow(bound)
        if (
          !hasReconnectableDispatch(recovery) ||
          recovery.disconnectedDispatchKey !== interruptedDispatchKey ||
          recovery.provider !== record.provider ||
          !binding ||
          binding.provider !== record.provider ||
          binding.agentSessionId !== recovery.acpSessionId ||
          binding.generation !== recovery.generation ||
          existing.length !== 1 ||
          existing[0]?.dispatch_key !== interruptedDispatchKey ||
          existing[0]?.state !== 'dispatch-uncertain'
        )
          throw new Error('ACP_RECOVERY_REQUIRED: the interrupted dispatch changed before continuation')
        const prior = this.stmtGetDispatch!.get(record.dshSessionId, interruptedDispatchKey)!
        previousGuard = JSON.stringify({
          recovery,
          model: prior.model,
          createdAt: prior.created_at,
          provenance: prior.provenance,
        })
        // Restore did not establish the previous turn's outcome. Only replace its
        // send guard when the new, separately admitted prompt receives its own guard.
        this.upsertRecoveryState({
          dshSessionId: record.dshSessionId,
          kind: 'healthy',
          provider: record.provider,
          acpSessionId: binding.agentSessionId,
          generation: binding.generation,
          updatedAt: record.createdAt,
        })
      }
      for (const row of existing) {
        if (row.dispatch_key === record.key)
          throw new Error(`ACP_RECOVERY_REQUIRED: dispatch ${record.key} already exists`)
        if (row.state === 'dispatch-uncertain' && row.dispatch_key !== interruptedDispatchKey)
          throw new Error(`ACP_RECOVERY_REQUIRED: dispatch ${String(row.dispatch_key)} is dispatch-uncertain`)
      }
      db.prepare('DELETE FROM dispatch_ledger WHERE dsh_session_id = ?').run(record.dshSessionId)
      this.stmtInsertDispatch?.run(
        record.dshSessionId,
        record.key,
        record.provider,
        record.model,
        'dispatch-uncertain',
        record.createdAt,
        provenance,
        previousGuard,
      )
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* best effort */
      }
      throw error
    }
  }

  async settleDispatch(dshSessionId: SessionId, key: string, settledAt: number = this.now()): Promise<void> {
    assertSafeSessionId(dshSessionId)
    const db = this.ensureDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.stmtGetDispatch?.get(dshSessionId, key) as { state?: unknown } | undefined
      if (existing === undefined) throw new Error(`ACP_LEDGER_MISSING: dispatch ${key} was not begun`)
      if (existing.state === 'settled') {
        db.exec('COMMIT')
        return
      }
      const result = this.stmtSettleDispatch?.run('settled', settledAt, dshSessionId, key, 'dispatch-uncertain')
      if (Number(result?.changes ?? 0) !== 1) throw new Error(`ACP_LEDGER_STATE: dispatch ${key} was not uncertain`)
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* best effort */
      }
      throw error
    }
  }

  async hasUncertainDispatch(sessionId: SessionId): Promise<boolean> {
    return (await this.readUncertainDispatchKey(sessionId)) !== undefined
  }

  async readUncertainDispatchKey(sessionId: SessionId): Promise<string | undefined> {
    assertSafeSessionId(sessionId)
    const row = this.openIfExists()
      ?.prepare(
        "SELECT dispatch_key FROM dispatch_ledger WHERE dsh_session_id = ? AND state = 'dispatch-uncertain' LIMIT 1",
      )
      .get(sessionId)
    return row && String(row.dispatch_key)
  }

  readDispatch(dshSessionId: SessionId, key: string): Promise<AcpDispatchRecord | undefined> {
    assertSafeSessionId(dshSessionId)
    const row =
      this.openIfExists() === undefined
        ? undefined
        : (this.stmtGetDispatch?.get(dshSessionId, key) as
            | {
                dsh_session_id?: unknown
                dispatch_key?: unknown
                provider?: unknown
                model?: unknown
                state?: unknown
                created_at?: unknown
                settled_at?: unknown
                provenance?: unknown
              }
            | undefined)
    if (
      row === undefined ||
      typeof row.dsh_session_id !== 'string' ||
      typeof row.dispatch_key !== 'string' ||
      typeof row.provider !== 'string' ||
      typeof row.model !== 'string' ||
      (row.state !== 'dispatch-uncertain' && row.state !== 'settled') ||
      typeof row.created_at !== 'number'
    )
      return Promise.resolve(undefined)
    let provenance: AcpDispatchRecord['provenance']
    if (typeof row.provenance === 'string') {
      try {
        const parsed = JSON.parse(row.provenance)
        if (isPlainObject(parsed)) {
          if (
            parsed.confirmedAgentModel !== undefined &&
            (typeof parsed.confirmedAgentModel !== 'string' ||
              !parsed.confirmedAgentModel ||
              parsed.confirmedAgentModel.length > ACP_CONFIG_IDENTIFIER_MAX)
          )
            delete parsed.confirmedAgentModel
          provenance = parsed as AcpDispatchRecord['provenance']
        }
      } catch {
        /* malformed provenance is omitted from diagnostics */
      }
    }
    return Promise.resolve({
      key: row.dispatch_key,
      dshSessionId: row.dsh_session_id,
      provider: row.provider,
      model: row.model,
      state: row.state,
      createdAt: row.created_at,
      ...(typeof row.settled_at === 'number' ? { settledAt: row.settled_at } : {}),
      ...(provenance === undefined ? {} : { provenance }),
    })
  }

  async clearDispatch(dshSessionId: SessionId, key?: string): Promise<void> {
    assertSafeSessionId(dshSessionId)
    if (key !== undefined && (key.length === 0 || key.length > 1024))
      throw new TypeError('dsh-acp dispatch key must be 1..1024 characters')
    const db = this.openIfExists()
    if (db === undefined) return
    db.exec('BEGIN IMMEDIATE')
    try {
      if (key === undefined) this.stmtDeleteDispatch?.run(dshSessionId)
      else {
        const row = this.stmtGetDispatch?.get(dshSessionId, key)
        this.stmtClearDispatch?.run(dshSessionId, key)
        // The new input provably never crossed the wire. Roll back its claim on the
        // preceding unknown dispatch in the same transaction, even after a hot restart.
        if (typeof row?.previous_guard === 'string') {
          const prior = JSON.parse(row.previous_guard)
          const recovery = toRecoveryState(prior.recovery)
          const current = this.stmtGetRecoveryState?.get(dshSessionId)
          const currentRecovery = typeof current?.payload === 'string' && toRecoveryState(JSON.parse(current.payload))
          const bound = this.stmtGetBinding?.get(dshSessionId) as BindingRow | undefined
          const binding = bound && this.parseBindingRow(bound)
          if (
            !hasReconnectableDispatch(recovery) ||
            recovery.dshSessionId !== dshSessionId ||
            !currentRecovery ||
            currentRecovery.kind !== 'healthy' ||
            currentRecovery.lastUserAction !== undefined ||
            currentRecovery.updatedAt !== row.created_at ||
            currentRecovery.generation !== recovery.generation ||
            currentRecovery.acpSessionId !== recovery.acpSessionId ||
            currentRecovery.provider !== recovery.provider ||
            !binding ||
            binding.generation !== recovery.generation ||
            binding.agentSessionId !== recovery.acpSessionId ||
            binding.provider !== recovery.provider
          )
            throw new Error('ACP_RECOVERY_REQUIRED: the cancelled continuation no longer owns its original binding')
          this.stmtInsertDispatch!.run(
            dshSessionId,
            recovery.disconnectedDispatchKey,
            binding.provider,
            prior.model,
            'dispatch-uncertain',
            prior.createdAt,
            prior.provenance,
            null,
          )
          this.upsertRecoveryState(recovery)
        }
      }
      db.exec('COMMIT')
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* preserve original */
      }
      throw error
    }
  }

  async upsertActivity(record: AcpActivityInput): Promise<AcpActivityRecord> {
    assertSafeSessionId(record.dshSessionId)
    assertSafeSessionId(record.ownerDshSessionId)
    if (!isActivityKind(record.kind) || !isActivityStatus(record.status))
      throw new TypeError('dsh-acp activity record has an unknown kind or status')
    if (record.activityId.length === 0 || record.activityId.length > 256)
      throw new TypeError('dsh-acp activity id must be 1..256 characters')
    if (record.promptAnchorMessageId.length === 0 || record.promptAnchorMessageId.length > 256)
      throw new TypeError('dsh-acp activity anchor must be 1..256 characters')
    if (!Number.isSafeInteger(record.time) || record.time < 0)
      throw new TypeError('dsh-acp activity time must be a non-negative safe integer')
    if (record.contentIndex !== undefined && (!Number.isSafeInteger(record.contentIndex) || record.contentIndex < 0))
      throw new TypeError('dsh-acp activity content index must be a non-negative safe integer')
    const presentation =
      boundedActivityText(
        record.kind === 'review-decline' ? redactSecretText(record.presentation) : record.presentation,
        ACP_ACTIVITY_PRESENTATION_MAX,
      ) ?? ''
    if (presentation.length === 0) throw new TypeError('dsh-acp activity presentation must not be empty')
    const display =
      record.display === undefined
        ? undefined
        : boundedActivityPresentation(activityPresentationSchema.parse(record.display))
    const rawDetail =
      record.rawDetail === undefined
        ? undefined
        : boundedActivityText(redactActivityDetail(record.rawDetail), ACP_ACTIVITY_RAW_MAX)
    const rawDetailRef = boundedActivityText(record.rawDetailRef, ACP_ACTIVITY_REF_MAX)
    const db = this.ensureDb()
    db.exec('BEGIN IMMEDIATE')
    try {
      const existing = this.stmtActivityGet?.get(record.dshSessionId, record.activityId) as ActivityRow | undefined
      if (existing !== undefined) {
        const current = rowToActivity(existing)
        if (current === undefined) throw new Error(`ACP_ACTIVITY_CORRUPT: activity ${record.activityId} is malformed`)
        if (
          record.ownerDshSessionId !== current.ownerDshSessionId ||
          record.promptAnchorMessageId !== current.promptAnchorMessageId ||
          record.kind !== current.kind
        )
          throw new Error(`ACP_ACTIVITY_IMMUTABLE: activity ${record.activityId} owner, anchor, and kind cannot change`)
        if (record.kind !== 'plan' && isTerminalActivityStatus(current.status) && record.status === 'running')
          throw new Error(`ACP_ACTIVITY_STATE: terminal activity ${record.activityId} cannot return to running`)
        const revisionSeq =
          Number(
            (this.stmtActivityHead?.get(record.dshSessionId) as { head?: number | bigint } | undefined)?.head ?? 0,
          ) + 1
        this.stmtActivityUpdate?.run(
          record.dshSessionId,
          record.activityId,
          current.ownerDshSessionId,
          current.promptAnchorMessageId,
          current.activitySeq,
          revisionSeq,
          record.time,
          record.kind,
          record.status,
          presentation,
          rawDetail ?? null,
          rawDetailRef ?? null,
          current.contentIndex ?? null,
          display === undefined ? null : JSON.stringify(display),
        )
        db.exec('COMMIT')
        const { display: _previousDisplay, ...previous } = current
        const committed = {
          ...previous,
          ...(display === undefined ? {} : { display }),
          revisionSeq,
          time: record.time,
          status: record.status,
          presentation,
          ...(rawDetail === undefined ? {} : { rawDetail }),
          ...(rawDetailRef === undefined ? {} : { rawDetailRef }),
        }
        this.notifyActivitySubscribers(committed)
        return committed
      }
      const firstSeenHead = Number(
        (
          db
            .prepare('SELECT COALESCE(MAX(activity_seq), 0) AS head FROM activity_journal WHERE dsh_session_id = ?')
            .get(record.dshSessionId) as { head?: number | bigint } | undefined
        )?.head ?? 0,
      )
      const revisionHead = Number(
        (this.stmtActivityHead?.get(record.dshSessionId) as { head?: number | bigint } | undefined)?.head ?? 0,
      )
      const activitySeq = firstSeenHead + 1
      const revisionSeq = revisionHead + 1
      this.stmtActivityInsert?.run(
        record.dshSessionId,
        record.activityId,
        record.ownerDshSessionId,
        record.promptAnchorMessageId,
        activitySeq,
        revisionSeq,
        record.time,
        record.kind,
        record.status,
        presentation,
        rawDetail ?? null,
        rawDetailRef ?? null,
        record.contentIndex ?? null,
        display === undefined ? null : JSON.stringify(display),
      )
      db.exec('COMMIT')
      const committed = {
        ...(display === undefined ? {} : { display }),
        ...(record.contentIndex === undefined ? {} : { contentIndex: record.contentIndex }),
        dshSessionId: record.dshSessionId,
        ownerDshSessionId: record.ownerDshSessionId,
        promptAnchorMessageId: record.promptAnchorMessageId,
        activityId: record.activityId,
        activitySeq,
        revisionSeq,
        time: record.time,
        kind: record.kind,
        status: record.status,
        presentation,
        ...(rawDetail === undefined ? {} : { rawDetail }),
        ...(rawDetailRef === undefined ? {} : { rawDetailRef }),
      }
      this.notifyActivitySubscribers(committed)
      return committed
    } catch (error) {
      try {
        db.exec('ROLLBACK')
      } catch {
        /* best effort */
      }
      throw error
    }
  }

  activitySnapshot(
    sessionId: SessionId,
    limit = 100,
    filter?: AcpActivityFilter,
  ): Promise<readonly AcpActivityRecord[]> {
    assertSafeSessionId(sessionId)
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError('dsh-acp activity limit must be a positive integer')
    try {
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve([])
      const rows =
        filter === undefined || (filter.ownerDshSessionId === undefined && filter.promptAnchorMessageId === undefined)
          ? ((this.stmtActivityList?.all(sessionId, Math.min(limit, 200)) ?? []) as unknown as ActivityRow[])
          : this.activitySnapshotRows(db, sessionId, Math.min(limit, 200), filter)
      return Promise.resolve(rows.map(rowToActivity).filter((row): row is AcpActivityRecord => row !== undefined))
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  activityPage(
    sessionId: SessionId,
    afterSeq: number,
    limit = 100,
    filter?: AcpActivityFilter,
    throughRevision?: number,
  ): Promise<readonly AcpActivityRecord[]> {
    assertSafeSessionId(sessionId)
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0)
      throw new TypeError('dsh-acp activity cursor must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new TypeError('dsh-acp activity limit must be a positive integer')
    if (throughRevision !== undefined && (!Number.isSafeInteger(throughRevision) || throughRevision < afterSeq))
      throw new TypeError('dsh-acp activity snapshot head is invalid')
    try {
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve([])
      const rows =
        throughRevision !== undefined
          ? this.activityPageRows(db, sessionId, afterSeq, Math.min(limit, 200), filter ?? {}, throughRevision)
          : filter === undefined ||
              (filter.ownerDshSessionId === undefined && filter.promptAnchorMessageId === undefined)
            ? ((this.stmtActivityPage?.all(sessionId, afterSeq, Math.min(limit, 200)) ??
                []) as unknown as ActivityRow[])
            : this.activityPageRows(db, sessionId, afterSeq, Math.min(limit, 200), filter)
      return Promise.resolve(rows.map(rowToActivity).filter((row): row is AcpActivityRecord => row !== undefined))
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  activityHead(sessionId: SessionId, filter?: AcpActivityFilter): Promise<number> {
    assertSafeSessionId(sessionId)
    try {
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve(0)
      if (
        filter === undefined ||
        (filter.ownerDshSessionId === undefined && filter.promptAnchorMessageId === undefined)
      ) {
        return Promise.resolve(
          Number((this.stmtActivityHead?.get(sessionId) as { head?: number | bigint } | undefined)?.head ?? 0),
        )
      }
      return Promise.resolve(
        Number((this.activityHeadRow(db, sessionId, filter) as { head?: number | bigint } | undefined)?.head ?? 0),
      )
    } catch (error) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  async hasDurableActivityOwner(sessionId: SessionId): Promise<boolean> {
    assertSafeSessionId(sessionId)
    // A valid binding is the strongest persisted owner fact and also covers a
    // newly-created ACP session before its first activity row is committed.
    const binding = await this.readLatestBinding(sessionId)
    if (binding?.status === 'ok') return true
    const db = this.openIfExists()
    if (db === undefined) return false
    try {
      const row = db
        .prepare(
          'SELECT 1 AS present FROM activity_journal WHERE dsh_session_id = ? AND owner_dsh_session_id = ? LIMIT 1',
        )
        .get(sessionId, sessionId) as { present?: number } | undefined
      return row?.present === 1
    } catch (error) {
      throw error instanceof Error ? error : new Error(errorMessage(error))
    }
  }

  async listProjectedSubagentIds(): Promise<readonly string[]> {
    const db = this.openIfExists()
    if (db === undefined) return []
    const rows = db
      .prepare(
        'SELECT DISTINCT dsh_session_id FROM activity_journal WHERE prompt_anchor_message_id = ? ORDER BY dsh_session_id ASC',
      )
      .all('external-subagent-record') as Array<{ dsh_session_id?: unknown }>
    return rows.flatMap((row) => (typeof row.dsh_session_id === 'string' ? [row.dsh_session_id] : []))
  }

  async listProjectedSubagentActivities(): Promise<readonly AcpActivityRecord[]> {
    const db = this.openIfExists()
    if (db === undefined) return []
    const rows = db
      .prepare(
        `SELECT * FROM (
        SELECT activity_journal.*, ROW_NUMBER() OVER (
          PARTITION BY dsh_session_id, activity_id ORDER BY revision_seq DESC
        ) AS latest_row
        FROM activity_journal WHERE prompt_anchor_message_id = ?
      ) WHERE latest_row = 1 ORDER BY dsh_session_id ASC, activity_seq ASC`,
      )
      .all('external-subagent-record') as unknown as ActivityRow[]
    return rows.map(rowToActivity).filter((row): row is AcpActivityRecord => row !== undefined)
  }

  subscribeActivity(sessionId: SessionId, filter: AcpActivityFilter, subscriber: AcpActivitySubscriber): () => void {
    assertSafeSessionId(sessionId)
    validateActivityFilter(filter)
    if (typeof subscriber !== 'function') throw new TypeError('dsh-acp activity subscriber must be a function')
    const entry = { filter: { ...filter }, subscriber }
    let listeners = this.activitySubscribers.get(sessionId as string)
    if (listeners === undefined) {
      listeners = new Set()
      this.activitySubscribers.set(sessionId as string, listeners)
    }
    listeners.add(entry)
    let disposed = false
    return () => {
      if (disposed) return
      disposed = true
      listeners?.delete(entry)
      if (listeners?.size === 0) this.activitySubscribers.delete(sessionId as string)
    }
  }

  private notifyActivitySubscribers(activity: AcpActivityRecord): void {
    const listeners = this.activitySubscribers.get(activity.dshSessionId)
    if (listeners === undefined) return
    for (const { filter, subscriber } of listeners) {
      if (!activityMatchesFilter(activity, filter)) continue
      try {
        subscriber(activity)
      } catch (error) {
        this.warn(`dsh-acp activity subscriber failed: ${errorMessage(error)}`)
      }
    }
  }

  private activitySnapshotRows(
    db: DatabaseSync,
    sessionId: SessionId,
    limit: number,
    filter: AcpActivityFilter,
  ): ActivityRow[] {
    const { where, params } = activityFilterSql(sessionId, filter)
    return db
      .prepare(
        `SELECT * FROM (SELECT activity_journal.*, ROW_NUMBER() OVER (PARTITION BY activity_id ORDER BY revision_seq DESC) AS latest_row FROM activity_journal WHERE ${where}) WHERE latest_row = 1 ORDER BY activity_seq ASC LIMIT ?`,
      )
      .all(...params, limit) as unknown as ActivityRow[]
  }

  private activityPageRows(
    db: DatabaseSync,
    sessionId: SessionId,
    afterSeq: number,
    limit: number,
    filter: AcpActivityFilter,
    throughRevision?: number,
  ): ActivityRow[] {
    const { where, params } = activityFilterSql(sessionId, filter)
    if (throughRevision !== undefined) {
      return db
        .prepare(
          `SELECT * FROM activity_journal WHERE ${where} AND revision_seq > ? AND revision_seq <= ? ORDER BY revision_seq ASC LIMIT ?`,
        )
        .all(...params, afterSeq, throughRevision, limit) as unknown as ActivityRow[]
    }
    return db
      .prepare(`SELECT * FROM activity_journal WHERE ${where} AND revision_seq > ? ORDER BY revision_seq ASC LIMIT ?`)
      .all(...params, afterSeq, limit) as unknown as ActivityRow[]
  }

  private activityHeadRow(db: DatabaseSync, sessionId: SessionId, filter: AcpActivityFilter): unknown {
    const { where, params } = activityFilterSql(sessionId, filter)
    return db
      .prepare(`SELECT COALESCE(MAX(revision_seq), 0) AS head FROM activity_journal WHERE ${where}`)
      .get(...params)
  }

  flush(): Promise<void> {
    try {
      this.persistUncommittedWithdrawals()
      if (this.db) this.replayAllPermissionWithdrawals(this.db)
      this.drainQueue()
      this.checkpoint('PASSIVE')
      return Promise.resolve()
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  dispose(): Promise<void> {
    try {
      try {
        this.activitySubscribers.clear()
        this.persistUncommittedWithdrawals()
        if (this.db) this.replayAllPermissionWithdrawals(this.db)
        this.drainQueue()
        this.checkpoint('TRUNCATE')
      } finally {
        if (this.db !== undefined) {
          this.db.close()
          this.db = undefined
        }
      }
      return Promise.resolve()
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  readLatestBinding(sessionId: SessionId): Promise<AcpBindingLookup | undefined> {
    assertSafeSessionId(sessionId)
    try {
      this.drainQueue() // 读前落齐：append → read 的可见性顺序与 JSONL 时代一致
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve(undefined)
      const row = this.stmtGetBinding?.get(sessionId) as BindingRow | undefined
      if (row === undefined) return Promise.resolve(undefined)
      const record = this.parseBindingRow(row)
      if (record === undefined) {
        this.warn(
          `dsh-acp sidecar: latest binding row for session ${JSON.stringify(sessionId as string)} fails semantic validation; binding is outdated`,
        )
        return Promise.resolve({ status: 'outdated' })
      }
      return Promise.resolve({ status: 'ok', binding: record })
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  initializeNativeForkScope(): string {
    const db = this.ensureDb()
    db.prepare('INSERT OR IGNORE INTO native_fork_scope (singleton, scope_id) VALUES (1, ?)').run(randomUUID())
    const row = db.prepare('SELECT scope_id FROM native_fork_scope WHERE singleton = 1').get() as
      { scope_id: unknown } | undefined
    if (typeof row?.scope_id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/.test(row.scope_id))
      throw new Error('ACP native fork scope is malformed')
    return row.scope_id
  }

  readHandoff(sessionId: string, id?: string, destinationOnly = false): HandoffRecord | undefined {
    assertSafeSessionId(sessionId)
    const db = this.openIfExists()
    if (!db) return undefined
    const row = destinationOnly
      ? db.prepare('SELECT payload FROM session_handoffs WHERE destination = ?').get(sessionId)
      : id === undefined
        ? db
            .prepare(
              `SELECT payload FROM session_handoffs
            WHERE rowid = (SELECT MAX(rowid) FROM session_handoffs WHERE source = ?)
               OR destination = ?
            ORDER BY CASE WHEN json_extract(payload, '$.phase') IN ('summarizing','draft','queued') THEN 0
                          WHEN source = ? AND json_extract(payload, '$.phase') = 'interrupted' THEN 1
                          WHEN destination = ? THEN 2 ELSE 3 END, rowid DESC LIMIT 1`,
            )
            .get(sessionId, sessionId, sessionId, sessionId)
        : db
            .prepare('SELECT payload FROM session_handoffs WHERE id = ? AND (source = ? OR destination = ?)')
            .get(id, sessionId, sessionId)
    return row ? handoffRecordSchema.parse(JSON.parse(String(row.payload))) : undefined
  }

  writeHandoff(record: HandoffRecord): HandoffRecord {
    const next = handoffRecordSchema.parse({ ...record, revision: record.revision + 1 })
    const db = this.ensureDb()
    if (record.revision === 0) {
      db.prepare('INSERT INTO session_handoffs(id, source, destination, revision, payload) VALUES (?, ?, ?, ?, ?)').run(
        next.id,
        next.sourceSessionId,
        next.destinationSessionId,
        next.revision,
        JSON.stringify(next),
      )
    } else {
      const { changes } = db
        .prepare(
          'UPDATE session_handoffs SET destination = ?, revision = ?, payload = ? WHERE id = ? AND source = ? AND revision = ?',
        )
        .run(
          next.destinationSessionId,
          next.revision,
          JSON.stringify(next),
          next.id,
          next.sourceSessionId,
          record.revision,
        )
      if (!changes) throw new Error('The handoff changed. Reload its current state.')
    }
    return next
  }

  readNativeFork(sessionId: SessionId): Promise<AcpNativeForkSource | undefined> {
    assertSafeSessionId(sessionId)
    try {
      const row = this.openIfExists()
        ?.prepare('SELECT payload FROM native_fork_sources WHERE dsh_session_id = ?')
        .get(sessionId) as { payload: string } | undefined
      if (row === undefined) return Promise.resolve(undefined)
      const source = nativeForkSourceSchema.parse(JSON.parse(row.payload))
      if (source.dshSessionId !== sessionId || source.sourceSessionId === sessionId)
        throw new Error('ACP native fork source is malformed')
      return Promise.resolve(source)
    } catch (error) {
      return Promise.reject(error)
    }
  }

  recordNativeFork(source: AcpNativeForkSource): Promise<void> {
    const validated = nativeForkSourceSchema.parse(source)
    assertSafeSessionId(validated.dshSessionId)
    assertSafeSessionId(validated.sourceSessionId)
    if (validated.dshSessionId === validated.sourceSessionId) throw new Error('ACP native fork cannot source itself')
    try {
      const db = this.ensureDb()
      const payload = stableStringify(validated)
      db.exec('BEGIN IMMEDIATE')
      try {
        const existing = db
          .prepare('SELECT payload FROM native_fork_sources WHERE dsh_session_id = ?')
          .get(validated.dshSessionId) as { payload: string } | undefined
        if (existing !== undefined && existing.payload !== payload)
          throw new Error('ACP native fork already has a different source or cut')
        if (existing === undefined)
          db.prepare('INSERT INTO native_fork_sources (dsh_session_id, payload) VALUES (?, ?)').run(
            validated.dshSessionId,
            payload,
          )
        db.exec('COMMIT')
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
      return Promise.resolve()
    } catch (error) {
      return Promise.reject(error)
    }
  }

  readRecoveryState(sessionId: SessionId): Promise<AcpRecoveryState | undefined> {
    assertSafeSessionId(sessionId)
    try {
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve(undefined)
      const row = this.stmtGetRecoveryState?.get(sessionId) as { payload: string } | undefined
      if (row === undefined) return Promise.resolve(undefined)
      let payload: unknown
      try {
        payload = JSON.parse(row.payload)
      } catch {
        payload = undefined
      }
      const state = toRecoveryState(payload)
      if (state === undefined || state.dshSessionId !== (sessionId as string)) {
        throw new Error(
          `dsh-acp sidecar: recovery state for session ${JSON.stringify(sessionId as string)} is malformed; local recovery history is damaged`,
        )
      }
      return Promise.resolve(state)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  writeRecoveryState(state: AcpRecoveryState, options?: { readonly clearDispatch?: true }): Promise<void> {
    assertSafeSessionId(state.dshSessionId)
    const validated = toRecoveryState(state)
    if (validated === undefined)
      throw new TypeError(`dsh-acp sidecar: malformed recovery state for session ${JSON.stringify(state.dshSessionId)}`)
    if (
      options?.clearDispatch === true &&
      (validated.kind !== 'healthy' || validated.lastUserAction !== 'rebind-blank')
    )
      throw new TypeError('dsh-acp sidecar: dispatch can only be cleared by an explicit blank rebind')
    try {
      this.transaction(() => {
        this.upsertRecoveryState(validated)
        if (options?.clearDispatch === true) {
          this.stmtDeleteDispatch?.run(validated.dshSessionId)
          this.ensureDb()
            .prepare('DELETE FROM managed_model_intents WHERE dsh_session_id=?')
            .run(validated.dshSessionId)
        }
      })
      return Promise.resolve()
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  private upsertRecoveryState(state: AcpRecoveryState): void {
    this.stmtUpsertRecoveryState!.run(
      state.dshSessionId,
      state.updatedAt,
      state.lastAttemptAt ?? null,
      state.lastUserAction ?? null,
      stableStringify(state),
    )
  }

  async listBoundProviders(): Promise<readonly string[]> {
    this.drainQueue()
    const db = this.openIfExists()
    if (db === undefined) return []
    const rows = db.prepare('SELECT DISTINCT acp_provider_id FROM bindings').all()
    return rows.map((row) => row.acp_provider_id).filter((id): id is string => typeof id === 'string')
  }

  listBindings(): Promise<readonly AcpBoundSessionBinding[]> {
    try {
      this.drainQueue()
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve([])
      const rows = (this.stmtListBindings?.all() ?? []) as unknown as BindingRow[]
      const bound: AcpBoundSessionBinding[] = []
      let skipped = 0
      for (const row of rows) {
        const record = this.parseBindingRow(row)
        if (record === undefined) {
          skipped += 1
          continue
        }
        bound.push({ dshSessionId: row.dsh_session_id, binding: record })
      }
      if (skipped > 0)
        this.warn(`dsh-acp sidecar: skipped ${String(skipped)} outdated binding row(s) in the bindings index`)
      return Promise.resolve(bound)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  list(sessionId: SessionId): Promise<readonly AcpSidecarEntry[]> {
    assertSafeSessionId(sessionId)
    try {
      this.drainQueue()
      const db = this.openAudit(sessionId)
      if (db === undefined) return Promise.resolve([])
      const rows = (this.stmtList?.all(sessionId) ?? []) as unknown as AuditRow[]
      const entries: AcpSidecarEntry[] = []
      let skipped = 0
      for (const row of rows) {
        const entry = rowToEntry(row)
        if (entry === undefined) skipped += 1
        else entries.push(entry)
      }
      if (skipped > 0)
        this.warn(
          `dsh-acp sidecar: skipped ${String(skipped)} malformed audit row(s) for session ${JSON.stringify(sessionId as string)}`,
        )
      return Promise.resolve(entries)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  listPage(
    sessionId: SessionId,
    afterSeq: number,
    limit: number,
    throughSeq?: number,
  ): Promise<readonly AcpSidecarEntry[]> {
    assertSafeSessionId(sessionId)
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0)
      throw new TypeError('dsh-acp sidecar: audit cursor must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new TypeError('dsh-acp sidecar: audit page size must be between 1 and 100')
    if (throughSeq !== undefined && (!Number.isSafeInteger(throughSeq) || throughSeq < afterSeq))
      throw new TypeError('dsh-acp sidecar: audit snapshot head is invalid')
    try {
      this.drainQueue()
      const db = this.openAudit(sessionId)
      if (db === undefined) return Promise.resolve([])
      const rows =
        throughSeq === undefined
          ? ((this.stmtListPage?.all(sessionId, afterSeq, limit) ?? []) as unknown as AuditRow[])
          : (db
              .prepare('SELECT * FROM audit WHERE dsh_session_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?')
              .all(sessionId, afterSeq, throughSeq, limit) as unknown as AuditRow[])
      const entries: AcpSidecarEntry[] = []
      let skipped = 0
      for (const row of rows) {
        const entry = rowToEntry(row)
        if (entry === undefined) skipped += 1
        else entries.push(entry)
      }
      if (skipped > 0)
        this.warn(
          `dsh-acp sidecar: skipped ${String(skipped)} malformed audit row(s) in page for session ${JSON.stringify(sessionId as string)}`,
        )
      return Promise.resolve(entries)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  async listPageScan(
    sessionId: SessionId,
    afterSeq: number,
    limit: number,
    throughSeq: number,
  ): Promise<{
    readonly entries: readonly AcpSidecarEntry[]
    readonly scannedThrough: number
    readonly scannedRecords: number
    readonly unreadableRecords: number
    readonly hasMore: boolean
  }> {
    assertSafeSessionId(sessionId)
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0)
      throw new TypeError('dsh-acp sidecar: audit cursor must be a non-negative integer')
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100)
      throw new TypeError('dsh-acp sidecar: audit page size must be between 1 and 100')
    if (!Number.isSafeInteger(throughSeq) || throughSeq < afterSeq)
      throw new TypeError('dsh-acp sidecar: audit snapshot head is invalid')
    this.drainQueue()
    const db = this.openAudit(sessionId)
    if (db === undefined)
      return { entries: [], scannedThrough: afterSeq, scannedRecords: 0, unreadableRecords: 0, hasMore: false }
    const rows = db
      .prepare('SELECT * FROM audit WHERE dsh_session_id = ? AND seq > ? AND seq <= ? ORDER BY seq ASC LIMIT ?')
      .all(sessionId, afterSeq, throughSeq, limit) as unknown as AuditRow[]
    const entries: AcpSidecarEntry[] = []
    let unreadableRecords = 0
    for (const row of rows) {
      const entry = rowToEntry(row)
      if (entry === undefined) unreadableRecords += 1
      else entries.push(entry)
    }
    const scannedThrough = rows.at(-1)?.seq ?? afterSeq
    const hasMore =
      scannedThrough < throughSeq &&
      db
        .prepare('SELECT 1 AS present FROM audit WHERE dsh_session_id = ? AND seq > ? AND seq <= ? LIMIT 1')
        .get(sessionId, scannedThrough, throughSeq) !== undefined
    if (unreadableRecords > 0)
      this.warn(`dsh-acp sidecar: skipped ${String(unreadableRecords)} malformed audit row(s) in support snapshot`)
    return { entries, scannedThrough, scannedRecords: rows.length, unreadableRecords, hasMore }
  }

  async auditHead(sessionId: SessionId): Promise<number> {
    assertSafeSessionId(sessionId)
    this.drainQueue()
    const db = this.openAudit(sessionId)
    if (db === undefined) return 0
    const row = this.stmtMaxSeq?.get(sessionId) as { max_seq?: number | bigint | null } | undefined
    return Number(row?.max_seq ?? 0)
  }

  async recordManagedModelTurn(sessionId: SessionId, bindingKey: string, turn: AcpManagedModelTurn): Promise<void> {
    assertSafeSessionId(sessionId)
    if (
      !bindingKey ||
      bindingKey.length > ACP_MEMBER_BINDING_KEY_MAX ||
      !turn.model ||
      turn.model.length > ACP_CONFIG_IDENTIFIER_MAX ||
      !Number.isSafeInteger(turn.ordinal) ||
      turn.ordinal < 1 ||
      (turn.used === null) !== (turn.size === null) ||
      (turn.used !== null && (!Number.isSafeInteger(turn.used) || turn.used < 0)) ||
      (turn.size !== null && (!Number.isSafeInteger(turn.size) || turn.size <= 0))
    )
      throw new TypeError('Invalid ACP managed model turn')
    this.ensureDb()
      .prepare(
        `
      INSERT INTO managed_model_turns (dsh_session_id, binding_key, model, ordinal, used, size, cost_amount, cost_currency)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (dsh_session_id, binding_key, model) DO UPDATE SET
        ordinal = excluded.ordinal, used = excluded.used, size = COALESCE(excluded.size, managed_model_turns.size),
        cost_amount = excluded.cost_amount, cost_currency = excluded.cost_currency
      WHERE excluded.ordinal > managed_model_turns.ordinal
    `,
      )
      .run(
        sessionId,
        bindingKey,
        turn.model,
        turn.ordinal,
        turn.used,
        turn.size,
        turn.costAmount ?? null,
        turn.costCurrency ?? null,
      )
  }

  async readManagedModelTurns(sessionId: SessionId, bindingKey: string): Promise<AcpManagedModelTurn[]> {
    assertSafeSessionId(sessionId)
    return (this.openIfExists()
      ?.prepare(
        `SELECT model, ordinal, used, size, cost_amount AS costAmount, cost_currency AS costCurrency,
          CASE WHEN failure_ordinal > COALESCE(through_ordinal, 0) THEN failure_ordinal END AS failureOrdinal,
          cancelled_ordinal AS cancelledOrdinal
        FROM managed_model_turns LEFT JOIN managed_model_failure_acknowledgements USING (dsh_session_id, binding_key)
        WHERE dsh_session_id = ? AND binding_key = ? ORDER BY ordinal DESC`,
      )
      .all(sessionId, bindingKey) ?? []) as unknown as AcpManagedModelTurn[]
  }

  async recordManagedModelInterruption(
    sessionId: SessionId,
    bindingKey: string,
    model: string,
    ordinal: number,
    outcome: 'failed' | 'cancelled',
  ): Promise<void> {
    assertSafeSessionId(sessionId)
    if (
      !model ||
      model.length > ACP_CONFIG_IDENTIFIER_MAX ||
      !Number.isSafeInteger(ordinal) ||
      ordinal <= 0 ||
      !bindingKey ||
      bindingKey.length > ACP_MEMBER_BINDING_KEY_MAX
    )
      throw new TypeError('Invalid ACP interrupted model turn')
    const column = outcome === 'cancelled' ? 'cancelled_ordinal' : 'failure_ordinal'
    this.ensureDb()
      .prepare(
        `
      INSERT INTO managed_model_turns (dsh_session_id, binding_key, model, ordinal, ${column})
      VALUES (?, ?, ?, 0, ?)
      ON CONFLICT (dsh_session_id, binding_key, model) DO UPDATE SET ${column} = excluded.${column}
      WHERE excluded.${column} > COALESCE(managed_model_turns.${column}, 0)
    `,
      )
      .run(sessionId, bindingKey, model, ordinal)
  }

  async clearManagedModelFailures(sessionId: SessionId, bindingKey: string, throughOrdinal: number): Promise<void> {
    assertSafeSessionId(sessionId)
    if (
      !bindingKey ||
      bindingKey.length > ACP_MEMBER_BINDING_KEY_MAX ||
      !Number.isSafeInteger(throughOrdinal) ||
      throughOrdinal < 0
    )
      throw new TypeError('Invalid ACP model failure acknowledgement')
    this.ensureDb()
      .prepare(
        `
      INSERT INTO managed_model_failure_acknowledgements VALUES (?, ?, ?)
      ON CONFLICT (dsh_session_id, binding_key) DO UPDATE SET through_ordinal = excluded.through_ordinal
      WHERE excluded.through_ordinal > managed_model_failure_acknowledgements.through_ordinal
    `,
      )
      .run(sessionId, bindingKey, throughOrdinal)
  }

  async readManagedModelIntent(sessionId: SessionId): Promise<AcpManagedModelIntent | undefined> {
    assertSafeSessionId(sessionId)
    const row = this.openIfExists()
      ?.prepare(
        'SELECT binding_key, option_id, target, confirmed,revision FROM managed_model_intents WHERE dsh_session_id = ?',
      )
      .get(sessionId) as
      { binding_key: string; option_id: string; target: string; confirmed: number; revision: number } | undefined
    return row === undefined
      ? undefined
      : {
          bindingKey: row.binding_key,
          optionId: row.option_id,
          target: row.target,
          confirmed: row.confirmed === 1,
          revision: row.revision,
        }
  }

  async changeManagedModelIntent(
    sessionId: SessionId,
    next: Omit<AcpManagedModelIntent, 'revision'>,
    previous?: AcpManagedModelIntent,
  ): Promise<AcpManagedModelIntent> {
    assertSafeSessionId(sessionId)
    if (
      !next.bindingKey ||
      next.bindingKey.length > ACP_MEMBER_BINDING_KEY_MAX ||
      !next.optionId ||
      next.optionId.length > ACP_CONFIG_IDENTIFIER_MAX ||
      !next.target ||
      next.target.length > ACP_CONFIG_IDENTIFIER_MAX ||
      (previous !== undefined && next.bindingKey !== previous.bindingKey)
    )
      throw new Error('Invalid ACP model intent')
    const db = this.ensureDb()
    const revision = (previous?.revision ?? 0) + 1
    if (!Number.isSafeInteger(revision)) throw new Error('Invalid ACP model selection revision')
    const result =
      previous === undefined
        ? db
            .prepare('INSERT OR IGNORE INTO managed_model_intents VALUES (?, ?, ?, ?, ?, ?)')
            .run(sessionId, next.bindingKey, next.optionId, next.target, Number(next.confirmed), revision)
        : db
            .prepare(
              'UPDATE managed_model_intents SET option_id=?, target=?, confirmed=?, revision=? WHERE dsh_session_id=? AND binding_key=? AND revision=?',
            )
            .run(
              next.optionId,
              next.target,
              Number(next.confirmed),
              revision,
              sessionId,
              previous.bindingKey,
              previous.revision,
            )
    if (result.changes !== 1) throw new Error('ACP model selection has changed')
    return { ...next, revision }
  }

  async readModeIntent(sessionId: SessionId): Promise<AcpModeIntent | undefined> {
    assertSafeSessionId(sessionId)
    const row = this.openIfExists()
      ?.prepare('SELECT binding_key, mode_id FROM mode_intents WHERE dsh_session_id = ?')
      .get(sessionId) as { binding_key: string; mode_id: string } | undefined
    return row === undefined ? undefined : { bindingKey: row.binding_key, modeId: row.mode_id }
  }

  async writeModeIntent(sessionId: SessionId, intent: AcpModeIntent): Promise<void> {
    assertSafeSessionId(sessionId)
    if (
      !intent.modeId ||
      intent.modeId.length > ACP_CONFIG_IDENTIFIER_MAX ||
      !intent.bindingKey ||
      intent.bindingKey.length > 8192
    )
      throw new TypeError('Invalid ACP mode intent')
    this.ensureDb()
      .prepare(
        'INSERT INTO mode_intents VALUES (?, ?, ?) ON CONFLICT(dsh_session_id) DO UPDATE SET binding_key=excluded.binding_key, mode_id=excluded.mode_id',
      )
      .run(sessionId, intent.bindingKey, intent.modeId)
  }

  async clearModeIntent(sessionId: SessionId, intent: AcpModeIntent): Promise<void> {
    assertSafeSessionId(sessionId)
    this.openIfExists()
      ?.prepare('DELETE FROM mode_intents WHERE dsh_session_id = ? AND binding_key = ? AND mode_id = ?')
      .run(sessionId, intent.bindingKey, intent.modeId)
  }

  async readMemberModelSelection(sessionId: SessionId): Promise<AcpMemberModelSelection | undefined> {
    assertSafeSessionId(sessionId)
    const row =
      this.openIfExists() === undefined
        ? undefined
        : (this.stmtGetMemberModelSelection?.get(sessionId) as
            | { binding_key?: unknown; model_id?: unknown; session_seq?: unknown; native_selection_key?: unknown }
            | undefined)
    if (row === undefined) return undefined
    if (
      typeof row.binding_key !== 'string' ||
      row.binding_key.length === 0 ||
      row.binding_key.length > ACP_MEMBER_BINDING_KEY_MAX ||
      typeof row.model_id !== 'string' ||
      !isAcpModelRouteWithinBounds(row.model_id) ||
      (row.session_seq != null && (!Number.isSafeInteger(row.session_seq) || Number(row.session_seq) < 0)) ||
      (row.native_selection_key != null &&
        (typeof row.native_selection_key !== 'string' || row.native_selection_key.length > ACP_MEMBER_BINDING_KEY_MAX))
    ) {
      this.warn(
        `dsh-acp sidecar: malformed member model selection row for session ${JSON.stringify(sessionId as string)}; ignoring it`,
      )
      return undefined
    }
    return {
      bindingKey: row.binding_key,
      model: row.model_id,
      ...(row.session_seq == null ? {} : { sessionSeq: Number(row.session_seq) }),
      ...(row.native_selection_key == null ? {} : { nativeSelectionKey: String(row.native_selection_key) }),
    }
  }

  async clearMemberModelSelection(sessionId: SessionId, selection: AcpMemberModelSelection): Promise<void> {
    assertSafeSessionId(sessionId)
    const db = this.openIfExists()
    if (!db || !this.stmtGetMemberModelSelection) return
    db.prepare(
      'DELETE FROM member_model_selections WHERE dsh_session_id = ? AND binding_key = ? AND model_id = ? AND session_seq IS ? AND native_selection_key IS ?',
    ).run(
      sessionId,
      selection.bindingKey,
      selection.model,
      selection.sessionSeq ?? null,
      selection.nativeSelectionKey ?? null,
    )
  }

  writeOptionSnapshot(sessionId: SessionId, snapshot: AcpOptionsSnapshotRecord): Promise<void> {
    assertSafeSessionId(sessionId)
    const validated = toOptionsSnapshotRecord(snapshot)
    if (validated === undefined) {
      throw new TypeError(
        `dsh-acp sidecar: malformed option snapshot for session ${JSON.stringify(sessionId as string)}`,
      )
    }
    const payload = stableStringify(validated)
    if (payload.length > ACP_SNAPSHOT_TOTAL_CODE_UNITS) {
      throw new TypeError(
        `dsh-acp sidecar: option snapshot for session ${JSON.stringify(sessionId as string)} exceeds the ${String(ACP_SNAPSHOT_TOTAL_CODE_UNITS)} UTF-16 code unit limit (received ${String(payload.length)}); pass it through acpOptionsSnapshotOf first`,
      )
    }
    try {
      this.ensureDb()
      this.stmtUpsertOptionSnapshot?.run(sessionId, this.now(), payload)
      return Promise.resolve()
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  readOptionSnapshot(sessionId: SessionId): Promise<AcpOptionsSnapshotRecord | undefined> {
    assertSafeSessionId(sessionId)
    try {
      const db = this.openIfExists()
      if (db === undefined) return Promise.resolve(undefined)
      const row = this.stmtGetOptionSnapshot?.get(sessionId) as { payload: string } | undefined
      if (row === undefined) return Promise.resolve(undefined)
      let payload: unknown
      try {
        payload = JSON.parse(row.payload)
      } catch {
        payload = undefined
      }
      const record = toOptionsSnapshotRecord(payload)
      if (record === undefined) {
        this.warn(
          `dsh-acp sidecar: option snapshot row for session ${JSON.stringify(sessionId as string)} is malformed; ignoring it`,
        )
        return Promise.resolve(undefined)
      }
      return Promise.resolve(record)
    } catch (error: unknown) {
      return Promise.reject(error instanceof Error ? error : new Error(errorMessage(error)))
    }
  }

  /** bindings 行 → 全字段语义校验 + 窄化（不通过 → undefined = outdated）。 */
  private parseBindingRow(row: BindingRow): AcpBindingRecord | undefined {
    let payload: unknown
    try {
      payload = JSON.parse(row.payload)
    } catch {
      return undefined
    }
    return toBindingRecord(row.time, payload)
  }
}

/**
 * audit 行 → 统一读取模型（行级校验：known kind / seq 正整数 / recordId 非空 /
 * dshSessionId 非空 / payload 可 parse 且 plain-object；败者 undefined 由调用方
 * 跳过 + warn——读路径的行级容错门槛与 JSONL 时代的坏行跳过等价）。
 */
function rowToEntry(row: AuditRow): AcpSidecarEntry | undefined {
  const envelope = rowToEnvelope(row)
  if (envelope === undefined) return undefined
  return {
    schemaVersion: ACP_SIDECAR_SCHEMA_VERSION,
    recordId: envelope.recordId,
    seq: envelope.seq,
    kind: envelope.kind,
    time: envelope.time,
    dshSessionId: envelope.dshSessionId,
    ...(envelope.acpProviderId === undefined ? {} : { acpProviderId: envelope.acpProviderId }),
    ...(envelope.acpSessionId === undefined ? {} : { acpSessionId: envelope.acpSessionId }),
    data: envelope.payload,
  } as unknown as AcpSidecarEntry
}

const ACP_ACTIVITY_KINDS: readonly AcpActivityKind[] = [
  'tool',
  'plan',
  'terminal',
  'diff',
  'resource',
  'delegated',
  'review-decline',
  'other',
]
const ACP_ACTIVITY_STATUSES: readonly AcpActivityStatus[] = [
  'running',
  'completed',
  'failed',
  'cancelled',
  'unfinished',
]

function isActivityKind(value: unknown): value is AcpActivityKind {
  return typeof value === 'string' && ACP_ACTIVITY_KINDS.includes(value as AcpActivityKind)
}

function isActivityStatus(value: unknown): value is AcpActivityStatus {
  return typeof value === 'string' && ACP_ACTIVITY_STATUSES.includes(value as AcpActivityStatus)
}

function isTerminalActivityStatus(value: AcpActivityStatus): boolean {
  return value === 'completed' || value === 'failed' || value === 'cancelled' || value === 'unfinished'
}

function validateActivityFilter(filter: AcpActivityFilter): void {
  if (filter === null || typeof filter !== 'object') throw new TypeError('dsh-acp activity filter must be an object')
  for (const [name, value] of Object.entries(filter)) {
    if (name !== 'ownerDshSessionId' && name !== 'promptAnchorMessageId')
      throw new TypeError(`dsh-acp activity filter has unknown field ${name}`)
    if (value !== undefined && (typeof value !== 'string' || value.length === 0 || value.length > 256))
      throw new TypeError(`dsh-acp activity filter ${name} must be 1..256 characters`)
  }
}

function activityMatchesFilter(activity: AcpActivityRecord, filter: AcpActivityFilter): boolean {
  return (
    (filter.ownerDshSessionId === undefined || activity.ownerDshSessionId === filter.ownerDshSessionId) &&
    (filter.promptAnchorMessageId === undefined || activity.promptAnchorMessageId === filter.promptAnchorMessageId)
  )
}

function activityFilterSql(sessionId: SessionId, filter: AcpActivityFilter): { where: string; params: string[] } {
  validateActivityFilter(filter)
  const clauses = ['dsh_session_id = ?']
  const params: string[] = [sessionId as string]
  if (filter.ownerDshSessionId !== undefined) {
    clauses.push('owner_dsh_session_id = ?')
    params.push(filter.ownerDshSessionId)
  }
  if (filter.promptAnchorMessageId !== undefined) {
    clauses.push('prompt_anchor_message_id = ?')
    params.push(filter.promptAnchorMessageId)
  }
  return { where: clauses.join(' AND '), params }
}

function boundedActivityText(value: string | undefined, max: number): string | undefined {
  if (value === undefined) return undefined
  if (value.length <= max) return value
  return `${value.slice(0, max - 15)}… [truncated]`
}

/** Defense in depth for callers other than the built-in adapter. */
function redactActivityDetail(value: string): string {
  try {
    return JSON.stringify(redactActivityValue(JSON.parse(value)))
  } catch {
    if (/^\s*[[{]/.test(value)) {
      // In a clipped tool activity, the complete input can precede the unfinished output.
      // Only project the independently parseable input and its tool identity.
      if (value.endsWith('… [truncated]')) {
        for (const key of [',"rawOutput":', ',"content":']) {
          const end = value.indexOf(key)
          if (end < 0) continue
          try {
            const prefix: unknown = JSON.parse(value.slice(0, end) + '}')
            if (isPlainObject(prefix) && isPlainObject(prefix.rawInput)) {
              const { toolKind, toolName, rawInput } = prefix
              const safe = JSON.stringify(redactActivityValue({ toolKind, toolName, rawInput }))
              return safe.slice(0, -1) + key + '… [truncated]'
            }
          } catch {
            // This key was nested inside the incomplete value.
          }
        }
        return '… [truncated]'
      }
      return '[activity detail unavailable]'
    }
    return redactSecretText(value)
  }
}

/** Ignore unavailable/corrupt presentation data without interpreting truncated audit text as complete files. */
function readActivityDisplay(value: unknown): { display?: AcpActivityPresentation } {
  if (typeof value !== 'string') return {}
  try {
    return { display: boundedActivityPresentation(activityPresentationSchema.parse(JSON.parse(value))) }
  } catch {
    return { display: { unavailable: 'invalid' } }
  }
}

function rowToActivity(row: ActivityRow): AcpActivityRecord | undefined {
  if (
    typeof row.dsh_session_id !== 'string' ||
    typeof row.activity_id !== 'string' ||
    typeof row.owner_dsh_session_id !== 'string' ||
    typeof row.prompt_anchor_message_id !== 'string' ||
    typeof row.activity_seq !== 'number' ||
    !Number.isSafeInteger(row.activity_seq) ||
    row.activity_seq < 1 ||
    typeof row.revision_seq !== 'number' ||
    !Number.isSafeInteger(row.revision_seq) ||
    row.revision_seq < 1 ||
    typeof row.time !== 'number' ||
    !Number.isSafeInteger(row.time) ||
    row.time < 0 ||
    !isActivityKind(row.kind) ||
    !isActivityStatus(row.status) ||
    typeof row.presentation !== 'string'
  )
    return undefined
  if (row.raw_detail !== null && row.raw_detail !== undefined && typeof row.raw_detail !== 'string') return undefined
  if (row.raw_detail_ref !== null && row.raw_detail_ref !== undefined && typeof row.raw_detail_ref !== 'string')
    return undefined
  return {
    ...readActivityDisplay(row.display_detail),
    dshSessionId: row.dsh_session_id,
    ownerDshSessionId: row.owner_dsh_session_id,
    promptAnchorMessageId: row.prompt_anchor_message_id,
    activityId: row.activity_id,
    ...(typeof row.content_index === 'number' && Number.isSafeInteger(row.content_index) && row.content_index >= 0
      ? { contentIndex: row.content_index }
      : {}),
    activitySeq: row.activity_seq,
    revisionSeq: row.revision_seq,
    time: row.time,
    kind: row.kind,
    status: row.status,
    presentation: row.kind === 'review-decline' ? redactSecretText(row.presentation) : row.presentation,
    ...(row.raw_detail === undefined || row.raw_detail === null
      ? {}
      : { rawDetail: redactActivityDetail(row.raw_detail) }),
    ...(row.raw_detail_ref === undefined || row.raw_detail_ref === null ? {} : { rawDetailRef: row.raw_detail_ref }),
  }
}

/** audit 行 → v2 envelope（export/list 共用；行级校验败者 undefined）。 */
function rowToEnvelope(row: AuditRow): AcpSidecarEnvelopeV2 | undefined {
  if (!ACP_SIDECAR_KINDS.includes(row.kind as AcpSidecarKind)) return undefined
  if (typeof row.time !== 'number' || !Number.isFinite(row.time)) return undefined
  if (typeof row.seq !== 'number' || !Number.isInteger(row.seq) || row.seq < 1) return undefined
  if (typeof row.record_id !== 'string' || row.record_id.length === 0) return undefined
  if (typeof row.dsh_session_id !== 'string' || row.dsh_session_id.length === 0) return undefined
  let payload: unknown
  try {
    payload = JSON.parse(row.payload)
  } catch {
    return undefined
  }
  if (!isPlainObject(payload)) return undefined
  const safePayload = row.kind === 'permission' ? redactLegacyPermissionInput(payload) : payload
  return {
    schemaVersion: ACP_SIDECAR_SCHEMA_VERSION,
    recordId: row.record_id,
    seq: row.seq,
    time: row.time,
    kind: row.kind as AcpSidecarKind,
    dshSessionId: row.dsh_session_id,
    ...(row.acp_provider_id === null ? {} : { acpProviderId: row.acp_provider_id }),
    ...(row.acp_session_id === null ? {} : { acpSessionId: row.acp_session_id }),
    payload: safePayload as unknown as AcpSidecarEnvelopeV2['payload'],
  }
}

/**
 * binding data 的 全字段语义校验 + 窄化（门槛见模块注释「binding 语义
 * 门槛」）；任何字段违例 → `undefined`（该记录按不可用 binding 处理）。
 */
function toBindingRecord(time: number, raw: unknown): AcpBindingRecord | undefined {
  if (!isPlainObject(raw)) return undefined
  const {
    provider,
    agentSessionId,
    profileId,
    canonicalCwd,
    launchFingerprint,
    agent,
    protocolVersion,
    capabilityHash,
    configHash,
    generation,
    bindingEpoch,
    committedPromptOrdinal,
    historyBaseSeq,
    establishedAt,
    dshCommittedSeq,
  } = raw
  if (typeof provider !== 'string' || provider.length === 0) return undefined
  if (typeof agentSessionId !== 'string' || agentSessionId.length === 0) return undefined
  if (typeof profileId !== 'string' || profileId.length === 0) return undefined
  if (typeof canonicalCwd !== 'string' || canonicalCwd.length === 0) return undefined
  if (!isPlainObject(launchFingerprint)) return undefined
  if (
    launchFingerprint.profileInstance !== undefined &&
    (typeof launchFingerprint.profileInstance !== 'string' ||
      !/^[\da-f-]{36}$/i.test(launchFingerprint.profileInstance))
  )
    return undefined
  if (typeof launchFingerprint.command !== 'string' || launchFingerprint.command.length === 0) return undefined
  if (!Array.isArray(launchFingerprint.args) || !launchFingerprint.args.every((arg) => typeof arg === 'string'))
    return undefined
  if (!Array.isArray(launchFingerprint.envKeys) || !launchFingerprint.envKeys.every((key) => typeof key === 'string'))
    return undefined
  if (launchFingerprint.explicitEnv !== undefined) {
    if (!Array.isArray(launchFingerprint.explicitEnv)) return undefined
    for (const entry of launchFingerprint.explicitEnv as unknown[]) {
      if (!isPlainObject(entry) || typeof entry.key !== 'string' || !/^[0-9a-f]{16}$/.test(String(entry.hash16)))
        return undefined
    }
  }
  // 指纹分量：optional——缺席（旧版本 binding）不判 outdated（由指纹哈希
  // 预检以 'profile-changed' 阻断）；在场时只做形态校验。
  const fpNullableStrings = ['profileId', 'descriptorId', 'adapterVersion', 'wrappedCliVersion'] as const
  for (const key of fpNullableStrings) {
    const value = launchFingerprint[key] as unknown
    if (value !== undefined && value !== null && typeof value !== 'string') return undefined
  }
  if (launchFingerprint.envRefs !== undefined && launchFingerprint.envRefs !== null) {
    if (!Array.isArray(launchFingerprint.envRefs)) return undefined
    for (const ref of launchFingerprint.envRefs as unknown[]) {
      if (!isPlainObject(ref) || typeof ref.key !== 'string' || typeof ref.present !== 'boolean') return undefined
    }
  }
  if (launchFingerprint.executableOverride !== undefined && launchFingerprint.executableOverride !== null) {
    const override = launchFingerprint.executableOverride as unknown
    if (!isPlainObject(override) || typeof override.name !== 'string' || typeof override.present !== 'boolean')
      return undefined
  }
  if (launchFingerprint.nativeStateEnv !== undefined && launchFingerprint.nativeStateEnv !== null) {
    if (!Array.isArray(launchFingerprint.nativeStateEnv)) return undefined
    for (const entry of launchFingerprint.nativeStateEnv as unknown[]) {
      if (!isPlainObject(entry) || typeof entry.key !== 'string' || typeof entry.present !== 'boolean') return undefined
      if (entry.hash16 !== undefined && (typeof entry.hash16 !== 'string' || !/^[0-9a-f]{16}$/.test(entry.hash16)))
        return undefined
      if (!entry.present && entry.hash16 !== undefined) return undefined
    }
  }
  if (
    launchFingerprint.mcpFingerprint !== undefined &&
    launchFingerprint.mcpFingerprint !== null &&
    (typeof launchFingerprint.mcpFingerprint !== 'string' || !/^[0-9a-f]{16}$/.test(launchFingerprint.mcpFingerprint))
  )
    return undefined
  if (!isPlainObject(agent)) return undefined
  if (agent.name !== undefined && typeof agent.name !== 'string') return undefined
  if (agent.version !== undefined && typeof agent.version !== 'string') return undefined
  if (typeof protocolVersion !== 'number' || !Number.isFinite(protocolVersion)) return undefined
  if (typeof capabilityHash !== 'string' || capabilityHash.length === 0) return undefined
  if (typeof configHash !== 'string' || configHash.length === 0) return undefined
  if (typeof generation !== 'number' || !Number.isInteger(generation) || generation < 1) return undefined
  if (typeof bindingEpoch !== 'number' || !Number.isInteger(bindingEpoch) || bindingEpoch < 1) return undefined
  if (
    typeof committedPromptOrdinal !== 'number' ||
    !Number.isInteger(committedPromptOrdinal) ||
    committedPromptOrdinal < 0
  )
    return undefined
  if (typeof historyBaseSeq !== 'number' || !Number.isInteger(historyBaseSeq) || historyBaseSeq < 0) return undefined
  if (typeof establishedAt !== 'number' || !Number.isFinite(establishedAt)) return undefined
  if (typeof dshCommittedSeq !== 'number' || !Number.isInteger(dshCommittedSeq) || dshCommittedSeq < 0) return undefined
  if (raw.workspaceId !== undefined && raw.workspaceId !== null && typeof raw.workspaceId !== 'string') return undefined
  if (raw.executionHost !== undefined && raw.executionHost !== 'local' && raw.executionHost !== 'unidentified')
    return undefined
  const historyControl = raw.historyControlKey
  if (historyControl !== undefined && (typeof historyControl !== 'string' || !/^[0-9a-f]{16}$/.test(historyControl)))
    return undefined
  const historySource = raw.historyContinuationSource
  if (historySource !== undefined && (typeof historySource !== 'string' || !/^[0-9a-f]{16}$/.test(historySource)))
    return undefined
  return {
    ...(raw.workspaceId !== undefined && { workspaceId: raw.workspaceId }),
    ...(raw.executionHost !== undefined && { executionHost: raw.executionHost }),
    ...(historySource !== undefined && { historyContinuationSource: historySource }),
    ...(historyControl !== undefined && { historyControlKey: historyControl }),
    time,
    provider,
    agentSessionId,
    profileId,
    canonicalCwd,
    launchFingerprint: launchFingerprint as unknown as AcpLaunchFingerprint,
    agent: agent as unknown as AcpBindingAgentInfo,
    protocolVersion,
    capabilityHash,
    configHash,
    generation,
    bindingEpoch,
    committedPromptOrdinal,
    historyBaseSeq,
    establishedAt,
    dshCommittedSeq,
  }
}

/**
 * 创建 sidecar 存储（库懒建：读路径不建库，首个 append/flush 需要落库时才创建
 * `<root>/sidecar.sqlite`）。
 * @param options - 见 {@link AcpSidecarOptions}。
 * @returns sidecar 存储面。
 */
export function createAcpSidecar(options: AcpSidecarOptions): AcpSidecar {
  return new SidecarStore(options)
}

/**
 * 生产接线：从 `dshHomePath` slot 选址（`<dshHome>/dsh-acp`）。slot 缺席 →
 * warn 并返回 `undefined`： sidecar 是 ACP 会话启动的强制前提——
 * provider runtime 拿到 undefined 即抛错，
 * ACP 会话拒绝启动（fail loud，不再「退化为纯窥测」）。widen-accessor 模式照抄
 * host composition 的 `getCtxSlot`（slot 的 Context 增强声明住在
 * app-boot，本包不依赖它编译）。
 */
export function installAcpSidecar(
  ctx: Context,
  uncommittedWithdrawals?: UncommittedWithdrawals,
): AcpSidecar | undefined {
  const holder = ctx as Context & { get(name: string, strict?: boolean): unknown }
  if (typeof holder.get !== 'function') {
    ctx.logger.warn('dsh-acp: Context has no get() slot accessor; sidecar storage unavailable')
    return undefined
  }
  const dshHomePath = holder.get('dshHomePath') as ((...segments: string[]) => string) | undefined
  if (dshHomePath === undefined) {
    ctx.logger.warn(
      'dsh-acp: dshHomePath slot is absent; sidecar storage unavailable — ACP sessions will refuse to start (fail-closed to preserve binding and audit integrity)',
    )
    return undefined
  }
  return createAcpSidecar({
    ...(uncommittedWithdrawals && { uncommittedWithdrawals }),
    // 数据目录命名空间同 ACP_SETTINGS_NS：不随 npm 包名改（改名会丢下既有 sidecar）。
    root: dshHomePath('dsh-acp'),
    warn: (message) => {
      ctx.logger.warn(message)
    },
  })
}
