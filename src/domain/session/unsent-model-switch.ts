import { z } from 'zod'
import { ACP_MODEL_ROUTE_MAX } from '../../contract/model-selection.ts'

/** A route to check, never authority to modify a model or send a prompt. */
export const modelConfirmationSchema = z.object({
  provider: z.string().min(1).max(256),
  model: z.string().min(1).max(ACP_MODEL_ROUTE_MAX),
})

/** Identifies one claimed input stopped by a model or first-turn option check before ACP dispatch. */
export const unsentModelSwitchRecord = 'plugin:dsh-acp-adapter/unsent-model-switch'
export const unsentModelSwitchSchema = z.object({
  turn: z.number().int().positive(),
  step: z.number().int().positive(),
  messageId: z.string().min(1),
  requestId: z.string().min(1),
  bindingKey: z.string().min(1),
  modelConfirmation: modelConfirmationSchema.optional(),
  /** Present only once the native user entry exists and its dispatch never entered the WAL. */
  committed: z.object({ inputSeq: z.number().int().nonnegative(), dispatchKey: z.string().min(1) }).optional(),
})

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [unsentModelSwitchRecord]: z.infer<typeof unsentModelSwitchSchema>
  }
}
