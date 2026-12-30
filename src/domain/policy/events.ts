/**
 * ACP 审批与运行边界的 sidecar 审计载荷。
 * `asked`/`decided` 配对记录 ACP agent 的选项列表（经过有界脱敏）与最终决定。
 *
 * 另有 `degradation`（{@link AcpDegradationAuditData}）：tool result 内容降级
 * （非文本项按占位/摘要落盘或截断）的事实记录，每次降级一条。
 *
 * 当前事件 contract 支持 `ignorable` 扩展事件，但审计仍不是对话事件：把权限/文件诊断
 * 混入 session log 会改变事件序列、历史导出和前端投影，却没有用户可见收益。
 * 因此本模块只产出纯 payload，由 ./permissions.ts（kind `permission`）包成
 * sidecar entry 经 `AcpSidecar.append` 落盘；不会向 session log 写自定义事件。
 *
 * 两阶段保留可追溯审计：插件 ACP UI 的 `selectedOptionKind`/`decisionVia` 记录
 * 原始选项语义；旧 DSH 双按钮 fallback 无法精确对应时仍只选择 once-kind，
 * 绝不把一次选择升格为 always 类 optionId。`asked` 里的 optionId 保持精确，
 * 其余外部字段按持久化边界有界化。
 *
 * @module @zaimokuza/dsh-acp-adapter/domain/policy/events
 */

import {
  readReviewOperationDetail,
  safeReviewExplanation,
  type AcpReviewOperationDetail,
} from '../../contract/review-operation-detail.ts'
import { reviewSources, type ReviewDecisionVia, type ReviewSource } from '../../contract/review-source.ts'
import type { AcpReviewHistoryEntry } from '../../contract/review-history.ts'
import { createHash } from 'node:crypto'
import type { ApprovalReviewDecision, ApprovalReviewFailureCode } from '../../contract/approval-review.ts'
import type { AcpPermissionCheck } from './permission-check.ts'
import {
  createSensitiveFieldMatcher,
  isPublicTokenArgument,
  redactSecretText as redactCommonSecretText,
} from '../observability/redaction.ts'
import type { PermissionOption, ToolCallLocation, ToolCallUpdate } from '@agentclientprotocol/sdk'

/** 审批审计 entry 在 sidecar 里的 `kind`（src/persistence/sidecar.ts entry 联合的判别值之一）。 */
export const ACP_PERMISSION_AUDIT_KIND = 'permission' as const
export const reviewDecisionVias = reviewSources.map((source) => `${source}-ai` as const)
export function isReviewDecision(via: unknown): via is ReviewDecisionVia {
  return reviewDecisionVias.some((value) => value === via)
}

/**
 * tool result 内容降级审计 entry 的 sidecar `kind`：终端态 tool_call_update
 * 的 ACP 内容项无法原样呈现（diff/terminal/image/resource/未知类型按占位/摘要落盘，
 * 或超界截断）时记**一条**（不按 item 拆条）；非文本消息 chunk 占位落盘同样记一条。
 * 生产者是 host/composition/profile-adapter.ts 的 provider bridge（degradation 回调），
 * 接线在 src/domain/session/agent.ts（经 recordAudit seam 落 sidecar）。
 */
export type AcpSessionForkOutcome = 'inherited' | 'blank'
export type AcpSessionForkReason =
  | 'inherited'
  | 'agent-does-not-advertise-fork'
  | 'agent-does-not-advertise-historical-fork'
  | 'parent-not-idle'
  | 'parent-recovery-required'
  | 'parent-binding-unavailable'
  | 'parent-binding-mismatch'
  | 'seed-not-latest-semantic-boundary'
  | 'candidate-not-available'
  | 'access-denied'
  | 'auth-required'
  | 'child-unverified'

export interface AcpSessionForkAuditData {
  readonly outcome: AcpSessionForkOutcome
  readonly reason: AcpSessionForkReason
  readonly parentSessionId?: string
  readonly parentAgentSessionId?: string
  readonly agentSessionId?: string
}

