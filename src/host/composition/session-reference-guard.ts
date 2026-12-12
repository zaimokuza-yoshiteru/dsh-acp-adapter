import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-api-remote-access'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { LlmError, type UserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { hostLocale } from './host-locale.ts'

function denied(ctx: Context | undefined) {
  return LlmError.fromFailure({
    code: 'ACP_SESSION_REFERENCE_DENIED',
    message: hostLocale(ctx)?.toLowerCase().startsWith('zh')
      ? '无法确认所有参与者均可读取引用的会话。请移除引用或检查会话的共享权限。此次输入尚未发送。'
      : 'Could not verify that everyone can read the referenced sessions. Remove the references or check sharing permissions. This input was not sent.',
  })
}

interface ShareDirectory {
  list(): Promise<{ shares: readonly { sessionIds: readonly string[] }[] }>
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
  const needsDirectory = [...principals].some(({ kind }) => String(kind) === 'share-viewer')
  const actorsAllowed = () => {
    try {
      if (needsDirectory && !ctx.get('liveshareShares')) return false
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
  // Every share of the destination will publish this snapshot in the log,
  // even when the owner is the only person sending this message.
  const checkAudience = async (signal: AbortSignal | undefined) => {
    try {
      signal?.throwIfAborted()
      const directory: ShareDirectory | undefined = ctx.get('liveshareShares')
      if (directory) {
        const { shares } = await directory.list()
        for (const share of shares) {
          if (!share.sessionIds.includes(destination)) continue
          for (const id of sources) if (!share.sessionIds.includes(id)) throw denied(ctx)
        }
      }
    } catch {
      signal?.throwIfAborted()
      // Never include a source id, title, or underlying service error.
      throw denied(ctx)
    }
    signal?.throwIfAborted()
    if (!actorsAllowed()) throw denied(ctx)
  }
  return { actorsAllowed, checkAudience }
}

/** Capture exactly the references admitted to a prompt or steering request,
 * including retries that did not run another pre-step. Retain only the ids
 * and principals so the synchronous RPC boundary can recheck live grants. */
export function admitSessionReferences(
  ctx: Context | undefined,
  destination: string,
  messages: readonly UserMessage[],
) {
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
  // The resolver also prepends its listener. Install after it, including
  // when it mounts late, so next() returns the resolved immutable snapshot.
  ctx.inject(['sessionReferenceResolver'], (scope) => {
    scope.on(
      'agent/pre-step',
      async ({ agent, modelSelection, messages, signal }, next) => {
        if (!ownsProvider(modelSelection.provider)) return next()
        if (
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
        if (decision.kind === 'enter' && decision.messages.some(({ source }) => source.kind === 'session-reference')) {
          const sources = snapshotSources(ctx, decision.messages)
          await referenceAccess(ctx, agent.id, [...messages, ...decision.messages], sources).checkAudience(signal)
        }
        return decision
      },
      { prepend: true },
    )
  })
}
