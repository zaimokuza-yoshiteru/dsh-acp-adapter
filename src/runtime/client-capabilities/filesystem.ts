/// <reference types="node" />

import fs from 'node:fs'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import type * as acp from '@agentclientprotocol/sdk'

const ACP_FS_MAX_BYTES = 8 * 1024 * 1024
export const ACP_FS_MAX_LINES = 20_000
const ACP_FS_MAX_LINE = 1_000_000
const ACP_FS_DEFAULT_TIMEOUT_MS = 30_000

/** Stable, content-free reason codes for failed filesystem requests. */
export type AcpFileAuditReason =
  | 'invalid-path'
  | 'not-regular-file'
  | 'file-too-large'
  | 'io-error'
  | 'invalid-utf8'
  | 'line-limit-exceeded'
  | 'invalid-line'
  | 'invalid-limit'
  | 'aborted'
  | 'timeout'
  | 'concurrent-change'
  | 'content-too-large'
  | 'invalid-content'

/** An adapter refusal whose audit identity is independent of its display text. */
class AcpFileFailure extends Error {
  constructor(
    readonly reason: AcpFileAuditReason,
    message: string,
  ) {
    super(message)
    this.name = 'AcpFileFailure'
  }
}

export interface AcpFileOperationAudit {
  readonly operation: 'read' | 'write'
  readonly path: string
  readonly bytes: number
  readonly beforeHash: string | null
  readonly afterHash: string | null
  readonly outcome: 'ok' | 'error' | 'aborted' | 'timeout' | 'concurrent-change'
  readonly acpSessionId: string
  readonly profileId: string
  /** Present for diagnostics on failed requests; never contains file content or OS error text. */
  readonly reason?: AcpFileAuditReason
  /** Original ACP read window, when supplied and representable as a safe integer. */
  readonly line?: number
  readonly limit?: number
}

/** One successful, untruncated line window, starting at a 1-based offset. */
export interface FileReadPage {
  offset: number
  count: number
  total: number
}

export interface AcpFileObservations {
  /** undefined means unseen, null means absent, false requires a full read in this interface. */
  get(sessionId: string, path: string, requested?: string): string | null | false | undefined
  set(
    sessionId: string,
    path: string,
    hash: string | null | false,
    requested?: string,
    read?: boolean | FileReadPage,
  ): void
}

export interface AcpFileSystemOptions {
  readonly observations?: AcpFileObservations
  readonly profileId: string
  readonly signal?: AbortSignal
  readonly audit?: (event: AcpFileOperationAudit) => void | Promise<void>
  /** Warning sink for an audit failure after the file operation already happened. */
  readonly onAuditError?: (error: unknown, event: AcpFileOperationAudit) => void | Promise<void>
  readonly maxBytes?: number
  /** Per-request wall clock budget; system calls are raced, not magically cancelled. */
  readonly timeoutMs?: number
  /** Narrow fault-injection seam for deterministic IO deadline tests. */
  readonly io?: {
    readonly beforeRead?: () => Promise<void>
    readonly beforeWrite?: () => Promise<void>
    readonly open?: typeof fs.promises.open
    readonly writeFile?: typeof fs.promises.writeFile
    readonly rename?: typeof fs.promises.rename
  }
}

export interface AcpFileSystemHandlers {
  readonly readTextFile: (params: acp.ReadTextFileRequest, purpose?: 'internal') => Promise<acp.ReadTextFileResponse>
  readonly writeTextFile: (params: acp.WriteTextFileRequest) => Promise<acp.WriteTextFileResponse>
  /** Abort in-flight operations when the ACP connection/session is disposed. */
  readonly dispose: () => void
}