/** Allowlisted launch evidence. Sizes describe the original ACP request, not expanded shell argv. */
export interface AcpTerminalFailureFacts {
  readonly phase: 'spawn' | 'completion'
  readonly attempt: 'direct' | 'shell-fallback'
  readonly code:
    'ENOENT' | 'EACCES' | 'ENOEXEC' | 'ENAMETOOLONG' | 'E2BIG' | 'ENOMEM' | 'EMFILE' | 'ENFILE' | 'EINVAL' | 'other'
  readonly syscall: 'spawn' | 'execve' | 'other'
  readonly platform: 'win32' | 'darwin' | 'linux' | 'other'
  readonly commandBytes: number
  readonly commandMaxPathComponentBytes: number
  readonly argCount: number
  readonly argBytes: number
  readonly maxArgBytes: number
}

/** Durable terminal lifecycle summary; command environment values are never included. */
export interface AcpTerminalAuditData {
  readonly operation: 'create' | 'output-summary' | 'exit' | 'kill' | 'release'
  readonly terminalId: string
  readonly dshSessionId: string
  readonly profileId: string
  readonly acpSessionId: string
  readonly command: string
  readonly argCount: number
  readonly cwd: string
  readonly outputBytes: number
  readonly truncated: boolean
  readonly outcome: 'started' | 'running' | 'exited' | 'killed' | 'released' | 'timeout' | 'error'
  readonly exitCode?: number | null
  readonly signal?: string | null
  /** Recorded cancellation intent; a requested stop is not a command failure. */
  readonly terminationRequested?: boolean
  readonly failure?: AcpTerminalFailureFacts
}

/**
 * 降级条目 payload 的类型真源在生产方 provider bridge（架构白名单：
 * protocol 层不得 import domain，domainPolicy → protocol 是许可方向，故此处
 * re-export 保持 sidecar 审计载荷在 events.ts 的可见性）。词表手工对齐说明见
 * 定义处注释。
 */
export type AcpDegradationCode = 'unsupported-tool-content' | 'unsupported-chunk-content' | 'activity-head-unavailable'
export interface AcpDegradationItem {
  readonly type: string
  readonly reason: string
  readonly originalSize?: number
}
export interface AcpDegradationAuditData {
  readonly code: AcpDegradationCode
  readonly toolCallId?: string
  readonly items: readonly AcpDegradationItem[]
  readonly keptPreviewChars: number
  readonly truncated: boolean
}

/** Legacy approval outcome retained only to decode older permission audit rows. */
export type AcpApprovalOutcome = 'allowed-once' | 'rejected' | 'cancelled' | 'unavailable'

const RAW_INPUT_SUMMARY_VERSION = 5

/**
 * The tool-call snapshot persisted in the `asked` phase: id/title/kind/
 * locations + rawInput 的**有界脱敏摘要与哈希**（修订—— 曾把 rawInput
 * 原文随快照落盘，理由是 sidecar 为唯一审计通道、快照须自洽；但 rawInput 可能
 * 携带 secret 值（命令行里的 token、配置内容），审计真源不等于可以原文落盘。
 * 此后改为 `rawInputSummary`（字段级脱敏 + 有界单行）+ `rawInputHash`
 * （canonical JSON 的 sha256-16，完整性证据、不可逆）——审计可核对「当时问的
 * 是什么」且不留秘密字节）。status/content/rawOutput 不入快照：它们描述执行
 * 进展/结果，而 asked 记的是「要不要执行」的问题本身（提问时 status 恒 pending）。
 */
export interface AcpPermissionToolCallSnapshot {
  readonly toolCallId: string
  readonly title?: string
  readonly kind?: string
  readonly locations?: readonly ToolCallLocation[]
  /** rawInput 的字段级脱敏、有界单行摘要（{@link summarizeRawInputForAudit}；agent 未发 rawInput 时缺席）。 */
  readonly rawInputSummary?: string
  /** Earlier summaries could retain credential header values and need filtering when read. */
  readonly rawInputSummaryVersion?: typeof RAW_INPUT_SUMMARY_VERSION
  /** rawInput canonical JSON 的 sha256 前 16 hex（agent 未发 rawInput 时缺席）。 */
  readonly rawInputHash?: string
}

