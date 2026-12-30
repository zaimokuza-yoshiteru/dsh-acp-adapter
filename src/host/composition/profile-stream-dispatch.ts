import type { Context } from '@deepseek-ai/cordis'
import { hostLocale } from './host-locale.ts'
import { isDeepStrictEqual } from 'node:util'
import { LlmError, type GenerateOptions, type StreamChunk, type ToolSchema } from '@deepseek-ai/dsh-llm'
import type { SessionLike } from '../../domain/session/current-step-admission.ts'
import type { ConfirmedNamedModelSwitch } from './named-model-compaction.ts'
import type { ProfileGeneration } from './profile-models.ts'
import type { AcpLocalSettlementSink } from './profile-binding-settlement.ts'
import { AcpLocalSettlementError, type LocalSettlementOwner } from './local-settlement.ts'
import type { ProfileRecovery } from './profile-recovery.ts'
import { StreamHandoff } from './stream-handoff.ts'

function auxiliaryGuidance(purpose: string, zh: boolean): string {
  switch (purpose) {
    case 'auto-review':
      return zh
        ? 'DSH 自动审查无法使用 ACP 模型。请改用人工审批，或在 DSH 辅助模型设置中为自动审查选择原生模型。'
        : 'DSH Auto Review cannot use this ACP model. Use manual approval or select a non-ACP model for Auto review in DSH auxiliary model settings.'
    case 'session-title':
      return zh
        ? '请在 DSH 辅助模型设置中为会话标题选择原生模型。服务商将收到用户提示词，可能产生费用。'
        : 'For session titles, select a separate non-ACP provider and model in DSH auxiliary model settings. That provider receives user prompts and may charge for them.'
    case 'timeline-report':
      return zh
        ? '请在 DSH 辅助模型设置中为时间线报告选择原生模型，也可以直接打开时间线查看任务树。'
        : 'Select a non-ACP model for timeline reports in DSH auxiliary model settings or open Timeline to inspect the task tree.'
    case 'translation':
      return zh
        ? '请在 DSH 辅助模型设置中为翻译选择原生模型。服务商将收到待翻译文本，可能产生费用。'
        : 'Select a non-ACP model for translation in DSH auxiliary model settings. The provider receives text for translation and may charge for it.'
    default:
      return zh
        ? 'ACP 无法处理 DSH 辅助请求，请使用原生模型。'
        : 'This ACP Agent cannot run auxiliary DSH model requests.'
  }
}

// Reject before looking up a conversation and again when a queued request starts.
export function assertConversationRequest(options: GenerateOptions, ctx?: Context): void {
  if (options.purpose === undefined) return
  const message = auxiliaryGuidance(options.purpose, hostLocale(ctx)?.toLowerCase().startsWith('zh') === true)
  throw LlmError.fromFailure({ message, code: 'ACP_AUXILIARY_CALL' })
}

export interface HandoffOwner {
  stream: StreamHandoff
  generation: ProfileGeneration | undefined
  options: GenerateOptions
  toolDirectoryKey: unknown
  waitingForLaunchControls?: boolean
  replayOnSteeringFailure?: boolean
  off?: () => void
}

export class SteeringFailure extends Error {
  constructor(
    override readonly cause: unknown,
    readonly remoteRequestSent: boolean,
  ) {
    super(cause instanceof Error ? cause.message : String(cause))
    this.name = 'SteeringFailure'
  }
}

export function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError')
}

