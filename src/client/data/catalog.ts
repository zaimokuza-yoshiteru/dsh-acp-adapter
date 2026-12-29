/** Build-time registry catalog. No runtime network or host-platform assumptions. */

import { runtimeForCatalogId, type AcpAgentId } from '../../contract/agent-config.ts'
import registryJson from '../../../assets/registry/registry.json' with { type: 'json' }
import executablesJson from '../../../assets/registry/executables.json' with { type: 'json' }

// ---------- 快照形状（数据由 CI 生成并经 verify-registry-snapshot.ts 校验后提交） ----------

interface RegistryAgent {
  readonly id: string
  readonly name: string
  readonly version?: string | undefined
  readonly website?: string | undefined
  readonly repository?: string | undefined
  readonly distribution?:
    | {
        readonly npx?:
          { readonly package?: string | undefined; readonly args?: readonly string[] | undefined } | undefined
        readonly uvx?:
          { readonly package?: string | undefined; readonly args?: readonly string[] | undefined } | undefined
        readonly binary?:
          | {
              readonly [platform: string]:
                | {
                    readonly archive?: string | undefined
                    readonly cmd?: string | undefined
                    readonly args?: readonly string[] | undefined
                  }
                | undefined
            }
          | undefined
      }
    | undefined
}

interface ExecutableEntry {
  readonly kind: string
  readonly manualReason?: string
  readonly env: Readonly<Record<string, string>>
  readonly version: string
  readonly command: string
  readonly args: readonly string[]
}

/** registry.json 的 agents 数组（CI 已校验；这里收窄为最小只读面）。 */
const registryAgents = (registryJson as { readonly agents: readonly RegistryAgent[] }).agents

/** executables.json sidecar 的 entries（agent id → PATH 可执行名预填）。 */
const executableEntries = (executablesJson as { readonly entries: { readonly [id: string]: ExecutableEntry } }).entries

/** Display guidance absent from the registry, not launch configuration. */
const LOGIN_HINTS: Readonly<Partial<Record<AcpAgentId, string>>> = {
  devin: 'devin auth login',
  codex: 'codex login',
  claude: 'claude',
  // The public CLI starts the interactive CodeBuddy session with `codebuddy`;
  // its ACP guide documents `--acp` as the server mode, not a separate login command.
  codebuddy: 'codebuddy',
}

/** These launch and sign-in defaults describe Google's CLI, separately from the registry's standalone server. */
const ANTIGRAVITY_CLI = {
  command: 'agy',
  subcommand: 'acp',
  loginSubcommand: 'login',
  statusFlag: '--status',
  installHint: 'https://antigravity.google/docs/cli/acp',
} as const

export function antigravityCliLoginHint(command?: string, args?: readonly string[], bound = false): string | undefined {
  if (!command || args?.[0] !== ANTIGRAVITY_CLI.subcommand) return undefined
  // The browser may be on a different OS from the Host. Use the configured path's syntax.
  const windowsPath =
    /^[a-z]:[\\/]/iu.test(command) ||
    (!command.startsWith('/') && command.includes('\\')) ||
    (command.startsWith('//') && /\.exe$/iu.test(command))
  const name = command.split(windowsPath ? /[\\/]/u : '/').at(-1)
  if (!/^agy(?:\.exe)?$/iu.test(name ?? '') && !(bound && /^agy-[\w-]+(?:\.(?:exe|cmd|bat))?$/iu.test(name ?? '')))
    return undefined
  if (/[\r\n\0]/u.test(command)) return undefined
  let executable = command
  if (command !== name) {
    // PowerShell recognizes typographic single quotes as well as ASCII apostrophes.
    executable = windowsPath
      ? `& '${command.replace(/['\u2018-\u201b]/gu, '$&$&')}'`
      : `'${command.replaceAll("'", "'\\''")}'`
  }
  const login = [executable, ANTIGRAVITY_CLI.loginSubcommand]
  return [[...login, ANTIGRAVITY_CLI.statusFlag].join(' '), login.join(' ')].join('\n')
}

/** Adapter-tested catalog entries in menu order. An installed CLI name can fill a binary distribution's PATH command. */
const testedAdapters = new Map(
  [
    { id: 'devin', binaryCommand: 'devin' },
    { id: 'codebuddy-code' },
    { id: 'codex-acp' },
    { id: 'claude-acp', binaryCommand: 'claude-agent-acp' },
    { id: 'antigravity-acp' },
    { id: 'opencode', binaryCommand: 'opencode' },
  ].map(({ id, binaryCommand }, rank) => [id, { rank, binaryCommand }] as const),
)

// ---------- catalog 合成 ----------

