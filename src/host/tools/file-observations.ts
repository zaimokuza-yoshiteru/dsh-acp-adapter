import type { Context } from '@deepseek-ai/cordis'
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolBatchResult, ToolExecution } from '@deepseek-ai/dsh-tools'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import {
  FileObservationStore,
  reserveLocalFileMutation,
  type AcpFileObservations,
  type FileReadPage,
} from '../../runtime/client-capabilities/filesystem.ts'
import { isProgramTool } from './program-call-receipts.ts'

// DSH file versions are opaque and belong to the execution host. Do not stat
// a local path on behalf of a sandboxed or remote tool.
type Version = FsObservation | { kind: 'acp'; owner: symbol; sessionId: string; hash: string | false }
class SessionFiles extends FileObservationStore<Version> {
  restored?: boolean

  protected override sameVersion(left: Version, right: Version): boolean {
    if (left.kind === 'present') return right.kind === 'present' && left.version === right.version
    return (
      left.kind === 'acp' &&
      right.kind === 'acp' &&
      left.owner === right.owner &&
      left.sessionId === right.sessionId &&
      left.hash === right.hash
    )
  }
}
const observations = new WeakMap<object, SessionFiles>()

function versionsFor(session: object) {
  let versions = observations.get(session)
  if (!versions) {
    versions = new SessionFiles()
    observations.set(session, versions)
  }
  return versions
}

/** Only the first dispatch for this live owner can be a cold start.
 * A durable binding or fork restores Agent memory without our file versions. */
export function beginFileSession(session: object, inheritedContext: boolean): void {
  versionsFor(session).restored ??= inheritedContext
}

// Both APIs use canonical local paths. A DSH version is opaque, so a change of
// interface needs a complete read before the writer can use its own guard.
export function localFileObservations(session: object): AcpFileObservations {
  const versions = versionsFor(session)
  const owner = Symbol()
  return {
    get(sessionId, path, requested) {
      const seen = versions.get(undefined, path, requested)
      if (seen === undefined && versions.restored) return null
      if (!seen) return seen
      if (seen.kind === 'absent') return null
      return seen.kind === 'acp' && seen.owner === owner && seen.sessionId === sessionId && seen.hash
    },
    set(sessionId, path, hash, requested, read) {
      versions.set(
        undefined,
        path,
        hash === null ? { kind: 'absent' } : { kind: 'acp', owner, sessionId, hash },
        requested,
        read,
        !versions.restored || typeof hash !== 'string',
      )
    },
  }
}

function readPage(value: unknown): FileReadPage | false {
  const window = plainToolRecord(value)
  if (!window) return false
  const { offset, lines, totalLines } = window
  if (
    typeof offset !== 'number' ||
    !Number.isSafeInteger(offset) ||
    offset < 1 ||
    typeof totalLines !== 'number' ||
    !Number.isSafeInteger(totalLines) ||
    !Array.isArray(lines) ||
    offset - 1 + lines.length > totalLines
  )
    return false
  for (let index = 0; index < lines.length; index++) {
    const row = plainToolRecord(lines[index])
    if (
      row?.number !== index + offset ||
      typeof row.text !== 'string' ||
      /\.\.\. \(line truncated to \d+ chars\)$/.test(row.text)
    )
      return false
  }
  return { offset, count: lines.length, total: totalLines }
}

/** The default DSH bundle has no observation policy. Supply an in-lock
 * precondition only for our own calls, and never weaken another policy. */
