import { Context } from '@deepseek-ai/cordis'
import type { Fiber, FiberState, EffectMeta, Plugin } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { currentTool } from './current-tool.ts'

const require = createRequire(import.meta.url)
const hostPolicyPackage = '@deepseek-ai/dsh-exec-host-policy'
// Cordis publishes FiberState as a type-only const enum. Check the value
// against its declaration without importing a missing JavaScript binding.
const activeFiber: FiberState.ACTIVE = 2

export function service(ctx: Context, name: string): { value?: unknown } | undefined {
  const isolate = ctx[Context.isolate]?.[name]
  return isolate && ctx.reflect.store[isolate]
}

// The CLI also embeds team tools as transitive dependencies. Resolve the
// installed Host copy when the embedder mounted those plugins without a Loader.
function providerLocation(name: string, base: string | URL = import.meta.url): string {
  const from = createRequire(base)
  try {
    return from.resolve(name)
  } catch (error) {
    if (name !== '@deepseek-ai/dsh-tool-agent-team' && name !== '@deepseek-ai/dsh-tool-subagent-control') throw error
    return createRequire(from.resolve('@deepseek-ai/dsh/package.json')).resolve(name)
  }
}

export function moduleOf(ctx: Context, name: string): unknown {
  // An entry can use the Host's own module graph. Its namespace identifies the
  // loaded callback even when an embedder links a different copy of this package.
  for (const entry of ctx.get('loader', false)?.entries() ?? []) {
    if (entry.options.name === name && entry.fiber?.state === activeFiber) return entry.moduleNamespace
  }
  try {
    return require(providerLocation(name))
  } catch {
    return undefined
  }
}

export function namedExport(module: unknown, key: string): unknown {
  return typeof module === 'object' && module !== null ? Reflect.get(module, key) : undefined
}

export function providerAtScope(
  ctx: Context,
  scopeOf: (context: Context) => object | undefined,
  packageName: string,
  scope?: object,
): Fiber | undefined {
  const apply = namedExport(moduleOf(ctx, packageName), 'apply')
  if (typeof apply !== 'function') return undefined
  return Array.from(ctx.registry.get(apply as Plugin)?.fibers ?? []).find(
    (fiber) =>
      fiber.state === activeFiber &&
      scopeOf(fiber.ctx) === scope &&
      service(fiber.ctx, 'tools') === service(ctx, 'tools'),
  )
}

export function nativeToolScopes(ctx: Context, agent: Agent) {
  // scopeOf uses a module-local symbol. A positive match on the *real* Agent
  // proves this copy understands the Host's scope before we infer anything
  // from an apparently unscoped plugin. Missing optional peers keep MCP intact.
  const toolRequire = createRequire(require.resolve('@deepseek-ai/dsh-tools'))
  const { scopeOf, scopeChainOf } = toolRequire('@deepseek-ai/dsh-scope') as typeof import('@deepseek-ai/dsh-scope')
  const toolsOwner = service(ctx, 'tools')
  if (
    !toolsOwner?.value ||
    service(agent.ctx, 'tools') !== toolsOwner ||
    Object.getPrototypeOf(toolsOwner.value)?.constructor !==
      namedExport(moduleOf(ctx, '@deepseek-ai/dsh-tools'), 'ToolsService')
  )
    return
  const root = providerAtScope(ctx, scopeOf, '@deepseek-ai/dsh-tool-registry-native')
  if (scopeOf(agent.ctx) !== agent || !root) return
  return { scopeOf, scopeChainOf, root }
}

export function someToolEffect(
  ctx: Context,
  scopes: ReadonlySet<object | undefined>,
  scopeOf: (ctx: Context) => object | undefined,
  predicate: (fiber: Fiber, effect: EffectMeta) => boolean,
): boolean {
  function inspect(fiber: Fiber) {
    if (!scopes.has(scopeOf(fiber.ctx))) return false
    function affected(effect: EffectMeta): boolean {
      return predicate(fiber, effect) || effect.children.some(affected)
    }
    return fiber.getEffects().some(affected)
  }
  if (inspect(ctx[Context.root].fiber)) return true
  for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) if (inspect(fiber)) return true
  return false
}