/** One add-menu catalog entry: directory facts plus the PATH prefill it carries. */
export interface AcpCatalogEntry {
  /** Registry agent id (doubles as the seeded draft id; user-editable). */
  readonly id: string
  /** Display name. */
  readonly name: string
  /** Registry version, when it describes the program this entry launches. */
  readonly version: string | undefined
  /** Install guidance derived from the registry distribution (npx/uvx/binary facts). */
  readonly installHint: string
  /** PATH executable name prefill; empty when the snapshot lacks this agent (manual entry remains). */
  readonly command: string
  /** Adapter verification scope is independent of the advertised registry version. */
  readonly verification: 'adapter-tested' | 'unverified'
  /** Prepend argv prefill (empty when unknown). */
  readonly args: readonly string[]
  readonly env: Readonly<Record<string, string>>
  readonly requiresCommand: boolean
  /** Specialized runtime identity seeded only when adding this catalog entry. */
  readonly runtime?: AcpAgentId
  readonly loginHint?: string
}

/** npx/uvx 分发的安装指引（spawn 姿态不变：只做展示，不自动安装）。 */
function installHintOf(agent: RegistryAgent): string {
  const distribution = agent.distribution
  // Match the same distribution selected by the sidecar generator.
  if (distribution?.binary !== undefined) {
    return (
      agent.website ??
      agent.repository ??
      Object.entries(distribution.binary)
        .map(([platform, entry]) => `${platform}: ${entry?.archive ?? ''}`)
        .join('\n')
    )
  }
  if (distribution?.npx !== undefined) return `npm install -g ${distribution.npx.package ?? agent.id}`
  if (distribution?.uvx !== undefined) return `uv tool install ${distribution.uvx.package ?? agent.id}`
  return agent.website ?? agent.id
}

function launchDefaultsOf(
  agent: RegistryAgent,
  executable: ExecutableEntry | undefined,
  binaryCommand: string | undefined,
) {
  // Google's registry binary is a separate ACP server with its own version, flags and sign-in.
  if (agent.id === 'antigravity-acp') {
    return {
      command: ANTIGRAVITY_CLI.command,
      args: [ANTIGRAVITY_CLI.subcommand],
      env: {},
      version: undefined,
      installHint: ANTIGRAVITY_CLI.installHint,
    }
  }
  return {
    command: executable?.kind === 'binary' ? (binaryCommand ?? executable.command) : (executable?.command ?? ''),
    args: [...(executable?.args ?? [])],
    env: { ...executable?.env },
    version: executable?.version ?? agent.version,
    installHint: installHintOf(agent),
  }
}

/**
 * 全量 catalog：已验证适配条目排前，其余按 registry 顺序。合成是
 * 纯数据变换，第一次读取时执行一次。
 */
let catalog: readonly AcpCatalogEntry[] | undefined
export function catalogEntries(): readonly AcpCatalogEntry[] {
  return (catalog ??= buildCatalogEntries(registryAgents, executableEntries))
}

export function buildCatalogEntries(
  registryAgents: readonly RegistryAgent[],
  executableEntries: Readonly<Record<string, ExecutableEntry>>,
): AcpCatalogEntry[] {
  const entries: AcpCatalogEntry[] = []
  for (const agent of registryAgents) {
    // Keep the official snapshot intact while excluding the retired preset.
    if (agent.id === 'kimi' || agent.id === 'kimi-code') continue
    const runtime = runtimeForCatalogId(agent.id)
    const tested = testedAdapters.get(agent.id)
    const launch = launchDefaultsOf(agent, executableEntries[agent.id], tested?.binaryCommand)
    entries.push({
      id: agent.id,
      name: agent.name,
      ...launch,
      verification: tested ? 'adapter-tested' : 'unverified',
      requiresCommand: launch.command === '',
      ...(runtime === undefined
        ? {}
        : { runtime, ...(LOGIN_HINTS[runtime] === undefined ? {} : { loginHint: LOGIN_HINTS[runtime] }) }),
    })
  }
  const rank = (entry: AcpCatalogEntry) => testedAdapters.get(entry.id)?.rank ?? testedAdapters.size
  entries.sort((left, right) => rank(left) - rank(right))
  return entries
}

/** Look up one catalog entry by registry agent id (the add-menu rows are rendered from the list). */
export function catalogEntryOf(id: string): AcpCatalogEntry | undefined {
  return catalogEntries().find((entry) => entry.id === id)
}

/** Only a single absolute HTTP(S) address can open outside the settings panel. */
export function catalogInstallUrl(hint: string): string | undefined {
  if (!/^https?:\/\/[^\s\\]+$/iu.test(hint)) return undefined
  const url = URL.parse(hint)
  return url && !url.username && !url.password ? url.href : undefined
}
