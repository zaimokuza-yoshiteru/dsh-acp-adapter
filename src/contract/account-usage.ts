import { effectiveRuntimeOf, retiredAgentReason, validExecutableCommand, type AcpAgentConfig } from './agent-config.ts'
import { isAnonymousCodeBuddyLaunch } from './codebuddy-profile.ts'
import { isLocalOpenCodeReviewProfile, isOpenCodeReviewModel } from './opencode-review.ts'
import { isDevinAcpArgs, isLocalDevinReviewProfile } from './devin-review.ts'

import type { AcpAccountProvider, AcpAccountUsageView } from './remote.ts'

export type { AcpAccountUsageView, AcpAccountWindow, AcpAccountProvider } from './remote.ts'

export const ACCOUNT_AUTO_REFRESH_MS = 5 * 60_000
export const ACCOUNT_PREVIEW_TTL_MS = 10 * 60_000

/** An earlier snapshot stops being meaningful as soon as any of its windows rolls over. */
export function accountPreviewExpiresAt(view: AcpAccountUsageView): number {
  if (view.checkedAt === null) return 0
  return view.windows.reduce(
    (expiry, window) => Math.min(expiry, window.resetsAt ?? expiry),
    view.checkedAt + ACCOUNT_PREVIEW_TTL_MS,
  )
}

function absolutePath(value: string, platform?: string): boolean {
  const windows = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/.test(value)
  return platform === 'win32' ? windows : value.startsWith('/') || (platform === undefined && windows)
}

export function isStandardCodexLauncher(command: string): boolean {
  return /^codex-acp(?:\.(?:cmd|exe))?$/i.test(command.split(/[\\/]/).at(-1) ?? '')
}

export function supportsAccountPreview(provider: AcpAccountProvider | undefined): boolean {
  return provider === 'codex' || provider === 'devin'
}

/** Credentials or wrapper-specific overrides can select a login the Host cannot verify. */
export function standardAccountEnvironment(env: AcpAgentConfig['env'], platform: string): boolean {
  return Object.keys(env).every((key) =>
    /^(?:HOME|USERPROFILE|CODEX_HOME|PATH|LANG|LANGUAGE|LC_\w+|TZ|(?:HTTPS?|ALL|NO)_PROXY)$/.test(
      platform === 'win32' ? key.toUpperCase() : key,
    ),
  )
}

export function usesDefaultDevinLogin(env: AcpAgentConfig['env']): boolean {
  return !Object.keys(env).some((key) =>
    /^(?:HOME|XDG_DATA_HOME|USERPROFILE|LOCALAPPDATA|APPDATA|(?:DEVIN|WINDSURF|CODEIUM)_.*(?:KEY|TOKEN|SERVER|AUTH|URL|CREDENTIALS))$/i.test(
      key,
    ),
  )
}

/** Eligibility only. Neither a catalog label nor a legacy profile ID grants automatic execution. */
export function supportsCustomAccountRefresh(
  id: string,
  config: Omit<AcpAgentConfig, 'name'>,
  platform?: string,
): boolean {
  if (!config.runtime) return false
  if (!platform)
    return supportsCustomAccountRefresh(id, config, 'linux') || supportsCustomAccountRefresh(id, config, 'win32')
  const provider = customAccountProtocol(id, config, platform)
  return (
    supportsAccountPreview(provider) &&
    standardAccountEnvironment(config.env, platform) &&
    (provider !== 'devin' || usesDefaultDevinLogin(config.env)) &&
    accountUsageProvider(id, config, platform) === provider
  )
}

const agyArgs = ([cmd, io = '--stdio', ...more]: readonly string[]) => cmd === 'acp' && io === '--stdio' && !more.length
const reservedCommands =
  /^(?:npx|npm|pnpm|pnpx|yarn|bun|bunx|uv|uvx|pipx|node|deno|python[\d.]*|sh|bash|zsh|cmd|powershell|pwsh|env|ssh|docker|podman|kubectl|wsl|codex(?:-acp)?|claude(?:-agent-acp|-acp)?|devin|agy(?:-acp)?|antigravity(?:-acp)?|opencode|codebuddy(?:-code)?|cbc|copilot|kimi)$/
const externalAuth = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR)$/i

function localCommand(command: string, os?: string) {
  if (!validExecutableCommand(command) || /^[a-z]:($|[^\\/])/i.test(command)) return false
  return !/[\\/]/.test(command) || (absolutePath(command, os) && (!os || os === 'win32' || !command.includes('\\')))
}

export function customAccountProtocol(id: string, config: Omit<AcpAgentConfig, 'name'>, platform?: string) {
  const runtime = effectiveRuntimeOf(id, config)
  if (!runtime || runtime === 'codebuddy' || !localCommand(config.command, platform)) return
  const file = config.command.split(/[\\/]/).at(-1)!.toLowerCase()
  if (!file || /[. ]$|:|\.(?:bat|ps1|com|vbs|js)$/.test(file)) return
  // Only these two account protocols have a verifiable Node npm shim.
  if (file.endsWith('.cmd') && ((runtime !== 'codex' && runtime !== 'claude') || (platform && platform !== 'win32')))
    return
  const binary = file.replace(/\.(cmd|exe)$/, '')
  if (reservedCommands.test(binary)) return
  if (runtime === 'devin') return isDevinAcpArgs(config.args) ? runtime : undefined
  if (runtime === 'antigravity' ? agyArgs(config.args) : !config.args.length) return runtime
}

