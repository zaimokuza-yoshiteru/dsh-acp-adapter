/**
 * Additive ACP composition root. DSH owns the AgentLoop, native ModelPicker,
 * and conversation surface, including model search and selection.
 * This plugin also contributes ACP LLM routes and its existing settings/
 * sidecar services through public seams.
 */
import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-settings'
import { installLegacySettingsImport } from './legacy-settings.ts'
import { Config } from './config.ts'
import { installLegacyPreset } from './legacy-preset.ts'
export { Config }
import { installInstalledProfileRegistry } from './installed-profile-registry.ts'
import { warnOnHostVersionMismatch } from './host-version.ts'
import { watchSessionTool } from '../tools/optional-session-tool.ts'
import { installHandoffHistory } from '../tools/handoff-history.ts'

export const name = 'dsh-acp-adapter'
// Wait for the host-owned seams before creating routes. This avoids freezing a
// missing sessions/subprocess service during an early composition pass.
// Attachment storage is required because ACP image capability is only true
// when DSH can read its durable image references.  Waiting for this seam at
// composition time prevents a health probe from freezing a false
// `promptImage: unsupported` result before the host finishes booting.
export const inject = ['llm', 'sessions', 'subprocess', 'dshHomePath', 'attachments', 'sessionProjections']

export async function apply(ctx: Context, config: Config): Promise<void> {
  warnOnHostVersionMismatch(ctx)
  ctx.inject(['settings'], (child) => {
    child.effect(() => child.settings.configure({ auto: false }, ctx.fiber))
  })
  await installInstalledProfileRegistry(ctx, config, { installRemote: true })
  await watchSessionTool(ctx, ctx, () => config.handoffHistoryTool?.get() !== false, installHandoffHistory)
  installLegacySettingsImport(ctx)
  installLegacyPreset(ctx, config)
}

export { installInstalledProfileRegistry } from './installed-profile-registry.ts'
