import { ACP_SUPPORT_EXPORT_ROW_LIMIT } from '../../contract/diagnostics.ts'
import {
  auditAccessDenied,
  publicAuditStatusLabels,
  readAuditRecovery,
  type AuditRecoverySnapshot,
} from './audit-status.ts'
import type { AcpAuditTimelineEntry, AcpRemoteLike } from './acp-remote.ts'
import type { AcpActivityView, AcpRecoveryView } from '../../contract/remote.ts'

const ACP_SUPPORT_EXPORT_SCHEMA = 'dsh-acp-support'
const ACP_SUPPORT_EXPORT_SCHEMA_VERSION = 1
const ACP_SUPPORT_EXPORT_PAGE_SIZE = 100
export const ACP_SUPPORT_EXPORT_MAX_AUDIT_ROWS = ACP_SUPPORT_EXPORT_ROW_LIMIT
const ACP_SUPPORT_EXPORT_MAX_ACTIVITY_ROWS = ACP_SUPPORT_EXPORT_ROW_LIMIT
export type SupportRange = 'recent' | 'earliest'
const supportExportReadRetryDelays = [250, 500, 1_000, 2_000, 4_000, 8_000] as const
const stableSupportExportReadCodes = new Set([
  'dsh-acp/config',
  'dsh-acp/not-installed',
  'dsh-acp/auth-required',
  'dsh-acp/protocol-incompatible',
  'dsh-acp/user-rejected',
  'gateway/bad-request',
])

const safeAuditKinds = new Set([
  'binding',
  'permission',
  'reconciliation',
  'replay-assessment',
  'degradation',
  'session-fork',
  'filesystem',
  'terminal',
])

const safeRecoveryCauses = new Set([
  'cwd-changed',
  'profile-changed',
  'agent-changed',
  'protocol-changed',
  'capability-missing',
  'id-not-found',
  'load-failed',
  'replay-overflow',
  'replay-diverged',
  'dsh-log-diverged',
  'dsh-log-truncated',
  'binding-in-use',
  'binding-missing',
  'binding-outdated',
  'backend-conflict',
])
const safeRecoveryLocalStatuses = new Set(['finishing-tools', 'saving-results', 'storage-error'])

/** Bounded, content-free audit row for a user-selected ACP session. */
export interface AcpSupportAuditRow {
  readonly session: 'session-1'
  readonly sequence: number
  readonly time: number
  readonly kind: string
  readonly severity: AcpAuditTimelineEntry['severity']
  readonly category: AcpAuditTimelineEntry['category']
  readonly summaryCode: AcpAuditTimelineEntry['summaryCode']
  readonly status: string | null
}

/** Safe summary of one activity revision; tool text, paths, and raw ids are omitted. */
export interface AcpSupportActivityRow {
  readonly session: 'session-1'
  readonly activity: string
  readonly revision: number
  readonly time: number
  readonly kind: AcpActivityView['kind']
  readonly status: AcpActivityView['status']
}

export interface AcpSupportExport {
  /** Legacy snapshots start with the first retained record and omit this field. */
  readonly range?: 'recent'
  readonly schema: typeof ACP_SUPPORT_EXPORT_SCHEMA
  readonly schemaVersion: typeof ACP_SUPPORT_EXPORT_SCHEMA_VERSION
  readonly adapterVersion: string
  readonly captureStartedAt: number
  readonly exportedAt: number
  readonly runtimeHostVersion: null
  readonly sessionAlias: 'session-1'
  readonly recovery: {
    readonly status: 'available' | 'unavailable'
    readonly capturedAt: number
    readonly waitStage: AuditRecoverySnapshot['waitStage']
    readonly kind: AcpRecoveryView['kind'] | null
    readonly cause: string | null
    readonly localStatus: NonNullable<AcpRecoveryView['localStatus']> | null
    readonly updatedAt: number | null
  }
  readonly audit: {
    readonly snapshotHead: number
    readonly rows: readonly AcpSupportAuditRow[]
    readonly unreadableRecords: number
    readonly storedRecordsReachedHead: boolean
    readonly truncated: boolean
    readonly possibleHistoricalLoss: true
  }
  readonly activity: {
    readonly snapshotHead: number
    readonly rows: readonly AcpSupportActivityRow[]
    readonly unreadableRecords?: number
    readonly storedRecordsReachedHead: boolean
    readonly truncated: boolean
    readonly historicalLoss: 'unknown'
  }
  readonly unavailable: {
    readonly providerPromptTrace: true
    readonly providerUsage: true
    readonly nativeSessionLog: true
    readonly crossMemberCorrelation: true
  }
}

