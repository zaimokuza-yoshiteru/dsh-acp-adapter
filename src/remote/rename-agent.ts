import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-config-editor'
import type {} from '@deepseek-ai/dsh-settings'
import { ACP_AGENT_ID_PATTERN, ACP_SETTINGS_NS, type AcpAgentConfig } from '../contract/agent-config.ts'
import { acpRemoteFailure, badRequest } from './errors.ts'

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !Object.hasOwn(value, '__jsExpr')
}

/** Path edits cannot move an opaque value. Use the same serialized editor as
 * settings.mutate, keeping unexpanded expressions and checking the revision
 * after the Host has reconciled external edits under its configuration lock. */
export async function renameAgent(
  ctx: Context,
  authorize: () => void,
  sourceId: string,
  targetId: string,
  expectedRevision: number,
  profile: AcpAgentConfig,
  remove: readonly string[],
): Promise<void> {
  authorize()
  if (
    !ACP_AGENT_ID_PATTERN.test(sourceId) ||
    !ACP_AGENT_ID_PATTERN.test(targetId) ||
    sourceId === targetId ||
    !Number.isSafeInteger(expectedRevision) ||
    expectedRevision < 0 ||
    !record(profile.env)
  )
    throw badRequest('Invalid Agent rename')
  const settings = ctx.get('settings')
  const editor = ctx.get('configEditor')
  const entry = editor
    ?.entries()
    .find(({ options }) => options.id === ACP_SETTINGS_NS && options.name === '@zaimokuza/dsh-acp-adapter')
  if (!settings?.writable || !editor || !entry) throw acpRemoteFailure('config', 'Agent settings are unavailable')
  try {
    await editor.edit(entry, (current, inherited) => {
      authorize()
      const view = settings.describe({ redactSecrets: true }).find(({ ns }) => ns === ACP_SETTINGS_NS)
      const source =
        record(current.agents) && Object.hasOwn(current.agents, sourceId) ? current.agents[sourceId] : undefined
      const base = inherited.agents ?? {}
      if (
        !settings.writable ||
        view?.revision !== expectedRevision ||
        !record(current.agents) ||
        !record(source) ||
        !record(base) ||
        Object.hasOwn(current.agents, targetId) ||
        Object.hasOwn(base, targetId)
      )
        throw new Error('Agent configuration changed')
      const original = source.env ?? {}
      if (!record(original) || remove.some((key) => !Object.hasOwn(original, key)))
        throw new Error('Agent environment changed')
      const env = { ...original }
      for (const key of remove) delete env[key]
      const agents = { ...current.agents, [targetId]: { ...profile, env: { ...env, ...profile.env } } }
      // Native unset restores the inherited row when one exists.
      if (Object.hasOwn(base, sourceId)) agents[sourceId] = base[sourceId]
      else delete agents[sourceId]
      return { ...current, agents }
    })
    settings.describe({ redactSecrets: true })
  } catch {
    // Provider errors can contain raw YAML. The Client reloads the native mirror.
    throw acpRemoteFailure('config', 'Agent settings could not be saved')
  }
}
