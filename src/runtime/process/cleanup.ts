/** Bounded cleanup of the host provider's managed range, independent of command outcome. */
import { deadline } from '@deepseek-ai/dsh-timeout'
import type { AcpSubprocessHandle } from './subprocess.ts'
import { waitWithin } from './timeout.ts'

export async function observeSubprocessExit(
  handle: AcpSubprocessHandle,
  ms: number,
  signal?: AbortSignal,
): Promise<boolean> {
  // Zero means the next timer tick in ACP; zero disables the host deadline.
  using budget = deadline(signal, Math.max(1, ms), 'ACP_PROCESS_EXIT_TIMEOUT')
  return (await waitWithin(handle.waitForExit(budget.signal), Math.max(1, ms))) === true
}

export async function stopSubprocess(
  handle: AcpSubprocessHandle,
  options: {
    eofGraceMs: number
    exitWaitMs: number
    signal?: AbortSignal | undefined
    warn?: ((message: string) => void) | undefined
  },
): Promise<boolean> {
  const warn =
    options.warn ??
    ((message: string) => {
      console.warn(message)
    })
  try {
    handle.stdin?.end()
  } catch {
    /* Continue cleanup after a broken pipe. */
  }
  try {
    if (await observeSubprocessExit(handle, options.eofGraceMs, options.signal)) return true
  } catch {
    warn('dsh-acp: subprocess exit observation failed; attempting managed-range termination')
  }
  try {
    handle.terminate()
  } catch {
    warn('dsh-acp: subprocess termination request failed; checking managed-range exit')
  }
  try {
    if (await observeSubprocessExit(handle, options.exitWaitMs, options.signal)) return true
  } catch {
    warn('dsh-acp: subprocess provider could not observe managed-range exit')
  }
  warn('dsh-acp: managed-range exit was not confirmed within the cleanup budget; host cleanup remains responsible')
  return false
}