/** Identify a usage provider. The Host also checks local execution and whether a click is required. */
export function accountUsageProvider(
  id: string,
  config: Omit<AcpAgentConfig, 'name'>,
  platform?: string,
  inherited?: Readonly<Record<string, string | undefined>>,
  purpose: 'query' | 'files' | 'launch' = 'query',
): AcpAccountProvider | undefined {
  const onHost = (os: string) => accountUsageProvider(id, config, os, inherited, purpose)
  if (!platform) return onHost('linux') ?? onHost('win32')
  // A relative path belongs to the Agent's workspace. A settings-page query has no such cwd.
  if (!localCommand(config.command, platform)) return
  if (retiredAgentReason(id, config)) return undefined
  const runtime = effectiveRuntimeOf(id, config)
  const file = config.command.split(/[\\/]/).at(-1)?.toLowerCase()
  const custom = customAccountProtocol(id, config, platform)
  if (purpose === 'files' && custom) return
  const keys = Object.keys(config.env)
  const env = Object.fromEntries(keys.map((key) => [key.toUpperCase(), config.env[key]]))
  const envValue = (name: string) => (platform === 'win32' ? env : config.env)[name] ?? inherited?.[name]
  const path = envValue('PATH') ?? (inherited ? '' : undefined)
  // Even an absolute wrapper can use PATH for its interpreter or forwarded CLI.
  // Account checks run in a temporary directory, outside the Agent's workspace.
  const usesPath = !absolutePath(config.command, platform) || (purpose === 'query' && custom !== undefined)
  if (purpose !== 'files' && path !== undefined && usesPath) {
    if (platform !== 'win32' && (custom || /^(devin|agy)(\.exe)?$/.test(file!)) && /\/\.\.(?:[/:]|$)/.test(path)) return
    const dirs = platform === 'win32' ? path.split(';').map((s) => s.replace(/^(['"])(.*)\1$/, '$2')) : path.split(':')
    if (!dirs.some(Boolean) || dirs.some((s) => (platform !== 'win32' || s) && !absolutePath(s, platform))) return
  }
  if (purpose === 'launch' && custom) return custom
  if (custom && platform === 'win32' && keys.some((key) => config.env[key] !== env[key.toUpperCase()])) return
  const rooted = (key: string) => envValue(key) === undefined || absolutePath(envValue(key)!, platform)
  const roots = platform === 'win32' ? ['USERPROFILE', 'APPDATA', 'LOCALAPPDATA'] : ['XDG_DATA_HOME', 'XDG_CONFIG_HOME']
  if (custom && !['HOME', 'XDG_STATE_HOME', ...roots].every(rooted)) return
  if (!runtime && isLocalOpenCodeReviewProfile(config, platform === 'win32' || platform === undefined))
    return 'opencode'
  if (
    (!runtime || runtime === 'claude') &&
    (custom || /^claude-agent-acp(?:\.(?:cmd|exe))?$/.test(file ?? '')) &&
    config.args.length === 0
  ) {
    if (purpose !== 'query') return 'claude'
    if (!rooted('CLAUDE_CONFIG_DIR') || !rooted('HOME') || (platform === 'win32' && !rooted('USERPROFILE'))) return
    if (keys.some((key) => externalAuth.test(key))) return
    if (['CLAUDE_CODE_EXECUTABLE', 'ANTHROPIC_BASE_URL', 'ANTHROPIC_CUSTOM_HEADERS'].some(envValue)) return
    if (['BEDROCK', 'VERTEX', 'FOUNDRY', 'MANTLE', 'GATEWAY'].some((id) => envValue('CLAUDE_CODE_USE_' + id))) return
    return 'claude'
  }
  if (custom === 'devin' || custom === 'antigravity') return custom
  if ((!runtime || runtime === 'devin') && isLocalDevinReviewProfile(config)) return 'devin'
  if (
    (runtime === undefined || runtime === 'codex') &&
    (isStandardCodexLauncher(config.command) || custom) &&
    config.args.length === 0
  ) {
    if (purpose === 'launch') return 'codex'
    // The wrapper's ACP path applies these overrides; its 'cli app-server' path skips them.
    // The local subprocess provider inherits these non-secret-shaped keys; profile overrides win.
    if (['DEFAULT_AUTH_REQUEST', 'MODEL_PROVIDER', 'CODEX_CONFIG'].some(envValue)) return undefined
    const home = envValue('CODEX_HOME')
    const binary = envValue('CODEX_PATH')
    if (home && !absolutePath(home, platform)) return undefined
    if (binary && !localCommand(binary, platform)) return undefined
    // The wrapper resolves CODEX_PATH again from a different cwd. Its Windows
    // CLI path also passes the override to the shell without quoting it.
    if (binary && purpose === 'query') {
      if (platform === 'win32') {
        if (!absolutePath(binary, platform) || /[\s"&|<>^()%!]/.test(binary)) return
      } else if (!absolutePath(binary, platform) && path?.split(':').some((dir) => !absolutePath(dir, platform))) return
    }
    return 'codex'
  }
  if (
    (runtime === undefined || runtime === 'antigravity') &&
    (file === 'agy' || (file === 'agy.exe' && platform === 'win32')) &&
    agyArgs(config.args)
  )
    return 'antigravity'
  return undefined
}

interface AcpAccountUsageLink {
  readonly url: string
  readonly site: 'cn' | 'intl' | 'provider' | 'opencode-billing' | 'opencode-providers'
}

const codeBuddySites = {
  cn: { site: 'cn', url: 'https://www.codebuddy.cn/profile/plan' },
  intl: { site: 'intl', url: 'https://www.codebuddy.ai/profile/plan' },
} as const

function codeBuddyUsageLinks(edition?: string, endpoint?: string): readonly AcpAccountUsageLink[] {
  if (edition && edition !== 'internal') return [] // iOA, managed and private deployments have their own account portals.
  if (endpoint) {
    if (/^https:\/\/(?:copilot\.tencent\.com|(?:www\.)?codebuddy\.cn)(?:\/|$)/i.test(endpoint))
      return [codeBuddySites.cn]
    if (!edition && /^https:\/\/(?:www\.)?codebuddy\.ai(?:\/|$)/i.test(endpoint)) return [codeBuddySites.intl]
    return []
  }
  return edition === 'internal' ? [codeBuddySites.cn] : [codeBuddySites.cn, codeBuddySites.intl]
}

function launchArgs(
  config: Pick<AcpAgentConfig, 'command' | 'args'>,
  binary: string,
  registryPackage: RegExp,
): readonly string[] | undefined {
  const file = config.command
    .split(/[\\/]/)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.(cmd|exe)$/, '')
  if (file === binary) return config.args
  if (file !== 'npx') return undefined
  const index = config.args[0] === '-y' || config.args[0] === '--yes' ? 1 : 0
  return registryPackage.test(config.args[index] ?? '') ? config.args.slice(index + 1) : undefined
}

/** These guides can be opened without sharing CLI credentials or initiating an account query. */
export function accountUsageLinks(
  id: string,
  config: Pick<AcpAgentConfig, 'command' | 'args' | 'env' | 'runtime'>,
  model?: string,
): readonly AcpAccountUsageLink[] {
  if (retiredAgentReason(id, config)) return []
  const runtime = effectiveRuntimeOf(id, config)
  // The short official bin name is ambiguous. It only enables guide links with an explicit binding.
  const buddyAlias =
    config.runtime === 'codebuddy' &&
    /(?:^|[\\/])cbc(?:\.(?:cmd|exe))?$/i.test(config.command) &&
    config.args.length === 1 &&
    config.args[0] === '--acp'
  if ((runtime === 'codebuddy' || !runtime) && (buddyAlias || isAnonymousCodeBuddyLaunch(config))) {
    const env = config.env
    const edition = 'CODEBUDDY_INTERNET_ENVIRONMENT'
    const endpoint = 'CODEBUDDY_BASE_URL'
    const exact = codeBuddyUsageLinks(env[edition], env[endpoint])
    // The browser may control a different OS. DSH's Windows provider applies the
    // last case-insensitive override. Offer links valid under both interpretations.
    const windowsValue = (key: string) => env[Object.keys(env).findLast((name) => name.toUpperCase() === key) ?? key]
    const windows = codeBuddyUsageLinks(windowsValue(edition), windowsValue(endpoint))
    return exact.filter((link) => windows.includes(link))
  }
  if (!runtime && isLocalOpenCodeReviewProfile(config, true)) {
    const provider = isOpenCodeReviewModel(model) ? model.split('/')[0] : undefined
    const billedByOpenCode = provider === 'opencode' || provider === 'opencode-go'
    return [
      {
        site: billedByOpenCode ? 'opencode-billing' : 'opencode-providers',
        url: billedByOpenCode ? 'https://opencode.ai/docs/console/billing/' : 'https://opencode.ai/docs/providers/',
      },
    ]
  }
  const claude = launchArgs(config, 'claude-agent-acp', /^@agentclientprotocol\/claude-agent-acp(?:@[\w.+-]+)?$/)
  if ((!runtime || runtime === 'claude') && claude?.length === 0) {
    return [{ site: 'provider', url: 'https://code.claude.com/docs/en/costs' }]
  }
  const copilot = launchArgs(config, 'copilot', /^@github\/copilot(?:@[\w.+-]+)?$/)
  if (!runtime && copilot?.length === 1 && copilot[0] === '--acp') {
    return [
      {
        site: 'provider',
        url: 'https://docs.github.com/en/copilot/how-tos/manage-and-track-spending/monitor-ai-usage',
      },
    ]
  }
  return []
}
