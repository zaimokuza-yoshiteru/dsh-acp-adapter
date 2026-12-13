import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-agent-preset-registry'
import type { SessionHandle } from '@deepseek-ai/dsh-session-persistence'
import type {} from '@deepseek-ai/dsh-session-projection'
import type { AcpSidecar } from '../../persistence/sidecar.ts'
import type { Config } from './config.ts'

const legacyId = 'acp-adapter'
const presetKeys = ['agentPreset', 'agentPresetSelectable'] as const

// A fork's inherited log can include earlier mode selections. The registry folds those
// records too. A turn locks only a preset already recorded: an imported or headless log
// can first record its preset before a much later desktop turn.
async function recordedPreset(
  handle: SessionHandle,
  signal: AbortSignal,
  onExtendedScan?: () => void,
): Promise<string | undefined> {
  let preset = handle.header.agentPreset
  for (let offset = 0; ;) {
    // Most sessions lock in the first page. Bound later pages as well, but
    // avoid reopening a long imported history every 16 events.
    const { events } = await handle.read(offset, offset === 0 ? 16 : 256, { signal })
    if (events.length === 0) return preset
    for (const event of events) {
      if (event.type === 'agent-preset/selected') preset = event.data.agentPreset
      if (preset !== undefined && event.type === 'turn/start' && event.seq >= handle.inheritedEventCount) return preset
    }
    if (offset === 0 && events.length === 16) onExtendedScan?.()
    offset = events.at(-1)!.seq + 1
  }
}

/** Prefer current live state and locked checkpoints. Read a cold pre-turn prefix only when needed. */
export async function hasLegacyPresetSession(
  ctx: Context,
  signal: AbortSignal,
  onExtendedScan?: () => void,
  bindings?: Pick<AcpSidecar, 'readLatestBinding'>,
): Promise<boolean> {
  const sessions = ctx.sessions
  const liveLegacy = () => sessions.list().some((session) => ctx.agentPresets.presetForSession(session) === legacyId)
  if (liveLegacy()) return true
  const storage = ctx.sessionPersistence
  const records = await storage.list({ signal })
  let coldEntries = 0
  for (const { header, eventCount, formatStatus, location } of records) {
    signal.throwIfAborted()
    if (sessions.get(header.id)) continue
    if (eventCount === 0) {
      if (header.agentPreset === legacyId) return true
      continue
    }
    const projection = ctx.sessionProjections.getProjectionsFromCache(header, presetKeys)
    const preset = projection?.values.agentPreset
    const row = projection?.meta.agentPreset
    if (preset !== undefined && row?.registered && !row.error) {
      // Each row has its own watermark. A lock ahead of the preset could freeze a later
      // selection, and a fork can inherit its parent's lock before the child's own turns.
      const selection = projection?.meta.agentPresetSelectable
      const locked =
        !header.isSeeded &&
        preset !== null &&
        projection?.values.agentPresetSelectable === false &&
        selection?.registered &&
        !selection.error &&
        selection.seq <= row.seq
      const complete = eventCount !== undefined && row.seq === eventCount - 1
      if (complete || (locked && (eventCount === undefined || row.seq < eventCount))) {
        if (preset === legacyId) return true
        continue
      }
    }
    // Stock SQLite has no per-session file. Even a read open rehydrates cold
    // archives and resets their idle clock. Treat earlier ACP evidence only as
    // a reason to offer the retired preset, never as the session's current one.
    if (formatStatus === 'current' && !location && eventCount !== undefined) {
      const retained = ctx.sessionProjections.getProjectionsFromCache(header, ['agentPreset', 'acpExecution'], {
        acceptLowerFormatVersion: true,
      })
      if (
        header.agentPreset === legacyId ||
        preset === legacyId ||
        retained?.values.agentPreset === legacyId ||
        retained?.values.acpExecution?.ownModelRequest === 'acp' ||
        (await bindings?.readLatestBinding(header.id)) !== undefined
      )
        return true
      continue
    }
    // Opening a JSONL artifact in the stock SQLite backend can migrate it, even in read mode.
    // Preserve availability until the Host owns that conversion or a user chooses a mode policy.
    if (location?.kind === 'jsonl' || formatStatus === 'migration-required') {
      const { JsonlSessionPersistence } = await import('@deepseek-ai/dsh-session-persistence-jsonl')
      if (!(storage instanceof JsonlSessionPersistence)) return true
    }
    // JSONL listings omit eventCount even on short histories. Only defer for
    // actual cold reads, so a short native history never exposes a legacy mode.
    if (++coldEntries === 5) onExtendedScan?.()
    await using handle = await storage.open(header.id, 'read', { signal })
    if ((await recordedPreset(handle, signal, onExtendedScan)) === legacyId) return true
  }
  return liveLegacy()
}

/** Publish only the dependency of the old preset. Its stock Loader row owns registration and user overrides. */
export function installLegacyPreset(
  ctx: Context,
  config: Config,
  bindings?: Pick<AcpSidecar, 'readLatestBinding'>,
): void {
  ctx.inject(['agentPresets', 'sessionPersistence', 'sessions'], async (scope) => {
    const abort = new AbortController()
    scope.effect(() => async () => {
      abort.abort()
      await checked
    })
    let legacy = false
    let checked: Promise<void> | undefined
    let release: (() => void) | undefined
    const apply = () => {
      if (abort.signal.aborted) return
      // A registry update can race a second window saving the preference.
      // Keep DSH's default resolvable until the user selects another default.
      const enabled = scope.agentPresets.defaultId === legacyId || (config.legacyAcpPreset?.get() ?? legacy)
      if (enabled && !release) release = scope.provide('dshAcpLegacyPreset', true)
      if (!enabled && release) {
        release()
        release = undefined
      }
    }
    const ready = Promise.withResolvers<void>()
    const refresh = () => {
      apply()
      if (config.legacyAcpPreset?.get() !== undefined || scope.agentPresets.defaultId === legacyId) return
      checked ??= hasLegacyPresetSession(
        scope,
        abort.signal,
        () => {
          if (legacy || abort.signal.aborted) return
          legacy = true
          apply()
          ready.resolve()
        },
        bindings,
      )
        .then((found) => {
          legacy = found
        })
        .catch(() => {
          if (abort.signal.aborted) return
          scope.logger.warn('Could not check historical ACP presets. Legacy mode is available for recovery.')
          legacy = true
        })
        .then(() => {
          apply()
          ready.resolve()
        })
        .catch((error: unknown) => {
          ready.reject(error)
          scope.logger.warn('Could not update the historical ACP preset registration.')
        })
      return ready.promise
    }
    scope.effect(() => ctx.on('loader/volatile-update', refresh))
    await refresh()
  })
}
