import type {} from '@deepseek-ai/dsh-llm/types'
import { isDeepStrictEqual } from 'node:util'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Context } from '@deepseek-ai/cordis'
import { createUserMessage, type UserMessage } from '@deepseek-ai/dsh-llm'
import type { Session } from '@deepseek-ai/dsh-session'
import type { SessionObservation } from '@deepseek-ai/dsh-session-query'
import type { Principal } from '@deepseek-ai/dsh-typert-protocol'
import { pluginRecordOf } from '@deepseek-ai/dsh-session-store'
import type {} from '@deepseek-ai/dsh-api-session-controller'
import { unsentModelSwitchRecord, unsentModelSwitchSchema } from '../../domain/session/unsent-model-switch.ts'
import { observedLength, readObservedEvents } from './observation-events.ts'
import { serviceIdentity } from './service-identity.ts'

/** Wakes the native inbox without copying an already-visible user message into history. */
export const managedModelResendSource = 'dsh-acp-adapter/resend'
declare module '@deepseek-ai/dsh-llm/types' {
  interface MessageSourceMap {
    'dsh-acp-adapter/resend': { kind: typeof managedModelResendSource; failureSeq: number }
  }
}

// The inbox append consumes the unsent projection. Keep one validated reference
// through pre-step and request so a second storage read cannot strand the input.
// The notice stays empty on disk. A restored Agent must prove the ticket anew.
type ModelRetry = NonNullable<Awaited<ReturnType<typeof readModelRetry>>> & {
  /** Only the in-memory notice from this explicit resend can carry a fresh confirmation. */
  readonly confirmedModel?: (bindingKey: string, ordinal: number) => boolean
}
const admitted = new WeakMap<Agent, { session: Session; noticeId: string; failureSeq: number; retry: ModelRetry }>()

export function managedModelRetryNotice(failureSeq: number, owner?: { agent: Agent; retry: ModelRetry }) {
  const notice = createUserMessage({ source: { kind: managedModelResendSource, failureSeq }, content: [] })
  if (owner?.retry.ticket.committed)
    admitted.set(owner.agent, { session: owner.agent.session, noticeId: notice.id, failureSeq, retry: owner.retry })
  return notice
}

export function matchesRetryInput(
  input: UserMessage,
  ticket: { messageId: string; requestId: string },
  caller?: { principal: Principal | undefined },
): boolean {
  return (
    input.id === ticket.messageId &&
    input.source.kind === 'user' &&
    'rpcId' in input.source &&
    input.source.rpcId === ticket.requestId &&
    (!caller || isDeepStrictEqual(input.source.principal, caller.principal))
  )
}

/**
 * The explicit retry checks the sender even for a principal-less request.
 * A subsequent internal notice can only recover an already committed message.
 */
export async function readModelRetry(
  cut: SessionObservation,
  failureSeq: number,
  current: () => boolean,
  caller?: { principal: Principal | undefined },
) {
  const start = cut.inheritedEventCount
  if (!Number.isSafeInteger(failureSeq) || failureSeq < start || failureSeq >= observedLength(cut) || !current()) return
  const [event] = await readObservedEvents(cut, failureSeq, failureSeq + 1)
  if (!current() || event?.seq !== failureSeq) return
  const record = pluginRecordOf(event)
  if (record?.type !== unsentModelSwitchRecord) return
  const ticket = unsentModelSwitchSchema.safeParse(record.data).data
  if (!ticket) return

  let input: UserMessage | undefined
  if (ticket.committed) {
    const { inputSeq } = ticket.committed
    if (inputSeq < start || inputSeq >= failureSeq) return
    const [original] = await readObservedEvents(cut, inputSeq, inputSeq + 1)
    if (!current() || original?.seq !== inputSeq || original.type !== 'user/message') return
    input = original.data
  } else if (caller) {
    // Before native commit there is no inputSeq. Stop at the nearest matching inbox insertion.
    for (let end = failureSeq; end > start && !input;) {
      const from = Math.max(start, end - 32)
      const page = await readObservedEvents(cut, from, end)
      if (!current()) return
      for (let i = page.length - 1; i >= 0; --i) {
        const entry = page[i]!
        if (entry.seq !== from + i) return
        if (entry.type !== 'agent/inbox/spliced') continue
        input = entry.data.inserted.find((message) => message.id === ticket.messageId)
        if (input) break
      }
      end = from
    }
  }
  if (!input || !matchesRetryInput(input, ticket, caller)) return
  return { ticket, input }
}

export async function readCommittedModelRetry(
  ctx: Context,
  session: Session,
  failureSeq: number,
  signal?: AbortSignal,
  notice?: { id: string; stage: 'prepare' | 'request' },
): Promise<ModelRetry | undefined> {
  const query = ctx.get('sessionQuery', false)
  const agent = ctx.get('agents', false)?.get(session.id)
  if (
    !query ||
    agent?.session !== session ||
    !Number.isSafeInteger(failureSeq) ||
    failureSeq < session.inheritedEventCount
  )
    return
  signal?.throwIfAborted()
  const live = admitted.get(agent)
  if (notice && live && live.noticeId === notice.id && live.failureSeq === failureSeq) {
    if (notice.stage === 'request') admitted.delete(agent)
    if (
      live.session !== session ||
      ctx.get('sessions', false)?.get(session.id) !== session ||
      session.seq <= failureSeq ||
      !matchesRetryInput(live.retry.input, live.retry.ticket)
    )
      return
    return live.retry
  }
  // The notice already started another turn, clearing the unsent projection.
  using cut = await query.observeSession(session.id, { projectionMode: 'none', ...(signal && { signal }) })
  if (cut.source !== 'live' || cut.header.id !== session.id || cut.inheritedEventCount !== session.inheritedEventCount)
    return
  const current = () => {
    signal?.throwIfAborted()
    return (
      serviceIdentity(ctx.get('sessionQuery', false)) === serviceIdentity(query) &&
      ctx.get('agents', false)?.get(session.id) === agent &&
      agent.session === session &&
      ctx.get('sessions', false)?.get(session.id) === session &&
      session.seq === observedLength(cut)
    )
  }
  const retry = await readModelRetry(cut, failureSeq, current)
  if (retry && current() && matchesRetryInput(retry.input, retry.ticket)) return retry
}