/** rawInput 审计摘要的截断上限（单行可读性；与审批 reason 摘要同口径）。 */
const RAW_INPUT_AUDIT_SUMMARY_MAX_CHARS = 300

/** Bounds for ACP permission audit fields supplied by an external Agent. */
const ACP_PERMISSION_AUDIT_OPTIONS_MAX = 32
const ACP_PERMISSION_AUDIT_FIELD_MAX_CHARS = 512

/** 脱敏遍历界限：嵌套深度 / 数组条数 / 单字符串长度（防巨型 rawInput 放大审计体积）。 */
const REDACT_DEPTH_MAX = 6
const REDACT_ARRAY_MAX = 32
const REDACT_STRING_MAX = 200

// The common redactor already delimited the shell word. Keep subsequent
// commands in the approval evidence when normalizing options for audit.
const SHELL_SECRET_VALUE = String.raw`(?:<redacted>(?=&&|[;|])|"[^"]*"|'[^']*'|[^\s'"]+)`
const SECRET_JSON_PROPERTY_PATTERN = new RegExp(
  `((?:["']?)(?:token|secret|password|passwd|api[-_]?key|authorization|credential|private[-_]?key)(?:["']?)\\s*[:=]\\s*)(?:"[^"]*"|'[^']*'|[^,\\s}\\]]+(?=\\s*[,}\\]]))`,
  'gi',
)
const SECRET_ENV_ASSIGNMENT_PATTERN = new RegExp(
  `(\\b(?:[A-Za-z][A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|authorization|credential|private[-_]?key)[A-Za-z0-9_-]*|token|secret|password|passwd|api[-_]?key|authorization|credential|private[-_]?key)\\b)\\s*=\\s*${SHELL_SECRET_VALUE}`,
  'gi',
)
const SECRET_OPTION_PATTERN = new RegExp(
  `(--?[A-Za-z0-9_-]*(?:token|secret|password|passwd|api[-_]?key|authorization|credential|private[-_]?key)[A-Za-z0-9_-]*)(?:\\s*=\\s*|\\s+)${SHELL_SECRET_VALUE}`,
  'gi',
)
const SECRET_HEADER_PATTERN = new RegExp(
  `(\\b(?:authorization|proxy-authorization|x-api-key|api-key)\\b\\s*:\\s*(?:bearer\\s+)?)(?:"[^"]*"|'[^']*'|[^\\s'"]+)`,
  'gi',
)

/**
 * 跨审计摘要与审批展示共用的 secret-text 脱敏规则。
 *
 * 对象字段由 {@link redactForAudit} 按 key 脱敏；但 command/header/env 等
 * 字符串内部仍可能携带 secret，因此这里也处理常见的文本形态。调用方
 * 必须在 raw input canonical hash 之外使用本函数，不能用脱敏值替代完整性哈希。
 */
export function redactSecretText(value: string): string {
  return redactCommonSecretText(value)
    .replace(SECRET_HEADER_PATTERN, '$1<redacted>')
    .replace(SECRET_JSON_PROPERTY_PATTERN, (match, prefix: string) => {
      const first = match[prefix.length]
      const quote = first === '"' || first === "'" ? first : ''
      return `${prefix}${quote}<redacted>${quote}`
    })
    .replace(SECRET_ENV_ASSIGNMENT_PATTERN, maskAuditArgument)
    .replace(SECRET_OPTION_PATTERN, maskAuditArgument)
}

function maskAuditArgument(match: string, key: string): string {
  return isPublicTokenArgument(match) ? match : `${key}=<redacted>`
}

