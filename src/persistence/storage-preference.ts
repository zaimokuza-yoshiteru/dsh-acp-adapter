import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
import type { AcpStorageView } from '../contract/storage.ts'
import { ACP_SIDECAR_DB_FILENAME } from './sidecar.ts'
import { compactSidecar } from './sidecar-maintenance.ts'

const initial = { state: 'idle', reclaimedBytes: 0 } as const
const failureStates = {
  SQLITE_BUSY: 'busy',
  SQLITE_FULL: 'insufficient-space',
  SIDECAR_INTEGRITY: 'damaged',
  SIDECAR_RECLAIM_PENDING: 'reclaim-pending',
} as const
type Receipt = Omit<AcpStorageView, 'bytes'>

function fileSize(path: string): number {
  return statSync(path, { throwIfNoEntry: false })?.size ?? 0
}

function receipt(db: DatabaseSync): Receipt {
  // The process may have exited between creating the receipt file and committing its table.
  if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='maintenance'").get()) return initial
  const row = db.prepare('SELECT state, reclaimed AS reclaimedBytes FROM maintenance WHERE id = 1').get()
  return row === undefined ? initial : (row as unknown as Receipt)
}

/** The one-row receipt has its own lock so an entire Host can be offline from sidecar.sqlite while it is compacted. */
export class StoragePreference {
  private readonly receiptPath: string
  private readonly databasePath: string
  constructor(root: string) {
    this.databasePath = join(root, ACP_SIDECAR_DB_FILENAME)
    this.receiptPath = join(root, 'storage-maintenance.sqlite')
  }

  status(): AcpStorageView {
    const bytes = fileSize(this.databasePath) + fileSize(this.databasePath + '-wal')
    if (!existsSync(this.receiptPath)) return { bytes, ...initial }
    const db = new DatabaseSync(this.receiptPath, { readOnly: true })
    try {
      return { bytes, ...receipt(db) }
    } finally {
      db.close()
    }
  }

  schedule(enabled: boolean): AcpStorageView {
    if (enabled && !existsSync(this.databasePath)) return this.status()
    if (!enabled && !existsSync(this.receiptPath)) return this.status()
    const db = new DatabaseSync(this.receiptPath)
    try {
      db.exec(
        'CREATE TABLE IF NOT EXISTS maintenance (id INTEGER PRIMARY KEY CHECK(id=1), state TEXT NOT NULL, reclaimed INTEGER NOT NULL) STRICT',
      )
      if (enabled) {
        db.prepare(
          "INSERT INTO maintenance VALUES (1, 'scheduled', 0) ON CONFLICT(id) DO UPDATE SET state='scheduled', reclaimed=0",
        ).run()
      } else {
        db.prepare("UPDATE maintenance SET state='idle', reclaimed=0 WHERE state='scheduled'").run()
      }
    } finally {
      db.close()
    }
    return this.status()
  }

  /** Called before the Sidecar's first open. A crash releases the receipt lock and leaves the request pending. */
  async runScheduled(compact = compactSidecar): Promise<void> {
    if (!existsSync(this.receiptPath)) return
    const db = new DatabaseSync(this.receiptPath)
    try {
      if (receipt(db).state !== 'scheduled') return
      for (;;) {
        try {
          db.exec('BEGIN IMMEDIATE')
          break
        } catch (error) {
          if ((error as { errcode?: number }).errcode !== 5) throw error
          await delay(100)
        }
      }
      if (receipt(db).state === 'scheduled') {
        let result: Receipt
        try {
          const { beforeBytes, afterBytes } = await compact(this.databasePath)
          result = { state: 'completed', reclaimedBytes: Math.max(0, beforeBytes - afterBytes) }
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code
          const state =
            code && Object.hasOwn(failureStates, code) ? failureStates[code as keyof typeof failureStates] : 'failed'
          result = { state, reclaimedBytes: 0 }
        }
        db.prepare('UPDATE maintenance SET state=?, reclaimed=? WHERE id=1').run(result.state, result.reclaimedBytes)
      }
      db.exec('COMMIT')
    } finally {
      db.close()
    }
  }
}
