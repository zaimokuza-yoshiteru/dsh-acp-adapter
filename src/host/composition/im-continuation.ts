import { observedLength, readObservedEvents } from './observation-events.ts'
import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import type { AcpImDisconnect } from '../../persistence/sidecar.ts'
import { serviceIdentity } from './service-identity.ts'

// Only the installed default IM dispatcher owns this key and the delivery-ID convention below.
// The experimental bundle stays optional. Read its live service on each check, including after restore.
interface StoredMessage {
  key: string
  seq: number
  chat: {
    key: string
    source: string
    bot: string
    ref: { id: string; type: string; parent?: { id: string; type: string }; rootMessageId?: string }
  }
  via: string
  addressed: boolean
  sender: { self: boolean; id: string }
}

interface ImComposition {
  agentPreset: string
  cwd: string
  provider: string
  model: string
  restrict?: object
}

interface ImSource {
  id: string
  bot: string
  chats?: readonly string[]
  users?: readonly string[]
  writable: boolean
  dispatch?: ImComposition
}

interface ImService {
  sources: { list(): readonly ImSource[] }
  sessions: {
    get(id: string):
      | {
          key: string
          sessionId: string
          owner: string
          composition: ImComposition
          generation: number
          chat?: string
        }
      | undefined
    trigger(id: string): StoredMessage | undefined
    deliveredTo(key: string, delivery: string): string | undefined
  }
  history: { get(key: string): StoredMessage | undefined; latest(chat: string): StoredMessage | undefined }
  store: {
    state(
      key: string,
    ): { dispatch: string; outcome?: { kind: string; by?: string; sessions?: readonly string[] } } | undefined
  }
  chat(key: string): StoredMessage['chat'] | undefined
  resolveChat(request: {
    session: NonNullable<ReturnType<ImService['sessions']['get']>>
    kind: 'read'
    purpose: string
    requested: string
    trigger: StoredMessage
  }): Promise<StoredMessage['chat']>
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function isImInput(message: UserMessage): boolean {
  return String(message.source.kind) === 'im'
}

/** The native time-context pre-step contributes a snapshot alongside the admitted IM relay. */
function isClockSnapshot({ source, content }: UserMessage): boolean {
  if (String(source.kind) !== 'time-context' || !('form' in source) || source.form !== 'snapshot') return false
  if (!Array.isArray(source.sections)) return false
  const [section] = source.sections
  return (
    source.sections.length === 1 &&
    section?.name === 'time-context' &&
    typeof section.text === 'string' &&
    content.length === 1 &&
    content[0]?.type === 'text' &&
    content[0].text === `<system-reminder>\n${section.text}\n</system-reminder>`
  )
}

function imInput(messages: readonly UserMessage[]): UserMessage | undefined {
  const inputs = messages.filter(
    (message) =>
      !['skill-catalog', 'runtime-context', 'agent-instructions'].includes(message.source.kind) &&
      !isClockSnapshot(message),
  )
  const [input] = inputs
  return inputs.length === 1 && input && isImInput(input) && 'form' in input.source && input.source.form === 'relay'
    ? input
    : undefined
}

/** Capture the original trigger as a lookup hint before another chat can replace it. */
export function imInputKey(
  ctx: Context | undefined,
  sessionId: string,
  messages: readonly UserMessage[],
): string | undefined {
  const input = imInput(messages)
  if (!input) return
  try {
    const im: ImService | undefined = ctx?.get('im', false)
    const key = im?.sessions.trigger(sessionId)?.key
    if (key && input.id === 'im-' + digest(sessionId + '|' + key).slice(0, 32)) return key
  } catch {
    // An optional service can be removed or restarted during a turn.
  }
}

function admittedDelivery(ctx: Context, sessionId: string, key: string) {
  const im: ImService | undefined = ctx.get('im', false)
  const session = im?.sessions.get(sessionId)
  const msg = im?.history.get(key)
  if (!im || !msg || !session) return
  // DSH 0.4 stores a default chat on the dispatcher, not a list of grants.
  // A thread is a chat in its own right. Parent admission must not collapse
  // sibling threads into the same recovery scope.
  const { ref } = msg.chat
  const thread = ref.type === 'thread'
  if (thread && (!ref.parent?.id || ref.parent.type === 'thread' || !ref.rootMessageId)) return
  const parent = thread ? ref.parent?.id : undefined
  const current = im.chat(msg.chat.key)
  if (
    !current ||
    current.key !== msg.chat.key ||
    current.source !== msg.chat.source ||
    current.bot !== msg.chat.bot ||
    current.ref.id !== ref.id ||
    current.ref.type !== ref.type ||
    current.ref.parent?.id !== ref.parent?.id ||
    current.ref.rootMessageId !== ref.rootMessageId
  )
    return
  // The original chat survives rule withdrawal. Match the live source registry
  // in the same order as IM intake, including rules without a dispatcher.
  const allows = (list: readonly string[] | undefined, id: string) =>
    list === undefined || list.length === 0 || list.includes(id)
  const source = im.sources
    .list()
    .find(
      (rule) =>
        (rule.bot === '*' || rule.bot === msg.chat.bot) &&
        (allows(rule.chats, ref.id) || (parent !== undefined && allows(rule.chats, parent))) &&
        allows(rule.users, msg.sender.id),
    )
  const routed = im.store.state(key)
  // Another IM strategy can call sessions.deliver with the same canonical ID.
  // Only the completed platform waterfall attests who handled that message.
  if (
    !source?.dispatch ||
    session.sessionId !== sessionId ||
    session.key !== `im:dispatcher:${source.id}` ||
    session.owner !== 'dispatcher' ||
    routed?.dispatch !== 'done' ||
    routed.outcome?.kind !== 'handled' ||
    routed.outcome.by !== 'dispatcher' ||
    routed.outcome.sessions?.length !== 1 ||
    routed.outcome.sessions[0] !== sessionId ||
    msg.key !== key ||
    msg.via !== 'platform' ||
    msg.sender.self !== false ||
    msg.addressed !== true ||
    !Number.isSafeInteger(msg.seq) ||
    msg.seq < 1 ||
    !Number.isSafeInteger(session.generation) ||
    !msg.chat.source ||
    source.id !== msg.chat.source ||
    typeof source.writable !== 'boolean' ||
    // The dispatcher resets this generation on its next delivery if its
    // configured composition changed. Do not send into the old one meanwhile.
    session.composition.agentPreset !== source.dispatch.agentPreset ||
    session.composition.provider !== source.dispatch.provider ||
    session.composition.model !== source.dispatch.model ||
    session.composition.cwd !== source.dispatch.cwd ||
    !isDeepStrictEqual(session.composition.restrict, source.dispatch.restrict) ||
    im.sessions.deliveredTo(session.key, key) !== sessionId
  )
    return
  const scope = digest(
    JSON.stringify([
      sessionId,
      session.generation,
      msg.chat.key,
      msg.chat.source,
      ref.type,
      parent ?? null,
      ref.rootMessageId ?? null,
      session.chat ?? null,
      source.writable,
    ]),
  )
  return { im, msg, session, scope, owner: serviceIdentity(im) }
}

export function captureImDisconnect(
  ctx: Context | undefined,
  sessionId: string,
  key: string | undefined,
): AcpImDisconnect | undefined {
  if (!ctx || !key) return
  try {
    const delivery = admittedDelivery(ctx, sessionId, key)
    if (!delivery) return
    const latest = delivery.im.history.latest(delivery.msg.chat.key)
    if (
      latest &&
      latest.chat.key === delivery.msg.chat.key &&
      Number.isSafeInteger(latest.seq) &&
      latest.seq >= delivery.msg.seq
    )
      return { scope: delivery.scope, seq: latest.seq, at: Date.now() }
  } catch {
    // Missing receipt, unavailable store or stale generation leaves the normal recovery guard in place.
  }
}

/** Read the durable intake receipt and native inbox once, only for recovery. The returned
 * check revalidates the exact receipt, live binding and trigger immediately before dispatch. */
export async function proveImContinuation(
  ctx: Context | undefined,
  sessionId: string,
  messages: readonly UserMessage[],
  fence: AcpImDisconnect,
  signal?: AbortSignal,
): Promise<((current: AcpImDisconnect) => boolean) | undefined> {
  if (!ctx) return
  try {
    const key = imInputKey(ctx, sessionId, messages)
    if (!key) return
    const delivery = admittedDelivery(ctx, sessionId, key)
    if (!delivery || delivery.scope !== fence.scope || delivery.msg.seq <= fence.seq) return

    // Respect the live im/resolve-chat policy, including third-party restrictions.
    // Resolve the exact triggering chat rather than the dispatcher's default.
    if (signal?.aborted) return
    const resolved = await delivery.im.resolveChat({
      session: delivery.session,
      kind: 'read',
      purpose: 'dsh-acp-continuation',
      requested: delivery.msg.chat.key,
      trigger: delivery.msg,
    })
    if (resolved.key !== delivery.msg.chat.key || resolved.source !== delivery.msg.chat.source) return

    // IM assigns seq after asynchronous media reads. A pre-disconnect frame can therefore
    // have a newer seq. Only intake's own receivedAt establishes arrival order.
    const receipts = () => ctx.get('storageDomain', false)?.get('im_messages')?.table('events')
    const events = receipts()
    if (!events) return
    let receiptKey: string | undefined
    for (const [id, receipt] of events.entries()) {
      if (!receipt || typeof receipt !== 'object' || !('message' in receipt) || receipt.message !== key) continue
      if (!newReceipt(receipt, key, fence.at)) return
      receiptKey ??= id // Platform event IDs need not equal their message IDs.
    }
    if (receiptKey === undefined) return

    // A second insertion with a real delivery ID must not authorize edited or replayed input.
    const input = imInput(messages)!
    const query = ctx.get('sessionQuery', false)
    if (!query) return
    using observation = await query.observeSession(sessionId as never, {
      projectionMode: 'none',
      ...(signal && { signal }),
    })
    const clockIds = new Set(messages.filter(isClockSnapshot).map((message) => message.id))
    let insertions = 0
    let consumptions = 0
    if (signal?.aborted) return
    const history = await readObservedEvents(observation)
    if (signal?.aborted || observation.data.seq !== observedLength(observation)) return
    for (const event of history) {
      if (event.type === 'agent/inbox/spliced') {
        for (const item of event.data.inserted) {
          // The native clock contributes at pre-step, never through a queued task.
          if (clockIds.has(item.id)) return
          if (item.id !== input.id) continue
          if (!isDeepStrictEqual(item.source, input.source) || !isDeepStrictEqual(item.content, input.content)) return
          insertions++
        }
      } else if (event.type === 'user/message' && event.data.id === input.id) {
        consumptions++
      }
    }
    if (insertions !== 1 || consumptions !== 1) return
    return (current) => {
      try {
        const liveKey = imInputKey(ctx, sessionId, messages)
        const live = liveKey === key && admittedDelivery(ctx, sessionId, key)
        return (
          !signal?.aborted &&
          !!live &&
          live.owner === delivery.owner &&
          live.scope === current.scope &&
          current.scope === fence.scope &&
          current.seq === fence.seq &&
          current.at === fence.at &&
          live.msg.seq === delivery.msg.seq &&
          newReceipt(receipts()?.get(receiptKey), key, current.at)
        )
      } catch {
        return false
      }
    }
  } catch (error) {
    if (signal?.aborted) throw signal.reason ?? error
    return
  }
}

function newReceipt(receipt: unknown, key: string, after: number): boolean {
  return (
    !!receipt &&
    typeof receipt === 'object' &&
    'message' in receipt &&
    receipt.message === key &&
    'receivedAt' in receipt &&
    typeof receipt.receivedAt === 'number' &&
    Number.isSafeInteger(receipt.receivedAt) &&
    receipt.receivedAt > after
  )
}
