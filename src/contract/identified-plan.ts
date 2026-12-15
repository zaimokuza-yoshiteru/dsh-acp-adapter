import type { SessionProjectionSummaryExcluded } from '@deepseek-ai/dsh-session-projection/types'

/** Journal keys for session-scoped plans are separate from all turn-anchored activity IDs. */
export const IDENTIFIED_PLAN_PREFIX = 'acp-plan-'

export function isIdentifiedPlanActivity(id: string): boolean {
  return id.startsWith(IDENTIFIED_PLAN_PREFIX) && !id.includes(':')
}

export interface AcpPlanOwner {
  readonly activityId: string
  readonly label: string
}

declare module '@deepseek-ai/dsh-session-projection/types' {
  interface SessionProjectionMap {
    acpPlanDock: SessionProjectionSummaryExcluded<AcpPlanOwner | { legacy: true }> | null
  }
}
