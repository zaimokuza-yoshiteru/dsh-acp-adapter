import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition, ToolExecutionSuccess } from '@deepseek-ai/dsh-tools'
import { hasLocalToolHost } from '../handoff/execution-host.ts'
import { nativeToolProvider } from './native-tool-provider.ts'

interface ForgePanel {
  revisit(sessionId: Agent['id'], signal: AbortSignal): Promise<void>
}

// This is only a refresh hint. Never extract a ref, URL or repository from
// Agent messages, shell arguments or output. DSH inspects the followed checkout,
// coalesces inspections and owns upstream discovery and dismissed bindings.
export function revisitForgePanel(
  ctx: Context,
  agent: Agent,
  definition: ToolDefinition,
  command: unknown,
  result: ToolExecutionSuccess,
  signal: AbortSignal,
): void {
  if (definition.name !== 'bash' && definition.name !== 'pwsh') return
  if (
    typeof command !== 'string' ||
    !/^(?:git (?:push|switch|checkout)|gh pr create|glab mr create)(?:[ \t]+[\w./:@+-]+)*$/.test(command) ||
    /(?:^|\s)(?:-n|--dry-run)(?:\s|$)/.test(command)
  )
    return
  const { value } = result
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    value.kind !== 'foreground' ||
    value.exitCode !== 0 ||
    value.signal !== null ||
    value.timedOut !== false ||
    value.aborted !== false ||
    typeof value.cwd !== 'string' ||
    value.stopped !== undefined ||
    signal.aborted
  )
    return
  try {
    const panel: ForgePanel | undefined = ctx.get('forgePanel')
    if (
      !panel ||
      ctx.get('agents', false)?.get(agent.id) !== agent ||
      ctx.get('workingDirectory', false)?.get(agent.session) !== value.cwd ||
      !hasLocalToolHost(ctx, agent.session) ||
      !nativeToolProvider(ctx, agent, definition, `@deepseek-ai/dsh-tool-${definition.name}`)
    )
      return
    void panel.revisit(agent.id, signal).catch(() => undefined)
  } catch {
    // The optional panel can disappear during settlement. Never retry a shell command for a UI failure.
  }
}
