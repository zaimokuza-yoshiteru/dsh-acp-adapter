/**
 * The complete fingerprint identifies a launch for process reuse and authority.
 * Ordinary session continuation compares the destination separately.
 *
 * 分量清单（全部 secret-free）：
 * - `command`/`args`/`envKeys`： 既有分量（profile config 原文 + 排序键名）。
 * - `profileId`/`descriptorId`：profile 身份与 runtime 绑定（保留旧字段名）。
 * - `adapterVersion`/`wrappedCliVersion`：恒 null。
 * - `envRefs`：保留为 null，不接管 Agent 凭证。
 * - `executableOverride`：高级 CLI override env 的 `{name,present}` 或 null。
 * - `nativeStateEnv`：Agent 原生状态目录相关环境键的存在性与路径 hash；
 *   HOME/CODEX_HOME/XDG 等变化会阻止把旧 Agent 上下文交给新运行环境。
 *
 * 显式**不进** blocking 指纹的分量（保持既有语义）：
 * - canonical cwd：由 binding.canonicalCwd 与预检①（'cwd-changed'）覆盖。
 * - capability/config hash：保持 advisory（capabilityHash/configHash 字段
 *   只记录不阻断），保住热切换与 devin 既有行为。
 *
 * @module @zaimokuza/dsh-acp-adapter/domain/session/launch-fingerprint
 */
/// <reference types="node" />

import { createHash } from 'node:crypto'
import { basename } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { effectiveRuntimeOf, type AcpStubAgentConfig } from './agent-config.ts'
import { accountUsageProvider } from '../../contract/account-usage.ts'
import { windowsPathForComparison } from '../../contract/windows-path.ts'
import { isLocalDevinReviewProfile } from '../../contract/devin-review.ts'
import { executableOverrideEnvFor } from '../../agents/compatibility.ts'
import { ACP_NATIVE_XDG_ENV_KEYS } from '../policy/sandbox.ts'
import { acpCanonicalHash16, type AcpLaunchFingerprint } from '../../persistence/sidecar.ts'

/** Local registration metadata. Never accepted from the editable profile or sent over ACP. */
export const ACP_PROFILE_INSTANCE = Symbol('ACP profile installation')

/** {@link acpLaunchFingerprint} 的输入。 */
export interface AcpLaunchFingerprintInput {
  /** 注册表 profile id（路由 `acp-<id>` 的 `<id>` 部分）。 */
  readonly profileId: string
  /** 该 profile 的当前配置。 */
  readonly config: AcpStubAgentConfig & { readonly [ACP_PROFILE_INSTANCE]?: string }
  /** Stable parent environment; profile overrides are applied before hashing. Defaults to process.env. */
  readonly env?: Record<string, string | undefined>
  readonly platform?: NodeJS.Platform
  /** Only a local subprocess provider can inherit this Host's Windows state roots. */
  readonly localExecution?: boolean
}

export interface AcpLaunchEnvironmentInput {
  readonly config: AcpStubAgentConfig
  /** Compatibility-only fields accepted from older embedders; ignored. */
  readonly [key: string]: unknown
}

/**
 * One secret-free identity for a configured profile.  Both route registration
 * and the per-call runtime use this value, so runtime/launch edits
 * cannot drift into two different cache policies.  Environment values are
 * hashed individually; neither this identity nor its callers retain tokens in
 * an index, log, or sidecar record.
 */
export function profileLaunchIdentityHash(
  profileId: string,
  config: AcpStubAgentConfig,
  env: Record<string, string | undefined> = process.env,
  localExecution = true,
): string {
  const fingerprint = acpLaunchFingerprint({ profileId, config, env, localExecution })
  return createHash('sha256').update(JSON.stringify(fingerprint)).digest('hex').slice(0, 16)
}

/**
 * Reconstruct the pre-spawn environment.
 *
 * The subprocess host supplies the scrubbed parent environment as the spawn
 * base.  This function therefore returns only profile-configured overrides;
 * copying `process.env` here would turn scrubbed credentials back into an
 * explicit opt-in. Profile values are the explicit final override and may
 * include credential-shaped variables because that is a user configuration
 * choice.
 */
export async function acpLaunchEnvironment(input: AcpLaunchEnvironmentInput): Promise<Record<string, string>> {
  return { ...input.config.env }
}

export function profileLauncher(id: string, config: AcpStubAgentConfig) {
  const provider = process.platform === 'win32' && accountUsageProvider(id, config, 'win32', process.env, 'launch')
  const pin = !!provider && provider !== 'opencode'
  // A legacy ID must not reinterpret an unrelated installed npm bin.
  const runtime = pin && effectiveRuntimeOf(id, config)
  return { ...config, ...(runtime && { runtime }), pin }
}

// Persisted identity format: preserve the retired slot and original ordering so
// existing bindings retain their hash. This grants no access or launch override.
const NATIVE_STATE_ENV_KEYS = ['HOME', 'CODEX_HOME', 'KIMI_CODE_HOME', 'CLAUDE_CONFIG_DIR', ...ACP_NATIVE_XDG_ENV_KEYS]