function assertPath(value: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.includes('\0'))
    throw new AcpFileFailure('invalid-path', 'ACP fs: path must be a non-empty absolute path without NUL')
  if (!path.isAbsolute(value)) throw new AcpFileFailure('invalid-path', 'ACP fs: path must be absolute')
  if (process.platform === 'win32') return path.normalize(value)
  // POSIX resolves .. after following directory symlinks. Keep that order
  // and never let normalization turn a directory request into a file write.
  if (value.endsWith('/.') || value.endsWith('/..'))
    throw new AcpFileFailure('not-regular-file', 'ACP fs: target is not a regular file')
  return value
}

function assertNotAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Error('ACP fs operation aborted')
}

/**
 * Bounds the host wait even when a Node filesystem promise itself has no
 * cancellation primitive. The underlying syscall may finish later; callers
 * discard its late response. A rename that already committed in the OS cannot
 * be rolled back by this race, so the next operation re-reads disk truth.
 */
async function abortable<T>(operation: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (signal === undefined) return await operation
  if (signal.aborted) {
    void operation.catch(() => undefined)
    assertNotAborted(signal)
  }
  let onAbort: (() => void) | undefined
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(new Error('ACP fs operation aborted'))
    signal.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([operation, aborted])
  } finally {
    if (onAbort !== undefined) signal.removeEventListener('abort', onAbort)
  }
}

function hash(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex')
}

function decode(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes)
}

function abortOutcome(signal: AbortSignal, timeoutSignal: AbortSignal): 'aborted' | 'timeout' {
  return timeoutSignal.aborted ? 'timeout' : signal.aborted ? 'aborted' : 'aborted'
}

function safeWindowNumber(value: number | null | undefined): number | undefined {
  return value !== null && value !== undefined && Number.isSafeInteger(value) ? value : undefined
}

/** Hash old content without retaining file-sized buffers; cancellation closes the stream. */
async function hashFile(target: string, signal: AbortSignal): Promise<string> {
  signal.throwIfAborted()
  // Non-truncating r+ also checks write access to the original file. A
  // writable parent alone can otherwise allow replacement by rename.
  const stream = fs.createReadStream(target, { flags: 'r+', highWaterMark: 64 * 1024, signal })
  try {
    const digest = createHash('sha256')
    for await (const chunk of stream) digest.update(chunk as Buffer)
    signal.throwIfAborted()
    return digest.digest('hex')
  } finally {
    stream.destroy()
  }
}

function readWindowFields(params: acp.ReadTextFileRequest): { readonly line?: number; readonly limit?: number } {
  const line = safeWindowNumber(params.line)
  const limit = safeWindowNumber(params.limit)
  return { ...(line === undefined ? {} : { line }), ...(limit === undefined ? {} : { limit }) }
}

function readFailureReason(error: unknown, signal: AbortSignal, timeoutSignal: AbortSignal): AcpFileAuditReason {
  if (timeoutSignal.aborted) return 'timeout'
  if (signal.aborted) return 'aborted'
  return error instanceof AcpFileFailure ? error.reason : 'io-error'
}

async function emitRead(
  options: AcpFileSystemOptions,
  params: acp.ReadTextFileRequest,
  event: AcpFileOperationAudit,
  completed = false,
): Promise<void> {
  const enriched = { ...event, ...readWindowFields(params) }
  if (completed) await emitCompleted(options, enriched)
  else await emit(options.audit, enriched)
}

