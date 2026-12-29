import { observedLength, readObservedEvents } from './observation-events.ts'
import { replayPoint } from '../../domain/session/acp-replay-payload.ts'
import type { AcpHistoryForkPoint } from '../../contract/fork-point.ts'
import type { ForkAuthority } from './antigravity-fork-grants.ts'
import { antigravityPreDispatchError } from '../../runtime/session/session-runtime.ts'
import type { AcpProfileAdapter } from './profile-adapter.ts'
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
    case 'auth-required':
      return acpForkMessage(locale, reason)
    case 'access-denied':
      return acpForkMessage(locale, 'denied')
    case 'child-unverified':
      return acpForkMessage(locale, 'pending')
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
  point?: AcpHistoryForkPoint,
) => boolean | 'cold' | 'busy'

async function replyForkUnsupported(
  ctx: Context,
  sidecar: AcpSidecar,
  liveUnsupported: LiveForkUnsupported,
  sessionId: string,
  atSeq: number,
): Promise<boolean | 'historical-position' | 'needs-prepare' | 'unavailable'> {
  const id = SessionId(sessionId)
  const source = ctx.sessions.get(id)
  if (!source) return 'unavailable'
  using cut = await ctx.sessionQuery.observeSession(id, { projectionMode: 'none' })
  const start = cut.inheritedEventCount
  const end = observedLength(cut)
  if (cut.source !== 'live' || !Number.isSafeInteger(atSeq) || atSeq < start || atSeq >= end || source.seq !== end)
    return 'unavailable'
  // Ignore the inherited prefix. Read before checking the binding so a slow
  // history lookup cannot outlive the ownership and recovery checks.
  const events = await readObservedEvents(cut, start)
  if (events[atSeq - start]?.type !== 'turn/end') return 'unavailable'
  const [lookup, recovery, uncertain] = await Promise.all([
    sidecar.readLatestBinding(id),
    sidecar.readRecoveryState(id),
    sidecar.hasUncertainDispatch(id),
  ])
  if (lookup?.status !== 'ok' || uncertain || (recovery && recovery.kind !== 'healthy')) return 'unavailable'
  const binding = lookup.binding
  if (
    ctx.sessions.get(id) !== source ||
    source.requestHeader()?.config.provider !== binding.provider ||
    end !== source.seq
  )
    return 'unavailable'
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
    if (!payload || !forkReplayOwnsBinding(payload, sessionId, binding)) return 'unavailable'
    const status = liveUnsupported(sessionId, source, binding)
    if (status === 'busy') return 'unavailable'
    if (historyAfterReply) return status === true ? true : 'historical-position'
    const head = events.findLast((item) => item.type === 'turn/start' || item.type === 'turn/end')?.seq === atSeq
    if (head) return payload.committedPromptOrdinal === binding.committedPromptOrdinal ? status === true : 'unavailable'
    if (
      !Number.isSafeInteger(payload.committedPromptOrdinal) ||
      payload.committedPromptOrdinal <= 0 ||
      binding.committedPromptOrdinal === undefined ||
      payload.committedPromptOrdinal >= binding.committedPromptOrdinal
    )
      return 'unavailable'
    if (status === true) return true
    const point = replayPoint(payload)
    if (point?.kind === 'antigravity-message' && binding.launchFingerprint.descriptorId !== 'antigravity')
      return 'unavailable'
    if (
      binding.launchFingerprint.descriptorId === 'antigravity' &&
      (point === undefined || point?.kind === 'antigravity-message')
    )
      return 'needs-prepare'
    if (!point) return status === 'cold' ? 'unavailable' : 'historical-position'
    const check = liveUnsupported(sessionId, source, binding, point)
    return check === true ? 'historical-position' : check === 'busy' ? 'unavailable' : false
  }
  return 'unavailable'
}

