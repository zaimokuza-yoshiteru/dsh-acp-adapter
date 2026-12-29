import { createHash } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { SessionLogSnapshot } from '@deepseek-ai/dsh-session-query'
import { SessionId } from '@deepseek-ai/dsh-session'
import { acpCanonicalHash16, type AcpSidecar, type AcpBindingData } from '../../persistence/sidecar.ts'
import { toBindingRecord } from '../../persistence/binding-records.ts'
import { acpReplayPayloadOf, replayPoint, type AcpReplayPayloadV1 } from '../../domain/session/acp-replay-payload.ts'
import { replyDigest, type ReplayTurn } from '../../runtime/session/antigravity-fork-replay.ts'
import { directTextDigest } from './history-continuation.ts'
import { AcpAdmissionError, admitStepInputs } from '../../domain/session/current-step-admission.ts'
import { AcpPromptContentError, prepareAcpPrompt } from '../../domain/session/prompt-content.ts'

export class AntigravityProofError extends Error {
  constructor(cause?: unknown) {
    super('ACP_FORK_HISTORY_UNAVAILABLE', { cause })
  }
}

function admitLoggedInputs(inputs: Parameters<typeof admitStepInputs>[0]) {
  try {
    return admitStepInputs(inputs)
  } catch (error) {
    if (error instanceof AcpAdmissionError && error.code === 'ACP_NO_CURRENT_INPUT')
      throw new AntigravityProofError(error)
    throw error
  }
}

// Compare the exact semantic input or its complete logged ACP projection. Never
// remove a substring merely because it looks like an injected instruction.
async function verifyInput(
  inputs: Parameters<typeof admitStepInputs>[0],
  remote: ReplayTurn,
  mark?: AcpReplayPayloadV1,
) {
  const { admitted, anchor } = admitLoggedInputs(inputs)
  const trigger = admitted[0]
  requireProof(
    trigger &&
      admitted.length === inputs.length &&
      new Set(inputs.map((m) => m.id)).size === inputs.length &&
      ['user', 'agent-message', 'subagent-settled'].includes(trigger.source.kind),
  )
  const seen = new Set<string>()
  admitted.forEach((message, index) => {
    const kind = String(message.source.kind)
    if (index) {
      requireProof(
        ['agent-instructions', 'runtime-context', 'skill-catalog', 'skill-invocation', 'time-context'].includes(kind) &&
          (kind === 'skill-invocation' || !seen.has(kind)),
      )
      seen.add(kind)
    }
    const text = message.content
      .map((block) => {
        if (kind === 'subagent-settled' && block.type === 'reasoning') return ''
        requireProof(block.type === 'text' && typeof block.text === 'string')
        return block.text
      })
      .join('')
    requireProof(text.length)
  })
  if (mark) {
    requireProof(mark.activityAnchorMessageId && mark.activityAnchorMessageId === anchor.id)
    if (mark.directTextDigest !== undefined)
      requireProof(trigger.source.kind === 'user' && directTextDigest(trigger) === mark.directTextDigest)
  }
  const digest = (text: string) => createHash('sha256').update(text).digest('hex')
  const project = async (
    messages: typeof admitted,
    skillCatalogAvailable: boolean,
    legacyInvocation = false,
    skillRoute: 'direct' | 'disabled' = 'direct',
  ) => {
    const { content } = await prepareAcpPrompt(messages, {
      imageEnabled: false,
      signal: new AbortController().signal,
      skillCatalogAvailable,
      legacyInvocation,
      skillRoute,
    }).catch((error) => {
      if (error instanceof AcpPromptContentError) throw new AntigravityProofError(error)
      throw error
    })
    return content
      .map((block) => {
        requireProof(block.type === 'text')
        return block.text
      })
      .join('')
  }
  // Only full byte-for-byte projections are eligible. Never try to infer
  // system or snapshot prefixes from the untrusted replay.
  const candidates = new Set([await project([trigger], false)])
  const fullProjection = async (legacyInvocation: boolean) => {
    candidates.add(await project(admitted, false, legacyInvocation))
    if (seen.has('skill-catalog')) {
      candidates.add(await project(admitted, true, legacyInvocation))
      candidates.add(await project(admitted, false, legacyInvocation, 'disabled'))
    }
  }
  if (admitted.length > 1) await fullProjection(false)
  // Only pre-AIR logs may have sent the invocation without context separators.
  if (mark?.antigravityForkPoint === undefined && seen.has('skill-invocation')) await fullProjection(true)
  requireProof([...candidates].filter((text) => text.length && digest(text) === remote.input).length === 1)
}

function requireProof(ok: unknown): asserts ok {
  if (!ok) throw new AntigravityProofError()
}

