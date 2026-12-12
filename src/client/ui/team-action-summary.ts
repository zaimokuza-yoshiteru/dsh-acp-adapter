import type { AgentControlTranslate } from './agent-session-controls.ts'

/** An accepted interrupt is not a confirmed stop. */
export function teamActionSummary(
  t: AgentControlTranslate,
  result: { accepted: number; skipped: number; failed: number },
): string {
  const parts: string[] = []
  if (result.accepted > 0)
    parts.push(t(result.accepted === 1 ? 'teamInterruptSentOne' : 'teamInterruptSentMany', { count: result.accepted }))
  if (result.skipped > 0) parts.push(t('teamActionSkipped', { count: result.skipped }))
  if (result.failed > 0) parts.push(t('teamActionFailed', { count: result.failed }))
  return parts.length ? parts.join(' ') : t('teamActionEmpty')
}
