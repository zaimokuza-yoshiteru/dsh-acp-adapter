import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { plainToolRecord } from '../../agents/mcp-tool.ts'
import { completeDiffText, type ActivityDiff } from '../../contract/activity-diffs.ts'
import { isToolFileLabel } from '../../contract/tool-files.ts'

const totalLimit = 2 * 1024 * 1024
const perFileLimit = 64 * 1024
const receiptKey = 'zaimokuza.dsh/file-call'
export const hostFileDiff = Symbol('dsh-acp-file-diff')

export interface HostFileDiff {
  server: string
  name: 'write' | 'edit'
  diffs: ActivityDiff[]
  args: Record<string, unknown>
}

function validFileArgs(name: HostFileDiff['name'], args: Record<string, unknown>) {
  if (name === 'write') return typeof args.content === 'string' && Object.keys(args).length === 2
  return (
    typeof args.old_string === 'string' &&
    args.old_string !== '' &&
    typeof args.new_string === 'string' &&
    args.new_string !== args.old_string &&
    (args.replace_all === undefined || typeof args.replace_all === 'boolean') &&
    Object.keys(args).every((key) => ['file_path', 'old_string', 'new_string', 'replace_all'].includes(key))
  )
}

/** Only trusted, applied DSH hunks. Never send file contents or contextual lines to the MCP peer. */
export class FileDiffReceipts {
  private readonly issued = new Map<string, HostFileDiff & { text: string; claimedBy?: string }>()
  private readonly calls = new Map<string, string | null>()
  private remaining = totalLimit

  private readonly server: string

  constructor(server: string) {
    this.server = server
  }

  clear(): void {
    this.issued.clear()
    this.calls.clear()
    this.remaining = totalLimit
  }

  issue(
    workspace: string,
    name: 'write' | 'edit',
    args: Record<string, unknown>,
    metadata: unknown,
    content: readonly unknown[],
    value?: unknown,
  ) {
    const meta = plainToolRecord(metadata)
    const target = meta?.path
    const response = plainToolRecord(content[0])
    if (
      this.issued.size >= 128 ||
      typeof target !== 'string' ||
      !path.isAbsolute(workspace) ||
      !path.isAbsolute(target) ||
      typeof args.file_path !== 'string' ||
      !validFileArgs(name, args) ||
      path.resolve(workspace, args.file_path) !== target ||
      !isToolFileLabel(path.relative(workspace, target).split(path.sep).join('/')) ||
      !meta ||
      meta.stopped !== undefined ||
      !Array.isArray(meta.diffs) ||
      meta.diffs.length > 128 ||
      (name === 'write' ? meta.operation !== 'update' && meta.operation !== 'create' : meta.operation !== undefined) ||
      content.length !== 1 ||
      response?.type !== 'text' ||
      typeof response.text !== 'string'
    )
      return
    // DSH omits presentation hunks on create. Only its canonical execution value proves a missing old side.
    let hunks: unknown[] = meta.diffs
    if (name === 'write' && meta.operation === 'create') {
      const commit = plainToolRecord(value)
      if (
        hunks.length ||
        commit?.operation !== 'create' ||
        commit.path !== target ||
        commit.before !== null ||
        commit.after !== args.content
      )
        return
      hunks = [{ path: target, oldText: null, newText: commit.after }]
    }
    if (!hunks.length) return
    const diffs: ActivityDiff[] = []
    let size = target.length + response.text.length
    for (const candidate of hunks) {
      const hunk = plainToolRecord(candidate)
      if (
        !hunk ||
        hunk.path !== target ||
        typeof hunk.newText !== 'string' ||
        !(typeof hunk.oldText === 'string' || hunk.oldText === null) ||
        hunk.oldText === hunk.newText
      )
        return
      size += target.length + (hunk.oldText?.length ?? 0) + hunk.newText.length
      if (size > perFileLimit || size > this.remaining) return
      diffs.push({ path: target, oldText: hunk.oldText, newText: hunk.newText })
    }
    if (Object.values(args).some((arg) => typeof arg === 'string' && arg.length > perFileLimit)) return
    const entry = { server: this.server, name, args: { ...args }, diffs, text: response.text }
    // Preserve the complete applied change or leave it out. A redacted hunk is not a faithful diff.
    const bytes = Buffer.byteLength(JSON.stringify(entry))
    if (
      bytes > perFileLimit ||
      bytes > this.remaining ||
      [target, response.text, ...Object.values(args), ...diffs.flatMap((h) => [h.oldText ?? '', h.newText])].some(
        (text) => typeof text === 'string' && !completeDiffText(text),
      )
    )
      return
    const key = randomUUID()
    this.remaining -= bytes
    this.issued.set(key, entry)
    return { [receiptKey]: key }
  }

  /** Both the receipt and the ACP id are single-owner even across late patches. */
  claim(
    id: string,
    rawOutput: unknown,
    reported: string | null | undefined,
    live: (name: string) => boolean,
  ): HostFileDiff | null | undefined {
    if (!id) return
    const prior = this.calls.get(id)
    if (prior === null) return
    const payload = plainToolRecord(rawOutput)
    const result = payload?.error === null ? plainToolRecord(payload.result) : payload
    const meta = plainToolRecord(result?._meta)
    const key = rawOutput === undefined ? prior : meta?.[receiptKey]
    const entry = typeof key === 'string' ? this.issued.get(key) : undefined
    if (
      reported === null ||
      (reported !== undefined && reported !== 'edit' && reported !== 'write') ||
      (prior !== undefined && prior !== key) ||
      (entry && ((reported !== undefined && reported !== entry.name) || !live(entry.name)))
    ) {
      this.calls.set(id, null)
      return prior ? null : undefined
    }
    if (rawOutput === undefined) return
    if (
      !entry ||
      typeof key !== 'string' ||
      (entry.claimedBy !== undefined && entry.claimedBy !== id) ||
      !meta ||
      Object.keys(meta).length !== 1 ||
      (payload?.error !== undefined && (payload.error !== null || Object.keys(payload).length !== 2)) ||
      result?.isError !== false ||
      result.structuredContent != null ||
      Object.keys(result).some((key) => !['content', 'structuredContent', 'isError', '_meta'].includes(key)) ||
      !isDeepStrictEqual(result.content, [{ type: 'text', text: entry.text }])
    )
      return
    entry.claimedBy = id
    this.calls.set(id, key)
    return entry
  }
}

export function matchesFileInput(
  file: HostFileDiff,
  input: unknown,
  locations: readonly unknown[] | null | undefined,
): boolean {
  const raw = plainToolRecord(input)
  const args =
    raw?.tool === file.name && raw.server === file.server && Object.keys(raw).length === 3 ? raw.arguments : raw
  return (
    isDeepStrictEqual(file.args, args) &&
    (locations == null ||
      (Array.isArray(locations) &&
        locations.every((location) => {
          const label = plainToolRecord(location)?.path
          return label === file.args.file_path || label === file.diffs[0]?.path
        })))
  )
}
