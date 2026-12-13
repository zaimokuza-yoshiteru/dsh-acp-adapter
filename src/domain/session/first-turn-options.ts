import { z } from 'zod'
import { ACP_MODEL_ROUTE_MAX } from '../../contract/model-selection.ts'
import { ACP_CONFIG_IDENTIFIER_MAX } from '../../contract/config-options.ts'

/** The exact choices made by the user before this conversation's first Agent prompt. */
export const firstTurnOptionsRecord = 'plugin:dsh-acp-adapter/first-turn-options'
const id = z.string().min(1).max(ACP_CONFIG_IDENTIFIER_MAX)
export const firstTurnOptionsSchema = z.object({
  provider: z.string().min(1),
  generation: z.string().min(1),
  /** Only terminal settlement consumes the first-turn draft. An explicit clear remains observable until then. */
  consumed: z.literal(true).optional(),
  choices: z.array(
    z.discriminatedUnion('kind', [
      z.object({
        kind: z.literal('config'),
        id,
        value: z.union([id, z.boolean()]),
        // Agent model_config values (e.g. speed) may have different meanings and costs per model.
        forModel: z.string().min(1).max(ACP_MODEL_ROUTE_MAX).optional(),
      }),
      z.object({ kind: z.literal('mode'), id }),
    ]),
  ),
})
export type FirstTurnOptions = z.infer<typeof firstTurnOptionsSchema>

/** A same-provider switch keeps session modes but retires model-specific preferences. */
export function firstTurnOptionsForModel(draft: FirstTurnOptions, model: string | undefined): FirstTurnOptions {
  const choices = draft.choices.filter(
    (choice) => choice.kind !== 'config' || !choice.forModel || choice.forModel === model,
  )
  return choices.length === draft.choices.length ? draft : { ...draft, choices }
}

declare module '@deepseek-ai/dsh-session/types' {
  interface PluginRecordMap {
    [firstTurnOptionsRecord]: FirstTurnOptions
  }
}
