import type { Context } from '@deepseek-ai/cordis'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { RUN_CODE_NAME, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isSkillLoader } from '../../domain/session/host-system-prompt.ts'
import { hasLocalToolHost } from '../handoff/execution-host.ts'
import { currentTool } from './current-tool.ts'
import { nativeFileRoutes, type ReadNativeFileTools } from './native-file-routing.ts'
import type { ReadStepToolAdmission } from './step-tool-admissions.ts'
import { createTeamToolContext } from '../teams/tool-context.ts'

function hasDshWriter(names: ReadonlyMap<string, ToolSchema>, delegated?: ReadonlySet<string>): boolean {
  return ['write', 'edit', 'apply_patch', 'str_replace_editor'].some((name) => names.has(name) && !delegated?.has(name))
}

export function bridgeInstructions(names: ReadonlyMap<string, ToolSchema>, preferNativeRead = false): string {
  const skillRoute = isSkillLoader(names.get('skill'))
    ? 'Load DSH catalog skills with the listed "skill" tool.'
    : names.has(RUN_CODE_NAME)
      ? `Use a DSH skill only if declared in the host SDK, through "${RUN_CODE_NAME}" as documented.`
      : 'If asked for a DSH skill, explain that this connection has no skill loader.'
  const hasWriter = hasDshWriter(names)
  let readHint = ''
  if (names.has('read')) {
    readHint = ' For DSH read, omit offset and limit for the first page. The default limit is also the maximum.'
    if (hasWriter) {
      readHint +=
        ' Before changing an existing file with DSH, load the entire file with DSH read and merge any changes. Agent-native reads do not refresh the DSH file version.'
      if (preferNativeRead) readHint += ' Prefer Agent-native reads for other tasks.'
    }
  } else if (hasWriter) {
    readHint = names.has('str_replace_editor')
      ? ' Use a complete str_replace_editor view before changing an existing file with DSH.'
      : ' If DSH requires a reread, stop and ask the user to check DSH read access. Agent-native reads do not refresh the DSH file version.'
  }
  if (names.has(RUN_CODE_NAME))
    readHint +=
      ' If a program needs a file version, check the program tools for a DSH reader. Reread the whole file and merge changes if available. Otherwise stop and report the missing reader.'
  return `Use this server's listed names and schemas for DSH tools and skills. DSH sandbox and approval rules apply here; Agent-native tools keep their own rules. Never invoke DSH skills through native skill tools or copy them into native skill directories. ${skillRoute}${readHint}`
}

function schemaValueKey(schemas: readonly ToolSchema[]): string {
  const stable = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stable)
    if (value === null || typeof value !== 'object') return value
    return Object.fromEntries(
      Object.entries(value)
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, stable(item)]),
    )
  }
  // The directory has already ordered and deduplicated tool names.
  return JSON.stringify(schemas.map(stable))
}

export function bridgeDefinitions(
  ctx: Context,
  sessionId: string,
  schemas: readonly ToolSchema[] | undefined,
  readAdmission?: ReadStepToolAdmission,
  readNativeFileTools?: ReadNativeFileTools,
  readOpenCodeProjectTools?: () => readonly string[],
) {
  if (schemas === undefined) return undefined
  const agent = ctx.get('agents', false)?.get(sessionId as never)
  const tools = ctx.get('tools', false)
  if (agent === undefined || tools === undefined) return undefined
  const admission = readAdmission?.(agent)
  if (readAdmission !== undefined && admission === undefined) return undefined
  const teamContext = createTeamToolContext(ctx, agent)
  const visible = new Map<string, ToolSchema>()
  const duplicates = new Set<string>()
  for (const schema of schemas) {
    if (visible.has(schema.name)) duplicates.add(schema.name)
    else visible.set(schema.name, schema)
  }
  const definitions = new Map<string, ToolDefinition>()
  // The selected root owns every callable entry, including PTC's run_code transport.
  for (const name of [...visible.keys()].sort()) {
    if (duplicates.has(name)) continue
    const definition = currentTool(tools, name, agent)
    if (definition !== undefined && (admission === undefined || admission.toolStep.declares(definition))) {
      definitions.set(name, definition)
    }
  }
  if (definitions.size === 0) return undefined
  const readRoutes = (selected = readNativeFileTools?.()) => {
    const preferred = nativeFileRoutes(ctx, agent, definitions, readAdmission?.(agent), selected)
    // Native reads cannot establish an execution-host version after restore, fork
    // or a conflicting write. Keep the admitted reader alongside any DSH writer.
    const routed = new Set(preferred)
    if (hasDshWriter(definitions, preferred)) routed.delete('read')
    return { preferred, routed }
  }
  const { preferred, routed } = readRoutes()
  const advertised = new Map(definitions)
  for (const name of routed) advertised.delete(name)
  // SSH retains the local workspace path, including for host-independent tools.
  // Consult the current selection both for the cache key and on every lease check.
  const readProjectTools = () => {
    const selected = readOpenCodeProjectTools?.()
    if (!selected?.length || !hasLocalToolHost(ctx, agent.session)) return []
    // An observation listener in another session can temporarily bring a
    // native tool back onto MCP. It must not pick up a dormant project grant.
    const native = readNativeFileTools?.()
    return native?.length ? selected.filter((name) => !native.some((tool) => tool === name)) : selected
  }
  return {
    agent,
    tools,
    teamContext,
    definitions: advertised,
    // Neither a duplicate declaration nor a reader withdrawn mid-call is
    // evidence that this directory was intentionally issued without a reader.
    noFileReader: !visible.has('read') && !visible.has('str_replace_editor'),
    visible,
    preferred,
    routed,
    readRoutes,
    readProjectTools,
  }
}

/** Registry-owned identity keys track scoped tool and visible schema changes. */
export function createDshToolBridgeKey(readAdmission?: ReadStepToolAdmission) {
  const identities = new WeakMap<object, number>()
  let nextIdentity = 0
  const identity = (value: object): number => {
    let id = identities.get(value)
    if (id === undefined) {
      id = ++nextIdentity
      identities.set(value, id)
    }
    return id
  }
  return (
    ctx: Context,
    sessionId: string,
    schemas?: readonly ToolSchema[],
    readNativeFileTools?: ReadNativeFileTools,
    readOpenCodeProjectTools?: () => readonly string[],
  ): unknown => {
    const bridge = bridgeDefinitions(
      ctx,
      sessionId,
      schemas,
      readAdmission,
      readNativeFileTools,
      readOpenCodeProjectTools,
    )
    return bridge === undefined
      ? undefined
      : JSON.stringify([
          identity(bridge.agent),
          bridge.noFileReader,
          [...bridge.preferred].sort(),
          ...(readOpenCodeProjectTools ? [bridge.readProjectTools()] : []),
          schemaValueKey([...bridge.definitions.keys()].map((name) => bridge.visible.get(name)!)),
          ...[...bridge.definitions].map(([name, definition]) => [name, identity(definition)]),
        ])
  }
}
