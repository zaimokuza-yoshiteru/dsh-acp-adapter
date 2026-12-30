/** Validated Agent configuration shared by Loader and the ACP settings editor. */
import { createHmac, randomBytes } from 'node:crypto'
import z from './config-schema.ts'
import type { Volatile } from '@deepseek-ai/cordis'
import {
  ACP_AGENT_IDS,
  ACP_AGENT_ID_PATTERN,
  acpRouteId,
  effectiveRuntimeOf,
} from '../../domain/session/agent-config.ts'
import type { AcpAgentConfig, AcpAgentId, AcpConfiguredRuntime } from '../../domain/session/agent-config.ts'
import { DEFAULT_DEVIN_REVIEW_MODEL, isDevinReviewModel } from '../../contract/devin-review.ts'
import { validExecutableCommand } from '../../contract/agent-config.ts'
import { accountUsageLinks, accountUsageProvider, supportsCustomAccountRefresh } from '../../contract/account-usage.ts'
import {
  ACP_CONFIG_IDENTIFIER_MAX,
  isReasoningModelId,
  isReasoningPreferenceId,
} from '../../contract/config-options.ts'
import {
  isNativeFileWorkspace,
  isDelegationInteraction,
  nativeFileToolNames,
  type DelegationInteraction,
} from '../../contract/delegation.ts'

import type { ApprovalReviewSelection, ReviewHighRiskAction } from '../../contract/approval-review.ts'
import { isReviewModelId, nativeReviewProvider } from '../../contract/review-source.ts'
import { isOpenCodeReviewModel } from '../../contract/opencode-review.ts'
import { isOpenCodeProjectTool, supportsOpenCodeProjectTools } from '../../contract/opencode-project-tools.ts'

export interface AcpSettings {
  delegationInteraction?: DelegationInteraction
  followParentMode?: boolean
  agents: Record<string, AcpAgentConfig>
  aiApproval: boolean
  createAgentSessionTool?: boolean
  handoffHistoryTool?: boolean
  expandAgentSettings?: boolean
  highRiskAction?: ReviewHighRiskAction
  devinReviewModel: string
  reviewSelection?: ApprovalReviewSelection
}
export interface Config {
  delegationInteraction?: Volatile<DelegationInteraction | undefined>
  followParentMode?: Volatile<boolean | undefined>
  agents: Volatile<Record<string, AcpAgentConfig>>
  aiApproval: Volatile<boolean>
  createAgentSessionTool?: Volatile<boolean | undefined>
  handoffHistoryTool?: Volatile<boolean | undefined>
  expandAgentSettings?: Volatile<boolean | undefined>
  highRiskAction?: Volatile<ReviewHighRiskAction | undefined>
  devinReviewModel: Volatile<string>
  reviewSelection?: Volatile<ApprovalReviewSelection | undefined>
}
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const proto: unknown = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

