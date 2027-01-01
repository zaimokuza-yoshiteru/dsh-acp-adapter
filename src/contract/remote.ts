/**
 * dshAcp Remote 边界的 wire contract：host 与 client 共享的收窄载荷
 * 类型词汇，typert strict codec 的生成输入。本层是零 import 叶子（分层守卫见
 * test/contracts/architecture.spec.ts）——刻意不从 ACP SDK 取类型：SDK v1 的
 * `AuthMethod`/`SessionConfigOption` 携带 `_meta?: Record<string, unknown> | null`，
 * `unknown` 被 strict boundary 拒绝（spike 实证：本机兼容性探针），
 * 且 client 本就只消费这里的字段；host 侧负责 SDK → contract 的显式映射（src/remote/service.ts），
 * 映射同时是数据最小化（auth 的 vars/env 等键名不过线）。
 *
 * 形状纪律：全部字段只含 string/number/boolean/字面量联合/null/readonly 数组与
 * `Record<string, string>` 标签——strict 生成已验证保真（readonly/union/literal/
 * null 联合/z.record）。改这里的形状必须重跑 `pnpm gen:typert` 并全绿门禁。
 * @module @zaimokuza/dsh-acp-adapter/contract/remote
 */

export type AcpAccountProvider = 'codex' | 'devin' | 'antigravity' | 'claude' | 'opencode'

export type { CatalogMatch } from './catalog-command.ts'
export type { AcpStorageView } from './storage.ts'
/** Write-only rename input. Its env contains newly entered assignments only. */
export type { AcpAgentConfig } from './agent-config.ts'
export type { AcpReviewHistoryEntry, AcpReviewHistoryResponse } from './review-history.ts'
export type { AcpCreatedAgentSession } from './created-agent-session.ts'
export type { AcpHandoffCommand, AcpHandoffTarget, AcpHandoffView } from './handoff.ts'

export type AcpAccountWindow = {
  readonly scope?: 'seat'
  readonly key: string
  /** Public metered quota name, when Codex reports a named or additional bucket. */
  readonly bucketName?: string | null
  readonly minutes: number | null
  /** Unix milliseconds. */
  readonly resetsAt: number | null
} & (
  | { readonly remainingPercent: number; readonly remainingCount?: never }
  | { readonly remainingPercent: null; readonly remainingCount: number }
)

export interface AcpAccountUsageView {
  /** Opaque ID for one manual read. A matching metadata check carries no account fields. */
  readonly manualCheckId?: string
  /** The previous verified snapshot survived a temporary transport failure. checkedAt is still the original time. */
  readonly stale?: true
  /** Unless stale is set, partial reads retain only fields reported by this query. */
  readonly status: 'ready' | 'partial' | 'available' | 'unavailable' | 'unsupported' | 'signin-required'
  readonly provider: AcpAccountProvider | null
  readonly reason?:
    | 'local-only'
    | 'cli-upgrade'
    | 'location'
    | 'ineligible'
    | 'api-key'
    | 'codex-api-key'
    | 'quota-failed'
    | 'quota-not-reported'
    | 'window-expired'
  readonly checkedAt: number | null
  readonly plan: string | null
  /** A decimal balance in provider units, or the explicit access reported in place of a balance. */
  readonly credits: string | { readonly kind: 'available' | 'unlimited' } | null
  readonly windows: readonly AcpAccountWindow[]
}

/** Stable ACP diagnostics preserved by the supported DSH typed Remote failure carrier. */
export interface AcpRemoteErrorDetails {
  readonly kind: string | null
  readonly correlationId: string | null
}

export type AcpNativeForkRejection =
  'unavailable' | 'invalid-seed' | 'source-conflict' | 'child-bound' | 'source-unavailable' | 'child-changed'

/** A native child remains intact after registration is refused. */
export interface AcpNativeForkErrorDetails {
  readonly sessionId: string
  readonly sourceSessionId: string
  readonly atSeq: number
  readonly reason: AcpNativeForkRejection
}

