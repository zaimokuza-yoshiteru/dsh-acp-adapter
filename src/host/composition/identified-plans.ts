import { createHash } from 'node:crypto'
import { IDENTIFIED_PLAN_PREFIX } from '../../contract/identified-plan.ts'
import { redactSecretText } from '../../domain/observability/redaction.ts'
import { identifiedPlanEntries, boundedActivityPresentation } from '../../domain/policy/activity-presentation.ts'
import type { AcpSidecar, AcpBindingData } from '../../persistence/sidecar.ts'
import type { SessionLike } from '../../domain/session/session-facts.ts'
import type { AcpActivityInput } from '../../persistence/activity-journal.ts'
import type { AcpSessionNotification } from '../../protocol/v1/types.ts'

/** Live updates and confirmed session/load replay both replace the same complete journal value. */
export function identifiedPlanActivity(
  profileId: string,
  sessionId: string,
  notification: AcpSessionNotification,
  anchor: string,
): AcpActivityInput | undefined {
  const { update } = notification
  if (update.sessionUpdate !== 'plan_update' && update.sessionUpdate !== 'plan_removed') return undefined
  const plan = update.sessionUpdate === 'plan_update' ? update.plan : undefined
  const planId = update.sessionUpdate === 'plan_removed' ? update.planId : plan?.planId
  // The wire decoder validates standard frames. Extension or injected runtimes can still deliver malformed data.
  if (typeof planId !== 'string') return undefined
  // The journal bounds its key to 256 characters. Native ids are opaque, may contain separators and lack a size limit.
  const id = createHash('sha256')
    .update(JSON.stringify([profileId, notification.sessionId, planId]))
    .digest('hex')
  const base = {
    activityId: IDENTIFIED_PLAN_PREFIX + id,
    dshSessionId: sessionId,
    ownerDshSessionId: sessionId,
    promptAnchorMessageId: anchor,
    time: Date.now(),
    kind: 'plan' as const,
    presentation: redactSecretText(planId).slice(0, 256) || id.slice(0, 8),
  }
  if (!plan) return { ...base, status: 'cancelled' }
  if (plan.type === 'markdown')
    return typeof plan.content === 'string'
      ? {
          ...base,
          status: 'running',
          display: boundedActivityPresentation({
            planMarkdown: plan.content,
            ...(typeof plan.path === 'string' && { planPath: plan.path }),
          }),
        }
      : undefined
  if (plan.type !== 'items') return undefined
  const entries = identifiedPlanEntries.safeParse(plan.entries)
  if (!entries.success) return undefined
  const display = boundedActivityPresentation({ plan: entries.data })
  return {
    ...base,
    status: display.plan?.every((entry) => entry.status === 'completed') ? 'completed' : 'running',
    display,
  }
}

/** Stage only the last full value of each plan. A failed or superseded load never changes the journal. */
export function stagePlanReplay(
  sessionId: string,
  binding: Pick<AcpBindingData, 'agentSessionId' | 'profileId'>,
  storage: AcpSidecar | undefined,
  session: SessionLike | undefined,
) {
  const latest = new Map<string, AcpActivityInput>()
  return {
    observe(notification: AcpSessionNotification) {
      if (notification.sessionId !== binding.agentSessionId) return
      const row = identifiedPlanActivity(binding.profileId, sessionId, notification, 'replay')
      if (row) latest.set(row.activityId, row)
    },
    async commit(warn?: (message: string) => void) {
      if (!latest.size || !storage) return
      try {
        const anchor = session?.planReplayAnchor?.(binding.profileId, binding.agentSessionId)
        for (const row of latest.values()) {
          // Without a matching DSH reply, only an existing anchor is known. History never claims the live todo dock.
          await storage.applyPlanActivity(anchor ? { ...row, promptAnchorMessageId: anchor } : row, !anchor)
        }
      } catch {
        // A journal error cannot invalidate a confirmed native restore or trigger another Agent dispatch.
        warn?.('The restored ACP session could not project its plan history.')
      }
    },
  }
}