/** Validate one agent entry; unknown keys are dropped (schemastery strip semantics). */
function agentConfigOf(id: string, raw: unknown): AcpAgentConfig {
  if (!ACP_AGENT_ID_PATTERN.test(id)) {
    throw new TypeError(
      `dsh-acp settings: agent id "${id}" must match ${String(ACP_AGENT_ID_PATTERN)} (it becomes LLM route "${acpRouteId(id)}")`,
    )
  }
  if (!isPlainObject(raw)) throw new TypeError(`dsh-acp settings: agents.${id} must be an object`)
  const name = raw['name']
  if (typeof name !== 'string' || name.length === 0) {
    throw new TypeError(`dsh-acp settings: agents.${id}.name must be a non-empty string`)
  }
  const command = raw['command']
  if (typeof command !== 'string' || command.length === 0) {
    throw new TypeError(`dsh-acp settings: agents.${id}.command must be a non-empty string`)
  }
  if (!validExecutableCommand(command)) {
    throw new TypeError(
      `dsh-acp settings: agents.${id}.command must be an executable name or path without control characters; enter paths directly without surrounding quotes and put arguments in "args"`,
    )
  }
  const args = raw['args'] ?? []
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) {
    throw new TypeError(`dsh-acp settings: agents.${id}.args must be an array of strings`)
  }
  const env = raw['env'] ?? {}
  if (!isPlainObject(env) || !Object.values(env).every((value) => typeof value === 'string')) {
    throw new TypeError(`dsh-acp settings: agents.${id}.env must be a map of string values`)
  }
  const defaultReasoningEffort = raw['defaultReasoningEffort']
  if (defaultReasoningEffort !== undefined && !isReasoningPreferenceId(defaultReasoningEffort))
    throw new TypeError(`dsh-acp settings: agents.${id}.defaultReasoningEffort must be an effort ID`)
  const defaults = raw['modelDefaultReasoningEfforts']
  if (
    defaults !== undefined &&
    (!isPlainObject(defaults) ||
      !Object.entries(defaults).every(
        ([model, effort]) => isReasoningModelId(model) && isReasoningPreferenceId(effort),
      ))
  )
    throw new TypeError(`dsh-acp settings: agents.${id}.modelDefaultReasoningEfforts must map model IDs to effort IDs`)
  const openCodeReviewModel = raw['openCodeReviewModel']
  if (openCodeReviewModel !== undefined && openCodeReviewModel !== '' && !isOpenCodeReviewModel(openCodeReviewModel))
    throw new TypeError('dsh-acp settings: invalid OpenCode reviewer model ID')
  const loginHint = raw['loginHint']
  const delegatedMode = raw['delegatedMode']
  if (
    delegatedMode !== undefined &&
    (typeof delegatedMode !== 'string' || !delegatedMode.trim() || delegatedMode.length > ACP_CONFIG_IDENTIFIER_MAX)
  )
    throw new TypeError('dsh-acp settings: invalid delegated Agent mode')
  const allowUnobservedRestoredWrites = raw['allowUnobservedRestoredWrites']
  if (allowUnobservedRestoredWrites !== undefined && typeof allowUnobservedRestoredWrites !== 'boolean')
    throw new TypeError(`dsh-acp settings: agents.${id}.allowUnobservedRestoredWrites must be a boolean`)
  const nativeFileTools = raw['nativeFileTools']
  if (
    nativeFileTools !== undefined &&
    (!Array.isArray(nativeFileTools) ||
      !nativeFileTools.every((tool) => nativeFileToolNames.some((name) => name === tool)))
  )
    throw new TypeError('dsh-acp settings: invalid native file tool selection')
  const nativeFileWorkspaces = raw['nativeFileWorkspaces']
  if (
    nativeFileWorkspaces !== undefined &&
    (!Array.isArray(nativeFileWorkspaces) || !nativeFileWorkspaces.every(isNativeFileWorkspace))
  )
    throw new TypeError('dsh-acp settings: native file workspaces must be absolute directory paths')
  if (loginHint !== undefined && typeof loginHint !== 'string') {
    throw new TypeError(`dsh-acp settings: agents.${id}.loginHint must be a string`)
  }
  // 边界：runtime 是专有行为绑定，只收已声明的合法值——非法值拒绝写入
  // （普通 profile 不允许拼出宿主 path/env ref，也不允许指定未知的 runtime）
  const catalogId = raw['catalogId']
  if (catalogId !== undefined && (typeof catalogId !== 'string' || !ACP_AGENT_ID_PATTERN.test(catalogId))) {
    throw new TypeError(`dsh-acp settings: agents.${id}.catalogId must be a registry identifier`)
  }
  const runtime = raw['runtime']
  if (runtime !== undefined && runtime !== 'kimi' && !ACP_AGENT_IDS.includes(runtime as AcpAgentId)) {
    throw new TypeError(
      `dsh-acp settings: agents.${id}.runtime must be one of ${ACP_AGENT_IDS.map((value) => JSON.stringify(value)).join(', ')} (it binds the profile to a specialized runtime)`,
    )
  }
  const autoRefreshAccount = raw['autoRefreshAccount']
  if (autoRefreshAccount !== undefined && typeof autoRefreshAccount !== 'boolean')
    throw new TypeError(`dsh-acp settings: agents.${id}.autoRefreshAccount must be a boolean`)
  const openCodeProjectTools = raw['openCodeProjectTools']
  if (openCodeProjectTools !== undefined) {
    if (!Array.isArray(openCodeProjectTools) || !openCodeProjectTools.every(isOpenCodeProjectTool))
      throw new TypeError(
        'dsh-acp settings: OpenCode project tools require an absolute directory and an exact tool name',
      )
    if (
      openCodeProjectTools.length > 0 &&
      !supportsOpenCodeProjectTools(id, {
        command,
        args,
        ...(runtime !== undefined && { runtime: runtime as AcpConfiguredRuntime }),
      })
    )
      throw new TypeError('dsh-acp settings: project tool permissions require a direct opencode acp launcher')
  }
  const config: AcpAgentConfig = {
    name,
    command,
    ...(openCodeProjectTools?.length && {
      openCodeProjectTools: openCodeProjectTools.map(({ directory, tool }) => ({ directory, tool })),
    }),
    ...(defaultReasoningEffort !== undefined && { defaultReasoningEffort }),
    ...(defaults &&
      Object.keys(defaults).length && { modelDefaultReasoningEfforts: { ...defaults } as Record<string, string> }),
    ...(delegatedMode !== undefined && { delegatedMode }),
    ...(nativeFileWorkspaces !== undefined && { nativeFileWorkspaces: [...new Set<string>(nativeFileWorkspaces)] }),
    ...(allowUnobservedRestoredWrites !== undefined && { allowUnobservedRestoredWrites }),
    ...(nativeFileTools !== undefined && {
      nativeFileTools: nativeFileToolNames.filter((name) => nativeFileTools.includes(name)),
    }),
    ...(openCodeReviewModel === undefined ? {} : { openCodeReviewModel }),
    args: [...args] as string[],
    env: { ...env } as Record<string, string>,
    ...(loginHint === undefined ? {} : { loginHint }),
    ...(runtime === undefined ? {} : { runtime: runtime as AcpConfiguredRuntime }),
    ...(catalogId === undefined ? {} : { catalogId }),
  }
  if (autoRefreshAccount === true && supportsCustomAccountRefresh(id, config)) config.autoRefreshAccount = true
  return config
}

