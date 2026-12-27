import type { Context } from '@deepseek-ai/cordis'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import { RUN_CODE_NAME, type ToolDefinition } from '@deepseek-ai/dsh-tools'
import { isSkillLoader } from '../../domain/session/host-system-prompt.ts'
import { hasLocalToolHost } from '../handoff/execution-host.ts'
import { currentTool } from './current-tool.ts'
import { nativeFileRoutes, type ReadNativeFileTools } from './native-file-routing.ts'
import type { ReadStepToolAdmission } from './step-tool-admissions.ts'
import { createTeamToolContext } from '../teams/tool-context.ts'

export function bridgeInstructions(names: ReadonlyMap<string, ToolSchema>): string {
  const skillRoute = isSkillLoader(names.get('skill'))
    ? 'Load DSH catalog skills with the listed "skill" tool.'
    : names.has(RUN_CODE_NAME)
      ? `Use a DSH skill only if declared in the host SDK, through "${RUN_CODE_NAME}" as documented.`
      : 'If asked for a DSH skill, explain that this connection has no skill loader.'
  const readHint = names.has('read')
    ? ' For DSH read, omit offset and limit for the first page. The default limit is also the maximum. Read the current file before replacing it and merge any changes.'
    : ''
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
  const readRoutes = (selected = readNativeFileTools?.()) =>
    nativeFileRoutes(ctx, agent, definitions, readAdmission?.(agent), selected)
  const routed = readRoutes()
  const advertised = new Map(definitions)
  for (const name of routed) advertised.delete(name)
  // SSH retains the local workspace path, including for host-independent tools.
  // Consult the current selection both for the cache key and on every lease check.
  const readProjectTools = () => {
    const selected = readOpenCodeProjectTools?.()
    return selected?.length && hasLocalToolHost(ctx, agent.session) ? selected : []
  }
  return { agent, tools, teamContext, definitions: advertised, visible, routed, readRoutes, readProjectTools }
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
          [...bridge.routed].sort(),
          ...(readOpenCodeProjectTools ? [bridge.readProjectTools()] : []),
          schemaValueKey([...bridge.definitions.keys()].map((name) => bridge.visible.get(name)!)),
          ...[...bridge.definitions].map(([name, definition]) => [name, identity(definition)]),
        ])
  }
}
