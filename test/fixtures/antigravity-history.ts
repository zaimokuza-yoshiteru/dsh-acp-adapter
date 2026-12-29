import { buildForkSeed, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot } from '@deepseek-ai/dsh-session-query'
import { acpCanonicalHash16, type AcpBindingData, type AcpSidecar } from '../../src/persistence/sidecar.ts'
import { assertNativeForkSeed } from '../../src/host/composition/native-fork.ts'
import { resolveAntigravityCut } from '../../src/host/composition/antigravity-legacy-fork.ts'
import { AntigravityForkReplay } from '../../src/runtime/session/antigravity-fork-replay.ts'

export const identity = {
  descriptorId: 'antigravity',
  runtime: 'antigravity',
  protocolVersion: 1,
  agent: { name: 'Antigravity ACP Server', version: '1.6.4' },
}

export function syntheticHistory(
  fingerprint: AcpBindingData['launchFingerprint'] = {
    descriptorId: 'antigravity',
    command: 'fixture',
    args: [],
    envKeys: [],
  },
  canonicalCwd = 'fixture',
) {
  const binding = {
    profileId: 'test',
    provider: 'acp-test',
    agentSessionId: 'parent',
    generation: 1,
    bindingEpoch: 1,
    agent: identity.agent,
    protocolVersion: 1,
    launchFingerprint: fingerprint,
    canonicalCwd,
    capabilityHash: 'caps',
    configHash: 'config',
    committedPromptOrdinal: 38,
    historyBaseSeq: 6,
    dshCommittedSeq: 314,
    establishedAt: 1,
  } as AcpBindingData
  const entries: { seq: number; time: number; kind: string; dshSessionId: string; data: object }[] = []
  const audit = (ordinal: number, seq: number) =>
    entries.push({
      seq: entries.length + 1,
      time: 1,
      kind: 'binding',
      dshSessionId: 'source',
      data: { ...binding, committedPromptOrdinal: ordinal, dshCommittedSeq: seq },
    })
  const cuts = [
    18, 18, 26, 35, 45, 50, 59, 64, 73, 82, 87, 102, 107, 116, 121, 131, 139, 150, 158, 166, 175, 180, 188, 199, 204,
    212, 220, 228, 237, 242, 251, 261, 266, 274, 282, 290, 300, 305, 314,
  ]
  audit(0, cuts[0]!)
  const direct = new Set([1, 2, 3, 12, 15, 16, 17, 22, 38])
  const settled = new Set([5, 7, 10, 14, 21, 24, 29, 32, 37])
  const timed = new Map([
    [4, 43],
    [8, 72],
    [23, 196],
    [30, 250],
    [36, 298],
  ])
  const context = (i: number) =>
    i === 1
      ? [
          'agent-instructions',
          'runtime-context',
          'skill-catalog',
          'skill-invocation',
          'skill-invocation',
          'time-context',
        ]
      : i === 11
        ? ['skill-catalog', 'time-context']
        : [15, 17].includes(i)
          ? ['agent-instructions', 'time-context']
          : i === 38
            ? ['agent-instructions']
            : timed.has(i)
              ? ['time-context']
              : []
  const events: { type: string; seq: number; time: number; data: object }[] = []
  const add = (type: string, data: object) => events.push({ type, seq: events.length, time: 1, data })
  // Unknown non-input slots are synthetic metadata. Only the documented input offsets are fixed.
  const fill = (until: number) => {
    while (events.length < until) add('fixture/metadata', {})
  }
  const wire: { sessionUpdate: string; messageId: string; content: { type: string; text: string } }[][] = []
  let turn = 1,
    step = 1
  for (let i = 1; i <= 38; i++) {
    const text = 'answer ' + i,
      input = 'question ' + i,
      id = 'id-' + i,
      reasoning = i === 11
    const seq = cuts[i]!,
      extras = context(i)
    if (step === 1) add('turn/start', { turn })
    if (i === 1) fill(6)
    if (i === 11) fill(94)
    add('step/start', { turn, step })
    fill(timed.get(i) ?? (i === 11 ? 95 : seq - extras.length))
    const kind = direct.has(i) || reasoning ? 'user' : settled.has(i) ? 'subagent-settled' : 'agent-message'
    const parts = i === 37 ? ['question ', '37'] : [input]
    const content = parts.map((text) => ({ type: 'text', text }))
    add('user/message', { id, source: { kind }, content })
    let anchor = id
    for (const extra of extras) {
      const companion = id + '-' + events.length
      add('user/message', {
        id: companion,
        source: { kind: extra },
        content: [{ type: 'text', text: extra + ' ' + i }],
      })
      if (!direct.has(i)) anchor = companion
    }
    fill(seq + 1)
    if (events.length !== seq + 1) throw new Error('synthetic offset mismatch ' + i)
    const marker = {
      kind: 'dsh-acp',
      version: 1,
      profileId: 'test',
      profileGeneration: 1,
      bindingEpoch: 1,
      ownerDshSessionId: 'source',
      agentSessionId: 'parent',
      committedPromptOrdinal: i,
      committedActivitySeq: 0,
      launchFingerprint: acpCanonicalHash16(fingerprint),
      activityAnchorMessageId: anchor,
      ...(direct.has(i) && { directTextDigest: acpCanonicalHash16(parts) }),
    }
    if (i > 1)
      entries.push({
        seq: entries.length + 1,
        time: 1,
        kind: 'session-fork',
        dshSessionId: 'source',
        data: { outcome: 'inherited', reason: 'inherited', parentSessionId: 'fixture-' + i },
      })
    audit(i, seq)
    add('assistant/message', {
      turn,
      step,
      message: {
        source: { provider: binding.provider, ...(!reasoning && { replayState: { response: marker } }) },
        content: [{ type: reasoning ? 'reasoning' : 'text', text }],
      },
    })
    add('step/end', { turn, step })
    if (settled.has(i + 1) || i === 11) step++
    else {
      add('turn/end', { turn, reason: { kind: 'completed' } })
      turn++
      step = 1
    }
    wire.push([
      { sessionUpdate: 'user_message_chunk', messageId: 'user-' + i, content: { type: 'text', text: input } },
      {
        sessionUpdate: reasoning ? 'agent_thought_chunk' : 'agent_message_chunk',
        messageId: 'step-' + (i * 4 + 2),
        content: { type: 'text', text },
      },
    ])
  }
  const parent = { session: { id: 'source' }, events } as unknown as SessionLogSnapshot
  const seed = (atSeq = 308, id = 'child') => {
    const child = {
      session: { id, isSeeded: true },
      events: buildForkSeed(parent.events, SessionSeq(atSeq)),
      inheritedEventCount: atSeq + 1,
    } as unknown as SessionLogSnapshot
    assertNativeForkSeed(parent, child, atSeq)
    return child
  }
  const sidecar = {
    auditHead: async () => entries.length,
    listPageScan: async (_: unknown, after: number, limit: number) => {
      const rows = entries.slice(after, after + limit)
      return { entries: rows, scannedRecords: rows.length, scannedThrough: after + rows.length, unreadableRecords: 0 }
    },
  } as unknown as AcpSidecar
  const resolve = async () => {
    const replay = new AntigravityForkReplay()
    for (const u of wire.flat()) replay.observe(u as never)
    return resolveAntigravityCut(sidecar, 'source', binding, parent.events, 308, replay.complete())
  }
  return { wire, parent, seed, entries, sidecar, binding, resolve }
}
