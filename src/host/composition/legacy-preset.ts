import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection-cache'
import type { Config } from './config.ts'

const legacyId = 'acp-adapter'
const presetKeys = ['agentPreset', 'sessionListMetadata'] as const

// A fork's inherited log can include earlier mode selections. The registry folds those
// records too. Read through that prefix and stop once the child's own first turn locks its mode.
async function recordedPreset(handle: SessionHandle, signal: AbortSignal): Promise<string | undefined> {
  let preset = handle.header.agentPreset
  for (let offset = 0; ;) {
    const { events } = await handle.read(offset, 16, { signal })
    if (events.length === 0) return preset
    for (const event of events) {
      if (event.type === 'agent-preset/selected') preset = event.data.agentPreset
      if (event.type === 'turn/start' && event.seq >= handle.inheritedEventCount) return preset
    }
    offset = events.at(-1)!.seq + 1
  }
}

/** Prefer current live state and locked checkpoints. Read a cold pre-turn prefix only when needed. */
export async function hasLegacyPresetSession(ctx: Context, signal: AbortSignal): Promise<boolean> {
  const sessions = ctx.sessions
  if (sessions.list().some((session) => ctx.agentPresets.presetForSession(session) === legacyId)) return true
  const storage = ctx.sessionPersistence
  const records = await storage.list({ signal })
  const cache = ctx.get('sessionProjectionCache', false)
  for (const { header, eventCount, formatStatus, location } of records) {
    signal.throwIfAborted()
    if (sessions.get(header.id)) continue
    if (eventCount === 0) {
      if (header.agentPreset === legacyId) return true
      continue
    }
    const projection = cache?.cachedSnapshot(header, presetKeys)
    if (projection && Object.hasOwn(projection.values, 'agentPreset')) {
      // The mode is locked after a turn. A complete checkpoint also settles a blank conversation.
      if (
        (!header.isSeeded && projection.values.sessionListMetadata?.blank === false) ||
        (eventCount !== undefined && projection.asOfSeq === eventCount - 1)
      ) {
        if (projection.values.agentPreset === legacyId) return true
        continue
      }
    }
    // Opening a JSONL artifact in the stock SQLite backend can migrate it, even in read mode.
    // Preserve availability until the Host owns that conversion or a user chooses a mode policy.
    if (location?.kind === 'jsonl' || formatStatus === 'migration-required') {
      const { JsonlSessionPersistence } = await import('@deepseek-ai/dsh-session-persistence-jsonl')
      if (!(storage instanceof JsonlSessionPersistence)) return true
    }
    await using handle = await storage.open(header.id, 'read', { signal })
    if ((await recordedPreset(handle, signal)) === legacyId) return true
  }
  return false
}

/** Publish only the dependency of the old preset. Its stock Loader row owns registration and user overrides. */
export function installLegacyPreset(ctx: Context, config: Config): void {
  ctx.inject(['agentPresets', 'sessionPersistence', 'sessions'], async (scope) => {
    const abort = new AbortController()
    scope.effect(() => () => abort.abort())
    let legacy = false
    let checked: Promise<void> | undefined
    let release: (() => void) | undefined
    const apply = () => {
      if (abort.signal.aborted) return
      const enabled = config.legacyAcpPreset?.get() ?? (scope.agentPresets.defaultId === legacyId || legacy)
      if (enabled && !release) release = scope.provide('dshAcpLegacyPreset', true)
      if (!enabled && release) {
        release()
        release = undefined
      }
    }
    const refresh = async () => {
      apply()
      if (config.legacyAcpPreset?.get() !== undefined || scope.agentPresets.defaultId === legacyId) return
      checked ??= hasLegacyPresetSession(scope, abort.signal)
        .then((found) => {
          legacy = found
        })
        .catch(() => {
          if (abort.signal.aborted) return
          // Unknown history cannot safely withdraw an already running preset.
          scope.logger.warn('Could not check historical ACP presets. Legacy mode is available for recovery.')
          legacy = true
        })
      await checked
      apply()
    }
    // Loader delivers volatile changes to the exact fiber that owns the adapter config.
    scope.effect(() => ctx.on('loader/volatile-update', refresh))
    await refresh()
  })
}