function checkReadWindow(
  text: string,
  line: number | null | undefined,
  limit: number | null | undefined,
): { result: string; read: boolean | FileReadPage } {
  // ACP v1 permits zero for both fields. A zero line is treated as the first
  // line (the same compatibility behavior used by the reference clients),
  // while a zero limit intentionally returns an empty window.
  if (line !== undefined && line !== null && (!Number.isSafeInteger(line) || line < 0))
    throw new AcpFileFailure('invalid-line', 'ACP fs: line must be a safe non-negative integer')
  // Some ACP agents send a very large sentinel limit. It is accepted while
  // the requested window fits the host's maximum; a window that would have to
  // be cut is refused below, never returned as a silently shortened file.
  if (limit !== undefined && limit !== null && (!Number.isSafeInteger(limit) || limit < 0))
    throw new AcpFileFailure('invalid-limit', 'ACP fs: limit must be a safe non-negative integer')
  if (line == null && limit == null) return { result: text, read: true }
  if (limit === 0) return { result: '', read: false }
  const rows = text.split('\n')
  const start = line === undefined || line === null ? 0 : Math.max(0, line - 1)
  if (start >= rows.length) return { result: '', read: false }
  if (limit !== undefined && limit !== null && limit > ACP_FS_MAX_LINES && rows.length - start > ACP_FS_MAX_LINES)
    throw new AcpFileFailure('line-limit-exceeded', 'line limits exceeded')
  const page = rows.slice(start, limit == null ? undefined : start + limit)
  return { result: page.join('\n'), read: { offset: start + 1, count: page.length, total: rows.length } }
}

async function emit(
  audit: ((event: AcpFileOperationAudit) => void | Promise<void>) | undefined,
  event: AcpFileOperationAudit,
): Promise<void> {
  if (audit !== undefined) await audit(event)
}

async function emitCompleted(options: AcpFileSystemOptions, event: AcpFileOperationAudit): Promise<void> {
  try {
    await emit(options.audit, event)
  } catch (error: unknown) {
    // A successful read/rename is a fact about the filesystem. Do not turn an
    // audit sink outage into a retriable ACP operation with the opposite meaning.
    try {
      await options.onAuditError?.(error, event)
    } catch {
      /* warning sinks are best effort */
    }
  }
}

// DSH's local FS serializes its own mutations, but ACP uses a separate writer.
// A second publication must fail before either side can pass its final check.
// This is scoped to this plugin instance. External editors don't share the lock.
const publishing = new Set<string>()

export function reserveLocalFileMutation(resolved: string): () => void {
  if (publishing.has(resolved)) throw changedFile()
  publishing.add(resolved)
  return () => publishing.delete(resolved)
}

function changedFile(): AcpFileFailure {
  return new AcpFileFailure(
    'concurrent-change',
    'concurrent file change. Read the current file again and merge your changes before retrying.',
  )
}

function unchangedTarget(before: fs.BigIntStats, current: fs.BigIntStats): boolean {
  return (
    current.dev === before.dev &&
    current.ino === before.ino &&
    current.mode === before.mode &&
    current.size === before.size &&
    current.ctimeNs === before.ctimeNs &&
    current.mtimeNs === before.mtimeNs
  )
}

async function createStage(parent: string) {
  const directory = await fs.promises.mkdtemp(path.join(parent, '.dsh-acp-'))
  const stat = await fs.promises.lstat(directory, { bigint: true })
  if (!stat.isDirectory()) throw changedFile()
  const temp = path.join(directory, randomUUID() + '.tmp')
  async function checkDirectory() {
    const current = await fs.promises.lstat(directory, { bigint: true })
    if (!current.isDirectory() || current.dev !== stat.dev || current.ino !== stat.ino) throw changedFile()
  }
  async function remove(writing: Promise<void> | undefined, renamed: boolean) {
    // Let a cancelled write finish before removing its partial output. A
    // failed exclusive open never owned the conflicting directory entry.
    if (writing) {
      try {
        await writing
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code === 'EEXIST') return
      }
    }
    await checkDirectory()
    if (writing && !renamed) await fs.promises.rm(temp, { force: true })
    // Leave unrelated entries alone even if another process added them.
    await fs.promises.rmdir(directory)
  }
  return { temp, checkDirectory, remove }
}

/** Share versions across aliases, but remember where each requested path led.
 * A preview can establish a baseline, never replace one or approve a redirect. */
export class FileObservationStore<Value> {
  private readonly versions = new Map<string, Value>()
  private readonly targets = new Map<string, string>()
  // Hold just one contiguous prefix per target. A gap never grants a new baseline.
  private readonly prefixes = new Map<string, { requested: string; value: Value; through: number; total: number }>()