function isPlainObjectValue(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 递归脱敏：secret 词表命中的键值换 `<redacted>`；深度/数组/字符串各有界。 */
function redactForAudit(value: unknown, depth: number, sensitive = createSensitiveFieldMatcher()): unknown {
  if (depth > REDACT_DEPTH_MAX) return '…'
  if (typeof value === 'string') {
    const redacted = redactSecretText(value)
    return redacted.length > REDACT_STRING_MAX ? `${redacted.slice(0, REDACT_STRING_MAX)}…` : redacted
  }
  if (Array.isArray(value)) {
    const items: unknown[] = value
      .slice(0, REDACT_ARRAY_MAX)
      .map((item, index) =>
        sensitive(String(index), item, value) ? '<redacted>' : redactForAudit(item, depth + 1, sensitive),
      )
    if (value.length > REDACT_ARRAY_MAX) items.push(`… +${String(value.length - REDACT_ARRAY_MAX)} items`)
    return items
  }
  if (isPlainObjectValue(value)) {
    const out: Record<string, unknown> = Object.create(null)
    for (const key of Object.keys(value)) {
      if (redactSecretText(key) !== key) continue
      out[key] = sensitive(key, value[key], value) ? '<redacted>' : redactForAudit(value[key], depth + 1, sensitive)
    }
    return out
  }
  return value
}

function boundedAuditText(value: string, max = ACP_PERMISSION_AUDIT_FIELD_MAX_CHARS): string {
  const sanitized = redactSecretText(value).replace(/[\u0000-\u001f\u007f]/g, ' ')
  return sanitized.length <= max ? sanitized : `${sanitized.slice(0, max - 1)}…`
}

/** canonical JSON（对象键排序递归）：哈希与摘要的稳定输入（与生产者键序无关）。 */
function canonicalJson(value: unknown, omitUndefinedFields = false): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item, omitUndefinedFields)).join(',')}]`
  if (isPlainObjectValue(value)) {
    const keys = Object.keys(value)
    const body = (omitUndefinedFields ? keys.filter((key) => value[key] !== undefined) : keys)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key], omitUndefinedFields)}`)
      .join(',')
    return `{${body}}`
  }
  return JSON.stringify(value) ?? 'null'
}

/**
 * rawInput 的审计落盘形态：`hash` 是**原文** canonical JSON 的
 * sha256-16（完整性证据，不可逆、不含秘密字节）；`summary` 是**脱敏后**的
 * canonical 单行，超界截断并标注原始长度。summary 不含任何 secret 键的值。
 */
function rawInputAuditSummary(rawInput: unknown): string {
  const redacted = canonicalJson(redactForAudit(rawInput, 0))
  return redacted.length > RAW_INPUT_AUDIT_SUMMARY_MAX_CHARS
    ? `${redacted.slice(0, RAW_INPUT_AUDIT_SUMMARY_MAX_CHARS)}…(+${String(redacted.length - RAW_INPUT_AUDIT_SUMMARY_MAX_CHARS)} chars)`
    : redacted
}

export function summarizeRawInputForAudit(rawInput: unknown): { summary: string; hash: string } {
  const hash = createHash('sha256').update(canonicalJson(rawInput)).digest('hex').slice(0, 16)
  return { summary: rawInputAuditSummary(rawInput), hash }
}

/** Redact a display field without altering a stored row's request, tool or option identity. */
function redactStoredField(value: unknown, key: string): unknown {
  if (!isPlainObjectValue(value) || typeof value[key] !== 'string') return value
  return { ...value, [key]: redactSecretText(value[key]) }
}

// Preserve correlators needed by the audit ledger. Unknown provider payloads and nested
// values are never part of an independent review fact, including when reading an old database.
const reviewFactStrings = [
  'phase',
  'requestId',
  'attemptId',
  'agentSessionId',
  'toolCallId',
  'actorAgent',
  'actorProfileId',
  'actorIdentity',
  'reviewAgent',
  'reviewProfileId',
  'reviewIdentity',
  'model',
  'policyVersion',
  'highRiskAction',
  'operation',
  'operationHash',
  'status',
  'effect',
  'taskScope',
  'failureCode',
] as const

