import { currentTool } from './current-tool.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { AcpHostSettlementError } from '../../runtime/session/mcp-lease.ts'
import type { ReadStepToolAdmission, StepToolAdmission } from './step-tool-admissions.ts'

interface ToolDirectoryOptions {
  readonly agent: Agent
  readonly tools: Pick<Context['tools'], 'get'>
  /** Exact advertised owners; replacement registrations never update this directory. */
  readonly definitions: ReadonlyMap<string, ToolDefinition>
  readonly readOnlyQueries?: ReadonlyMap<ToolDefinition, ToolDefinition['execute']>
  readonly lifetime: AbortSignal
  readonly isConnectionAvailable: () => boolean
  readonly isRoutedToAgent?: (definition: ToolDefinition) => boolean
  readonly isProjectGrantWithdrawn?: (name: string) => boolean
  readonly readAdmission?: ReadStepToolAdmission
}

interface ToolDirectoryPrompt {
  readonly signal: AbortSignal | undefined
  readonly generation: number
  readonly admission: StepToolAdmission | undefined
}

interface PermissionFence {
  readonly prompt: ToolDirectoryPrompt
  readonly signal: AbortSignal
  /** A set holds only ambiguous claims. All must remain live for a manual decision. */
  readonly target: ToolDefinition | Set<ToolDefinition>
}

/** One MCP lease's advertised directory and approval validity, separate from accepted execution. */
export class ToolDirectoryOwner {
  private readonly toolLifetimes: ReadonlyMap<string, AbortController>
  private readonly permissionFences = new WeakMap<object, PermissionFence>()
  private permissionGeneration = new AbortController()
  private promptSignal: AbortSignal | undefined
  private promptGeneration = 0

  constructor(private readonly options: ToolDirectoryOptions) {
    this.toolLifetimes = new Map([...options.definitions.keys()].map((name) => [name, new AbortController()]))
  }

  get prompt(): AbortSignal | undefined {
    return this.promptSignal
  }

  get generation(): number {
    return this.promptGeneration
  }

  beginPrompt(signal: AbortSignal): void {
    const admission = this.options.readAdmission?.(this.options.agent)
    if (this.options.readAdmission !== undefined && (admission === undefined || !admission.isActive()))
      throw new AcpHostSettlementError('ACP_HOST_TOOL_NOT_DISPATCHED')
    this.promptSignal = signal
    this.permissionGeneration.abort(new Error('ACP permission generation ended'))
    this.permissionGeneration = new AbortController()
    this.promptGeneration++
  }

  endPrompt(): void {
    this.permissionGeneration.abort(new Error('ACP prompt ended'))
    this.promptSignal = undefined
    this.promptGeneration++
  }

  capturePrompt(): ToolDirectoryPrompt {
    return {
      signal: this.promptSignal,
      generation: this.promptGeneration,
      admission: this.options.readAdmission?.(this.options.agent),
    }
  }

  isCurrent(captured: ToolDirectoryPrompt): boolean {
    return (
      captured.signal !== undefined &&
      !captured.signal.aborted &&
      this.promptSignal === captured.signal &&
      this.promptGeneration === captured.generation &&
      this.isLive() &&
      (this.options.readAdmission === undefined ||
        (this.options.readAdmission(this.options.agent) === captured.admission &&
          captured.admission?.isActive() === true))
    )
  }

  isLive(requireActive = true): boolean {
    if (this.options.lifetime.aborted || !this.options.isConnectionAvailable()) return false
    if (this.options.readAdmission === undefined) return true
    const admission = this.options.readAdmission(this.options.agent)
    return admission !== undefined && (!requireActive || admission.isActive())
  }

  isDefinitionLive(definition: ToolDefinition, requireActive = true): boolean {
    const { name } = definition
    if (this.toolLifetimes.get(name)?.signal.aborted === true) return false
    const { agent, tools, readAdmission, definitions } = this.options
    const admission = readAdmission?.(agent)
    if (readAdmission !== undefined && (admission === undefined || (requireActive && !admission.isActive())))
      return false
    const advertised = this.options.readOnlyQueries?.get(definition)
    if (
      advertised &&
      (definition.execute !== advertised || definition.host !== 'independent' || definition.resolveHost)
    )
      return false
    const registered = definitions.get(name)
    return (
      registered === definition &&
      !this.options.isProjectGrantWithdrawn?.(name) &&
      !this.options.isRoutedToAgent?.(registered) &&
      currentTool(tools, name, agent) === registered &&
      (admission === undefined || admission.toolStep.declares(registered))
    )
  }

  needsRefresh(): boolean {
    for (const definition of this.options.definitions.values())
      if (!this.isDefinitionLive(definition, false)) return true
    return false
  }

  revokeStaleTools(): void {
    for (const [name, definition] of this.options.definitions)
      if (!this.isDefinitionLive(definition, false))
        this.toolLifetimes.get(name)!.abort(new Error('DSH tool withdrawn'))
  }

  clearPermission(request: object): void {
    this.permissionFences.delete(request)
  }

  capturePermission(
    request: object,
    prompt: ToolDirectoryPrompt,
    target: ToolDefinition | Set<ToolDefinition>,
  ): AbortSignal {
    const signals = [this.options.lifetime, prompt.signal ?? AbortSignal.abort(), this.permissionGeneration.signal]
    for (const definition of target instanceof Set ? target : [target]) {
      const lifetime = this.toolLifetimes.get(definition.name)!
      if (!this.isDefinitionLive(definition)) lifetime.abort(new Error('DSH tool withdrawn'))
      signals.push(lifetime.signal)
    }
    const signal = AbortSignal.any(signals)
    this.permissionFences.set(request, { prompt, signal, target })
    return signal
  }

  permissionSignal(request: object): AbortSignal | undefined {
    return this.permissionFences.get(request)?.signal
  }

  validatePermission(request: object, identify: () => ToolDefinition | undefined): boolean {
    const fence = this.permissionFences.get(request)
    if (fence === undefined || fence.signal.aborted || !this.isCurrent(fence.prompt)) return false
    const { target } = fence
    if (target instanceof Set)
      return target.size > 0 && [...target].every((definition) => this.isDefinitionLive(definition))
    return identify() === target && this.isDefinitionLive(target)
  }
}
