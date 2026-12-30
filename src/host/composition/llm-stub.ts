/**
 * Model discovery for one configured Agent. AcpProfileAdapter delegates its
 * picker and Settings queries here and owns the live conversation stream.
 */
/// <reference types="node" />

import os from 'node:os'
import { errorMessage } from '@deepseek-ai/dsh-error'
import { acpRouteNames, disambiguateModelLabels } from '../../contract/model-labels.ts'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type {
  GenerateOptions,
  LlmModelInfo,
  LlmModelReasoningInfo,
  LlmProviderInfo,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type * as acp from '@agentclientprotocol/sdk'
import { acpProbeConfigKey, acpProbeFresh } from '../../domain/session/agent-config.ts'
import type { AcpStubAgentConfig } from '../../domain/session/agent-config.ts'
import { effectiveRuntimeOf, retiredAgentReason } from '../../contract/agent-config.ts'
import { matchesReviewer, type CliReviewer } from '../../contract/review-cli.ts'
import { modelProbeOptions, supportsAgentManagedModels } from '../../agents/compatibility.ts'
import { supportsPersonalOAuth } from '../../agents/antigravity.ts'
import { acpConfigOptionsSnapshot } from '../../protocol/v1/config-options.ts'
import { optionsForModel, reasoningChoices } from '../../domain/session/acp-config-options.ts'
import { acpCanonicalHash16 } from '../../persistence/sidecar.ts'
import { AcpClientConnection } from '../../protocol/v1/connection.ts'
import { AcpClientError } from '../../protocol/v1/errors.ts'
import { providerFailureHint } from '../../contract/turn-failure.ts'
import type { ProviderErrorCode } from '../../protocol/v1/request-error.ts'
import type {
  AcpErrorKind,
  AcpProbeCleanup,
  AcpProbeOptions,
  AcpProbePhase,
  AcpProbeResult,
} from '../../protocol/v1/types.ts'
import type { AcpSpawnPlanView } from '../../runtime/process/types.ts'
import type { SubprocessSeamResolution } from '../../runtime/process/subprocess.ts'
import {
  ACP_CURRENT_CONFIG_MODEL_ID,
  acpDeclaredModelRoute,
  acpModelConfigOption,
  acpModelSelection,
} from '../../contract/model-selection.ts'
import { redactSecretText } from '../../domain/observability/redaction.ts'

/** Probes run separately from live conversations and their working directories. */
export interface AcpProbeRuntimePreparationInput {
  readonly provider: string
  readonly config: AcpStubAgentConfig
  readonly argv: string[]
}

/**
 * The preparer owns any directory it supplies for session/new. The adapter
 * calls cleanup on every exit and reports failures separately from discovery.
 */
export interface AcpProbeRuntimePreparation {
  readonly plan: AcpSpawnPlanView
  /** When omitted, the connection owns and removes its temporary directory. */
  readonly cwd?: string
  readonly cleanup: () => Promise<void> | void
}

export type AcpProbeRuntimePreparer = (input: AcpProbeRuntimePreparationInput) => Promise<AcpProbeRuntimePreparation>

export interface AcpStubAdapterOptions {
  /**
   * Current agent configs keyed by FULL route id (`acp-<id>`). Read on every
   * call so settings changes reach the adapter without re-instantiation.
   */
  agents: () => ReadonlyMap<string, AcpStubAgentConfig>
  /** Connection knobs forwarded to every probe (tests shorten the teardown ladder). */
  probeOptions?: AcpProbeOptions
  /** If the host process service is unavailable, fail before creating any files. */
  subprocess: SubprocessSeamResolution
  /** Supply the probe process environment and disposable directory through the host. */
  prepareProbe?: AcpProbeRuntimePreparer
  onWarn?: (message: string) => void
  /** Process teardown warnings retain the affected provider's identity. */
  onProcessWarn?: (provider: string, message: string) => void
}

type ProbeFailureKind = AcpErrorKind | ProviderErrorCode

/** One cached probe outcome; failures are cached too (see {@link AcpStubAdapter.listModels}). */
export interface AcpProbeCacheEntry {
  /** Config hash the entry was produced from. */
  readonly key: string
  /** `Date.now()` at write; the health endpoint displays it. */
  readonly at: number
  readonly result:
    | {
        readonly kind: 'ok'
        readonly models: readonly LlmModelInfo[]
        readonly authMethods: readonly acp.AuthMethod[]
        readonly agentInfo: acp.Implementation | null | undefined
        readonly agentCapabilities: acp.AgentCapabilities | undefined
        /** Cleanup failures degrade health even if model discovery succeeded. */
        readonly cleanup?: AcpProbeCleanup
        /** Health metadata. A refresh discovers changes to the Agent's capabilities. */
        readonly capabilityHash: string
        readonly protocolVersion: number | undefined
        /** Bounded session-scoped configuration snapshot used for exact model resolution. */
        readonly modes?: acp.SessionModeState
        readonly configOptions: readonly acp.SessionConfigOption[] | undefined
        /** Omitted when every model uses the session’s reasoning choices. */
        readonly modelConfigOptions?: Readonly<Record<string, readonly acp.SessionConfigOption[]>>
      }
    | {
        readonly kind: 'error'
        readonly failureKind: ProbeFailureKind
        readonly personalOAuth?: boolean
        readonly error: LlmError
        readonly probePhase: AcpProbePhase | undefined
      }
}

/** Verified selection metadata is independent of the latest probe's health outcome. */
type AcpVerifiedModelCatalog = Pick<
  Extract<AcpProbeCacheEntry['result'], { kind: 'ok' }>,
  'models' | 'configOptions' | 'modelConfigOptions'
> & { readonly key: string }

/** Resolve ACP thought-level metadata into DSH's adapter-owned reasoning shape. */
export function reasoningInfoFromConfigOptions(
  configOptions: readonly acp.SessionConfigOption[] | undefined,
): LlmModelReasoningInfo | undefined {
  const choices = reasoningChoices(configOptions)
  if (!choices) return undefined
  const efforts = choices.entries.map((entry) => ({
    id: ReasoningEffortId(entry.value),
    name: entry.name,
    ...(entry.description === undefined || entry.description === null ? {} : { description: entry.description }),
  }))
  const current = choices.current
  return {
    efforts,
    ...(efforts.some((effort) => effort.id === current) ? { defaultEffort: ReasoningEffortId(current) } : {}),
  }
}

export function probeModels(provider: string, configOptions: AcpProbeResult['configOptions']): LlmModelInfo[] {
  const option = acpModelConfigOption(configOptions)
  const seen = new Set<string>()
  const models: LlmModelInfo[] = []
  for (const entry of option?.options ?? []) {
    // SessionConfigSelectOptions is a flat option list OR a group list; devin's
    // 40-variant catalog arrives grouped. Flatten without assuming either.
    const options = 'options' in entry ? entry.options : [entry]
    for (const item of options) {
      // LlmRuntime.listModels rejects duplicates with INVALID_CATALOG, which
      // would fail the whole provider row — dedupe at the source instead.
      if (seen.has(item.value)) continue
      seen.add(item.value)
      models.push({
        provider,
        id: acpDeclaredModelRoute(item.value),
        name: item.name,
        ...(item.description === undefined || item.description === null ? {} : { description: item.description }),
      })
    }
  }
  if (models.length === 0)
    return [{ provider, id: ACP_CURRENT_CONFIG_MODEL_ID, name: acpRouteNames.en.agentCurrentConfiguration }]
  return disambiguateModelLabels(models)
}

/** A missing model is conclusive only for a fresh catalog from the actual reviewer's verified launch. */
export function checkedReviewModels(
  agent: CliReviewer,
  profile: AcpStubAgentConfig,
  snapshot: AcpProbeCacheEntry | undefined,
) {
  if (
    snapshot?.result.kind === 'ok' &&
    matchesReviewer(agent, snapshot.result.agentInfo) &&
    acpProbeFresh(snapshot, acpProbeConfigKey(profile), Date.now())
  )
    return snapshot.result.models
  if (
    agent !== 'devin' &&
    agent !== 'opencode' &&
    snapshot?.result.kind === 'ok' &&
    !matchesReviewer(agent, snapshot.result.agentInfo)
  )
    return []
  return undefined
}

export function supportsNamedModelSwitch(
  result: Pick<
    Extract<AcpProbeCacheEntry['result'], { kind: 'ok' }>,
    'agentInfo' | 'agentCapabilities' | 'configOptions'
  >,
  profile?: AcpStubAgentConfig,
): boolean {
  const option = acpModelConfigOption(result.configOptions)
  return (
    result.agentCapabilities?.loadSession === true &&
    supportsAgentManagedModels(result.agentInfo?.name, profile) &&
    option !== undefined &&
    option.options.some((entry) =>
      'options' in entry
        ? entry.options.some((item) => item.value === option.currentValue)
        : entry.value === option.currentValue,
    )
  )
}

/** Limit model picker errors to the first redacted line. */
export function boundedProbeDiagnostic(value: string): string {
  const firstLine = redactSecretText(value).split(/\r?\n/, 1)[0]?.trim() ?? ''
  return firstLine.length > 240 ? `${firstLine.slice(0, 237)}...` : firstLine
}

/** The UI translates the failure kind. Other hosts can show the English fallback. */
function acpProbeFailure(
  error: unknown,
  config: AcpStubAgentConfig,
): { kind: ProbeFailureKind; error: LlmError; phase: AcpProbePhase | undefined } {
  const phase = error instanceof AcpClientError ? error.probePhase : undefined
  const wrap = (
    kind: ProbeFailureKind,
    message: string,
  ): { kind: ProbeFailureKind; error: LlmError; phase: AcpProbePhase | undefined } => ({
    kind,
    error: LlmError.fromFailure({ message, code: 'ACP_PROBE_FAILED' }, { cause: error }),
    phase,
  })
  if (error instanceof AcpClientError) {
    const ref = ` [${error.correlationId}]`
    if (error.providerCode) return wrap(error.providerCode, providerFailureHint(error.providerCode, false) + ref)
    switch (error.kind) {
      case 'spawn-failure':
        return wrap(
          error.kind,
          `Cannot start ACP agent command "${config.command}" (not found or not executable). Check its command and arguments in ACP settings${ref}`,
        )
      case 'auth_required': {
        const hint = config.loginHint === undefined ? 'sign in with the agent CLI' : `run \`${config.loginHint}\``
        return wrap(
          error.kind,
          `ACP agent "${config.command}" requires authentication. ${hint}, then re-check it in ACP settings${ref}`,
        )
      }
      case 'resource-exhausted':
        return wrap(
          error.kind,
          `ACP agent "${config.command}" reported resource or usage quota exhaustion: ${boundedProbeDiagnostic(error.message) || 'resource exhausted'}${ref}`,
        )
      case 'timeout':
        return wrap(
          error.kind,
          `ACP agent "${config.command}" did not answer initialization or session configuration discovery before the probe timeout. Verify the command, then re-check it in ACP settings${ref}`,
        )
      case 'aborted':
        return wrap(error.kind, `ACP agent probe for "${config.command}" was cancelled${ref}`)
      case 'crash':
        return wrap(
          error.kind,
          `The Agent disconnected during model discovery. Check its connection in ACP settings.${ref}`,
        )
      case 'protocol-error':
        return wrap(
          error.kind,
          `ACP agent probe protocol error: ${boundedProbeDiagnostic(error.message) || 'invalid ACP response'}${ref}`,
        )
    }
  }
  const message =
    typeof error === 'string' ||
    (typeof error === 'object' && error !== null && 'message' in error && typeof error.message === 'string')
      ? errorMessage(error)
      : ''
  return wrap(
    'protocol-error',
    `ACP agent probe for "${config.command}" failed: ${boundedProbeDiagnostic(message) || 'invalid ACP response'}`,
  )
}

/** A send can race background discovery. Its exact row has priority over
 * passive picker metadata. Cancelling a send never cancels another session. */
class ModelDiscoveryQueue {
  readonly rejected = new Set<string>()
  private readonly waiting = new Map<string, Set<() => void>>()
  first(): string | undefined {
    return this.waiting.keys().next().value
  }

  async wait(model: string, probe: AbortSignal, caller?: AbortSignal): Promise<void> {
    const signal = caller ? AbortSignal.any([probe, caller]) : probe
    signal.throwIfAborted()
    const done = Promise.withResolvers<void>()
    const finish = () => done.resolve()
    const group = this.waiting.get(model) ?? new Set()
    this.waiting.set(model, group)
    group.add(finish)
    signal.addEventListener('abort', finish, { once: true })
    try {
      await done.promise
      signal.throwIfAborted()
    } finally {
      signal.removeEventListener('abort', finish)
      if (group.delete(finish) && group.size === 0) this.waiting.delete(model)
    }
  }

  resolve(model: string): void {
    for (const done of this.waiting.get(model) ?? []) done()
    this.waiting.delete(model)
  }

  finish(): void {
    for (const id of this.waiting.keys()) this.resolve(id)
  }
}

/**
 * Probe helper owned by one ACP profile adapter. `stream()` throws guidance;
 * `listModels` serves that profile's shared ModelPicker/Settings probe cache.
 * Both success and failure are cached by config hash. Settings/health consumes
 * the latest outcome, while model selection can retain the last verified
 * catalog after an automatic refresh failure for the same configuration.
 */
export class AcpStubAdapter extends LlmAdapter {
  private readonly options: AcpStubAdapterOptions
  private readonly probeOptions: AcpProbeOptions
  private readonly cache = new Map<string, AcpProbeCacheEntry>()
  private readonly lastGoodCatalog = new Map<string, AcpVerifiedModelCatalog>()
  /** In-flight probes, so concurrent catalog builds share one spawn per route. */
  private readonly inflight = new Map<
    string,
    {
      key: string
      promise: Promise<readonly LlmModelInfo[]>
      abort: AbortController
      queue: ModelDiscoveryQueue
    }
  >()
  private readonly preferred = new Map<string, string>()
  private readonly pendingCleanup = new Set<Promise<void>>()

  /** Only a real selection may reorder discovery. DSH resolves the entire picker in parallel. */
  preferModel(provider: string, model: string): void {
    const route = acpModelSelection(model)
    if (route.kind === 'declared-model') this.preferred.set(provider, route.value)
    else this.preferred.delete(provider)
  }

  async waitForModel(provider: string, model: string, preparing: boolean, signal?: AbortSignal): Promise<void> {
    const pending = this.inflight.get(provider)
    const entry = this.cache.get(provider)
    if (!pending || entry?.key !== pending.key || entry.result.kind !== 'ok' || entry.result.cleanup) return
    const route = acpModelSelection(model)
    if (route.kind !== 'declared-model' || (!preparing && this.preferred.get(provider) !== route.value)) return
    if (optionsForModel(entry.result, model) !== undefined || pending.queue.rejected.has(route.value)) return
    await pending.queue.wait(route.value, pending.abort.signal, signal)
  }

  async close(): Promise<void> {
    this.invalidateProbe()
    await Promise.allSettled(this.pendingCleanup)
  }

  constructor(options: AcpStubAdapterOptions) {
    super()
    this.options = options
    this.probeOptions = options.probeOptions ?? {}
  }

  override providerInfo(provider: string): LlmProviderInfo {
    const config = this.options.agents().get(provider)
    // Unknown route (a stale registration mid-swap) degrades to the bare id —
    // LlmRuntime refuses an empty name, and the registry's facts guard real swaps.
    return { id: provider, name: config === undefined ? provider : `${config.name} · ACP` }
  }

  override async listModels(provider: string, onProgress?: () => void): Promise<readonly LlmModelInfo[]> {
    const config = this.options.agents().get(provider)
    if (config === undefined) {
      throw LlmError.fromFailure({
        message: `ACP provider "${provider}" is no longer configured; refresh the model catalog`,
        code: 'ACP_UNKNOWN_PROVIDER',
      })
    }
    const retired = retiredAgentReason(provider.replace(/^acp-/, ''), config)
    if (retired !== undefined) throw LlmError.fromFailure({ message: retired, code: 'ACP_AGENT_RETIRED' })
    const key = acpProbeConfigKey(config)
    const cached = this.cache.get(provider)
    if (cached !== undefined && acpProbeFresh(cached, key, Date.now())) {
      if (cached.result.kind === 'ok') return cached.result.models
      const catalog = this.lastGoodCatalog.get(provider)
      if (catalog?.key === key) return catalog.models
      if (cached.result.personalOAuth) return probeModels(provider, undefined)
      throw cached.result.error
    }
    const pending = this.inflight.get(provider)
    if (pending !== undefined && pending.key === key) return await pending.promise
    pending?.abort.abort()
    const abort = new AbortController()
    const queue = new ModelDiscoveryQueue()
    const ready = Promise.withResolvers<readonly LlmModelInfo[]>()
    let published = false
    const progress = () => {
      if (abort.signal.aborted) return
      try {
        onProgress?.()
      } catch {
        this.options.onWarn?.('Could not notify model discovery listeners')
      }
    }
    const finished = this.probeAndCache(provider, config, key, abort.signal, queue, (models) => {
      if (published) progress()
      else {
        published = true
        ready.resolve(models)
      }
    })
      .finally(() => {
        if (this.inflight.get(provider)?.abort === abort) this.inflight.delete(provider)
        queue.finish()
        if (published) progress()
      })
      .then(ready.resolve, ready.reject)
    this.pendingCleanup.add(finished)
    void finished.then(() => this.pendingCleanup.delete(finished))
    this.inflight.set(provider, { key, abort, queue, promise: ready.promise })
    return await ready.promise
  }

  /**
   * This route never serves a model call. The error is what a session whose
   * selection points at an ACP route surfaces (: switching a blank
   * session to an ACP provider mid-life reports guidance, and the runtime
   * normalizes the throw into a terminal stream failure).
   */
  override stream(_options: GenerateOptions): AsyncIterable<StreamChunk> {
    throw LlmError.fromFailure({
      message:
        'An ACP provider does not execute through the native model-call path. Select the ACP model for a new session instead',
      code: 'ACP_STUB_ROUTE',
    })
  }

  /** Drop probe outcomes and retained catalogs so an explicit re-check starts fresh. */
  invalidateProbe(provider?: string): void {
    if (provider === undefined) {
      for (const item of this.inflight.values()) item.abort.abort()
      this.inflight.clear()
      this.preferred.clear()
      this.cache.clear()
      this.lastGoodCatalog.clear()
      return
    }
    this.inflight.get(provider)?.abort.abort()
    this.inflight.delete(provider)
    this.preferred.delete(provider)
    this.cache.delete(provider)
    this.lastGoodCatalog.delete(provider)
  }

  /** A saved profile can replace a running launch under the same route. */
  probeInFlight(provider: string, key: string): boolean {
    return this.inflight.get(provider)?.key === key
  }

  /** Last cached probe outcome for the health endpoint; undefined when never probed. */
  probeSnapshot(provider: string): AcpProbeCacheEntry | undefined {
    return this.cache.get(provider)
  }

  /** Session configuration from the last verified catalog for the current config. */
  configOptions(provider: string): readonly acp.SessionConfigOption[] | undefined {
    return this.currentCatalog(provider)?.configOptions
  }

  /** Configuration confirmed after selecting one model in the disposable
   * probe session. A missing model-specific result cannot borrow another
   * model's reasoning choices. Agents without model-specific discovery keep
   * their original session-scoped snapshot. */
  configOptionsForModel(provider: string, model: string): readonly acp.SessionConfigOption[] | undefined {
    const catalog = this.currentCatalog(provider)
    return catalog && optionsForModel(catalog, model)
  }

  private currentCatalog(provider: string): AcpVerifiedModelCatalog | undefined {
    const config = this.options.agents().get(provider)
    const catalog = this.lastGoodCatalog.get(provider)
    return config !== undefined && catalog?.key === acpProbeConfigKey(config) ? catalog : undefined
  }

  private async probeAndCache(
    provider: string,
    config: AcpStubAgentConfig,
    key: string,
    signal: AbortSignal,
    queue: ModelDiscoveryQueue,
    partial: (models: readonly LlmModelInfo[]) => void,
  ): Promise<readonly LlmModelInfo[]> {
    let personalOAuth: boolean | undefined
    const publish = (probe: AcpProbeResult | Omit<AcpProbeResult, 'cleanup'>) => {
      signal.throwIfAborted()
      const models = probeModels(provider, probe.configOptions)
      const entry = {
        key,
        at: Date.now(),
        result: {
          kind: 'ok',
          models,
          authMethods: probe.authMethods,
          agentInfo: probe.agentInfo,
          agentCapabilities: probe.agentCapabilities,
          ...('cleanup' in probe ? { cleanup: probe.cleanup } : {}),
          capabilityHash: acpCanonicalHash16(probe.agentCapabilities ?? null),
          protocolVersion: probe.protocolVersion,
          ...(probe.modes ? { modes: probe.modes } : {}),
          configOptions: acpConfigOptionsSnapshot(probe.configOptions),
          ...(probe.modelConfigOptions === undefined
            ? {}
            : {
                modelConfigOptions: Object.fromEntries(
                  Object.entries(probe.modelConfigOptions).map(([model, options]) => [
                    model,
                    acpConfigOptionsSnapshot(options) ?? [],
                  ]),
                ),
              }),
        },
      } satisfies AcpProbeCacheEntry
      this.cache.set(provider, entry)
      this.lastGoodCatalog.set(provider, {
        key,
        models,
        configOptions: entry.result.configOptions,
        ...(entry.result.modelConfigOptions === undefined
          ? {}
          : { modelConfigOptions: entry.result.modelConfigOptions }),
      })
      return models
    }
    const warn = (message: string) => {
      const sink = this.options.onWarn
      if (sink) sink(message)
      else process.stderr.write(`dsh-acp: ${message}\n`)
    }
    let preparation: AcpProbeRuntimePreparation | undefined
    try {
      const resolution = this.options.subprocess
      if (!resolution.ok) throw new AcpClientError('spawn-failure', resolution.message, { category: 'config' })
      const argv = [config.command, ...config.args]
      const preparer = this.options.prepareProbe
      preparation = preparer === undefined ? undefined : await preparer({ provider, config, argv })
      signal.throwIfAborted()
      const runtimeId = effectiveRuntimeOf(provider.replace(/^acp-/, ''), config)
      // Resolve reasoning choices on the selected model before offering them to the user.
      const modelDiscovery = modelProbeOptions(runtimeId, config)
      const onProcessWarn =
        this.probeOptions.onProcessWarn ??
        (this.options.onProcessWarn === undefined
          ? undefined
          : (message: string) => this.options.onProcessWarn!(provider, message))
      const probe = await AcpClientConnection.probe(
        preparation === undefined
          ? { argv, cwd: os.tmpdir(), env: { ...config.env }, subprocess: resolution.seam }
          : {
              argv,
              cwd: preparation.cwd ?? os.tmpdir(),
              env: {},
              spawnPlan: preparation.plan,
              subprocess: resolution.seam,
            },
        {
          ...this.probeOptions,
          ...(runtimeId === 'antigravity' && {
            onSessionAuthRequired: (methods: readonly acp.AuthMethod[]) => {
              personalOAuth = supportsPersonalOAuth(methods)
            },
          }),
          ...(preparation?.cwd === undefined ? {} : { cwd: preparation.cwd }),
          ...modelDiscovery,
          signal,
          onModelCatalog: (probe) => partial(publish(probe)),
          getPreferredModel: () => queue.first() ?? this.preferred.get(provider),
          onModelRejected: (id) => {
            queue.rejected.add(id)
            queue.resolve(id)
          },
          onPreferredModelOptions: (model, options) => {
            const current = this.cache.get(provider)
            if (signal.aborted || current?.key !== key || current.result.kind !== 'ok') return
            const result = current.result
            const modelConfigOptions = {
              ...result.modelConfigOptions,
              [model]: acpConfigOptionsSnapshot(options) ?? [],
            }
            this.cache.set(provider, { ...current, result: { ...result, modelConfigOptions } })
            this.lastGoodCatalog.set(provider, {
              key,
              models: result.models,
              configOptions: result.configOptions,
              modelConfigOptions,
            })
            queue.resolve(model)
            partial(result.models)
          },
          ...(onProcessWarn === undefined ? {} : { onProcessWarn }),
        },
      )
      return publish(probe)
    } catch (error: unknown) {
      signal.throwIfAborted()
      const failure = acpProbeFailure(error, config)
      this.cache.set(provider, {
        key,
        at: Date.now(),
        result: {
          kind: 'error',
          failureKind: failure.kind,
          error: failure.error,
          probePhase: failure.phase,
          ...(personalOAuth !== undefined && { personalOAuth }),
        },
      })
      const catalog = this.lastGoodCatalog.get(provider)
      if (catalog?.key === key) {
        warn(
          `probe refresh failed for "${provider}" (${failure.error.message}); preserving previous verified model catalog`,
        )
        return catalog.models
      }
      // Keep the first interactive turn reachable without marking the probe healthy.
      if (personalOAuth) return probeModels(provider, undefined)
      throw failure.error
    } finally {
      if (preparation !== undefined) {
        try {
          await preparation.cleanup()
        } catch (error: unknown) {
          warn(
            `probe runtime cleanup failed for "${provider}" (${error instanceof Error ? error.message : String(error)}); the disposable probe root may linger until the next probe sweep`,
          )
        }
      }
    }
  }
}
