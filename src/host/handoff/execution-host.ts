import { currentProjections } from '../composition/current-projections.ts'
import type { Context } from '@deepseek-ai/cordis'
import type { AllowedHost } from '@deepseek-ai/dsh-exec-host-policy'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import { SessionId, type Session } from '@deepseek-ai/dsh-session'
import type { ReadonlySessionData } from '@deepseek-ai/dsh-session-data'
import type {} from '@deepseek-ai/dsh-working-directory'
import { hostLocale } from '../composition/host-locale.ts'

function allowsLocal(hosts: readonly AllowedHost[]): boolean {
  return hosts.some((host) => host.kind === 'local')
}

// The service accepts only live Sessions. Read the host-only, schema-checked
// projection without attaching a cold source. In v3, null means local-only.
function coldAllowsLocal(data: ReadonlySessionData): boolean {
  const cut = data.getStates(['execHostPolicy'])
  const meta = cut.meta.execHostPolicy
  if (!meta?.registered || meta.stateVersion !== 3 || meta.error || meta.seq !== cut.asOfSeq) return false
  const state = cut.states.execHostPolicy as { allowed: readonly AllowedHost[] | null } | undefined
  return !!state && (state.allowed === null || allowsLocal(state.allowed))
}

/** A workspace locates the chat locally even when its tools run on SSH.
 * A new independent chat does not inherit that selection. Only allow
 * automatic delivery when neither endpoint requires a host decision. */
export function hasLocalToolHost(ctx: Context, subject: Session | string, cold?: ReadonlySessionData): boolean {
  try {
    const session = typeof subject === 'string' ? ctx.get('sessions', false)?.get(SessionId(subject)) : subject
    const directories = ctx.get('workingDirectory', false)
    const policy = ctx.get('execHostPolicy', false)
    const registry = ctx.get('sessionProjections', false)
    const observed = session ?? cold
    if (session) {
      if (policy) {
        if (policy.currentHost(session).kind !== 'local' || !allowsLocal(policy.allowedHosts(session))) return false
      } else if (directories?.host?.(session) !== undefined) return false
    } else {
      if (cold && cold.header.id !== subject) return false
      if (policy && (!registry || !cold || !coldAllowsLocal(cold))) return false
    }
    if (registry && observed) {
      const view = currentProjections(registry, observed, ['workingDirectoryHost', 'acpExecution'])
      return view?.workingDirectoryHost === null && !!view.acpExecution && !view.acpExecution.legacyToolEnvironment
    }
    return !!session || (!policy && !directories?.host)
  } catch {
    return false
  }
}

export function transferHostError(ctx: Context) {
  return new HarnessError(
    hostLocale(ctx)?.toLowerCase().startsWith('zh')
      ? '未自动发送任务。请确认两个会话都允许使用本机并已选中本机。使用远程主机时，请在目标会话中手动发送。'
      : 'The task was not sent. Check that both sessions allow and select the local machine. For remote hosts, send the task manually in the destination.',
    'ACP_SESSION_EXECUTION_HOST',
  )
}
