import { FiberError, type Context } from '@deepseek-ai/cordis'

/** Disposal during LOADING leaves a fiber live until its callback returns. */
export function assertOwnerLive(ctx: Context): void {
  if (ctx.fiber.isDisposed) throw new FiberError('DISPOSED')
  ctx.fiber.assertLive()
}

/** A restart reuses the fiber but gives its next execution a fresh signal. */
export function captureExecution({ fiber }: Context): () => boolean {
  const signal = fiber.signal
  return () => !fiber.isDisposed && !signal.aborted
}
