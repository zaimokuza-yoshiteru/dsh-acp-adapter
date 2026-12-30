import type { Context, Fiber } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { createRequire } from 'node:module'
import { nativeToolProvider } from './native-tool-provider.ts'

const require = createRequire(import.meta.url)
// A new connection can reuse the same live definition. A replacement
// implementation needs a new registration to qualify for the hint again.
const knownHandlers = new WeakMap<ToolDefinition, ToolDefinition['execute']>()

// DSH's ToolSchema has no side-effect field. These are queries for every
// valid input in the pinned Host. Concurrency safety alone also covers writes.
function ownsQuery(owner: Fiber, name: string): boolean {
  const labels = owner.getEffects().map((effect) => effect.label)
  if (name === 'list_agents') {
    // The official control plugin always registers list_agents, wait_agent
    // and send_message. Only interrupt_agent is optional. Incomplete owners
    // must not vouch for another plugin's registration in the same scope.
    const config = owner.effectiveConfig
    const interrupt = typeof config !== 'object' || config === null || Reflect.get(config, 'interrupt') !== false
    return (
      labels.includes('subagent-control.waits()') &&
      labels.filter((label) => label === 'tools.register()').length === (interrupt ? 4 : 3)
    )
  }
  return labels.includes('tools.include()') && labels.includes('tool-agent-team.' + name)
}

/** Advertise an MCP hint only. Neither ACP approvals nor DSH execution policy
 * consult this result to grant permission. Unknown roots and shadows omit it. */
export function isNativeReadOnlyQuery(ctx: Context, agent: Agent, definition: ToolDefinition): boolean {
  const { name } = definition
  if (name !== 'list_agents' && name !== 'team_task_list' && name !== 'team_task_get') return false
  if (definition.host !== 'independent' || definition.origin || definition.resolveHost) return false
  const provider =
    name === 'list_agents' ? '@deepseek-ai/dsh-tool-subagent-control' : '@deepseek-ai/dsh-tool-agent-team'
  try {
    if (name !== 'list_agents' && ctx.get('agentTeams', false)?.isEnabled(agent) !== true) return false
    const path = nativeToolProvider(ctx, agent, definition, provider, (owner) => ownsQuery(owner, name))
    if (!path) return false
    const declared = require('../../../package.json') as { engines: { dsh: string } }
    const installed = createRequire(path)(provider + '/package.json') as { name?: string; version?: string }
    if (installed.name !== provider || installed.version !== declared.engines.dsh) return false
    const handler = knownHandlers.get(definition)
    if (handler) return handler === definition.execute
    knownHandlers.set(definition, definition.execute)
    return true
  } catch {
    return false
  }
}