/** Old snapshots may contain a full input, a clipped JSON prefix or credentials in a display label. */
export function redactLegacyPermissionInput(payload: Record<string, unknown>): Record<string, unknown> {
  if (payload.phase === 'ai-review-started' || payload.phase === 'ai-review-result') {
    const facts: Record<string, unknown> = {}
    for (const key of reviewFactStrings) if (typeof payload[key] === 'string') facts[key] = payload[key]
    for (const key of ['operationHashVersion', 'durationMs'])
      if (typeof payload[key] === 'number' && Number.isSafeInteger(payload[key]) && payload[key] >= 0)
        facts[key] = payload[key]
    const detail = readReviewOperationDetail(payload.detail)
    const reason = safeReviewExplanation(payload.reason)
    const alternative = safeReviewExplanation(payload.alternative)
    return { ...facts, ...(detail && { detail }), ...(reason && { reason }), ...(alternative && { alternative }) }
  }
  if (payload.phase !== 'asked' || !isPlainObjectValue(payload.toolCall)) return payload
  const { rawInput, rawInputSummary, rawInputSummaryVersion, ...snapshot } = payload.toolCall
  if (rawInput === undefined && rawInputSummaryVersion === RAW_INPUT_SUMMARY_VERSION) return payload

  let summary: string | undefined
  if (rawInput !== undefined) summary = rawInputAuditSummary(rawInput)
  else if (typeof rawInputSummary === 'string') {
    try {
      summary = rawInputAuditSummary(JSON.parse(rawInputSummary))
    } catch {
      // A truncated or unreadable legacy summary cannot be safely redacted field by field.
    }
  }
  return {
    ...payload,
    toolCall: {
      ...snapshot,
      ...(typeof snapshot.title === 'string' && { title: redactSecretText(snapshot.title) }),
      ...(Array.isArray(snapshot.locations) && {
        locations: snapshot.locations.map((location) => redactStoredField(location, 'path')),
      }),
      ...(summary === undefined ? {} : { rawInputSummary: summary }),
    },
    ...(Array.isArray(payload.options) && {
      options: payload.options.map((option) => redactStoredField(option, 'name')),
    }),
  }
}

/** The operation fields shared by the review prompt and its audit fingerprint. */
export function permissionOperationEvidence(call: ToolCallUpdate) {
  return {
    name: call.name,
    title: call.title,
    kind: call.kind,
    rawInput: call.rawInput,
    locations: call.locations,
    content: call.content?.map((item) => {
      if (item.type === 'diff')
        return { type: 'diff' as const, path: item.path, oldText: item.oldText, newText: item.newText }
      if (item.type === 'content' && item.content.type === 'text')
        return { type: 'text' as const, text: item.content.text }
      // A reviewer cannot inspect unexpanded streams or non-text resources.
      return { type: 'unavailable' as const }
    }),
    permissionRule: call._meta?.['cognition.ai/permissionRule'],
  }
}

export function permissionOperationHash(call: ToolCallUpdate): string {
  return createHash('sha256')
    .update(canonicalJson(permissionOperationEvidence(call), true))
    .digest('hex')
}

/** `asked` phase payload: the question exactly as the agent posed it. */
export interface AcpPermissionAskedAuditData {
  readonly phase: 'asked'
  /** Pairs this record with its `decided` counterpart. */
  readonly requestId: string
  /** ACP-side session id the request arrived on (diagnostics). */
  readonly agentSessionId: string
  readonly toolCall: AcpPermissionToolCallSnapshot
  /** The agent's option list, bounded and redacted for durable audit. */
  readonly options: readonly PermissionOption[]
  /** Number of options in the original ACP request (before audit bounding). Optional for pre-count sidecar rows. */
  readonly optionCount?: number
  /** Number of original options omitted from this bounded audit payload. Optional for pre-count sidecar rows. */
  readonly omittedOptionCount?: number
  /** Number of locations in the original ACP tool-call (before audit bounding). Optional for pre-count sidecar rows. */
  readonly locationCount?: number
  /** Number of original locations omitted from this bounded audit payload. Optional for pre-count sidecar rows. */
  readonly omittedLocationCount?: number
}

