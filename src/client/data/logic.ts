/**
 * Pure settings-panel validation and defensive Remote payload decoding.
 *
 * No DOM, fetch, React, or Host implementation imports. Profile identities and
 * wire shapes follow the shared browser-safe contracts; decoders reject
 * malformed payloads before they reach the view.
 * @module @zaimokuza/dsh-acp-adapter/client/logic
 */

import { hasPlainPrototype } from '@deepseek-ai/dsh-util-values'
import {
  isNativeFileWorkspace,
  type DelegationInteraction,
  type NativeFileToolName,
} from '../../contract/delegation.ts'
import { isReviewModelId, isNativeReviewCatalog } from '../../contract/review-source.ts'
import type { ApprovalReviewSelection, ReviewHighRiskAction } from '../../contract/approval-review.ts'
import { isReasoningModelId, isReasoningPreferenceId } from '../../contract/config-options.ts'
import { supportsCustomAccountRefresh } from '../../contract/account-usage.ts'
import { antigravityCliLoginHint, catalogEntryOf } from './catalog.ts'
import { DEFAULT_DEVIN_REVIEW_MODEL, isDevinReviewModel } from '../../contract/devin-review.ts'
import { isOpenCodeReviewModel } from '../../contract/opencode-review.ts'
import {
  isOpenCodeProjectToolName,
  supportsOpenCodeProjectTools,
  type OpenCodeProjectTool,
} from '../../contract/opencode-project-tools.ts'

// Shared profile shape and runtime binding rules; no imports of host implementations.

import {
  ACP_AGENT_ID_PATTERN,
  ACP_SETTINGS_NS,
  effectiveRuntimeOf,
  catalogIdOf,
  validExecutableCommand,
} from '../../contract/agent-config.ts'
import type { AcpAgentConfig as AgentConfig, AcpConfiguredRuntime } from '../../contract/agent-config.ts'
import type { SettingsNamespaceView } from '@deepseek-ai/dsh-settings/types'
import { ACP_AGENT_CONFIG_STATES } from '../../contract/remote.ts'
import type { AcpAgentConfigState, AcpReasoningGroup } from '../../contract/remote.ts'
export { ACP_AGENT_ID_PATTERN, ACP_SETTINGS_NS, effectiveRuntimeOf } from '../../contract/agent-config.ts'
export type { AcpAgentConfigState } from '../../contract/remote.ts'

/** The native form never includes stored values. The revision also covers
 * same-key rotations that cannot be detected by comparing the visible fields. */
export interface AcpAgentConfig extends AgentConfig {
  readonly savedEnv?: { readonly keys: readonly string[]; readonly revision: string }
  readonly accountPolicy?: { readonly query: boolean; readonly refresh: boolean; readonly sites: readonly string[] }
}

/** Resolved `dsh-acp-adapter` settings section. */
export interface AcpSettings {
  agents: Record<string, AcpAgentConfig>
  accountPolicies?: Record<string, NonNullable<AcpAgentConfig['accountPolicy']> & { readonly envRevision: string }>
  aiApproval?: boolean
  delegationInteraction?: DelegationInteraction
  followParentMode?: boolean
  createAgentSessionTool?: boolean
  handoffHistoryTool?: boolean
  expandAgentSettings?: boolean
  highRiskAction?: ReviewHighRiskAction
  reviewSelection?: ApprovalReviewSelection
  devinReviewModel?: string
}

/** Env var name: POSIX shell identifier. */
export const ACP_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/

function isPlainObject(value: unknown): value is Record<string, unknown> {
  // Isolated clients receive RPC records from the parent document's JavaScript realm.
  return hasPlainPrototype(value) && !Array.isArray(value)
}

// ---------- Editor drafts: staged text parsed only on save ----------

/** The agent editor's staged text: what is on screen is exactly what a save parses. */
export interface AgentDraft {
  autoRefreshAccount?: boolean
  defaultReasoningEffort?: string
  reasoningOverrides?: { model: string; effort: string }[]
  openCodeProjectTools?: OpenCodeProjectTool[]
  delegatedMode?: string
  allowUnobservedRestoredWrites?: boolean
  nativeFileTools?: NativeFileToolName[]
  nativeFileWorkspacesText?: string
  id: string
  name: string
  command: string
  /** One argument per line. */
  argsText: string
  /** Only new assignments, one KEY=VALUE per line. */
  envText: string
  loginHint: string
  /** Retain by default. Only a Remove action authorizes deleting a saved key. */
  savedEnvKeys?: readonly string[]
  removedEnvKeys?: readonly string[]
  savedEnvRevision?: string
  /**
   * 存量 agent 的 runtime 绑定（边界）原样过站：编辑器不暴露本
   * 字段，但保存时必须挂回——否则面板保存会静默解除 runtime 绑定。
   * 仅「编辑存量 agent 且其配置带 runtime」路径携带本字段。
   */
  runtime?: AcpConfiguredRuntime
  catalogId?: string
}

/** A blank draft for the manual-add flow. */
export function emptyDraft(): AgentDraft {
  return { id: '', name: '', command: '', argsText: '', envText: '', loginHint: '' }
}

