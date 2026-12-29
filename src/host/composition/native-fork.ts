import { observedLength, readObservedEvents } from './observation-events.ts'
import { isDeepStrictEqual } from 'node:util'
import type { Context } from '@deepseek-ai/cordis'
import { buildForkSeed, SessionId, SessionSeq } from '@deepseek-ai/dsh-session'
import type { SessionLogSnapshot } from '@deepseek-ai/dsh-session-query'
import type {} from '@deepseek-ai/dsh-session-query'
import { acpCanonicalHash16, type AcpBindingData, type AcpSidecar } from '../../persistence/sidecar.ts'
import { acpReplayPayloadOf, type AcpReplayPayloadV1 } from '../../domain/session/acp-replay-payload.ts'
import { isSemanticSessionEvent } from '../../domain/session/session-facts.ts'
import type { AcpNativeForkSource } from '../../persistence/native-fork-source.ts'
import { AcpNativeForkError } from '../../domain/session/native-fork-error.ts'
import { acpForkMessage } from '../../contract/fork-messages.ts'
import type { AcpSessionForkReason } from '../../domain/policy/events.ts'

export function forkSourceHint(locale: string | undefined): string {
  return acpForkMessage(locale, 'source')
}

export function inheritedForkMessage(
  locale: string | undefined,
  reason: AcpSessionForkReason | undefined,
  origin: string | undefined,
): string {
  switch (reason) {
    case 'agent-does-not-advertise-fork':
      return acpForkMessage(locale, origin === 'subagent' || origin === 'side' ? origin : 'conversation')
    case 'agent-does-not-advertise-historical-fork':
    case 'parent-not-idle':
    case 'seed-not-latest-semantic-boundary':
    case 'parent-recovery-required':
      return acpForkMessage(locale, reason)
    case 'parent-binding-mismatch':
    case 'parent-binding-unavailable':
      return forkSourceHint(locale)
    default:
      return acpForkMessage(locale, 'unavailable')
  }
}

/** Both the reply footer and the seeded child must address the same committed ACP reply. */
function forkReplayOwnsBinding(
  payload: AcpReplayPayloadV1 | null | undefined,
  source: string,
  binding: AcpBindingData,
): boolean {
  return (
    payload != null &&
    payload.ownerDshSessionId === source &&
    payload.profileId === binding.profileId &&
    payload.profileGeneration === binding.generation &&
    payload.agentSessionId === binding.agentSessionId &&
    payload.bindingEpoch === binding.bindingEpoch &&
    payload.launchFingerprint === acpCanonicalHash16(binding.launchFingerprint)
  )
}

export function forkReplayMatchesBinding(
  payload: AcpReplayPayloadV1 | null | undefined,
  source: string,
  binding: AcpBindingData,
): boolean {
  return (
    payload != null &&
    forkReplayOwnsBinding(payload, source, binding) &&
    (payload.committedPromptOrdinal === binding.committedPromptOrdinal ||
      (Number.isSafeInteger(payload.committedPromptOrdinal) &&
        payload.committedPromptOrdinal > 0 &&
        typeof binding.committedPromptOrdinal === 'number' &&
        payload.committedPromptOrdinal < binding.committedPromptOrdinal &&
        payload.historyForkPoint !== undefined))
  )
}

type LiveForkUnsupported = (
  session: string,
  owner: object,
  binding: AcpBindingData,
  point?: AcpReplayPayloadV1['historyForkPoint'],
) => boolean

async function replyForkUnsupported(
  ctx: Context,
  sidecar: AcpSidecar,
  liveUnsupported: LiveForkUnsupported,
  sessionId: string,
  atSeq: number,
): Promise<boolean | 'historical-position'> {
  const id = SessionId(sessionId)
  const source = ctx.sessions.get(id)
  if (!source) return false
  using cut = await ctx.sessionQuery.observeSession(id, { projectionMode: 'none' })
  const start = cut.inheritedEventCount
  const end = observedLength(cut)
  if (cut.source !== 'live' || !Number.isSafeInteger(atSeq) || atSeq < start || atSeq >= end || source.seq !== end)
    return false
  // Ignore the inherited prefix. Read before checking the binding so a slow
  // history lookup cannot outlive the ownership and recovery checks.
  const events = await readObservedEvents(cut, start)
  if (events[atSeq - start]?.type !== 'turn/end') return false
  const [lookup, recovery, uncertain] = await Promise.all([
    sidecar.readLatestBinding(id),
    sidecar.readRecoveryState(id),
    sidecar.hasUncertainDispatch(id),
  ])
  if (lookup?.status !== 'ok' || uncertain || (recovery && recovery.kind !== 'healthy')) return false
  const binding = lookup.binding
  if (
    ctx.sessions.get(id) !== source ||
    source.requestHeader()?.config.provider !== binding.provider ||
    end !== source.seq
  )
    return false
  let historyAfterReply = false
  for (let index = atSeq - start - 1; index >= 0; index--) {
    const event = events[index]!
    if (event.type === 'turn/start') break
    if (event.type !== 'assistant/message') {
      historyAfterReply ||= isSemanticSessionEvent(event)
      continue
    }
    // A stop while streaming persists partial text with no replay marker.
    // Only look through that partial reply for an owned cut in this turn.
    const messageSource = event.data.message?.source
    if (event.data.interrupted && messageSource?.provider === binding.provider && messageSource.replayState == null) {
      historyAfterReply = true
      continue
    }
    const payload = acpReplayPayloadOf(event)
    if (!payload || !forkReplayOwnsBinding(payload, sessionId, binding)) return false
    // DSH cuts at turn/end. Later steering or tool events in that prefix
    // clear this marker when the child inherits the session history.
    if (historyAfterReply) return liveUnsupported(sessionId, source, binding) || 'historical-position'
    const head = events.findLast((item) => item.type === 'turn/start' || item.type === 'turn/end')?.seq === atSeq
    if (head)
      return (
        payload.committedPromptOrdinal === binding.committedPromptOrdinal && liveUnsupported(sessionId, source, binding)
      )
    if (
      !Number.isSafeInteger(payload.committedPromptOrdinal) ||
      payload.committedPromptOrdinal <= 0 ||
      binding.committedPromptOrdinal === undefined ||
      payload.committedPromptOrdinal >= binding.committedPromptOrdinal
    )
      return false
    if (!payload.historyForkPoint) return 'historical-position'
    return liveUnsupported(sessionId, source, binding, payload.historyForkPoint) ? 'historical-position' : false
  }
  return false
}

