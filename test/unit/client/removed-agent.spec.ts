import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import type { ComposerBlock, ComposerBlocks } from '@deepseek-ai/dsh-client-ui-conversation/client'
import type { ModelDirectoryState } from '@deepseek-ai/dsh-client-ui-model-selection/client'
import { SessionId } from '@deepseek-ai/dsh-session'
import { expect, it, vi } from 'vitest'
import {
  checkAgentBinding,
  RemovedAgentBlocks,
  removedAgentBinding,
  removedAgentReason,
  removedAgentStatus,
} from '../../../src/client/ui/RemovedAgentDock.ts'

const directory: ModelDirectoryState = {
  status: 'ready',
  current: { provider: 'acp-a', model: 'model-a' },
  routable: false,
  groups: [],
  failures: [],
  pending: null,
  error: null,
}
const retired = { providers: ['acp-b'], historicalProviders: ['acp-a'] }
const restored = { ...retired, providers: ['acp-a', 'acp-b'] }

it.each(['devin', 'codex', 'claude', 'opencode', 'antigravity', 'codebuddy', 'custom'])(
  'protects the original %s history even after another provider becomes the pending choice',
  (id) => {
    const provider = 'acp-' + id
    const routes = { providers: ['acp-b'], historicalProviders: [provider] }
    const pending = { ...directory, current: { provider: 'acp-b', model: 'next' }, routable: true }
    expect(removedAgentReason(provider, true, false, routes, pending)).toBe('history')
    expect(removedAgentReason(provider, false, false, routes, pending)).toBe('verify')
    expect(removedAgentReason(provider, true, false, { ...routes, providers: [provider] }, directory)).toBeUndefined()
    expect(removedAgentReason('acp-b', true, false, routes, pending)).toBeUndefined()
  },
)

it('requires a new choice only for an absent blank-session route, including an unused default', () => {
  const blank = (changes: Partial<ModelDirectoryState>) =>
    removedAgentReason(undefined, false, true, retired, { ...directory, ...changes })
  expect(blank({})).toBe('selection')
  expect(blank({ current: { provider: 'acp-unbound', model: 'one' } })).toBe('selection')
  expect(blank({ current: { provider: 'acp-b', model: 'legacy' } })).toBeUndefined()
  expect(blank({ current: { provider: 'native', model: 'one' } })).toBeUndefined()
  expect(blank({ groups: [{ id: 'acp-a', name: 'Foreign provider', models: [] }] })).toBeUndefined()
  expect(blank({ failures: [{ id: 'acp-a', name: 'Foreign provider', message: 'offline' }] })).toBeUndefined()
  expect(blank({ current: null, status: 'loading', routable: null })).toBeUndefined()
  expect(blank({ status: 'loading', routable: null })).toBe('checking')
  expect(removedAgentReason(undefined, false, true, restored, directory)).toBeUndefined()
  expect(removedAgentReason('native', false, false, retired, directory)).toBeUndefined()
  expect(removedAgentReason(undefined, false, false, retired, directory)).toBeUndefined()
})

it('checks reinstalled providers against this session only, including after a reload', () => {
  const provider = 'acp-a'
  const reused = { ...restored, reinstalledProviders: [provider] }
  const current = { state: 'established', provider, acpBinding: true } as const
  const prior = { ...current, replacedAgent: true } as const
  expect(removedAgentReason(provider, true, false, reused, directory)).toBe('verify')
  expect(removedAgentReason(provider, false, false, reused, directory)).toBe('verify')
  expect(removedAgentReason(undefined, false, true, reused, directory)).toBeUndefined()
  expect(removedAgentBinding(provider, retired, current)).toBe(true)
  expect(removedAgentBinding(provider, reused, current)).toBe(false)
  expect(removedAgentBinding(provider, reused, prior)).toBe(true)
  expect(removedAgentBinding(provider, reused, { ...prior, provider: 'acp-b' })).toBe(false)
  expect(removedAgentBinding(provider, reused, { state: 'established', provider })).toBe(false)
  expect(removedAgentBinding(provider, reused, { state: 'blank' })).toBe(false)
})

it('separates an unavailable catalog, a failed binding read and missing access from a blank picker', () => {
  expect(removedAgentStatus('history', 'loading', true, true)).toBe('checking')
  expect(removedAgentStatus('history', 'failed', true, true)).toBe('failed')
  expect(removedAgentStatus('history', 'ready', true, true)).toBe('history')
  expect(removedAgentStatus('verify', 'ready', true, true)).toBe('checking')
  expect(removedAgentStatus('verify', 'ready', true, true, { bound: undefined })).toBe('failed')
  expect(removedAgentStatus('verify', 'ready', true, false)).toBe('denied')
  expect(removedAgentStatus('verify', 'ready', false, false)).toBeUndefined()
  expect(removedAgentStatus('verify', 'ready', true, true, { bound: false })).toBeUndefined()
  expect(removedAgentStatus('selection', 'failed', false, false)).toBe('selection')
  expect(removedAgentStatus(undefined, 'failed', false, false)).toBeUndefined()
})