export async function awaitWithSignal<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortReason(signal))
    signal.addEventListener('abort', onAbort, { once: true })
    if (signal.aborted) onAbort()
  })
  try {
    return await Promise.race([promise, aborted])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

export async function waitForBindingSettlement(
  settlements: LocalSettlementOwner,
  sink: AcpLocalSettlementSink,
  profileId: string,
  sessionId: string,
  signal: AbortSignal,
) {
  signal.throwIfAborted()
  const existing = settlements.settlePending(sessionId, sink, profileId)
  try {
    await awaitWithSignal(existing, signal)
  } catch (error) {
    signal.throwIfAborted()
    if (!(error instanceof AcpLocalSettlementError)) throw error
    await settlements.wait(sessionId, signal)
  }
  signal.throwIfAborted()
}

interface StreamHost {
  readonly root: Context | undefined
  session(id: string): SessionLike | undefined
  settle(id: string, owner: object | undefined, signal: AbortSignal | undefined): Promise<void>
  execute(
    options: GenerateOptions,
    generation: ProfileGeneration | undefined,
    handoff: StreamHandoff,
    offset: number,
    confirmedSwitch?: ConfirmedNamedModelSwitch,
  ): AsyncIterable<StreamChunk>
  mcpKey: ((sessionId: string, schemas?: readonly ToolSchema[]) => unknown) | undefined
  log: ((message: string) => void) | undefined
}

/** One active stream per session. Drain or resume its exact owner before admitting another segment. */
export class ProfileStreamDispatch {
  constructor(
    private readonly handoffs: Map<string, HandoffOwner>,
    private readonly recovery: ProfileRecovery,
    private readonly host: StreamHost,
  ) {}

  async *stream(
    options: GenerateOptions,
    generation: ProfileGeneration | undefined,
    confirmedSwitch?: ConfirmedNamedModelSwitch,
  ): AsyncGenerator<StreamChunk> {
    assertConversationRequest(options, this.host.root)
    const key = String(options.sessionId ?? '')
    if (key.length > 0) {
      const session = this.host.session(key)
      const sessionOwner = session === undefined ? undefined : (session.identity ?? session)
      await this.host.settle(key, sessionOwner, options.signal)
    }
    this.recovery.assertDispatchable(key)
    const carry: StreamChunk[] = []
    let owner = this.handoffs.get(key)
    const retire = async (candidate: HandoffOwner): Promise<void> => {
      try {
        await candidate.stream.drain()
      } finally {
        this.detach(key, candidate)
      }
    }
    const partialAnswer = (candidate: HandoffOwner) =>
      candidate.replayOnSteeringFailure
        ? candidate.stream.takeRemainder().filter((chunk) => chunk.type !== 'finish')
        : []
    if (owner?.stream.closing) {
      await retire(owner)
      owner = undefined
    }
    if (owner !== undefined) {
      if (!owner.stream.suspended)
        throw LlmError.fromFailure({ message: 'ACP stream is already active', code: 'ACP_PROMPT_ALREADY_ACTIVE' })
      const sameToolDirectory =
        isDeepStrictEqual(owner.options.tools, options.tools) &&
        owner.toolDirectoryKey === this.host.mcpKey?.(key, options.tools)
      const compatible =
        owner.generation === generation &&
        owner.options.provider === options.provider &&
        owner.options.model === options.model &&
        owner.options.reasoningEffort === options.reasoningEffort &&
        sameToolDirectory &&
        owner.options.signal?.aborted !== true &&
        options.signal?.aborted !== true &&
        options.purpose === undefined
      let resumed = false
      // Each resume must establish its own policy before dispatch.
      owner.replayOnSteeringFailure = false
      try {
        resumed = compatible && (await owner.stream.resume?.(options)) === true
      } catch (error) {
        const localFailure = error instanceof SteeringFailure && !error.remoteRequestSent
        if (localFailure && error.cause instanceof LlmError && error.cause.code === 'ACP_SESSION_CWD_UNAVAILABLE') {
          throw error.cause
        }
        if (!localFailure) {
          await this.recovery.unconfirmedSteering(key, options.provider)
          await retire(owner).catch(() => undefined)
          yield* partialAnswer(owner)
        }
        throw LlmError.fromFailure(
          { message: error instanceof Error ? error.message : String(error), code: 'ACP_STEERING_FAILED' },
          {
            cause: error,
          },
        )
      }
      if (!resumed) {
        try {
          await owner.stream.drain()
          carry.push(...owner.stream.takeRemainder())
        } catch (error) {
          // Cancellation can fail after the old prompt has emitted more text.
          // Keep its owner until delivery ends and never start a replacement.
          yield* partialAnswer(owner)
          throw error
        } finally {
          this.detach(key, owner)
        }
        owner = undefined
      }
    }
    if (owner === undefined) {
      const stream = new StreamHandoff()
      // Capture admission identity now: resolving both keys after a reload
      // would compare the new registrations to themselves and permit stale steering.
      owner = {
        stream,
        generation,
        options,
        waitingForLaunchControls: true,
        toolDirectoryKey: this.host.mcpKey?.(key, options.tools),
      }
      const indices = new Map<number, number>()
      for (const chunk of carry) {
        if (chunk.type === 'finish') {
          // Cancellation is expected when replacing an idle/changed route.
          // Provider failures and limits must never become a successful retry.
          if (chunk.reason.kind === 'stop' || chunk.reason.kind === 'aborted') continue
          yield chunk
          return
        }
        if ('index' in chunk) {
          if (!indices.has(chunk.index)) indices.set(chunk.index, indices.size)
          yield { ...chunk, index: indices.get(chunk.index)! }
        } else yield chunk
      }
      stream.attach(this.host.execute(options, generation, stream, indices.size, confirmedSwitch))
      this.handoffs.set(key, owner)
      const captured = owner
      const cleanup = async (abandonSettlementWait = false): Promise<void> => {
        if (this.handoffs.get(key) !== captured || !stream.suspended) return
        try {
          if (abandonSettlementWait) await stream.drainAfterAbandon()
          else await stream.drain()
        } finally {
          this.detach(key, captured)
        }
      }
      const view = this.host.session(key)
      const offEnd = view?.watchTurnEnd?.(() => {
        void cleanup(true).catch(() => {
          try {
            this.host.log?.('ACP suspended stream cleanup failed')
          } catch {
            /* cleanup diagnostics are best effort */
          }
        })
      })
      const offRoute = view?.watchRouteChange?.(options.provider, () => cleanup(true))
      owner.off = () => {
        try {
          offEnd?.()
        } finally {
          offRoute?.()
        }
      }
    }
    const segment = owner.stream.segment()[Symbol.asyncIterator]()
    try {
      for (;;) {
        const next = await segment.next()
        if (next.done) break
        yield next.value
        if (next.value.type === 'finish') await owner.stream.acknowledgeTerminalFinish()
      }
    } finally {
      try {
        await segment.return?.(undefined)
      } finally {
        if (!owner.stream.suspended) this.detach(key, owner)
      }
    }
  }

  detach(key: string, owner: HandoffOwner): void {
    try {
      owner.off?.()
    } catch {
      try {
        this.host.log?.('ACP stream listener cleanup failed')
      } catch {
        /* listener cleanup diagnostics must not block owner retirement */
      }
    } finally {
      if (this.handoffs.get(key) === owner) this.handoffs.delete(key)
    }
  }
}
