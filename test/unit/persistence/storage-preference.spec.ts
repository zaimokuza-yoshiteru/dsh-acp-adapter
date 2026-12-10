import { mkdtempDisposableSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { expect, it, vi } from 'vitest'
import { StoragePreference } from '../../../src/persistence/storage-preference.ts'

it('only runs explicitly scheduled maintenance and consumes a request once across Hosts', async () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'acp-storage-pref-'))
  const panel = new StoragePreference(directory.path)
  const second = new StoragePreference(directory.path)
  const entered = Promise.withResolvers<void>()
  const finish = Promise.withResolvers<void>()
  const compact = vi.fn(async () => {
    entered.resolve()
    await finish.promise
    return { beforeBytes: 100, afterBytes: 43, compressedRevisions: 1 }
  })
  expect(panel.status()).toEqual({ state: 'idle', bytes: 0, reclaimedBytes: 0 })
  await panel.runScheduled(compact)
  expect(readdirSync(directory.path)).toEqual([])
  writeFileSync(join(directory.path, 'sidecar.sqlite'), Buffer.alloc(100))
  writeFileSync(join(directory.path, 'storage-maintenance.sqlite'), '')
  expect(panel.status().state).toBe('idle')
  panel.schedule(true)
  second.schedule(false)
  await second.runScheduled(compact)
  expect(compact).not.toHaveBeenCalled()
  panel.schedule(true)
  const firstBoot = panel.runScheduled(compact)
  await entered.promise
  const secondBoot = second.runScheduled(compact)
  finish.resolve()
  await Promise.all([firstBoot, secondBoot])
  expect(compact).toHaveBeenCalledExactlyOnceWith(join(directory.path, 'sidecar.sqlite'))
  expect(second.status()).toEqual({ state: 'completed', bytes: 100, reclaimedBytes: 57 })
  await panel.runScheduled(compact)
  expect(compact).toHaveBeenCalledTimes(1)
})

it('can cancel a pending request when the source database has been moved', () => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'acp-storage-pref-'))
  const path = join(directory.path, 'sidecar.sqlite')
  writeFileSync(path, Buffer.alloc(64))
  const panel = new StoragePreference(directory.path)
  expect(panel.schedule(true).state).toBe('scheduled')
  unlinkSync(path)
  expect(panel.schedule(false)).toEqual({ state: 'idle', bytes: 0, reclaimedBytes: 0 })
})

it.each([
  ['SQLITE_BUSY', 'busy'],
  ['SQLITE_FULL', 'insufficient-space'],
  ['SIDECAR_INTEGRITY', 'damaged'],
  ['SIDECAR_RECLAIM_PENDING', 'reclaim-pending'],
  ['UNEXPECTED', 'failed'],
])('remembers maintenance error %s and lets the user schedule another attempt', async (code, state) => {
  using directory = mkdtempDisposableSync(join(tmpdir(), 'acp-storage-pref-'))
  writeFileSync(join(directory.path, 'sidecar.sqlite'), Buffer.alloc(64))
  const panel = new StoragePreference(directory.path)
  panel.schedule(true)
  await panel.runScheduled(async () => {
    throw Object.assign(new Error('busy'), { code })
  })
  expect(panel.status()).toEqual({ state, bytes: 64, reclaimedBytes: 0 })
  expect(panel.schedule(true).state).toBe('scheduled')
})
