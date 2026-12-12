import { currentProjections } from '../composition/current-projections.ts'
import type { Context } from '@deepseek-ai/cordis'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import type {} from '@deepseek-ai/dsh-working-directory'
import { hostLocale } from '../composition/host-locale.ts'

/** A workspace locates the chat locally even when its tools run on SSH.
 * A new independent chat does not inherit that selection. Only allow
 * automatic delivery when neither endpoint requires a host decision. */
export function hasLocalToolHost(ctx: Context, subject: Session | string, cold?: ReadonlySessionData): boolean {
  try {
    const session = typeof subject === 'string' ? ctx.get('sessions', false)?.get(SessionId(subject)) : subject
    const directories = ctx.get('workingDirectory', false)
    const hosts: { selectionOf(session: Session): unknown } | undefined = ctx.get('toolExecHosts', false)
    if (session && (hosts?.selectionOf(session) !== undefined || directories?.host?.(session) !== undefined))
      return false
    // A source can have left the live Store while the user edited the draft.
    // Read both decisions at the same cut without resuming a cold session.
    if (!session && cold && cold.header.id !== subject) return false
    const registry = ctx.get('sessionProjections', false)
    const observed = session ?? cold
    if (registry && observed) {
      const view = currentProjections(registry, observed, ['workingDirectoryHost', 'acpExecution'])
      return view?.workingDirectoryHost === null && !!view.acpExecution && !view.acpExecution.legacyToolEnvironment
    }
    return !!session || (!hosts && !directories?.host)
  } catch {
    return false
  }
}

export function transferHostError(ctx: Context) {
  return new HarnessError(
    hostLocale(ctx)?.toLowerCase().startsWith('zh')
      ? '未自动发送任务。请检查两个会话的工具执行主机。使用远程主机时，请在目标会话中手动发送。'
      : 'The task was not sent. Check both sessions’ tool execution hosts. For remote hosts, send the task manually in the destination.',
    'ACP_SESSION_EXECUTION_HOST',
  )
}