declare module '@deepseek-ai/dsh-typert-protocol' {
  interface RemoteErrorDetailsMap {
    'dsh-acp/handoff-budget': { readonly revision: number }
    'dsh-acp/config': AcpRemoteErrorDetails
    'dsh-acp/not-installed': AcpRemoteErrorDetails
    'dsh-acp/auth-required': AcpRemoteErrorDetails
    'dsh-acp/resource-exhausted': AcpRemoteErrorDetails
    'dsh-acp/protocol-incompatible': AcpRemoteErrorDetails
    'dsh-acp/timeout': AcpRemoteErrorDetails
    'dsh-acp/agent-crash': AcpRemoteErrorDetails
    'dsh-acp/user-rejected': AcpRemoteErrorDetails
    'dsh-acp/activity-binding-pending': AcpRemoteErrorDetails
    'dsh-acp/activity-owner-unavailable': AcpRemoteErrorDetails
    'dsh-acp/resume-conflict': AcpRemoteErrorDetails
    'dsh-acp/native-fork-rejected': AcpNativeForkErrorDetails
    'dsh-acp/native-fork-scope-unavailable': { readonly sessionId: string }
    'dsh-acp/model-switch-unavailable': { readonly reason: 'existing-session' }
  }
}

/** initialize 握手广告能力的展示事实（未握手/未广告归 null/false，绝不编造）。 */
export interface AcpCapabilityFacts {
  /** `session/load`（可按已绑定的 ID 加载会话，恢复也可使用 `session/resume`）。 */
  readonly loadSession: boolean
  /** `session/list`（仅记录 Agent 声明，恢复流程不列举会话）。 */
  readonly sessionList: boolean
  /** `session/close`（probe/会话清理的「释放资源」步）。 */
  readonly sessionClose: boolean
  /** `session/delete`（probe/会话清理的「移出 session/list」步）。 */
  readonly sessionDelete: boolean
  /** prompt 可携带图片。 */
  readonly promptImage: boolean
  /** prompt 可携带音频。 */
  readonly promptAudio: boolean
  /** prompt 可携带嵌入上下文（Resource 块）。 */
  readonly promptEmbeddedContext: boolean
  /** MCP over HTTP。 */
  readonly mcpHttp: boolean
  /** MCP over SSE。 */
  readonly mcpSse: boolean
}

/**
 * 端到端能力矩阵一行的三值状态词表（domain 真源与派生规则见
 * src/domain/policy/capability-matrix.ts `acpCapabilityMatrix`，本类型是它的
 * wire 字面量副本）。
 */
export type AcpCapabilityMatrixStatus = 'supported' | 'degraded' | 'unsupported'

/**
 * 端到端能力矩阵的一行（wire 副本）：每行同时记录三列事实——
 * advertised（Agent initialize 广告值；无握手数据归 null）、adapterPath
 * （adapter 实现路径的短事实词）、hostSeam（参与的宿主 seam 短事实词，无
 * 参与归 null）——外加派生的三值 status 与可选 note（host 侧事实陈述原文，
 * client 只做次级展示不过 locale）。
 */
export interface AcpCapabilityMatrixRow {
  readonly id: string
  readonly advertised: boolean | null
  readonly adapterPath: string
  readonly hostSeam: string | null
  readonly status: AcpCapabilityMatrixStatus
  readonly note?: string
}

/**
 * probe 会话清理事实（镜像 src/protocol/v1/types.ts
 * `AcpProbeCleanup`，message 收窄为 null 词表）。三态如实：done = 已清理；
 * not-advertised = agent 未广告该能力（probe session 可能残留在 agent 的
 * session/list——UI 须展示明确降级说明）；failed = 清理 RPC 失败/超时。
 */
export interface AcpProbeCleanupView {
  readonly close: 'done' | 'not-advertised' | 'failed'
  readonly delete: 'done' | 'not-advertised' | 'failed'
  readonly message: string | null
}

/**
 * 收窄的 ACP `AuthMethod`：每个变体都有的 id/name/description 三键；
 * `vars`/`args`/`env`/`type`/`_meta` 不过线（面板只按 id+name 列登录方法，
 * 凭证键名属数据最小化剔除项）。
 */