/** `decided` phase payload: what the bridge answered, and why. */
export interface AcpPermissionPresentation {
  /** Native root that presented the external child permission. It receives no grant. */
  readonly rootSessionId: string
  /** Exact managed child path, excluding the root and ending at the decision owner. */
  readonly path: readonly string[]
}

/** `decided` phase payload: what the bridge answered, and why. */
export interface AcpPermissionDecidedAuditData {
  readonly phase: 'decided'
  /**
   * Pairs this record with its `asked` counterpart. 此后为
   * `dsh-acp-permission-<randomUUID >`——跨进程/跨重启全局唯一，不再是模块级
   * 计数器（旧计数器在 DSH 重启后重复，sidecar 去重会丢掉新 decided）。
   */
  readonly requestId: string
  /**
   * ACP-side session id the request arrived on（decided 也落——去重键
   * 的 ACP 会话分量；DSH 会话分量即 sidecar 文件键）。
   */
  readonly agentSessionId: string
  /** 被决定的 tool call id（去重键的 tool call 分量）。 */
  readonly toolCallId: string
  /** The outcome returned to the ACP agent. */
  readonly outcome: 'selected' | 'cancelled'
  /** The selected option id (present iff `outcome === 'selected'`). */
  readonly optionId?: string
  /** Legacy field written by releases that consulted the DSH approval service. */
  readonly approvalOutcome?: AcpApprovalOutcome
  /** Exact option kind selected, without collapsing allow_once/allow_always. */
  readonly selectedOptionKind?: PermissionOption['kind']
  /** Which answerer produced the decision; the first two values are legacy. */
  readonly decisionVia?:
    | 'acp-ui'
    | 'native-fallback'
    | 'native-question'
    | 'native-approval'
    | 'external-policy'
    | 'unattended-delegation'
    | ReviewDecisionVia
  readonly presentation?: AcpPermissionPresentation
  /**
   * Current vocabulary includes `cancelled`, `question-service-unavailable`,
   * `agent-unavailable`, `custom-option-unsupported`, `invalid-option-id` and
   * `question-error`, `delegated-question-unavailable`, `policy-cancelled`,
   * `policy-failed`, `policy-deny-unrepresentable`. Older causes remain valid when reading legacy rows.
   */
  readonly note?: string
}

/** The permission audit payload union (discriminant: `phase`). */
export type AcpPermissionAuditData =
  | AcpPermissionAskedAuditData
  | AcpPermissionDecidedAuditData
  | {
      readonly phase: 'decision-withdrawn'
      readonly requestId: string
      readonly agentSessionId: string
      readonly toolCallId: string
      readonly outcome: 'cancelled'
    }
  | AcpPermissionCheckAuditData
  | AcpPreToolDenialAuditData
  | {
      readonly phase: 'elicitation-policy'
      readonly requestId: string
      readonly agentSessionId: string
      readonly toolCallId: string
      readonly toolName: string
      /** The policy answer before the final prompt/lease delivery check. */
      readonly decision: import('../../contract/permission-policy.ts').AcpExternalPolicyOutcome
    }
  | AcpCodeBuddyReviewAuditData
  | AcpAiReviewAuditData

/** Agent-reported security outcomes. These observations never answer a permission request. */
export type AcpCodeBuddyReviewAuditData = {
  readonly phase: 'codebuddy-review'
  readonly agentSessionId: string
  readonly toolCallId: string
  readonly toolName?: string
  readonly decidedBy: 'ai'
} & (
  | { readonly scope: 'sandbox' | 'tool_call' | 'tool_result'; readonly decision: 'deny' }
  | { readonly scope: 'sensitive'; readonly decision: 'allow' }
)

export type AiReviewOutcome =
  | {
      readonly status: ApprovalReviewDecision['risk']
      readonly reason: string
      readonly effect?: ApprovalReviewDecision['effect']
      /** Absent from older rows. Credential-shaped field names are redacted in audit exports. */
      readonly taskScope?: ApprovalReviewDecision['authorization']
      readonly alternative?: string
    }
  | { readonly status: 'cancelled' }
  | { readonly status: 'timeout' }
  | { readonly status: 'error'; readonly failureCode?: ApprovalReviewFailureCode }

