import { isDeepStrictEqual } from 'node:util'
import type * as acp from '@agentclientprotocol/sdk'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { AcpStubAgentConfig } from '../../domain/session/agent-config.ts'
import type { AcpLogFields } from '../../domain/observability/logging.ts'
import type { SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import { acpLaunchEnvironment, profileLauncher } from '../../domain/session/launch-fingerprint.ts'
import { windowsAgentCommand } from '../../runtime/process/windows-npm-launch.ts'
import { buildAcpSpawnPlan } from '../../domain/policy/sandbox.ts'
import {
  acpModelConfigOption,
  acpModelSelection,
  isAcpAgentManagedModel,
  isAcpCurrentConfigModel,
} from '../../contract/model-selection.ts'
import { acpSelectOption } from '../../contract/config-options.ts'
import { acpRouteNames } from '../../contract/model-labels.ts'
import {
  AcpStubAdapter,
  supportsNamedModelSwitch,
  reasoningInfoFromConfigOptions,
  type AcpProbeCacheEntry,
} from './llm-stub.ts'
import { acpSelectValues } from './session-controls.ts'
import type { AcpProfileRuntime } from './profile-adapter.ts'

export function snapshotProfile(profile: AcpStubAgentConfig | undefined): AcpStubAgentConfig | undefined {
  if (profile === undefined) return undefined
  return {
    ...profile,
    args: [...profile.args],
    env: { ...profile.env },
    ...(profile.modelDefaultReasoningEfforts && {
      modelDefaultReasoningEfforts: { ...profile.modelDefaultReasoningEfforts },
    }),
  }
}

/** Changes to picker defaults refresh DSH metadata without replacing a probe or a live runtime. */
export function sameReasoningDefaults(a: AcpStubAgentConfig, b: AcpStubAgentConfig): boolean {
  return (
    a.defaultReasoningEffort === b.defaultReasoningEffort &&
    isDeepStrictEqual(a.modelDefaultReasoningEfforts, b.modelDefaultReasoningEfforts)
  )
}

function reasoningDefaults(
  config: AcpStubAgentConfig,
  listedModel: string | undefined,
  reasoning: LlmResolvedModelInfo['reasoning'],
): LlmResolvedModelInfo['reasoning'] {
  if (!reasoning || listedModel === undefined) return reasoning
  const selection = acpModelSelection(listedModel)
  if (selection.kind !== 'declared-model') return reasoning
  const overrides = config.modelDefaultReasoningEfforts
  const modelDefault = overrides && Object.hasOwn(overrides, selection.value) ? overrides[selection.value] : undefined
  for (const preferred of [modelDefault, config.defaultReasoningEffort]) {
    if (preferred === undefined) continue
    const match = reasoning.efforts.find((effort) => effort.id === preferred)
    if (match) return { ...reasoning, defaultEffort: match.id }
  }
  return reasoning
}

export interface ProfileGeneration {
  readonly id: string
  readonly config: AcpStubAgentConfig
  readonly probe: {
    listModels(provider: string, onProgress?: () => void): Promise<readonly LlmModelInfo[]>
    preferModel?(provider: string, model: string): void
    waitForModel?(provider: string, model: string, preparing: boolean, signal?: AbortSignal): Promise<void>
    close?(): Promise<void>
    probeSnapshot?(provider: string): AcpProbeCacheEntry | undefined
    probeInFlight?(provider: string, key: string): boolean
    invalidateProbe?(provider: string): void
    configOptions?(provider: string): readonly acp.SessionConfigOption[] | undefined
    configOptionsForModel?(provider: string, model: string): readonly acp.SessionConfigOption[] | undefined
  }
}

/**
 * Build the model-directory probe with the same native launch environment as
 * a real ACP session.  The profile route is also queried directly by the
 * stock ModelPicker, so it cannot use the old `{ ...profile.env }` shortcut:
 * that shortcut asks the subprocess host to tombstone PATH and makes a CLI
 * appear healthy in Remote health while failing when its model list opens.
 */
export function createNativeProfileProbe(
  profileId: string,
  subprocess: SubprocessSeamResolution,
  config: AcpStubAgentConfig,
  log?: (message: string, fields?: AcpLogFields) => void,
): AcpStubAdapter {
  return new AcpStubAdapter({
    agents: () => new Map([[`acp-${profileId}`, config]]),
    subprocess,
    ...(log === undefined
      ? {}
      : {
          onProcessWarn: (provider: string, message: string) =>
            log(message, { acpProvider: provider, operation: 'probe-process', result: 'warning' }),
        }),
    prepareProbe: async ({ config: probeConfig, argv }) => {
      const env = await acpLaunchEnvironment({ config: probeConfig })
      const launcher = profileLauncher(profileId, probeConfig)
      const prefix = await windowsAgentCommand(launcher, env, subprocess.ok ? subprocess.seam : undefined)
      const plan = buildAcpSpawnPlan({
        mode: 'danger-full-access',
        argv: [...prefix, ...argv.slice(1)],
        env,
      })
      return {
        plan,
        cleanup: () => undefined,
      }
    },
  })
}

/** Share one immutable launch generation and its probe across picker, health and preparation. */
export class ProfileModelCatalog {
  private probeGeneration: ProfileGeneration | undefined
  private readonly retiringProbes = new Set<Promise<void>>()
  private closed = false
  private readonly discoveryListeners = new Set<() => void>()
  constructor(
    private readonly profileId: string,
    private readonly readConfig: () => AcpStubAgentConfig | undefined,
    private readonly probeFactory: (config: AcpStubAgentConfig) => ProfileGeneration['probe'],
    private readonly locale: () => string | undefined,
    private readonly currentInputModalities: (
      provider: string,
      model: string,
      generation: ProfileGeneration,
    ) => LlmResolvedModelInfo['inputModalities'],
    private readonly launchIdentity: (profile: AcpStubAgentConfig) => string,
    private readonly onModelsChanged: (provider: string) => void,
  ) {
    this.probeGeneration = this.generationOfSnapshot(snapshotProfile(readConfig()))
  }

  async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    const generation = this.currentProbeGeneration()
    if (generation === undefined) return []
    // Preserve provider-local failures for the native catalog's error row.
    // An empty success hides the route and can remain cached after recovery.
    const models = await this.readModelCatalog(generation, provider)
    if (models.some((model) => isAcpCurrentConfigModel(model.id)) && this.locale()?.toLowerCase().startsWith('zh'))
      return models.map((model) => {
        if (isAcpCurrentConfigModel(model.id)) return { ...model, name: acpRouteNames.zh.agentCurrentConfiguration }
        return model
      })
    return models
  }

  /** A composer that opened before the native picker finished discovery receives that same result. */
  subscribeDiscoveryChanges(listener: () => void): () => void {
    this.discoveryListeners.add(listener)
    return () => {
      this.discoveryListeners.delete(listener)
    }
  }

  private async readModelCatalog(generation: ProfileGeneration, provider: string): Promise<readonly LlmModelInfo[]> {
    const before = generation.probe.probeSnapshot?.(provider)
    try {
      return await generation.probe.listModels(provider, () => {
        if (this.probeGeneration?.probe !== generation.probe) return
        for (const listener of this.discoveryListeners) listener()
        this.onModelsChanged(provider)
      })
    } finally {
      if (this.probeGeneration?.probe === generation.probe && generation.probe.probeSnapshot?.(provider) !== before)
        for (const listener of this.discoveryListeners) listener()
    }
  }

  /** The profile adapter is the single probe cache owner for both ModelPicker and health. */
  probeSnapshot(routeId: string): AcpProbeCacheEntry | undefined {
    return this.currentProbeGeneration()?.probe.probeSnapshot?.(routeId)
  }

  supportsNamedModelSwitch(provider: string): boolean {
    const result = this.probeSnapshot(provider)?.result
    return result?.kind === 'ok' && supportsNamedModelSwitch(result, this.readConfig())
  }

  invalidateProbe(routeId: string): void {
    this.currentProbeGeneration()?.probe.invalidateProbe?.(routeId)
    for (const listener of this.discoveryListeners) listener()
  }

  /** A replacement can start immediately. The adapter still owns the old
   * process until its pending discovery RPCs and session cleanup settle. */
  private retire(probe: ProfileGeneration['probe']): void {
    const dispose = async () => {
      if (probe.close) await probe.close()
      else probe.invalidateProbe?.(`acp-${this.profileId}`)
    }
    const pending = dispose()
    this.retiringProbes.add(pending)
    void pending.then(
      () => this.retiringProbes.delete(pending),
      () => {
        // Keep the rejection for close() to report after all siblings settle.
      },
    )
  }

  async close(): Promise<void> {
    this.closed = true
    const generation = this.probeGeneration
    this.probeGeneration = undefined
    this.discoveryListeners.clear()
    if (generation) this.retire(generation.probe)
    const settled = await Promise.allSettled(this.retiringProbes)
    this.retiringProbes.clear()
    const failures = settled.filter((result) => result.status === 'rejected')
    if (failures.length)
      throw new AggregateError(
        failures.map((result) => result.reason),
        'ACP probe cleanup failed',
      )
  }

  async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    const generation = this.currentProbeGeneration()
    if (generation === undefined)
      throw LlmError.fromFailure({
        message: `ACP profile "${this.profileId}" is no longer configured`,
        code: 'ACP_UNKNOWN_PROFILE',
      })
    return this.resolveModelForGeneration(provider, model, generation, signal, false)
  }

  generationOf(profile: AcpStubAgentConfig | undefined): ProfileGeneration | undefined {
    if (this.closed || profile === undefined) return undefined
    // The runtime key is deliberately secret-free.  Keep the immutable launch
    // config in the generation value, but only expose a canonical fingerprint
    // hash in maps/errors so credentials can never become an index or log.
    const id = this.launchIdentity(profile)
    if (this.probeGeneration?.id === id) {
      // Keep an already prepared call's snapshot intact, including during discovery.
      if (!sameReasoningDefaults(this.probeGeneration.config, profile))
        this.probeGeneration = { ...this.probeGeneration, config: profile }
      return this.probeGeneration
    }
    const generation = this.generationOfSnapshot(profile)
    const previous = this.probeGeneration
    this.probeGeneration = generation
    if (previous && previous.probe !== generation?.probe) this.retire(previous.probe)
    return generation
  }

  /** Resolve the picker/probe catalogue against the latest saved profile.
   * Existing ACP runtimes retain their immutable generation; only catalogue
   * discovery moves to the new launch fingerprint. */
  currentProbeGeneration(): ProfileGeneration | undefined {
    return this.generationOf(snapshotProfile(this.readConfig()))
  }

  generationOfSnapshot(profile: AcpStubAgentConfig | undefined): ProfileGeneration | undefined {
    if (profile === undefined) return undefined
    return {
      id: this.launchIdentity(profile),
      config: profile,
      probe: this.probeFactory(profile),
    }
  }

  async resolveModelForGeneration(
    provider: string,
    model: string,
    generation: ProfileGeneration,
    signal?: AbortSignal,
    preparing = true,
  ): Promise<LlmResolvedModelInfo> {
    const models = await this.readModelCatalog(generation, provider)
    if (signal?.aborted) signal.throwIfAborted()
    const found = models.find((entry) => entry.id === model)
    if (found) await generation.probe.waitForModel?.(provider, model, preparing, signal)
    signal?.throwIfAborted()
    // Reasoning on a managed route belongs to the selected model's live
    // session controls. A provider-wide probe describes a different session.
    const advertised = isAcpAgentManagedModel(model)
      ? undefined
      : reasoningInfoFromConfigOptions(
          generation.probe.configOptionsForModel === undefined
            ? generation.probe.configOptions?.(provider)
            : generation.probe.configOptionsForModel(provider, model),
        )
    const reasoning = reasoningDefaults(generation.config, found?.id, advertised)
    const { inputModalities: _probeModalities, ...identity } = found ?? { provider, id: model, name: model }
    const inputModalities = this.currentInputModalities(provider, model, generation)
    return {
      ...identity,
      ...(reasoning === undefined ? {} : { reasoning }),
      ...(inputModalities === undefined ? {} : { inputModalities }),
    }
  }
}

