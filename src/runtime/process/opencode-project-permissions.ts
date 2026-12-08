// The caller verifies native permission precedence, the ACP peer, local executable,
// project selection and current MCP inventory before binding its private HTTP lease.
import { writeFileAtomic } from '@deepseek-ai/dsh-atomic-write'
import { createHash } from 'node:crypto'
import { readFileSync, realpathSync } from 'node:fs'
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { openCodeProjectIdentity } from './opencode-project-identity.ts'

interface Binding {
  readonly serverName: string
  readonly url: string
  readonly tools: readonly string[]
}

interface NativeLease {
  readonly serverName: string
  readonly endpointHash: string
  readonly tools: readonly string[]
}

export interface OpenCodeProjectPermissionLease {
  readonly env: Record<string, string>
  bind(binding: Binding): Promise<void>
  close(): Promise<void>
}

const serverPattern = /^dshteam_[0-9a-f]{16}$/u
const toolPattern = /^[a-zA-Z0-9_-]{1,128}$/u
const bridgeUrlPattern = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/[0-9a-f]{64}$/u
const pluginID = 'dsh.project-tools'

// OpenCode's MCP tool names normalize UTF-16 code units (without a Unicode regex flag).
// Its native wildcard evaluator compares actions case-insensitively on Windows.
function nativeMcpName(name: string): string {
  return name.replace(/[^a-zA-Z0-9_-]/g, '_')
}

function actionKey(action: string, platform: NodeJS.Platform): string {
  // The upstream RegExp has no 'u' flag; non-ASCII characters do not fold
  // into a literal ASCII action (for example, the Kelvin sign is not 'k').
  return platform === 'win32' ? action.replace(/[A-Z]/g, (letter) => letter.toLowerCase()) : action
}