const WINDOWS_DATA_KEYS = ['APPDATA', 'LOCALAPPDATA']
const transports = new Set(['ssh', 'docker', 'podman', 'kubectl', 'wsl'])

function executableName(command: string): string {
  return basename(command.replaceAll('\\', '/'))
    .replace(/\.(?:exe|cmd)$/i, '')
    .toLowerCase()
}

/** Match the Windows DSH subprocess provider: later profile entries win regardless of casing. */
function windowsEnvironment<T>(values: Readonly<Record<string, T>>): Record<string, T> {
  return Object.fromEntries(Object.entries(values).map(([key, value]) => [key.toUpperCase(), value]))
}

function nativeStateEnvFingerprint(
  env: Readonly<Record<string, string | undefined>>,
  keys: readonly string[],
): readonly { key: string; present: boolean; hash16?: string }[] {
  return keys.map((key) => {
    const value = env[key]
    return value === undefined
      ? { key, present: false }
      : {
          key,
          present: true,
          hash16: createHash('sha256')
            .update(windowsStateKey(key) ? windowsPathForComparison(value) : value)
            .digest('hex')
            .slice(0, 16),
        }
  })
}

/**
 * 组装完整 launch fingerprint（分量语义见模块头注释）。纯函数：相同输入恒等
 * 输出（所有列表排序固定），canonical 哈希因此稳定。
 */
export function acpLaunchFingerprint(input: AcpLaunchFingerprintInput): AcpLaunchFingerprint {
  // This is identity input only, never subprocess env overrides. The selected
  // state/override keys survive DSH parent scrubbing; explicit profile values
  // win just as they do at spawn. Ephemeral Teams launch overlays stay excluded.
  const inherited = input.env ?? process.env
  // Keep the recorded environment identity of WSL, SSH and other remote execution worlds.
  const windows =
    (input.platform ?? process.platform) === 'win32' &&
    input.localExecution !== false &&
    !transports.has(executableName(input.config.command))
  const explicit = windows ? windowsEnvironment(input.config.env) : input.config.env
  const env = { ...(windows ? windowsEnvironment(inherited) : inherited), ...explicit }
  const runtime = effectiveRuntimeOf(input.profileId, input.config)
  const stateKeys = [...NATIVE_STATE_ENV_KEYS]
  if (windows) {
    // Local native CLIs use the Windows user home. Devin also stores native account and
    // session data under AppData. For other Agents, track AppData selected by the profile.
    const devin = runtime === 'devin' || isLocalDevinReviewProfile(input.config)
    stateKeys.push('USERPROFILE', ...WINDOWS_DATA_KEYS.filter((key) => devin || Object.hasOwn(explicit, key)))
  }
  const overrideEnv = executableOverrideEnvFor(runtime)
  // Credential/environment references are intentionally not modeled by the
  // adapter. Native Agent Access inherits the process snapshot; old bindings
  // may still carry the nullable field for migration compatibility.
  const envRefs = null
  const executableOverride =
    overrideEnv === undefined
      ? null
      : {
          name: overrideEnv,
          present: env[overrideEnv] !== undefined && env[overrideEnv] !== '',
        }
  return {
    command: input.config.command,
    args: [...input.config.args],
    envKeys: Object.keys(explicit).sort(),
    explicitEnv: Object.entries(explicit)
      .sort(([left], [right]) => left.localeCompare(right))
      .map(([key, value]) => ({ key, hash16: createHash('sha256').update(value).digest('hex').slice(0, 16) })),
    profileId: input.profileId,
    ...(input.config[ACP_PROFILE_INSTANCE] && {
      profileInstance: input.config[ACP_PROFILE_INSTANCE],
    }),
    // Preserve the persisted field name and values for existing bindings.
    descriptorId: runtime ?? null,
    // descriptor 钉版已随 versionPolicy 移除：上游版本参考移交 registry 快照
    // （client/data/catalog.ts）；旧值只在兼容比较时归一化，原 binding 不改写。
    adapterVersion: null,
    wrappedCliVersion: null,
    envRefs,
    executableOverride,
    nativeStateEnv: nativeStateEnvFingerprint(env, stateKeys),
    // Native tool discovery is session-scoped; the live MCP key owns reconnection.
    mcpFingerprint: null,
  }
}

/** Ignore retired catalog versions and manual tool lists, retaining execution identity.
 * Saved bindings are never rewritten: fork evidence and mode intents still refer
 * to the exact persisted record. This does not relax runtime Agent identity checks.
 */
export function acpLaunchFingerprintsCompatible(saved: AcpLaunchFingerprint, current: AcpLaunchFingerprint): boolean {
  const normalize = (value: AcpLaunchFingerprint) => ({
    ...value,
    adapterVersion: null,
    wrappedCliVersion: null,
    mcpFingerprint: null,
  })
  return acpCanonicalHash16(normalize(saved)) === acpCanonicalHash16(normalize(current))
}

