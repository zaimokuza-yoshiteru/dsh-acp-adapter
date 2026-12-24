import { createHash } from 'node:crypto'
import type { Context } from '@deepseek-ai/cordis'
import type { UserMessage } from '@deepseek-ai/dsh-llm'
import { captureImDisconnect, imInputKey, proveImContinuation } from '../../src/host/composition/im-continuation.ts'

const sessionId = 'im-session'
const chat = {
  key: 'bot|group#topic',
  source: 'work',
  bot: 'bot',
  ref: { id: 'group#topic', type: 'thread', rootMessageId: 'topic', parent: { id: 'group', type: 'group' } },
}
function message(key: string, seq: number) {
  return {
    key,
    seq,
    chat: structuredClone(chat),
    via: 'platform',
    sender: { self: false, id: 'member' },
    addressed: true,
  }
}
function inbox(key: string): UserMessage {
  const id =
    'im-' +
    createHash('sha256')
      .update(sessionId + '|' + key)
      .digest('hex')
      .slice(0, 32)
  return {
    id,
    role: 'user',
    source: { kind: 'im', form: 'relay' },
    content: [{ type: 'text', text: key }],
  } as unknown as UserMessage
}
export function imContinuationFixture() {
  const first = message('bot|first', 1)
  const next = message('bot|next', 3)
  const input = inbox(next.key)
  const inputs = [input]
  const composition = { agentPreset: 'default', provider: 'acp-codex', model: 'model', cwd: '/work' }
  const session = {
    composition,
    owner: 'dispatcher',
    key: 'im:dispatcher:work',
    generation: 0,
    sessionId,
    chat: 'bot|group',
  }
  let trigger = first
  let receiptSession: string | undefined = sessionId
  const received = { message: next.key, receivedAt: Date.now() + 1_000 }
  const inboxEvent = { type: 'agent/inbox/spliced', data: { inserted: [structuredClone(input)] } }
  const nativeEvents = [inboxEvent, { type: 'user/message', data: input }]
  const history = { readEvents: async (from: number, to: number) => nativeEvents.slice(from, to) }
  const routed = { dispatch: 'done', outcome: { kind: 'handled', by: 'dispatcher', sessions: [sessionId] } }
  const sources = [
    { id: 'work', bot: 'bot', users: ['member'], chats: ['group'], writable: true, dispatch: { ...composition } },
  ]
  const services: Record<string, unknown> = {
    im: {
      sources: { list: () => sources },
      resolveChat: async ({ requested }: { requested: string }) =>
        [first.chat, next.chat].find((c) => c.key === requested),
      store: { state: () => routed },
      sessions: { get: () => session, trigger: () => trigger, deliveredTo: () => receiptSession },
      history: {
        get: (key: string) => [first, next].find((m) => m.key === key),
        latest: () => message('bot|already-queued', 2),
      },
      chat: (key: string) => [first.chat, next.chat].find((c) => c.key === key),
    },
    storageDomain: { get: () => ({ table: () => new Map([['bot|different-platform-event-id', received]]) }) },
    sessionQuery: {
      observeSession: async () => ({
        cursor: nativeEvents.length - 1,
        data: {
          get seq() {
            return nativeEvents.length
          },
          readEvents: history.readEvents,
        },
        [Symbol.dispose]() {},
      }),
    },
  }
  const ctx = { get: (name: string) => services[name] } as unknown as Context
  const originalKey = imInputKey(ctx, sessionId, [inbox(first.key)])
  trigger = next // May change while the old prompt is still running.
  const fence = captureImDisconnect(ctx, sessionId, originalKey)!
  return {
    ctx,
    sessionId,
    originalInput: inbox(first.key),
    nextTrigger: () => {
      trigger = next
    },
    input,
    inputs,
    session,
    first,
    next,
    received,
    fence,
    nativeEvents,
    history,
    inboxEvent,
    services,
    routed,
    sources,
    check: async () => (await proveImContinuation(ctx, sessionId, inputs, fence))?.(fence) ?? false,
    proof: () => proveImContinuation(ctx, sessionId, inputs, fence),
    changeTrigger: () => {
      trigger = first
    },
    loseReceipt: () => {
      receiptSession = undefined
    },
  }
}
