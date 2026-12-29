import { it, expect, describe, vi } from 'vitest'
import { antigravityPeer } from '../../../src/agents/antigravity.ts'
import { isAntigravityStep } from '../../../src/contract/fork-point.ts'
import { acpReplayMarkerSchema } from '../../../src/contract/replay-marker.ts'
import { acpReplayPayloadSchema, replayPoint } from '../../../src/domain/session/acp-replay-payload.ts'
import { AntigravityForkReplay } from '../../../src/runtime/session/antigravity-fork-replay.ts'
import { ForkGrants } from '../../../src/host/composition/antigravity-fork-grants.ts'
import { resolveAntigravityCut } from '../../../src/host/composition/antigravity-legacy-fork.ts'
import { prepareAcpPrompt } from '../../../src/domain/session/prompt-content.ts'
import { startHistoryContinuation } from '../../../src/host/composition/history-continuation.ts'
import { identity, syntheticHistory } from '../../fixtures/antigravity-history.ts'

describe('Antigravity AIR positions', () => {
  it.each(['1.5.27', '1.5.28-rc.1', '1.6.4-rc.1+build', '1.05.28', '1.6.04', '2.0.0', '', '1.6.4+', '1.6.4 '])(
    'rejects %s',
    (version) => {
      const agent = { ...identity.agent, version }
      expect(
        antigravityPeer(
          { ...identity, agent },
          {
            protocolVersion: 1,
            agentInfo: agent,
            agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
          },
        ),
      ).toBe(false)
    },
  )
  it.each(['1.5.28', '1.6.4', '1.6.4+build'])('requires exact identity and capabilities for %s', (version) => {
    const agent = { ...identity.agent, version },
      saved = { ...identity, agent },
      live = {
        protocolVersion: 1,
        agentInfo: agent,
        agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {} } },
      }
    expect(antigravityPeer(saved, live)).toBe(true)
    for (const change of [
      { protocolVersion: 2 },
      { agentInfo: { ...agent, version: version + '0' } },
      { agentInfo: { ...agent, name: 'antigravity' } },
      { agentCapabilities: { loadSession: true } },
      { agentCapabilities: { sessionCapabilities: { fork: {} } } },
    ])
      expect(antigravityPeer(saved, { ...live, ...change })).toBe(false)
    for (const change of [{ runtime: 'other' }, { descriptorId: 'other' }, { protocolVersion: 2 }])
      expect(antigravityPeer({ ...saved, ...change }, live)).toBe(false)
  })
  it('requires exact decimal step IDs', () => {
    for (const bad of [
      '',
      'step-01',
      'step--1',
      'step-2147483648',
      'step-3:segment:1',
      'step-2 ',
      'step-2\n',
      undefined,
    ])
      expect(isAntigravityStep(bad)).toBe(false)
    for (const good of ['step-0', 'step-2147483647']) expect(isAntigravityStep(good)).toBe(true)
  })
  it('isolates the nullable sibling from old readers and refuses conflicting markers', async () => {
    const { marker, point } = await syntheticHistory().resolve()
    const next = { ...marker, antigravityForkPoint: point }
    expect(acpReplayMarkerSchema.parse(next)).toEqual(marker)
    expect(replayPoint(acpReplayPayloadSchema.parse(next))).toEqual(point)
    expect(replayPoint(marker)).toBeUndefined()
    expect(replayPoint({ ...marker, antigravityForkPoint: null })).toBeNull()
    for (const value of [
      { ...next, historyForkPoint: { kind: 'cursor', cursorId: 'a' } },
      { ...marker, historyForkPoint: point },
      { ...next, antigravityForkPoint: { ...point, messageId: 'step-00' } },
    ])
      expect(acpReplayPayloadSchema.safeParse(value).success).toBe(false)
  })
  it('hashes the full turn including whitespace, thought and ordered tool updates', () => {
    const replay = (parts: string[], tail = true) => {
      const r = new AntigravityForkReplay()
      const chunk = (sessionUpdate: string, text: string, messageId: string) =>
        r.observe({ sessionUpdate, messageId, content: { type: 'text', text } } as never)
      chunk('user_message_chunk', 'question', 'q')
      chunk('agent_thought_chunk', 'plan', 'step-1')
      for (const p of parts) chunk('agent_message_chunk', p, 'step-2')
      if (tail) {
        chunk('agent_thought_chunk', 'later', 'step-3')
        r.observe({ sessionUpdate: 'tool_call', toolCallId: 'tool', title: 'read' })
        r.observe({ sessionUpdate: 'tool_call_update', toolCallId: 'tool', status: 'completed' })
      }
      return r.childDigest('step-2')
    }
    const digest = replay(['a ', ' b'])
    expect(digest).toBeTruthy()
    expect(digest).toBe(replay(['a  b']))
    expect(digest).not.toBe(replay(['a b']))
    expect(digest).not.toBe(replay(['a  b'], false))
  })
  it('accepts an issued position with complete evidence and never reconstructs an explicit null', async () => {
    const h = syntheticHistory()
    const event = h.parent.events[306]!
    if (event.type !== 'assistant/message') throw new Error('unexpected fixture')
    const { response } = event.data.message.source.replayState as { response: Record<string, unknown> }
    response.antigravityForkPoint = null
    await expect(h.resolve()).rejects.toThrow()
    const audit = h.entries.splice(0)
    response.antigravityForkPoint = { kind: 'antigravity-message', messageId: 'step-150' }
    await expect(h.resolve()).rejects.toThrow()
    h.entries.push(...audit)
    await expect(h.resolve()).resolves.toMatchObject({ ordinal: 37, point: response.antigravityForkPoint })
    response.antigravityForkPoint = { kind: 'antigravity-message', messageId: 'step-149' }
    await expect(h.resolve()).rejects.toThrow()
  })
  it('replays the documented 38 ordinal cuts and rejects orphan or ambiguous companions', async () => {
    const h = syntheticHistory()
    expect(h.entries).toHaveLength(76)
    expect(h.entries.filter((e) => e.kind === 'binding').map((e) => e.seq)).toEqual([
      1,
      ...Array.from({ length: 38 }, (_, i) => 2 * i + 2),
    ])
    expect(h.entries[21]?.data).toMatchObject({ committedPromptOrdinal: 11, dshCommittedSeq: 102 })
    const events = h.parent.events
    expect(events[94]?.type).toBe('step/start')
    expect(events[103]?.type).toBe('assistant/message')
    const marks = events.flatMap((e) =>
      e.type === 'assistant/message' && e.data.message.source.replayState
        ? [
            (
              e.data.message.source.replayState as {
                response: { directTextDigest?: string; committedPromptOrdinal: number; activityAnchorMessageId: string }
              }
            ).response,
          ]
        : [],
    )
    expect(marks).toHaveLength(37)
    expect(marks.filter((m) => m.directTextDigest).map((m) => m.committedPromptOrdinal)).toEqual([
      1, 2, 3, 12, 15, 16, 17, 22, 38,
    ])
    for (const i of [44, 73, 197, 251, 299]) {
      const msg = events[i]!
      if (msg.type !== 'user/message') throw new Error('missing companion')
      expect(msg.data.source.kind).toBe('time-context')
      expect(marks.some((m) => m.activityAnchorMessageId === msg.data.id)).toBe(true)
    }
    await expect(h.resolve()).resolves.toMatchObject({ ordinal: 37, seq: 306 })
    for (const [index, kind] of [
      [43, 'time-context'],
      [44, 'user'],
      [95, 'skill-catalog'],
      [96, 'agent-message'],
    ] as const) {
      const broken = syntheticHistory()
      Object.assign(broken.parent.events[index]!.data, { source: { kind } })
      await expect(broken.resolve()).rejects.toThrow()
    }
  })
  it('preserves one user ID across input fragments and verifies complete injected context', async () => {
    const h = syntheticHistory()
    const input = h.wire[3]![0]!
    input.content.text = 'question '
    h.wire[3]!.splice(1, 0, { ...input, content: { type: 'text', text: '4time-context 4' } })
    await expect(h.resolve()).resolves.toMatchObject({ ordinal: 37 })
    h.wire[3]![1]!.content.text += ' '
    await expect(h.resolve()).rejects.toThrow()
  })
  it('round trips the full seven-message prompt through the installed projector and rejects unknown prefixes', async () => {
    const h = syntheticHistory()
    const inputs = h.parent.events.slice(6, 19).flatMap((e) => (e.type === 'user/message' ? [e.data] : []))
    expect(inputs.map((m) => m.source.kind)).toEqual([
      'user',
      'agent-instructions',
      'runtime-context',
      'skill-catalog',
      'skill-invocation',
      'skill-invocation',
      'time-context',
    ])
    for (const skillCatalogAvailable of [true, false]) {
      const { content } = await prepareAcpPrompt(inputs, {
        signal: new AbortController().signal,
        imageEnabled: false,
        skillCatalogAvailable,
      })
      const text = content.map((block) => (block.type === 'text' ? block.text : '')).join('')
      h.wire[0]![0]!.content.text = text
      await expect(h.resolve()).resolves.toMatchObject({ ordinal: 37 })
      h.wire[0]![0]!.content.text = 'untrusted system prefix\n\n' + text
      await expect(h.resolve()).rejects.toThrow()
    }
  })
  it.each(['RC', 'PR'])('matches only complete %s invocation layouts at the audited cut', async (layout) => {
    const h = syntheticHistory()
    const wire = h.wire[0]![0]!.content
    const events = h.parent.events
    const notice =
      '\n\nDSH Skill catalog is omitted because the `skill` tool is not available in this Agent scope; do not apply older DSH skill names.\n\n'
    const disabled =
      '\n\nDSH Skill route for this request: no direct `skill` or PTC `run_code` entry point is available. Do not call either tool or rely on older DSH skill names.\n\n'
    const first = 'question 1agent-instructions 1\n\nruntime-context 1\n\n'
    const catalog = '\n\nskill-catalog 1\n\n'
    const last = (layout === 'RC' ? 'invoke Ainvoke B' : '\n\ninvoke A\n\n\n\ninvoke B\n\n') + 'time-context 1'
    for (const [seq, parts] of [
      [14, ['runtime-', 'context 1']],
      [15, ['skill-', 'catalog 1']],
      [16, ['invoke ', 'A']],
      [17, ['invoke ', 'B']],
    ] as const)
      Object.assign(events[seq]!.data, { content: parts.map((text) => ({ type: 'text', text })) })
    const settled = events[305]!
    if (settled.type !== 'user/message') throw Error('fixture')
    Object.assign(settled.data, { content: [{ type: 'reasoning', text: 'private' }, ...settled.data.content] })
    const verify = async (text: string) => {
      wire.text = text
      const cut = await h.resolve()
      expect(events[308]).toMatchObject({ type: 'turn/end', seq: 308, data: { reason: { kind: 'completed' } } })
      expect(cut).toMatchObject({
        ordinal: 37,
        seq: 306,
        point: { kind: 'antigravity-message', messageId: 'step-150' },
      })
    }
    await verify(first + catalog + last)
    await verify(notice + first + last)
    await verify(disabled + first + last)
    Object.assign(events[308]!, { seq: 309 })
    await expect(h.resolve()).rejects.toThrow()
    Object.assign(events[308]!, { seq: 308 })
    for (const wrong of [
      first + last,
      notice.replace('omitted', 'missing') + first + last,
      notice.slice(1) + first + last,
      first + notice + last,
      notice + notice + first + last,
      'system\n\n' + notice + first + last,
      'snapshot\n\n' + first + catalog + last,
      notice + first + last.replace('invoke B', 'invoke A'),
    ]) {
      wire.text = wrong
      await expect(h.resolve()).rejects.toThrow()
    }
    Object.assign(events[15]!, { type: 'fixture/metadata' })
    await verify(first + last)
    wire.text = notice + first + last
    await expect(h.resolve()).rejects.toThrow()
    const answer = events[19]!
    if (answer.type !== 'assistant/message') throw Error('fixture')
    const { response } = answer.data.message.source.replayState as { response: Record<string, unknown> }
    for (const point of [null, { kind: 'antigravity-message', messageId: 'step-6' }]) {
      response.antigravityForkPoint = point
      wire.text = first + last
      if (layout === 'RC') await expect(h.resolve()).rejects.toThrow()
      else await verify(first + last)
    }
  })
  it('removes inherited position when a replacement starts a new generation', async () => {
    const h = syntheticHistory(),
      source = { ...h.binding, antigravityInheritedPrefix: (await h.resolve()).prefix }
    const runtime = {
      protocolVersion: 1,
      agentInfo: identity.agent,
      restoreForLaunchEdit: vi.fn(),
      commitLaunchRestore: vi.fn(),
      start: async () => {
        Object.assign(runtime, { acpSessionId: 'replacement' })
      },
    }
    const commit = vi.fn(async () => {})
    const next = await startHistoryContinuation({
      runtime: runtime as never,
      source,
      sessionId: 'source',
      sidecar: { readOptionSnapshot: async () => ({ options: [] }), commitHistoryContinuation: commit } as never,
      editedSource: true,
      locale: 'en',
      verify: () => {},
      startSeq: 321,
      launch: source.launchFingerprint,
      signal: undefined,
    })
    expect(next.generation).toBe(2)
    expect(next).not.toHaveProperty('antigravityInheritedPrefix')
    expect(commit).toHaveBeenCalledWith('source', source, next)
  })
  it.each(['native', 'head', 'cursor', 'old-reader'] as const)(
    'verifies a grandchild from audited inherited history: %s',
    async (kind) => {
      const h = syntheticHistory(),
        cut = await h.resolve()
      const parent = h.parent.events[306]!
      if (parent.type !== 'assistant/message') throw Error('fixture')
      const mark = (parent.data.message.source.replayState as { response: Record<string, unknown> }).response
      if (kind === 'cursor') mark.historyForkPoint = { kind: 'cursor', cursorId: 'issued' }
      const parentBinding =
        kind === 'head' ? { ...h.binding, committedPromptOrdinal: 37, dshCommittedSeq: 305 } : h.binding
      const binding = {
        ...h.binding,
        agentSessionId: 'remote-child',
        committedPromptOrdinal: 2,
        dshCommittedSeq: 318,
        ...(kind === 'native' && { antigravityInheritedPrefix: cut.prefix }),
      }
      const events = [...h.seed().events] as { seq: number; type: string; data: object }[]
      const add = (type: string, data: object) => events.push({ seq: events.length, type, data })
      expect(events).toHaveLength(310)
      const replay = new AntigravityForkReplay()
      for (const u of h.wire.slice(0, 37).flat()) replay.observe(u as never)
      const own = []
      for (const ordinal of [1, 2]) {
        const turn = 27 + ordinal,
          id = 'own-' + ordinal,
          messageId = 'step-' + (151 + ordinal)
        add('turn/start', { turn })
        add('step/start', { turn, step: 1 })
        add('user/message', { id, source: { kind: 'agent-message' }, content: [{ type: 'text', text: id }] })
        const response = {
          ...cut.marker,
          agentSessionId: 'remote-child',
          ownerDshSessionId: 'child',
          activityAnchorMessageId: id,
          committedPromptOrdinal: ordinal,
          antigravityForkPoint: { kind: 'antigravity-message', messageId },
        }
        own.push(response)
        add('assistant/message', {
          turn,
          step: 1,
          message: {
            source: { provider: binding.provider, replayState: { response } },
            content: [{ type: 'text', text: 'reply ' + id }],
          },
        })
        add('step/end', { turn, step: 1 })
        add('turn/end', { turn, reason: { kind: 'completed' } })
        replay.observe({ sessionUpdate: 'user_message_chunk', messageId: id, content: { type: 'text', text: id } })
        replay.observe({
          sessionUpdate: 'agent_message_chunk',
          messageId,
          content: { type: 'text', text: 'reply ' + id },
        })
      }
      const turns = replay.complete(),
        registration = { sourceSessionId: 'source', dshSessionId: 'child', atSeq: 308 }
      const first = {
        ...binding,
        committedPromptOrdinal: 0,
        dshCommittedSeq: 312,
        ...(kind === 'old-reader' && { antigravityInheritedPrefix: cut.prefix }),
      }
      const rows = [
        { kind: 'binding', data: first },
        {
          kind: 'session-fork',
          data: {
            outcome: 'inherited',
            reason: 'inherited',
            agentSessionId: 'remote-child',
            parentSessionId: 'source',
            parentAgentSessionId: 'parent',
          },
        },
        { kind: 'binding', data: { ...binding, committedPromptOrdinal: 1, dshCommittedSeq: 312 } },
        { kind: 'binding', data: { ...binding, dshCommittedSeq: 318 } },
      ].map((r, i) => ({ ...r, seq: i + 1, time: 1, dshSessionId: 'child' }))
      const page = (id: string) => (id === 'child' ? rows : h.entries.slice(0, kind === 'head' ? 74 : 76))
      const sidecar = {
        readLatestBinding: async () => ({ status: 'ok', binding: parentBinding }),
        readNativeFork: async () => registration,
        auditHead: async (id: string) => page(id).length,
        listPageScan: async (id: string) => ({
          entries: page(id),
          scannedRecords: page(id).length,
          scannedThrough: page(id).length,
          unreadableRecords: 0,
        }),
      }
      const run = () => resolveAntigravityCut(sidecar as never, 'child', binding, events as never, 315, turns)
      await expect(run()).resolves.toMatchObject({ ordinal: 1, prefix: '38:' + turns[37]!.prefix })
      registration.atSeq--
      await expect(run()).rejects.toThrow()
      registration.atSeq++
      const original = first.antigravityInheritedPrefix
      for (const wrong of ['36:' + turns[35]!.prefix, '37:' + '0'.repeat(64)]) {
        first.antigravityInheritedPrefix = wrong
        await expect(run()).rejects.toThrow()
      }
      if (original) first.antigravityInheritedPrefix = original
      else delete first.antigravityInheritedPrefix
      own[0]!.antigravityForkPoint.messageId = 'step-150'
      await expect(run()).rejects.toThrow()
    },
  )
  it('holds all 64 slots across registration and blocks competing launches per source', async () => {
    const grants = new ForkGrants(),
      h = syntheticHistory(),
      cut = await h.resolve()
    const authority = { principal: 'local', scope: 'scope', authorize: () => {} }
    const start = vi.fn(async (source: string) => ({
      authority,
      owner: {},
      source,
      at: 308,
      seq: 318,
      binding: h.binding,
      cut,
      current: () => true,
      recheck: async () => {},
      reload: async () => cut.prefix,
    }))
    const prepare = (id: string, source = id) => grants.prepare(id, source, () => start(source))
    const gate = Promise.withResolvers<void>(),
      entered = Promise.withResolvers<void>()
    await prepare('first')
    const pending = grants.register(
      'first',
      authority,
      { dshSessionId: 'child', sourceSessionId: 'first', atSeq: 308 },
      async () => {
        entered.resolve()
        await gate.promise
      },
    )
    await entered.promise
    await expect(prepare('second', 'first')).rejects.toThrow()
    await Promise.all(Array.from({ length: 63 }, (_, i) => prepare(String(i))))
    await expect(prepare('overflow')).rejects.toThrow()
    expect(start).toHaveBeenCalledTimes(64)
    gate.resolve()
    await pending
    await expect(prepare('overflow')).rejects.toThrow()
    await grants.take({ dshSessionId: 'child', sourceSessionId: 'first', atSeq: 308 }, h.binding)!.reload()
    await expect(
      grants.prepare('fails', 'failed', async () => {
        throw Error('failed')
      }),
    ).rejects.toThrow()
    await prepare('released')
  })
  it('holds the shared limit and the per-source lock throughout all 64 first reloads', async () => {
    const grants = new ForkGrants(),
      h = syntheticHistory(),
      cut = await h.resolve()
    const authority = { principal: 'local', scope: 'scope', authorize: () => {} }
    const gate = Promise.withResolvers<void>()
    let active = 0
    const reads = await Promise.all(
      Array.from({ length: 64 }, async (_, i) => {
        const source = 'source-' + i,
          seed = { sourceSessionId: source, dshSessionId: 'child-' + i, atSeq: 308 }
        await grants.prepare(source, source, async () => ({
          authority,
          owner: {},
          source,
          at: 308,
          seq: 318,
          binding: h.binding,
          cut,
          current: () => true,
          recheck: async () => {},
          reload: async () => {
            active++
            try {
              await gate.promise
              return cut.prefix
            } finally {
              active--
            }
          },
        }))
        await grants.register(source, authority, seed, async () => {})
        return grants.take(seed, h.binding)!
      }),
    )
    const rejected = vi.fn(async () => {
      throw Error('entered')
    })
    const inFlight = reads.map((g) => g.reload())
    reads[0]![Symbol.dispose]()
    expect(active).toBe(64)
    await expect(grants.prepare('extra', 'source-0', rejected)).rejects.toThrow()
    await expect(grants.prepare('extra', 'other', rejected)).rejects.toThrow()
    expect(rejected).not.toHaveBeenCalled()
    gate.resolve()
    await Promise.all(inFlight)
    expect(active).toBe(0)
    await expect(grants.prepare('extra', 'source-0', rejected)).rejects.toThrow('entered')
    await expect(reads[0]!.reload()).rejects.toThrow()
  })
  it('rejects absent audit, reasoning drift, repeated IDs and repeated target answers', async () => {
    for (const change of [
      (h: ReturnType<typeof syntheticHistory>) => {
        h.entries.splice(21, 1)
      },
      (h: ReturnType<typeof syntheticHistory>) => {
        h.wire[10]![1]!.content.text += ' '
      },
      (h: ReturnType<typeof syntheticHistory>) => {
        h.wire[37]![1]!.messageId = 'step-150'
      },
      (h: ReturnType<typeof syntheticHistory>) => {
        h.wire[37]![1]!.content.text = 'answer 37'
      },
    ]) {
      const h = syntheticHistory()
      change(h)
      await expect(h.resolve()).rejects.toThrow()
    }
  })
  it('rejects expired, lost, stale and unauthorized proof before registration', async () => {
    const h = syntheticHistory(),
      cut = await h.resolve(),
      source = { sourceSessionId: 'source', dshSessionId: 'child', atSeq: 308 }
    const write = vi.fn(async () => {}),
      authority = { principal: 'local', scope: 'scope', authorize: () => {} }
    for (const failure of ['expired', 'lost', 'source', 'access', 'uncertain']) {
      const grants = new ForkGrants()
      let current = true
      const handle = 'operation'
      await grants.prepare(handle, 'source', async () => ({
        owner: {},
        seq: 318,
        binding: h.binding,
        authority,
        source: 'source',
        at: 308,
        cut,
        current: () => current,
        reload: async () => cut.prefix,
        recheck: async () => {
          if (failure === 'uncertain') throw new Error('uncertain')
        },
      }))
      if (failure === 'lost') grants.clear()
      if (failure === 'source') current = false
      if (failure === 'expired') vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 120001)
      try {
        await expect(
          grants.register(
            handle,
            failure === 'access' ? { ...authority, principal: 'other' } : authority,
            source,
            write,
          ),
        ).rejects.toThrow()
      } finally {
        vi.restoreAllMocks()
      }
      expect(grants.take(source, h.binding)).toBeUndefined()
    }
    expect(write).not.toHaveBeenCalled()
  })
})
