import { stagePlanReplay } from './identified-plans.ts'
import type { SessionLike } from '../../domain/session/session-facts.ts'
import { SessionId } from '@deepseek-ai/dsh-session/types'
import type { AcpProfileRuntime } from './profile-adapter.ts'
import type { AcpRuntimeBindingRef } from '../../runtime/session/session-runtime.ts'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { RequestError } from '@agentclientprotocol/sdk'
import type { AcpBindingData, AcpRecoveryState, AcpSidecar } from '../../persistence/sidecar.ts'
import { AcpClientError } from '../../protocol/v1/errors.ts'
import { isRetryableAcpSessionLock } from '../../protocol/v1/connection.ts'
import { isTemporaryDisconnect } from './original-session-setup.ts'
import type { HostExecutionOwners } from './host-execution-owners.ts'

/** A missing command, workspace or model cannot establish that the Agent lost its session. */
export function classifyRestoreFailure(error: unknown, sessionId: string) {
  const rpcError = error instanceof AcpClientError && error.cause instanceof RequestError ? error.cause : undefined
  const message = rpcError?.message ?? (error instanceof Error ? error.message : String(error))
  const absent = /\bsession(?:[ _-]?id)?(?:\s+['"`]?([^'"`\s]+)['"`]?)?[ _-]+(?:not[ _-]?found|does not exist)\b/i.exec(
    message,
  )
  if (
    (absent && (absent[1] === undefined || absent[1] === sessionId)) ||
    /\b(?:unknown[ _-]+session(?:[ _-]?id)?|no session found)\b/i.test(message) ||
    /会话不存在|(?:未找到|找不到)(?:该|此)?会话(?=$|[。：:，、(（\s])/.test(message) ||
    (rpcError?.code === -32002 &&
      typeof rpcError.data === 'object' &&
      rpcError.data !== null &&
      'uri' in rpcError.data &&
      rpcError.data.uri === sessionId)
  )
    return { kind: 'session-lost', cause: 'id-not-found', code: 'ACP_SESSION_NOT_FOUND' } as const
  if (
    /does not advertise session\/(?:load|resume)|cannot restore the (?:saved|original) (?:Agent )?session/i.test(
      message,
    )
  )
    return {
      kind: 'reconciliation-required',
      cause: 'capability-missing',
      code: 'ACP_RECONCILIATION_REQUIRED',
    } as const
  return { kind: 'reconnect-required', cause: 'load-failed', code: 'ACP_RECONNECT_REQUIRED' } as const
}

export function retryableRestoreReason(error: unknown): 'disconnect' | 'auth' | 'locked' | undefined {
  if (isTemporaryDisconnect(error)) return 'disconnect'
  if (!(error instanceof AcpClientError)) return
  if (error.kind === 'auth_required') return 'auth'
  if (isRetryableAcpSessionLock(error.cause)) return 'locked'
}

/** Only use during setup, before session/prompt. A later auth error can follow silent remote work. */
export function retryableRestoreMessage(
  error: unknown,
  locale: string | undefined,
  unsent: boolean,
): string | undefined {
  const reason = retryableRestoreReason(error)
  if (!reason) return
  if (locale?.startsWith('zh')) {
    const message = {
      locked: '原会话正被另一个 Agent 客户端使用。关闭该客户端后，可在此聊天再次发送。',
      auth: 'Agent 需要重新登录。登录后，可在此聊天再次发送。',
      disconnect: '连接原 Agent 会话时中断。连接恢复后，可在此聊天再次发送。',
    }[reason]
    return unsent ? `${message}这条消息尚未发送。` : message
  }
  const message = {
    locked: 'Another Agent client has the original session open. Close that client, then send again in this chat.',
    auth: 'The Agent requires sign-in. Sign in, then send again in this chat.',
    disconnect:
      'The connection to the original Agent session was interrupted. Once it is back, send again in this chat.',
  }[reason]
  return unsent ? `${message} This message was not sent.` : message
}

export function unsentAfterRestoreFailure(locale: string | undefined, missing: boolean): string {
  if (locale?.startsWith('zh'))
    return missing ? '找不到原 Agent 会话，这条消息尚未发送。' : '未能重连原 Agent 会话，这条消息尚未发送。'
  return missing
    ? 'The original Agent session could not be found. This message was not sent.'
    : 'The original Agent session could not be reconnected. This message was not sent.'
}

/** Retain recovery evidence even when durable storage is temporarily unavailable. */
export class ProfileRecovery {
  private readonly inMemoryRecoveryRequired = new Map<string, number>()
  private readonly inMemoryRecoveryStates = new Map<string, AcpRecoveryState>()
  constructor(
    private readonly sidecar: AcpSidecar | undefined,
    private readonly executionOwners: HostExecutionOwners,
    private readonly controlsChanged: ((sessionId: string) => void) | undefined,
    private readonly sessionOf: (sessionId: string) => SessionLike | undefined,
    private readonly warn?: (message: string) => void,
  ) {}

  assertDispatchable(key: string): void {
    const sharedFallback = this.executionOwners.getRecoveryFallback(key)
    if (sharedFallback !== undefined && sharedFallback.kind !== 'healthy')
      throw LlmError.fromFailure({
        message: sharedFallback.detail ?? 'ACP session requires recovery before another prompt',
        code: 'ACP_RECOVERY_REQUIRED',
      })
    try {
      this.executionOwners.assertQuiescent(key)
    } catch (error) {
      throw LlmError.fromFailure(
        {
          message: 'ACP Host tool execution is still active; recovery must wait for it to settle',
          code: 'ACP_RECOVERY_REQUIRED',
        },
        { cause: error },
      )
    }
    if (this.inMemoryRecoveryRequired.has(key))
      throw LlmError.fromFailure({
        message: 'ACP steering outcome requires explicit recovery before continuing',
        code: 'ACP_RECOVERY_REQUIRED',
      })
  }

  async unconfirmedSteering(key: string, provider: string): Promise<void> {
    const recovery: AcpRecoveryState = {
      dshSessionId: key,
      kind: 'outcome-unknown',
      cause: 'load-failed',
      detail: 'ACP steering acceptance could not be confirmed; inspect the Agent session before retrying',
      provider,
      updatedAt: Date.now(),
    }
    try {
      if (this.sidecar === undefined) throw new Error('ACP sidecar is unavailable')
      await this.sidecar.writeRecoveryState(recovery)
    } catch {
      this.remember(recovery)
    }
  }

  clear(sessionId: string): void {
    this.inMemoryRecoveryRequired.delete(sessionId)
    this.inMemoryRecoveryStates.delete(sessionId)
  }

  closeAdmission(): void {
    this.inMemoryRecoveryRequired.clear()
  }

  /** In-memory fail-closed fallback exposed through the existing recovery snapshot seam. */
  fallback(sessionId: string): AcpRecoveryState | undefined {
    const shared = this.executionOwners.getRecoveryFallback(sessionId)
    if (shared !== undefined) return shared
    const retained = this.inMemoryRecoveryStates.get(sessionId)
    if (retained !== undefined) return retained
    const updatedAt = this.inMemoryRecoveryRequired.get(sessionId)
    if (updatedAt === undefined) return undefined
    return {
      dshSessionId: sessionId,
      kind: 'outcome-unknown',
      cause: 'load-failed',
      detail: 'ACP steering acceptance could not be confirmed; inspect the Agent session before retrying',
      updatedAt,
    }
  }

  async block(
    sessionId: string,
    state: Omit<AcpRecoveryState, 'dshSessionId' | 'updatedAt'>,
    binding?: { readonly provider?: string; readonly agentSessionId?: string; readonly generation?: number },
    errorCode = 'ACP_RECONCILIATION_REQUIRED',
    userMessage = state.detail ?? 'ACP session requires recovery before another prompt',
  ): Promise<never> {
    const recovery: AcpRecoveryState = {
      dshSessionId: sessionId,
      ...state,
      ...(binding?.provider === undefined ? {} : { provider: binding.provider }),
      ...(binding?.agentSessionId === undefined ? {} : { acpSessionId: binding.agentSessionId }),
      ...(binding?.generation === undefined ? {} : { generation: binding.generation }),
      updatedAt: Date.now(),
    }
    try {
      if (this.sidecar === undefined) throw new Error('ACP sidecar is unavailable')
      await this.sidecar.writeRecoveryState(recovery)
    } catch {
      this.remember(recovery)
      // A failed recovery write cannot change the outcome of a dispatched fork.
      if (errorCode !== 'ACP_FORK_FAILED' && errorCode !== 'ACP_FORK_UNAVAILABLE')
        throw LlmError.fromFailure({
          message: 'ACP recovery state could not be persisted.',
          code: 'ACP_RECOVERY_STATE_UNAVAILABLE',
        })
    }
    throw LlmError.fromFailure({
      message: userMessage,
      code: errorCode,
    })
  }

  remember(state: AcpRecoveryState): void {
    this.inMemoryRecoveryRequired.set(state.dshSessionId, state.updatedAt)
    this.inMemoryRecoveryStates.set(state.dshSessionId, state)
    this.executionOwners.setRecoveryFallback(state)
    try {
      this.controlsChanged?.(state.dshSessionId)
    } catch {
      /* the local gate remains authoritative if a UI subscriber fails */
    }
  }

  async restoreBinding(
    sessionId: string,
    runtime: Pick<AcpProfileRuntime, 'restore' | 'lastRestoreRefreshedCancelledSession'>,
    binding: AcpBindingData,
    signal: AbortSignal | undefined,
    verification?: Pick<AcpRuntimeBindingRef, 'requireFreshConfig'>,
  ): Promise<void> {
    if (runtime.restore === undefined) throw new Error('ACP runtime cannot restore the original session')
    const plans = stagePlanReplay(sessionId, binding, this.sidecar, this.sessionOf(sessionId))
    let replayUpdates = 0
    let replayChars = 0
    const method = await runtime.restore(
      verification === undefined ? binding : { ...binding, ...verification },
      signal,
      (notification) => {
        plans.observe(notification)
        const { update } = notification
        replayUpdates++
        if (
          (update.sessionUpdate === 'agent_message_chunk' || update.sessionUpdate === 'agent_thought_chunk') &&
          update.content.type === 'text'
        )
          replayChars += update.content.text.length
      },
    )
    if (method === 'loaded' && !signal?.aborted) await plans.commit(this.warn)
    if (method === 'reused' && verification !== undefined) return
    try {
      await this.sidecar?.append(SessionId(sessionId), {
        kind: 'replay-assessment',
        data: {
          status: 'not-compared',
          method,
          detail: `ACP session ${method} (${String(replayUpdates)} staged updates, ${String(replayChars)} text characters)`,
          acpSessionId: binding.agentSessionId,
          generation: binding.generation,
        },
      })
    } catch (error) {
      // Audit storage cannot invalidate an already confirmed cancelled-session refresh.
      if (!runtime.lastRestoreRefreshedCancelledSession) throw error
    }
  }

  assertHostIdle(sessionId: string, recoveryAction = false): void {
    try {
      this.executionOwners.assertQuiescent(sessionId, recoveryAction)
    } catch (error) {
      throw LlmError.fromFailure(
        {
          message: 'ACP Host tool execution is still active; wait for it to settle before recovery',
          code: 'ACP_RECOVERY_REQUIRED',
        },
        { cause: error },
      )
    }
  }
}
