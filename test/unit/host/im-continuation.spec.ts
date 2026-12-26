import { symbols } from '@deepseek-ai/cordis'
import { describe, expect, it } from 'vitest'
import { imContinuationFixture } from '../../support/im-continuation.ts'

describe('IM continuation after an interrupted ACP prompt', () => {
  it('matches only the separately admitted delivery in the original group/thread after the stored and intake boundaries', async () => {
    const { fence, check } = imContinuationFixture()
    expect(fence).toMatchObject({ seq: 2, scope: expect.stringMatching(/^[a-f0-9]{64}$/) })
    expect(await check()).toBe(true)
  })
  it('accepts a directly allowed thread even when the dispatcher default is a different chat', async () => {
    const f = imContinuationFixture()
    f.sources[0]!.chats = [f.next.chat.ref.id]
    expect(await f.check()).toBe(true)
  })
  it('respects an IM resolver denial even when the dispatcher source and receipt still match', async () => {
    const f = imContinuationFixture()
    Object.assign(f.services.im as object, {
      resolveChat: async () => {
        throw new Error('access denied')
      },
    })
    expect(await f.check()).toBe(false)
  })
  it('admits the native pre-step clock snapshot with the relay and refuses a queued copy or mixed content', async () => {
    const f = imContinuationFixture()
    const text = 'Time sampled while preparing the step.'
    const clock = {
      ...f.input,
      id: 'clock' as typeof f.input.id,
      source: { kind: 'time-context', form: 'snapshot', sections: [{ name: 'time-context', text }] },
      content: [{ type: 'text', text: `<system-reminder>\n${text}\n</system-reminder>` }],
    } as unknown as typeof f.input
    f.inputs.push(clock)
    expect(await f.check()).toBe(true)
    f.nativeEvents.push({ type: 'agent/inbox/spliced', data: { inserted: [clock] } })
    expect(await f.check()).toBe(false)
    f.nativeEvents.pop()
    f.inputs[1] = { ...clock, content: [{ type: 'text', text: 'Another task' }] }
    expect(await f.check()).toBe(false)
  })
  it('does not authorize an IM retry from a partial or superseded observation', async () => {
    const f = imContinuationFixture()
    const read = f.history.readEvents
    f.history.readEvents = async (from, to) => {
      expect([from, to]).toEqual([0, 2])
      f.nativeEvents.push(f.inboxEvent)
      return read(from, to)
    }
    expect(await f.check()).toBe(false)
    // A truncated response would hide the new duplicate even with a fresh cursor.
    f.history.readEvents = () => read(0, 2)
    expect(await f.check()).toBe(false)
  })

  it('rechecks live receipt ownership and scope immediately before sending', async () => {
    const f = imContinuationFixture()
    const verify = await f.proof()
    expect(verify?.(f.fence)).toBe(true)
    expect(verify?.({ ...f.fence, seq: f.fence.seq + 1 })).toBe(false)
    f.changeTrigger()
    expect(verify?.(f.fence)).toBe(false)
  })
  it('keeps a proof across proxy lookups but refuses an unavailable IM service', async () => {
    const f = imContinuationFixture()
    const owner = f.services.im as object
    const proxy = () =>
      Proxy.revocable(owner, {
        get: (target, key) => (key === symbols.original ? target : Reflect.get(target, key)),
      })
    f.services.im = proxy().proxy
    const verify = await f.proof()
    const next = proxy()
    f.services.im = next.proxy
    expect(verify?.(f.fence)).toBe(true)
    next.revoke()
    expect(verify?.(f.fence)).toBe(false)
  })
  it('refuses a replacement IM service even when it exposes the same retained records', async () => {
    const f = imContinuationFixture()
    const verify = await f.proof()
    expect(verify?.(f.fence)).toBe(true)
    f.services.im = Object.assign({}, f.services.im)
    expect(verify?.(f.fence)).toBe(false)
  })
  const cases: Record<string, (f: ReturnType<typeof imContinuationFixture>) => void> = {
    'already queued': (f) => {
      f.next.seq = f.fence.seq
    },
    'platform read finished late': (f) => {
      f.received.receivedAt = f.fence.at - 1
    },
    'ambiguous arrival in same millisecond': (f) => {
      f.received.receivedAt = f.fence.at
    },
    'retained message after source removed': (f) => {
      f.sources.splice(0)
    },
    'source now excludes sender': (f) => {
      f.sources[0]!.users = ['other']
    },
    'source now excludes chat': (f) => {
      f.sources[0]!.chats = ['other']
    },
    'source now excludes bot': (f) => {
      f.sources[0]!.bot = 'other'
    },
    'different rule now matches first': (f) => {
      f.sources.unshift({ ...f.sources[0]!, id: 'other' })
    },
    'configured dispatcher withdrawn': (f) => {
      Reflect.deleteProperty(f.sources[0]!, 'dispatch')
    },
    'source now dispatches a different composition': (f) => {
      f.sources[0]!.dispatch.model = 'replacement'
    },
    'different source dispatcher owns the record': (f) => {
      f.session.key = 'im:dispatcher:another'
    },
    'source write grant changed after disconnect': (f) => {
      f.sources[0]!.writable = false
    },
    'different IM strategy delivering under the native platform ID': (f) => {
      f.routed.outcome.by = 'another-strategy'
    },
    'delivery handled by multiple sessions': (f) => {
      f.routed.outcome.sessions.push('other')
    },
    'pending platform waterfall': (f) => {
      f.routed.dispatch = 'pending'
    },
    'receipt missing': (f) => f.loseReceipt(),
    'other chat of the same dispatcher': (f) => {
      f.next.chat.key = 'bot|other'
    },
    'other thread': (f) => {
      f.next.chat.ref.id = 'group#other'
      f.next.chat.ref.rootMessageId = 'other'
      f.next.chat.key = 'bot|group#other'
    },
    'changed source rule': (f) => {
      f.first.chat.source = f.next.chat.source = 'other'
    },
    'retired generation': (f) => {
      f.session.generation++
    },
    'different session': (f) => {
      f.session.sessionId = 'other'
    },
    'changed default chat': (f) => {
      f.session.chat = 'bot|other'
    },
    'changed thread parent': (f) => {
      f.next.chat.ref.parent.id = 'changed'
    },
    'missing thread root': (f) => {
      delete (f.next.chat.ref as Partial<typeof f.next.chat.ref>).rootMessageId
    },
    'host redirects the requested chat': (f) => {
      Object.assign(f.services.im as object, { resolveChat: async () => ({ ...f.next.chat, key: 'bot|other' }) })
    },
    'different delivery owner': (f) => {
      f.session.owner = 'other'
    },
    'no longer current trigger': (f) => f.changeTrigger(),
    'own event': (f) => {
      f.next.sender.self = true
    },
    unaddressed: (f) => {
      f.next.addressed = false
    },
    'receipt for another message': (f) => {
      f.received.message = f.first.key
    },
    'forged input under a genuine delivery ID': (f) => {
      f.inputs[0] = { ...f.input, content: [{ type: 'text', text: 'forged' }] }
    },
    'forged extra input in current step': (f) => {
      f.inputs.push(f.originalInput)
    },
    'reinserted input': (f) => {
      f.nativeEvents.push(f.inboxEvent)
    },
    'reconsumed input': (f) => {
      f.nativeEvents.push({ type: 'user/message', data: f.input })
    },
    'no official IM service': (f) => {
      delete f.services.im
    },
    'receipt history unavailable': (f) => {
      delete f.services.storageDomain
    },
  }
  it.each(Object.entries(cases))('does not authorize %s', async (_name, change) => {
    const f = imContinuationFixture()
    change(f)
    expect(await f.check()).toBe(false)
  })
})