export interface AcpAuthMethod {
  readonly id: string
  readonly name: string
  readonly description?: string | null
}

/** 收窄的 ACP `SessionConfigSelectOption`（select 选项的一个扁平值）。 */
export interface AcpConfigSelectValue {
  readonly value: string
  readonly name: string
  readonly description?: string | null
}

/** 收窄的 ACP `SessionConfigSelectGroup`（值分组）。 */
export interface AcpConfigSelectGroup {
  readonly group: string
  readonly name: string
  readonly options: readonly AcpConfigSelectValue[]
}

/**
 * 收窄的 ACP `SessionConfigOption`（select/boolean 两变体判别联合，剔 `_meta`）。
 * 未知 type 由 host 映射丢弃——协议 SHOULD-ignore 语义下 client 解码器本就跳过，
 * UI 行为不变（agent 默认值在位）。
 */
export type AcpConfigOption =
  | {
      readonly type: 'select'
      readonly id: string
      readonly name: string
      readonly description?: string | null
      readonly category?: string | null
      readonly currentValue: string
      readonly options: readonly (AcpConfigSelectValue | AcpConfigSelectGroup)[]
    }
  | {
      readonly type: 'boolean'
      readonly id: string
      readonly name: string
      readonly description?: string | null
      readonly category?: string | null
      readonly currentValue: boolean
    }

/** probe 失败阶段（四层分层判据；镜像 src/protocol/v1/types.ts `AcpProbePhase`）。 */
export type AcpProbePhaseView = 'initialize' | 'session'

/** Labels and identifiers only. The editor never needs the original configuration payload. */
export interface AcpReasoningGroup {
  readonly models: readonly { readonly id: string; readonly name: string }[]
  readonly efforts: readonly { readonly id: string; readonly name: string }[]
}

/**
 * Probe failures carry a transport kind or a confirmed provider rejection
 * code. Older clients can fall back to the generic diagnostic for new strings.
 * **密钥边界** 只回显 command/args/loginHint，env 永不在响应里（钉版）。
 */
export interface AcpProviderHealth {
  /** Choices from this launch's last successful probe. Settings managers only. */
  readonly reasoningGroups?: readonly AcpReasoningGroup[]
  /** @deprecated Older Hosts may report a version-specific restriction. */
  readonly reviewVersionUnsupported?: true
  /** Verified launch configuration for an explicit review selection. Settings managers only. */
  readonly reviewIdentity?: string
  readonly reviewModels?: readonly { readonly id: string; readonly name: string }[]
  /** Available review models from a verified local peer. */
  readonly openCodeReviewModels?: readonly { readonly id: string; readonly name: string }[]
  readonly devinReviewModels?: readonly { readonly id: string; readonly name: string }[]
  readonly id: string
  readonly name: string
  readonly command: string
  readonly args: readonly string[]
  /** Panel login guidance；provider 配置未带时为 null。 */
  readonly loginHint: string | null
  /** `command -v` 等价物：PATH（或路径直给）上存在可执行文件。 */
  readonly executable: boolean
  /** `<command> --version` 首行（尽力而为）；超时/失败/跳过时为 null。 */
  readonly version: string | null
  /** 五态状态（派生规则见 src/domain/session/agent-state.ts）。 */
  readonly state: AcpAgentConfigState
  /** Same configuration is being probed. State and diagnostics describe the last completed check. */
  readonly checking?: true
  /** Configuration refusal is not a protocol probe or process failure. */
  readonly unavailableReason?: 'agent-retired'
  /**
   * 上次 probe 快照（llm-stub 缓存；首次目录构建前为 'never'）。成功分支携带
   * authMethods（收窄后）、agentInfo/capabilities（initialize 握手实际值）、
   * cleanup（清理事实）与 capabilityHash（握手能力的 sha256-16，
   * 缺失归 null——条目早于本特性时如实为空，不编造）；失败分支携带 phase
   * （probe 失败阶段；未标记归 null）。
   */
  readonly probe:
    | { readonly status: 'never'; readonly at: null }
    | {
        readonly status: 'ok'
        readonly at: number
        readonly modelCount: number
        readonly authMethods: readonly AcpAuthMethod[] | null
        readonly agentInfo: { readonly name: string; readonly version: string } | null
        readonly capabilities: AcpCapabilityFacts | null
        readonly cleanup: AcpProbeCleanupView | null
        readonly capabilityHash: string | null
        /**
         * readiness：initialize 协商的 ACP 协议版本（probe 缓存条目早于
         * 本特性/握手未给出时归 null，不编造）。
         */
        readonly protocolVersion: number | null
        /**
         * 兼容状态（agent-config.ts `acpVersionCompatibility` 直通，比对握手
         * agentInfo.version 与 registry 快照的上游版本）：无版本参考或握手无
         * 版本 → null；快照无该 agent 版本 → 'unknown'；握手版本等于参考 →
         * 'current'；不等 → 'different'（不阻断，仅如实展示）。
         */
        readonly versionCompatibility: 'current' | 'different' | 'unknown' | null
        /**
         * 端到端能力矩阵：host 侧由 capabilities（广告事实）
         * × adapter path 计算（src/domain/policy/
         * capability-matrix.ts）；capabilities 为 null 时矩阵照常下发（广告列
         * 全 null）。UI 只许展示本矩阵的交集结论，不再直译广告布尔。
         */
        readonly matrix: readonly AcpCapabilityMatrixRow[]
      }
    | {
        readonly status: 'error'
        readonly at: number
        readonly failureKind: string
        readonly personalOAuth?: boolean
        readonly message: string
        readonly phase: AcpProbePhaseView | null
      }
}

