import type { Context, Events } from '@deepseek-ai/cordis'
import { agentEvents, type Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { LlmError, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { isShareViewerMessage } from '../../contract/message-source.ts'
import { hostLocale } from './host-locale.ts'
import { sessionAudience } from './session-audience.ts'

function denied(ctx: Context | undefined) {
  return LlmError.fromFailure({
    code: 'ACP_SESSION_REFERENCE_DENIED',
    message: hostLocale(ctx)?.toLowerCase().startsWith('zh')
      ? '无法确认所有参与者均可读取引用的会话。请移除引用或检查会话的共享权限。此次输入尚未发送。'
      : 'Could not verify that everyone can read the referenced sessions. Remove the references or check sharing permissions. This input was not sent.',
  })
}

/** RC.2 confines viewer turns (including forks) through DSH tool guards.
 * Those guards cannot constrain a subprocess Agent's own private tools. */
function viewerDenied(ctx: Context | undefined) {
  return LlmError.fromFailure({
    code: 'ACP_LIVESHARE_VIEWER_UNSUPPORTED',
    message: hostLocale(ctx)?.toLowerCase().startsWith('zh')
      ? 'LiveShare 无法限制外部 Agent 自带的工具，访客输入未发送。请让所有者在本地发起，或使用受 DSH 权限控制的模型。'
      : 'LiveShare cannot limit an external Agent’s own tools. Viewer input was not sent. Ask the owner to send it locally or use a model with DSH-controlled tools.',
  })
}

function assertAcpSenders(ctx: Context | undefined, messages: readonly UserMessage[]) {
  if (messages.some(isShareViewerMessage)) throw viewerDenied(ctx)
}

function snapshotSources(ctx: Context | undefined, messages: readonly UserMessage[]): Set<string> {
  const sources = new Set<string>()
  for (const { source } of messages) {
    if (source.kind !== 'session-reference') continue
    if (source.version !== 1 || !Array.isArray(source.references) || !source.references.length) throw denied(ctx)
    for (const ref of source.references) {
      if (typeof ref?.sessionId !== 'string' || !ref.sessionId) throw denied(ctx)
      sources.add(ref.sessionId)
    }
  }
  return sources
}

/** A prepared recall has no principal of its own. Keep the original
 * callers even if another pre-step listener replaces the direct input. */
function referenceAccess(ctx: Context, destination: string, messages: readonly UserMessage[], sources: Set<string>) {
  const principals = new Set<Principal>()
  for (const { source } of messages) {
    if ('principal' in source && source.principal && source.principal.kind !== 'owner') principals.add(source.principal)
  }
  const audience = sessionAudience(ctx, destination, sources)
  const actorsAllowed = () => {
    if (!audience.current()) return false
    try {
      if (!principals.size) return true
      const policy = ctx.get('remoteAccess')
      if (!policy) return false
      for (const principal of principals) {
        for (const id of sources) {
          if (
            policy.decide({
              principal,
              action: 'session/events',
              resources: [{ kind: 'session', id: SessionId(id) }],
            }).kind !== 'allow'
          )
            return false
        }
      }
      return true
    } catch {
      return false
    }
  }
  const checkAudience = async (signal: AbortSignal | undefined) => {
    signal?.throwIfAborted()
    const allowed = await audience.canRead()
    signal?.throwIfAborted()
    if (!allowed || !actorsAllowed()) throw denied(ctx)
  }
  return { actorsAllowed, checkAudience }
}

/** Capture exactly the references admitted to a prompt or steering request,
 * including retries that did not run another pre-step. Retain only the ids
 * and principals so the synchronous RPC boundary can recheck live grants. */
export function admitAcpInput(ctx: Context | undefined, destination: string, messages: readonly UserMessage[]) {
  assertAcpSenders(ctx, messages)
  if (!messages.some(({ source }) => source.kind === 'session-reference')) return
  if (!ctx) throw denied(ctx)
  const access = referenceAccess(ctx, destination, messages, snapshotSources(ctx, messages))
  if (!access.actorsAllowed()) throw denied(ctx)
  return access
}

async function claimedSources(ctx: Context, messages: readonly UserMessage[]) {
  const sources = snapshotSources(ctx, messages)
  // The optional Host parser handles both Markdown drops and bare URIs.
  const { parseSessionReferenceText } = await import('@deepseek-ai/dsh-session-reference')
  for (const { source, content } of messages) {
    if (source.kind !== 'user') continue
    for (const block of content) {
      if (block.type !== 'text' || !block.text.includes('dsh-session:')) continue
      for (const ref of parseSessionReferenceText(block.text).references) sources.add(ref.sessionId)
    }
  }
  return sources
}

/** Check mentions before the native resolver can read or spill another
 * session. Check the resulting snapshots again before the loop appends them. */
export function installSessionReferenceGuard(ctx: Context, ownsProvider: (provider: string) => boolean): void {
  // A rejected turn stops the Host driver. Before DSH claims one queued
  // prompt, discard only a viewer prefix that would strand a direct prompt.
  // Leave mixed next-step claims to the resolver guard below.
  const reportDiscard = (agent: Agent) => {
    const error = viewerDenied(ctx)
    ctx.emit('api-session/error', agent.id, `${error.message} (${error.code})`)
  }
  const unblockOwner = (agent: Agent) => {
    const { nextStep, nextTurn } = agent.inbox
    if (nextStep.length || nextTurn.length < 2 || !isShareViewerMessage(nextTurn[0]!)) return
    const first = nextTurn.findIndex((message) => !isShareViewerMessage(message))
    if (first < 1) return
    const owner = nextTurn[first]!
    if (owner.source.kind !== 'user' && String(owner.source.kind) !== 'im') return
    const provider = agent.model.current()?.provider
    if (!provider || !ownsProvider(provider)) return
    agent.inbox.splice('next-turn', 0, first, [])
    reportDiscard(agent)
  }
  ctx.on('agent/status', ({ agent, status }) => {
    if (status === 'running') unblockOwner(agent)
  })
  ctx.on('agent/turn-stopping', ({ agent, signal }) => {
    if (!signal.aborted) unblockOwner(agent)
  })
  // The steering observer checks the queue in a microtask. A viewer must
  // never interrupt an in-flight request before the next pre-step runs.
  ctx.on('agent/inbox/inserted', ({ agent, message }) => {
    if (agent.status !== 'running' || !isShareViewerMessage(message)) return
    const provider = agent.model.current()?.provider
    if (!provider || !ownsProvider(provider)) return
    const pending = agent.inbox.nextStep.find((item) => item.id === message.id)
    if (pending && isShareViewerMessage(pending) && agent.inbox.remove(pending.id)) reportDiscard(agent)
  })

  const gate =
    (resolveMentions: boolean): Events['agent/pre-step'] =>
    async ({ agent, modelSelection, messages, signal, turn, step }, next) => {
      if (!ownsProvider(modelSelection.provider)) return next()
      try {
        if (messages.some(isShareViewerMessage)) {
          // RC.2 claims all steering plus one queued prompt. Rejecting the
          // whole claim would consume the owner's input too. The terminal
          // callback reads this same mutable array: keep the original direct
          // inputs in order, then let the resolver prepare their own recalls.
          // Already-prepared snapshots have no attributable sender.
          const direct = messages.filter(
            (message) =>
              !isShareViewerMessage(message) &&
              (message.source.kind === 'user' || String(message.source.kind) === 'im'),
          )
          if (!direct.length) throw viewerDenied(ctx)
          messages.splice(0, messages.length, ...direct)
          agentEvents(ctx, agent).emit('agent/error', { turn, step, error: viewerDenied(ctx) })
        }
        if (
          resolveMentions &&
          messages.some(
            ({ source, content }) =>
              source.kind === 'session-reference' ||
              (source.kind === 'user' &&
                content.some((block) => block.type === 'text' && block.text.includes('dsh-session:'))),
          )
        ) {
          const sources = await claimedSources(ctx, messages)
          if (sources.size) await referenceAccess(ctx, agent.id, messages, sources).checkAudience(signal)
        }
        const decision = await next()
        if (decision.kind !== 'enter') return decision
        assertAcpSenders(ctx, decision.messages)
        if (resolveMentions && decision.messages.some(({ source }) => source.kind === 'session-reference')) {
          const sources = snapshotSources(ctx, decision.messages)
          await referenceAccess(ctx, agent.id, [...messages, ...decision.messages], sources).checkAudience(signal)
        }
        return decision
      } catch (error) {
        if (
          !(error instanceof LlmError) ||
          (error.code !== 'ACP_SESSION_REFERENCE_DENIED' && error.code !== 'ACP_LIVESHARE_VIEWER_UNSUPPORTED')
        )
          throw error
        // Throwing before step/start returns the claim to the queue in RC.2,
        // blocking the owner's next prompt behind the refused input.
        agentEvents(ctx, agent).emit('agent/error', { turn, step, error })
        return { kind: 'reject' }
      }
    }

  // Always guard direct senders, including without the optional resolver.
  // The resolver also prepends its listener. Mount the snapshot checks after
  // it, including on late installation, so next() returns resolved messages.
  ctx.on('agent/pre-step', gate(false), { prepend: true })
  ctx.inject(['sessionReferenceResolver'], (scope) => {
    scope.on('agent/pre-step', gate(true), { prepend: true })
  })
}
