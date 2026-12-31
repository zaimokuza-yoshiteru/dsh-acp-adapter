import { hasModelSpecificConfiguration } from '../../agents/compatibility.ts'
import { codexMessageForkMeta } from '../../agents/codex.ts'
import { isLargeDevinCatalog } from '../../agents/devin.ts'
import { isAntigravityStep, type AcpHistoryForkPoint } from '../../contract/fork-point.ts'
import { deliverPermissionResponse } from './permission-response.ts'
import { antigravityPeer, type AntigravityIdentity } from '../../agents/antigravity.ts'
/**
 * ACP 协议连接（自 acp-client.ts 切出的协议半；进程半——spawn、stdio 泵、
 * stderr 环、拆除梯子、托管范围清理——见 src/runtime/process/agent-process.ts）：
 * `client()` app、v1 initialize 协商、typed 会话方法 RPC、能力记录、probe、
 * 错误七分类。
 *
 * - 传输采用 ACP SDK 的 v1 client 和 ndJsonStream。显式选择带有 session/fork
 *   与 turn usage 的 v1 入口，按 Agent 声明的能力发送请求。未知厂商通知、
 *   畸形 NDJSON 和关闭时最后一条通知均由真实子进程契约测试覆盖。
 * - 结构化 spawn 规格（{@link AcpConnectionSpec}）：`spawnPlan` 承载已校验的
 *   原生访问启动参数，`wrapArgv` 是宿主进程层的可选包装插口；两者互斥，
 *   解析出的最终 argv/env 交给 `AcpAgentProcess`。
 * spec 必填 `subprocess`（`ctx.subprocess` 的窄化 seam）：spawn 与
 *   终止全经宿主服务（跨平台树级回收），无 seam 即构造即抛 spawn-failure
 *   （fail closed，不自制 child_process 回退）。
 * - 客户端能力固定最小化：只有 read/write 两个 FS handler 均已接线时才广告 fs；terminal
 *   只有完整 terminal host 接线时广告；MCP 与 form elicitation 在 host/client seam 完整接线时按协商事实广告（URL elicitation 未实现，永不广告）。
 *   `session/update` 在连接边界保留标准 v1 事件；仅宿主 runtime 明确开启
 *   Claude draft 扩展时，才额外接收/验证 native-subagent 草案事件。
 * - 全 RPC deadline：initialize/new/load/resume/list/set_config_option/
 * set_mode 各带预算常量（下方 `DEFAULT_*_TIMEOUT_MS`）， 增 close/delete
 *   清理类预算（`DEFAULT_SESSION_CLEANUP_TIMEOUT_MS` 10s），且全部接受
 *   {@link AcpRpcOptions}（`signal` + 单笔 `timeoutMs` 覆盖）；`session/prompt`
 *   无默认预算（turn 时长合法无界，由 AcpSessionRuntime 的取消升级梯子治理），只在显式
 *   传入时加闸。超预算/在飞中止 = **放弃该 RPC**（被弃 promise 挂 noop catch，
 *   迟到响应安全落地）并把连接标记 **poisoned**（{@link AcpClientConnection.poisonedBy}）：
 *   被弃 RPC 的迟到响应可能与后续帧交错，协议状态从此不可证——后台发起
 *   close()，此后所有 RPC 立即以 protocol-error 拒绝复用。prompt 的正常取消
 *   梯子（cancel 后 prompt 正常 settle）不 poison——只有 promise 被放弃才 poison。
 * - 拆除梯子由进程半持有：stdin EOF → `eofGraceMs`（默认 500ms）→ seam 的
 *   provider terminate → 有界 waitForExit；不能证明托管范围退出时报告告警。
 * Devin 不响应 stdin EOF，EOF 仅作礼貌窗口。
 * - 错误分类（{@link AcpErrorKind}）：spawn-failure / auth_required / timeout /
 * protocol-error / crash。spawn-failure
 * 的判定来源：seam spawn 同步抛错 / 明确 OS 启动错误的 `done`
 * reject（ENOENT 等）。每个错误另携带 taxonomy 分类
 *   （`AcpErrorCategory`，本构造点的 spec/seam 类失败覆盖为 `config`）与
 *   correlation id，见 ./errors.ts 模块头注释。
 *
 * 本包 tsconfig 用 `types: []`（不含 node 全局类型）；本文件是 host 侧协议/子进程
 * 接缝模块，经下方 triple-slash reference 显式引入 @types/node，不改动共享 tsconfig。
 * @module @zaimokuza/dsh-acp-adapter/protocol/v1/connection
 */

/// <reference types="node" />

import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { Readable, Writable } from 'node:stream'
import { clearTimeout, setTimeout } from 'node:timers'
import * as acp from '@agentclientprotocol/sdk/unstable'
import { AcpAgentProcess } from '../../runtime/process/agent-process.ts'
import { processWarningReporter } from '../../runtime/process/warnings.ts'
import { ACP_SUBPROCESS_UNAVAILABLE_MESSAGE } from '../../runtime/process/subprocess.ts'
import type { AcpConnectionSpec, AcpProcessExit } from '../../runtime/process/types.ts'

import { acpConfigOptionsSnapshot, advertisesIndependentModelControls, isModelConfigOption } from './config-options.ts'
import { AcpClientError, AcpDisconnectedError } from './errors.ts'
import { PromptQuotaWindows } from './quota-window.ts'
import { classifyRequestError, requestFailureMessage } from './request-error.ts'
import type {
  AcpSessionNotification,
  AcpConnectionOptions,
  AcpProbeCleanup,
  AcpProbeOptions,
  AcpProbePhase,
  AcpProbeResult,
  AcpRpcOptions,
  ElicitationRequestHandler,
  PermissionRequestHandler,
  SessionUpdateListener,
} from './types.ts'

export const DEFAULT_INITIALIZE_TIMEOUT_MS = 15_000
const DEFAULT_PROBE_TIMEOUT_MS = 30_000
/**
 * 会话建立类 RPC 的默认预算（session/new、session/load、session/resume、session/list）：
 * load 要回放历史，给足 30s；其余沿用同一建立预算，调用方可经
 * {@link AcpRpcOptions.timeoutMs} 覆盖。
 */
export const DEFAULT_SESSION_SETUP_TIMEOUT_MS = 30_000
/** 会话写类 RPC 的默认预算（session/set_config_option、session/set_mode）。 */
export const DEFAULT_SESSION_WRITE_TIMEOUT_MS = 15_000

/** Provenance for a steering failure relative to the JSON-RPC send boundary. */
export class AcpSteeringRequestError extends Error {
  constructor(
    readonly remoteRequestSent: boolean,
    cause: unknown,
  ) {
    super(cause instanceof Error ? cause.message : String(cause), { cause })
    this.name = 'AcpSteeringRequestError'
  }
}

const CLAUDE_NATIVE_SUBAGENT_CAPABILITY = 'nativeSubagentSessions'

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** Preserve standard ACP notifications plus the two negotiated Claude native
 * subagent variants. Known variants remain defensively consumed by their
 * discriminant-specific handlers; malformed payloads never cross this parser. */
function parseSessionNotification(value: unknown): AcpSessionNotification {
  if (
    !record(value) ||
    typeof value.sessionId !== 'string' ||
    !record(value.update) ||
    typeof value.update.sessionUpdate !== 'string'
  ) {
    throw new TypeError('ACP session/update notification is malformed')
  }
  const update = value.update
  if (update.sessionUpdate === 'subagent_spawned') {
    if (
      typeof update.subagentSessionId !== 'string' ||
      typeof update.name !== 'string' ||
      typeof update.task !== 'string' ||
      !record(update.capabilities)
    ) {
      throw new TypeError('ACP subagent_spawned notification is malformed')
    }
  } else if (update.sessionUpdate === 'subagent_state_update') {
    if (
      typeof update.subagentSessionId !== 'string' ||
      !['completed', 'failed', 'cancelled', 'disconnected'].includes(String(update.state))
    ) {
      throw new TypeError('ACP subagent_state_update notification is malformed')
    }
  }
  return value as AcpSessionNotification
}

interface SdkHandlerView {
  handleMessage(message: unknown, context: unknown): unknown
  describe(): string
}

/** The SDK installs a closed-union session router before public app
 * handlers. Preempt only the two negotiated Claude draft variants; every
 * standard ACP update continues through the SDK's own generated validator.
 * The dependency is exact-pinned and the structural contract is covered by a
 * subprocess protocol test so SDK drift fails during CI instead of silently
 * losing child sessions. */
function prependDraftSubagentHandler(
  app: acp.ClientApp,
  deliver: (notification: AcpSessionNotification) => void,
): boolean {
  const internals = app as unknown as { readonly builder?: { readonly handlers?: SdkHandlerView[] } }
  const handlers = internals.builder?.handlers
  // This is a private SDK seam.  A missing seam must not make a standard ACP
  // connection unusable; it disables the optional Claude draft surface.
  if (!Array.isArray(handlers) || !Object.isExtensible(handlers)) return false
  handlers.unshift({
    handleMessage(message: unknown): unknown {
      if (
        !record(message) ||
        message.kind !== 'notification' ||
        message.method !== 'session/update' ||
        !record(message.params) ||
        !record(message.params.update) ||
        (message.params.update.sessionUpdate !== 'subagent_spawned' &&
          message.params.update.sessionUpdate !== 'subagent_state_update')
      ) {
        return { handled: false, message }
      }
      deliver(parseSessionNotification(message.params))
      return { handled: true }
    },
    describe: () => 'dsh-acp-claude-native-subagent-router',
  })
  return true
}
/**
 * 会话清理类 RPC 的默认预算（session/close、session/delete）：probe 收尾
 * 的礼貌窗口——清理失败不阻塞进程强杀与临时目录删除，预算给得比建立类更紧。
 */
