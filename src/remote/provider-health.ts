/** Public provider status and the additional diagnostics visible to Host settings managers. */
import { optionsForModel, reasoningChoices, type ModelOptions } from '../domain/session/acp-config-options.ts'
import { isReasoningModelId, isReasoningPreferenceId } from '../contract/config-options.ts'
import type { AcpReasoningGroup } from '../contract/remote.ts'
import type * as acp from '@agentclientprotocol/sdk'
import type { AcpAuthMethod, AcpCapabilityFacts, AcpProbeCleanupView, AcpProviderHealth } from '../contract/remote.ts'
import { acpModelSelection } from '../contract/model-selection.ts'
import { acpCapabilityMatrix } from '../domain/policy/capability-matrix.ts'
import { acpVersionCompatibility } from '../domain/session/agent-config.ts'
import { publicAcpErrorMessage } from '../protocol/v1/errors.ts'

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
    | (ModelOptions & {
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
      })
    | {
        readonly kind: 'error'
        readonly failureKind: string
        readonly personalOAuth?: boolean
        readonly error: { readonly message: string }
        /** probe 失败阶段（未标记时 health 行归 null）。 */
        readonly probePhase?: 'initialize' | 'session' | undefined
      }
}

// A session-wide list can apply to thousands of models. Project it only once.
export function reasoningGroups(result: Extract<AcpProbeSnapshotLike['result'], { kind: 'ok' }>): AcpReasoningGroup[] {
  const groups = new Map<
    NonNullable<ModelOptions['configOptions']>,
    {
      models: { id: string; name: string }[]
      efforts: { id: string; name: string }[]
    }
  >()
  for (const model of result.models) {
    const selected = acpModelSelection(model.id)
    if (selected.kind !== 'declared-model' || !isReasoningModelId(selected.value)) continue
    const options = optionsForModel(result, model.id)
    if (!options) continue
    let group = groups.get(options)
    if (!group) {
      const efforts =
        reasoningChoices(options)
          ?.entries.filter((entry) => isReasoningPreferenceId(entry.value))
          .map((entry) => ({ id: entry.value, name: entry.name })) ?? []
      group = { models: [], efforts }
      groups.set(options, group)
    }
    if (group.efforts.length) group.models.push({ id: selected.value, name: model.name || selected.value })
  }
  return [...groups.values()].filter((group) => group.models.length)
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

// A peer may be granted the health endpoint independently of Host settings.
export function sharedProviderStatus(row: AcpProviderHealth): AcpProviderHealth {
  const probe = row.probe
  return {
    id: row.id,
    name: row.name,
    command: '',
    args: [],
    loginHint: null,
    executable: row.executable,
    version: null,
    state: row.state,
    ...(row.checking && { checking: true as const }),
    ...(row.unavailableReason && { unavailableReason: row.unavailableReason }),
    probe:
      probe.status === 'ok'
        ? { ...probe, authMethods: null, agentInfo: null, cleanup: null }
        : probe.status === 'error'
          ? { ...probe, message: 'Agent check failed.' }
          : probe,
  }
}

export function probeRow(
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
    ...(result.personalOAuth !== undefined && { personalOAuth: result.personalOAuth }),
    message: publicAcpErrorMessage(result.error.message),
    phase: result.probePhase ?? null,
  }
}