async function committedCuts(sidecar: AcpSidecar, source: string, b: AcpBindingData) {
  const id = SessionId(source)
  const head = await sidecar.auditHead(id)
  requireProof(Number.isSafeInteger(head) && head > 0 && head <= 50000)
  const cuts: number[] = []
  let initial: string | undefined
  const links: { parentSessionId?: string; parentAgentSessionId?: string }[] = []
  for (let after = 0; after < head;) {
    const page = await sidecar.listPageScan(id, after, 100, head)
    requireProof(
      !page.unreadableRecords &&
        page.scannedThrough > after &&
        page.scannedThrough <= head &&
        page.scannedRecords === page.entries.length,
    )
    for (const row of page.entries) {
      requireProof(row.seq === ++after && row.dshSessionId === source)
      if (
        row.kind === 'session-fork' &&
        row.data.agentSessionId === b.agentSessionId &&
        row.data.outcome === 'inherited' &&
        row.data.reason === 'inherited'
      )
        links.push(row.data)
      if (row.kind !== 'binding') continue
      const record = toBindingRecord(row.time, row.data)
      requireProof(record)
      if (record.generation !== b.generation || record.bindingEpoch !== b.bindingEpoch) {
        requireProof(cuts.length === 0)
        continue
      }
      requireProof(
        record.agentSessionId === b.agentSessionId &&
          record.profileId === b.profileId &&
          record.provider === b.provider &&
          record.protocolVersion === b.protocolVersion &&
          record.canonicalCwd === b.canonicalCwd &&
          record.historyBaseSeq === b.historyBaseSeq &&
          isDeepStrictEqual(record.agent, b.agent) &&
          isDeepStrictEqual(record.launchFingerprint, b.launchFingerprint) &&
          record.committedPromptOrdinal === cuts.length &&
          cuts.length <= b.committedPromptOrdinal,
      )
      if (!cuts.length) initial = record.antigravityInheritedPrefix
      else
        requireProof(record.antigravityInheritedPrefix === undefined || record.antigravityInheritedPrefix === initial)
      cuts.push(record.dshCommittedSeq)
    }
    requireProof(after === page.scannedThrough)
  }
  requireProof(
    cuts.length === b.committedPromptOrdinal + 1 &&
      cuts.at(-1) === b.dshCommittedSeq &&
      (await sidecar.auditHead(id)) === head,
  )
  requireProof(b.antigravityInheritedPrefix === undefined || b.antigravityInheritedPrefix === initial)
  return { cuts, initial, links }
}

type Events = SessionLogSnapshot['events']
function answer(event: Events[number]) {
  requireProof(event.type === 'assistant/message')
  const blocks = event.data.message.content.map((block) => {
    requireProof((block.type === 'reasoning' || block.type === 'text') && typeof block.text === 'string')
    return { type: block.type, text: block.text }
  })
  return { digest: replyDigest(blocks), pure: blocks.length > 0 && blocks.every((b) => b.type === 'reasoning') }
}
function owns(p: AcpReplayPayloadV1, source: string, b: AcpBindingData, ordinal: number) {
  return (
    p.ownerDshSessionId === source &&
    p.profileGeneration === b.generation &&
    p.profileId === b.profileId &&
    p.bindingEpoch === b.bindingEpoch &&
    p.agentSessionId === b.agentSessionId &&
    p.launchFingerprint === acpCanonicalHash16(b.launchFingerprint) &&
    p.committedPromptOrdinal === ordinal
  )
}

