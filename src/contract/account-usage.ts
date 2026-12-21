import { effectiveRuntimeOf, retiredAgentReason, validExecutableCommand, type AcpAgentConfig } from './agent-config.ts'
import { isAnonymousCodeBuddyLaunch } from './codebuddy-profile.ts'
import { isLocalOpenCodeReviewProfile, isOpenCodeReviewModel } from './opencode-review.ts'
import { isLocalDevinReviewProfile } from './devin-review.ts'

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

function customCodexLauncher(command: string, file: string): boolean {
  // A package runner can interpret the forwarded "cli" argument as a package to install.
  if (!validExecutableCommand(command) || !file || /^[a-z]:($|[^\\/])/i.test(command)) return false
  if (/\.(bat|ps1)$/i.test(file)) return false
  const binary = file.replace(/\.(cmd|exe)$/, '')
  return !/^(?:npx|npm|pnpm|pnpx|yarn|bun|bunx|uv|uvx|pipx|node|deno|codex|devin|agy|opencode|claude-agent-acp|codebuddy(?:-code)?|cbc|copilot)$/.test(
    binary,
  )
}

/** Identify a usage provider. The Host also checks local execution and whether a click is required. */
export function accountUsageProvider(
  id: string,
  config: Pick<AcpAgentConfig, 'command' | 'args' | 'env' | 'runtime'>,
  platform?: string,
  inherited?: Readonly<Record<string, string | undefined>>,
): AcpAccountProvider | undefined {
  // A relative path belongs to the Agent's workspace. A settings-page query has no such cwd.
  if (/[\\/]/.test(config.command) && !absolutePath(config.command, platform)) return undefined
  if (retiredAgentReason(id, config)) return undefined
  const runtime = effectiveRuntimeOf(id, config)
  const file = config.command.split(/[\\/]/).at(-1)?.toLowerCase()
  if (!runtime && isLocalOpenCodeReviewProfile(config, platform === 'win32' || platform === undefined))
    return 'opencode'
  if (
    (!runtime || runtime === 'claude') &&
    /^claude-agent-acp(?:\.(?:cmd|exe))?$/.test(file ?? '') &&
    config.args.length === 0
  )
    return 'claude'
  if ((runtime === undefined || runtime === 'devin') && isLocalDevinReviewProfile(config)) return 'devin'
  if (
    (runtime === undefined || runtime === 'codex') &&
    (isStandardCodexLauncher(config.command) ||
      (config.runtime === 'codex' && customCodexLauncher(config.command, file ?? ''))) &&
    config.args.length === 0
  ) {
    // The wrapper's ACP path applies these overrides; its 'cli app-server' path skips them.
    // The local subprocess provider inherits these non-secret-shaped keys; profile overrides win.
    const envValue = (name: string) => {
      const key = platform === 'win32' ? Object.keys(config.env).findLast((key) => key.toUpperCase() === name) : name
      return (key ? config.env[key] : undefined) ?? inherited?.[name]
    }
    if (['DEFAULT_AUTH_REQUEST', 'MODEL_PROVIDER', 'CODEX_CONFIG'].some(envValue)) return undefined
    const home = envValue('CODEX_HOME')
    const binary = envValue('CODEX_PATH')
    if (home && !absolutePath(home, platform)) return undefined
    if (binary && /[\\/]/.test(binary) && !absolutePath(binary, platform)) return undefined
    return 'codex'
  }
  if (
    (runtime === undefined || runtime === 'antigravity') &&
    (file === 'agy' || (file === 'agy.exe' && (platform === undefined || platform === 'win32'))) &&
    config.args[0] === 'acp' &&
    (config.args.length === 1 || (config.args.length === 2 && config.args[1] === '--stdio'))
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