const DEFAULT_SESSION_CLEANUP_TIMEOUT_MS = 10_000

/** Whether the negotiated Agent advertises the ACP unstable fork capability. */
export function supportsFork(capabilities: acp.AgentCapabilities | undefined): boolean {
  return capabilities?.sessionCapabilities?.fork !== undefined && capabilities?.sessionCapabilities?.fork !== null
}

/** SDK 连接关闭时拒绝挂起请求的文案（实测）。 */
const CONNECTION_CLOSED_MESSAGE = 'ACP connection closed'

function isConnectionClosedError(error: unknown): boolean {
  return error instanceof Error && !(error instanceof acp.RequestError) && error.message === CONNECTION_CLOSED_MESSAGE
}

/** Devin explicitly identifies a lock held by another client with a retryable structured error. */
export function isRetryableAcpSessionLock(error: unknown): boolean {
  if (!(error instanceof acp.RequestError) || error.code !== -32015) return false
  const data = error.data
  return (
    typeof data === 'object' &&
    data !== null &&
    'cognition.ai/errorKind' in data &&
    data['cognition.ai/errorKind'] === 'session_locked' &&
    'cognition.ai/retryable' in data &&
    data['cognition.ai/retryable'] === true
  )
}

/**
 * probe 会话清理：按 initialize 广告的 sessionCapabilities
 * 决定发不发帧——广告了 close 先 `session/close`，广告了 delete 再
 * `session/delete`（次序固定：close 是「释放资源」，delete 是「移出列表」；
 * 历史实测的 Devin 3000.4.25 只广告 delete）。各自独立 try/catch：单步失败/超时只把该步
 * 记为 'failed' 并继续下一步，绝不抛出——清理失败不翻转 probe 成败，也不阻塞
 * 调用方 finally 的进程强杀与临时目录删除。每步 RPC 走 门卫与
 * `DEFAULT_SESSION_CLEANUP_TIMEOUT_MS` 预算（超预算 poison 的是这条将被拆除的
 * 短连接，无副作用外溢）。
 */