it('retries transient session checks without mistaking a failed read for the current installation', async () => {
  vi.useFakeTimers()
  try {
    const old = { state: 'established', provider: 'acp-a', acpBinding: true, replacedAgent: true } as const
    const read = vi
      .fn()
      .mockRejectedValueOnce(new Error('offline'))
      .mockResolvedValueOnce(undefined)
      .mockResolvedValue(old)
    const finish = vi.fn()
    const stop = checkAgentBinding(read, finish)
    await vi.advanceTimersByTimeAsync(1_000)
    expect(read).toHaveBeenCalledTimes(2)
    expect(finish).not.toHaveBeenCalled()
    await vi.runAllTimersAsync()
    expect(read).toHaveBeenCalledTimes(3)
    expect(finish).toHaveBeenCalledExactlyOnceWith(old)
    stop()
  } finally {
    vi.useRealTimers()
  }
})

it('stops after four failed reads and lets the user start a new check', async () => {
  vi.useFakeTimers()
  try {
    const read = vi.fn().mockResolvedValue(undefined)
    const finish = vi.fn()
    const stop = checkAgentBinding(read, finish)
    await vi.runAllTimersAsync()
    expect(read).toHaveBeenCalledTimes(4)
    expect(finish).toHaveBeenCalledExactlyOnceWith(undefined)
    stop()
    const current = { state: 'established', provider: 'acp-a', acpBinding: true } as const
    read.mockResolvedValue(current)
    const cancel = checkAgentBinding(read, finish)
    await vi.runAllTimersAsync()
    expect(read).toHaveBeenCalledTimes(5)
    expect(finish).toHaveBeenLastCalledWith(current)
    cancel()
  } finally {
    vi.useRealTimers()
  }
})

it('cancels queued retries, ignores obsolete reads and exposes a stalled check for manual retry', async () => {
  vi.useFakeTimers()
  try {
    const read = vi.fn().mockResolvedValue(undefined)
    const finish = vi.fn()
    const stop = checkAgentBinding(read, finish)
    await vi.advanceTimersByTimeAsync(1)
    stop()
    await vi.runAllTimersAsync()
    expect(read).toHaveBeenCalledTimes(1)
    expect(finish).not.toHaveBeenCalled()
    const delayed = Promise.withResolvers<{ state: 'blank' }>()
    const cancel = checkAgentBinding(() => delayed.promise, finish)
    cancel()
    checkAgentBinding(() => delayed.promise, finish)
    await vi.advanceTimersByTimeAsync(8_000)
    expect(finish).toHaveBeenCalledOnce()
    expect(finish.mock.calls[0]?.[0]).toBeUndefined()
    delayed.resolve({ state: 'blank' })
    await vi.runAllTimersAsync()
    expect(finish).toHaveBeenCalledOnce()
  } finally {
    vi.useRealTimers()
  }
})

it('holds a shared block until the last view leaves, without claiming or clearing someone else’s block', () => {
  const id = SessionId('a')
  const store = createSnapshotStore<ComposerBlock | undefined>(undefined)
  const blocks: ComposerBlocks = { storeFor: () => store, set: (_, value) => store.set(value), forget: vi.fn() }
  const owners = new RemovedAgentBlocks(() => blocks)
  const other = { reason: 'No prompt access' }
  store.set(other)
  const first = owners.hold(id, 'Agent removed', 'acp-a')
  const second = owners.hold(id, 'Agent removed', 'acp-a')
  expect(store.getSnapshot()).toBe(other)
  store.set(undefined)
  expect(store.getSnapshot()?.reason).toBe('Agent removed')
  first()
  expect(owners.source(id)).toBe('acp-a')
  expect(owners.source(SessionId('b'))).toBeUndefined()
  expect(store.getSnapshot()?.reason).toBe('Agent removed')
  store.set(other)
  second()
  expect(store.getSnapshot()).toBe(other)
  expect(owners.source(id)).toBeUndefined()
  store.set(undefined)
  expect(store.getSnapshot()).toBeUndefined()
  const unverified = owners.hold(id, 'Agent unavailable', null)
  expect(owners.source(id)).toBeNull()
  const stale = owners.hold(id, 'Agent removed', 'acp-a')
  unverified()
  expect(owners.source(id)).toBe('acp-a')
  const current = owners.hold(id, 'Choose a model')
  stale()
  expect(store.getSnapshot()?.reason).toBe('Choose a model')
  expect(owners.source(id)).toBeUndefined()
  current()
  expect(store.getSnapshot()).toBeUndefined()
  expect(blocks.forget).not.toHaveBeenCalled()
})