/** `health()` 的整包视图。 */
export interface AcpHealthView {
  readonly nativeReviewCatalogs?: readonly import('./review-source.ts').NativeReviewCatalog[]
  readonly providers: readonly AcpProviderHealth[]
  /** 活体 ACP 会话的连续性清单（未接线/无活体会话归 null 或空数组，如实区分）。 */
  readonly liveSessions: readonly AcpLiveSessionContinuity[] | null
  /** Present only when this Host runs a DSH version other than the one the adapter is built for. */
  readonly hostVersion?: AcpHostVersionMismatchView
  /** This Host cannot run an isolated review process on its execution backend. */
  readonly localReviewUnavailable?: true
}

export interface AcpHostVersionMismatchView {
  readonly required: string
  readonly running: string
}

/** Live registration ownership and candidate names for historical session lookup. */
export interface AcpOwnedRoutesView {
  /** Live routes registered by this plugin on the Host. */
  readonly providers: readonly string[]
  /** Live providers verified to support switching named models on the same main ACP session. */
  readonly switchableProviders?: readonly string[]
  /** Opaque registration lifetimes. An existing user choice cannot authorize a replacement Agent. */
  readonly generations?: Readonly<Record<string, string>>
  /** Live names reused after deletion. Check the session binding before continuing a prior conversation. */
  readonly reinstalledProviders?: readonly string[]
  /** Routes referenced by stored bindings. Only a session-specific record proves historical ownership. */
  readonly historicalProviders: readonly string[]
}

export interface AcpProjectedSubagentsView {
  readonly sessionIds: readonly string[]
}

/** ACP 审计视图的本地化无关摘要事实；客户端按当前语言生成文案。 */
export type AcpAuditSummaryCode =
  | 'binding.established'
  | 'permission.asked'
  | 'permission.ai-review-started'
  | 'permission.ai-review-result'
  | 'permission.pre-tool-denied'
  | 'permission.codebuddy-review'
  | 'permission.bridge'
  | 'permission.decided'
  | 'permission.ai-decided'
  | 'permission.decision-withdrawn'
  | 'permission.opencode-ai-decided'
  | 'permission.review-decided'
  | 'permission.card-decided'
  | 'reconciliation.required'
  | 'replay.matched'
  | 'replay.different'
  | 'replay.overflow'
  | 'replay.not-compared'
  | 'restore.reused'
  | 'restore.resumed'
  | 'restore.loaded'
  | 'restore.history'
  | 'replay.unavailable'
  | 'degradation.recorded'
  | 'filesystem.operation'
  | 'filesystem.read'
  | 'filesystem.write'
  | 'terminal.operation'
  | 'session-fork.completed'
  | 'agent.event'

