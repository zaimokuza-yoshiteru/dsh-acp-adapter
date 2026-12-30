import { acpCanonicalHash16, isPlainObject, stableStringify } from './sidecar-values.ts'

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
  /** Verified absolute AIR turn count and prefix hash at native child creation. */
  readonly antigravityInheritedPrefix?: string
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
  explicitRetry?: 'retry-original',
): boolean {
  if (state === undefined) return disconnectedDispatchKey === undefined
  if (state.dshSessionId !== id || state.lastUserAction === 'rebind-blank') return false
  if (disconnectedDispatchKey !== undefined)
    return (
      (hasReconnectableDispatch(state) ||
        (explicitRetry === 'retry-original' &&
          state.kind === 'outcome-unknown' &&
          state.cause === 'dispatch-unconfirmed')) &&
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

/** A validated binding and the DSH session that owns its row. */
export interface AcpBoundSessionBinding {
  readonly dshSessionId: string
  readonly binding: AcpBindingRecord
}

export function toRecoveryState(raw: unknown): AcpRecoveryState | undefined {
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

/**
 * binding data 的 全字段语义校验 + 窄化（门槛见模块注释「binding 语义
 * 门槛」）；任何字段违例 → `undefined`（该记录按不可用 binding 处理）。
 */
export function toBindingRecord(time: number, raw: unknown): AcpBindingRecord | undefined {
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
  const inherited = raw.antigravityInheritedPrefix
  if (inherited !== undefined && (typeof inherited !== 'string' || !/^([1-9]\d{0,3}):[a-f0-9]{64}$/.test(inherited)))
    return undefined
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
    ...(inherited !== undefined && { antigravityInheritedPrefix: inherited }),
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