/**
 * （ 内置 runtime 唯一性）内置 runtime singleton 的跨条目校验：每个内置 runtime
 * （devin/codex/claude/codebuddy/antigravity）至多一个 profile。生效绑定 = 显式 `runtime`
 * 字段优先，缺席时按 agent id 回退（与 effectiveRuntimeOf 同口径）。重复的
 * 内置 runtime 会让安装检查、模型目录与会话恢复无法稳定指向唯一配置，
 * 因此必须拒绝。
 * 无 runtime 身份的 generic profile 不受限（多实例靠稳定 profile id 区分）。
 * 错误点名已有 profile（id + 显示名），不自动覆盖/删除——绕过 UI 直写
 * settings 同样被本闸拒绝。
 */
function assertSingletonRuntimes(agents: Record<string, AcpAgentConfig>): void {
  const bound = new Map<AcpAgentId, string>()
  for (const [id, config] of Object.entries(agents)) {
    const runtime = effectiveRuntimeOf(id, config)
    if (runtime === undefined) continue
    const existing = bound.get(runtime)
    if (existing !== undefined) {
      throw new TypeError(
        `dsh-acp settings: agents.${id} duplicates the built-in runtime "${runtime}" already bound by agents.${existing} ("${agents[existing]?.name ?? existing}"); a built-in runtime is a singleton — edit the existing profile instead`,
      )
    }
    bound.set(runtime, id)
  }
}

/**
 * Validating resolver for the `dsh-acp` namespace: an absent section resolves
 * to zero agents; an invalid one throws, which is how the settings service
 * refuses the write (or keeps the last good value on an external edit).
 */
