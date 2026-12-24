import { expect, it, vi } from 'vitest'
import { reviewDeadline } from '../../../src/host/approval-review/deadline.ts'

it('gives a verified cold worker the full inference budget and keeps cancellation authoritative', async () => {
  vi.useFakeTimers()
  const caller = new AbortController()
  const deadline = reviewDeadline(caller.signal, new AbortController().signal, 100)
  try {
    vi.advanceTimersByTime(90)
    await deadline.beforeInference()
    vi.advanceTimersByTime(99)
    expect(deadline.signal.aborted).toBe(false)
    vi.advanceTimersByTime(1)
    expect(deadline.signal.reason?.name).toBe('TimeoutError')
    await expect(deadline.beforeInference()).rejects.toMatchObject({ name: 'TimeoutError' })
  } finally {
    deadline.close()
    vi.useRealTimers()
  }

  const cancelled = reviewDeadline(caller.signal, new AbortController().signal, 100)
  try {
    await expect(cancelled.beforeInference(async () => caller.abort())).rejects.toMatchObject({ name: 'AbortError' })
  } finally {
    cancelled.close()
  }
})

it.each(['timeout', 'withdrawal', 'unload'])('settles a pending ownership check on %s', async (cause) => {
  vi.useFakeTimers()
  const caller = new AbortController()
  const lifetime = new AbortController()
  const deadline = reviewDeadline(caller.signal, lifetime.signal, 100)
  const started = Promise.withResolvers<void>()
  const pending = Promise.withResolvers<void>()
  try {
    const verifying = deadline.beforeInference(() => {
      started.resolve()
      return pending.promise
    })
    await started.promise
    if (cause === 'timeout') vi.advanceTimersByTime(100)
    else (cause === 'withdrawal' ? caller : lifetime).abort()
    await expect(verifying).rejects.toMatchObject({ name: cause === 'timeout' ? 'TimeoutError' : 'AbortError' })
    // A late filesystem failure is still observed and cannot reopen the inference phase.
    pending.reject(new Error('late failure'))
    expect(deadline.signal.aborted).toBe(true)
  } finally {
    deadline.close()
    vi.useRealTimers()
  }
})