/** Display-only guidance: preserve saved hints and fall back to catalog metadata. */
export function agentLoginHint(
  id: string,
  config: Pick<AcpAgentConfig, 'runtime' | 'catalogId' | 'loginHint'> &
    Partial<Pick<AcpAgentConfig, 'command' | 'args'>>,
): string | undefined {
  return (
    config.loginHint?.trim() ||
    antigravityCliLoginHint(config.command, config.args, effectiveRuntimeOf(id, config) === 'antigravity') ||
    catalogEntryOf(catalogIdOf(id, config))?.loginHint
  )
}

/**
 * Seed the editor from a catalog entry（add-menu 按 {@link catalogEntries}
 * 逐条渲染；catalog 条目来自 data/catalog.ts，见该模块头注释）。未知 id
 * 返回 undefined——菜单只从列表渲染，正常不可达；调用方据此不打开编辑器。
 */
export function draftFromCatalogEntry(entryId: string): AgentDraft | undefined {
  const entry = catalogEntryOf(entryId)
  if (entry === undefined) return undefined
  return {
    id: entry.id,
    name: entry.name,
    command: entry.command,
    argsText: formatArgsText(entry.args),
    envText: formatEnvText(entry.env),
    loginHint: entry.loginHint ?? '',
    catalogId: entry.id,
    ...(entry.runtime === undefined ? {} : { runtime: entry.runtime }),
  }
}

/** Seed the editor from a stored agent (the row's 编辑 button)。 */
export function draftFromAgent(id: string, config: AcpAgentConfig): AgentDraft {
  const keys = config.savedEnv?.keys ?? Object.keys(config.env)
  return {
    id,
    name: config.name,
    ...(config.autoRefreshAccount === true && supportsCustomAccountRefresh(id, config) && { autoRefreshAccount: true }),
    ...(config.catalogId === undefined &&
    (effectiveRuntimeOf(id, config) !== undefined || catalogEntryOf(id) === undefined)
      ? {}
      : { catalogId: catalogIdOf(id, config) }),
    ...(config.defaultReasoningEffort && { defaultReasoningEffort: config.defaultReasoningEffort }),
    ...(config.modelDefaultReasoningEfforts && {
      reasoningOverrides: Object.entries(config.modelDefaultReasoningEfforts).map(([model, effort]) => ({
        model,
        effort,
      })),
    }),
    ...(config.delegatedMode && { delegatedMode: config.delegatedMode }),
    ...(config.allowUnobservedRestoredWrites !== undefined && {
      allowUnobservedRestoredWrites: config.allowUnobservedRestoredWrites === true,
    }),
    ...(config.nativeFileTools?.length && { nativeFileTools: [...config.nativeFileTools] }),
    ...(config.openCodeProjectTools?.length && {
      openCodeProjectTools: config.openCodeProjectTools.map((row) => ({ ...row })),
    }),
    ...(config.nativeFileWorkspaces?.length && { nativeFileWorkspacesText: config.nativeFileWorkspaces.join('\n') }),
    command: config.command,
    argsText: formatArgsText(config.args),
    envText: '',
    loginHint: config.loginHint ?? '',
    ...(keys.length && { savedEnvKeys: keys }),
    ...(config.savedEnv && { savedEnvRevision: config.savedEnv.revision }),
    // 边界：runtime 绑定不暴露编辑，原样过站（保存时挂回，见 validateAgentDraft）
    ...(config.runtime === undefined ? {} : { runtime: config.runtime }),
  }
}

/** A different launch needs fresh consent, even if the editor subsequently restores the original fields. */
export function editAgentDraft(draft: AgentDraft, patch: Partial<AgentDraft>): AgentDraft {
  const next = { ...draft, ...patch }
  if (
    next.id !== draft.id ||
    next.runtime !== draft.runtime ||
    next.command !== draft.command ||
    next.argsText !== draft.argsText ||
    next.envText !== draft.envText ||
    next.savedEnvKeys !== draft.savedEnvKeys
  ) {
    if (draft.autoRefreshAccount) delete next.autoRefreshAccount
    // An unset can restore inherited consent when editing a profile with hidden environment values.
    if (draft.allowUnobservedRestoredWrites) next.allowUnobservedRestoredWrites = false
  }
  return next
}

/** A removed key remains an explicit edit even after the last saved row disappears. */
export function dropMaskedEnvKey(draft: AgentDraft, key: string): AgentDraft {
  if (!draft.savedEnvKeys?.includes(key)) return draft
  return editAgentDraft(draft, {
    savedEnvKeys: draft.savedEnvKeys.filter((name) => name !== key),
    removedEnvKeys: [...(draft.removedEnvKeys ?? []), key],
  })
}

/**
 * Parse the args textarea: one argument per line, each line trimmed, blank
 * lines dropped. A line's interior whitespace is the user's to keep.
 */
export function parseArgsText(text: string): string[] {
  return text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
}

/** Render stored args as the editor's one-per-line text. */
export function formatArgsText(args: readonly string[]): string {
  return args.join('\n')
}

