import { describe, expect, it, vi } from 'vitest'
import type { UiWorkspace } from '@deepseek-ai/dsh-client-ui-workspace/client'
import { SessionId } from '@deepseek-ai/dsh-session'
import { SessionForkError } from '@deepseek-ai/dsh-api-session-controller/client'
import { RemoteError } from '@deepseek-ai/dsh-typert-protocol'
import { Context } from '@deepseek-ai/cordis'
import { AcpNativeForkCoordinator } from '../../../src/client/coordinator/native-fork.ts'
import { createNativeForkJournal } from '../../../src/client/coordinator/native-fork-journal.ts'
import { AcpNativeForkRecovery } from '../../../src/client/ui/AcpNativeForkRecovery.ts'
import { AcpUiFeedback } from '../../../src/client/data/feedback.ts'
import { AcpOutcomeToast } from '../../../src/client/ui/AcpOutcomeToast.ts'
import { en, zh } from '../../../src/client/ui/locales.ts'

function fixture() {
  const child = SessionId('child')
  const fork = vi.fn<UiWorkspace['forkSession']>(async (_source, onCreated) => {
    onCreated?.(child)
    return child
  })
  const register = vi.fn(async () => ({ ok: true as const, value: undefined }))
  const scope = vi.fn(async () => ({ ok: true as const, value: '11111111-1111-4111-8111-111111111111' }))
  const unsupported = vi.fn(async () => ({
    ok: true as const,
    value: false as boolean | 'historical-position' | 'needs-prepare' | 'unavailable',
  }))
  const records = new Map<string, string>()
  const storage = {
    getItem: vi.fn((key: string) => records.get(key) ?? null),
    setItem: vi.fn((key: string, value: string) => {
      records.set(key, value)
    }),
    removeItem: vi.fn((key: string) => {
      records.delete(key)
    }),
  }
  const journal = (scope: string, source: string, atSeq: number) =>
    createNativeForkJournal(() => storage, scope, source, atSeq)
  const open = vi.fn(),
    failed = vi.fn()
  const createCoordinator = () =>
    new AcpNativeForkCoordinator({ fork, register, scope, unsupported, journal, open, failed })
  return {
    child,
    fork,
    register,
    unsupported,
    open,
    failed,
    scope,
    records,
    storage,
    journal,
    createCoordinator,
    coordinator: createCoordinator(),
  }
}