export const acpSettingsSchema: ((value: unknown) => AcpSettings) & { toJSON(): unknown } = Object.assign(
  (value: unknown): AcpSettings => {
    if (value === undefined) value = {}
    if (!isPlainObject(value))
      throw new TypeError('dsh-acp settings: the section must be an object with an "agents" map')
    // Only the shared opt-in authorizes review across Agents.
    const aiApproval = value['aiApproval'] === undefined ? false : value['aiApproval']
    if (typeof aiApproval !== 'boolean') throw new TypeError('dsh-acp settings: "aiApproval" must be a boolean')
    const createAgentSessionTool = value['createAgentSessionTool']
    const delegationInteraction = value['delegationInteraction']
    const followParentMode = value['followParentMode']
    if (delegationInteraction !== undefined && !isDelegationInteraction(delegationInteraction))
      throw new TypeError('dsh-acp settings: invalid delegation interaction')
    if (followParentMode !== undefined && typeof followParentMode !== 'boolean')
      throw new TypeError('dsh-acp settings: followParentMode must be a boolean')
    const handoffHistoryTool = value['handoffHistoryTool']
    if (createAgentSessionTool !== undefined && typeof createAgentSessionTool !== 'boolean')
      throw new TypeError('dsh-acp settings: "createAgentSessionTool" must be a boolean')
    if (handoffHistoryTool !== undefined && typeof handoffHistoryTool !== 'boolean')
      throw new TypeError('dsh-acp settings: "handoffHistoryTool" must be a boolean')
    const expandAgentSettings = value['expandAgentSettings']
    if (expandAgentSettings !== undefined && typeof expandAgentSettings !== 'boolean')
      throw new TypeError('dsh-acp settings: "expandAgentSettings" must be a boolean')
    const highRiskAction = value['highRiskAction']
    if (highRiskAction !== undefined && highRiskAction !== 'ask' && highRiskAction !== 'deny')
      throw new TypeError('dsh-acp settings: invalid high-risk approval action')
    const devinReviewModel =
      value['devinReviewModel'] === undefined ? DEFAULT_DEVIN_REVIEW_MODEL : value['devinReviewModel']
    if (!isDevinReviewModel(devinReviewModel)) throw new TypeError('dsh-acp settings: invalid Devin reviewer model ID')
    const selection = value['reviewSelection']
    let reviewSelection: ApprovalReviewSelection | undefined
    if (selection !== undefined) {
      if (
        !isPlainObject(selection) ||
        typeof selection.profileId !== 'string' ||
        (!ACP_AGENT_ID_PATTERN.test(selection.profileId) && !nativeReviewProvider(selection.profileId)) ||
        typeof selection.identity !== 'string' ||
        !/^[a-f0-9]{16}$/.test(selection.identity) ||
        (selection.includeClaude !== undefined && typeof selection.includeClaude !== 'boolean') ||
        !isReviewModelId(selection.model)
      )
        throw new TypeError('dsh-acp settings: invalid review model selection')
      reviewSelection = {
        profileId: selection.profileId,
        model: selection.model,
        identity: selection.identity,
        ...(selection.includeClaude === true && { includeClaude: true }),
      }
    }
    const rawAgents = value['agents'] ?? {}
    if (!isPlainObject(rawAgents)) throw new TypeError('dsh-acp settings: "agents" must be a map of agent id → config')
    const agents: Record<string, AcpAgentConfig> = {}
    for (const [id, raw] of Object.entries(rawAgents)) agents[id] = agentConfigOf(id, raw)
    assertSingletonRuntimes(agents)
    return {
      agents,
      aiApproval,
      ...(delegationInteraction !== undefined && { delegationInteraction }),
      ...(followParentMode !== undefined && { followParentMode }),
      ...(createAgentSessionTool !== undefined && { createAgentSessionTool }),
      ...(handoffHistoryTool !== undefined && { handoffHistoryTool }),
      ...(expandAgentSettings !== undefined && { expandAgentSettings }),
      ...(highRiskAction && { highRiskAction }),
      devinReviewModel,
      ...(reviewSelection && { reviewSelection }),
    }
  },
  { toJSON: () => SettingsSchema.toJSON() },
)

