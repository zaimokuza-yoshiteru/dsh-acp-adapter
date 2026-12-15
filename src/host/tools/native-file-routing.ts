import { Context } from '@deepseek-ai/cordis'
import type { EffectMeta, Fiber, FiberState, Plugin } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { nativeFileToolNames, type NativeFileToolName } from '../../contract/delegation.ts'
import type { StepToolAdmission } from './step-tool-admissions.ts'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { currentTool } from './current-tool.ts'

// Grants and local file substitution are decided before a concrete execution host is resolved.
export function hasDynamicToolHost(tool: ToolDefinition): boolean {
  return tool.host === 'explicit' || tool.resolveHost !== undefined
}

/** Supplied by the installed profile after matching the local launcher and workspace. */
export type ReadNativeFileTools = () => readonly NativeFileToolName[] | undefined

const require = createRequire(import.meta.url)
// Cordis publishes FiberState as a type-only const enum. Check the value
// against its declaration without importing a missing JavaScript binding.
const activeFiber: FiberState.ACTIVE = 2
const nonFileGuards = new WeakSet<EffectMeta>()

/** Record just this registration. A second guard in the very same fiber still
 * needs to preserve the Host tool, since a guard can inspect its arguments. */
export function registerNonFileGuard(ctx: Context, guard: Parameters<Context['tools']['guard']>[0]) {
  const dispose = ctx.tools.guard((exec) => {
    if (!nativeFileToolNames.some((name) => name === exec.name)) return guard(exec)
  })
  const effect = typeof dispose === 'function' && (Reflect.get(dispose, Context.effect) as EffectMeta | undefined)
  if (effect && effect.label === 'tools.guard()') nonFileGuards.add(effect)
  return dispose
}

function service(ctx: Context, name: string) {
  const isolate = ctx[Context.isolate]?.[name]
  return isolate && ctx.reflect.store[isolate]
}

function moduleOf(ctx: Context, name: string): unknown {
  // An entry can use the Host's own module graph. Its namespace identifies the
  // loaded callback even when an embedder links a different copy of this package.
  for (const entry of ctx.get('loader', false)?.entries() ?? []) {
    if (entry.options.name === name && entry.fiber?.state === activeFiber) return entry.moduleNamespace
  }
  try {
    return require(name)
  } catch {
    return undefined
  }
}

function namedExport(module: unknown, key: string): unknown {
  return typeof module === 'object' && module !== null ? Reflect.get(module, key) : undefined
}