// Only routing, credential and state selectors affect where an old native ID is sent.
// Unknown local wrappers are trusted to honor the configured profile, like its first launch.
const targetEnvironment =
  /(?:^|_)(?:ACCOUNT(?:_ID)?|TENANT(?:_ID)?|ORG(?:ANIZATION)?(?:_ID)?|PROJECT(?:_ID)?|PROFILE|REGION|ENDPOINT(?:_URL)?|API_(?:BASE|URL)|BASE_URL|HOST|SERVER(?:_URL)?|PROXY|CONFIG(?:_CONTENT|_DIR|_FILE|_PATH)?|HOME|DATA_DIR|STATE_DIR|TOKEN|SECRET|PASSWORD|CREDENTIALS?(?:_FILE)?|API_KEY|ACCESS_KEY_ID|PRIVATE_KEY)$/i
const targetOption =
  /^--(?:account|tenant|org(?:anization)?|project|profile|region|endpoint|(?:base|api|server)-url|api-base|host|server|config(?:-dir)?|data-dir|state-dir|home|cwd|workspace|api-key|token)(?:=|$)/i

function windowsStateKey(key: string): boolean {
  return key === 'USERPROFILE' || WINDOWS_DATA_KEYS.includes(key)
}

/** Old Windows bindings did not fingerprint inherited Windows data roots. */
function needsWindowsStateBaseline(saved: AcpLaunchFingerprint, current: AcpLaunchFingerprint): boolean {
  return (
    !saved.nativeStateEnv?.some(({ key }) => key === 'USERPROFILE') &&
    current.nativeStateEnv?.some(({ key }) => key === 'USERPROFILE') === true
  )
}

/** Reconstruct the execution fields both formats recorded, using Windows environment key semantics. */
function previousWindowsFields(launch: AcpLaunchFingerprint): AcpLaunchFingerprint {
  const explicit = launch.explicitEnv
    ?.map(({ key, hash16 }) => ({ key: key.toUpperCase(), hash16 }))
    .sort((left, right) => left.key.localeCompare(right.key))
  const state = launch.nativeStateEnv
    ?.filter(({ key }) => !windowsStateKey(key))
    .map((entry) => {
      const value = explicit?.find(({ key }) => key === entry.key)
      return value ? { ...value, present: true } : entry
    })
  return {
    ...launch,
    envKeys: launch.envKeys.map((key) => key.toUpperCase()).sort(),
    ...(explicit && { explicitEnv: explicit }),
    ...(state && { nativeStateEnv: state }),
  }
}

/** An ordinary new input can keep its existing bounded DSH history path on a format-only upgrade.
 * If both the launch and an unrecorded root may have changed, require the Agent to restore its native ID.
 * The ordinary destination check independently rejects any changed root the old binding did record.
 */
export function requiresNativeWindowsRestore(saved: AcpLaunchFingerprint, current: AcpLaunchFingerprint): boolean {
  return (
    needsWindowsStateBaseline(saved, current) &&
    current.nativeStateEnv?.some(
      ({ key }) => windowsStateKey(key) && !saved.explicitEnv?.some((entry) => entry.key.toUpperCase() === key),
    ) === true &&
    !acpLaunchFingerprintsCompatible(previousWindowsFields(saved), previousWindowsFields(current))
  )
}

function launchDestination(launch: AcpLaunchFingerprint, migrateWindows: boolean) {
  const command = executableName(launch.command)
  const selectors: string[] = []
  for (let i = 0; i < launch.args.length; i++) {
    const arg = launch.args[i]!
    if (!targetOption.test(arg)) continue
    const equals = arg.indexOf('=')
    if (equals >= 0) selectors.push(arg.slice(0, equals), arg.slice(equals + 1))
    else selectors.push(arg, launch.args[++i] ?? '')
  }
  // The positional arguments of an execution transport can name a different host/container.
  const transport = transports.has(command)
  const { explicitEnv: explicit, nativeStateEnv: state } = migrateWindows ? previousWindowsFields(launch) : launch
  return {
    profile: launch.profileId,
    instance: launch.profileInstance,
    runtime: launch.descriptorId,
    state,
    refs: launch.envRefs,
    env: explicit?.filter(({ key }) => targetEnvironment.test(key) || (migrateWindows && windowsStateKey(key))),
    selectors,
    transport: transport ? [command, ...launch.args] : null,
  }
}

/** Ordinary session restore only. Reviewer consent, handoffs and tasks retain the complete identity. */
export function acpSessionLaunchCanContinue(saved: AcpLaunchFingerprint, current: AcpLaunchFingerprint): boolean {
  const migrateWindows = needsWindowsStateBaseline(saved, current)
  return Boolean(
    saved.profileId &&
    saved.descriptorId !== undefined &&
    saved.nativeStateEnv?.length &&
    saved.explicitEnv &&
    isDeepStrictEqual(launchDestination(saved, migrateWindows), launchDestination(current, migrateWindows)),
  )
}