const AgentSchema = z.object({
  name: z.string().required(),
  command: z.string().required(),
  args: z.array(z.string()).default([]),
  // Both the boot/live module graph and settings.describe walk this role. Arbitrary
  // variable names (including paths, JSON and proxy URLs) can carry credentials.
  env: z.dict(z.string().role('secret')).default({}),
  loginHint: z.string(),
  autoRefreshAccount: z.boolean(),
  catalogId: z.string(),
  defaultReasoningEffort: z.string(),
  modelDefaultReasoningEfforts: z.union([z.dict(z.string())]),
  openCodeReviewModel: z.string(),
  openCodeProjectTools: z.union([z.array(z.object({ directory: z.string().required(), tool: z.string().required() }))]),
  delegatedMode: z.string(),
  allowUnobservedRestoredWrites: z.boolean(),
  nativeFileWorkspaces: z.union([z.array(z.string())]),
  nativeFileTools: z.union([z.array(z.union(nativeFileToolNames.map((name) => z.const(name))))]),
  // The business validator accepts active identities and one retained retirement marker.
  // Do not expose the retired marker as a selectable runtime in a native enum.
  runtime: z.string(),
})
const AgentsSchema = z.dict(AgentSchema)
const HighRiskActionSchema = z.union([z.const('deny'), z.const('ask')])
const DelegationInteractionSchema = z.union([z.const('members'), z.const('interactive'), z.const('team')])
// An absent object must stay absent for existing configurations. A bare object schema
// would materialize an empty object and require its fields even before the user opts in.
const ReviewSelectionSchema = z.union([
  z.object({
    profileId: z.string().required(),
    model: z.string().required(),
    identity: z.string().required(),
    includeClaude: z.boolean(),
  }),
])
const SettingsSchema = z.object({
  delegationInteraction: DelegationInteractionSchema,
  followParentMode: z.boolean(),
  agents: AgentsSchema.default({}),
  reviewSelection: ReviewSelectionSchema,
  aiApproval: z.boolean().default(false),
  createAgentSessionTool: z.boolean().default(true),
  handoffHistoryTool: z.boolean().default(true),
  expandAgentSettings: z.boolean(),
  highRiskAction: HighRiskActionSchema,
  devinReviewModel: z.string().default(DEFAULT_DEVIN_REVIEW_MODEL),
})
/** Native volatile fields; Loader validates before publishing an atomic live update. */
const NativeConfig = z.object({
  accountPolicies: z
    .union([
      z.dict(
        z.object({ query: z.boolean(), refresh: z.boolean(), sites: z.array(z.string()), envRevision: z.string() }),
      ),
    ])
    .volatile(),
  delegationInteraction: DelegationInteractionSchema.volatile(),
  followParentMode: z.boolean().volatile(),
  agents: AgentsSchema.default({}).volatile(),
  reviewSelection: ReviewSelectionSchema.volatile(),
  aiApproval: z.boolean().default(false).volatile(),
  createAgentSessionTool: z.boolean().default(true).volatile(),
  handoffHistoryTool: z.boolean().default(true).volatile(),
  expandAgentSettings: z.boolean().volatile(),
  highRiskAction: HighRiskActionSchema.volatile(),
  devinReviewModel: z.string().default(DEFAULT_DEVIN_REVIEW_MODEL).volatile(),
})
// Compare hidden values within one Host lifetime and profile only. A plain
// digest would let a reader guess short values offline. Keep the key in memory.
const environmentKey = randomBytes(32)

// A redacted environment is indistinguishable from an empty one to the Client.
// Publish only the decisions needed to avoid offering an ineligible account query
// or a public CodeBuddy portal for a managed deployment. Never trust a stored hint.
function liveSettings(value: unknown) {
  const settings = acpSettingsSchema(value)
  const accountPolicies: Record<string, { query: boolean; refresh: boolean; sites: string[]; envRevision: string }> = {}
  for (const [id, agent] of Object.entries(settings.agents)) {
    if (!Object.keys(agent.env).length) continue
    accountPolicies[id] = {
      envRevision: createHmac('sha256', environmentKey)
        .update(JSON.stringify([id, agent.env]))
        .digest('base64url'),
      query: !!accountUsageProvider(id, agent),
      refresh: supportsCustomAccountRefresh(id, agent),
      sites: accountUsageLinks(id, agent).map(({ site }) => site),
    }
  }
  return { ...settings, ...(Object.keys(accountPolicies).length && { accountPolicies }) }
}

// Business validation belongs to Loader, not to a serialized browser callback.
// Keep the native schema/prototype intact so forms can rehydrate its plain JSON.
export const Config = new Proxy(NativeConfig, {
  get(target, key, receiver) {
    if (key !== '~standard') return Reflect.get(target, key, receiver)
    return {
      ...target['~standard'],
      validate(value: unknown) {
        return target['~standard'].validate(liveSettings(value))
      },
    }
  },
  apply(target, thisArg, args: Parameters<typeof NativeConfig>) {
    const validated = liveSettings(args[0])
    return Reflect.apply(target, thisArg, [validated, args[1]])
  },
}) as unknown as z<unknown, Config>
export type AcpSettingsSchema = typeof acpSettingsSchema
