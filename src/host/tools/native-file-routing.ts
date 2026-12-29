import { Context } from '@deepseek-ai/cordis'
import type { EffectMeta, Events, Fiber } from '@deepseek-ai/cordis'
import { createRequire } from 'node:module'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import type { AcpPatchTarget } from '../../domain/policy/permissions.ts'
import { nativeFileToolNames, type NativeFileToolName } from '../../contract/delegation.ts'
import type { StepToolAdmission } from './step-tool-admissions.ts'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { hasLocalToolHost } from '../handoff/execution-host.ts'
import { currentTool } from './current-tool.ts'
import {
  moduleOf,
  namedExport,
  service,
  providerAtScope,
  nativeToolScopes,
  nativeToolProvider,
  someToolEffect,
} from './native-tool-provider.ts'

// Grants and local file substitution are decided before a concrete execution host is resolved.
export function hasDynamicToolHost(tool: ToolDefinition): boolean {
  return tool.host === 'explicit' || tool.resolveHost !== undefined
}

/** Supplied by the installed profile after matching the local launcher and workspace. */
export type ReadNativeFileTools = () => readonly NativeFileToolName[] | undefined

const passThroughPolicies = new WeakSet<EffectMeta>()

/** Record just this registration. A second guard in the very same fiber still
 * needs to preserve the Host tool, since a guard can inspect its arguments. */
export function registerNonFileGuard(ctx: Context, guard: Parameters<Context['tools']['guard']>[0]) {
  const dispose = ctx.tools.guard((exec) => {
    if (!nativeFileToolNames.some((name) => name === exec.name)) return guard(exec)
  })
  const effect = typeof dispose === 'function' && (Reflect.get(dispose, Context.effect) as EffectMeta | undefined)
  if (effect && effect.label === 'tools.guard()') passThroughPolicies.add(effect)
  return dispose
}

/** Keep the file bypass structural, including when the same fiber also
 * installs unrelated middleware that must retain the native DSH tools. */
export function registerNonFileExecution(ctx: Context, handler: Events['tools/execute']) {
  const dispose = ctx.on('tools/execute', function (exec, next) {
    if (nativeFileToolNames.some((name) => name === exec.name)) return next()
    return handler.call(this, exec, next)
  })
  const effect = Reflect.get(dispose, Context.effect) as EffectMeta | undefined
  if (effect?.label === 'ctx.on("tools/execute")') passThroughPolicies.add(effect)
  return dispose
}

/** Capture only a pending read's original rendering. This observer returns the
 * result unchanged and must not reroute searches in concurrent sessions. */
export function captureFileReadText(ctx: Context, target: object, pending: WeakMap<object, { text?: string }>) {
  const dispose = ctx.on('tools/execute', async (exec, next) => {
    if (exec !== target) return next()
    dispose()
    const result = await next()
    const read = pending.get(exec)
    const block = result.content.length === 1 ? result.content[0] : undefined
    if (read && !result.isError && block?.type === 'text') read.text = block.text
    return result
  })
  const effect = Reflect.get(dispose, Context.effect) as EffectMeta | undefined
  if (effect?.label === 'ctx.on("tools/execute")') passThroughPolicies.add(effect)
  return dispose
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

export function registersFileTool(fiber: Fiber, name: NativeFileToolName): boolean {
  const config = fiber.effectiveConfig
  if (typeof config !== 'object' || config === null) return false
  return name === 'apply_patch'
    ? (Reflect.get(config, 'applyPatch') ?? Reflect.get(config, 'edit')) === true
    : Reflect.get(config, name) === true
}

function declaresSandboxRequest(definition: ToolDefinition, args: Record<string, unknown>): boolean {
  const mode = args.sandbox_permissions
  const fields = plainToolRecord(definition.parameters.properties)
  const access = plainToolRecord(fields?.sandbox_permissions)
  return (
    (mode === 'workspace-write' || mode === 'danger-full-access') &&
    typeof args.justification === 'string' &&
    !!args.justification.trim() &&
    access?.type === 'string' &&
    Array.isArray(access.enum) &&
    access.enum.includes(mode) &&
    plainToolRecord(fields?.justification)?.type === 'string'
  )
}

/** Parse only an unambiguous wire argument with the executing suite's own parser.
 * An Agent tool, scoped override or unknown provider may speak another patch dialect. */
export function inspectDshPatch(
  ctx: Context,
  agent: Agent,
  definition: ToolDefinition | undefined,
  rawInput: unknown,
):
  { ambiguous: true } | { error: string } | { targets: readonly AcpPatchTarget[]; humanReviewOnly?: true } | undefined {
  const args = plainToolRecord(rawInput)
  const input = args?.input
  // Missing bodies and unknown approval fields stay on the original human request.
  if (
    !args ||
    !Object.hasOwn(args, 'input') ||
    Object.keys(args).some(
      (key) =>
        key !== 'input' &&
        key !== 'sandbox_permissions' &&
        key !== 'justification' &&
        !(key === 'toolSummary' && typeof args.toolSummary === 'string'),
    ) ||
    typeof input !== 'string' ||
    !input.trim()
  )
    return { ambiguous: true }
  // Sandbox requests must retain human review even if parsing or provenance checks fail.
  const sandbox = Object.hasOwn(args, 'sandbox_permissions') || Object.hasOwn(args, 'justification')
  const fallback = sandbox ? { ambiguous: true as const } : undefined
  if (input.length > 262_144 || definition?.name !== 'apply_patch') return fallback
  const fileTools = nativeToolProvider(ctx, agent, definition, '@deepseek-ai/dsh-tool-fs', (owner) =>
    registersFileTool(owner, 'apply_patch'),
  )
  if (!fileTools || (sandbox && !declaresSandboxRequest(definition, args))) return fallback
  try {
    const { parsePatch, PatchParseError } = createRequire(fileTools)('@deepseek-ai/dsh-fs-patch') as {
      parsePatch(input: string): readonly AcpPatchTarget[]
      PatchParseError: new (...args: never[]) => Error & { lineNumber: number; reason: string }
    }
    try {
      // Keep operation order and both ends of a move, never hunk contents.
      const targets = parsePatch(input).map(({ kind, path, moveTo }) => ({
        kind,
        path,
        ...(moveTo !== undefined && { moveTo }),
      }))
      if (targets.length) return sandbox ? { targets, humanReviewOnly: true } : { targets }
    } catch (error) {
      // Preserve preflight's original authority. Extra fields permit a
      // presentation hint, never a new automatic syntax denial.
      if (Object.keys(args).length !== 1 || !(error instanceof PatchParseError)) return fallback
      // Some parser explanations interpolate a path. Only copy fixed header diagnostics.
      const detail =
        error.reason === "Expected '*** Begin Patch'" || error.reason === "Expected '*** End Patch'"
          ? ': ' + error.reason
          : ''
      return { error: 'Invalid patch at line ' + error.lineNumber + detail }
    }
  } catch {
    // An optional peer or its precise registration could not be verified.
  }
  return fallback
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
  return someToolEffect(ctx, scopes, scopeOf, (fiber, effect) => {
    if (passThroughPolicies.has(effect)) return false
    if (effect.label === 'tools.guard()') return true
    const owners = standard.get(effect.label)
    return !!owners && (!fiber.runtime || !owners.includes(fiber.runtime.callback))
  })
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
    !selected.some((name) => definitions.has(name)) ||
    !hasLocalToolHost(ctx, agent.session)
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
