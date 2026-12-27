import { createElement as h, useEffect, useLayoutEffect, useState, useSyncExternalStore, type ReactNode } from 'react'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import type { ComposerBlocks } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import type { HostObservable, PropsLocale, PropsRuntime } from '@deepseek-ai/dsh-client-ui-slots/client'
import { Button, IconWarningTriangleOutlineRegular } from '@deepseek-ai/dsh-client-ui-primitives/client'
import { acpAgentIdFromRoute } from '../../contract/agent-config.ts'
import type { AcpBackendState, AcpOwnedRoutesView } from '../../contract/remote.ts'
import type { AcpRemoteLike } from '../data/acp-remote.ts'
import { includesRoute, type ManagedAcpRouteCatalog } from '../data/managed-routes.ts'
import css from './AcpRecoveryDock.module.css'

// A blank draft can still use the picker (undefined). An established but
// unverified conversation (null) must not change the global default either.
type Source = string | null | undefined

/** DSH has one block per Session, shared by its main and embedded views and by other plugins. */
export class RemovedAgentBlocks {
  private readonly active = new Map<SessionId, { source: Source; reason: string; refs: number; stop(): void }>()

  constructor(private readonly resolve: (id: SessionId) => ComposerBlocks | undefined) {}

  source(id: SessionId): Source {
    return this.active.get(id)?.source
  }

  hold(id: SessionId, reason: string, source?: Source): () => void {
    let entry = this.active.get(id)
    if (!entry || entry.reason !== reason || entry.source !== source) {
      this.active.delete(id)
      entry?.stop()
      const blocks = this.resolve(id)
      if (!blocks) return () => {}
      const store = blocks.storeFor(id)
      const own = { reason }
      const publish = () => {
        if (store.getSnapshot() === undefined) blocks.set(id, own)
      }
      const unsubscribe = store.subscribe(publish)
      entry = {
        reason,
        source,
        refs: 0,
        stop: () => {
          unsubscribe()
          if (store.getSnapshot() === own) blocks.set(id, undefined)
        },
      }
      this.active.set(id, entry)
      publish()
    }
    const owner = entry
    owner.refs++
    return () => {
      if (this.active.get(id) !== owner || --owner.refs > 0) return
      this.active.delete(id)
      owner.stop()
    }
  }
}

type Reason = 'history' | 'verify' | 'selection' | 'checking'

/** An unavailable model alone is not a removed Agent. A live profile may still accept a legacy alias. */
export function removedAgentReason(
  previous: string | undefined,
  executed: boolean,
  blank: boolean,
  routes: AcpOwnedRoutesView,
  directory: ModelDirectoryState,
): Reason | undefined {
  if (previous) {
    if (includesRoute(routes.providers, previous))
      return includesRoute(routes.reinstalledProviders ?? [], previous) ? 'verify' : undefined
    if (executed && acpAgentIdFromRoute(previous)) return 'history'
    // Another plugin may now own the same name. Verify a binding for this exact Session.
    return includesRoute(routes.historicalProviders, previous) ? 'verify' : undefined
  }
  const selected = directory.current?.provider
  if (!blank || !selected || includesRoute(routes.providers, selected)) return undefined
  if (directory.groups.some((group) => group.id === selected) || directory.failures.some((row) => row.id === selected))
    return undefined
  // A default may have been selected before any Session established a binding.
  if (acpAgentIdFromRoute(selected)) {
    if (directory.routable === false) return 'selection'
    if (directory.routable === null) return 'checking'
  }
  return undefined
}

/** A reused provider name alone cannot distinguish old and new conversations. */
export function removedAgentBinding(provider: string, routes: AcpOwnedRoutesView, backend: AcpBackendState) {
  if (backend.state !== 'established' || !backend.acpBinding || backend.provider !== provider) return false
  return !includesRoute(routes.providers, provider) || backend.replacedAgent === true
}

export function removedAgentStatus(
  reason: Reason | undefined,
  catalog: ManagedAcpRouteCatalog['status'],
  executed: boolean,
  mayRead: boolean,
  proof?: { bound: boolean | undefined },
) {
  if (reason === 'history' && catalog !== 'ready') return catalog === 'failed' ? 'failed' : 'checking'
  if (reason !== 'verify') return reason
  if (!mayRead) return executed ? 'denied' : undefined
  if (!proof) return 'checking'
  if (proof.bound === undefined) return 'failed'
  return proof.bound ? 'history' : undefined
}