function providerPath(owner: Fiber, packageName: string): string | undefined {
  const base = owner.entry?.parent.tree.ctx.baseUrl ?? import.meta.url
  const path = providerLocation(packageName, base)
  if (owner.runtime?.callback === namedExport(require(path), 'apply')) return path
}

// A shell registered inside a preset may come from the Host's module graph
// without a top-level Loader fiber. The adapter's own import can then be a
// different instance. Only use this fallback for the Forge display hint.
function scopedShellProvider(
  ctx: Context,
  scopeOf: (ctx: Context) => object | undefined,
  scope: object,
  packageName: string,
): Fiber | undefined {
  if (packageName !== '@deepseek-ai/dsh-tool-bash' && packageName !== '@deepseek-ai/dsh-tool-pwsh') return
  for (const runtime of ctx.registry.values()) {
    for (const fiber of runtime.fibers) {
      if (
        fiber.state === activeFiber &&
        fiber.entry?.options.name === packageName &&
        scopeOf(fiber.ctx) === scope &&
        service(fiber.ctx, 'tools') === service(ctx, 'tools') &&
        providerPath(fiber, packageName)
      )
        return fiber
    }
  }
}

// SwitchStyle adds a resolver but passes arguments unchanged, even for a remote
// target. Never invoke that resolver here. Only DSH can select a host at execution.
function isSwitchCopy(entry: ToolDefinition, host: Fiber | undefined) {
  const origin = entry.origin
  const config = host?.effectiveConfig
  return (
    host &&
    config &&
    typeof config === 'object' &&
    Reflect.get(config, 'style') === 'switch' &&
    host.getEffects().some((effect) => effect.label === 'tools.setHosts()') &&
    providerPath(host, hostPolicyPackage) &&
    origin &&
    origin.origin === undefined &&
    origin.resolveHost === undefined &&
    typeof entry.resolveHost === 'function' &&
    entry.name === origin.name &&
    entry.host === origin.host &&
    entry.parameters === origin.parameters &&
    entry.execute === origin.execute
  )
}

/** Identify the package providing this exact entry for a preflight or display hint.
 * Never use this to grant access, substitute a local tool or change routing. */
export function nativeToolProvider(
  ctx: Context,
  agent: Agent,
  definition: ToolDefinition,
  packageName: string,
  registers: (owner: Fiber) => boolean = () => true,
): string | undefined {
  try {
    const tools = ctx.get('tools', false)
    const scopes = nativeToolScopes(ctx, agent)
    if (!scopes || !tools || currentTool(tools, definition.name, agent) !== definition) return
    const { scopeOf, scopeChainOf, root } = scopes
    const host = providerAtScope(ctx, scopeOf, hostPolicyPackage)
    if (definition.host === 'explicit') return
    if (tools.getRegistration(definition.name, agent) !== (definition.origin ?? definition)) return
    if ((definition.origin !== undefined || definition.resolveHost !== undefined) && !isSwitchCopy(definition, host))
      return
    // A scoped registry may shadow either global registry, even when the
    // official provider is active. Never infer ownership from origin alone.
    const chain = new Set([...scopeChainOf(agent), undefined])
    if (
      someToolEffect(
        ctx,
        chain,
        scopeOf,
        (fiber, { label }) =>
          (label === 'tools.setRoot()' && fiber !== root) || (label === 'tools.setHosts()' && fiber !== host),
      )
    )
      return
    // Standard DSH installs file tools on an enclosing preset. The entry in
    // the provider's own scope must also be the one advertised to this Agent.
    for (const scope of chain) {
      if (currentTool(tools, definition.name, scope) !== definition) continue
      const owner =
        providerAtScope(ctx, scopeOf, packageName, scope) ??
        (scope && scopedShellProvider(ctx, scopeOf, scope, packageName))
      if (owner && registers(owner)) return providerPath(owner, packageName)
    }
  } catch {
    // Missing optional peer, unloaded registration or inconclusive identity.
    return
  }
}