// Derive each absolute boundary from the registered seed and its audited
// parent ordinal. A difference in transcript lengths is never a position.
async function verifyGeneration(
  sidecar: AcpSidecar,
  source: string,
  b: AcpBindingData,
  events: Events,
  turns: readonly ReplayTurn[],
  count: number,
  depth = 0,
): Promise<{ offset: number; replies: Events }> {
  requireProof(depth < 16 && count > 0 && count <= b.committedPromptOrdinal)
  const { cuts, initial, links } = await committedCuts(sidecar, source, b)
  const seed = events.findLast(
    (e) => e.seq >= b.historyBaseSeq && e.type === 'session/end-seed' && e.data.inherited === true,
  )
  let offset = 0
  let base = b.historyBaseSeq
  if (seed) {
    const link = await sidecar.readNativeFork(SessionId(source))
    requireProof(
      link &&
        link.dshSessionId === source &&
        link.sourceSessionId !== source &&
        link.atSeq + 1 === seed.seq &&
        seed.seq < cuts[0]!,
    )
    const end = events[link.atSeq],
      step = events[link.atSeq - 1],
      event = events[link.atSeq - 2]
    requireProof(
      end?.type === 'turn/end' &&
        end.data.reason.kind === 'completed' &&
        step?.type === 'step/end' &&
        event?.type === 'assistant/message' &&
        event.data.turn === end.data.turn &&
        step.data.turn === end.data.turn &&
        step.data.step === event.data.step,
    )
    const mark = acpReplayPayloadOf(event)
    const lookup = await sidecar.readLatestBinding(SessionId(link.sourceSessionId))
    requireProof(
      mark &&
        lookup?.status === 'ok' &&
        owns(mark, link.sourceSessionId, lookup.binding, mark.committedPromptOrdinal) &&
        lookup.binding.historyBaseSeq === b.historyBaseSeq &&
        lookup.binding.profileId === b.profileId &&
        lookup.binding.provider === b.provider &&
        links.length === 1 &&
        links[0]!.parentSessionId === link.sourceSessionId &&
        links[0]!.parentAgentSessionId === mark.agentSessionId,
    )
    const parent = await verifyGeneration(
      sidecar,
      link.sourceSessionId,
      lookup.binding,
      events.slice(0, link.atSeq + 1),
      turns,
      mark.committedPromptOrdinal,
      depth + 1,
    )
    requireProof(parent.replies.at(-1) === event)
    offset = parent.offset + mark.committedPromptOrdinal
    base = seed.seq + 1
  } else requireProof(!links.length)
  const saved = initial ?? b.antigravityInheritedPrefix
  if (saved !== undefined) requireProof(offset > 0 && saved === offset + ':' + turns[offset - 1]?.prefix)
  requireProof(offset + count <= turns.length)
  const replies = events.filter((e) => e.seq >= base && e.type === 'assistant/message')
  requireProof(replies.length === count)
  const consumed = new Set<string>()
  for (let i = 0; i < count; i++) {
    const e = replies[i]!,
      remote = turns[offset + i]!
    requireProof(
      e.type === 'assistant/message' &&
        e.seq === cuts[i + 1]! + 1 &&
        e.data.message.source.provider === b.provider &&
        events[e.seq] === e,
    )
    const boundary = events[e.seq + 1]
    requireProof(
      boundary?.type === 'step/end' && boundary.data.step === e.data.step && boundary.data.turn === e.data.turn,
    )
    const a = answer(e)
    requireProof(a.digest === remote.reply)
    const mark = acpReplayPayloadOf(e)
    let j = e.seq - 1
    while (j >= base && events[j]?.type !== 'step/start') {
      requireProof(
        events[j]?.type !== 'step/end' &&
          events[j]?.type !== 'turn/end' &&
          events[j]?.type !== 'turn/start' &&
          events[j]?.type !== 'assistant/message',
      )
      j--
    }
    const start = events[j]
    requireProof(start?.type === 'step/start' && start.data.step === e.data.step && start.data.turn === e.data.turn)
    const inputs = events.slice(j + 1, e.seq).flatMap((x) => (x.type === 'user/message' ? [x.data] : []))
    for (const input of inputs) {
      requireProof(input.id && !consumed.has(input.id))
      consumed.add(input.id)
    }
    await verifyInput(inputs, remote, mark)
    if (!mark) {
      // Missing terminal markers are only bridgeable between two positively identified prompts.
      requireProof(
        (e.data.message.source.replayState as { response?: unknown } | undefined)?.response === undefined &&
          a.pure &&
          remote.reasoningOnly &&
          i > 0 &&
          i + 1 < count &&
          acpReplayPayloadOf(replies[i - 1]!) &&
          acpReplayPayloadOf(replies[i + 1]!),
      )
      continue
    }
    requireProof(owns(mark, source, b, i + 1))
    const saved = replayPoint(mark)
    if (saved?.kind === 'antigravity-message') requireProof(saved.messageId === remote.messageId)
  }
  requireProof(events.filter((e) => e.seq >= base && e.type === 'user/message').length === consumed.size)
  return { offset, replies }
}

export async function resolveAntigravityCut(
  sidecar: AcpSidecar,
  source: string,
  b: AcpBindingData,
  events: Events,
  at: number,
  turns: readonly ReplayTurn[],
) {
  const end = events[at]
  requireProof(
    end?.type === 'turn/end' && end.seq === at && end.data.reason.kind === 'completed' && turns.length <= 1024,
  )
  const step = events[at - 1],
    target = events[at - 2]
  requireProof(
    step?.type === 'step/end' &&
      step.data.turn === end.data.turn &&
      target?.type === 'assistant/message' &&
      target.data.step === step.data.step &&
      target.data.turn === step.data.turn &&
      target.seq === at - 2 &&
      target.data.message.source.provider === b.provider,
  )
  const marker = acpReplayPayloadOf(target)
  requireProof(marker && owns(marker, source, b, marker.committedPromptOrdinal))
  const ordinal = marker.committedPromptOrdinal
  const point = replayPoint(marker)
  const { offset, replies } = await verifyGeneration(sidecar, source, b, events, turns, b.committedPromptOrdinal)
  requireProof(replies[ordinal - 1] === target)
  requireProof(turns.length === offset + b.committedPromptOrdinal)
  const absolute = ordinal + offset
  const selected = turns[absolute - 1]
  if (point?.kind === 'antigravity-message')
    requireProof(turns.filter((t) => t.messageId === point.messageId).length === 1)
  requireProof(
    selected?.messageId &&
      absolute < turns.length &&
      selected.reply === answer(target).digest &&
      (point === undefined || (point?.kind === 'antigravity-message' && point.messageId === selected.messageId)),
  )
  if (point === undefined) requireProof(turns.filter((t) => t.reply === selected.reply).length === 1)
  return {
    ordinal,
    seq: target.seq,
    marker,
    point: { kind: 'antigravity-message' as const, messageId: selected.messageId },
    prefix: absolute + ':' + selected.prefix,
    reply: selected.reply,
    full: turns.at(-1)!.prefix,
    local: createHash('sha256')
      .update(JSON.stringify(events.slice(0, at + 1)))
      .digest('hex'),
  }
}