/**
 * Align the stock DSH request with the live ACP session before the durable
 * dispatch WAL. This is intentionally a narrow session-scoped adapter seam:
 * it never changes native routes or DSH permission presets.
 */
export async function convergeConfig(
  runtime: AcpProfileRuntime,
  options: Pick<GenerateOptions, 'model' | 'reasoningEffort' | 'signal'>,
  beforeDispatch?: () => void,
): Promise<void> {
  // Legacy embedding fakes without the new runtime property are not an ACP
  // session implementation. Keep their existing contract; the real runtime
  // always declares configOptions, including an explicit undefined value.
  if (!('configOptions' in runtime)) return
  const selection = acpModelSelection(options.model)
  // This host-only route deliberately leaves Agent-owned model configuration
  // untouched, including Agents that do not implement configuration options.
  if (selection.kind === 'current-config' && options.reasoningEffort === undefined) return
  const snapshot = runtime.configOptions
  if (snapshot === undefined)
    throw LlmError.fromFailure({
      message: 'ACP session did not advertise configuration options required by the selected model',
      code: 'ACP_CONFIG_UNSUPPORTED',
    })
  const modelOption = acpModelConfigOption(snapshot)
  // ACP option lists describe values that may be selected now. They do not
  // necessarily repeat a legacy value that an older, resumed session is
  // already using. Treat the Agent-confirmed current value as valid even
  // when it has disappeared from the selectable catalog; only a requested
  // change must still be present in `options`.
  if (
    selection.kind === 'declared-model' &&
    (modelOption === undefined ||
      (modelOption.currentValue !== selection.value && !acpSelectValues(modelOption).has(selection.value)))
  ) {
    throw LlmError.fromFailure({
      message: `ACP session does not allow model "${options.model}"`,
      code: 'ACP_CONFIG_UNSUPPORTED',
    })
  }
  const previousModel = modelOption?.currentValue
  const modelChanged = selection.kind === 'declared-model' && previousModel !== selection.value
  const applyOption = async (
    option: Extract<acp.SessionConfigOption, { type: 'select' }>,
    value: string,
  ): Promise<void> => {
    if (runtime.setConfigOption === undefined)
      throw LlmError.fromFailure({
        message: 'ACP runtime cannot change its model configuration',
        code: 'ACP_CONFIG_UNSUPPORTED',
      })
    try {
      await runtime.setConfigOption(option.id, value, options.signal, beforeDispatch)
    } catch (error) {
      if (error instanceof LlmError && error.code === 'ACP_MODEL_SWITCH_UNAVAILABLE') throw error
      throw LlmError.fromFailure(
        {
          ...(error instanceof LlmError ? error.failure : {}),
          message: `ACP configuration could not be applied: ${error instanceof Error ? error.message : String(error)}`,
          code: 'ACP_CONFIG_SYNC_FAILED',
        },
        { cause: error },
      )
    }
    if (runtime.configOptions?.find((entry) => entry.id === option.id)?.currentValue !== value) {
      throw LlmError.fromFailure({
        message: `ACP agent did not confirm configuration "${option.id}"`,
        code: 'ACP_CONFIG_SYNC_FAILED',
      })
    }
  }
  if (!modelChanged && options.reasoningEffort === undefined) return
  if (modelChanged && selection.kind === 'declared-model') await applyOption(modelOption!, selection.value)
  if (options.reasoningEffort === undefined) return
  // A model change can change the available reasoning values. Always inspect
  // the confirmed response snapshot rather than the pre-change object.
  const confirmedSnapshot = runtime.configOptions
  if (confirmedSnapshot === undefined)
    throw LlmError.fromFailure({
      message: 'ACP agent did not return a configuration snapshot',
      code: 'ACP_CONFIG_SYNC_FAILED',
    })
  const reasoningOption = acpSelectOption(confirmedSnapshot, 'reasoning')
  try {
    const requestedReasoning = String(options.reasoningEffort)
    if (
      reasoningOption === undefined ||
      (reasoningOption.currentValue !== requestedReasoning && !acpSelectValues(reasoningOption).has(requestedReasoning))
    ) {
      throw LlmError.fromFailure({
        message: `ACP session does not allow reasoning effort "${String(options.reasoningEffort)}"`,
        code: 'ACP_CONFIG_UNSUPPORTED',
      })
    }
    if (reasoningOption.currentValue !== requestedReasoning) {
      await applyOption(reasoningOption, requestedReasoning)
    }
  } catch (error) {
    if (!modelChanged) throw error
    // A model switch may invalidate the requested effort. Restore the
    // previous model before failing closed so a half-applied configuration
    // cannot surprise the next turn.
    try {
      const rollbackOption = acpModelConfigOption(runtime.configOptions)
      if (
        rollbackOption === undefined ||
        previousModel === undefined ||
        !acpSelectValues(rollbackOption).has(previousModel)
      )
        throw new Error('previous model is no longer selectable')
      await applyOption(rollbackOption, previousModel)
    } catch (rollbackError) {
      throw LlmError.fromFailure(
        {
          message: `ACP configuration failed and the previous model could not be restored; inspect the Agent session (${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)})`,
          code: 'ACP_CONFIG_SYNC_FAILED',
        },
        { cause: error },
      )
    }
    throw LlmError.fromFailure(
      {
        ...(error instanceof LlmError ? error.failure : { code: 'ACP_CONFIG_SYNC_FAILED' }),
        message: `ACP reasoning configuration is unavailable for the selected model; the previous model was restored (${error instanceof Error ? error.message : String(error)})`,
      },
      { cause: error },
    )
  }
}
