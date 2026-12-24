/** Ownership and model checks can outlive a cancelled filesystem or directory read. */
export async function withReviewSignal<T>(signal: AbortSignal, run: () => Promise<T>): Promise<T> {
  signal.throwIfAborted()
  const cancelled = Promise.withResolvers<never>()
  const abort = () => cancelled.reject(signal.reason)
  signal.addEventListener('abort', abort, { once: true })
  try {
    return await Promise.race([
      cancelled.promise,
      Promise.resolve().then(() => {
        signal.throwIfAborted()
        return run()
      }),
    ])
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

/** Give verification and inference separate budgets while preserving a single cancellation signal for the worker. */
export function reviewDeadline(caller: AbortSignal, lifetime: AbortSignal, phaseMs: number) {
  const timeout = new AbortController()
  const signal = AbortSignal.any([caller, lifetime, timeout.signal])
  const timer = setTimeout(() => timeout.abort(new DOMException('Approval review timed out', 'TimeoutError')), phaseMs)
  timer.unref()
  return {
    signal,
    async beforeInference(check?: () => Promise<void>) {
      signal.throwIfAborted()
      if (check) await withReviewSignal(signal, check)
      signal.throwIfAborted()
      timer.refresh()
    },
    close: () => clearTimeout(timer),
  }
}