/** Optional query ownership must not make every headless adapter depend on it. */
export function createNativeForkRegistrar(
  ctx: Context,
  sidecar: AcpSidecar,
  liveUnsupported?: LiveForkUnsupported,
  adapterFor?: (binding: AcpBindingData) => AcpProfileAdapter | undefined,
) {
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
    async prepare(
      sessionId: string,
      atSeq: number,
      authority: ForkAuthority & { requireHistorical: () => void },
      operationId: string,
      child?: string,
    ) {
      const scope = owner
      if (closed || !scope || !liveUnsupported) return 'unavailable' as const
      return track(
        (async () => {
          authority.authorize()
          if (child) {
            const childId = SessionId(child)
            const previous = await sidecar.readNativeFork(childId)
            if (previous) {
              if (!isDeepStrictEqual(previous, { dshSessionId: child, sourceSessionId: sessionId, atSeq }))
                throw new AcpNativeForkError('source-conflict', 'Different registered fork')
              const bound = await sidecar.readLatestBinding(childId)
              if (bound) return bound.status === 'ok' ? ('bound' as const) : ('unavailable' as const)
              const source = await sidecar.readLatestBinding(SessionId(sessionId))
              if (source?.status !== 'ok') return 'unavailable' as const
              if (source.binding.launchFingerprint.descriptorId !== 'antigravity') return 'registered' as const
              const seeded = await scope.sessionQuery.readSession(childId)
              const event = seeded.events[atSeq - 2]
              const mark = event && acpReplayPayloadOf(event)
              if (!mark || !forkReplayOwnsBinding(mark, sessionId, source.binding)) return 'unavailable' as const
              const ordinary =
                mark.committedPromptOrdinal === source.binding.committedPromptOrdinal ||
                replayPoint(mark)?.kind === 'cursor'
              if (!ordinary) authority.requireHistorical()
              await registerNativeFork(scope, sidecar, previous, authority.authorize, 'retry')
              if (ordinary) return 'registered' as const
            }
          }
          const status = await replyForkUnsupported(scope, sidecar, liveUnsupported, sessionId, atSeq)
          if (status === true) return 'fork-unsupported' as const
          if (status === 'historical-position') return status
          if (status === false && child) return 'ordinary' as const
          if (status === 'needs-prepare') authority.requireHistorical()
          const lookup = await sidecar.readLatestBinding(SessionId(sessionId))
          const adapter = lookup?.status === 'ok' ? adapterFor?.(lookup.binding) : undefined
          const parent = scope.sessions.get(SessionId(sessionId))
          if (status !== 'needs-prepare' || !parent || !adapter || lookup?.status !== 'ok')
            return 'unavailable' as const
          const seq = parent.seq
          const guard = () => {
            authority.authorize()
            if (
              closed ||
              owner !== scope ||
              scope.sessions.get(SessionId(sessionId)) !== parent ||
              parent.seq !== seq ||
              parent.requestHeader()?.config.provider !== lookup.binding.provider ||
              seq > 100000 ||
              adapterFor?.(lookup.binding) !== adapter
            )
              throw new AcpNativeForkError('unavailable', 'Fork source changed')
          }
          guard()
          await adapter.forkGrants.prepare(
            operationId,
            sessionId,
            () =>
              adapter.prepareAntigravity(
                sessionId,
                atSeq,
                lookup.binding,
                parent,
                seq,
                async () => {
                  guard()
                  return (await scope.sessionQuery.readSession(SessionId(sessionId))).events
                },
                { ...authority, authorize: guard },
              ),
            child,
          )
          return 'ready' as const
        })().catch((error) => {
          authority.authorize()
          switch (antigravityPreDispatchError(error).code) {
            case 'ACP_FORK_UNSUPPORTED':
              return 'fork-unsupported' as const
            case 'ACP_FORK_POINT_UNSUPPORTED':
              return 'historical-position' as const
            case 'ACP_FORK_ACCESS_DENIED':
              return 'access-denied' as const
            case 'ACP_FORK_AUTH_REQUIRED':
              return 'auth-required' as const
            default:
              return 'unavailable' as const
          }
        }),
      )
    },
    unsupported(
      sessionId: string,
      atSeq: number,
    ): Promise<boolean | 'historical-position' | 'needs-prepare' | 'unavailable'> {
      if (closed || !owner || !liveUnsupported) return Promise.resolve('unavailable')
      const scope = owner
      return track(
        replyForkUnsupported(scope, sidecar, liveUnsupported, sessionId, atSeq).then((result) =>
          !closed && owner === scope ? result : 'unavailable',
        ),
      )
    },
    register(
      source: AcpNativeForkSource,
      handle?: string,
      authority?: ForkAuthority,
      authorizeOrdinary?: () => void,
    ): Promise<void> {
      if (closed || owner === undefined)
        return Promise.reject(new AcpNativeForkError('unavailable', 'Native ACP fork verification is unavailable'))
      const scope = owner
      const write = () =>
        handle === undefined
          ? registerNativeFork(scope, sidecar, source, authorizeOrdinary)
          : registerNativeFork(scope, sidecar, source, authority?.authorize, 'retry')
      if (!adapterFor) return track(write())
      return track(
        (async () => {
          authority?.authorize()
          const prior = await sidecar.readNativeFork(SessionId(source.dshSessionId))
          if (prior) {
            if (!isDeepStrictEqual(prior, source))
              throw new AcpNativeForkError('source-conflict', 'Different registered fork')
            if (handle === undefined) {
              authorizeOrdinary?.()
              return
            }
          }
          const id = SessionId(source.sourceSessionId)
          const lookup = await sidecar.readLatestBinding(id)
          if (lookup?.status !== 'ok' || !liveUnsupported || closed || owner !== scope)
            throw new AcpNativeForkError('source-unavailable', 'Source unavailable')
          const check = await replyForkUnsupported(
            scope,
            sidecar,
            liveUnsupported,
            source.sourceSessionId,
            source.atSeq,
          )
          if (check === 'needs-prepare' || handle !== undefined) {
            const adapter = adapterFor(lookup.binding)
            if (check !== 'needs-prepare' || !adapter || !handle || !authority)
              throw new AcpNativeForkError('unavailable', 'Recheck the historical position')
            return adapter.forkGrants.register(handle, authority, source, write)
          }
          if (check !== false) throw new AcpNativeForkError('unavailable', 'Fork source unavailable')
          return write()
        })(),
      )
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
  authorize?: () => void,
  mode: 'ordinary' | 'retry' = 'ordinary',
): Promise<void> {
  const childId = SessionId(source.dshSessionId)
  const sourceId = SessionId(source.sourceSessionId)
  const previous = await sidecar.readNativeFork(childId)
  if (previous !== undefined) {
    if (!isDeepStrictEqual(previous, source))
      throw new AcpNativeForkError('source-conflict', 'ACP native fork already has a different source or cut')
    if (mode === 'ordinary') {
      authorize?.()
      return
    }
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
  if (previous) {
    const recovery = await sidecar.readRecoveryState(childId)
    if ((recovery && recovery.kind !== 'healthy') || (await sidecar.hasUncertainDispatch(childId)))
      throw new AcpNativeForkError('unavailable', 'Cannot retry a dispatched fork')
    // A failed first attempt may leave local input and failure events. Only the
    // already registered seed may be revisited and no response may have been produced.
    const length = buildForkSeed(parent.events, SessionSeq(source.atSeq)).length
    assertNativeForkSeed(parent, { ...child, events: child.events.slice(0, length) }, source.atSeq)
    const tail = child.events.slice(length)
    if (
      tail.some((e) => e.type === 'assistant/message' || e.type === 'session/end-seed') ||
      tail.findLast((e) => e.type === 'turn/start' || e.type === 'turn/end')?.type === 'turn/start' ||
      (await sidecar.readLatestBinding(childId))
    )
      throw new AcpNativeForkError('child-changed', 'Child is active or bound')
  } else assertNativeForkSeed(parent, child, source.atSeq)
  // The source/cut is explicit; the copied replay payload remains the later
  // provider's authority for the exact remote generation and committed head.
  const current = ctx.sessions.get(childId)
  if (current !== undefined && current.seq !== child.events.length)
    throw new AcpNativeForkError('child-changed', 'ACP fork child changed while its source was being verified')
  authorize?.()
  if (previous === undefined) await sidecar.recordNativeFork(source)
}
