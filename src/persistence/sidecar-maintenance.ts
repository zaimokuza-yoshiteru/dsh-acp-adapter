import { Worker } from 'node:worker_threads'

export type SidecarMaintenanceMode = 'compact' | 'restore-inline'
export interface SidecarMaintenanceResult {
  readonly beforeBytes: number
  readonly afterBytes: number
  readonly compressedRevisions: number
}
export type SidecarMaintenanceCode =
  'SQLITE_BUSY' | 'SQLITE_FULL' | 'SIDECAR_INTEGRITY' | 'SIDECAR_RECLAIM_PENDING' | 'SIDECAR_MAINTENANCE_FAILED'
export type MaintenanceResponse =
  { ok: true; value: SidecarMaintenanceResult } | { ok: false; code: SidecarMaintenanceCode; message: string }

export function compactSidecar(
  dbPath: string,
  mode: SidecarMaintenanceMode = 'compact',
): Promise<SidecarMaintenanceResult> {
  // tsc emits a standalone worker beside this module. Source execution is used by the repository tests.
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js'
  const worker = new Worker(new URL(`./sidecar-maintenance-worker.${extension}`, import.meta.url), {
    workerData: { dbPath, mode },
    execArgv: [],
  })
  return new Promise((resolve, reject) => {
    worker.once('error', reject)
    worker.once('message', (message: MaintenanceResponse) => {
      if (message.ok) resolve(message.value)
      else reject(Object.assign(new Error(message.message), { code: message.code }))
    })
    worker.once('exit', (code) =>
      reject(new Error(`Sidecar maintenance worker exited before reporting a result (${code})`)),
    )
  })
}
