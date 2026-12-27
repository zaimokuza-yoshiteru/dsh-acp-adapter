import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { ACCOUNT_AUTO_REFRESH_MS as period, type AcpAccountUsageView } from '../../../src/contract/account-usage.ts'
import {
  accountRevision,
  accountTarget,
  watchAccount,
  type AccountResult,
  type AccountTarget,
} from '../../../src/client/ui/account-query.ts'

const standard = (id: string) => accountTarget(id, { name: id, command: 'devin', args: ['acp'], env: {} })

const empty: AcpAccountUsageView = {
  provider: 'devin',
  status: 'available',
  checkedAt: null,
  plan: null,
  credits: null,
  windows: [],
}
const usage = (remainingPercent: number, resetsAt: number | null = null): AcpAccountUsageView => ({
  ...empty,
  status: 'ready',
  checkedAt: Date.now(),
  plan: 'Pro',
  windows: [{ key: 'primary', minutes: 1440, remainingPercent, resetsAt }],
})
const advance = (ms = 0) => vi.advanceTimersByTimeAsync(ms)
const dispose: (() => void)[] = []
beforeEach(() => {
  vi.useFakeTimers({ now: new Date('2026-12-13T12:00:00Z') })
})
afterEach(() => {
  for (const close of dispose.splice(0)) close()
  vi.useRealTimers()
})

function fixture(initial: AcpAccountUsageView = empty, mode: Parameters<typeof watchAccount>[3] = 'mount') {
  let cache = initial
  const calls: string[] = []
  let load: () => Promise<AcpAccountUsageView> = async () => usage(66)
  const read = async (_target: AccountTarget, refresh: boolean, peek?: boolean, automatic?: boolean) => {
    calls.push(peek ? 'peek' : automatic ? 'auto' : refresh ? 'manual' : 'other')
    if (peek) return cache
    cache = await load()
    return cache
  }
  const events: AccountResult[] = []
  const refreshState = {}
  const watch = (next: Parameters<typeof watchAccount>[3]) => {
    const watcher = watchAccount(standard('profile'), 'devin', read, next, (state) => events.push(state), refreshState)
    dispose.push(watcher.dispose)
    return watcher
  }
  return {
    watcher: watch(mode),
    watch,
    events,
    calls,
    read,
    reads: () => calls.filter((x) => x !== 'peek'),
    last: () => events.at(-1),
    load: (fn: typeof load) => {
      load = fn
    },
    replace: (value: AcpAccountUsageView) => {
      cache = value
    },
  }
}

it('starts only when visible, respects the last check time, pauses and catches up once', async () => {
  const f = fixture()
  await advance(period)
  expect(f.calls).toEqual([])
  f.watcher.visible(true)
  await advance()
  expect(f.calls).toEqual(['peek', 'auto'])
  expect(f.last()?.view?.windows[0]?.remainingPercent).toBe(66)
  await advance(period - 1000)
  f.watcher.focus()
  await advance()
  expect(f.reads()).toEqual(['auto'])
  f.watcher.visible(false)
  const hidden = f.calls.length
  await advance(period * 2)
  expect(f.calls).toHaveLength(hidden)
  expect(f.last()?.view).toBeUndefined()
  f.watcher.visible(true)
  await advance()
  expect(f.reads()).toEqual(['auto', 'auto'])
  await advance(period + 5)
  expect(f.reads()).toEqual(['auto', 'auto', 'auto'])
  f.watcher.dispose()
  expect(vi.getTimerCount()).toBe(0)
})

it('retains a verified zero during refresh and does not carry the expired period across its reset', async () => {
  const before = usage(0, Date.now() + period + 2000)
  const f = fixture(before)
  const pending = Promise.withResolvers<AcpAccountUsageView>()
  f.load(() => pending.promise)
  f.watcher.visible(true)
  await advance(period + 30)
  expect(f.last()).toEqual({ phase: 'reading', view: before })
  await advance(2000)
  expect(f.last()?.view).toBeUndefined()
  expect(f.reads()).toEqual(['auto'])
  pending.resolve(usage(98))
  await advance()
  expect(f.last()?.view?.windows[0]?.remainingPercent).toBe(98)
})

it('refreshes at an early reset, retaining no invalid number while waiting', async () => {
  const f = fixture(usage(3, Date.now() + 12500))
  f.watcher.visible(true)
  await advance(12490)
  expect(f.reads()).toEqual([])
  await advance(20)
  expect(f.reads()).toEqual(['auto'])
  expect(f.last()?.view?.windows[0]?.remainingPercent).toBe(66)
})