/** The independent review uses the original wire operation, even if the approval UI changes its presentation. */
export type AcpAiReviewAuditData = {
  readonly requestId: string
  readonly attemptId: string
  /** Older review records were produced exclusively by Devin. */
  readonly reviewAgent?: ReviewSource
  /** Present from the first release supporting cross-profile review. */
  readonly actorAgent?: import('../../contract/agent-peer.ts').ReviewAgent
  readonly actorProfileId?: string
  readonly actorIdentity?: string
  readonly reviewProfileId?: string
  readonly reviewIdentity?: string
  readonly agentSessionId: string
  readonly toolCallId: string
  readonly model: string
  readonly policyVersion: string
  readonly highRiskAction?: 'ask' | 'deny'
  readonly operation?: NonNullable<AcpReviewHistoryEntry['operation']>
  readonly detail?: AcpReviewOperationDetail
  /** Digest of the reviewed operation, including file deltas received without rawInput. */
  readonly operationHash: string
  /** Absent in the original fingerprint, which included diffs but omitted tool content text. */
  readonly operationHashVersion?: 2
} & (
  | { readonly phase: 'ai-review-started' }
  | ({ readonly phase: 'ai-review-result'; readonly durationMs: number } & AiReviewOutcome)
)

export interface AcpPreToolDenialAuditData {
  readonly phase: 'pre-tool'
  readonly source: 'agy-pre-tool-use'
  readonly agentSessionId: string
  readonly toolCallId: string
  readonly outcome: 'deny-once'
  readonly toolName: 'run_command'
  readonly reason: string
}

/** There is no permission request or option ID at Google's pre-execution boundary. */
export function createPreToolDenialAudit(
  agentSessionId: string,
  toolCallId: string,
  reason: string,
): AcpPreToolDenialAuditData {
  return {
    phase: 'pre-tool',
    source: 'agy-pre-tool-use',
    outcome: 'deny-once',
    toolName: 'run_command',
    agentSessionId: boundedAuditText(agentSessionId),
    toolCallId: boundedAuditText(toolCallId),
    reason: boundedAuditText(reason).trim(),
  }
}

export interface AcpPermissionCheckAuditData extends Omit<AcpPermissionCheck, 'reason'> {
  /** Earlier plugin versions also recorded bridge policy outcomes. */
  readonly reason:
    | AcpPermissionCheck['reason']
    | 'auto-approved'
    | 'policy-unavailable'
    | 'not-coordination'
    | 'allow-once-unavailable'
  readonly phase: 'bridge'
  readonly agentSessionId: string
  readonly toolCallId: string
}

/** Copy only diagnostic facts; the inspected response can contain a capability option ID. */
export function createPermissionCheckAudit(
  check: AcpPermissionCheck,
  agentSessionId: string,
  toolCallId: string,
): AcpPermissionCheckAuditData {
  return {
    phase: 'bridge',
    reason: check.reason,
    agentSessionId: boundedAuditText(agentSessionId),
    toolCallId: boundedAuditText(toolCallId),
    ...(check.toolName === undefined ? {} : { toolName: boundedAuditText(check.toolName) }),
    ...(check.identitySource === undefined ? {} : { identitySource: check.identitySource }),
    ...(check.structuredIdentityPresent === undefined
      ? {}
      : { structuredIdentityPresent: check.structuredIdentityPresent }),
    ...(check.titleMatchesCurrentTool === undefined ? {} : { titleMatchesCurrentTool: check.titleMatchesCurrentTool }),
  }
}

/** Inputs for {@link createPermissionAskedAudit}. */
export interface PermissionAskedAuditInit {
  readonly requestId: string
  readonly agentSessionId: string
  /** The ACP permission request's tool call; snapshotted down to id/title/kind/locations/rawInput. */
  readonly toolCall: ToolCallUpdate
  /** The agent's option list; durable fields are bounded/redacted below. */
  readonly options: readonly PermissionOption[]
}

