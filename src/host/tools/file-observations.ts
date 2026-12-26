import type { Context } from '@deepseek-ai/cordis'
import type { FsObservation, FsTarget } from '@deepseek-ai/dsh-fs'
import type { ToolBatchResult, ToolExecution } from '@deepseek-ai/dsh-tools'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import type { AcpFileObservations } from '../../runtime/client-capabilities/filesystem.ts'
import { isProgramTool } from './program-call-receipts.ts'

// DSH file versions are opaque and belong to the execution host. Do not stat
// a local path on behalf of a sandboxed or remote tool.
type Version = FsObservation | { kind: 'acp'; owner: symbol; sessionId: string; hash: string }
const observations = new WeakMap<object, Map<string, Version>>()

function versionsFor(session: object) {
  let versions = observations.get(session)
  if (!versions) {
    versions = new Map()
    observations.set(session, versions)
  }
  return versions
}

function fileKey(host: string | undefined, target: string) {
  return JSON.stringify([host ?? null, target])
}

// Both APIs use canonical local paths. A DSH version is opaque, so a change of
// interface needs a complete read before the writer can use its own guard.
export function localFileObservations(session: object): AcpFileObservations {
  const versions = versionsFor(session)
  const owner = Symbol()
  return {
    get(sessionId, path) {
      const seen = versions.get(fileKey(undefined, path))
      if (!seen) return undefined
      if (seen.kind === 'absent') return null
      return seen.kind === 'acp' && seen.owner === owner && seen.sessionId === sessionId && seen.hash
    },
    set(sessionId, path, hash) {
      versions.set(
        fileKey(undefined, path),
        hash === null ? { kind: 'absent' } : { kind: 'acp', owner, sessionId, hash },
      )
    },
  }
}

function completeRead(value: unknown) {
  const window = plainToolRecord(value)
  return (
    window?.offset === 1 &&
    Array.isArray(window.lines) &&
    window.lines.length === window.totalLines &&
    window.lines.every((line: unknown, index: number) => {
      const row = plainToolRecord(line)
      return (
        row?.number === index + 1 &&
        typeof row.text === 'string' &&
        !/\.\.\. \(line truncated to \d+ chars\)$/.test(row.text)
      )
    })
  )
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
  const keyOf = (target: FsTarget, actor: object | undefined) => {
    const exec = actor as ToolExecution | undefined
    return exec &&
      (exec.callId === callId || (program && exec.rootCallId === callId)) &&
      exec.agent?.session === session
      ? fileKey(exec.host?.id, target.targetKey)
      : undefined
  }
  // PTC can issue several reads of the same file in one program. Pair each
  // observation with its own result before the next child can write.
  const reads = new WeakMap<object, { key: string; value: FsObservation }>()
  const remove: (() => void)[] = []
  try {
    remove.push(
      ctx.on('fs/observed', (target, value, actor) => {
        const key = keyOf(target, actor)
        if (!key || !actor) return
        const exec = actor as ToolExecution
        const view = exec.name === 'str_replace_editor' && plainToolRecord(exec.arguments)?.command === 'view'
        if (exec.name === 'read' || view) {
          if (value.kind === 'absent') versions.set(key, value)
          else {
            if (!versions.has(key)) versions.set(key, value)
            reads.set(exec, { key, value })
          }
        } else if (
          exec.name === 'apply_patch' ||
          (value.kind === 'present' && ['write', 'edit', 'str_replace_editor'].includes(exec.name))
        )
          versions.set(key, value)
      }),
      ctx.on('tools/result', (exec, result) => {
        const read = reads.get(exec)
        if (!read || result.isError) return
        const range = plainToolRecord(exec.arguments)?.view_range
        const full =
          exec.name === 'str_replace_editor'
            ? (range == null || (Array.isArray(range) && range.length === 2 && range[0] === 1 && range[1] === -1)) &&
              result.content.length === 1 &&
              result.content[0]?.type === 'text' &&
              !result.content[0].text.includes('<response clipped>')
            : completeRead(result.meta)
        if (full) versions.set(read.key, read.value)
      }),
    )
    if (!reading) {
      const conflict = () =>
        new Error(
          'File changed since the previous read. Read the entire file again and merge the changes before retrying.',
        )
      const observed = (key: string | undefined) => {
        const seen = key && versions.get(key)
        if (seen && seen.kind === 'acp')
          throw new Error(
            'A different file tool observed this file. Use the DSH read tool to read the entire file and merge the changes before retrying.',
          )
        return seen
      }
      remove.push(
        ctx.on(
          'fs/write-intent',
          async (target, actor, next) => {
            const key = keyOf(target, actor)
            const policy = await next()
            const seen = observed(key)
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
              const key = keyOf(target, actor)
              const policy = await next()
              const seen = observed(key)
              if (!seen) return policy
              if (seen.kind !== 'present' || (policy && policy.version !== seen.version)) throw conflict()
              return { version: seen.version }
            },
            { prepend: true },
          ),
        )
      }
    }
    return await execute()
  } finally {
    for (const dispose of remove) dispose()
  }
}