it('rejects late results after permissions or the selection change and never broadcasts values', async () => {
  const f = fixture()
  const pending = Promise.withResolvers<AcpAccountUsageView>()
  f.load(() => pending.promise)
  f.watcher.visible(true)
  await advance()
  f.watcher.dispose()
  pending.resolve(usage(22))
  await advance()
  expect(f.events.every((event) => !event.view)).toBe(true)
  expect(vi.getTimerCount()).toBe(0)
})

it('does not perform another live read on close, or fetch from the settings view on a timer', async () => {
  const closed = fixture(empty, 'close')
  closed.watcher.visible(true)
  await advance()
  expect(closed.calls).toEqual(['peek'])
  expect(closed.last()).toEqual({ phase: 'idle' })
  closed.watcher.dispose()
  const details = fixture(empty, 'details')
  await advance(period + 100)
  expect(details.reads()).toEqual(['manual'])
})

it('keeps valid manual details that have never been eligible for an automatic preview', async () => {
  const partial: AcpAccountUsageView = {
    ...empty,
    checkedAt: Date.now(),
    status: 'partial',
    reason: 'quota-failed',
    plan: 'Pro',
  }
  const f = fixture(empty, 'open')
  f.load(async () => partial)
  f.watcher.visible(true)
  await advance()
  f.replace(empty)
  await advance(period + 1)
  expect(f.calls).toEqual(['peek', 'manual'])
  expect(f.last()).toEqual({ phase: 'done', view: partial })
})

it.each(['open', 'details'] as const)('clears a partial %s result without claiming it timed out', async (mode) => {
  const f = fixture(empty, mode)
  f.load(async () => ({ ...empty, checkedAt: Date.now(), status: 'partial', reason: 'quota-failed', plan: 'Pro' }))
  f.watcher.visible(true)
  await advance()
  expect(f.last()?.view?.plan).toBe('Pro')
  f.replace(empty)
  f.watcher.focus()
  await advance()
  expect(f.last()).toEqual({ phase: 'unverified' })
  f.watcher.visible(false)
  f.watcher.visible(true)
  await advance()
  expect(f.last()).toEqual({ phase: 'unverified' })
  expect(f.reads()).toEqual(['manual'])
  f.replace(usage(0))
  f.watcher.focus()
  await advance()
  expect(f.last()?.view?.windows[0]?.remainingPercent).toBe(0)
})

it('reserves the expiry notice for an elapsed window and clears a lost provider', async () => {
  const f = fixture(empty, 'details')
  f.load(async () => usage(0, Date.now() + 500))
  await advance(501)
  expect(f.last()).toEqual({ phase: 'expired' })
  f.replace(empty)
  f.watcher.focus()
  await advance()
  expect(f.last()).toEqual({ phase: 'expired' })
  f.replace({ ...usage(100), provider: 'codex' })
  f.watcher.focus()
  await advance()
  expect(f.last()).toEqual({ phase: 'failed' })
  expect(f.reads()).toEqual(['manual'])
})

it.each(['codex', 'devin'] as const)('keeps %s manual data in its own open panel only', async (provider) => {
  const manual = { ...usage(0, Date.now() + period + 1000), provider, manualCheckId: 'first' }
  let preview: AcpAccountUsageView = { ...empty, provider, manualCheckId: manual.manualCheckId }
  const read = vi.fn(async (_target: AccountTarget, refresh: boolean, _peek?: boolean, _automatic?: boolean) =>
    refresh
      ? { ...manual, checkedAt: Date.now(), windows: [{ ...manual.windows[0]!, resetsAt: Date.now() + period + 1000 }] }
      : preview,
  )
  const events: AccountResult[] = []
  const watch = (mode: Parameters<typeof watchAccount>[3]) => {
    const watcher = watchAccount(standard('work'), provider, read, mode, (state) => events.push(state))
    dispose.push(watcher.dispose)
    watcher.visible(true)
    return watcher
  }
  const open = watch('open')
  await advance()
  expect(events.at(-1)?.view).toEqual(manual)
  open.focus()
  await advance(30_001)
  open.visible(false)
  open.visible(true)
  await advance(period - 30_001)
  expect(events.at(-1)?.view).toEqual(manual)
  expect(read.mock.calls.filter(([, refresh]) => refresh)).toHaveLength(1)
  expect(read.mock.calls.some((call) => call[3])).toBe(false)
  await advance(1000)
  expect(events.at(-1)).toEqual({ phase: 'expired' })
  open.dispose()

  const reopened = watch('details')
  await advance()
  await advance(30_000)
  expect(events.at(-1)?.view?.windows[0]?.remainingPercent).toBe(0)
  preview = { ...preview, manualCheckId: 'second' }
  reopened.focus()
  await advance()
  expect(events.at(-1)).toEqual({ phase: 'unverified' })
  reopened.dispose()
  watch('close')
  await advance()
  expect(events.at(-1)).toEqual({ phase: 'idle' })
})