async function probeSessionCleanup(
  conn: AcpClientConnection,
  capabilities: acp.AgentCapabilities | undefined,
  sessionId: string,
): Promise<AcpProbeCleanup> {
  const sessionCaps = capabilities?.sessionCapabilities
  let closeStep: AcpProbeCleanup['close'] = sessionCaps?.close != null ? 'done' : 'not-advertised'
  let deleteStep: AcpProbeCleanup['delete'] = sessionCaps?.delete != null ? 'done' : 'not-advertised'
  const failures: string[] = []
  if (sessionCaps?.close != null) {
    try {
      await conn.closeSession(sessionId)
    } catch (error: unknown) {
      closeStep = 'failed'
      failures.push(`session/close failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  if (sessionCaps?.delete != null) {
    try {
      await conn.deleteSession(sessionId)
    } catch (error: unknown) {
      deleteStep = 'failed'
      failures.push(`session/delete failed: ${error instanceof Error ? error.message : String(error)}`)
    }
  }
  return { close: closeStep, delete: deleteStep, ...(failures.length === 0 ? {} : { message: failures.join('; ') }) }
}

/** The Agent may capture a response after another concurrent write to the
 * same session. Isolate workers by session, then verify every returned model
 * identity before retaining its detached controls. */
async function probeModelConfigurations(
  conn: AcpClientConnection,
  session: acp.NewSessionResponse,
  initialOptions: readonly acp.SessionConfigOption[] | undefined,
  options: {
    cwd: string
    timeoutMs: number
    concurrency: number
    canCleanup: boolean
    peer: AcpProbeResult['agentInfo']
    signal: AbortSignal | undefined
    publish: ((controls: NonNullable<AcpProbeResult['modelConfigOptions']>) => void) | undefined
    getPreferredModel: AcpProbeOptions['getPreferredModel']
    onPreferredModelOptions: AcpProbeOptions['onPreferredModelOptions']
    onModelRejected: AcpProbeOptions['onModelRejected']
  },
  created: (sessionId: string) => void,
): Promise<Readonly<Record<string, readonly acp.SessionConfigOption[]>> | undefined> {
  // Apply the authority-size bound before issuing any directory writes.
  const initial = acpConfigOptionsSnapshot(initialOptions)
  const model = initial?.find((option) => option.type === 'select' && isModelConfigOption(option))
  if (model?.type !== 'select') return undefined
  const remaining = new Set(
    model.options.flatMap((entry) => ('options' in entry ? entry.options : [entry])).map((entry) => entry.value),
  )
  const captured: Record<string, readonly acp.SessionConfigOption[]> = Object.create(null) as Record<
    string,
    readonly acp.SessionConfigOption[]
  >
  const checkCancelled = () => {
    if (options.signal?.aborted) throw new AcpClientError('aborted', 'ACP model discovery was cancelled')
  }
  const detachedControls = (snapshot: readonly acp.SessionConfigOption[] | undefined) =>
    acpConfigOptionsSnapshot(snapshot?.filter((option) => !isModelConfigOption(option))) ?? []
  const publish = isLargeDevinCatalog(options.peer, remaining.size) ? options.publish : undefined
  const notified = new Set<string>()
  let fatal: unknown
  const notifyPreferred = (value: string | undefined) => {
    if (value === undefined || notified.has(value) || fatal !== undefined) return
    const controls = captured[value]
    if (controls === undefined) return
    notified.add(value)
    options.onPreferredModelOptions?.(value, structuredClone(controls))
    checkCancelled()
  }
  checkCancelled()
  if (publish) {
    // This session already confirms the current model, even when its row is
    // far down the directory and would otherwise be assigned to another worker.
    const controls = detachedControls(initial)
    if (remaining.delete(model.currentValue)) captured[model.currentValue] = controls
    publish({ [model.currentValue]: controls })
    checkCancelled()
  }
  const order = remaining.values()
  const takeNext = (): string => {
    checkCancelled()
    const preferred = publish ? options.getPreferredModel?.() : undefined
    // A user can return to a model that finished while a different row was selected.
    notifyPreferred(preferred)
    const value = preferred !== undefined && remaining.has(preferred) ? preferred : order.next().value!
    remaining.delete(value)
    return value
  }
  const isRejectedOption = (error: unknown): boolean =>
    conn.isTransportAvailable &&
    error instanceof AcpClientError &&
    error.kind === 'protocol-error' &&
    error.cause instanceof acp.RequestError
  const capture = async (sessionId: string, value: string): Promise<boolean> => {
    let snapshot: readonly acp.SessionConfigOption[] | undefined
    if (sessionId === session.sessionId && value === model.currentValue) snapshot = initial
    else {
      try {
        snapshot = (await conn.setConfigOption(sessionId, model.id, value, { timeoutMs: options.timeoutMs }))
          .configOptions
      } catch (error) {
        // A stale directory entry may reject selection. It grants no fallback
        // to the current or any other model's controls.
        if (isRejectedOption(error)) {
          checkCancelled()
          if (publish && fatal === undefined) {
            notified.add(value)
            options.onModelRejected?.(value)
          }
          return false
        }
        throw error
      }
    }
    const confirmed = snapshot?.find((option) => option.type === 'select' && isModelConfigOption(option))
    if (confirmed?.type !== 'select' || confirmed.currentValue !== value)
      throw new AcpClientError('protocol-error', 'ACP model configuration response did not confirm the requested model')
    checkCancelled()
    captured[value] = detachedControls(snapshot)
    if (publish && value === options.getPreferredModel?.()) notifyPreferred(value)
    return advertisesIndependentModelControls(snapshot)
  }
  let controls = advertisesIndependentModelControls(initial)
  // Legacy Devin exposes variants only, with inexpensive model writes. Do not
  // create extra sessions until an actual independent control is discovered.
  while (remaining.size && !controls) controls = await capture(session.sessionId, takeNext())
  checkCancelled()
  const workers = [session.sessionId]
  const concurrency = options.canCleanup ? Math.min(8, Math.max(1, Math.floor(options.concurrency))) : 1
  if (controls && remaining.size && concurrency > 1) {
    const additions = await Promise.allSettled(
      Array.from({ length: Math.min(concurrency - 1, remaining.size) }, async () => {
        try {
          const added = await conn.newSession({ cwd: options.cwd }, { timeoutMs: options.timeoutMs })
          created(added.sessionId)
          return added.sessionId
        } catch (error) {
          if (!isRejectedOption(error) && fatal === undefined) fatal = error
          throw error
        }
      }),
    )
    if (fatal !== undefined) throw fatal
    for (const added of additions) {
      // Extra sessions are optional; a rejected creation leaves fewer workers.
      if (added.status === 'rejected') continue
      workers.push(added.value)
    }
  }
  const outcomes = await Promise.allSettled(
    workers.map(async (sessionId) => {
      while (remaining.size && fatal === undefined) {
        try {
          await capture(sessionId, takeNext())
        } catch (error) {
          if (fatal === undefined) fatal = error
          throw fatal
        }
      }
    }),
  )
  const failed = outcomes.find((outcome) => outcome.status === 'rejected')
  if (failed?.status === 'rejected') throw fatal ?? failed.reason
  checkCancelled()
  return captured
}

/**
 * 给 probe 失败打上阶段标记：已是 AcpClientError 的重建一个同 kind、
 * 同 message、同 correlation id（对账链不断）、同分类/退出事实的副本并附
 * `probePhase`；外来错误（probe 编排层的意外，如临时目录创建失败）包成
 * protocol-error 并附阶段。用户可见文案一律不变。
 */
function markProbePhase(error: unknown, probePhase: AcpProbePhase): AcpClientError {
  if (error instanceof AcpClientError) {
    return new AcpClientError(error.kind, error.message, {
      ...(error.cause === undefined ? {} : { cause: error.cause }),
      correlationId: error.correlationId,
      category: error.category,
      providerCode: error.providerCode,
      ...(error.exit === undefined ? {} : { exit: error.exit }),
      ...(error.stderrTail === undefined ? {} : { stderrTail: error.stderrTail }),
      probePhase,
    })
  }
  return new AcpClientError('protocol-error', `ACP probe ${probePhase} failed without a valid response`, {
    cause: error,
    probePhase,
  })
}

/** Object identity distinguishes consecutive turns of a reused ACP session. */
interface PromptOwner {
  readonly sessionId: string
  readonly fileTools: Map<string, 'read' | 'edit'>
  scoped: number
  unscoped: number
}

// ACP v1 has no required link from fs/read_text_file to a tool call. During
// edits a full-file read can be the CLI preparing its patch, not a model read.
// Only an unambiguous reference to a separate, live read can disambiguate it.
function internalFileRead(owner: PromptOwner | undefined, params: acp.ReadTextFileRequest): boolean {
  if (!owner) return true
  if (![...owner.fileTools.values()].includes('edit')) return false
  const refs = [
    'toolCallId' in params ? params.toolCallId : undefined,
    params._meta?.toolCallId,
    params._meta?.tool_call_id,
  ].filter((value) => value != null)
  const id = refs[0]
  return typeof id !== 'string' || owner.fileTools.get(id) !== 'read' || refs.some((value) => value !== id)
}

/**
 * 一条到 ACP agent 子进程的连接：组合 {@link AcpAgentProcess}（进程生命周期）
 * 与 v1 initialize 协商、typed 会话方法及 probe；构造即 spawn（错误经
 * initialize 分类暴露）；用毕必须 {@link close}（幂等），否则子进程残留。
 */
export class AcpClientConnection {
  private readonly spec: AcpConnectionSpec
  private readonly command: string
  private readonly process: AcpAgentProcess
  private readonly conn: acp.ClientConnection
  private readonly connectionFailure: Promise<never>
  private readonly clientInfo: acp.Implementation
  private readonly initializeTimeoutMs: number
  private readonly onPermissionRequest: PermissionRequestHandler | undefined
  private readonly onElicitationRequest: ElicitationRequestHandler | undefined
  private readonly fileSystemHandlers: AcpConnectionOptions['fileSystemHandlers']
  private readonly terminalHandlers: AcpConnectionOptions['terminalHandlers']
  private readonly hostOperationsAllowed: () => boolean
  private readonly enablePlanUpdates: boolean
  private readonly enableSessionCursors: boolean
  private readonly enableClaudeDraftSubagents: boolean
  private readonly onProcessWarn: NonNullable<AcpConnectionOptions['onProcessWarn']>
  private readonly activeSessionIds = new Set<string>()
  /** Known session ids currently being restored. Some Agents consult host FS
   * while loading their own history; that is a setup operation, not a prompt. */
  private readonly stagingSessionIds = new Set<string>()
  /** A newly bound Agent may read setup files before the first prompt. It
   * cannot start terminals, write files or request user decisions yet. */
  private readonly setupReadSessionIds = new Set<string>()
  /** Host operations already admitted for a prompt. Retiring the prompt first
   * closes admission, then waits for these operations before its response can
   * be projected as terminal. */
  private readonly pendingPromptHostOperations = new Map<string, Set<Promise<void>>>()
  private readonly promptOwners = new Map<string, PromptOwner>()
  private readonly updateListeners = new Set<SessionUpdateListener>()
  private initializePromise: Promise<acp.InitializeResponse> | undefined
  private connectionClosePromise: Promise<void> | undefined
  private negotiated: acp.InitializeResponse | undefined
  private quotaWindows: PromptQuotaWindows | undefined
  /**
   * connection poison：触发放弃的 RPC 操作名（未 poison 为 undefined）。
   * 一次性不信任声明——被弃 RPC 的迟到响应可能与后续帧交错，连接协议状态从此
   * 不可证；置位时已后台发起 close()，此后所有 RPC 立即拒绝（见 {@link rpc}）。
   */
  private poisonedByOp: string | undefined
  private listenerFailureReported = false

  constructor(spec: AcpConnectionSpec, options: AcpConnectionOptions = {}) {
    if (spec.argv.length === 0) {
      // 配置类失败（taxonomy category='config'）：spec 组装错误，非「命令未安装」
      throw new AcpClientError(
        'spawn-failure',
        'ACP connection spec requires a non-empty argv (argv[0] is the executable)',
        { category: 'config' },
      )
    }
    if (spec.spawnPlan !== undefined && spec.wrapArgv !== undefined) {
      throw new AcpClientError(
        'spawn-failure',
        'AcpConnectionSpec.spawnPlan and wrapArgv are mutually exclusive: a spawn plan carries the final argv (already confined)',
        { category: 'config' },
      )
    }
    // fail closed：subprocess seam 必填（宿主 ctx.subprocess 的窄化产物）；
    // 缺席 = 宿主 composition 缺 subprocess-local provider（部署/配置问题，category='config'），
    // 绝不回退自制 spawn。
    if (spec.subprocess === undefined || spec.subprocess === null) {
      throw new AcpClientError('spawn-failure', ACP_SUBPROCESS_UNAVAILABLE_MESSAGE, { category: 'config' })
    }
    const argv =
      spec.spawnPlan !== undefined
        ? [...spec.spawnPlan.argv]
        : spec.wrapArgv !== undefined
          ? spec.wrapArgv([...spec.argv])
          : spec.argv
    const command = argv[0]
    if (command === undefined || command === '') {
      throw new AcpClientError(
        'spawn-failure',
        'wrapArgv/spawnPlan must yield a non-empty argv (argv[0] is the executable)',
        { category: 'config' },
      )
    }
    this.spec = spec
    this.command = command
    this.clientInfo = options.clientInfo ?? { name: '@zaimokuza/dsh-acp-adapter', version: '0.0.0' }
    this.initializeTimeoutMs = options.initializeTimeoutMs ?? DEFAULT_INITIALIZE_TIMEOUT_MS
    this.onPermissionRequest = options.onPermissionRequest
    this.onElicitationRequest = options.onElicitationRequest
    this.fileSystemHandlers = options.fileSystemHandlers
    this.terminalHandlers = options.terminalHandlers
    const allowed = options.hostOperationsAllowed
    this.hostOperationsAllowed = () => !this.isClosed && (allowed === undefined || allowed())
    this.enablePlanUpdates = options.enablePlanUpdates === true
    this.enableSessionCursors = options.enableSessionCursors === true
    this.onProcessWarn = processWarningReporter(options.onProcessWarn)
    if (options.onSessionUpdate !== undefined) this.updateListeners.add(options.onSessionUpdate)
    // Validate the pinned SDK dispatch seam before acquiring a child process.
    const client = acp.client()
    this.enableClaudeDraftSubagents =
      options.enableClaudeDraftSubagents === true &&
      prependDraftSubagentHandler(client, (notification) => this.deliverSessionNotification(notification))
    if (options.enableClaudeDraftSubagents && !this.enableClaudeDraftSubagents)
      options.onCapabilityDegraded?.(
        'Claude draft subagent notifications are unavailable with this ACP SDK; continuing with standard ACP capabilities',
      )
    const app = this.registerClientHandlers(client)

    // 结构化 spawn：argv 直达 seam，不经 shell（堵注入面； 经 spawnPlan/wrapArgv 包
    // confine）。spawnPlan 存在时其 env 整体替换 spec.env（计划在组装期已含全量 env）。
    // 进程旋钮是 AcpConnectionOptions 的进程半（AcpProcessOptions），原样透传。
    this.process = new AcpAgentProcess(
      {
        argv,
        cwd: spec.cwd,
        env: spec.spawnPlan !== undefined ? spec.spawnPlan.env : spec.env,
        subprocess: spec.subprocess,
      },
      options,
    )

    // Node 的 toWeb 与 SDK 期望的 lib.dom 流类型在 BYOB reader 签名上有结构性出入，
    // 仅在接缝处做一次显式收窄（运行时是同一套 Node web stream 实现；sdk-contract 先例）。
    const stream = acp.ndJsonStream(
      Writable.toWeb(this.process.stdin) as unknown as WritableStream<Uint8Array>,
      Readable.toWeb(this.process.stdout) as unknown as ReadableStream<Uint8Array>,
    )
    this.conn = app.connect(stream)
    this.connectionFailure = Promise.race([
      this.process.failureArm,
      this.conn.closed.then((): never => {
        throw new AcpDisconnectedError({
          cause: new Error(`ACP agent "${this.command}" connection closed`),
        })
      }),
    ])
    void this.connectionFailure.catch(() => undefined)
  }

  /** 退出事实；进程仍在运行（或 spawn 失败从未存在）时为 null。 */
  get exited(): AcpProcessExit | null {
    return this.process.exited
  }

  /** Resolves when the provider settles the process, including failed launches without an exit fact. */
  get processSettled(): Promise<AcpProcessExit> {
    return this.process.exitPromise
  }

  /** Rejects once the Agent process fails or exits; never resolves. */
  get failed(): Promise<never> {
    return this.connectionFailure
  }

  /** Managed-range exit evidence, separate from merely starting close(). */
  get isCleanupConfirmed(): boolean {
    return this.process.isCleanupConfirmed
  }

  async confirmExit(): Promise<boolean> {
    return await this.process.confirmExit()
  }

  /** close 是否已发起。 */
  get isClosed(): boolean {
    return this.connectionClosePromise !== undefined || this.process.isClosed
  }

  /** Read the live RPC lifetimes without polling the Agent or retaining request content. */
  diagnosticWaitStage(sessionId: string) {
    if (!this.isTransportAvailable) return
    if (this.stagingSessionIds.has(sessionId)) return 'reconnect' as const
    if (this.pendingPromptHostOperations.get(sessionId)?.size) return 'tool' as const
    const owner = this.promptOwners.get(sessionId)
    if (!owner) return
    if (owner.scoped) return 'permission' as const
    if (owner.unscoped) return undefined
    return 'agent' as const
  }

  private promptOwner(sessionId: string | undefined): PromptOwner | undefined {
    // A requestId-only form can be attributed only with a single live turn.
    if (sessionId === undefined && this.promptOwners.size !== 1) return
    const owner = sessionId === undefined ? this.promptOwners.values().next().value : this.promptOwners.get(sessionId)
    if (!owner || !this.activeSessionIds.has(owner.sessionId) || this.stagingSessionIds.has(owner.sessionId)) return
    return owner
  }

  private async observePermissionCheck<T>(
    sessionId: string | undefined,
    request: AbortSignal,
    check: () => T | Promise<T>,
    cancelled: T,
    deliver?: (decision: T, current: () => boolean) => T | Promise<T>,
  ): Promise<T> {
    const owner = this.promptOwner(sessionId)
    if (request.aborted || !owner || !this.hostOperationsAllowed()) return cancelled
    const kind = sessionId === undefined ? 'unscoped' : 'scoped'
    owner[kind]++
    try {
      const decision = await check()
      // The peer can cancel just this JSON-RPC request while the turn stays live.
      const current = () => !request.aborted && this.promptOwner(sessionId) === owner && this.hostOperationsAllowed()
      // Give the permission owner the original response even on revocation so it can withdraw the selection.
      return deliver ? deliver(decision, current) : current() ? decision : cancelled
    } finally {
      owner[kind]--
    }
  }

  /** The SDK can observe stdout EOF before the provider reports process exit. */
  get isTransportAvailable(): boolean {
    return (
      !this.isClosed &&
      !this.conn.signal.aborted &&
      this.process.exited === null &&
      this.process.failure === undefined &&
      this.poisonedByOp === undefined
    )
  }

  /** poison 事实：触发放弃的 RPC 操作名；未 poison 为 undefined。 */
  get poisonedBy(): string | undefined {
    return this.poisonedByOp
  }

  /** initialize 协商记录的 agentInfo（未协商时为 undefined）。 */
  get agentInfo(): acp.Implementation | null | undefined {
    return this.negotiated?.agentInfo
  }

  /** initialize 协商记录的 agent capabilities（未协商时为 undefined）。 */
  get agentCapabilities(): acp.AgentCapabilities | undefined {
    return this.negotiated?.agentCapabilities
  }

  /** Only an advertised atomic idle refusal can safely share the original prompt response. */
  get supportsSteering(): boolean {
    const steering = this.negotiated?._meta?.steering
    return record(steering) && steering.supported === true && steering.idleBehavior === 'promptRequired'
  }

  async steer(
    sessionId: string,
    prompt: acp.ContentBlock[],
    onDispatch?: () => void,
  ): Promise<'injected' | 'promptRequired'> {
    if (!this.supportsSteering) return 'promptRequired'
    let remoteRequestSent = false
    let result: unknown
    try {
      result = await this.rpc(
        '_session/steering',
        (agent) => {
          // Let the owner switch projection at the actual dispatch boundary.
          // A failure before this callback is known local; after it, remote
          // acceptance may be uncertain.
          onDispatch?.()
          remoteRequestSent = true
          return agent.request('_session/steering', { sessionId, prompt })
        },
        {},
        DEFAULT_SESSION_WRITE_TIMEOUT_MS,
      )
    } catch (error) {
      throw new AcpSteeringRequestError(remoteRequestSent, error)
    }
    if (record(result) && (result.outcome === 'injected' || result.outcome === 'promptRequired')) return result.outcome
    // A detached new turn or unknown acceptance must never trigger a resend.
    try {
      await this.close()
    } catch {
      /* the response already proves an unknown remote acceptance */
    }
    throw new AcpSteeringRequestError(true, new Error('ACP_STEERING_OUTCOME_UNKNOWN'))
  }

  /** initialize 协商出的 ACP 协议版本（未协商时为 undefined；binding 预检比对用）。 */
  get protocolVersion(): number | undefined {
    return this.negotiated?.protocolVersion
  }

  /** initialize 协商记录的 authMethods（未协商或 agent 未提供时为空数组）。 */
  get authMethods(): acp.AuthMethod[] {
    return this.negotiated?.authMethods ?? []
  }

  /** 脱敏后的 stderr 环形缓冲快照（供健康/诊断端点）。 */
  stderrLines(): string[] {
    return this.process.stderrLines()
  }

  /**
   * ACP v1 initialize 握手：按实际接线生成最小 client capabilities（fs 只有 read/write
   * handler 同时存在时广告；terminal 只有完整 handler 接线时广告），
   * 记录 agentInfo/capabilities/authMethods。并发/重复调用共享同一次握手（幂等）；
   * `options` 只对真正发起握手的那次调用生效（后续共享调用忽略）。
   * 失败按 {@link AcpErrorKind} 分类，且拒绝前先把未公开的子进程拆除（无孤儿）。
   */
  initialize(options: AcpRpcOptions = {}): Promise<acp.InitializeResponse> {
    this.initializePromise ??= this.runInitialize(options)
    return this.initializePromise
  }

  /** A fresh session must not reopen a parent's setup access or let two
   * discovery workers race configuration writes on the same session. */
  private registerFreshSession(id: unknown, parent?: string): void {
    if (typeof id !== 'string' || !id.trim() || id === parent)
      throw new AcpClientError(
        'protocol-error',
        parent === undefined ? 'ACP session/new returned an invalid session ID' : 'ACP_FORK_INVALID_RESPONSE',
      )
    if (this.activeSessionIds.has(id) || this.stagingSessionIds.has(id))
      throw new AcpClientError('protocol-error', 'ACP returned a session ID already in use')
    this.activeSessionIds.add(id)
    this.setupReadSessionIds.add(id)
  }

  /** Authentication can print one-time URLs to stderr, even after the RPC settles. */
  async authenticate(methodId: string, options: AcpRpcOptions = {}): Promise<void> {
    this.process.suppressStderr()
    try {
      await this.rpc('authenticate', (agent) => agent.request('authenticate', { methodId }), options, 180_000)
    } catch (error) {
      // Do not propagate untrusted OAuth diagnostics or their cause into Host errors.
      if (error instanceof AcpClientError) {
        if (error.kind === 'timeout') throw new AcpClientError('timeout', 'ACP authorization timed out.')
        if (
          error.kind === 'aborted' ||
          (error.cause instanceof acp.RequestError &&
            (error.cause.code === -32800 || /cancelled|canceled|access_denied/i.test(error.cause.message)))
        )
          throw new AcpClientError('aborted', 'ACP authorization was cancelled.')
      }
      throw new AcpClientError(
        'auth_required',
        'ACP authorization failed. Check the account and browser on the Agent host.',
      )
    }
  }

  /** 建 ACP 会话；只透传调用方已验证且 Agent 已广告支持的 MCP 定义。 */
  async newSession(
    params: { cwd?: string; mcpServers?: readonly acp.McpServer[] } = {},
    options: AcpRpcOptions = {},
  ): Promise<acp.NewSessionResponse> {
    const response = await this.rpc<acp.NewSessionResponse>(
      'session/new',
      async (agent) =>
        (await agent.request('session/new', {
          cwd: params.cwd ?? this.spec.cwd,
          mcpServers: [...(params.mcpServers ?? [])],
        })) as acp.NewSessionResponse,
      options,
      DEFAULT_SESSION_SETUP_TIMEOUT_MS,
    )
    this.registerFreshSession(response?.sessionId)
    return response
  }

  /** 恢复 ACP 会话（agent 须广告 loadSession；回放更新走 session/update 通知）。 */
  async loadSession(
    sessionId: string,
    params: { cwd?: string; mcpServers?: readonly acp.McpServer[] } = {},
    options: AcpRpcOptions = {},
  ): Promise<acp.LoadSessionResponse> {
    this.stagingSessionIds.add(sessionId)
    try {
      const response = await this.rpc<acp.LoadSessionResponse>(
        'session/load',
        async (agent) =>
          (await agent.request('session/load', {
            sessionId,
            cwd: params.cwd ?? this.spec.cwd,
            mcpServers: [...(params.mcpServers ?? [])],
          })) as acp.LoadSessionResponse,
        options,
        DEFAULT_SESSION_SETUP_TIMEOUT_MS,
      )
      this.activeSessionIds.add(sessionId)
      this.setupReadSessionIds.delete(sessionId)
      return response
    } finally {
      this.stagingSessionIds.delete(sessionId)
    }
  }

  /**
   * 无回放地恢复 ACP 会话。调用方必须先确认 Agent 广告
   * `sessionCapabilities.resume`；成功响应表示 Agent 已恢复原语义上下文，历史展示
   * 继续以 DSH 日志为准。
   */
  async resumeSession(
    sessionId: string,
    params: { cwd?: string; mcpServers?: readonly acp.McpServer[] } = {},
    options: AcpRpcOptions = {},
  ): Promise<acp.ResumeSessionResponse> {
    this.stagingSessionIds.add(sessionId)
    try {
      const response = await this.rpc<acp.ResumeSessionResponse>(
        'session/resume',
        async (agent) =>
          (await agent.request('session/resume', {
            sessionId,
            cwd: params.cwd ?? this.spec.cwd,
            mcpServers: [...(params.mcpServers ?? [])],
          })) as acp.ResumeSessionResponse,
        options,
        DEFAULT_SESSION_SETUP_TIMEOUT_MS,
      )
      this.activeSessionIds.add(sessionId)
      this.setupReadSessionIds.delete(sessionId)
      return response
    } finally {
      this.stagingSessionIds.delete(sessionId)
    }
  }

  /**
   * Fork an ACP session using the draft/unstable capability. Callers must
   * gate this on the negotiated `sessionCapabilities.fork` capability; the
   * connection still owns timeout/abort/poison handling for the typed SDK
   * method.
   */
  async forkSession(
    sessionId: string,
    params: {
      cwd?: string
      mcpServers?: readonly acp.McpServer[]
      identity?: AntigravityIdentity
      historyForkPoint?: AcpHistoryForkPoint
      onDispatch?: () => void
    } = {},
    options: AcpRpcOptions = {},
  ): Promise<acp.ForkSessionResponse> {
    const position = () => {
      const p = params.historyForkPoint
      if (p === undefined) return {}
      switch (p.kind) {
        case 'cursor':
          if (p.cursorId) return { cursorId: p.cursorId }
          break
        case 'codex-message':
          if (p.messageId) return { _meta: codexMessageForkMeta(p.messageId) }
          break
        case 'antigravity-message':
          if (isAntigravityStep(p.messageId) && antigravityPeer(params.identity, this))
            return { _meta: { jetbrains: { air: { fork: { version: 1, messageId: p.messageId } } } } }
          break
        default: {
          const neverPoint: never = p
          void neverPoint
        }
      }
      throw new Error('ACP_FORK_POINT_UNSUPPORTED')
    }
    const response = await this.rpc<acp.ForkSessionResponse>(
      'session/fork',
      (agent) => {
        const request = {
          sessionId,
          cwd: params.cwd ?? this.spec.cwd,
          mcpServers: [...(params.mcpServers ?? [])],
          ...position(),
        } satisfies acp.ForkSessionRequest
        options.signal?.throwIfAborted()
        params.onDispatch?.()
        return agent.request('session/fork', request)
      },
      options,
      DEFAULT_SESSION_SETUP_TIMEOUT_MS,
    )
    this.registerFreshSession(response?.sessionId, sessionId)
    return response
  }

  /** 列 ACP 会话（agent 须广告 sessionCapabilities.list）。 */
  async listSessions(
    params: { cwd?: string; cursor?: string } = {},
    options: AcpRpcOptions = {},
  ): Promise<acp.ListSessionsResponse> {
    return await this.rpc(
      'session/list',
      (agent) => agent.request('session/list', { cwd: params.cwd ?? null, cursor: params.cursor ?? null }),
      options,
      DEFAULT_SESSION_SETUP_TIMEOUT_MS,
    )
  }

  /** 关闭 ACP 会话（agent 须广告 sessionCapabilities.close； probe 清理用）。 */
  async closeSession(sessionId: string, options: AcpRpcOptions = {}): Promise<acp.CloseSessionResponse> {
    return this.retireSession(sessionId, () =>
      this.rpc(
        'session/close',
        (agent) => agent.request('session/close', { sessionId }),
        options,
        DEFAULT_SESSION_CLEANUP_TIMEOUT_MS,
      ),
    )
  }

  /** 删除 ACP 会话（agent 须广告 sessionCapabilities.delete；删除后不再出现在 session/list）。 */
  async deleteSession(sessionId: string, options: AcpRpcOptions = {}): Promise<acp.DeleteSessionResponse> {
    return this.retireSession(sessionId, () =>
      this.rpc(
        'session/delete',
        (agent) => agent.request('session/delete', { sessionId }),
        options,
        DEFAULT_SESSION_CLEANUP_TIMEOUT_MS,
      ),
    )
  }

  private async retireSession<T>(sessionId: string, request: () => Promise<T>): Promise<T> {
    // Withdraw ownership before the peer or terminal cleanup has a chance to
    // issue new work. Existing terminal jobs can still finish asynchronously.
    this.activeSessionIds.delete(sessionId)
    this.stagingSessionIds.delete(sessionId)
    this.setupReadSessionIds.delete(sessionId)
    this.promptOwners.delete(sessionId)
    try {
      await this.terminalHandlers?.releaseSession?.(sessionId)
      return await request()
    } finally {
      await this.terminalHandlers?.releaseSession?.(sessionId)
    }
  }

  /**
   * 配置项热切换（模型/模式/思考强度走这里）；响应为完整 configOptions 快照。
   * 类型保真：select 传 string 值 id；boolean 传原生 boolean（协议要求
   * 请求携带 `type: "boolean"` 判别字段），不把 boolean 编码成字符串。
   */
  async setConfigOption(
    sessionId: string,
    configId: string,
    value: string | boolean,
    options: AcpRpcOptions = {},
  ): Promise<acp.SetSessionConfigOptionResponse> {
    const params: acp.SetSessionConfigOptionRequest =
      typeof value === 'boolean' ? { sessionId, configId, type: 'boolean', value } : { sessionId, configId, value }
    return await this.rpc(
      'session/set_config_option',
      (agent) => agent.request('session/set_config_option', params),
      options,
      DEFAULT_SESSION_WRITE_TIMEOUT_MS,
    )
  }

  /** 会话模式切换。 */
  async setMode(sessionId: string, modeId: string, options: AcpRpcOptions = {}): Promise<acp.SetSessionModeResponse> {
    return await this.rpc(
      'session/set_mode',
      (agent) => agent.request('session/set_mode', { sessionId, modeId }),
      options,
      DEFAULT_SESSION_WRITE_TIMEOUT_MS,
    )
  }

  /**
   * 发起一个 prompt turn。`onUpdate` 在本次调用期间注册为额外 session/update
   * 监听器（turn 结束自动摘除）；崩溃时已流出的 chunk 不丢（监听器先收，
   * 挂起的 prompt 后以 crash 分类 reject）。
   *
   * 无默认预算：turn 时长合法无界，正常取消由 AcpSessionRuntime 的取消升级梯子
   * 治理（cancel 帧 → 限时停稳 → terminate），那条路径 prompt 正常 settle、
   * 不 poison；只有调用方经 `options` 显式给 `timeoutMs`/`signal` 且竞速胜出
   * 时才按放弃处理（poison）。
   */
  async prompt(
    sessionId: string,
    prompt: acp.ContentBlock[],
    onUpdate?: SessionUpdateListener,
    options: AcpRpcOptions & {
      readonly recheckAccess?: () => Promise<void>
      readonly beforeDispatch?: () => void
      readonly beforeDispatchSignal?: AbortSignal
      readonly onRequestAttempt?: () => void
    } = {},
  ): Promise<acp.PromptResponse> {
    await this.drainPromptHostOperations(sessionId, options.beforeDispatchSignal)
    // Pending Host work can outlive an access grant. Keep this local wait outside
    // the RPC budget and finish it before the synchronous send and receipt boundary.
    if (options.recheckAccess) {
      options.beforeDispatchSignal?.throwIfAborted()
      await options.recheckAccess()
      options.beforeDispatchSignal?.throwIfAborted()
    }
    options.beforeDispatch?.()
    if (onUpdate !== undefined) this.updateListeners.add(onUpdate)
    this.setupReadSessionIds.delete(sessionId)
    const owner: PromptOwner = { sessionId, fileTools: new Map(), scoped: 0, unscoped: 0 }
    this.promptOwners.set(sessionId, owner)
    this.quotaWindows?.begin()
    try {
      const result = await this.rpc(
        'session/prompt',
        (agent) => {
          const response = agent.request('session/prompt', { sessionId, prompt })
          options.onRequestAttempt?.()
          return response
        },
        options,
      )
      // The SDK types replies but does not validate them on the wire. Keep
      // future string reasons as terminal receipts for explicit Host failure.
      if (typeof result?.stopReason !== 'string' || !result.stopReason.trim())
        throw new AcpClientError('protocol-error', 'ACP session/prompt returned an invalid stop reason')
      return result
    } finally {
      this.quotaWindows?.end()
      if (this.promptOwners.get(sessionId) === owner) this.promptOwners.delete(sessionId)
      if (onUpdate !== undefined) this.updateListeners.delete(onUpdate)
      await this.drainPromptHostOperations(sessionId)
    }
  }

  private trackPromptHostOperation<T>(sessionId: string, operation: () => Promise<T> | T): Promise<T> {
    const pending = this.pendingPromptHostOperations.get(sessionId) ?? new Set<Promise<void>>()
    this.pendingPromptHostOperations.set(sessionId, pending)
    const result = Promise.resolve().then(operation)
    const settled = result.then(
      () => undefined,
      () => undefined,
    )
    pending.add(settled)
    void settled.then(() => {
      pending.delete(settled)
      if (pending.size === 0 && this.pendingPromptHostOperations.get(sessionId) === pending)
        this.pendingPromptHostOperations.delete(sessionId)
    })
    return result
  }

  private async drainPromptHostOperations(sessionId: string, signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted()
    const pending = this.pendingPromptHostOperations.get(sessionId)
    if (pending === undefined) return
    const drained = Promise.all([...pending])
    if (!signal) {
      await drained
      return
    }
    // An unsent prompt can leave the wait. Accepted Host operations stay owned by this connection.
    const cancelled = Promise.withResolvers<never>()
    const stop = () => cancelled.reject(signal.reason)
    signal.addEventListener('abort', stop, { once: true })
    try {
      await Promise.race([drained, cancelled.promise])
    } finally {
      signal.removeEventListener('abort', stop)
    }
  }

  /** 发送 `session/cancel` 通知。 */
  async cancel(sessionId: string): Promise<void> {
    // Close admission before sending cancel. The peer may still be flushing
    // output or waiting on an existing terminal until the prompt reply arrives.
    this.promptOwners.delete(sessionId)
    this.setupReadSessionIds.delete(sessionId)
    this.terminalHandlers?.cancelSession?.(sessionId)
    try {
      await this.rpc('session/cancel', (agent) => agent.notify('session/cancel', { sessionId }))
    } finally {
      this.terminalHandlers?.cancelSession?.(sessionId)
    }
  }

  /**
   * 拆除梯子（进程半持有：stdin EOF → `eofGraceMs` → seam `terminate()`（SIGTERM →
   * provider 托管范围终止）→ 有界 waitForExit；不能确认退出时报告告警。
   */
  close(): Promise<void> {
    if (this.connectionClosePromise) return this.connectionClosePromise
    // Publish retirement before calling any user-supplied cleanup hook.
    const closed = Promise.withResolvers<void>()
    this.connectionClosePromise = closed.promise
    void this.dispose().then(closed.resolve, closed.reject)
    return closed.promise
  }

  private async dispose(): Promise<void> {
    this.quotaWindows = undefined
    this.promptOwners.clear()
    // Each capability owns its own cleanup. Errors can contain paths or
    // terminal text and must not mask the RPC failure that initiated close.
    try {
      try {
        this.fileSystemHandlers?.dispose?.()
      } catch {
        this.onProcessWarn('ACP file system cleanup failed')
      }
      try {
        await this.terminalHandlers?.dispose?.()
      } catch {
        this.onProcessWarn('ACP terminal cleanup failed')
      }
    } finally {
      this.activeSessionIds.clear()
      this.stagingSessionIds.clear()
      this.setupReadSessionIds.clear()
      this.updateListeners.clear()
      this.pendingPromptHostOperations.clear()
      await this.process.close()
    }
  }

  /**
   * 独立短生命周期 probe：spawn → initialize → `session/new`（临时 cwd）→
   * 收集 configOptions → capability-aware 会话清理→
   * 拆除（finally 保证）。清理次序 close 先 delete 后，各自独立 try/catch：
   * 失败记进结果的 `cleanup` 事实，**不翻转** probe 成败，也不阻塞 finally 的
   * 进程强杀与临时目录删除。失败携带 probe 阶段标记（
   * `AcpClientError.probePhase`，健康卡 initialize/session 分层的判据；到达
   * session 阶段即证明 initialize 已通过）。
   */
  static async probe(spec: AcpConnectionSpec, options: AcpProbeOptions = {}): Promise<AcpProbeResult> {
    const {
      cwd,
      timeoutMs,
      onSessionAuthRequired,
      probeModelConfigOptions = false,
      probeModelConfigConcurrency = 1,
      onModelCatalog,
      getPreferredModel,
      onPreferredModelOptions,
      onModelRejected,
      signal,
      ...connectionOptions
    } = options
    if (signal?.aborted)
      throw new AcpClientError('aborted', 'ACP probe was cancelled before launch', { probePhase: 'initialize' })
    const timeout = timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS
    const probeCwd = cwd ?? fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-acp-probe-'))
    const ownsCwd = cwd === undefined
    // devin 实测在 session/new 响应前推送 config_option_update 快照；响应缺字段时以推送兜底
    const pushedConfigOptions = new Map<string, acp.SessionConfigOption[]>()
    const callerOnUpdate = connectionOptions.onSessionUpdate
    connectionOptions.onSessionUpdate = (notification) => {
      if (notification.update.sessionUpdate === 'config_option_update') {
        pushedConfigOptions.set(notification.sessionId, notification.update.configOptions)
      }
      callerOnUpdate?.(notification)
    }
    const conn = new AcpClientConnection(spec, { initializeTimeoutMs: timeout, ...connectionOptions })
    const createdSessions: string[] = []
    let capabilities: acp.AgentCapabilities | undefined
    const cleanupResults: AcpProbeCleanup[] = []
    const cleanupSessions = async (): Promise<AcpProbeCleanup> => {
      while (cleanupResults.length < createdSessions.length) {
        cleanupResults.push(await probeSessionCleanup(conn, capabilities, createdSessions[cleanupResults.length]!))
      }
      const first = cleanupResults[0] ?? { close: 'not-advertised' as const, delete: 'not-advertised' as const }
      const messages = cleanupResults.flatMap((cleanup) => (cleanup.message === undefined ? [] : [cleanup.message]))
      return {
        close: cleanupResults.some((cleanup) => cleanup.close === 'failed') ? 'failed' : first.close,
        delete: cleanupResults.some((cleanup) => cleanup.delete === 'failed') ? 'failed' : first.delete,
        ...(messages.length === 0 ? {} : { message: messages.join('; ') }),
      }
    }
    try {
      let init: acp.InitializeResponse
      try {
        conn.assertNotAborted('initialize', signal)
        init = await conn.initialize()
        capabilities = init.agentCapabilities
      } catch (error: unknown) {
        throw markProbePhase(error, 'initialize')
      }
      let session: acp.NewSessionResponse
      try {
        conn.assertNotAborted('session/new', signal)
        // session/new 的预算并入连接层单笔 deadline（同一套 RPC 定时器，
        // 不再自卷第二套 withTimeout）；超时错误经 markProbePhase 归 session 阶段
        session = await conn.newSession({ cwd: probeCwd }, { timeoutMs: timeout })
        createdSessions.push(session.sessionId)
        conn.assertNotAborted('model discovery', signal)
      } catch (error: unknown) {
        if (error instanceof AcpClientError && error.kind === 'auth_required') onSessionAuthRequired?.(conn.authMethods)
        throw markProbePhase(error, 'session')
      }
      const initialConfigOptions = session.configOptions ?? pushedConfigOptions.get(session.sessionId)
      const catalog = () => ({
        sessionId: session.sessionId,
        agentInfo: init.agentInfo,
        agentCapabilities: init.agentCapabilities,
        protocolVersion: init.protocolVersion,
        authMethods: init.authMethods ?? [],
        modes: session.modes,
        configOptions: initialConfigOptions,
        stderrTail: conn.stderrLines(),
      })
      let modelConfigOptions: Record<string, readonly acp.SessionConfigOption[]> | undefined
      // A named CodeBuddy peer exposes per-model controls even on manually configured profiles.
      const probeByLaunch = probeModelConfigOptions === 'if-anonymous' && init.agentInfo == null
      if (probeModelConfigOptions === true || probeByLaunch || hasModelSpecificConfiguration(init.agentInfo?.name)) {
        const sessionCaps = init.agentCapabilities?.sessionCapabilities
        try {
          modelConfigOptions = await probeModelConfigurations(
            conn,
            session,
            initialConfigOptions,
            {
              cwd: probeCwd,
              timeoutMs: timeout,
              concurrency: probeModelConfigConcurrency,
              canCleanup: sessionCaps?.close != null || sessionCaps?.delete != null,
              peer: init.agentInfo,
              signal,
              getPreferredModel,
              onPreferredModelOptions,
              onModelRejected,
              publish: onModelCatalog
                ? (controls) => onModelCatalog(structuredClone({ ...catalog(), modelConfigOptions: controls }))
                : undefined,
            },
            (sessionId) => {
              if (!createdSessions.includes(sessionId)) createdSessions.push(sessionId)
            },
          )
        } catch (error) {
          throw markProbePhase(error, 'session')
        }
      }
      const cleanup = await cleanupSessions()
      return {
        ...catalog(),
        cleanup,
        ...(modelConfigOptions === undefined ? {} : { modelConfigOptions }),
      }
    } finally {
      await cleanupSessions()
      await conn.close()
      if (ownsCwd) fs.rmSync(probeCwd, { recursive: true, force: true })
    }
  }

  private async runInitialize(options: AcpRpcOptions): Promise<acp.InitializeResponse> {
    this.assertOpen('initialize')
    this.assertNotAborted('initialize', options.signal)
    const timeoutMs = options.timeoutMs ?? this.initializeTimeoutMs
    try {
      // 竞速：握手 vs spawn 失败 vs 预算/中止（raceBudget）；对端立即退出则由 SDK 的
      // connection-closed rejection 进 catch 分类为 crash。
      const response = await this.raceBudget(
        'initialize',
        Promise.race([
          this.conn.agent.request('initialize', {
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: {
              ...(this.enablePlanUpdates ? { plan: {} } : {}),
              // The provider composition implements only ACP form elicitation.
              // Never advertise URL support without a safe host opener seam.
              ...(this.onElicitationRequest === undefined ? {} : { elicitation: { form: {} } }),
              ...(this.fileSystemHandlers === undefined ? {} : { fs: { readTextFile: true, writeTextFile: true } }),
              ...(this.terminalHandlers === undefined ? {} : { terminal: true }),
              ...(this.enableSessionCursors ? { session: { cursors: {} } } : {}),
              // Claude AIR uses its own lifecycle. Standard ACP subagents
              // also require session messages and child request ownership.
              ...(this.enableClaudeDraftSubagents
                ? {
                    _meta: {
                      jetbrains: {
                        air: {
                          version: 1,
                          capabilities: [CLAUDE_NATIVE_SUBAGENT_CAPABILITY],
                        },
                      },
                    },
                  }
                : {}),
            },
            clientInfo: this.clientInfo,
          }),
          this.process.failureArm,
        ]),
        options.signal,
        timeoutMs,
      )
      if (response.protocolVersion !== acp.PROTOCOL_VERSION)
        throw new AcpClientError(
          'protocol-error',
          `Unsupported ACP protocol version ${response.protocolVersion}. This client supports ${acp.PROTOCOL_VERSION}.`,
        )
      this.negotiated = response
      if (response.agentInfo?.name === '@agentclientprotocol/codex-acp' && response.agentCapabilities?.quota != null)
        this.quotaWindows = new PromptQuotaWindows()
      return response
    } catch (error: unknown) {
      const classified = await this.classify(error, 'initialize')
      // 启动失败拥有尚未公开的进程：拒绝前先拆除（照搬 subagent-acp 的启动回滚语义；
      // raceBudget 放弃臂已 poison 并后台发起 close，这里是同一幂等梯子）
      await this.close()
      throw classified
    }
  }

  private registerClientHandlers(app: acp.ClientApp): acp.ClientApp {
    app.onNotification('session/update', ({ params }) => this.deliverSessionNotification(params))
    app.onNotification('quota/status_update', ({ params }) => this.quotaWindows?.replace(params))
    // Codex can send both the standard and legacy notification on an account change.
    const invalidateQuota = () => this.quotaWindows?.invalidate()
    app.onNotification('auth/status_update', invalidateQuota)
    app.onNotification('_auth/status_update', () => undefined, invalidateQuota)
    return (
      app
        .onRequest('session/request_permission', ({ params, signal }) => {
          const cancelled: acp.RequestPermissionResponse = { outcome: { outcome: 'cancelled' } }
          const handler = this.onPermissionRequest
          if (handler === undefined) return cancelled
          return this.observePermissionCheck(
            params.sessionId,
            signal,
            () => handler(params, signal),
            cancelled,
            deliverPermissionResponse,
          )
        })
        // Elicitation is handled only when the full host broker + Remote + UI seam
        // is present; otherwise the standard decline response remains fail-closed.
        .onRequest('elicitation/create', ({ params, signal }) => {
          const sessionId = 'sessionId' in params && typeof params.sessionId === 'string' ? params.sessionId : undefined
          const handler = this.onElicitationRequest
          if (handler === undefined) return { action: 'decline' }
          return this.observePermissionCheck<acp.CreateElicitationResponse>(
            sessionId,
            signal,
            () => handler(params, signal),
            { action: 'decline' },
            (response, current) => (current() ? response : { action: 'cancel' }),
          )
        })
        .onRequest('fs/read_text_file', ({ params }) => {
          const handler = this.fileSystemHandlers?.readTextFile
          if (!this.hostOperationsAllowed() || handler === undefined)
            throw new Error('ACP fs/read_text_file is not available')
          const owner = this.promptOwner(params.sessionId)
          if (
            !this.stagingSessionIds.has(params.sessionId) &&
            !this.setupReadSessionIds.has(params.sessionId) &&
            !owner
          )
            throw new Error(
              `ACP fs/read_text_file rejected: session ${params.sessionId} has no active prompt generation`,
            )
          // Snapshot at admission, before the next notification can end the edit.
          const internal = internalFileRead(owner, params)
          return this.trackPromptHostOperation(params.sessionId, () =>
            internal ? handler(params, 'internal') : handler(params),
          )
        })
        .onRequest('fs/write_text_file', ({ params }) => {
          const handler = this.fileSystemHandlers?.writeTextFile
          if (!this.hostOperationsAllowed() || handler === undefined)
            throw new Error('ACP fs/write_text_file is not available')
          if (!this.promptOwner(params.sessionId))
            throw new Error(
              `ACP fs/write_text_file rejected: session ${params.sessionId} has no active prompt generation`,
            )
          return this.trackPromptHostOperation(params.sessionId, () => handler(params))
        })
        .onRequest('terminal/create', ({ params }) => {
          const handler = this.terminalHandlers?.createTerminal
          if (!this.hostOperationsAllowed() || handler === undefined)
            throw new Error('ACP terminal/create is not available')
          if (!this.promptOwner(params.sessionId))
            throw new Error(`ACP terminal/create rejected: session ${params.sessionId} has no active generation`)
          return this.trackPromptHostOperation(params.sessionId, () => handler(params))
        })
        .onRequest('terminal/output', ({ params }) => {
          const handler = this.terminalHandlers?.terminalOutput
          if (!this.hostOperationsAllowed() || handler === undefined)
            throw new Error('ACP terminal/output is not available')
          if (!this.activeSessionIds.has(params.sessionId))
            throw new Error(`ACP terminal/output rejected: session ${params.sessionId} is not owned by this connection`)
          return handler(params)
        })
        .onRequest('terminal/wait_for_exit', ({ params }) => {
          const handler = this.terminalHandlers?.waitForExit
          if (!this.hostOperationsAllowed() || handler === undefined)
            throw new Error('ACP terminal/wait_for_exit is not available')
          if (!this.activeSessionIds.has(params.sessionId))
            throw new Error(
              `ACP terminal/wait_for_exit rejected: session ${params.sessionId} is not owned by this connection`,
            )
          return handler(params)
        })
        .onRequest('terminal/kill', ({ params }) => {
          const handler = this.terminalHandlers?.killTerminal
          if (!this.hostOperationsAllowed() || handler === undefined)
            throw new Error('ACP terminal/kill is not available')
          if (!this.activeSessionIds.has(params.sessionId))
            throw new Error(`ACP terminal/kill rejected: session ${params.sessionId} is not owned by this connection`)
          return handler(params)
        })
        .onRequest('terminal/release', ({ params }) => {
          const handler = this.terminalHandlers?.releaseTerminal
          if (!this.hostOperationsAllowed() || handler === undefined)
            throw new Error('ACP terminal/release is not available')
          if (!this.activeSessionIds.has(params.sessionId))
            throw new Error(
              `ACP terminal/release rejected: session ${params.sessionId} is not owned by this connection`,
            )
          return handler(params)
        })
    )
  }

  private deliverSessionNotification(notification: AcpSessionNotification): void {
    const update = notification.update
    if (
      this.fileSystemHandlers &&
      (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update')
    ) {
      const tools = this.promptOwner(notification.sessionId)?.fileTools
      const { toolCallId, status, kind } = update
      if (tools && typeof toolCallId === 'string' && toolCallId) {
        if (status === 'completed' || status === 'failed') tools.delete(toolCallId)
        else if (kind === 'edit' || kind === 'move' || kind === 'delete') tools.set(toolCallId, 'edit')
        else if (kind === 'read' && !tools.has(toolCallId)) tools.set(toolCallId, 'read')
      }
    }
    for (const listener of this.updateListeners) {
      try {
        listener(notification)
      } catch {
        // Keep listener isolation, but expose one bounded diagnostic per
        // connection. Exception text may contain prompt or tool content.
        if (!this.listenerFailureReported) {
          this.listenerFailureReported = true
          try {
            this.onProcessWarn('ACP session/update listener failed; subsequent listeners were still notified')
          } catch {
            /* logging must not break notification delivery either */
          }
        }
      }
    }
  }

  private async rpc<T>(
    operation: string,
    call: (agent: acp.ClientContext) => Promise<T>,
    options: AcpRpcOptions = {},
    defaultTimeoutMs?: number,
  ): Promise<T> {
    this.assertNotPoisoned(operation)
    this.assertOpen(operation)
    this.assertInitialized(operation)
    this.assertNotAborted(operation, options.signal)
    try {
      return await this.raceBudget(
        operation,
        Promise.race([call(this.conn.agent), this.process.failureArm]),
        options.signal,
        options.timeoutMs ?? defaultTimeoutMs,
      )
    } catch (error: unknown) {
      // raceBudget 的放弃臂产物（AcpClientError）由 classify 原样透传
      throw await this.classify(error, operation)
    }
  }

  /**
   * RPC 预算竞速：底层 RPC promise vs 超时臂 vs 中止臂。超时/中止竞速胜出
   * 而底层 promise 未 settle = **放弃该 RPC** 被弃 promise 挂 noop catch（迟到
   * rejection 安全落地，不泄漏 unhandled），连接置 poison 并后台发起 close    * （不等它）。无预算且无 signal 时零开销直通。
   */
  private async raceBudget<T>(
    operation: string,
    attempt: Promise<T>,
    signal: AbortSignal | undefined,
    timeoutMs: number | undefined,
  ): Promise<T> {
    if (timeoutMs === undefined && signal === undefined) return await attempt
    let timer: ReturnType<typeof setTimeout> | undefined
    let onAbort: (() => void) | undefined
    const arms: Promise<never>[] = []
    if (timeoutMs !== undefined) {
      arms.push(
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            reject(
              new AcpClientError(
                'timeout',
                `ACP agent "${this.command}" did not answer ${operation} within ${String(timeoutMs)}ms`,
              ),
            )
          }, timeoutMs)
        }),
      )
    }
    if (signal !== undefined) {
      arms.push(
        new Promise<never>((_resolve, reject) => {
          onAbort = () => {
            reject(
              new AcpClientError(
                'aborted',
                `ACP ${operation} aborted by the caller; the in-flight RPC was abandoned and the connection is being torn down`,
              ),
            )
          }
          // 已中止的信号不回放 abort 事件——手动补触发（调用点 assertNotAborted 之后
          // 到本臂注册之间中止的竞态由这里兜住）
          if (signal.aborted) onAbort()
          else signal.addEventListener('abort', onAbort, { once: true })
        }),
      )
    }
    try {
      return await Promise.race([attempt, ...arms])
    } catch (error: unknown) {
      if (error instanceof AcpClientError) {
        // 本层放弃臂产物（底层 SDK 只产 RequestError/connection-closed，不产
        // AcpClientError）：放弃在飞 RPC —— noop catch 落地迟到 settle + poison
        void attempt.catch(() => {})
        this.poison(operation)
      }
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined && signal !== undefined) signal.removeEventListener('abort', onAbort)
    }
  }

  /**
   * connection poison：任何 RPC 因 timeout/abort 被放弃后，记录触发 op
   * 并后台发起拆除。一次性闩锁；crash（进程消亡后 RPC 本就 reject）不需要
   * poison 概念，close 已发起时也不重复置位。
   */
  private poison(operation: string): void {
    if (this.poisonedByOp !== undefined || this.isClosed) return
    this.poisonedByOp = operation
    // 后台拆除（不等）：被弃 RPC 的迟到响应可能与后续帧交错，协议状态不可证。
    // 梯子自身不抛（有界 waitForExit 兜底）；拆除告警由进程半的 onProcessWarn 承担
    void this.close().catch(() => {})
  }

  private assertNotPoisoned(operation: string): void {
    if (this.poisonedByOp !== undefined) {
      throw new AcpClientError(
        'protocol-error',
        `ACP connection to "${this.command}" is poisoned after an abandoned RPC (${this.poisonedByOp}); tearing down — retry on a fresh connection (refused ${operation})`,
      )
    }
  }

  /** 进场前已中止：不发帧直接拒（无 RPC 在飞，连接未污染、不 poison）。 */
  private assertNotAborted(operation: string, signal: AbortSignal | undefined): void {
    if (signal?.aborted === true) {
      throw new AcpClientError('aborted', `ACP ${operation} not dispatched: the caller signal is already aborted`)
    }
  }

  private assertOpen(operation: string): void {
    if (this.isClosed) {
      throw new Error(`AcpClientConnection.${operation}: connection is closed`)
    }
  }

  private assertInitialized(operation: string): void {
    if (this.negotiated === undefined) {
      throw new Error(`AcpClientConnection.${operation}: call initialize() first`)
    }
  }

  /** 把任意 thrown 值分类为结构化错误；已是 AcpClientError 的原样透传。 */
  private async classify(error: unknown, operation: string): Promise<Error> {
    if (error instanceof AcpClientError) return error
    // Linux can close stdout before publishing its bootstrap's launch error.
    // Harvest the outcome before deciding whether this was startup or a crash.
    const closed =
      !this.process.isClosing &&
      (this.process.exited !== null || isConnectionClosedError(error) || error instanceof acp.MessageTooLargeError)
    const exit = closed ? await this.process.harvestExit() : undefined
    if (closed) {
      // A broken protocol stream is unusable even when the OS process remains
      // alive and has not settled handle.done. Mark it closed and reclaim the
      // managed range so owners cannot mistake it for a reusable connection.
      void this.close().catch(() => {})
    }
    if (this.negotiated === undefined && this.process.spawnFailure !== undefined) {
      return new AcpClientError('spawn-failure', this.spawnFailureMessage(), { cause: this.process.spawnFailure })
    }
    if (this.process.failure !== undefined) {
      void this.close().catch(() => {})
      return new AcpClientError(
        'crash',
        `ACP subprocess provider failed during ${operation}; managed-range cleanup is required`,
        { cause: this.process.failure },
      )
    }
    if (error instanceof acp.RequestError) {
      const reason = classifyRequestError(error, this.negotiated?.agentInfo?.name)
      if (reason === 'auth_required') {
        this.quotaWindows?.invalidate()
        return new AcpClientError(
          'auth_required',
          `ACP agent "${this.command}" requires authentication (${operation}); sign in with the agent's own tooling or explicitly configure its required credentials in the ACP profile Connection settings. Parent KEY/TOKEN/SECRET/PASSWORD variables are not inherited`,
          operation === 'session/new' ? {} : { cause: error },
        )
      }
      if (reason === 'resource-exhausted') {
        return new AcpClientError(
          'resource-exhausted',
          `ACP agent "${this.command}" rejected ${operation}: ${requestFailureMessage(error, 'ACP_RESOURCE_EXHAUSTED', false, { peer: this.negotiated?.agentInfo?.name }).slice(0, 768)} (JSON-RPC code ${String(error.code)})`,
          { cause: error, quotaWindow: operation === 'session/prompt' ? this.quotaWindows?.match(error) : undefined },
        )
      }
      return new AcpClientError(
        'protocol-error',
        `ACP agent "${this.command}" rejected ${operation}${isRetryableAcpSessionLock(error) ? ': session_locked' : ''} (JSON-RPC code ${String(error.code)})`,
        { cause: error, providerCode: reason },
      )
    }
    if (closed) {
      const stderrTail = this.process.stderrLines().slice(-5)
      // Only a closed transport can resume on a fresh user message. Keep frame limits explicit.
      const details = {
        exit,
        stderrTail,
        cause: new Error(this.crashMessage(operation, exit, stderrTail), { cause: error }),
      }
      if (error instanceof acp.MessageTooLargeError)
        return new AcpClientError(
          'crash',
          `The Agent response exceeded the incoming message limit (${String(error.maxMessageBytes)} bytes). The connection closed.`,
          details,
        )
      return new AcpDisconnectedError(details)
    }
    return new AcpClientError('protocol-error', `ACP ${operation} failed without a valid response`, { cause: error })
  }

  private spawnFailureMessage(): string {
    const code = (this.process.spawnFailure as { code?: unknown } | undefined)?.code
    if (code === 'ENOENT') {
      return `ACP agent command not found: "${this.command}" (spawn ENOENT); check the provider command/args setting`
    }
    return `failed to spawn ACP agent "${this.command}": ${this.process.spawnFailure?.message ?? 'unknown error'}`
  }

  private crashMessage(operation: string, exit: AcpProcessExit | undefined, stderrTail: string[]): string {
    const fact =
      exit === undefined
        ? 'exit status unknown'
        : `exit code ${String(exit.code ?? 'none')}, signal ${exit.signal ?? 'none'}`
    const base = `ACP agent "${this.command}" disconnected during ${operation} (${fact})`
    return stderrTail.length === 0
      ? base
      : `${base}\nagent stderr (last ${String(stderrTail.length)} lines):\n${stderrTail.join('\n')}`
  }
}
