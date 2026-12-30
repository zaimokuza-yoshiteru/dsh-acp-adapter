/** Browser-safe profile contract and identity rules. */
import type { NativeFileToolName } from './delegation.ts'
import type { OpenCodeProjectTool } from './opencode-project-tools.ts'
/**
 * Settings namespace storing the ACP agent list.
 * 当前设置区段与包名一致。旧 `dsh-acp` settings 由
 * `src/host/composition/legacy-settings.ts` 导入；sidecar 根目录仍使用
 * `src/persistence/sidecar.ts` 中的 `dshHomePath('dsh-acp')`。
 */
export const ACP_SETTINGS_NS = 'dsh-acp-adapter'

/** LLM route id prefix; agent `<id>` routes as `acp-<id>`. */
const ACP_ROUTE_PREFIX = 'acp-'

/**
 * Agent ids double as settings path segments, health-endpoint URL segments,
 * and route id suffixes — kept to the settings-namespace alphabet on purpose.
 */
export const ACP_AGENT_ID_PATTERN = /^[a-z][a-z0-9-]*$/

/** An executable is passed as a single argv[0]. POSIX and Windows paths can contain spaces and punctuation. */
export function validExecutableCommand(command: string): boolean {
  if (!command || /[\u0000-\u001f\u007f]/.test(command)) return false
  // Rooted POSIX, Windows (drive or UNC), and explicit ./ or ../ paths may be entered from either client OS.
  if (/^(?:[\\/]|[a-zA-Z]:[\\/]|\.{1,2}[\\/])/.test(command)) return true
  return !/[\s|&;<>()$`"']/.test(command)
}

/** Derive the LLM route id for one agent id. */
export function acpRouteId(agentId: string): string {
  return `${ACP_ROUTE_PREFIX}${agentId}`
}

/** Inverse of {@link acpRouteId}; undefined for non-ACP routes and the bare prefix. */
export function acpAgentIdFromRoute(provider: string): string | undefined {
  if (!provider.startsWith(ACP_ROUTE_PREFIX)) return undefined
  const id = provider.slice(ACP_ROUTE_PREFIX.length)
  return ACP_AGENT_ID_PATTERN.test(id) ? id : undefined
}

/**
 * Per-agent configuration the stub consumes. The registry
 * (src/host/composition/installed-profile-registry.ts) stores exactly this shape per agent id in
 * the `dsh-acp-adapter` settings namespace; declared in this leaf module so neither the
 * adapter nor its consumers import the registry for the datum.
 */
export interface AcpStubAgentConfig {
  /** Display name; the selector group label is `<name> · ACP`. */
  name: string
  /** Executable probed per catalog refresh. */
  command: string
  args: readonly string[]
  /** Agent environment from settings; native sessions preserve these values. */
  env: Record<string, string>
  /** Login guidance shown when a probe fails with auth_required. */
  loginHint?: string
  /** Explicit specialized runtime; the original supported built-in profile IDs remain a fallback.
   * Catalog metadata never grants runtime behavior. Unknown profiles use generic ACP.
   */
  runtime?: AcpConfiguredRuntime
  /** Explicit opt-in for a custom launcher that always uses one local login. */
  autoRefreshAccount?: boolean
  /** Registry identity for display metadata only; never grants runtime behavior. */
  catalogId?: string
  /** Picker defaults use raw ACP effort and model IDs, subject to the model's advertised options. */
  defaultReasoningEffort?: string
  modelDefaultReasoningEfforts?: Record<string, string>
  /** Optional review model when AI approval is enabled. By default, use the confirmed session model. */
  openCodeReviewModel?: string
  /** DSH tools explicitly allowed for the listed local OpenCode projects. */
  openCodeProjectTools?: readonly OpenCodeProjectTool[]
  /** Exact native mode ID requested for fresh delegated sessions of this profile. */
  delegatedMode?: string
  nativeFileTools?: readonly NativeFileToolName[]
  /** Exact local workspace directories whose native file operations the user enabled. */
  nativeFileWorkspaces?: readonly string[]
  /** Let DSH govern unseen files after restore when the bridge offers no DSH reader. */
  allowUnobservedRestoredWrites?: boolean
}

/** One ACP agent's stored configuration (the `dsh-acp-adapter` settings per-id value). */
export type AcpAgentConfig = AcpStubAgentConfig

/** Identity of a probe result. Labels, login guidance and environment ordering do not change the launch. */
export function acpProbeConfigKey<
  C extends Pick<AcpStubAgentConfig, 'command' | 'args' | 'env'> & { readonly runtime?: AcpConfiguredRuntime },
>(config: C): string {
  const envKeys = Object.keys(config.env).sort()
  const envHashes = envKeys.map((key) => [key, shortSecretHash(config.env[key]!)])
  return JSON.stringify({
    command: config.command,
    args: config.args,
    envKeys,
    envHashes,
    runtime: config.runtime ?? null,
  })
}

/** Deterministic short hash for cache identity; never returns the secret itself. */
function shortSecretHash(value: string): string {
  let hash = 2166136261
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0).toString(16).padStart(8, '0')
}

// Runtime identities are shared; their trusted execution behavior stays host-side.

/** Explicitly supported ACP backend identity bindings. */
export type AcpAgentId = 'devin' | 'codex' | 'claude' | 'codebuddy' | 'antigravity'

/** Read compatibility only: a retired binding remains unavailable until explicitly removed. */
export type AcpConfiguredRuntime = AcpAgentId | 'kimi'

/** 所有可显式绑定的合法 runtime（settings schema 使用）。 */
export const ACP_AGENT_IDS: readonly AcpAgentId[] = ['devin', 'codex', 'claude', 'codebuddy', 'antigravity']

/** Profile-ID fallback predates explicit runtime bindings and is limited to the original supported IDs. */
const LEGACY_RUNTIME_IDS: readonly AcpAgentId[] = ['devin', 'codex', 'claude']

const RUNTIME_REGISTRY_IDS: Readonly<Record<AcpAgentId, string>> = {
  devin: 'devin',
  codex: 'codex-acp',
  claude: 'claude-acp',
  codebuddy: 'codebuddy-code',
  antigravity: 'antigravity-acp',
}

/** Explicit binding wins; only the original built-in profile IDs retain legacy fallback. */
export function effectiveRuntimeOf(
  id: string,
  config?: { readonly runtime?: AcpConfiguredRuntime },
): AcpAgentId | undefined {
  if (retiredAgentReason(id, config) !== undefined) return undefined
  return (
    (config?.runtime as AcpAgentId | undefined) ??
    (LEGACY_RUNTIME_IDS.includes(id as AcpAgentId) ? (id as AcpAgentId) : undefined)
  )
}

/** Retained settings are never silently rebound to generic ACP or launched. */
export function retiredAgentReason(
  id: string,
  config?: { readonly runtime?: AcpConfiguredRuntime },
): string | undefined {
  return config?.runtime === 'kimi' || (config?.runtime === undefined && id === 'kimi')
    ? 'Kimi support has been removed. This saved configuration and its history are retained; remove the configuration explicitly when no longer needed.'
    : undefined
}

/** Catalog metadata does not participate in execution identity. */
export function catalogIdOf(
  id: string,
  config: { readonly runtime?: AcpConfiguredRuntime; readonly catalogId?: string },
): string {
  const runtime = effectiveRuntimeOf(id, config)
  return config.catalogId ?? (runtime === undefined ? id : RUNTIME_REGISTRY_IDS[runtime])
}

/** Used only when creating a catalog preset; never infer runtime from saved catalogId. */
export function runtimeForCatalogId(id: string): AcpAgentId | undefined {
  return ACP_AGENT_IDS.find((runtime) => RUNTIME_REGISTRY_IDS[runtime] === id)
}