/** Why one env line failed to parse. */
export type EnvParseFailure =
  { readonly line: number; readonly reason: 'key' } | { readonly line: number; readonly reason: 'duplicate' }

/**
 * Parse the env textarea: one `KEY=VALUE` per line (split on the FIRST `=`),
 * blank lines ignored, key trimmed and required to be a shell identifier,
 * value kept verbatim after the line trim.
 * @param text - the staged env text.
 * @returns the env map, or the first offending line (1-based).
 */
export function parseEnvText(
  text: string,
): { ok: true; env: Record<string, string> } | { ok: false; failure: EnvParseFailure } {
  const env: Record<string, string> = {}
  const lines = text.split('\n')
  for (let index = 0; index < lines.length; index += 1) {
    const line = (lines[index] as string).trim()
    if (line === '') continue
    const eq = line.indexOf('=')
    if (eq < 0) return { ok: false, failure: { line: index + 1, reason: 'key' } }
    const key = line.slice(0, eq).trim()
    if (!ACP_ENV_KEY_PATTERN.test(key) || key === '__proto__' || key === '__jsExpr')
      return { ok: false, failure: { line: index + 1, reason: 'key' } }
    if (Object.hasOwn(env, key)) return { ok: false, failure: { line: index + 1, reason: 'duplicate' } }
    env[key] = line.slice(eq + 1)
  }
  return { ok: true, env }
}

/** Render a stored env map as the editor's `KEY=VALUE` text (insertion order). */
export function formatEnvText(env: Record<string, string>): string {
  return Object.entries(env)
    .map(([key, value]) => `${key}=${value}`)
    .join('\n')
}

/** Locale key of one validation failure (the component maps it through `t`). */
export type DraftErrorKey =
  | 'errorIdRequired'
  | 'errorIdInvalid'
  | 'errorIdTaken'
  | 'errorNameRequired'
  | 'errorCommandRequired'
  | 'errorCommandFormat'
  | 'errorEnvKey'
  | 'errorEnvDuplicate'
  | 'errorReasoningEffort'
  | 'errorReasoningModel'
  | 'errorDuplicateReasoningModel'
  | 'errorNativeFileWorkspace'
  | 'errorOpenCodeProjectDirectory'
  | 'errorOpenCodeProjectTool'
  | 'errorOpenCodeProjectLauncher'
  | 'errorRuntimeTaken'

/** One validation failure: locale key plus template params (e.g. the env line number). */
export interface DraftError {
  readonly key: DraftErrorKey
  readonly params?: Record<string, string | number>
}

/** Per-field validation outcome; `config` is present exactly when nothing failed. */
export interface DraftValidation {
  readonly defaultReasoningEffort?: DraftError
  readonly reasoningOverrides?: DraftError
  readonly openCodeProjectTools?: DraftError
  readonly id?: DraftError
  readonly name?: DraftError
  readonly command?: DraftError
  readonly env?: DraftError
  /**
   * （内置 runtime 唯一性）内置 runtime singleton 冲突：草稿的生效 runtime 已被另一个
   * 存量 profile 绑定。params 携带 `{runtime, id, name}` 点名已有 profile——
   * UI 据此展示「打开已有配置」出口，不自动覆盖/删除。
   */
  readonly nativeFileWorkspaces?: DraftError
  readonly runtime?: DraftError
  /** Only explicitly entered variables are present. Saved entries remain Host-side. */
  readonly config?: AgentConfig
}

/**
 * Validate a staged draft against the host schema's rules plus id uniqueness
 * and the built-in runtime singleton（同一内置 runtime 至多一个 profile，
 * client 侧先检——host schema 的同款跨条目拒绝兜底绕过 UI 的直写）。
 * The row being edited keeps its own id/runtime (`editingId`) without tripping
 * the taken checks.
 * @param draft - the staged text.
 * @param agents - the stored agents map（id 唯一性与 runtime 冲突的共同事实源）.
 * @param editingId - the id whose row is being edited, undefined while adding.
 * @returns per-field errors and, when clean, the parsed config.
 */
