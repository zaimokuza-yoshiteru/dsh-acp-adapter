import { z } from 'zod'

const identifier = z.string().min(1).max(4096)

/** An Agent-owned position captured at a completed ACP prompt boundary. */
export const acpHistoryForkPointSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('cursor'), cursorId: identifier }),
  z.object({ kind: z.literal('codex-message'), messageId: identifier }),
])

export function isAntigravityStep(id: unknown): id is string {
  return (
    typeof id === 'string' && id.length <= 15 && /^step-(0|[1-9][0-9]*)$/.test(id) && Number(id.slice(5)) <= 2147483647
  )
}

export const antigravityPointSchema = z
  .object({
    kind: z.literal('antigravity-message'),
    messageId: z.string().refine(isAntigravityStep),
  })
  .strict()
export type AntigravityPoint = z.infer<typeof antigravityPointSchema>
export type AcpHistoryForkPoint = z.infer<typeof acpHistoryForkPointSchema> | AntigravityPoint

export type AcpCursorUpdate = Extract<
  import('@agentclientprotocol/sdk/unstable').SessionUpdate,
  { sessionUpdate: 'cursor_update' }
>