/** ACP 审计视图的一条有界 sidecar 记录；UI 文案由客户端 locale 生成。 */
export interface AcpAuditTimelineEntry {
  readonly seq: number
  readonly time: number
  readonly kind: string
  readonly severity: 'info' | 'warning' | 'error'
  readonly category: 'recovery' | 'permission' | 'agent' | 'files'
  readonly summaryCode: AcpAuditSummaryCode
  readonly subject: string | null
  readonly status: string | null
  readonly detail: string | null
}

export type AcpDiagnosticView = 'issues' | 'operations' | 'technical'

export interface AcpAuditTimelineRequest {
  readonly afterSeq?: number
  readonly limit?: number
  readonly view?: AcpDiagnosticView
  /** Filtered views may scan from the newest durable record. Export and live readers default to ascending. */
  readonly newestFirst?: boolean
  /** Exclusive upper cursor for newest-first reads. */
  readonly beforeSeq?: number
  /** Start a bounded export at the latest records instead of the first stored record. */
  readonly recent?: boolean
  readonly captureSnapshot?: boolean
  readonly snapshotHead?: number
}

/** Cursor-paged ACP audit ledger. Cursor is the last scanned per-session seq, including filtered-out records. */
export interface AcpAuditTimelinePage {
  /** Present on the opening page of an explicitly requested recent export. */
  readonly omittedEarlier?: boolean
  readonly sessionId: string
  readonly entries: readonly AcpAuditTimelineEntry[]
  /** Fixed durable high-water mark used by every page in one export. */
  readonly snapshotHead: number | null
  /** Last physical sidecar sequence inspected. May advance over malformed rows. */
  readonly scannedThrough: number
  /** Physical rows examined by a snapshot scan; unavailable on ordinary live pages. */
  readonly scannedRecords: number | null
  /** Malformed stored rows skipped while advancing this page. */
  readonly unreadableRecords: number
  readonly nextCursor: number | null
  readonly hasMore: boolean
}

/** Host-projected ACP activity journal row. This is not a DSH tool call and
 * never authorizes execution; it is an observable Agent activity record. */
export type AcpActivityKindView =
  'tool' | 'plan' | 'terminal' | 'diff' | 'resource' | 'delegated' | 'review-decline' | 'review-decision' | 'other'