export function validateAgentDraft(
  draft: AgentDraft,
  agents: Record<string, AcpAgentConfig>,
  editingId: string | undefined,
): DraftValidation {
  const id = draft.id.trim()
  const name = draft.name.trim()
  const command = draft.command.trim()
  const args = parseArgsText(draft.argsText)
  const loginHint = draft.loginHint.trim()
  const validation: {
    defaultReasoningEffort?: DraftError
    reasoningOverrides?: DraftError
    id?: DraftError
    name?: DraftError
    command?: DraftError
    env?: DraftError
    nativeFileWorkspaces?: DraftError
    openCodeProjectTools?: DraftError
    runtime?: DraftError
  } = {}
  if (id === '') validation.id = { key: 'errorIdRequired' }
  else if (!ACP_AGENT_ID_PATTERN.test(id)) validation.id = { key: 'errorIdInvalid' }
  else if (id !== editingId && Object.hasOwn(agents, id)) validation.id = { key: 'errorIdTaken' }
  if (name === '') validation.name = { key: 'errorNameRequired' }
  if (command === '') validation.command = { key: 'errorCommandRequired' }
  else if (!validExecutableCommand(command)) validation.command = { key: 'errorCommandFormat' }
  const parsedEnv = parseEnvText(draft.envText)
  const nativeFileWorkspaces = (draft.nativeFileWorkspacesText ?? '')
    .split(/\r?\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
  if (!nativeFileWorkspaces.every(isNativeFileWorkspace))
    validation.nativeFileWorkspaces = { key: 'errorNativeFileWorkspace' }
  const defaultReasoningEffort = draft.defaultReasoningEffort?.trim()
  if (defaultReasoningEffort && !isReasoningPreferenceId(defaultReasoningEffort))
    validation.defaultReasoningEffort = { key: 'errorReasoningEffort' }
  const defaults = new Map<string, string>()
  for (const [index, row] of (draft.reasoningOverrides ?? []).entries()) {
    const model = row.model.trim()
    const effort = row.effort.trim()
    const key = !isReasoningModelId(model)
      ? 'errorReasoningModel'
      : defaults.has(model)
        ? 'errorDuplicateReasoningModel'
        : !isReasoningPreferenceId(effort)
          ? 'errorReasoningEffort'
          : undefined
    if (key) {
      validation.reasoningOverrides = { key, params: { row: index + 1 } }
      break
    }
    defaults.set(model, effort)
  }
  const projectTools = draft.openCodeProjectTools ?? []
  if (projectTools.length && !supportsOpenCodeProjectTools(id, { ...draft, command, args })) {
    validation.openCodeProjectTools = { key: 'errorOpenCodeProjectLauncher' }
  } else {
    for (const [index, row] of projectTools.entries()) {
      const key = !isNativeFileWorkspace(row.directory)
        ? 'errorOpenCodeProjectDirectory'
        : !isOpenCodeProjectToolName(row.tool)
          ? 'errorOpenCodeProjectTool'
          : undefined
      if (key) {
        validation.openCodeProjectTools = { key, params: { row: index + 1 } }
        break
      }
    }
  }
  if (!parsedEnv.ok) {
    const key: DraftErrorKey = parsedEnv.failure.reason === 'key' ? 'errorEnvKey' : 'errorEnvDuplicate'
    validation.env = { key, params: { line: parsedEnv.failure.line } }
  }
  // singleton：草稿的生效 runtime（显式 runtime 优先、内置 id 回退）与任一
  // 其他存量 profile 的生效 runtime 相撞即拒绝，错误点名已有 profile。
  const draftRuntime = effectiveRuntimeOf(id, draft)
  if (draftRuntime !== undefined) {
    for (const [existingId, existing] of Object.entries(agents)) {
      if (existingId === editingId) continue
      if (effectiveRuntimeOf(existingId, existing) !== draftRuntime) continue
      validation.runtime = {
        key: 'errorRuntimeTaken',
        params: { runtime: draftRuntime, id: existingId, name: existing.name },
      }
      break
    }
  }
  if (
    validation.id !== undefined ||
    validation.name !== undefined ||
    validation.command !== undefined ||
    validation.env !== undefined ||
    validation.runtime !== undefined ||
    validation.defaultReasoningEffort !== undefined ||
    validation.reasoningOverrides !== undefined ||
    validation.nativeFileWorkspaces !== undefined ||
    validation.openCodeProjectTools !== undefined ||
    !parsedEnv.ok
  ) {
    return validation
  }
  const launch = {
    command,
    args,
    env: parsedEnv.env,
    ...(draft.runtime === undefined ? {} : { runtime: draft.runtime }),
  }
  return {
    ...validation,
    config: {
      name,
      ...launch,
      ...(draft.autoRefreshAccount === true &&
        (!draft.savedEnvKeys?.length || (editingId && agents[editingId]?.accountPolicy?.refresh)) &&
        supportsCustomAccountRefresh(id, launch) && { autoRefreshAccount: true }),
      ...(projectTools.length && {
        openCodeProjectTools: projectTools.map(({ directory, tool }) => ({ directory, tool })),
      }),
      ...(defaultReasoningEffort && { defaultReasoningEffort }),
      ...(defaults.size && { modelDefaultReasoningEfforts: Object.fromEntries(defaults) }),
      ...(draft.delegatedMode?.trim() && { delegatedMode: draft.delegatedMode.trim() }),
      ...(draft.allowUnobservedRestoredWrites !== undefined && {
        allowUnobservedRestoredWrites: draft.allowUnobservedRestoredWrites === true,
      }),
      ...(draft.nativeFileTools?.length && { nativeFileTools: [...draft.nativeFileTools] }),
      ...(nativeFileWorkspaces.length && { nativeFileWorkspaces: [...new Set(nativeFileWorkspaces)] }),
      ...(loginHint === '' ? {} : { loginHint }),
      ...(draft.catalogId === undefined ? {} : { catalogId: draft.catalogId }),
    },
  }
}

// ---------- agents map projections ----------

/** Agent ids in the registry's canonical display order. */
export function sortedAgentIds(agents: Record<string, AcpAgentConfig>): string[] {
  return Object.keys(agents).sort((left, right) => left.localeCompare(right))
}

// ---------- settings scope 快照投影（controller 订阅的面片状态） ----------

/** Structural face of the Alpha client settings-scope snapshot. */
export interface AcpScopeSnapshot {
  status: 'loading' | 'ready' | 'unavailable'
  value: AcpSettings | undefined
  revision: number | undefined
  writable: boolean
}

/** The typed form omits secret paths. Join only its own revision of the native
 * describe mirror, never a previous or another namespace's list of keys. */
export function withSavedEnvironment(
  snapshot: AcpScopeSnapshot,
  view: Pick<SettingsNamespaceView, 'ns' | 'revision' | 'secrets'> | undefined,
): AcpScopeSnapshot {
  if (snapshot.status !== 'ready' || !snapshot.value) return snapshot
  const invalid: AcpScopeSnapshot = { ...snapshot, status: 'loading', writable: false, value: undefined }
  if (view?.ns !== ACP_SETTINGS_NS || view.revision !== snapshot.revision) return invalid
  const keys = new Map<string, string[]>()
  for (const { path, set } of view.secrets) {
    const [section, id, field, key] = path
    if (!set || section !== 'agents' || field !== 'env' || id === undefined || key === undefined || path.length !== 4)
      continue
    const names = keys.get(id) ?? []
    names.push(key)
    keys.set(id, names)
  }
  const agents = { ...snapshot.value.agents }
  for (const [id, config] of Object.entries(agents)) {
    const names = keys.get(id)
    const policies = snapshot.value.accountPolicies
    const metadata = policies && Object.hasOwn(policies, id) ? policies[id] : undefined
    if (Object.keys(config.env).length || !!names !== !!metadata) return invalid
    if (names && metadata) {
      const { envRevision, ...accountPolicy } = metadata
      if (!envRevision) return invalid
      agents[id] = { ...config, accountPolicy, savedEnv: { keys: names, revision: envRevision } }
    }
  }
  return { ...snapshot, value: { ...snapshot.value, agents } }
}

/** The panel's view of its settings scope. */
export interface PanelSettingsState {
  /**
   * `invalid` covers a section the scope served but the decoder refused: the
   * scope leaves `status` at 'loading' on a decode miss while `revision`
   * proves a read landed — that pair is the invalid state, not a slow load.
   */
  status: 'loading' | 'invalid' | 'unavailable' | 'ready'
  writable: boolean
  agents: Record<string, AcpAgentConfig>
  aiApproval: boolean
  delegationInteraction?: DelegationInteraction
  followParentMode?: boolean
  createAgentSessionTool?: boolean
  handoffHistoryTool?: boolean
  expandAgentSettings?: boolean
  highRiskAction?: ReviewHighRiskAction
  reviewSelection?: ApprovalReviewSelection
  devinReviewModel: string
  revision: number | undefined
}

/** Project one scope snapshot into the panel's settings state. */
export function panelSettingsOf(snapshot: AcpScopeSnapshot): PanelSettingsState {
  const status =
    snapshot.status === 'ready'
      ? 'ready'
      : snapshot.status === 'unavailable'
        ? 'unavailable'
        : snapshot.revision === undefined
          ? 'loading'
          : 'invalid'
  return {
    status,
    writable: snapshot.writable,
    ...(snapshot.value?.delegationInteraction && { delegationInteraction: snapshot.value.delegationInteraction }),
    ...(snapshot.value?.followParentMode !== undefined && { followParentMode: snapshot.value.followParentMode }),
    agents: snapshot.value?.agents ?? {},
    aiApproval: snapshot.value?.aiApproval === true,
    ...(snapshot.value?.createAgentSessionTool !== undefined && {
      createAgentSessionTool: snapshot.value.createAgentSessionTool,
    }),
    ...(snapshot.value?.handoffHistoryTool !== undefined && { handoffHistoryTool: snapshot.value.handoffHistoryTool }),
    ...(snapshot.value?.expandAgentSettings !== undefined && {
      expandAgentSettings: snapshot.value.expandAgentSettings,
    }),
    ...(snapshot.value?.highRiskAction && { highRiskAction: snapshot.value.highRiskAction }),
    ...(snapshot.value?.reviewSelection && { reviewSelection: snapshot.value.reviewSelection }),
    devinReviewModel: snapshot.value?.devinReviewModel ?? DEFAULT_DEVIN_REVIEW_MODEL,
    revision: snapshot.revision,
  }
}

// ---------- Remote wire 解码（窄化 contract 见 src/contract/remote.ts） ----------

/** ACP schema v1 AuthMethod (the initialize response's advertised methods; every variant carries id + name). */
export interface AcpAuthMethod {
  id: string
  name: string
  description?: string | null
}

/** initialize 握手能力的展示事实（镜像 src/contract/remote.ts `AcpCapabilityFacts`）。 */
export interface AcpCapabilityFacts {
  loadSession: boolean
  sessionList: boolean
  /** `session/close`（清理事实展示用）。 */
  sessionClose: boolean
  /** `session/delete`（清理事实展示用）。 */
  sessionDelete: boolean
  promptImage: boolean
  promptAudio: boolean
  promptEmbeddedContext: boolean
  mcpHttp: boolean
  mcpSse: boolean
}

/** probe 会话清理事实（镜像 src/contract/remote.ts `AcpProbeCleanupView`）。 */
export interface AcpProbeCleanup {
  close: 'done' | 'not-advertised' | 'failed'
  delete: 'done' | 'not-advertised' | 'failed'
  message: string | null
}

/** 端到端能力矩阵一行的三值状态（镜像 src/contract/remote.ts `AcpCapabilityMatrixStatus`）。 */
export type AcpCapabilityMatrixStatus = 'supported' | 'degraded' | 'unsupported'

/**
 * 端到端能力矩阵的一行（镜像 src/contract/remote.ts
 * `AcpCapabilityMatrixRow`）：advertised/adapterPath/hostSeam 三列事实 +
 * 派生 status + 可选 note（host 侧事实陈述原文，次级展示不过 locale）。
 */
export interface AcpCapabilityMatrixRow {
  id: string
  advertised: boolean | null
  adapterPath: string
  hostSeam: string | null
  status: AcpCapabilityMatrixStatus
  note?: string
}

/** Probe failure stage, matching `AcpProbePhase` in src/protocol/v1/types.ts. */
export type AcpProbePhase = 'initialize' | 'session'

/** One provider row of the dshAcp Remote `health` view (src/contract/remote.ts). */
export interface AcpProviderHealth {
  reasoningGroups?: readonly AcpReasoningGroup[]
  reviewIdentity?: string
  reviewModels?: readonly { id: string; name: string }[]
  openCodeReviewModels?: readonly { id: string; name: string }[]
  devinReviewModels?: readonly { id: string; name: string }[]
  id: string
  name: string
  command: string
  args: string[]
  loginHint: string | null
  executable: boolean
  version: string | null
  /** Configuration state derived by the Host. */
  state: AcpAgentConfigState
  checking?: true
  unavailableReason?: 'agent-retired'
  probe:
    | { status: 'never'; at: null }
    | {
        status: 'ok'
        at: number
        modelCount: number
        authMethods: readonly AcpAuthMethod[] | null
        agentInfo: { name: string; version: string } | null
        capabilities: AcpCapabilityFacts | null
        /** probe 会话清理事实（delete 未广告/失败 = 降级，面板须如实展示）。 */
        cleanup: AcpProbeCleanup | null
        /** initialize 握手能力的 sha256-16 指纹（旧条目缺席归 null）。 */
        capabilityHash: string | null
        /** 协商的 ACP 协议版本（readiness；旧缓存条目/握手未给出归 null）。 */
        protocolVersion: number | null
        /** 兼容状态（边界；无版本参考/握手无版本归 null，快照无版本 'unknown'）。 */
        versionCompatibility: 'current' | 'different' | 'unknown' | null
        /** 端到端能力矩阵（host 计算的交集结论，UI 只展示它，不直译 capabilities 布尔）。 */
        matrix: readonly AcpCapabilityMatrixRow[]
      }
    | {
        status: 'error'
        at: number
        failureKind: string
        message: string
        phase: AcpProbePhase | null
        personalOAuth?: boolean
      }
}

/**
 * Validate a dshAcp Remote `health` view payload. Wire boundary: the whole
 * payload is refused (undefined) rather than partially shown when any row
 * violates the contract.
 */
/** The Host version mismatch of a health payload; anything malformed reads as none. */
export function decodeHostVersionMismatch(body: unknown): { required: string; running: string } | undefined {
  if (!isPlainObject(body) || !isPlainObject(body['hostVersion'])) return undefined
  const { required, running } = body['hostVersion']
  return typeof required === 'string' && typeof running === 'string' && required !== '' && running !== ''
    ? { required, running }
    : undefined
}

export function decodeHealthResponse(body: unknown): readonly AcpProviderHealth[] | undefined {
  if (!isPlainObject(body)) return undefined
  const catalogs = body['nativeReviewCatalogs']
  if (catalogs !== undefined && (!Array.isArray(catalogs) || !catalogs.every(isNativeReviewCatalog))) return undefined
  const providers = body['providers']
  if (!Array.isArray(providers)) return undefined
  const rows: AcpProviderHealth[] = []
  for (const raw of providers) {
    const row = decodeHealthRow(raw)
    if (row === undefined) return undefined
    rows.push(row)
  }
  return rows
}

function decodeHealthRow(raw: unknown): AcpProviderHealth | undefined {
  if (!isPlainObject(raw)) return undefined
  const { id, name, command, args, loginHint, executable, version, state, probe, unavailableReason } = raw as Record<
    string,
    unknown
  >
  if (typeof id !== 'string' || typeof name !== 'string' || typeof command !== 'string') return undefined
  if (!Array.isArray(args) || !args.every((arg) => typeof arg === 'string')) return undefined
  if (!(typeof loginHint === 'string' || loginHint === null)) return undefined
  if (typeof executable !== 'boolean') return undefined
  if (!(typeof version === 'string' || version === null)) return undefined
  // 五态：词表外一律整行拒绝（health 响应整体失格，与 decodeHealthResponse 口径一致）
  if (typeof state !== 'string' || !(ACP_AGENT_CONFIG_STATES as readonly string[]).includes(state)) return undefined
  if (unavailableReason !== undefined && unavailableReason !== 'agent-retired') return undefined
  const checking = raw['checking']
  if (checking !== undefined && checking !== true) return undefined
  const probeRow = decodeProbeRow(probe)
  if (probeRow === undefined) return undefined
  const validChoices = (
    choices: unknown,
    valid: (id: unknown) => boolean,
  ): choices is { id: string; name: string }[] | undefined =>
    choices === undefined ||
    (Array.isArray(choices) &&
      choices.every((choice) => isPlainObject(choice) && valid(choice['id']) && typeof choice['name'] === 'string'))
  const groups = raw['reasoningGroups']
  const validGroups = (value: unknown): value is AcpReasoningGroup[] =>
    Array.isArray(value) &&
    value.every(
      (group) =>
        isPlainObject(group) &&
        Array.isArray(group.models) &&
        Array.isArray(group.efforts) &&
        validChoices(group.models, isReasoningModelId) &&
        validChoices(group.efforts, isReasoningPreferenceId),
    )
  if (groups !== undefined && (probeRow.status !== 'ok' || !validGroups(groups))) return undefined
  const reviewIdentity = raw['reviewIdentity']
  if (reviewIdentity !== undefined && (typeof reviewIdentity !== 'string' || !/^[a-f0-9]{16}$/.test(reviewIdentity)))
    return undefined
  const reviewModels = raw['reviewModels']
  if (!validChoices(reviewModels, isReviewModelId)) return undefined
  const choices = raw['devinReviewModels']
  const openCodeChoices = raw['openCodeReviewModels']
  if (!validChoices(choices, isDevinReviewModel) || !validChoices(openCodeChoices, isOpenCodeReviewModel))
    return undefined
  return {
    id,
    name,
    command,
    args: args as string[],
    loginHint,
    executable,
    version,
    state: state as AcpAgentConfigState,
    ...(checking && { checking }),
    probe: probeRow,
    ...(groups && { reasoningGroups: groups }),
    ...(reviewIdentity && { reviewIdentity }),
    ...(reviewModels && { reviewModels }),
    ...(choices === undefined ? {} : { devinReviewModels: choices }),
    ...(openCodeChoices === undefined ? {} : { openCodeReviewModels: openCodeChoices }),
    ...(unavailableReason === undefined ? {} : { unavailableReason }),
  }
}

function decodeProbeRow(raw: unknown): AcpProviderHealth['probe'] | undefined {
  if (!isPlainObject(raw)) return undefined
  const status = raw['status']
  if (status === 'never') return raw['at'] === null ? { status: 'never', at: null } : undefined
  if (typeof raw['at'] !== 'number') return undefined
  if (status === 'ok') {
    const modelCount = raw['modelCount']
    const authMethods = raw['authMethods']
    if (typeof modelCount !== 'number') return undefined
    if (!(authMethods === null || (Array.isArray(authMethods) && authMethods.every(isAuthMethod)))) return undefined
    const agentInfo = decodeAgentInfo(raw['agentInfo'])
    if (agentInfo === undefined) return undefined
    const capabilities = decodeCapabilityFacts(raw['capabilities'])
    if (capabilities === undefined) return undefined
    const cleanup = decodeProbeCleanup(raw['cleanup'])
    if (cleanup === undefined) return undefined
    const capabilityHash = raw['capabilityHash']
    if (!(capabilityHash === null || typeof capabilityHash === 'string')) return undefined
    // readiness 三键（probe-ok 必填；null 词表/词表外值整行拒绝）
    const protocolVersion = raw['protocolVersion']
    if (!(protocolVersion === null || typeof protocolVersion === 'number')) return undefined
    const versionCompatibility = raw['versionCompatibility']
    if (!(
      versionCompatibility === null ||
      versionCompatibility === 'current' ||
      versionCompatibility === 'different' ||
      versionCompatibility === 'unknown'
    ))
      return undefined
    const matrix = decodeCapabilityMatrix(raw['matrix'])
    if (matrix === undefined) return undefined
    return {
      status: 'ok',
      at: raw['at'],
      modelCount,
      authMethods: authMethods as readonly AcpAuthMethod[] | null,
      agentInfo,
      capabilities,
      cleanup,
      capabilityHash,
      protocolVersion,
      versionCompatibility,
      matrix,
    }
  }
  if (status === 'error') {
    const failureKind = raw['failureKind']
    const message = raw['message']
    const phase = raw['phase']
    if (typeof failureKind !== 'string' || typeof message !== 'string') return undefined
    if (!(phase === null || phase === 'initialize' || phase === 'session')) return undefined
    const personalOAuth = raw['personalOAuth']
    if (personalOAuth !== undefined && typeof personalOAuth !== 'boolean') return undefined
    return {
      status: 'error',
      at: raw['at'],
      failureKind,
      message,
      phase,
      ...(personalOAuth !== undefined && { personalOAuth }),
    }
  }
  return undefined
}

/** agentInfo 字段：null 或 {name, version}（其余键剥离）。 */
function decodeAgentInfo(raw: unknown): { name: string; version: string } | null | undefined {
  if (raw === null) return null
  if (!isPlainObject(raw)) return undefined
  const { name, version } = raw as Record<string, unknown>
  if (typeof name !== 'string' || typeof version !== 'string') return undefined
  return { name, version }
}

/** capabilities 字段：null 或九键全 boolean 的事实对象（其余键剥离）。 */
function decodeCapabilityFacts(raw: unknown): AcpCapabilityFacts | null | undefined {
  if (raw === null) return null
  if (!isPlainObject(raw)) return undefined
  const keys = [
    'loadSession',
    'sessionList',
    'sessionClose',
    'sessionDelete',
    'promptImage',
    'promptAudio',
    'promptEmbeddedContext',
    'mcpHttp',
    'mcpSse',
  ] as const
  const facts = {} as Record<(typeof keys)[number], boolean>
  for (const key of keys) {
    const value = (raw as Record<string, unknown>)[key]
    if (typeof value !== 'boolean') return undefined
    facts[key] = value
  }
  return facts
}

const CLEANUP_STEPS = ['done', 'not-advertised', 'failed'] as const

/** cleanup 字段：null 词表或三态齐全的事实对象；其余形态整行拒绝。 */
function decodeProbeCleanup(raw: unknown): AcpProbeCleanup | null | undefined {
  if (raw === null) return null
  if (!isPlainObject(raw)) return undefined
  const close = CLEANUP_STEPS.find((step) => step === raw['close'])
  const del = CLEANUP_STEPS.find((step) => step === raw['delete'])
  if (close === undefined || del === undefined) return undefined
  const message = raw['message']
  if (!(message === null || typeof message === 'string')) return undefined
  return { close, delete: del, message }
}

function isAuthMethod(raw: unknown): boolean {
  return isPlainObject(raw) && typeof raw['id'] === 'string' && typeof raw['name'] === 'string'
}

const MATRIX_STATUSES: readonly AcpCapabilityMatrixStatus[] = ['supported', 'degraded', 'unsupported']

/**
 * matrix 字段：probe-ok 的必填键，行数组逐行严检（id/adapterPath
 * string、advertised boolean|null、hostSeam string|null、status 词表内、
 * note 缺席或 string）；任一畸形整行拒绝 → health 响应整体失格
 * （decodeHealthResponse 同款口径）。
 */
function decodeCapabilityMatrix(raw: unknown): readonly AcpCapabilityMatrixRow[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const rows: AcpCapabilityMatrixRow[] = []
  for (const item of raw) {
    if (!isPlainObject(item)) return undefined
    const { id, advertised, adapterPath, hostSeam, status, note } = item
    if (typeof id !== 'string') return undefined
    if (!(advertised === null || typeof advertised === 'boolean')) return undefined
    if (typeof adapterPath !== 'string') return undefined
    if (!(hostSeam === null || typeof hostSeam === 'string')) return undefined
    if (typeof status !== 'string' || !MATRIX_STATUSES.includes(status as AcpCapabilityMatrixStatus)) return undefined
    if (note !== undefined && typeof note !== 'string') return undefined
    rows.push({
      id,
      advertised,
      adapterPath,
      hostSeam,
      status: status as AcpCapabilityMatrixStatus,
      ...(typeof note === 'string' ? { note } : {}),
    })
  }
  return rows
}

/** `boundSessions(agentId)` 的应答（删除确认提示；client 侧镜像 src/contract/remote.ts `AcpBoundSessionsView`）。 */
export interface AcpBoundSessionsView {
  readonly agentId: string
  readonly count: number
}

/**
 * boundSessions 应答的严格解码（wire 边界纪律与 decodeHealthResponse 同款：
 * 畸形/错型整体拒绝归 undefined——计数是删除确认的增强提示，缺失时面板退回
 * 无计数的基础文案，绝不拿解码失败冒充 0）。
 */
export function decodeBoundSessions(body: unknown): AcpBoundSessionsView | undefined {
  if (!isPlainObject(body)) return undefined
  const { agentId, count } = body as Record<string, unknown>
  if (typeof agentId !== 'string' || !ACP_AGENT_ID_PATTERN.test(agentId)) return undefined
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0) return undefined
  return { agentId, count }
}

/** Match one health row to a settings agent id (undefined when the response does not cover it). */
export function healthRowOf(rows: readonly AcpProviderHealth[], id: string): AcpProviderHealth | undefined {
  return rows.find((row) => row.id === id)
}

// ---------- 错误文本整形 ----------

/** Any thrown value → a displayable message. */
export function errorMessageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