it('drops a manual result if its metadata check loses access', async () => {
  const read = vi.fn(async (_target: AccountTarget, refresh: boolean): Promise<AcpAccountUsageView> =>
    refresh ? { ...usage(88), manualCheckId: 'once' } : empty,
  )
  const states: AccountResult[] = []
  const watch = watchAccount(standard('work'), 'devin', read, 'details', (s) => states.push(s))
  dispose.push(watch.dispose)
  await advance()
  expect(states.at(-1)?.view?.plan).toBe('Pro')
  read.mockRejectedValueOnce(new Error('revoked'))
  watch.focus()
  await advance()
  expect(states.at(-1)).toEqual({ phase: 'failed' })
  expect(read.mock.calls.filter(([, refresh]) => refresh)).toHaveLength(1)
})

it('does not spin or poll billing when usage is unavailable', async () => {
  const f = fixture()
  f.load(async () => empty)
  f.watcher.visible(true)
  await advance(period - 1)
  f.watcher.focus()
  await advance()
  expect(f.reads()).toEqual(['auto'])
  expect(f.last()?.view?.windows).toEqual([])
  await advance(20)
  expect(f.reads()).toEqual(['auto', 'auto'])
})

it('does not repeat a failed manual refresh on focus when the Host still has the same old preview', async () => {
  const previous = { ...usage(42), checkedAt: Date.now() - period - 1000 }
  const f = fixture(previous, 'open')
  f.load(async () => {
    throw new Error('transport')
  })
  f.watcher.visible(true)
  await advance()
  expect(f.last()).toEqual({ phase: 'failed' })
  f.watcher.focus()
  await advance(100)
  expect(f.reads()).toEqual(['manual'])
  expect(f.last()).toEqual({ phase: 'failed' })
  f.replace(usage(23))
  f.watcher.focus()
  await advance()
  expect(f.last()?.view?.windows[0]?.remainingPercent).toBe(23)
  expect(f.reads()).toEqual(['manual'])
})

it.each([false, true])(
  'retries a failed refresh once after the cooldown while still open (reset=%s)',
  async (reset) => {
    const f = fixture(usage(42, reset ? Date.now() + 2000 : null), 'open')
    f.load(async () => {
      throw new Error('transport')
    })
    f.watcher.visible(true)
    await advance(1000)
    f.watcher.focus()
    f.load(async () => usage(0))
    await advance(period - 1001)
    expect(f.reads()).toEqual(['manual'])
    expect(f.last()).toEqual({ phase: 'failed' })
    await advance(1)
    expect(f.reads()).toEqual(['manual', 'auto'])
    expect(f.last()).toEqual({ phase: 'done', view: usage(0) })
  },
)

it.each(['reopen', 'new preview', 'automatic retry'])(
  'keeps a failed refresh visible after closing until recovery by %s',
  async (recovery) => {
    const previous = { ...usage(42), checkedAt: Date.now() - 1000 }
    const f = fixture(previous, 'open')
    f.load(async () => {
      throw new Error('transport')
    })
    f.watcher.visible(true)
    await advance(10_000)
    expect(f.last()).toEqual({ phase: 'failed' })
    f.watcher.dispose()
    const closed = f.watch('close')
    closed.visible(true)
    await advance()
    closed.focus()
    await advance()
    expect(f.last()).toEqual({ phase: 'failed' })
    expect(f.reads()).toEqual(['manual'])
    f.load(async () => usage(0))
    if (recovery === 'reopen') {
      closed.dispose()
      f.watch('open').visible(true)
    } else if (recovery === 'new preview') {
      f.replace(usage(0))
      closed.focus()
    } else {
      await advance(period - 10_001)
      expect(f.reads()).toEqual(['manual'])
      await advance(1)
    }
    await advance()
    expect(f.last()).toMatchObject({ phase: 'done', view: { windows: [{ remainingPercent: 0 }] } })
    expect(f.reads()).toEqual(
      recovery === 'reopen' ? ['manual', 'manual'] : recovery === 'new preview' ? ['manual'] : ['manual', 'auto'],
    )
  },
)