export type AcpActivityStatusView = 'running' | 'completed' | 'failed' | 'cancelled' | 'unfinished'
export interface AcpActivityView {
  /** Large detail is fetched on expansion, at this exact revision. */
  readonly detailDeferred?: boolean
  /** Small file metadata for a stable collapsed tool summary. No file contents. */
  readonly detailPaths?: readonly string[]
  readonly detailOperation?: 'write' | 'edit'
  /** Complete, normalized display fields. Independent from bounded raw diagnostics. */
  readonly display?: {
    /** One matching, audited DSH approval. Presentation only, never used to authorize a tool. */
    readonly mcpApproval?: 'declined' | 'dismissed' | 'interrupted' | 'invalid' | undefined
    /** Prompt-local ordinal. Never a provider thread id or an approval decision. */
    readonly codexReviewLimit?: { readonly group: number; readonly retryAt?: string | undefined } | undefined
    readonly hostFileTool?: 'write' | 'edit' | undefined
    readonly diffs?:
      readonly { readonly path: string; readonly oldText: string | null; readonly newText: string }[] | undefined
    readonly plan?:
      | readonly {
          readonly content: string
          readonly status: 'pending' | 'in_progress' | 'completed'
          readonly priority?: 'low' | 'medium' | 'high' | undefined
        }[]
      | undefined
    readonly planPath?: string | undefined
    readonly planMarkdown?: string | undefined
    readonly unavailable?: 'too-large' | 'invalid' | undefined
  }
  readonly contentIndex?: number
  readonly dshSessionId: string
  readonly ownerDshSessionId: string
  readonly promptAnchorMessageId: string
  readonly activityId: string
  readonly activitySeq: number
  readonly revisionSeq: number
  readonly time: number
  readonly kind: AcpActivityKindView
  readonly status: AcpActivityStatusView
  readonly presentation: string
  readonly rawDetail?: string
  readonly rawDetailRef?: string
}
export interface AcpActivityFilterView {
  readonly ownerDshSessionId?: string
  readonly promptAnchorMessageId?: string
}
export interface AcpActivitySnapshotView {
  readonly sessionId: string
  readonly activities: readonly AcpActivityView[]
  readonly head: number
}
export interface AcpActivityWindowRequest {
  readonly ownerDshSessionId: string
  readonly promptAnchorMessageId: string
  readonly afterActivitySeq?: number
  /** Last returned activity ID disambiguates equal first-seen sequences in legacy data. */
  readonly afterActivityId?: string
  readonly limit?: number
  readonly snapshotHead?: number
}
/** Current activity rows at a fixed watermark, ordered by first-seen sequence and ID. */
export interface AcpActivityWindowPageView {
  readonly sessionId: string
  readonly activities: readonly AcpActivityView[]
  readonly head: number
  readonly nextActivitySeq: number | null
}
/** Bound host work and response size when many conversation nodes mount together. */
export const ACP_ACTIVITY_WINDOW_BATCH_LIMIT = 16
export interface AcpActivityWindowsRequest {
  readonly ownerDshSessionId: string
  readonly promptAnchorMessageIds: readonly string[]
}
export interface AcpActivityWindowsView {
  readonly sessionId: string
  readonly head: number
  readonly windows: readonly {
    readonly promptAnchorMessageId: string
    readonly activities: readonly AcpActivityView[]
    readonly nextActivitySeq: number | null
  }[]
}

export interface AcpActivityPageView {
  /** Physically scanned but unreadable revisions in a support snapshot. */
  readonly unreadableRecords?: number
  /** Present on the opening page of an explicitly requested recent export. */
  readonly omittedEarlier?: boolean
  readonly sessionId: string
  readonly activities: readonly AcpActivityView[]
  readonly head: number
  readonly nextCursor: number | null
  readonly hasMore: boolean
}

/** Opening window and durable revisions emitted by the ACP activity stream. */
export type AcpActivityJournalFrame =
  | {
      readonly type: 'opened'
      readonly cursor: number
      readonly activities: readonly AcpActivityView[]
      readonly head: number
    }
  | {
      readonly type: 'entry'
      readonly activity: AcpActivityView
    }

/**
 * `boundSessions(agentId)` 的应答（删除确认提示，）：
 * 该 profile 当前被多少个既有 DSH 会话的 sidecar binding 引用——删除 profile
 * 后这些会话显示 backend-unavailable（不静默改用其他 profile），面板在确认
 * 文案中如实预告计数。纯读零副作用。
 */
export interface AcpBoundSessionsView {
  readonly agentId: string
  readonly count: number
}

/**
 * 会话连续性状态（wire 副本；domain 真源是 src/domain/session/agent.ts 的
 * `AcpSessionContinuityState`，host 侧直通映射）：'ok' = 已对齐；'blocked' =
 * reconciliation-required（cause 是 src/persistence/sidecar.ts
 * `AcpReconciliationCause` 词表的字面量成员，wire 面按 string 收窄；detail 是有界
 * 人类可读摘要）。ok 时 cause/detail 恒 null。
 */
export interface AcpSessionContinuity {
  readonly status: 'ok' | 'blocked'
  readonly cause: string | null
  readonly detail: string | null
}

/** `health()` 的一行活体会话连续性事实。 */
export interface AcpLiveSessionContinuity {
  readonly sessionId: string
  readonly continuity: AcpSessionContinuity
}

/**
 * `health()` 的请求：缺省/省略 = 只读缓存视图（面板打开不 spawn
 * probe）；`recheck: true` = 重新检查。`agentId` 在场时只检查并返回该
 * provider，缺席时检查并返回全部 provider。`agentId` 只允许与
 * `recheck: true` 同时使用。
 */