export class AcpSupportExportError extends Error {
  constructor(
    readonly code: 'unavailable' | 'invalid-page' | 'session-changed',
    readonly denied = false,
  ) {
    super(code)
    this.name = 'AcpSupportExportError'
  }
}

function assertCurrent(isCurrent: () => boolean, signal?: AbortSignal): void {
  if (signal?.aborted || !isCurrent()) throw new AcpSupportExportError('session-changed')
}

function valueOf<T>(result: {
  readonly ok: boolean
  readonly value?: T
  readonly error?: { readonly code?: string }
}): T {
  if (!result.ok) throw Object.assign(new Error('ACP support export read failed'), { code: result.error?.code })
  if (result.value === undefined) throw new AcpSupportExportError('invalid-page')
  return result.value
}

function stableReadFailure(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    stableSupportExportReadCodes.has(error.code)
  )
}

function waitForReadRetry(delayMs: number, isCurrent: () => boolean, signal?: AbortSignal): Promise<void> {
  assertCurrent(isCurrent, signal)
  return new Promise<void>((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    const finish = (failure?: AcpSupportExportError): void => {
      if (timer !== undefined) clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      if (failure === undefined) resolve()
      else reject(failure)
    }
    const abort = (): void => finish(new AcpSupportExportError('session-changed'))
    timer = setTimeout(() => {
      if (signal?.aborted || !isCurrent()) abort()
      else finish()
    }, delayMs)
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted || !isCurrent()) abort()
  })
}

// Gateway reads already sent may finish after cancellation. Release the
// exporter immediately and ignore any late reply, including a rejected one.
function readWhileActive<T>(read: () => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return read()
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(new AcpSupportExportError('session-changed'))
    if (signal.aborted) return abort()
    signal.addEventListener('abort', abort, { once: true })
    read()
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort))
  })
}

async function readPageWithRetry<T>(
  read: () => Promise<{ readonly ok: boolean; readonly value?: T; readonly error?: { readonly code?: string } }>,
  isCurrent: () => boolean,
  signal?: AbortSignal,
): Promise<T> {
  let attempt = 0
  while (true) {
    assertCurrent(isCurrent, signal)
    try {
      const result = await readWhileActive(read, signal)
      assertCurrent(isCurrent, signal)
      return valueOf(result)
    } catch (error) {
      assertCurrent(isCurrent, signal)
      if (error instanceof AcpSupportExportError && error.code !== 'unavailable') throw error
      if (auditAccessDenied(error)) throw new AcpSupportExportError('unavailable', true)
      const delay = supportExportReadRetryDelays[attempt]
      if (stableReadFailure(error) || delay === undefined) throw new AcpSupportExportError('unavailable')
      attempt++
      await waitForReadRetry(delay, isCurrent, signal)
    }
  }
}

function safeAuditRow(entry: AcpAuditTimelineEntry): AcpSupportAuditRow {
  return {
    session: 'session-1',
    sequence: entry.seq,
    time: entry.time,
    kind: safeAuditKinds.has(entry.kind) ? entry.kind : 'other',
    severity: entry.severity,
    category: entry.category,
    summaryCode: entry.summaryCode,
    status: entry.status !== null && Object.hasOwn(publicAuditStatusLabels, entry.status) ? entry.status : null,
  }
}

function safeActivityRow(entry: AcpActivityView): AcpSupportActivityRow {
  return {
    session: 'session-1',
    activity: `activity-${String(entry.activitySeq)}`,
    revision: entry.revisionSeq,
    time: entry.time,
    kind: entry.kind,
    status: entry.status,
  }
}

function safeRecovery(snapshot: AuditRecoverySnapshot | null, capturedAt: number): AcpSupportExport['recovery'] {
  if (!snapshot)
    return {
      status: 'unavailable',
      capturedAt,
      waitStage: 'unknown',
      kind: null,
      cause: null,
      localStatus: null,
      updatedAt: null,
    }
  const { recovery, waitStage } = snapshot
  return {
    status: 'available',
    waitStage,
    capturedAt,
    kind: recovery.kind,
    cause: recovery.cause !== null && safeRecoveryCauses.has(recovery.cause) ? recovery.cause : null,
    localStatus:
      recovery.localStatus !== undefined && safeRecoveryLocalStatuses.has(recovery.localStatus)
        ? recovery.localStatus
        : null,
    updatedAt: recovery.updatedAt,
  }
}