it.each([false, true])(
  'settles a refresh after close without overwriting a newer check (reopen: %s)',
  async (reopen) => {
    const previous = usage(42)
    const f = fixture(previous, 'open')
    const first = Promise.withResolvers<AcpAccountUsageView>()
    f.load(() => first.promise)
    f.watcher.visible(true)
    await advance()
    f.watcher.dispose()
    const closed = f.watch('close')
    closed.visible(true)
    await advance()
    expect(f.last()).toEqual({ phase: 'reading', view: previous })
    if (reopen) {
      closed.dispose()
      f.load(async () => usage(0))
      f.watch('open').visible(true)
      await advance()
    }
    first.reject(new Error('transport'))
    await advance()
    expect(f.last()).toEqual(reopen ? { phase: 'done', view: usage(0) } : { phase: 'failed' })
    expect(f.reads()).toEqual(reopen ? ['manual', 'manual'] : ['manual'])
  },
)

it('does not turn closing a manual check with an overdue preview into another live read', async () => {
  const previous = { ...usage(42), checkedAt: Date.now() - period - 1000 }
  const f = fixture(previous, 'close')
  f.watcher.visible(true)
  await advance()
  f.watcher.focus()
  await advance(30_001)
  expect(f.reads()).toEqual([])
  expect(f.last()?.view).toEqual(previous)
  f.replace(usage(83))
  f.watcher.focus()
  await advance()
  expect(f.last()?.view?.windows[0]?.remainingPercent).toBe(83)
  await advance(period)
  expect(f.reads()).toEqual(['auto'])
})
it.each(['unchanged', 'unavailable'])(
  'bounds repeated lookups across composers when the automatic reply is %s',
  async (result) => {
    const prior = { ...usage(43), checkedAt: Date.now() - period - 1000 }
    let requests = 0
    const read = async (_target: AccountTarget, _refresh: boolean, peek?: boolean) => {
      if (peek) return prior
      requests++
      return result === 'unchanged' ? prior : empty
    }
    for (let i = 0; i < 2; i++) {
      const watcher = watchAccount(standard('shared'), 'devin', read, 'mount', () => {})
      dispose.push(watcher.dispose)
      watcher.visible(true)
      await advance(25)
    }
    expect(requests).toBe(2)
    await advance(60_000)
    expect(requests).toBe(2)
  },
)

it('does not substitute a new launcher or credentials for the click that started a preview', async () => {
  const config = { name: 'Codex', command: 'codex-acp', args: [], env: { CODEX_HOME: '/a' } }
  const target = accountTarget('codex', config)
  const snapshot = { status: 'ready' as const, revision: 1, writable: true, value: { agents: { codex: config } } }
  const preview = Promise.withResolvers<AcpAccountUsageView>()
  const sent: number[] = []
  const read = async (selected: AccountTarget) => {
    sent.push(accountRevision(selected, snapshot))
    return preview.promise
  }
  const events: AccountResult[] = []
  const watcher = watchAccount(target, 'codex', read, 'open', (state) => events.push(state))
  dispose.push(watcher.dispose)
  snapshot.revision++
  snapshot.value.agents.codex = { ...config, command: 'team-agent' }
  preview.resolve({ ...empty, provider: 'codex' })
  await advance()
  expect(sent).toEqual([1])
  expect(events.at(-1)).toEqual({ phase: 'failed' })
  snapshot.value.agents.codex = { ...config, env: { CODEX_HOME: '/b' } }
  expect(() => accountRevision(target, snapshot)).toThrow()
  snapshot.value.agents.codex = config
  expect(accountRevision(target, snapshot)).toBe(2)
  expect(() => accountRevision(target, { ...snapshot, writable: false })).toThrow()
})

it.each(['codex', 'claude', 'devin', 'antigravity'] as const)('queries a bound %s launcher on open', async (id) => {
  const target = accountTarget(id, {
    name: id,
    command: '/private/team',
    runtime: id,
    args: id === 'devin' || id === 'antigravity' ? ['acp'] : [],
    env: {},
  })
  const read = vi.fn(async () => ({ ...usage(80), provider: id }))
  for (const mode of ['open', 'details'] as const) {
    const events: AccountResult[] = []
    const watcher = watchAccount(target, id, read, mode, (state) => events.push(state))
    dispose.push(watcher.dispose)
    await advance()
    expect(read).toHaveBeenCalledWith(target, true)
    expect(events.at(-1)?.view?.plan).toBe('Pro')
    watcher.dispose()
    read.mockClear()
  }
})