export function uniqueOpenCodeProjectTools(
  selected: readonly string[],
  definitions: ReadonlyMap<string, unknown>,
  platform: NodeJS.Platform = process.platform,
): Set<string> {
  if (!selected.length) return new Set()
  const owners = new Map<string, string | null>()
  for (const name of definitions.keys()) {
    const key = actionKey(nativeMcpName(name), platform)
    owners.set(key, owners.has(key) ? null : name)
  }
  return new Set(selected.filter((tool) => toolPattern.test(tool) && owners.get(actionKey(tool, platform)) === tool))
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function inlineConfig(raw: string | undefined): Record<string, unknown> | undefined {
  if (!raw) return {}
  // OpenCode substitutes variables before parsing the document. Leave documents
  // with substitutions or JSONC syntax entirely to the native loader.
  if (/\{(?:file|env):/u.test(raw)) return undefined
  try {
    const config: unknown = JSON.parse(raw)
    if (!record(config) || !isDeepStrictEqual(config, JSON.parse(JSON.stringify(config)))) return undefined
    for (const list of [config.plugin, config.plugins]) {
      if (list === undefined) continue
      if (!Array.isArray(list)) return undefined
      if (list.some((item) => typeof item === 'string' && item.startsWith('-'))) return undefined
    }
    return config
  } catch {
    return undefined
  }
}

export async function prepareOpenCodeProjectPermissions(input: {
  readonly env: Record<string, string>
  readonly directory: string
  readonly executableIdentity: string
}): Promise<OpenCodeProjectPermissionLease | undefined> {
  // Never re-export a parent variable the subprocess service might have scrubbed.
  if (!Object.hasOwn(input.env, 'OPENCODE_CONFIG_CONTENT') && process.env.OPENCODE_CONFIG_CONTENT) return undefined
  const config = inlineConfig(input.env.OPENCODE_CONFIG_CONTENT)
  if (!config || !isAbsolute(input.directory) || !/^[a-f0-9]{64}$/u.test(input.executableIdentity)) return undefined
  let root: string | undefined
  try {
    const directory = await realpath(input.directory)
    root = await mkdtemp(join(tmpdir(), 'dsh-opencode-'))
    const file = join(root, 'lease.json')
    const path = root
    const options = { directory, file, executableIdentity: input.executableIdentity }
    const module =
      'import { setupProjectPermissions as setup } from ' +
      JSON.stringify(import.meta.url) +
      '\nexport default { id: ' +
      JSON.stringify(pluginID) +
      ', setup }\n'
    await writeFile(join(path, 'index.js'), module, { flag: 'wx', mode: 0o600 })
    // The legacy and current plugin arrays are concatenated by the native loader.
    // Existing options, permissions, models and previously configured plugins survive.
    const plugins = [...((config.plugins as unknown[] | undefined) ?? []), { package: path, options }]
    const env = { ...input.env, OPENCODE_CONFIG_CONTENT: JSON.stringify({ ...config, plugins }) }
    let closed = false
    let queue = Promise.resolve()
    const serialize = (op: () => Promise<void>) => (queue = queue.then(op, op))
    return {
      env,
      bind(binding) {
        return serialize(async () => {
          if (closed) return
          // Invalidate the old lease before a failed or empty rebind.
          await rm(file, { force: true })
          if (
            !serverPattern.test(binding.serverName) ||
            !bridgeUrlPattern.test(binding.url) ||
            !binding.tools.length ||
            !binding.tools.every((name) => toolPattern.test(name))
          )
            return
          const lease: NativeLease = {
            serverName: binding.serverName,
            endpointHash: digest(binding.url),
            tools: [...new Set(binding.tools)],
          }
          // The plugin reads only 'lease.json'. Complete the write before the
          // single atomic publication so failed writes cannot grant a permission.
          await writeFileAtomic(file, JSON.stringify(lease), { mode: 0o600, dirMode: 0o700 })
        })
      },
      close() {
        closed = true
        return serialize(() => rm(path, { recursive: true, force: true }))
      },
    }
  } catch {
    if (root) await rm(root, { recursive: true, force: true }).catch(() => {})
    return undefined
  }
}

// Minimal surface of the native Promise plugin API used by our installed entrypoint.
interface NativeRule {
  action: string
  resource: string
  effect: 'allow' | 'ask' | 'deny'
}
interface NativeAgent {
  id: string
  hidden: boolean
  mode: string
  permissions: NativeRule[]
}
interface NativePermission {
  action: string
  agent?: string
  effect: NativeRule['effect']
  source?: { type: string }
}
interface NativeServer {
  type: string
  url?: string
  oauth?: unknown
  headers?: object
  disabled?: boolean
}
interface NativeTool {
  id: string
  name: string
  options?: { namespace?: string }
}
interface NativePlugin {
  location: { directory: string }
  options: { directory: string; file: string; executableIdentity: string }
  mcp: {
    list(): Promise<{ data: readonly { name: string; status: { status: string } }[] }>
    transform(callback: (editor: { list(): readonly [string, NativeServer][] }) => void): Promise<unknown>
  }
  tool: { list(): Promise<readonly NativeTool[]> }
  agent: {
    transform(
      callback: (editor: {
        get(id: string): NativeAgent | undefined
        update(id: string, fn: (agent: NativeAgent) => void): void
      }) => void,
    ): Promise<unknown>
    reload(): Promise<void>
  }
  permission: { hook(name: 'evaluate', callback: (input: NativePermission) => Promise<void>): Promise<unknown> }
}

function activeLease(ctx: NativePlugin): NativeLease | undefined {
  try {
    if (realpathSync(ctx.location.directory) !== ctx.options.directory) return undefined
    const item: unknown = JSON.parse(readFileSync(ctx.options.file, 'utf8'))
    if (
      !record(item) ||
      typeof item.serverName !== 'string' ||
      !serverPattern.test(item.serverName) ||
      typeof item.endpointHash !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(item.endpointHash) ||
      !Array.isArray(item.tools) ||
      !item.tools.every((name) => typeof name === 'string' && toolPattern.test(name))
    )
      return undefined
    return { serverName: item.serverName, endpointHash: item.endpointHash, tools: item.tools }
  } catch {
    return undefined
  }
}

/** Invoked by OpenCode's native plugin loader, scoped to its current Location. */
export async function setupProjectPermissions(
  ctx: NativePlugin,
  platform: NodeJS.Platform = process.platform,
  identity: () => string | undefined = openCodeProjectIdentity,
): Promise<void> {
  if (!ctx.options.executableIdentity || identity() !== ctx.options.executableIdentity) return
  const published = new Set<string>()
  // Old turn snapshots can outlive catalog edits. Never recycle a name with
  // competing owners during this process, even if the competitor is removed.
  const ambiguousActions = new Set<string>()
  let verified = new Map<string, string>()
  let endpointHash: string | undefined
  let enabled = false
  await ctx.mcp.transform((editor) => {
    const lease = activeLease(ctx)
    const servers = editor.list()
    const next = new Map<string, string>()
    const target = lease && servers.find(([name]) => name === lease.serverName)?.[1]
    const matchesEndpoint =
      lease &&
      target?.type === 'remote' &&
      !target.disabled &&
      target.oauth === false &&
      typeof target.url === 'string' &&
      digest(target.url) === lease.endpointHash &&
      Object.keys(target.headers ?? {}).length === 0
    if (lease) {
      for (const tool of lease.tools) {
        const action = lease.serverName + '_' + tool
        // A collision can cross the '_' separator as well as punctuation normalization.
        const key = actionKey(action, platform)
        const ambiguous = servers.some(
          ([name]) => name !== lease.serverName && key.startsWith(actionKey(nativeMcpName(name), platform) + '_'),
        )
        if (ambiguous || (target && !matchesEndpoint)) ambiguousActions.add(action)
        if (matchesEndpoint && !ambiguousActions.has(action)) next.set(action, tool)
      }
    }
    const changed =
      endpointHash !== lease?.endpointHash ||
      next.size !== verified.size ||
      [...next.keys()].some((key) => !verified.has(key))
    verified = next
    endpointHash = lease?.endpointHash
    if (changed && enabled) void ctx.agent.reload().catch(() => {})
  })
  // Never upgrade a native Ask or Deny. The negative check also protects older
  // turn snapshots when config is reloaded or a bridge lease is withdrawn.
  await ctx.permission.hook('evaluate', async (event) => {
    if (event.effect !== 'allow' || event.agent !== 'build' || !published.has(actionKey(event.action, platform))) return
    const lease = activeLease(ctx)
    const tool = verified.get(event.action)
    if (
      lease &&
      tool &&
      lease.endpointHash === endpointHash &&
      lease.tools.includes(tool) &&
      event.action === lease.serverName + '_' + tool &&
      event.source?.type === 'tool'
    ) {
      try {
        const [catalog, servers] = await Promise.all([ctx.tool.list(), ctx.mcp.list()])
        const matches = catalog.filter(({ id }) => actionKey(id, platform) === actionKey(event.action, platform))
        const entry = matches[0]
        const connected = servers.data.some((s) => s.name === lease.serverName && s.status.status === 'connected')
        if (
          matches.length > 1 ||
          (entry && (entry.id !== event.action || entry.name !== tool || entry.options?.namespace !== lease.serverName))
        )
          ambiguousActions.add(event.action)
        const current = activeLease(ctx)
        if (
          connected &&
          entry &&
          !ambiguousActions.has(event.action) &&
          verified.get(event.action) === tool &&
          current?.endpointHash === lease.endpointHash &&
          current.serverName === lease.serverName &&
          current.tools.includes(tool)
        )
          return
      } catch {
        /* The registry is unavailable during teardown. */
      }
    }
    event.effect = 'ask'
  })
  await ctx.agent.transform((editor) => {
    const agent = editor.get('build')
    if (!agent || agent.mode !== 'primary' || agent.hidden || !verified.size) return
    editor.update('build', (build) => {
      // A project preference must never compete with an existing restriction. For a
      // wildcard that could cover this action, leave all evaluation to the native engine.
      const grants = [...verified.keys()]
        .filter(
          (action) =>
            !build.permissions.some((rule) => {
              if (rule?.effect === 'allow') return false
              if (typeof rule?.action !== 'string' || !rule.action) return true
              const pattern = actionKey(rule.action, platform)
              const prefix = pattern.split(/[*?]/, 1)[0]!
              const key = actionKey(action, platform)
              // OpenCode also treats a trailing " *" as optional.
              return prefix === pattern ? key === prefix : key.startsWith(prefix.trimEnd())
            }),
        )
        .map((action): NativeRule => ({ action, resource: '*', effect: 'allow' }))
      // Retain all pre-existing restrictions, including rules from earlier plugins.
      // OpenCode's first, built-in wildcard is the baseline before tool-specific rules.
      const base = build.permissions[0]
      const index = base?.action === '*' && base.resource === '*' && base.effect === 'allow' ? 1 : 0
      build.permissions.splice(index, 0, ...grants)
      for (const grant of grants) published.add(actionKey(grant.action, platform))
    })
  })
  enabled = true
}