/** Retry only the read. Never retry a prompt or overlap a stalled verification. */
export function checkAgentBinding(
  read: () => Promise<AcpBackendState | undefined>,
  finish: (backend?: AcpBackendState) => void,
): () => void {
  const delays = [300, 1_000, 2_000]
  let active = true
  let timer: ReturnType<typeof setTimeout>
  const stop = () => {
    active = false
    clearTimeout(timer)
  }
  const attempt = async (index: number): Promise<void> => {
    timer = setTimeout(() => {
      stop()
      finish()
    }, 8_000)
    const backend = await read().catch(() => undefined)
    if (!active) return
    clearTimeout(timer)
    const delay = delays[index]
    if (backend || delay === undefined) finish(backend)
    else timer = setTimeout(() => void attempt(index + 1), delay)
  }
  void attempt(0)
  return stop
}

type Props = PropsRuntime<'conversation.input.dock'> &
  PropsLocale<'acpActivity'> & {
    readonly blocks: RemovedAgentBlocks
    readonly directory: HostObservable<ModelDirectoryState>
    readonly managed: ManagedAcpRouteCatalog
    readonly remote: Pick<AcpRemoteLike, 'backendOf'>
  }

/** Prompt acceptance clears the editor before Agent execution. Keep the native editor and picker mounted. */
export function RemovedAgentDock({
  sessionId,
  useSession,
  useProjection,
  managed,
  directory,
  remote,
  blocks,
  t,
  useAccess,
}: Props): ReactNode {
  const previous = useProjection('modelSelection', (view) => view?.lastUsed?.provider)
  const executed = useProjection('acpExecution', (view) => view?.ownModelRequest === 'acp')
  const blank = useSession((state) => state.blank && state.subagent === null)
  const available = useSession((state) => !state.removed && state.subagent?.address.mode !== 'one-shot')
  const mayRead = useAccess('dshAcp/backendOf')
  const mayPrompt = useAccess('session/prompt')
  const routes = useSyncExternalStore(managed.store.subscribe, managed.store.getSnapshot)
  const catalog = useSyncExternalStore(directory.subscribe, directory.getSnapshot)
  const reason = available && mayPrompt ? removedAgentReason(previous, executed, blank, routes, catalog) : undefined
  const verify = reason === 'verify' && mayRead ? previous : undefined
  const [retry, setRetry] = useState(0)
  const [proof, setProof] = useState<{
    id: SessionId
    provider: string
    routes: AcpOwnedRoutesView
    bound: boolean | undefined
  }>()
  useEffect(() => {
    setProof(undefined)
    if (!verify) return
    return checkAgentBinding(
      async () => {
        const result = await remote.backendOf(sessionId)
        return result.ok ? result.value : undefined
      },
      (backend) =>
        setProof({
          id: sessionId,
          provider: verify,
          routes,
          bound: backend && removedAgentBinding(verify, routes, backend),
        }),
    )
  }, [remote, routes, sessionId, verify, retry])
  const checked =
    verify && proof?.id === sessionId && proof.provider === verify && proof.routes === routes ? proof : undefined
  const kind = removedAgentStatus(reason, managed.status, executed, mayRead, checked)
  const source = kind === 'history' ? previous : previous ? null : undefined
  const message =
    kind === 'denied'
      ? t('removedAgentDenied')
      : kind === 'checking' && verify
        ? t('removedAgentVerifying')
        : kind === 'checking' || kind === 'failed'
          ? t('removedAgentChecking')
          : kind === 'history'
            ? includesRoute(routes.providers, previous)
              ? t('removedAgentReplaced')
              : t('removedAgentHistory')
            : kind === 'selection'
              ? t('removedAgentSelection')
              : undefined
  const placeholder = kind && t('removedAgentBlocked')
  useLayoutEffect(
    () => (placeholder ? blocks.hold(sessionId, placeholder, source) : undefined),
    [blocks, sessionId, placeholder, source],
  )
  if (!message) return null
  return h(
    'div',
    { className: css.dock, role: 'status', 'data-acp-removed-agent': kind },
    h(
      'div',
      { className: css.surface },
      h('span', { className: css.summaryIcon, 'aria-hidden': true }, h(IconWarningTriangleOutlineRegular)),
      h('span', { className: css.summaryText }, message),
      kind === 'failed' &&
        h(
          Button,
          {
            variant: 'outline',
            size: 'sm',
            onClick: () => {
              if (reason === 'history') void managed.refresh()
              else setRetry((value) => value + 1)
            },
          },
          t('activity.detailRetry'),
        ),
    ),
  )
}
