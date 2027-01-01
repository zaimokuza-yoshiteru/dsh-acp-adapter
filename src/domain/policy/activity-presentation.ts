import { z } from 'zod'
import { activityDiffsOf } from '../../contract/activity-diffs.ts'

const planEntry = z.object({ content: z.string(), status: z.enum(['pending', 'in_progress', 'completed']) })
const planPriority = z.enum(['low', 'medium', 'high'])
export const identifiedPlanEntries = z.array(planEntry.extend({ priority: planPriority }))

/** Complete presentation data, kept separately from bounded diagnostic JSON. */
export const activityPresentationSchema = z.object({
  mcpApproval: z.enum(['declined', 'dismissed', 'interrupted', 'invalid']).optional(),
  codexReviewLimit: z.object({ group: z.number().int().positive(), retryAt: z.string().max(64).optional() }).optional(),
  hostFileTool: z.enum(['write', 'edit']).optional(),
  diffs: z.array(z.object({ path: z.string(), oldText: z.string().nullable(), newText: z.string() })).optional(),
  plan: z.array(planEntry.extend({ priority: planPriority.optional() })).optional(),
  planPath: z.string().optional(),
  planMarkdown: z.string().optional(),
  unavailable: z.enum(['too-large', 'invalid']).optional(),
})
export type AcpActivityPresentation = z.infer<typeof activityPresentationSchema>

/** Bound one presentation atomically; truncated file sides must never become a diff. */
const ACTIVITY_PRESENTATION_BYTES = 2 * 1024 * 1024

export function boundedActivityPresentation(value: AcpActivityPresentation): AcpActivityPresentation {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength > ACTIVITY_PRESENTATION_BYTES
    ? { unavailable: 'too-large' }
    : value
}

/** Normalize only known ACP display fields. Transport details remain in the audit record. */
export function activityPresentation(
  value: unknown,
  kind: 'plan' | 'tool' | 'diff',
): AcpActivityPresentation | undefined {
  if (kind === 'plan') {
    const parsed = z.array(planEntry).safeParse(value)
    return parsed.success && parsed.data !== undefined ? boundedActivityPresentation({ plan: parsed.data }) : undefined
  }
  const diffs = activityDiffsOf(value)
  return diffs.length === 0 ? undefined : boundedActivityPresentation({ diffs })
}