export interface AcpHealthRequest {
  readonly recheck?: boolean
  readonly agentId?: string
  /** Saving a launch config may already have triggered catalog discovery for the new configuration. */
  readonly afterSave?: true
}

/** A committed ACP binding proves session ownership even after its registration
 * disappears. A request header alone identifies the provider selected by DSH. */
export type AcpBackendState =
  | { readonly state: 'blank' }
  | { readonly state: 'draft'; readonly provider: string; readonly model?: string }
  | {
      readonly state: 'established'
      readonly provider: string
      readonly acpBinding?: true
      readonly replacedAgent?: true
    }

export type AcpRecoveryKind =
  | 'healthy'
  | 'reconnect-required'
  | 'outcome-unknown'
  | 'reconciliation-required'
  | 'session-lost'
  | 'local-history-damaged'
  | 'resumed-unverified'

/** Minimal recovery view used by the independent session recovery surface. */
export interface AcpRecoveryView {
  readonly dshSessionId: string
  readonly kind: AcpRecoveryKind
  /** Live operation observed when diagnostics were read. A pending policy check can have several answerers. */
  readonly waitStage?: 'agent' | 'tool' | 'reconnect' | 'permission'
  /** Volatile local settlement progress; omitted for stable recovery states. */
  readonly localStatus?: 'finishing-tools' | 'saving-results' | 'storage-error'
  readonly cause: string | null
  readonly detail: string | null
  readonly provider: string | null
  readonly acpSessionId: string | null
  readonly generation: number | null
  readonly interruptedTurnId: string | null
  /** Proven DSH message owning the current uncertain dispatch, if retained. */
  readonly interruptedMessageId?: string
  readonly lastAttemptAt: number | null
  readonly lastUserAction: string | null
  readonly updatedAt: number
}

/** Current recovery projection stream; reconnect opens with a fresh snapshot. */
export type AcpRecoveryFrame =
  | { readonly type: 'opened'; readonly snapshot: AcpRecoveryView }
  | { readonly type: 'changed'; readonly snapshot: AcpRecoveryView }

/** Explicit user decisions recorded by the recovery surface. */
/** Agent 明确提供的累计成本事实（wire 副本；amount/currency 原样透传，不换算不聚合）。 */
export interface AcpContextUsageCostView {
  readonly amount: number
  readonly currency: string
}

/** 最新已知 ACP 上下文占用的 wire 视图（used/size 为 agent 报告原值，percent 保留一位小数）。 */
export interface AcpContextUsageView {
  readonly used: number
  readonly size: number
  readonly percent: number
  /** agent 明确提供的累计成本；未提供为 null。 */
  readonly cost: AcpContextUsageCostView | null
}

/** Agent-owned session controls/context facts.  This is deliberately separate
 * from the stock model-selection surface and from DSH TokenUsage. */
export interface AcpAgentModeView {
  readonly id: string
  readonly name: string
  readonly description?: string | null
}

/** A whole-list announcement from this connected conversation's Agent. Never restored from disk or discovery. */
export interface AcpNativeCommandDirectory {
  readonly connectionId: string
  readonly commands: readonly { readonly name: string; readonly description: string; readonly inputHint?: string }[]
}

/** A composer requesting pre-binding discovery must name its selected route. */
export interface AcpSessionControlsTarget {
  readonly sessionId: string
  readonly provider: string
  /** First-turn writes must name the revision displayed in this composer. */
  readonly preselectionRevision?: number
}

/** Current eligibility and activity for this connection, independent of past audit events. */
type ReviewAvailability =
  | { readonly state: 'ready' | 'reviewing'; readonly model: string }
  | { readonly state: 'manual'; readonly reason: 'agent' | 'environment' | 'reconnect' | 'claude-opt-in' }
  /** @deprecated Earlier Hosts reported fixed-version restrictions here. */
  | { readonly state: 'manual'; readonly reason: 'version'; readonly version: string }
  | { readonly state: 'model-unavailable' }

