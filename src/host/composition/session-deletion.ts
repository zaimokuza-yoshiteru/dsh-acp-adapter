import type { Context } from '@deepseek-ai/cordis'
import type {} from '@deepseek-ai/dsh-workspace'
import { SessionId } from '@deepseek-ai/dsh-session'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { isSafeSessionId } from '../../persistence/sidecar-values.ts'
import type { AcpSidecar } from '../../persistence/sidecar.ts'

type Storage = Pick<AcpSidecar, 'root' | 'isSessionDeleted' | 'purgeDeletedSessions'>

/** DSH announces the confirmed subset after deleting its log. Never infer
 * deletion from archive, stop, an incomplete list, or an unavailable store. */
export function installSessionDeletion(ctx: Context, storage: Storage) {
  const directory = join(storage.root, 'pending-deletions')
  const readers = new Map<string, Set<AbortController>>()
  const lifetime = ctx.fiber.signal
  const warn = () =>
    ctx.logger.warn('ACP session cleanup is pending. Check local storage permissions and database locks.')

  function remember(ids: readonly SessionId[]): string | undefined {
    try {
      mkdirSync(directory, { recursive: true, mode: 0o700 })
      const file = join(directory, randomUUID() + '.json')
      writeFileSync(file + '.tmp', JSON.stringify(ids), { flag: 'wx', mode: 0o600 })
      renameSync(file + '.tmp', file)
      return file
    } catch {
      warn()
      return undefined
    }
  }

  function reconcile(ids: readonly SessionId[], receipt?: string) {
    if (!ids.length) return
    const attempt = () => {
      try {
        storage.purgeDeletedSessions(ids)
      } catch {
        return false
      }
      // Replaying a committed batch is safe after a crash or competing cleanup.
      if (receipt) {
        try {
          unlinkSync(receipt)
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn()
        }
      }
      return true
    }
    if (attempt()) return
    receipt ??= remember(ids)
    if (lifetime.aborted) return
    void ctx.fiber.task(async () => {
      for (const wait of [100, 500, 2000]) {
        try {
          await delay(wait, undefined, { signal: lifetime })
        } catch {
          return
        }
        if (lifetime.aborted || attempt()) return
      }
      warn()
    })
  }

  ctx.on('workspace/session-deleted', ({ sessionIds }) => {
    // DSH may include non-ACP siblings with IDs that could never enter our database.
    reconcile(sessionIds.filter(isSafeSessionId))
    for (const id of sessionIds) {
      for (const controller of readers.get(id) ?? []) controller.abort()
      readers.delete(id)
    }
  })
  try {
    for (const item of readdirSync(directory, { withFileTypes: true })) {
      if (!item.isFile() || !/^[0-9a-f-]{36}\.json$/.test(item.name)) continue
      const file = join(directory, item.name)
      try {
        const ids: unknown = JSON.parse(readFileSync(file, 'utf8'))
        if (!Array.isArray(ids) || !ids.length || !ids.every(isSafeSessionId)) {
          warn()
          continue
        }
        reconcile(
          ids.map((id) => SessionId(id)),
          file,
        )
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn()
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') warn()
  }
  ctx.effect(() => () => {
    for (const group of readers.values()) for (const controller of group) controller.abort()
    readers.clear()
  })
  return {
    isDeleted: (id: string) => isSafeSessionId(id) && storage.isSessionDeleted(id),
    observe(id: string) {
      const controller = new AbortController()
      const group = readers.get(id) ?? new Set<AbortController>()
      if (lifetime.aborted || (isSafeSessionId(id) && storage.isSessionDeleted(id))) controller.abort()
      else {
        group.add(controller)
        readers.set(id, group)
      }
      return {
        signal: controller.signal,
        [Symbol.dispose]() {
          group.delete(controller)
          if (!group.size && readers.get(id) === group) readers.delete(id)
        },
      }
    },
  }
}
