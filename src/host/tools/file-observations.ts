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
import { captureFileReadText } from './native-file-routing.ts'

// DSH file versions are opaque and belong to the execution host. Do not stat
// a local path on behalf of a sandboxed or remote tool.
type DshVersion = FsObservation & { pending?: boolean }
type Version =
  DshVersion | { kind: 'unconfirmed' } | { kind: 'acp'; owner: symbol; sessionId: string; hash: string | false }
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
      if (seen.kind === 'absent' || seen.kind === 'unconfirmed') return null
      return seen.kind === 'acp' && seen.owner === owner && seen.sessionId === sessionId && seen.hash
    },
    set(sessionId, path, hash, requested, read) {
      // A partial ACP read is not an unseen file if a later step drops the DSH reader.
      if (versions.restored && typeof hash === 'string' && read !== true && read !== undefined)
        versions.set(undefined, path, { kind: 'unconfirmed' }, requested, false)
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
    if (row?.number !== index + offset || typeof row.text !== 'string') return false
    // DSH appends this suffix after exactly the configured number of UTF-16
    // code units. A shorter line can quote the notice verbatim.
    const clipped = /\.\.\. \(line truncated to (\d+) chars\)$/.exec(row.text)
    if (clipped && clipped.index === Number(clipped[1])) return false
  }
  return { offset, count: lines.length, total: totalLines }
}

function isFileRead(name: string, args: unknown) {
  return name === 'read' || (name === 'str_replace_editor' && plainToolRecord(args)?.command === 'view')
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
  deferUnknown?: () => boolean,
): Promise<ToolBatchResult> {
  const program = isProgramTool(name)
  if (!program && !['read', 'write', 'edit', 'apply_patch', 'str_replace_editor'].includes(name)) return execute()
  const versions = versionsFor(session)
  const reading = isFileRead(name, args)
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
  const reads = new WeakMap<object, { target: FsTarget; value: DshVersion; text?: string }>()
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
    // Cordis snapshots the waterfall after internal/dispatch. Append at that
    // boundary so even wrappers installed during approval see the body after us.
    if (reading || program)
      remove.push(
        ctx.on('internal/dispatch', (mode, event, args) => {
          if (mode !== 'waterfall' || event !== 'tools/execute') return
          const exec = ownExecution(args[0])
          if (exec && isFileRead(exec.name, exec.arguments)) remove.push(captureFileReadText(ctx, exec, reads))
        }),
      )
    remove.push(
      ctx.on('fs/observed', (target, value, actor) => {
        const exec = ownExecution(actor)
        if (!exec) return
        if (isFileRead(exec.name, exec.arguments)) {
          if (value.kind === 'absent') versions.set(exec.host?.id, target.targetKey, value, target.displayPath)
          else {
            // In a fresh session even a preview can establish a first baseline,
            // but only after the rendered read survives the Host's policy.
            const preview = { ...value, pending: true }
            // A masked or truncated read must not qualify for the readerless
            // opt-in after reconnect. Only complete delivered text clears it.
            versions.set(
              exec.host?.id,
              target.targetKey,
              versions.restored ? { kind: 'unconfirmed' } : preview,
              target.displayPath,
              false,
            )
            reads.set(exec, { target, value: preview })
          }
        } else if (
          exec.name === 'apply_patch' ||
          (value.kind === 'present' && ['write', 'edit', 'str_replace_editor'].includes(exec.name))
        )
          versions.set(exec.host?.id, target.targetKey, value, target.displayPath)
      }),
      ctx.on('tools/result', (exec, result) => {
        release(exec)
        const read = reads.get(exec)
        if (!read) return
        reads.delete(exec)
        if (result.isError) return
        // Post-execution policy may replace the content while retaining all
        // read metadata, or replace the canonical value and regenerate metadata.
        const block = result.content.length === 1 ? result.content[0] : undefined
        if (block?.type !== 'text' || block.text !== read.text) return
        read.value.pending = false
        const range = plainToolRecord(exec.arguments)?.view_range
        const coverage =
          exec.name === 'str_replace_editor'
            ? (range == null || (Array.isArray(range) && range.length === 2 && range[0] === 1 && range[1] === -1)) &&
              // DSH adds a newline to every full numbered view, even at an
              // unterminated EOF. Clipped views end in </NOTE> with no newline.
              block.text.endsWith('\n')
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
        if (seen?.kind === 'present' && seen.pending)
          throw new Error('DSH has no confirmed read of this file. Read the entire file before retrying.')
        if (seen?.kind === 'acp')
          throw new Error(
            'A different file tool observed this file. Use the DSH read tool to read the entire file and merge the changes before retrying.',
          )
        if (!exec.host) {
          const keys = mutations.get(exec) ?? new Map<string, () => void>()
          if (!keys.has(target.targetKey)) keys.set(target.targetKey, reserveLocalFileMutation(target.targetKey))
          mutations.set(exec, keys)
        }
        // Never discard an actual observation or the execution host's own
        // policy. Recheck the opt-in after approval, inside each file intent.
        if (seen === undefined && (!versions.restored || (!program && deferUnknown?.() === true))) return undefined
        return !seen || seen.kind === 'unconfirmed' ? { kind: 'absent' as const } : seen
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