/** Optional query ownership must not make every headless adapter depend on it. */
export function createNativeForkRegistrar(ctx: Context, sidecar: AcpSidecar, liveUnsupported?: LiveForkUnsupported) {
  let owner: Context | undefined
  let closed = false
  const pending = new Set<Promise<unknown>>()
  function track<T>(operation: Promise<T>): Promise<T> {
    pending.add(operation)
    const settled = () => {
      pending.delete(operation)
    }
    void operation.then(settled, settled)
    return operation
  }
  const queryOwner = ctx.inject(['sessionQuery', 'sessions'], (scope) => {
    owner = scope
    scope.effect(() => async () => {
      if (owner === scope) owner = undefined
      await Promise.allSettled(pending)
    })
  })
  return {
    unsupported(sessionId: string, atSeq: number): Promise<boolean | 'historical-position'> {
      if (closed || !owner || !liveUnsupported) return Promise.resolve(false)
      const scope = owner
      return track(
        replyForkUnsupported(scope, sidecar, liveUnsupported, sessionId, atSeq).then(
          (result) => !closed && owner === scope && result,
        ),
      )
    },
    register(source: AcpNativeForkSource): Promise<void> {
      if (closed || owner === undefined)
        return Promise.reject(new AcpNativeForkError('unavailable', 'Native ACP fork verification is unavailable'))
      return track(registerNativeFork(owner, sidecar, source))
    },
    /** Yield this exact disposer after Sidecar cleanup and before the drain. */
    releaseQuery: queryOwner.dispose,
    async drain(): Promise<void> {
      closed = true
      await Promise.allSettled(pending)
    },
  }
}

/** Compare against the public native seed builder, including its tagged cut. */
export function assertNativeForkSeed(source: SessionLogSnapshot, child: SessionLogSnapshot, atSeq: number): void {
  if (
    source.session.id === child.session.id ||
    !child.session.isSeeded ||
    child.session.parentSession !== undefined ||
    child.session.origin !== undefined ||
    child.inheritedEventCount !== atSeq + 1 ||
    source.events[atSeq]?.seq !== atSeq
  )
    throw new AcpNativeForkError('invalid-seed', 'ACP fork source does not match an ordinary native fork')
  const expected = buildForkSeed(source.events, SessionSeq(atSeq))
  if (!isDeepStrictEqual(child.events.slice(0, expected.length), expected))
    throw new AcpNativeForkError('invalid-seed', 'ACP fork history differs from the selected source prefix')
  // A fresh root can initialize Team mode once, immediately after session/end-seed.
  for (let index = expected.length; index < child.events.length; index++) {
    const event = child.events[index]!
    if (event.seq === index) {
      if (event.type === 'model/selection' || event.type === 'session/title') continue
      if (index === expected.length && event.type === 'team/mode' && isDeepStrictEqual(event.data, { enabled: true }))
        continue
    }
    throw new AcpNativeForkError('child-changed', 'ACP fork child already has non-inherited activity')
  }
}

/** Bind an already-created native child without replacing Session creation or titles. */
export async function registerNativeFork(
  ctx: Context,
  sidecar: AcpSidecar,
  source: AcpNativeForkSource,
): Promise<void> {
  const childId = SessionId(source.dshSessionId)
  const sourceId = SessionId(source.sourceSessionId)
  const previous = await sidecar.readNativeFork(childId)
  if (previous !== undefined) {
    if (!isDeepStrictEqual(previous, source))
      throw new AcpNativeForkError('source-conflict', 'ACP native fork already has a different source or cut')
    return
  }
  if ((await sidecar.readLatestBinding(childId)) !== undefined)
    throw new AcpNativeForkError('child-bound', 'ACP fork child is already bound')
  const binding = await sidecar.readLatestBinding(sourceId)
  if (binding?.status !== 'ok')
    throw new AcpNativeForkError('source-unavailable', 'ACP fork source has no usable binding')
  const [parent, child] = await Promise.all([
    ctx.sessionQuery.readSession(sourceId),
    ctx.sessionQuery.readSession(childId),
  ])
  assertNativeForkSeed(parent, child, source.atSeq)
  // The source/cut is explicit; the copied replay payload remains the later
  // provider's authority for the exact remote generation and committed head.
  const current = ctx.sessions.get(childId)
  if (current !== undefined && current.seq !== child.events.length)
    throw new AcpNativeForkError('child-changed', 'ACP fork child changed while its source was being verified')
  await sidecar.recordNativeFork(source)
}