/** Read a fixed, bounded snapshot of safe ACP diagnostics for local preview/export. */
export async function collectAcpSupportExport(
  remote: Pick<AcpRemoteLike, 'auditTimeline' | 'activityPage' | 'recoverySnapshot'>,
  sessionId: string,
  adapterVersion: string,
  isCurrent: () => boolean = () => true,
  now: () => number = Date.now,
  signal?: AbortSignal,
  pendingHuman?: (sessionId: string) => object | undefined,
  range: SupportRange = 'earliest',
  canReadRecovery = true,
): Promise<AcpSupportExport> {
  const opening = { captureSnapshot: true, ...(range === 'recent' ? { recent: true } : {}) }
  let earlierAudit = false
  let earlierActivity = false
  assertCurrent(isCurrent, signal)
  const startedAt = now()
  const auditRows: AcpSupportAuditRow[] = []
  let auditCursor = 0
  let auditScannedRecords = 0
  let auditUnreadableRecords = 0
  let auditHead: number | undefined
  let auditComplete = false
  while (auditScannedRecords < ACP_SUPPORT_EXPORT_MAX_AUDIT_ROWS) {
    assertCurrent(isCurrent, signal)
    const request = {
      afterSeq: auditCursor,
      limit: Math.min(ACP_SUPPORT_EXPORT_PAGE_SIZE, ACP_SUPPORT_EXPORT_MAX_AUDIT_ROWS - auditScannedRecords),
      ...(auditHead === undefined ? opening : { snapshotHead: auditHead }),
    }
    const page = await readPageWithRetry(() => remote.auditTimeline(sessionId, request), isCurrent, signal)
    assertCurrent(isCurrent, signal)
    if (
      page.sessionId !== sessionId ||
      page.entries.length > ACP_SUPPORT_EXPORT_PAGE_SIZE ||
      page.scannedRecords === null ||
      page.scannedRecords > ACP_SUPPORT_EXPORT_PAGE_SIZE ||
      page.entries.length + page.unreadableRecords !== page.scannedRecords ||
      page.scannedThrough < auditCursor ||
      (page.hasMore && page.scannedRecords === 0)
    )
      throw new AcpSupportExportError('invalid-page')
    if (auditHead === undefined) {
      if (range === 'recent' && typeof page.omittedEarlier !== 'boolean')
        throw new AcpSupportExportError('invalid-page')
      earlierAudit = page.omittedEarlier === true
      auditHead = page.snapshotHead ?? undefined
    }
    if (auditHead === undefined || page.snapshotHead !== auditHead) throw new AcpSupportExportError('invalid-page')
    let previousAuditSeq = auditCursor
    for (const entry of page.entries) {
      if (entry.seq <= previousAuditSeq || entry.seq > auditHead || entry.seq > page.scannedThrough)
        throw new AcpSupportExportError('invalid-page')
      previousAuditSeq = entry.seq
      if (auditRows.length < ACP_SUPPORT_EXPORT_MAX_AUDIT_ROWS) auditRows.push(safeAuditRow(entry))
    }
    auditScannedRecords += page.scannedRecords
    auditUnreadableRecords += page.unreadableRecords
    if (page.scannedThrough > auditHead) throw new AcpSupportExportError('invalid-page')
    if (!page.hasMore) {
      auditCursor = page.scannedThrough
      auditComplete = true
      break
    }
    if (page.nextCursor === null || page.nextCursor !== page.scannedThrough || page.nextCursor <= auditCursor)
      throw new AcpSupportExportError('invalid-page')
    if (page.nextCursor > auditHead) throw new AcpSupportExportError('invalid-page')
    auditCursor = page.nextCursor
  }

  const activityRows: AcpSupportActivityRow[] = []
  let activityCursor = 0
  let activityPages = 0
  let activityUnreadableRecords = 0
  let activityHead: number | undefined
  let activityComplete = false
  const maxActivityPages = Math.ceil(ACP_SUPPORT_EXPORT_MAX_ACTIVITY_ROWS / ACP_SUPPORT_EXPORT_PAGE_SIZE)
  while (activityRows.length < ACP_SUPPORT_EXPORT_MAX_ACTIVITY_ROWS && activityPages < maxActivityPages) {
    assertCurrent(isCurrent, signal)
    const request = {
      afterRevision: activityCursor,
      limit: ACP_SUPPORT_EXPORT_PAGE_SIZE,
      ...(activityHead === undefined ? opening : { snapshotHead: activityHead }),
    }
    const page = await readPageWithRetry(() => remote.activityPage(sessionId, request), isCurrent, signal)
    assertCurrent(isCurrent, signal)
    activityPages += 1
    const skipped = page.unreadableRecords ?? 0
    if (
      page.sessionId !== sessionId ||
      !Number.isSafeInteger(skipped) ||
      skipped < 0 ||
      page.activities.length + skipped > ACP_SUPPORT_EXPORT_PAGE_SIZE
    )
      throw new AcpSupportExportError('invalid-page')
    activityUnreadableRecords += skipped
    if (activityHead === undefined) {
      if (range === 'recent' && typeof page.omittedEarlier !== 'boolean')
        throw new AcpSupportExportError('invalid-page')
      earlierActivity = page.omittedEarlier === true
      activityHead = page.head
    }
    if (activityHead === undefined || page.head !== activityHead) throw new AcpSupportExportError('invalid-page')
    let previousActivityRevision = activityCursor
    for (const entry of page.activities) {
      if (entry.revisionSeq <= previousActivityRevision || entry.revisionSeq > activityHead)
        throw new AcpSupportExportError('invalid-page')
      previousActivityRevision = entry.revisionSeq
      if (activityRows.length < ACP_SUPPORT_EXPORT_MAX_ACTIVITY_ROWS) activityRows.push(safeActivityRow(entry))
    }
    if (!page.hasMore) {
      activityComplete = true
      break
    }
    if (page.nextCursor === null || page.nextCursor <= activityCursor || page.nextCursor < previousActivityRevision)
      throw new AcpSupportExportError('invalid-page')
    if (page.nextCursor > activityHead) throw new AcpSupportExportError('invalid-page')
    activityCursor = page.nextCursor
  }

  assertCurrent(isCurrent, signal)
  const recoveryCapturedAt = now()
  const recoverySnapshot = canReadRecovery
    ? await readWhileActive(() => readAuditRecovery(remote, sessionId, pendingHuman), signal)
    : null
  assertCurrent(isCurrent, signal)
  const recovery = safeRecovery(recoverySnapshot, recoveryCapturedAt)
  const exportedAt = now()
  const fixedAuditHead = auditHead ?? 0
  const fixedActivityHead = activityHead ?? 0
  return {
    ...(range === 'recent' ? { range } : {}),
    schema: ACP_SUPPORT_EXPORT_SCHEMA,
    schemaVersion: ACP_SUPPORT_EXPORT_SCHEMA_VERSION,
    adapterVersion,
    captureStartedAt: startedAt,
    exportedAt,
    runtimeHostVersion: null,
    sessionAlias: 'session-1',
    recovery,
    audit: {
      snapshotHead: fixedAuditHead,
      rows: auditRows,
      unreadableRecords: auditUnreadableRecords,
      storedRecordsReachedHead: auditComplete && auditCursor >= fixedAuditHead,
      truncated: earlierAudit || !auditComplete,
      possibleHistoricalLoss: true,
    },
    activity: {
      snapshotHead: fixedActivityHead,
      rows: activityRows,
      ...(activityUnreadableRecords ? { unreadableRecords: activityUnreadableRecords } : {}),
      storedRecordsReachedHead: activityComplete && (activityRows.at(-1)?.revision ?? 0) >= fixedActivityHead,
      truncated: earlierActivity || !activityComplete,
      historicalLoss: 'unknown',
    },
    unavailable: {
      providerPromptTrace: true,
      providerUsage: true,
      nativeSessionLog: true,
      crossMemberCorrelation: true,
    },
  }
}

/** JSON filename does not contain the host session id. */
function acpSupportExportFilename(at: number): string {
  return `dsh-acp-diagnostics-${new Date(at).toISOString().replace(/[:.]/gu, '-')}.json`
}

/** Start a local browser download in response to the user's explicit export action. */
export function downloadAcpSupportExport(value: AcpSupportExport): void {
  const url = URL.createObjectURL(new Blob([`${JSON.stringify(value, null, 2)}\n`], { type: 'application/json' }))
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = acpSupportExportFilename(value.exportedAt)
  anchor.click()
  setTimeout(() => URL.revokeObjectURL(url), 0)
}