export async function withFileObservations(
  ctx: Context,
  session: object,
  callId: string,
  name: string,
  args: Record<string, unknown>,
  execute: () => Promise<ToolBatchResult>,
): Promise<ToolBatchResult> {
  const program = isProgramTool(name)
  if (!program && !['read', 'write', 'edit', 'apply_patch', 'str_replace_editor'].includes(name)) return execute()
  const versions = versionsFor(session)
  const editorView = name === 'str_replace_editor' && args.command === 'view'
  const reading = name === 'read' || editorView
  const ownExecution = (actor: object | undefined) => {
    const exec = actor as ToolExecution | undefined
    return exec &&
      (exec.callId === callId || (program && exec.rootCallId === callId)) &&
      exec.agent?.session === session
      ? exec
      : undefined
  }
  // PTC can issue several reads of the same file in one program. Pair each
  // observation with its own result before the next child can write.
  const reads = new WeakMap<object, { target: FsTarget; value: FsObservation }>()
  // Reserve at mutation intent, after tool approval. A patch may visit the
  // same key repeatedly. Each PTC child releases its own keys at completion.
  const mutations = new Map<object, Map<string, () => void>>()
  const release = (exec: object) => {
    mutations.get(exec)?.forEach((unlock) => unlock())
    mutations.delete(exec)
  }
  let active = true
  const remove: (() => void)[] = []
  try {
    remove.push(
      ctx.on('fs/observed', (target, value, actor) => {
        const exec = ownExecution(actor)
        if (!exec) return
        const view = exec.name === 'str_replace_editor' && plainToolRecord(exec.arguments)?.command === 'view'
        if (exec.name === 'read' || view) {
          // A preview after restart cannot prove the Agent saw the rest of the file.
          if (!versions.restored || value.kind === 'absent')
            versions.set(exec.host?.id, target.targetKey, value, target.displayPath, value.kind === 'absent')
          if (value.kind === 'present') reads.set(exec, { target, value })
        } else if (
          exec.name === 'apply_patch' ||
          (value.kind === 'present' && ['write', 'edit', 'str_replace_editor'].includes(exec.name))
        )
          versions.set(exec.host?.id, target.targetKey, value, target.displayPath)
      }),
      ctx.on('tools/result', (exec, result) => {
        release(exec)
        const read = reads.get(exec)
        if (!read || result.isError) return
        const range = plainToolRecord(exec.arguments)?.view_range
        const coverage =
          exec.name === 'str_replace_editor'
            ? (range == null || (Array.isArray(range) && range.length === 2 && range[0] === 1 && range[1] === -1)) &&
              result.content.length === 1 &&
              result.content[0]?.type === 'text' &&
              !result.content[0].text.includes('<response clipped>')
            : readPage(result.meta)
        if (coverage)
          versions.set(
            exec.host?.id,
            read.target.targetKey,
            read.value,
            read.target.displayPath,
            coverage,
            !versions.restored,
          )
      }),
    )
    if (!reading) {
      const conflict = () =>
        new Error(
          'File changed since the previous read. Read the entire file again and merge the changes before retrying.',
        )
      const observed = (target: FsTarget, actor: object | undefined) => {
        const exec = ownExecution(actor)
        if (!exec) return undefined
        if (!active) throw conflict()
        const seen = versions.get(exec.host?.id, target.targetKey, target.displayPath)
        if (seen === false) throw conflict()
        if (seen?.kind === 'acp')
          throw new Error(
            'A different file tool observed this file. Use the DSH read tool to read the entire file and merge the changes before retrying.',
          )
        if (!exec.host) {
          const keys = mutations.get(exec) ?? new Map<string, () => void>()
          if (!keys.has(target.targetKey)) keys.set(target.targetKey, reserveLocalFileMutation(target.targetKey))
          mutations.set(exec, keys)
        }
        // With no live baseline, allow creation only. The execution host checks
        // existence atomically and rejects edits/deletes pending a complete read.
        return seen ?? (versions.restored ? { kind: 'absent' as const } : undefined)
      }
      remove.push(
        ctx.on(
          'fs/write-intent',
          async (target, actor, next) => {
            const policy = await next()
            const seen = observed(target, actor)
            if (!seen) return policy
            if (seen.kind === 'absent') {
              if (policy && policy.kind !== 'createIfAbsent') throw conflict()
              return { kind: 'createIfAbsent' }
            }
            if (policy && (policy.kind !== 'replaceIfVersion' || policy.version !== seen.version)) throw conflict()
            return { kind: 'replaceIfVersion', version: seen.version }
          },
          { prepend: true },
        ),
      )
      for (const event of ['fs/edit-intent', 'fs/delete-intent'] as const) {
        remove.push(
          ctx.on(
            event,
            async (target, actor, next) => {
              const policy = await next()
              const seen = observed(target, actor)
              if (!seen) return policy
              if (seen.kind !== 'present')
                throw new Error(
                  'DSH has no current file version. Read the entire file through DSH and merge any changes before retrying. If no DSH reader is available, report that limitation.',
                )
              if (policy && policy.version !== seen.version) throw conflict()
              return { version: seen.version }
            },
            { prepend: true },
          ),
        )
      }
    }
    return await execute()
  } finally {
    active = false
    for (const exec of mutations.keys()) release(exec)
    for (const dispose of remove) dispose()
  }
}