  protected sameVersion(left: Value, right: Value): boolean {
    return left === right
  }

  get(scope: string | undefined, resolved: string, requested = resolved): Value | false | undefined {
    const previous = this.targets.get(JSON.stringify([scope, requested]))
    if (previous !== undefined && previous !== resolved) return false
    return this.versions.get(JSON.stringify([scope, resolved]))
  }

  set(
    scope: string | undefined,
    resolved: string,
    value: Value,
    requested = resolved,
    read: boolean | FileReadPage = true,
    allowPreview = true,
  ): void {
    const name = JSON.stringify([scope, requested])
    const key = JSON.stringify([scope, resolved])
    let full = read === true
    if (typeof read === 'object') {
      const previous = this.prefixes.get(key)
      const prefix =
        previous?.requested === requested && previous.total === read.total && this.sameVersion(previous.value, value)
          ? previous.through
          : 0
      const through = read.offset <= prefix + 1 ? Math.max(prefix, read.offset - 1 + read.count) : prefix
      full = through === read.total
      if (through && !full) this.prefixes.set(key, { requested, value, through, total: read.total })
      else this.prefixes.delete(key)
    } else if (full) this.prefixes.delete(key)
    if (!full && !allowPreview) return
    if (full || !this.targets.has(name)) this.targets.set(name, resolved)
    if (full || !this.versions.has(key)) this.versions.set(key, value)
  }
}

// Match DSH's identity for a missing file, even when several directories
// under a workspace alias don't exist yet.
async function missingFilePath(target: string, signal: AbortSignal): Promise<string | undefined> {
  const missing = [path.basename(target)]
  let ancestor = path.dirname(target)
  while (!signal.aborted) {
    try {
      const real = await abortable(fs.promises.realpath(ancestor), signal)
      if (missing.includes('..')) return undefined
      return path.join(real, ...missing)
    } catch (error: unknown) {
      const parent = path.dirname(ancestor)
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === ancestor) break
      missing.unshift(path.basename(ancestor))
      ancestor = parent
    }
  }
  return undefined
}

/** Reconnects in the same runtime retain observations only for the same ACP session. */
export function createAcpFileSystemFactory(options: AcpFileSystemOptions): () => AcpFileSystemHandlers {
  const observations = options.observations ?? new FileObservationStore<string | null | false>()
  return () => createAcpFileSystemHandlers({ ...options, observations })
}