describe('ACP native fork coordinator', () => {
  it.each(['unsupported', 'register'] as const)('preserves auth-required from %s', async (phase) => {
    const h = fixture()
    h[phase].mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('dsh-acp/auth-required', 'private', { kind: null, correlationId: null }),
    } as never)
    await h.coordinator.fork(SessionId('source'), 308)
    expect(h.failed).toHaveBeenCalledWith('source', phase === 'register' ? 'child' : undefined, 'auth-required')
    expect(h.fork).toHaveBeenCalledTimes(phase === 'register' ? 1 : 0)
    expect(h.open).not.toHaveBeenCalled()
  })
  it('prepares before creation and rechecks the known child without recreating it', async () => {
    const h = fixture()
    h.unsupported.mockResolvedValue({ ok: true, value: 'needs-prepare' })
    const prepare = vi.fn(async () => ({ ok: true as const, value: 'ready' as const }))
    const coordinator = new AcpNativeForkCoordinator({ ...h, prepare })
    h.register.mockRejectedValueOnce(new Error('disconnected'))
    await coordinator.fork(SessionId('source'), 308)
    expect([...h.records.values()].join()).not.toContain(String(h.register.mock.calls[0]?.at(3)))
    await coordinator.fork(SessionId('source'), 308)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(prepare).toHaveBeenCalledTimes(2)
    expect(h.register).toHaveBeenLastCalledWith(
      'child',
      'source',
      308,
      expect.stringMatching(/^[0-9a-f-]{36}$/),
      '11111111-1111-4111-8111-111111111111',
    )
  })
  it.each([
    ['fork-unsupported', 'fork-unsupported'],
    ['historical-position', 'fork-history-unsupported'],
    ['unavailable', 'unavailable'],
    ['denied', 'access-denied'],
    ['auth-required', 'auth-required'],
  ] as const)('preserves preparation failure %s', async (status, reason) => {
    const h = fixture()
    h.unsupported.mockResolvedValue({ ok: true, value: 'needs-prepare' })
    const c = new AcpNativeForkCoordinator({
      ...h,
      prepare: async () =>
        status === 'denied' || status === 'auth-required'
          ? {
              ok: false,
              error: new RemoteError(
                status === 'denied' ? 'dsh-acp/user-rejected' : 'dsh-acp/auth-required',
                '/private/token',
                { kind: null, correlationId: null },
              ),
            }
          : { ok: true, value: status },
    })
    await c.fork(SessionId('source'), 308)
    expect(h.failed).toHaveBeenCalledWith('source', undefined, reason)
    expect(h.fork).not.toHaveBeenCalled()
  })
  it('explains a missing historical position before creating a local child', async () => {
    const h = fixture()
    h.unsupported.mockResolvedValue({ ok: true, value: 'historical-position' })
    await h.coordinator.fork(SessionId('source'), 7)
    expect(h.failed).toHaveBeenCalledExactlyOnceWith('source', undefined, 'fork-history-unsupported')
    expect(h.fork).not.toHaveBeenCalled()
    expect(h.records.size).toBe(0)
  })

  it('guides users past a reply followed by input or tool activity in either language', () => {
    const feedback = new AcpUiFeedback()
    feedback.report('fork-history-unsupported')
    for (const [locale, action] of [
      [zh, '等下一条完整回复后再试'],
      [en, 'try after the next reply'],
    ] as const) {
      const t = (key: keyof typeof en) => locale[key]
      const toast = AcpOutcomeToast({ feedback, t } as never) as { props: { text: string } }
      expect(toast.props.text).toContain(action)
    }
  })

  it('bounds a long source title but keeps the exact identifier when recovering a child', () => {
    const feedback = new AcpUiFeedback()
    const t = (key: keyof typeof en, params?: { session: string }) =>
      key === 'toastSessionOutcome' ? params!.session : en[key]
    const label = () => (AcpOutcomeToast({ feedback, t } as never) as { props: { text: string } }).props.text
    const id = 'session-11111111-1111-4111-8111-111111111111'
    feedback.report('fork-history-unsupported', { id, title: '测试'.repeat(80) })
    expect(label()).toBe('测试'.repeat(18) + '…')
    feedback.report('fork-failed', { id, title: null })
    expect(label()).toBe(id)
  })

  it('reports the current Agent capability without creating an empty child or a recovery intent', async () => {
    const h = fixture()
    h.unsupported.mockResolvedValue({ ok: true, value: true })
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.failed).toHaveBeenCalledExactlyOnceWith('source', undefined, 'fork-unsupported')
    expect(h.fork).not.toHaveBeenCalled()
    expect(h.records.size).toBe(0)
  })

  it('resumes a journaled operation even when the current Agent cannot fork', async () => {
    const h = fixture()
    const prepare = vi.fn(async () => ({ ok: true as const, value: 'registered' as const }))
    const coordinator = new AcpNativeForkCoordinator({ ...h, prepare })
    h.unsupported.mockResolvedValue({ ok: true, value: true })
    const journal = h.journal('11111111-1111-4111-8111-111111111111', 'source', 8)
    journal.replace(undefined, { phase: 'creating' })
    await coordinator.fork(SessionId('source'), 8)
    expect(coordinator.getSnapshot()?.kind).toBe('unknown')
    journal.replace({ phase: 'creating' }, { phase: 'created', child: 'child' })
    await coordinator.fork(SessionId('source'), 8)
    expect(h.unsupported).not.toHaveBeenCalled()
    expect(prepare).toHaveBeenCalledWith('source', 8, expect.any(String), expect.any(String), 'child')
    expect(h.register).not.toHaveBeenCalled()
    expect(h.open).toHaveBeenCalledExactlyOnceWith('child')
    expect(h.fork).not.toHaveBeenCalled()
  })

  it('rechecks the journal and stops if required evidence is unavailable', async () => {
    const h = fixture()
    h.unsupported.mockImplementationOnce(async () => {
      h.journal('11111111-1111-4111-8111-111111111111', 'source', 8).replace(undefined, {
        phase: 'created',
        child: 'child',
      })
      return { ok: true, value: true }
    })
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).not.toHaveBeenCalled()
    expect(h.open).toHaveBeenCalledExactlyOnceWith('child')
    h.unsupported.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('remote-access/denied', 'read', {
        action: 'dshAcp/nativeForkUnsupported',
        reason: 'forbidden',
      }),
    } as never)
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).not.toHaveBeenCalled()
    h.unsupported.mockRejectedValueOnce(new Error('advisory read disconnected'))
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).not.toHaveBeenCalled()
  })

  it.each(['scope', 'unsupported', 'cleanup'] as const)(
    'stops rebuilding a bound child when ownership changes or storage fails during %s',
    async (stage) => {
      const h = fixture()
      const a = '11111111-1111-4111-8111-111111111111'
      const b = '22222222-2222-4222-8222-222222222222'
      const journal = h.journal(a, 'source', 8)
      const opened = { phase: 'opened', child: 'child' } as const
      journal.replace(undefined, opened)
      const prepare = vi.fn(async () => ({ ok: true as const, value: 'bound' as const }))
      const coordinator = new AcpNativeForkCoordinator({ ...h, prepare })
      h.scope
        .mockResolvedValueOnce({ ok: true, value: a })
        .mockImplementationOnce(async () => {
          if (stage === 'scope') journal.replace(undefined, { phase: 'created', child: 'replacement' })
          return { ok: true, value: a }
        })
        .mockResolvedValue({ ok: true, value: b })
      if (stage === 'cleanup')
        h.storage.removeItem.mockImplementationOnce(() => {
          throw new Error('unavailable')
        })
      h.unsupported.mockImplementationOnce(async () => {
        journal.replace(undefined, { phase: 'creating', attempt: b })
        return {
          ok: false,
          error: new RemoteError('dsh-acp/native-fork-scope-unavailable', 'changed', { sessionId: 'source' }),
        } as never
      })
      await coordinator.fork(SessionId('source'), 8)
      expect(h.scope).toHaveBeenCalledTimes(stage === 'cleanup' ? 1 : 2)
      expect(prepare).toHaveBeenCalledOnce()
      expect(h.unsupported).toHaveBeenCalledTimes(stage === 'unsupported' ? 1 : 0)
      expect(h.fork).not.toHaveBeenCalled()
      expect(h.register).not.toHaveBeenCalled()
      expect(h.open).not.toHaveBeenCalled()
      expect(h.journal(b, 'source', 8).read()).toBeUndefined()
      if (stage === 'cleanup') {
        expect(h.failed).toHaveBeenCalledExactlyOnceWith('source', 'child', 'storage')
        expect(journal.read()).toEqual(opened)
      } else {
        expect(h.failed).not.toHaveBeenCalled()
        expect(journal.read()).toEqual(
          stage === 'scope' ? { phase: 'created', child: 'replacement' } : { phase: 'creating', attempt: b },
        )
      }
    },
  )

  it('reports completed navigation separately from cleanup failure and retries only cleanup', async () => {
    const h = fixture()
    h.storage.removeItem.mockImplementationOnce(() => {
      throw new Error('storage unavailable')
    })
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.open).toHaveBeenCalledExactlyOnceWith('child')
    expect(h.failed).not.toHaveBeenCalled()
    const state = h.coordinator.getSnapshot()!
    expect(state).toMatchObject({ kind: 'cleanup', child: 'child' })
    const modal = AcpNativeForkRecovery({ coordinator: h.coordinator, t: (key: string) => key } as never) as {
      props: { title: string }
    }
    expect(modal.props.title).toBe('nativeForkCleanupTitle')
    h.coordinator.retryCleanup(state)
    expect(h.coordinator.getSnapshot()).toBeNull()
    expect(h.records.size).toBe(0)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.register).toHaveBeenCalledOnce()
    expect(h.open).toHaveBeenCalledOnce()
  })

  it.each([
    { phase: 'created', child: 'replacement' },
    { phase: 'opened', child: 'child' },
    { phase: 'workspace-attach', child: 'child' },
    { phase: 'creating' },
  ])('leaves a replacement $phase record intact when retrying an old cleanup', async (replacement) => {
    const h = fixture()
    h.storage.removeItem.mockImplementationOnce(() => {
      throw new Error('storage unavailable')
    })
    await h.coordinator.fork(SessionId('source'), 8)
    const state = h.coordinator.getSnapshot()!
    const key = [...h.records.keys()][0]!
    h.records.set(key, JSON.stringify(replacement))
    h.coordinator.retryCleanup(state)
    expect(h.records.get(key)).toBe(JSON.stringify(replacement))
    expect(h.storage.removeItem).toHaveBeenCalledOnce()
    expect(h.coordinator.getSnapshot()).toBeNull()
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.open).toHaveBeenCalledOnce()
  })

  it('does not open or clear a superseded child when its registration finishes late', async () => {
    const h = fixture()
    const replacement = JSON.stringify({ phase: 'created', child: 'replacement' })
    h.register.mockImplementationOnce(async () => {
      h.records.set([...h.records.keys()][0]!, replacement)
      return { ok: true, value: undefined }
    })
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.open).not.toHaveBeenCalled()
    expect([...h.records.values()]).toEqual([replacement])
    await h.createCoordinator().fork(SessionId('source'), 8)
    expect(h.open).toHaveBeenCalledExactlyOnceWith('replacement')
    expect(h.fork).toHaveBeenCalledOnce()
  })

  it.each(['refusal', 'success'] as const)(
    'ignores a late %s after another owner starts a new attempt',
    async (result) => {
      const h = fixture()
      const start = Promise.withResolvers<void>()
      const finish = Promise.withResolvers<void>()
      h.fork.mockImplementationOnce(async (_source, onCreated) => {
        start.resolve()
        await finish.promise
        if (result === 'refusal')
          throw new SessionForkError(
            new RemoteError('session/migration-required', 'migration required', {} as never),
            SessionId('source'),
          )
        onCreated?.(h.child)
        return h.child
      })
      const source = SessionId('source')
      const original = h.coordinator.fork(source, 8)
      await start.promise
      const next = h.createCoordinator()
      await next.fork(source, 8)
      next.abandon(next.getSnapshot()!)
      h.fork.mockRejectedValueOnce(new Error('response lost'))
      await next.restart(next.getSnapshot()!)
      expect(next.getSnapshot()?.kind).toBe('unknown')
      const pending = [...h.records.entries()]
      finish.resolve()
      await original
      expect([...h.records.entries()]).toEqual(pending)
      expect(h.open).not.toHaveBeenCalled()
      await h.createCoordinator().fork(source, 8)
      expect(h.fork).toHaveBeenCalledTimes(2)
    },
  )

  it('keeps a newer unknown attempt when an old abandonment dialog is accepted', async () => {
    const h = fixture()
    const source = SessionId('source')
    h.fork.mockRejectedValue(new Error('response lost'))
    await h.coordinator.fork(source, 8)
    const first = h.coordinator.getSnapshot()!
    const next = h.createCoordinator()
    await next.fork(source, 8)
    next.abandon(next.getSnapshot()!)
    await next.restart(next.getSnapshot()!)
    const pending = [...h.records.entries()]
    h.coordinator.abandon(first)
    expect([...h.records.entries()]).toEqual(pending)
    expect(h.coordinator.getSnapshot()).toBeNull()
    await h.coordinator.fork(source, 8)
    expect(h.coordinator.getSnapshot()?.kind).toBe('unknown')
    expect(h.fork).toHaveBeenCalledTimes(2)
  })

  it('accepts a pre-upgrade unknown journal only after explicit abandonment and restart', async () => {
    const h = fixture()
    const source = SessionId('source')
    const key = 'dsh.acp.native-fork.v1:' + JSON.stringify([(await h.scope()).value, source, 8])
    h.records.set(key, JSON.stringify({ phase: 'creating' }))
    await h.coordinator.fork(source, 8)
    h.coordinator.abandon(h.coordinator.getSnapshot()!)
    expect(h.fork).not.toHaveBeenCalled()
    await h.coordinator.restart(h.coordinator.getSnapshot()!)
    expect(h.open).toHaveBeenCalledExactlyOnceWith('child')
    expect(h.records.has(key)).toBe(false)
    expect(h.records.size).toBe(1)
  })

  it('archives an unknown attempt without dispatch, then requires a separate confirmation after reload', async () => {
    const h = fixture()
    h.fork.mockRejectedValueOnce(new Error('response lost'))
    await h.coordinator.fork(SessionId('source'), 8)
    const unknown = h.coordinator.getSnapshot()!
    expect(unknown.kind).toBe('unknown')
    await h.coordinator.restart(unknown)
    h.coordinator.abandon(unknown)
    expect(h.coordinator.getSnapshot()?.kind).toBe('abandoned')
    expect(h.fork).toHaveBeenCalledOnce()
    expect([...h.records.keys()].filter((key) => key.includes(':abandoned:'))).toHaveLength(1)
    const remounted = h.createCoordinator()
    await remounted.fork(SessionId('source'), 8)
    expect(remounted.getSnapshot()?.kind).toBe('abandoned')
    expect(h.fork).toHaveBeenCalledOnce()
    const abandoned = remounted.getSnapshot()!
    await remounted.restart(abandoned)
    await remounted.restart(abandoned)
    expect(h.fork).toHaveBeenCalledTimes(2)
    expect(h.open).toHaveBeenCalledExactlyOnceWith('child')
    expect([...h.records.keys()].filter((key) => key.includes(':abandoned:'))).toHaveLength(1)
  })

  it('keeps unknown creation blocked when the abandonment archive cannot be written', async () => {
    const h = fixture()
    h.fork.mockRejectedValueOnce(new Error('response lost'))
    await h.coordinator.fork(SessionId('source'), 8)
    h.storage.setItem.mockImplementationOnce(() => {
      throw new Error('quota')
    })
    h.coordinator.abandon(h.coordinator.getSnapshot()!)
    expect(h.coordinator.getSnapshot()).toMatchObject({ kind: 'unknown', storageFailed: true })
    await h.coordinator.restart(h.coordinator.getSnapshot()!)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.journal('11111111-1111-4111-8111-111111111111', 'source', 8).read()).toMatchObject({ phase: 'creating' })
  })

  it('dismisses unknown-outcome recovery without clearing or starting another creation', async () => {
    const h = fixture()
    h.fork.mockRejectedValueOnce(new Error('response lost'))
    await h.coordinator.fork(SessionId('source'), 8)
    h.coordinator.dismissRecovery()
    expect(h.coordinator.getSnapshot()).toBeNull()
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.coordinator.getSnapshot()?.kind).toBe('unknown')
    expect(h.fork).toHaveBeenCalledOnce()
  })
  it('delegates placement at the requested cut to Workspace and opens only after registration', async () => {
    const h = fixture()
    h.register.mockImplementation(async () => {
      expect(h.open).not.toHaveBeenCalled()
      return { ok: true, value: undefined }
    })
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledExactlyOnceWith('source', expect.any(Function), { atSeq: 8 })
    expect(h.register).toHaveBeenCalledWith('child', 'source', 8)
    expect(h.open).toHaveBeenCalledExactlyOnceWith('child')
    expect(h.failed).not.toHaveBeenCalled()
  })

  it('preserves a failed child and retries registration without another native fork', async () => {
    const h = fixture()
    h.register.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('gateway/internal', 'storage unavailable', {}),
    } as never)
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.open).not.toHaveBeenCalled()
    expect(h.failed).toHaveBeenCalledWith('source', 'child', undefined)
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.register).toHaveBeenCalledTimes(2)
    expect(h.open).toHaveBeenCalledExactlyOnceWith('child')
  })

  it('preserves a child from native workspace attachment failure before onCreated and blocks repeated creation', async () => {
    const h = fixture()
    h.fork.mockRejectedValueOnce(
      new SessionForkError(
        new RemoteError('session/workspace-attach-failed', 'workspace storage write failed', {
          sessionId: h.child,
          workspaceId: 'workspace',
        }),
        SessionId('source'),
      ),
    )
    await h.coordinator.fork(SessionId('source'), 8)
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.register).not.toHaveBeenCalled()
    expect(h.open).not.toHaveBeenCalled()
    expect(h.failed).toHaveBeenCalledTimes(2)
    expect(h.failed).toHaveBeenLastCalledWith('source', 'child', 'workspace-attach')
  })

  it('does not accept structured fork failure evidence for another source', async () => {
    const h = fixture()
    h.fork.mockRejectedValueOnce(
      new SessionForkError(
        new RemoteError('session/workspace-attach-failed', 'unrelated fork', {
          sessionId: SessionId('unrelated-child'),
          workspaceId: 'workspace',
        }),
        SessionId('other-source'),
      ),
    )
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.failed).not.toHaveBeenCalled()
    expect(h.coordinator.getSnapshot()?.kind).toBe('unknown')
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.open).not.toHaveBeenCalled()
  })

  it('retains a child before workspace placement or title failure and stops navigation on disposal', async () => {
    const h = fixture()
    const journal = h.journal('11111111-1111-4111-8111-111111111111', 'source', 8)
    let atPlacement: ReturnType<typeof journal.read>
    h.fork.mockImplementationOnce(async (_source, onCreated) => {
      onCreated?.(h.child)
      atPlacement = journal.read()
      throw new Error('placement failed')
    })
    await h.coordinator.fork(SessionId('source'), 8)
    expect(atPlacement).toEqual({ phase: 'created', child: h.child })
    expect(h.register).not.toHaveBeenCalled()
    h.register.mockImplementation(async () => {
      void h.coordinator.dispose()
      return { ok: true, value: undefined }
    })
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.open).not.toHaveBeenCalled()
  })

  it('drains native creation during unload after Remote withdrawal, then restores the exact child in a new owner', async () => {
    const h = fixture()
    const ctx = new Context()
    let release!: () => void
    let admitted!: () => void
    const started = new Promise<void>((resolve) => {
      admitted = resolve
    })
    const gate = new Promise<void>((resolve) => {
      release = resolve
    })
    h.fork.mockImplementationOnce(async (_source, onCreated) => {
      admitted()
      await gate
      onCreated?.(h.child)
      return h.child
    })
    h.register.mockRejectedValue(new Error('Remote namespace has already been withdrawn'))
    const owner = ctx.plugin((scope) => {
      scope.effect(() => h.coordinator.dispose)
    })
    await owner
    const operation = h.coordinator.fork(SessionId('source'), 8)
    await started
    let disposed = false
    const disposal = owner.dispose().then(() => {
      disposed = true
    })
    await Promise.resolve()
    expect(disposed).toBe(false)
    release()
    await operation
    await disposal
    expect(h.register).not.toHaveBeenCalled()
    expect(h.open).not.toHaveBeenCalled()
    expect([...h.records.values()].map((raw) => JSON.parse(raw))).toEqual([{ phase: 'created', child: h.child }])
    h.register.mockResolvedValue({ ok: true, value: undefined })
    await h.createCoordinator().fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.register).toHaveBeenCalledExactlyOnceWith('child', 'source', 8)
    expect(h.open).toHaveBeenCalledExactlyOnceWith('child')
    expect(h.records.size).toBe(0)
    await ctx.fiber.dispose()
  })

  it('keeps an unconfirmed native result blocked across owner replacement', async () => {
    const h = fixture()
    h.fork.mockRejectedValueOnce(new Error('transport closed after dispatch'))
    await h.coordinator.fork(SessionId('source'), 8)
    await h.createCoordinator().fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.register).not.toHaveBeenCalled()
    expect(h.failed).not.toHaveBeenCalled()
    expect(h.coordinator.getSnapshot()?.kind).toBe('unknown')
  })

  it('permits a new attempt after a definitive pre-creation migration refusal', async () => {
    const h = fixture()
    h.fork.mockRejectedValueOnce(
      new SessionForkError(
        new RemoteError('session/migration-required', 'migration required', {} as never),
        SessionId('source'),
      ),
    )
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.records.size).toBe(0)
    await h.createCoordinator().fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledTimes(2)
    expect(h.open).toHaveBeenCalledExactlyOnceWith('child')
  })

  it('does not create without a confirmed Host scope', async () => {
    const h = fixture()
    h.scope.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('dsh-acp/native-fork-scope-unavailable', 'storage', { sessionId: 'source' }),
    } as never)
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).not.toHaveBeenCalled()
    expect(h.records.size).toBe(0)
    expect(h.failed).toHaveBeenLastCalledWith('source', undefined, 'unavailable')
  })

  it('keeps uncertainty when storage fails after Native has named a child', async () => {
    const h = fixture()
    h.storage.setItem.mockImplementation((key, raw) => {
      if (JSON.parse(raw).phase === 'created') throw new Error('quota after creation')
      h.records.set(key, raw)
    })
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.failed).toHaveBeenLastCalledWith('source', 'child', 'storage')
    const remounted = h.createCoordinator()
    await remounted.fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.failed).toHaveBeenCalledOnce()
    expect(remounted.getSnapshot()?.kind).toBe('unknown')
  })

  it('does not adopt a recorded child from another Host scope with the same source and cut', async () => {
    const h = fixture()
    h.open.mockImplementationOnce(() => {
      throw new Error('navigation failed')
    })
    await h.coordinator.fork(SessionId('source'), 8)
    h.scope.mockResolvedValue({ ok: true, value: '22222222-2222-4222-8222-222222222222' })
    h.fork.mockImplementationOnce(async (_source, onCreated) => {
      const other = SessionId('other-host-child')
      onCreated?.(other)
      return other
    })
    await h.createCoordinator().fork(SessionId('source'), 8)
    expect(h.register).toHaveBeenLastCalledWith('other-host-child', 'source', 8)
    expect(h.fork).toHaveBeenCalledTimes(2)
  })

  it('retains a verified child when opening throws and retries it without creating again', async () => {
    const h = fixture()
    h.open.mockImplementationOnce(() => {
      throw new Error('navigation failed')
    })
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.failed).toHaveBeenLastCalledWith('source', 'child', undefined)
    await h.createCoordinator().fork(SessionId('source'), 8)
    expect(h.fork).toHaveBeenCalledOnce()
    expect(h.register).toHaveBeenCalledTimes(2)
    expect(h.open).toHaveBeenLastCalledWith('child')
  })

  it.each(['corrupt', 'unwritable', 'discarded'])('does not dispatch a fork with a %s journal', async (mode) => {
    const h = fixture()
    if (mode === 'corrupt') h.storage.getItem.mockReturnValue('{')
    if (mode === 'unwritable')
      h.storage.setItem.mockImplementation(() => {
        throw new Error('quota')
      })
    if (mode === 'discarded') h.storage.setItem.mockImplementation(() => {})
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.fork).not.toHaveBeenCalled()
    expect(h.failed).toHaveBeenLastCalledWith('source', undefined, 'storage')
  })

  it('keeps typed provenance refusals separate from retryable Remote failures', async () => {
    const h = fixture()
    h.register.mockResolvedValueOnce({
      ok: false,
      error: new RemoteError('dsh-acp/native-fork-rejected', 'child changed', {
        sessionId: 'child',
        sourceSessionId: 'source',
        atSeq: 8,
        reason: 'child-changed',
      }),
    } as never)
    await h.coordinator.fork(SessionId('source'), 8)
    expect(h.failed).toHaveBeenLastCalledWith('source', 'child', 'child-changed')
    expect(h.open).not.toHaveBeenCalled()
    expect(h.records.size).toBe(1)
  })
})
