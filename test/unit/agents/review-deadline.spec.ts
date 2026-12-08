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