/** Native Agent Access file handlers. There is no workspace allow-list here by design. */
export function createAcpFileSystemHandlers(options: AcpFileSystemOptions): AcpFileSystemHandlers {
  const versions = options.observations ?? new FileObservationStore<string | null | false>()
  const maxBytes = options.maxBytes ?? ACP_FS_MAX_BYTES
  const lifecycle = new AbortController()
  const signal = options.signal === undefined ? lifecycle.signal : AbortSignal.any([options.signal, lifecycle.signal])
  const timeoutMs = options.timeoutMs ?? ACP_FS_DEFAULT_TIMEOUT_MS
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('ACP fs: timeoutMs must be positive')
  if (!Number.isInteger(maxBytes) || maxBytes < 1) throw new TypeError('ACP fs: maxBytes must be positive')
  const writeFile = options.io?.writeFile ?? fs.promises.writeFile
  const openFile = options.io?.open ?? fs.promises.open
  const rename = options.io?.rename ?? fs.promises.rename
  const readTextFile = async (
    params: acp.ReadTextFileRequest,
    purpose?: 'internal',
  ): Promise<acp.ReadTextFileResponse> => {
    const internal = purpose === 'internal'
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const requestSignal = AbortSignal.any([signal, timeoutSignal])
    const auditPath = typeof params.path === 'string' ? params.path : String(params.path)
    let target = auditPath
    let resolved: string
    let handle: fs.promises.FileHandle | undefined
    let bytes = Buffer.alloc(0)
    try {
      target = assertPath(params.path)
      assertNotAborted(requestSignal)
      if (options.io?.beforeRead !== undefined) await abortable(options.io.beforeRead(), requestSignal)
      try {
        resolved = await abortable(fs.promises.realpath(target), requestSignal)
      } catch (error: unknown) {
        // Only a missing path during resolution is evidence of absence. A
        // failed open, bad range, cancellation or audit error is not.
        if ((error as NodeJS.ErrnoException).code === 'ENOENT' && !requestSignal.aborted) {
          const missing = await missingFilePath(target, requestSignal)
          if (missing && !requestSignal.aborted) versions.set(params.sessionId, missing, null, target, !internal)
        }
        throw error
      }
      // Prefer stat before open to avoid blocking libuv worker threads on FIFOs and
      // other non-regular files. Keep the post-open stat as a TOCTOU defense.
      const pre = await abortable(fs.promises.stat(resolved), requestSignal)
      if (!pre.isFile()) throw new AcpFileFailure('not-regular-file', 'target is not a regular file')
      const opening = openFile(resolved, 'r')
      try {
        handle = await abortable(opening, requestSignal)
      } catch (error: unknown) {
        if (requestSignal.aborted) {
          void opening.then((lateHandle) => lateHandle.close()).catch(() => undefined)
        }
        throw error
      }
      const stat = await abortable(handle.stat(), requestSignal)
      if (!stat.isFile()) throw new AcpFileFailure('not-regular-file', 'target is not a regular file')
      if (stat.size > maxBytes) throw new AcpFileFailure('file-too-large', `file exceeds ${String(maxBytes)} bytes`)
      bytes = Buffer.alloc(stat.size)
      let offset = 0
      while (offset < bytes.length) {
        const read = await abortable(handle.read(bytes, offset, bytes.length - offset, offset), requestSignal)
        if (read.bytesRead === 0) break
        offset += read.bytesRead
      }
      if (offset !== bytes.length) bytes = bytes.subarray(0, offset)
    } catch (error: unknown) {
      await emitRead(options, params, {
        operation: 'read',
        path: target,
        bytes: 0,
        beforeHash: null,
        afterHash: null,
        outcome: requestSignal.aborted ? abortOutcome(requestSignal, timeoutSignal) : 'error',
        acpSessionId: params.sessionId,
        profileId: options.profileId,
        reason: readFailureReason(error, requestSignal, timeoutSignal),
      })
      throw new Error(
        `ACP fs/read_text_file failed for ${target}: ${error instanceof Error ? error.message : String(error)}`,
      )
    } finally {
      if (handle !== undefined) {
        if (requestSignal.aborted) void handle.close().catch(() => {})
        else await handle.close().catch(() => {})
      }
    }
    const beforeHash = hash(bytes)
    let content: string
    try {
      content = decode(bytes)
    } catch {
      await emitRead(options, params, {
        operation: 'read',
        path: target,
        bytes: bytes.byteLength,
        beforeHash,
        afterHash: null,
        outcome: 'error',
        acpSessionId: params.sessionId,
        profileId: options.profileId,
        reason: 'invalid-utf8',
      })
      throw new Error(`ACP fs/read_text_file refused ${target}: content is not valid UTF-8`)
    }
    try {
      const { result, read } = checkReadWindow(content, params.line, params.limit)
      const lines = result.split('\n')
      if (lines.length > ACP_FS_MAX_LINES || lines.some((row) => row.length > ACP_FS_MAX_LINE)) {
        throw new AcpFileFailure('line-limit-exceeded', 'line limits exceeded')
      }
      // Remember the bytes read, not a new snapshot taken when a later write arrives.
      // A preview may establish a baseline but must not clear an existing conflict.
      assertNotAborted(requestSignal)
      // An edit's preflight must never replace what the model saw. When
      // nothing was seen, require a separate read before replacing this file.
      versions.set(params.sessionId, resolved, internal ? false : beforeHash, target, !internal && read)
      await emitRead(
        options,
        params,
        {
          operation: 'read',
          path: target,
          bytes: Buffer.byteLength(result),
          beforeHash,
          afterHash: beforeHash,
          outcome: 'ok',
          acpSessionId: params.sessionId,
          profileId: options.profileId,
        },
        true,
      )
      return { content: result }
    } catch (error: unknown) {
      await emitRead(options, params, {
        operation: 'read',
        path: target,
        bytes: bytes.byteLength,
        beforeHash,
        afterHash: null,
        outcome: requestSignal.aborted ? abortOutcome(requestSignal, timeoutSignal) : 'error',
        acpSessionId: params.sessionId,
        profileId: options.profileId,
        reason: readFailureReason(error, requestSignal, timeoutSignal),
      })
      const message = error instanceof Error ? error.message : String(error)
      throw new Error(`ACP fs/read_text_file refused ${target}: ${message}`)
    }
  }

  const writeTextFile = async (params: acp.WriteTextFileRequest): Promise<acp.WriteTextFileResponse> => {
    const timeoutSignal = AbortSignal.timeout(timeoutMs)
    const requestSignal = AbortSignal.any([signal, timeoutSignal])
    const auditPath = typeof params.path === 'string' ? params.path : String(params.path)
    let target = auditPath
    let bytes = new Uint8Array(0)
    try {
      target = assertPath(params.path)
      assertNotAborted(requestSignal)
      if (options.io?.beforeWrite !== undefined) await abortable(options.io.beforeWrite(), requestSignal)
      if (typeof params.content !== 'string' || params.content.length > maxBytes)
        throw new Error(`content exceeds ${String(maxBytes)} bytes`)
      bytes = new TextEncoder().encode(params.content)
      if (bytes.byteLength > maxBytes) throw new Error(`UTF-8 content exceeds ${String(maxBytes)} bytes`)
    } catch (error: unknown) {
      await emit(options.audit, {
        operation: 'write',
        path: target,
        bytes: bytes.byteLength,
        beforeHash: null,
        afterHash: null,
        outcome: requestSignal.aborted ? abortOutcome(requestSignal, timeoutSignal) : 'error',
        acpSessionId: params.sessionId,
        profileId: options.profileId,
      })
      throw new Error(
        `ACP fs/write_text_file refused ${target}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
    const parent = path.dirname(target)
    let beforeHash: string | null = null
    let creatingStage: ReturnType<typeof createStage> | undefined
    let writing: Promise<void> | undefined
    const cleanup = (renamed = false) => {
      if (!creatingStage) return
      const removing = creatingStage.then((stage) => stage.remove(writing, renamed))
      return abortable(removing, requestSignal).catch(() => {})
    }
    try {
      // Stage, publish and clean up in the same directory even if the user
      // repoints a workspace symlink. Never follow a final symlink to publish.
      if (target.endsWith(path.sep)) throw new Error('target is not a regular file')
      const directory = await abortable(fs.promises.realpath(parent), requestSignal)
      const destination = path.join(directory, path.basename(target))
      const stat = await abortable(fs.promises.lstat(destination, { bigint: true }), requestSignal).catch(
        (error: unknown) => {
          if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined
          throw error
        },
      )
      let resolved = destination
      if (stat) {
        if (stat.isSymbolicLink()) throw new Error('symlink targets are not replaceable')
        if (!stat.isFile()) throw new Error('target is not a regular file')
        // Respect read-only bits even when the current user can override them.
        if ((stat.mode & 0o222n) === 0n) throw new Error('target is read-only')
        resolved = await abortable(fs.promises.realpath(destination), requestSignal)
        beforeHash = await hashFile(destination, requestSignal)
      }
      const expected = versions.get(params.sessionId, resolved, target)
      if (expected === false)
        throw new AcpFileFailure(
          'concurrent-change',
          'The current file has no confirmed read for this session and tool. Read the entire file separately with fs/read_text_file and merge the changes before retrying.',
        )
      if (expected !== undefined && expected !== beforeHash) throw changedFile()
      // The private sibling keeps replacement bytes inaccessible while their
      // final POSIX mode is applied and the original is checked for changes.
      creatingStage = createStage(directory)
      const { temp, checkDirectory } = await abortable(creatingStage, requestSignal)
      writing = writeFile(temp, bytes, { flag: 'wx', mode: 0o600 })
      await abortable(writing, requestSignal)
      await abortable(checkDirectory(), requestSignal)
      // ACP creates private files independently of the DSH write tool.
      // Never transfer set-ID or sticky bits to Agent-provided contents.
      await abortable(fs.promises.chmod(temp, stat ? Number(stat.mode & 0o777n) : 0o600), requestSignal)
      const release = reserveLocalFileMutation(resolved)
      let pending: Promise<void> | undefined
      try {
        if (!stat) {
          if ((await abortable(fs.promises.realpath(parent), requestSignal)) !== directory) throw changedFile()
          assertNotAborted(requestSignal)
          if (versions.get(params.sessionId, resolved, target) !== expected) throw changedFile()
          // A hard link cannot overwrite a file another process just created.
          pending = fs.promises.link(temp, destination)
        } else {
          const current = await abortable(fs.promises.lstat(destination, { bigint: true }), requestSignal)
          if (!unchangedTarget(stat, current) || (await hashFile(destination, requestSignal)) !== beforeHash)
            throw changedFile()
          await abortable(checkDirectory(), requestSignal)
          // A save by rename leaves an open stream reading the old inode.
          // Also catch edits to bytes the stream already passed.
          if ((await abortable(fs.promises.realpath(parent), requestSignal)) !== directory) throw changedFile()
          const latest = await abortable(fs.promises.lstat(destination, { bigint: true }), requestSignal)
          if (!unchangedTarget(stat, latest)) throw changedFile()
          assertNotAborted(requestSignal)
          if (versions.get(params.sessionId, resolved, target) !== expected) throw changedFile()
          pending = rename(temp, destination)
        }
        // Aborting the wait does not cancel an OS rename or link.
        await abortable(pending.finally(release), requestSignal)
      } catch (error: unknown) {
        if (!pending) release()
        if ((error as NodeJS.ErrnoException).code === (beforeHash === null ? 'EEXIST' : 'ENOENT')) throw changedFile()
        throw error
      }
      // Publication is committed. Cleanup failure must not invite a retry.
      const afterHash = hash(bytes)
      versions.set(params.sessionId, resolved, afterHash, target)
      await cleanup(stat !== undefined)
      await emitCompleted(options, {
        operation: 'write',
        path: target,
        bytes: bytes.byteLength,
        beforeHash,
        afterHash,
        outcome: 'ok',
        acpSessionId: params.sessionId,
        profileId: options.profileId,
      })
      return {}
    } catch (error: unknown) {
      await cleanup()
      const concurrent = error instanceof AcpFileFailure && error.reason === 'concurrent-change'
      await emit(options.audit, {
        ...(concurrent && { reason: 'concurrent-change' as const }),
        operation: 'write',
        path: target,
        bytes: bytes.byteLength,
        beforeHash,
        afterHash: null,
        outcome: requestSignal.aborted
          ? abortOutcome(requestSignal, timeoutSignal)
          : concurrent
            ? 'concurrent-change'
            : 'error',
        acpSessionId: params.sessionId,
        profileId: options.profileId,
      })
      throw new Error(
        `ACP fs/write_text_file failed for ${target}: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  return { readTextFile, writeTextFile, dispose: () => lifecycle.abort() }
}
