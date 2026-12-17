import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SESSION_FORMAT_VERSION, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import { expect, it } from 'vitest'
import { observedLength, readObservedEvents } from '../../src/host/composition/observation-events.ts'
import { launchAdapterWorld } from './scaffold.ts'

it('pins live history and includes cold turn repairs without persisting them or activating an Agent', async () => {
  const host = await launchAdapterWorld()
  try {
    const { sessionPersistence, sessionQuery, agents } = host.ctx
    const createCold = async (id: SessionId, interrupted: boolean) => {
      await using writer = await sessionPersistence.create({
        version: SESSION_FORMAT_VERSION,
        id,
        createdAt: 1,
        isSeeded: false,
        cwd: host.workspaceCwd,
      })
      if (interrupted) {
        await writer.append([
          { type: 'turn/start', seq: SessionSeq(0), time: 1, data: { turn: 1 } },
          {
            type: 'user/message',
            seq: SessionSeq(1),
            time: 2,
            surfaceOp: 'append',
            data: createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'interrupted' }] }),
          },
        ])
      }
      await writer.flush()
    }
    const blank = SessionId('acp-empty-history')
    await createCold(blank, false)
    using empty = await sessionQuery.observeSession(blank, { projectionMode: 'none' })
    expect(empty.cursor).toBe(-1)
    expect(await readObservedEvents(empty)).toEqual([])
    const cold = SessionId('acp-interrupted-history')
    await createCold(cold, true)
    using cut = await sessionQuery.observeSession(cold, { projectionMode: 'none' })
    expect(cut.source).toBe('prepared')
    expect(cut.persistedEventCount).toBe(2)
    expect(observedLength(cut)).toBe(3)
    expect((await readObservedEvents(cut)).map((e) => e.type)).toEqual(['turn/start', 'user/message', 'turn/end'])
    expect((await readObservedEvents(cut, 1, 2)).map((e) => e.seq)).toEqual([1])
    await expect(readObservedEvents(cut, 0, 4)).rejects.toThrow(RangeError)
    expect(agents.get(cold)).toBeUndefined()
    await using stored = await sessionPersistence.open(cold, 'read')
    expect((await stored.read(0, 4)).events).toHaveLength(2)

    const id = SessionId('acp-growing-history')
    const owner = await agents.create({ sessionId: id, meta: { cwd: host.workspaceCwd } })
    try {
      const { session } = owner.agent
      session.append('turn/start', { turn: 1 })
      using live = await sessionQuery.observeSession(id, { projectionMode: 'none' })
      const end = session.seq
      session.append('turn/end', { turn: 1, reason: { kind: 'completed' } })
      expect(live.data.seq).toBe(end + 1)
      expect((await readObservedEvents(live)).at(-1)?.type).toBe('turn/start')
      await expect(readObservedEvents(live, end, end + 1)).rejects.toThrow(RangeError)
    } finally {
      await owner.dispose()
    }
  } finally {
    await host.close()
  }
})