/** Inputs for {@link createPermissionDecidedAudit}. Optional fields stay ABSENT (not undefined). */
export interface PermissionDecidedAuditInit {
  readonly requestId: string
  /** ACP-side session id（decided 去重键分量，必填）。 */
  readonly agentSessionId: string
  /** 被决定的 tool call id（decided 去重键分量，必填）。 */
  readonly toolCallId: string
  readonly outcome: 'selected' | 'cancelled'
  readonly optionId?: string
  readonly approvalOutcome?: AcpApprovalOutcome
  readonly selectedOptionKind?: PermissionOption['kind']
  readonly decisionVia?: AcpPermissionDecidedAuditData['decisionVia']
  readonly presentation?: AcpPermissionPresentation
  readonly note?: string
}

/**
 * Build the `asked` audit payload: a bounded, redacted record of the question
 * as the agent posed it. The option id remains exact because it is the ACP
 * response identity used to answer the request; labels and collection size
 * are bounded for durable storage.
 * @param init - the ACP permission request's identity and option list.
 * @returns the sidecar-ready `asked` payload.
 */
export function createPermissionAskedAudit(init: PermissionAskedAuditInit): AcpPermissionAskedAuditData {
  const { toolCall } = init
  const rawInput = toolCall.rawInput == null ? undefined : summarizeRawInputForAudit(toolCall.rawInput)
  const optionCount = init.options.length
  const locationCount = toolCall.locations?.length ?? 0
  return {
    phase: 'asked',
    requestId: init.requestId,
    agentSessionId: init.agentSessionId,
    toolCall: {
      toolCallId: boundedAuditText(toolCall.toolCallId),
      ...(toolCall.title == null ? {} : { title: boundedAuditText(toolCall.title, 200) }),
      ...(toolCall.kind == null ? {} : { kind: boundedAuditText(toolCall.kind, 64) }),
      ...(toolCall.locations == null
        ? {}
        : {
            locations: toolCall.locations.slice(0, 4).map((location) => ({
              path: boundedAuditText(location.path),
              ...(location.line == null ? {} : { line: location.line }),
            })),
          }),
      ...(rawInput === undefined
        ? {}
        : {
            rawInputSummary: rawInput.summary,
            rawInputSummaryVersion: RAW_INPUT_SUMMARY_VERSION,
            rawInputHash: rawInput.hash,
          }),
    },
    options: init.options.slice(0, ACP_PERMISSION_AUDIT_OPTIONS_MAX).map((option) => ({
      ...option,
      optionId: option.optionId,
      name: boundedAuditText(option.name, 200),
    })),
    optionCount,
    omittedOptionCount: Math.max(0, optionCount - ACP_PERMISSION_AUDIT_OPTIONS_MAX),
    locationCount,
    omittedLocationCount: Math.max(0, locationCount - 4),
  }
}

/**
 * Build the `decided` audit payload: the answer returned to the agent plus the
 * facts needed to audit why (approval outcome / fail-closed note).
 * @param init - the answered decision.
 * @returns the sidecar-ready `decided` payload.
 */
export function createPermissionDecidedAudit(init: PermissionDecidedAuditInit): AcpPermissionDecidedAuditData {
  return {
    phase: 'decided',
    requestId: init.requestId,
    agentSessionId: init.agentSessionId,
    toolCallId: init.toolCallId,
    outcome: init.outcome,
    ...(init.optionId === undefined ? {} : { optionId: init.optionId }),
    ...(init.approvalOutcome === undefined ? {} : { approvalOutcome: init.approvalOutcome }),
    ...(init.selectedOptionKind === undefined ? {} : { selectedOptionKind: init.selectedOptionKind }),
    ...(init.decisionVia === undefined ? {} : { decisionVia: init.decisionVia }),
    ...(init.presentation === undefined
      ? {}
      : {
          presentation: {
            rootSessionId: init.presentation.rootSessionId,
            path: [...init.presentation.path],
          },
        }),
    ...(init.note === undefined ? {} : { note: init.note }),
  }
}
