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
  result: { readonly isError?: boolean; readonly meta?: unknown },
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
  function collect(tool: string, outcome: typeof result): void {
    if (outcome.isError || (tool !== 'write' && tool !== 'edit' && tool !== 'apply_patch')) return
    const meta = plainToolRecord(outcome.meta)
    if (!meta || meta.stopped || !Array.isArray(meta.diffs)) return
    if (tool === 'write' && meta.operation === 'create') add(meta.path)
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
