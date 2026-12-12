import path from 'node:path'
import type { SessionEvent } from '@deepseek-ai/dsh-session'
import type {} from '@deepseek-ai/dsh-tool-registry-ptc/types'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { isToolFileLabel, maxToolFiles, type ToolFiles } from '../../contract/tool-files.ts'

/** Never infer changed files from ACP titles, arguments or an unverified result body. */
export function confirmedToolFiles(
  turn: number,
  workspace: string,
  name: string,
  result: { readonly isError?: boolean; readonly meta?: unknown; readonly value?: unknown },
  hostCallId: string,
  events: readonly SessionEvent[] | undefined,
): ToolFiles | undefined {
  if (!path.isAbsolute(workspace)) return
  const files = new Set<string>()
  let truncated = false
  function add(file: unknown): void {
    if (typeof file !== 'string' || !path.isAbsolute(file)) return
    const label = path.relative(workspace, file).split(path.sep).join('/')
    if (!isToolFileLabel(label)) return
    if (files.size < maxToolFiles) files.add(label)
    else if (!files.has(label)) truncated = true
  }
  // tool-fs omits creations from the presentation diffs. Only the direct
  // execution result retains its canonical commit. PTC events do not.
  function collectPatchAdds(value: unknown): void {
    const commit = plainToolRecord(value)
    if (
      commit?.phase !== 'commit' ||
      commit.cancelled !== false ||
      !Array.isArray(commit.affectedPaths) ||
      !Array.isArray(commit.operations) ||
      !commit.operations.every((op) => plainToolRecord(op)?.status === 'completed')
    )
      return
    const affected = new Set(commit.affectedPaths)
    for (const item of commit.operations) {
      const operation = plainToolRecord(item)
      if (
        operation?.kind !== 'add' ||
        typeof operation.path !== 'string' ||
        !Array.isArray(operation.changes) ||
        operation.changes.length !== 1
      )
        continue
      const change = plainToolRecord(operation.changes[0])
      if (
        change?.before === null &&
        typeof change.after === 'string' &&
        typeof change.path === 'string' &&
        affected.has(change.path) &&
        path.resolve(workspace, operation.path) === change.path
      )
        add(change.path)
      if (truncated) return
    }
  }
  function collect(tool: string, outcome: typeof result): void {
    if (outcome.isError || (tool !== 'write' && tool !== 'edit' && tool !== 'apply_patch')) return
    const meta = plainToolRecord(outcome.meta)
    if (!meta || meta.stopped || !Array.isArray(meta.diffs)) return
    if (tool === 'write' && meta.operation === 'create') add(meta.path)
    if (tool === 'apply_patch' && outcome === result && outcome.isError === false && meta.stopped === false)
      collectPatchAdds(outcome.value)
    for (const item of meta.diffs) {
      const diff = plainToolRecord(item)
      if (
        !diff ||
        diff.oldText === diff.newText ||
        !(typeof diff.oldText === 'string' || diff.oldText === null) ||
        !(typeof diff.newText === 'string' || diff.newText === null)
      )
        continue
      if (tool === 'apply_patch') add(diff.path)
      else if (diff.path === meta.path) add(meta.path)
      if (truncated) return
    }
  }
  collect(name, result)
  // Nested writes can have succeeded even if the outer program later failed.
  for (const event of events ?? []) {
    if (event.type === 'tool/ptc-dispatch' && event.data.rootCallId === hostCallId) collect(event.data.name, event.data)
    if (truncated) break
  }
  return files.size === 0 ? undefined : { turn, files: [...files], ...(truncated ? { truncated: true as const } : {}) }
}