function providerAtScope(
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

function localFilesystem(ctx: Context): 'bare' | 'sandbox' | undefined {
  const fs = service(ctx, 'fs')?.value as object | undefined
  if (fs === undefined) return undefined
  const ctor: unknown = Object.getPrototypeOf(fs)?.constructor
  if (typeof ctor !== 'function') return undefined
  if (ctor === namedExport(moduleOf(ctx, '@deepseek-ai/dsh-fs-local'), 'LocalFileSystem')) return 'bare'
  if (ctor === namedExport(moduleOf(ctx, '@deepseek-ai/dsh-fs-sandbox'), 'SandboxedFileSystem')) return 'sandbox'
  return undefined
}

function registersFileTool(fiber: Fiber, name: NativeFileToolName): boolean {
  const config = fiber.effectiveConfig
  if (typeof config !== 'object' || config === null) return false
  return name === 'apply_patch'
    ? (Reflect.get(config, 'applyPatch') ?? Reflect.get(config, 'edit')) === true
    : Reflect.get(config, name) === true
}

function nativeToolScopes(ctx: Context, agent: Agent) {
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
  if (scopeOf(agent.ctx) !== agent || !providerAtScope(ctx, scopeOf, '@deepseek-ai/dsh-tool-registry-native')) return
  return { scopeOf, scopeChainOf }
}

/** Parse only an unambiguous wire argument with the executing suite's own parser.
 * An Agent tool, scoped override or unknown provider may speak another patch dialect. */
export function dshPatchSyntaxError(
  ctx: Context,
  agent: Agent,
  definition: ToolDefinition | undefined,
  rawInput: unknown,
): string | undefined {
  const args = plainToolRecord(rawInput)
  const input = args?.input
  // Bound synchronous parsing of untrusted input. Larger patches keep normal approval.
  if (
    !args ||
    !Object.hasOwn(args, 'input') ||
    Object.keys(args).length !== 1 ||
    typeof input !== 'string' ||
    input.length > 262_144 ||
    !input.trim()
  )
    return
  if (
    !definition ||
    definition.name !== 'apply_patch' ||
    definition.origin !== undefined ||
    hasDynamicToolHost(definition)
  )
    return
  try {
    const tools = ctx.get('tools', false)
    const scopes = nativeToolScopes(ctx, agent)
    if (!scopes || !tools || currentTool(tools, 'apply_patch', agent) !== definition) return
    const { scopeOf, scopeChainOf } = scopes
    // Standard DSH installs file tools on an enclosing preset. The definition
    // in the provider's own scope must also be the one advertised to this Agent.
    let suite: Fiber | undefined
    for (const scope of [...scopeChainOf(agent), undefined]) {
      const owner = providerAtScope(ctx, scopeOf, '@deepseek-ai/dsh-tool-fs', scope)
      if (owner && registersFileTool(owner, 'apply_patch') && currentTool(tools, 'apply_patch', scope) === definition) {
        suite = owner
        break
      }
    }
    if (!suite) return
    const base = suite.entry?.parent.tree.ctx.baseUrl ?? import.meta.url
    const fileTools = createRequire(base).resolve('@deepseek-ai/dsh-tool-fs')
    if (suite.runtime?.callback !== namedExport(require(fileTools), 'apply')) return
    const { parsePatch, PatchParseError } = createRequire(fileTools)('@deepseek-ai/dsh-fs-patch') as {
      parsePatch(input: string): unknown
      PatchParseError: new (...args: never[]) => Error & { lineNumber: number; reason: string }
    }
    try {
      parsePatch(input)
    } catch (error) {
      if (!(error instanceof PatchParseError)) return
      // Some parser explanations interpolate a path. Only copy fixed header diagnostics.
      const detail =
        error.reason === "Expected '*** Begin Patch'" || error.reason === "Expected '*** End Patch'"
          ? ': ' + error.reason
          : ''
      return 'Invalid patch at line ' + error.lineNumber + detail
    }
  } catch {
    // An optional peer or its precise registration could not be verified.
    return
  }
}

/** DSH does not enumerate scoped ToolGuard callbacks. Its public Cordis
 * effect inventory does identify their registrations and middleware owners.
 * Leave arguments and policy decisions to the Host when an owner is unknown. */
function hasFileExecutionPolicy(
  ctx: Context,
  scopes: ReadonlySet<object | undefined>,
  scopeOf: (ctx: Context) => object | undefined,
): boolean {
  const standard = new Map<string, unknown[]>([
    ['ctx.on("tools/pre-execute")', [namedExport(moduleOf(ctx, '@deepseek-ai/dsh-tool-jobs'), 'apply')]],
    [
      'ctx.on("tools/execute")',
      ['@deepseek-ai/dsh-tool-call-timeout-policy', '@deepseek-ai/dsh-session-checkpoint-policy'].map((name) =>
        namedExport(moduleOf(ctx, name), 'apply'),
      ),
    ],
    [
      'ctx.on("tools/post-execute")',
      ['@deepseek-ai/dsh-tool-fs-search', '@deepseek-ai/dsh-spill-policy', '@deepseek-ai/dsh-repeat-tool-reminder'].map(
        (name) => namedExport(moduleOf(ctx, name), 'apply'),
      ),
    ],
  ])
  function inspect(fiber: Fiber) {
    if (!scopes.has(scopeOf(fiber.ctx))) return false
    function affected(effect: EffectMeta): boolean {
      if (effect.label === 'tools.guard()' && !nonFileGuards.has(effect)) return true
      const owners = standard.get(effect.label)
      if (owners && (!fiber.runtime || !owners.includes(fiber.runtime.callback))) return true
      return effect.children.some(affected)
    }
    return fiber.getEffects().some(affected)
  }
  if (inspect(ctx[Context.root].fiber)) return true
  for (const runtime of ctx.registry.values()) for (const fiber of runtime.fibers) if (inspect(fiber)) return true
  return false
}

/** Only the official unscoped root and suites establish the original registration.
 * Within that root duplicate names are rejected. An Agent scope can still shadow
 * the global tool, so both its current and declared identities must also match.
 */
export function nativeFileRoutes(
  ctx: Context,
  agent: Agent,
  definitions: ReadonlyMap<string, ToolDefinition>,
  admission: StepToolAdmission | undefined,
  selected: readonly NativeFileToolName[] | undefined,
): Set<NativeFileToolName> {
  const routed = new Set<NativeFileToolName>()
  if (
    !selected?.length ||
    !admission ||
    admission.agent !== agent ||
    admission.toolStep.agent !== agent ||
    !agent.ctx ||
    !selected.some((name) => definitions.has(name))
  )
    return routed

  try {
    const scopes = nativeToolScopes(ctx, agent)
    if (!scopes) return routed
    const { scopeOf, scopeChainOf } = scopes
    const subprocess = service(ctx, 'subprocess')
    if (
      !subprocess?.value ||
      service(agent.ctx, 'subprocess') !== subprocess ||
      Object.getPrototypeOf(subprocess.value)?.constructor !==
        namedExport(moduleOf(ctx, '@deepseek-ai/dsh-subprocess-local'), 'LocalSubprocessRuntime')
    )
      return routed
    const fs = localFilesystem(ctx)
    if (
      !fs ||
      service(agent.ctx, 'fs') !== service(ctx, 'fs') ||
      service(agent.ctx, 'workingDirectory') !== service(ctx, 'workingDirectory')
    )
      return routed
    const tools = ctx.get('tools', false)
    if (!tools) return routed
    const suite = providerAtScope(ctx, scopeOf, '@deepseek-ai/dsh-tool-fs')
    const search = providerAtScope(ctx, scopeOf, '@deepseek-ai/dsh-tool-fs-search')
    // Cordis dispatch returns callbacks without calling them. Where a dispatch
    // observer itself would receive instrumentation, preserve the DSH path.
    const observesFiles = () =>
      ctx.events.dispatch('emit', ['internal/dispatch']).length > 0 ||
      ['fs/observed', 'fs/write-intent', 'fs/edit-intent', 'fs/delete-intent'].some(
        (event) => ctx.events.dispatch('emit', [event]).length > 0,
      )
    for (const name of selected) {
      const definition = definitions.get(name)
      if (
        !definition ||
        // A shared execution host entry can resolve the target for each call, even after this step was admitted.
        definition.origin !== undefined ||
        hasDynamicToolHost(definition) ||
        !admission.toolStep.declares(definition) ||
        currentTool(tools, name, agent) !== definition ||
        currentTool(tools, name) !== definition
      )
        continue
      const isSearch = name === 'glob' || name === 'grep'
      const owner = isSearch ? search : suite
      if (!owner || service(owner.ctx, 'workingDirectory') !== service(ctx, 'workingDirectory')) continue
      if (isSearch) {
        if (service(owner.ctx, 'subprocess') !== service(ctx, 'subprocess')) continue
      } else if (
        service(owner.ctx, 'fs') !== service(ctx, 'fs') ||
        !registersFileTool(owner, name) ||
        observesFiles() ||
        (name !== 'read' && fs !== 'bare')
      )
        continue
      routed.add(name)
    }
    if (routed.size && hasFileExecutionPolicy(ctx, new Set([undefined, ...scopeChainOf(agent)]), scopeOf))
      routed.clear()
  } catch {
    // A root can disappear or a Loader entry can be replaced while a directory
    // is being prepared. Never remove a fallback on inconclusive evidence.
    routed.clear()
  }
  return routed
}