export type AcpSessionApprovalReviewView = ReviewAvailability & {
  /** Session-local invalidation for committed review facts. Open views reread the durable ledger. */
  readonly historyRevision?: number
}

export interface AcpAgentSessionSnapshotView {
  readonly nativeCommands?: AcpNativeCommandDirectory
  readonly approvalReview?: AcpSessionApprovalReviewView
  /** Only a discovery hint. No write has been acknowledged by this conversation's Agent. */
  readonly preselection?: true
  readonly preselectionRevision?: number
  readonly preselected?: readonly AcpAgentSessionOptionWrite[]
  /** The persisted binding has settled at least one prompt on this Agent route. */
  readonly firstPromptCommitted?: true
  readonly sessionId: string
  readonly profileId: string
  readonly modeWritable?: boolean
  readonly pendingModeId?: string | null
  /** Present for an established main session that delegated its model to the Agent. */
  readonly managedModel?: {
    readonly optionId: string
    readonly confirmed: string | null
    readonly requested?: string
    readonly recovery?: 'unconfirmed' | 'possibly-delivered'
    readonly lastSuccessfulModel?: string
    readonly capacityRisks?: readonly {
      readonly model: string
      readonly lastUsed: number
      readonly targetSize: number
    }[]
  }
  readonly freshness: 'live' | 'stale'
  readonly editable: boolean
  readonly configOptions: readonly AcpConfigOption[] | null
  readonly modes: readonly AcpAgentModeView[] | null
  readonly currentModeId: string | null
  readonly contextUsage: AcpContextUsageView | null
  readonly note: string | null
}

/** Current controls, not a durable event log. Each connection opens with a fresh baseline. */
export type AcpAgentSessionFrame =
  | { readonly type: 'opened'; readonly snapshot: AcpAgentSessionSnapshotView | null }
  | { readonly type: 'changed'; readonly snapshot: AcpAgentSessionSnapshotView | null }

export type AcpAgentSessionOptionWrite =
  | { readonly kind: 'config'; readonly id: string; readonly value: string | boolean }
  | { readonly kind: 'mode'; readonly id: string }

/** ACP agent 配置的五态 wire 词表；消费层从此 client-safe contract 派生。 */
export const ACP_AGENT_CONFIG_STATES = [
  'saved-unverified',
  'ready',
  'auth-required',
  'unavailable',
  'incompatible',
] as const
export type AcpAgentConfigState = (typeof ACP_AGENT_CONFIG_STATES)[number]

/** A live ACP descendant whose exact runtime ownership was verified by the Host. */
export interface AcpApprovalChildView {
  readonly sessionId: string
  readonly parentSessionId: string
  readonly name: string
  readonly mode: 'continuable' | 'one-shot'
  /** Optional display identity for the one live binary ACP approval. Never authorizes an answer. */
  readonly pendingApproval?: { readonly requestId: string; readonly toolCallId: string }
  /** Direct-child to descendant path; never includes unrelated or inherited history. */
  readonly path: readonly { readonly sessionId: string; readonly name: string }[]
}

export type { DelegationInteraction } from './delegation.ts'
export interface AcpTeamInteractionView {
  readonly interaction: import('./delegation.ts').DelegationInteraction | null
  readonly defaultInteraction: import('./delegation.ts').DelegationInteraction
  readonly availableBeforeMembers: boolean
}

/** ACP team management facts; unknown model state is explicit, never inherited from the Lead. */
export interface AcpTeamMemberView {
  readonly profileId: string | null
  readonly sessionId: string
  readonly name: string
  readonly status: 'running' | 'inactive'
  readonly model: string | null
  readonly pendingModel?: string | null
  readonly modelWritable?: boolean
  readonly modelUnavailableReason?: 'model-switch' | null
  readonly description: string | null
}

/** Model choices belong to one member's existing ACP profile. */
export interface AcpTeamMemberModelsView {
  readonly currentModel: string | null
  readonly pendingModel: string | null
  readonly models: readonly { readonly id: string; readonly name: string }[]
  readonly writable: boolean
  /** Only restoring currentModel is supported after this member has started. */
  readonly unavailableReason?: 'model-switch'
}