it('prevents a late custom read from overwriting the newer panel or repopulating the old one', async () => {
  const target = accountTarget('work', { name: 'Work', runtime: 'codex', command: 'team', args: [], env: {} })
  const late = Promise.withResolvers<AcpAccountUsageView>()
  const read = vi
    .fn(async (): Promise<AcpAccountUsageView> => ({ ...usage(10), provider: 'codex' }))
    .mockReturnValueOnce(late.promise)
  const first: AccountResult[] = []
  const second: AccountResult[] = []
  dispose.push(watchAccount(target, 'codex', read, 'open', (s) => first.push(s)).dispose)
  dispose.push(watchAccount(target, 'codex', read, 'details', (s) => second.push(s)).dispose)
  late.resolve({ ...usage(99), provider: 'codex' })
  await advance()
  expect(first.at(-1)).toEqual({ phase: 'unverified' })
  expect(second.at(-1)?.view?.windows[0]?.remainingPercent).toBe(10)
})

it('isolates a late response from a replacement launcher with the same id', async () => {
  const target = accountTarget('work', { name: 'Work', runtime: 'codex', command: 'team', args: [], env: {} })
  const replacement = accountTarget('work', { name: 'Work', runtime: 'codex', command: 'other', args: [], env: {} })
  const late = Promise.withResolvers<AcpAccountUsageView>()
  const read = vi
    .fn(async (): Promise<AcpAccountUsageView> => ({ ...usage(10), provider: 'codex' }))
    .mockReturnValueOnce(late.promise)
  const second: AccountResult[] = []
  dispose.push(watchAccount(target, 'codex', read, 'open', vi.fn()).dispose)
  dispose.push(watchAccount(replacement, 'codex', read, 'details', (s) => second.push(s)).dispose)
  await advance()
  late.resolve({ ...usage(99), provider: 'codex' })
  await advance()
  expect(second.at(-1)?.view?.windows[0]?.remainingPercent).toBe(10)
  expect(read).toHaveBeenCalledTimes(2)
})

it.each(['codex', 'devin', 'claude', 'antigravity'] as const)(
  'clears an earlier %s panel when the same launcher is refreshed',
  async (runtime) => {
    const target = accountTarget('work', {
      name: 'Work',
      command: 'team-agent',
      runtime,
      args: runtime === 'devin' || runtime === 'antigravity' ? ['acp'] : [],
      env: {},
    })
    let value = 75
    const read = vi.fn(async () => ({ ...usage(value), provider: runtime }))
    const first: AccountResult[] = [],
      second: AccountResult[] = []
    dispose.push(watchAccount(target, runtime, read, 'open', (s) => first.push(s)).dispose)
    await advance()
    expect(first.at(-1)?.view?.windows[0]?.remainingPercent).toBe(75)
    value = 10
    dispose.push(watchAccount(target, runtime, read, 'details', (s) => second.push(s)).dispose)
    await advance()
    expect(first.at(-1)).toEqual({ phase: 'unverified' })
    expect(second.at(-1)?.view?.windows[0]?.remainingPercent).toBe(10)
  },
)

it('requires a new automatic permission after account settings change', async () => {
  const config = { name: 'Work', runtime: 'codex' as const, command: 'team-agent', args: [], env: {} }
  const active = accountTarget('work', { ...config, autoRefreshAccount: true })
  expect(active.manual).toBe(false)
  expect(() =>
    accountRevision(active, { status: 'ready', revision: 1, writable: true, value: { agents: { work: config } } }),
  ).toThrow()
})
it.each(['codex', 'claude', 'devin'] as const)('requires a query action for inferred %s on each open', async (id) => {
  const target = accountTarget(id, { name: id, command: '/private/team', args: id === 'devin' ? ['acp'] : [], env: {} })
  expect(target.prompt).toBe('team')
  const read = vi.fn(async () => ({ ...usage(80), provider: id }))
  for (const mode of ['open', 'details'] as const) {
    const events: AccountResult[] = []
    const watcher = watchAccount(target, id, read, mode, (state) => events.push(state))
    dispose.push(watcher.dispose)
    watcher.visible(true)
    watcher.focus()
    await advance(period * 2)
    expect(read).not.toHaveBeenCalled()
    watcher.refresh()
    watcher.refresh()
    await advance()
    expect(read).toHaveBeenCalledExactlyOnceWith(target, true)
    expect(events.at(-1)?.view?.plan).toBe('Pro')
    watcher.refresh()
    expect(events.at(-1)).toEqual({ phase: 'reading' })
    await advance()
    watcher.dispose()
    read.mockClear()
  }
})
